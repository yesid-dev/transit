"""Schedule-anchored families: service offered and accessibility."""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterable
from dataclasses import replace
from datetime import date
from typing import Any

import duckdb

from transit_engine.clean_manifest import (
    ACCESSIBILITY_VERSION,
    SCHEDULED_STOP_TIMES,
    TRIP_DAYS,
)
from transit_engine.measures.model import (
    ACCESSIBILITY_ID,
    SERVICE_OFFERED_ID,
    Batch,
    EntityKey,
    EntityKind,
    Family,
    Measure,
    OfferedCounts,
    Question,
    Text,
)
from transit_engine.measures.window import (
    ReadWindow,
    cuts,
    entity_sql,
    hour_in_range,
    hour_range_sql,
    route_type_clause,
    trip_type_cut,
)
from transit_engine.schedule import MIN_TRIPS_PER_HOUR, PERIODS, period_sql, periods_text
from transit_engine.series import DAY_TYPES as _DAY_TYPES
from transit_engine.series import (
    HOUR_GROUPS,
    day_type_sql,
    local_hour_sql,
    local_offset_periods,
)
from transit_engine.store import table_scan

OFFERED_COLUMNS = {
    "scheduled_trips": Text("Scheduled trips", "Trajets prévus"),
    "scheduled_clock_hours": Text("Scheduled clock hours", "Heures de l’horaire"),
    "service_units": Text(
        "Line and direction combinations", "Combinaisons de ligne et de direction"
    ),
    "eligible_periods": Text(
        "Evening and weekend periods assessed", "Périodes évaluées en soirée et en fin de semaine"
    ),
    "below_minimum_service": Text(
        "Periods below the service threshold", "Périodes sous le seuil de service"
    ),
}
OFFERED_EVIDENCE = {
    "periods": Text("Schedule by period and day type", "Horaire par période et type de jour")
}
MIN_SCHEDULE_DAYS = 1

ACCESSIBILITY_COUNTS = {
    "trips_accessible": Text("Accessible trips", "Trajets accessibles"),
    "trips_not_accessible": Text("Not accessible trips", "Trajets non accessibles"),
    "trips_no_information": Text("Trips without information", "Trajets sans information"),
    "trips_not_published": Text(
        "Trips without a published accessibility field",
        "Trajets sans champ d’accessibilité publié",
    ),
    "stops_accessible": Text("Accessible stops", "Arrêts accessibles"),
    "stops_not_accessible": Text("Not accessible stops", "Arrêts non accessibles"),
    "stops_no_information": Text("Stops without information", "Arrêts sans information"),
    "stops_not_published": Text(
        "Stops without a published accessibility field",
        "Arrêts sans champ d’accessibilité publié",
    ),
}


def offered_rows(
    conn: duckdb.DuckDBPyConnection,
    family: Family,
    paths: dict[str, list[str]],
    question: Question,
    version: str,
    group: EntityKind | None,
) -> dict[EntityKey, Batch]:
    cut, parameters = cuts(replace(question, hour=None), None)
    bucket = period_sql("local_hour")
    period_hours = (
        "CASE period "
        + " ".join(f"WHEN '{p.id}' THEN {p.end_hour - p.start_hour}" for p in PERIODS)
        + " END"
    )
    count = "count(*)"
    hourly = question.group in HOUR_GROUPS
    hour_column = ", local_hour" if hourly else ""
    filter_params: list[object] = []
    if hourly:
        period_hours = "1"
    elif question.hour is not None:
        count += " FILTER (local_hour = ?)"
        filter_params.append(question.hour)
        period_hours = "1"
    elif (hours := question.hour_range()) is not None:
        clause, bounds = hour_range_sql("local_hour", hours)
        count += f" FILTER ({clause})"
        filter_params.extend(bounds)
        period_hours = (
            "CASE period "
            + " ".join(
                f"WHEN '{p.id}' THEN "
                f"{sum(1 for h in range(p.start_hour, p.end_hour) if hour_in_range(h, hours))}"
                for p in PERIODS
            )
            + " END"
        )
    first_stop_hour = local_hour_sql(conn, "first_stop", question.start, question.end)
    entity = entity_sql(None, question.group, "local_hour")
    sched_scan = table_scan(
        paths[family.tables[0]],
        city=question.city,
        version=version,
        start=question.start,
        end=question.end,
        alias="s",
    )
    type_cut, type_params = trip_type_cut(question, version, paths, alias="s")
    if question.departure is not None:
        # Departure cuts require the trip's first stop across all stops before stop_id filtering.
        trip_filters: list[str] = []
        trip_params: list[object] = []
        if question.line is not None:
            trip_filters.append("AND s.route_id = ?")
            trip_params.append(question.line)
        if question.direction is not None:
            trip_filters.append("AND s.direction_id = ?")
            trip_params.append(question.direction)
        timetable_sql = f"""
            timetable AS (
                SELECT s.service_date, s.route_id, s.direction_id, s.stop_id, s.trip_id,
                    coalesce(s.scheduled_departure_utc, s.scheduled_arrival_utc) AS stop_time,
                    min(stop_time) OVER (
                        PARTITION BY s.service_date, s.trip_id
                    ) AS scheduled_start_utc
                {sched_scan.from_where}
                    AND s.route_id IS NOT NULL {" ".join(trip_filters)} {type_cut}
            ), trip_starts AS (
                SELECT service_date, route_id, direction_id, min(stop_time) AS first_stop
                FROM timetable WHERE stop_time IS NOT NULL AND {cut}
                GROUP BY service_date, route_id, direction_id, trip_id
            )
        """
        query_params = [
            *sched_scan.params, *trip_params, *type_params, *parameters, *filter_params
        ]
    else:
        timetable_sql = f"""
            trip_starts AS (
                SELECT s.service_date, s.route_id, s.direction_id,
                    min(coalesce(s.scheduled_departure_utc, s.scheduled_arrival_utc)) AS first_stop
                {sched_scan.from_where}
                    AND s.route_id IS NOT NULL
                    AND coalesce(s.scheduled_departure_utc, s.scheduled_arrival_utc) IS NOT NULL
                    AND {cut} {type_cut}
                GROUP BY s.service_date, s.route_id, s.direction_id, s.trip_id
            )
        """
        query_params = [*sched_scan.params, *parameters, *type_params, *filter_params]
    rows = conn.execute(
        f"""
        WITH {timetable_sql}, departures AS (
            SELECT service_date, route_id, direction_id, {first_stop_hour} AS local_hour
            FROM trip_starts
        ), daily AS (
            SELECT service_date, route_id, direction_id, {bucket} AS period, {count} AS trips
                {hour_column}
            FROM departures GROUP BY service_date, route_id, direction_id, period{hour_column}
        )
        SELECT {entity} AS entity, route_id, direction_id,
            {day_type_sql("service_date")} AS day_type,
            period, sum(trips), count(*) FILTER (trips >= {MIN_TRIPS_PER_HOUR} * ({period_hours})),
            list(DISTINCT service_date::VARCHAR)
        FROM daily GROUP BY entity, route_id, direction_id, day_type, period
        """,
        query_params,
    ).fetchall()
    results: dict[EntityKey, Batch] = {}
    for entity_key, *values in rows:
        key = tuple(entity_key) if question.group else ()
        results.setdefault(key, Batch()).offered.append(OfferedCounts(*values))
    return results


def offered_units(offered: Iterable[OfferedCounts]) -> set[tuple[str, str, int | None]]:
    return {
        (day, row.route_id, row.direction_id) for row in offered for day in row.service_dates
    }


def offered_answer(
    _family: Family,
    selected: tuple[Measure, ...],
    totals: Batch,
    window: ReadWindow,
    *,
    hour: int | None = None,
    hour_range: tuple[int, int] | None = None,
    schedule_units: set[tuple[str, str, int | None]] | None = None,
) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
    offered = totals.offered
    included = window.included
    missing_days = window.no_days_measured
    if schedule_units is None:
        schedule_units = offered_units(offered)
    units = len({(route, direction) for _, route, direction in schedule_units})
    active = set(included)
    units_by_type = Counter(
        _DAY_TYPES[date.fromisoformat(day).weekday()]
        for day, _, _ in schedule_units if day in active
    )
    trips: Counter[tuple[str, str]] = Counter()
    at_or_above: Counter[tuple[str, str]] = Counter()
    for row in offered:
        key = (row.day_type, row.period)
        trips[key] += row.trips
        at_or_above[key] += row.at_or_above_minimum
    days_by_type = Counter(_DAY_TYPES[date.fromisoformat(day).weekday()] for day in included)
    periods: list[dict[str, Any]] = []
    counts: Counter[str] = Counter()
    for p in PERIODS:
        if hour is not None:
            if not p.start_hour <= hour < p.end_hour:
                continue
            hours = 1
            start_hour, end_hour = hour, hour + 1
        elif hour_range is not None:
            overlap = [h for h in range(p.start_hour, p.end_hour) if hour_in_range(h, hour_range)]
            if not overlap:
                continue
            hours = len(overlap)
            start_hour, end_hour = overlap[0], overlap[-1] + 1
        else:
            hours = p.end_hour - p.start_hour
            start_hour, end_hour = p.start_hour, p.end_hour
        for day_type, days in days_by_type.items():
            key = (day_type, p.id)
            assessed = (
                units_by_type[day_type] if p.id == "evening" or day_type != "weekday" else 0
            )
            below = assessed - at_or_above[key] if assessed else 0
            period_counts = {
                "scheduled_trips": trips[key],
                "scheduled_clock_hours": days * hours,
                "eligible_periods": assessed,
                "below_minimum_service": below,
            }
            counts.update(period_counts)
            periods.append(
                {
                    "period": p.id,
                    "period_text": {"en": p.en, "fr": p.fr},
                    "start_hour": start_hour,
                    "end_hour": end_hour,
                    "day_type": day_type,
                    "days": days,
                    **period_counts,
                    "scheduled_frequency": trips[key] / (days * hours),
                }
            )
    counts["service_units"] = units
    has_schedule = bool(units and included)
    state = "not_measured" if missing_days else "measured" if has_schedule else "unknown"
    states = dict.fromkeys((m.id for m in selected), state)
    values: dict[str, float | None] = dict.fromkeys(states)
    if state == "measured":
        for measure in selected:
            if measure.id == "scheduled_frequency":
                values[measure.id] = counts["scheduled_trips"] / counts["scheduled_clock_hours"]
            elif measure.id == "below_minimum_service" and not counts["eligible_periods"]:
                states[measure.id] = "no_evening_or_weekend_periods" if units_by_type else "unknown"
            else:
                values[measure.id] = counts[measure.id]
    evidence = {
        "counts": {key: counts[key] if has_schedule else None for key in OFFERED_COLUMNS},
        "excluded": {},
        "periods": periods if has_schedule else [],
        "measure_states": states,
    }
    return (
        states[selected[0].id] if len(selected) == 1 else state,
        values,
        evidence,
        dict.fromkeys(values, len(included)),
    )


SERVICE_OFFERED = Family(
    id=SERVICE_OFFERED_ID,
    label=Text("Service offered", "Service offert"),
    method_version="2",
    since="2026-11-22",
    tables=(SCHEDULED_STOP_TIMES,),
    minimum_sample=MIN_SCHEDULE_DAYS,
    counts=Text(
        "Counts trips and hourly frequency directly from the published timetable, including "
        "lines without live data. Each trip is placed at its first timed stop (or its first "
        "timed visit to a selected stop). Evidence breaks counts down by day type and local "
        f"period: {periods_text('en')}.",
        "Compte les trajets et la fréquence horaire directement dans l’horaire publié, y "
        "compris pour les lignes sans données en direct. Chaque trajet est placé à son premier "
        "arrêt horodaté (ou à son premier passage horodaté à l’arrêt choisi). Les données "
        f"détaillent les totaux par type de jour et période locale\u00a0: {periods_text('fr')}.",
    ),
    exclusions=Text(
        "Dates without a validated timetable are left out. Minimum service is checked for each "
        "line and direction on dates when the published timetable includes that line; an "
        "evening or weekend period on such a date may still have zero trips.",
        "Les dates sans horaire validé sont exclues. Le seuil de service minimal est vérifié "
        "pour chaque ligne et direction aux dates où l’horaire publié inclut cette ligne\u00a0; "
        "une "
        "période en soirée ou en fin de semaine à cette date peut tout de même ne compter "
        "aucun trajet.",
    ),
    limits=Text(
        "It describes only what was planned on paper, not whether those trips actually ran. "
        f"At least {MIN_SCHEDULE_DAYS} service day with a validated schedule is required. "
        "Frequencies use clock-hour slots, including on clock-change days, and overnight trips "
        "stay on their service date.",
        "Elle décrit uniquement ce qui était prévu à l’horaire, et non ce qui a réellement "
        f"circulé. Il faut au moins {MIN_SCHEDULE_DAYS} jour de service avec un horaire "
        "validé. Les fréquences utilisent les tranches horaires de l’horloge, même les jours "
        "de changement d’heure, et les trajets de nuit conservent leur date de service.",
    ),
    measures=(
        Measure(
            "scheduled_trips",
            "trips",
            Text(
                "Number of trips planned in the selected timetable.",
                "Nombre de trajets prévus dans l’horaire choisi.",
            ),
            ranking_kinds=(),
        ),
        Measure(
            "scheduled_frequency",
            "trips_per_hour",
            Text(
                "Average number of scheduled trips per hour across the selected dates and periods.",
                "Nombre moyen de trajets prévus par heure aux dates et périodes choisies.",
            ),
            ranking_kinds=(),
        ),
        Measure(
            "below_minimum_service",
            "periods",
            Text(
                f"Number of evening and weekend periods averaging fewer than {MIN_TRIPS_PER_HOUR} "
                "scheduled trips per hour. That threshold matches a half-hour interval when "
                "departures are evenly spaced, assessed per date, line and direction.",
                "Nombre de périodes en soirée ou en fin de semaine comptant en moyenne moins de "
                f"{MIN_TRIPS_PER_HOUR} trajets prévus par heure. Ce seuil correspond à un "
                "intervalle d’une demi-heure lorsque les passages sont réguliers, évalué par "
                "date, ligne et direction.",
            ),
            ranking_kinds=(),
        ),
    ),
    query=offered_rows,
    evaluator=offered_answer,
    columns=OFFERED_COLUMNS,
    evidence_columns=OFFERED_EVIDENCE,
)


def accessibility_rows(
    conn: duckdb.DuckDBPyConnection,
    _family: Family,
    paths: dict[str, list[str]],
    question: Question,
    version: str,
    _group: EntityKind | None,
) -> dict[EntityKey, Batch]:
    counts: Counter[str] = Counter()
    periods = (
        local_offset_periods(conn, question.start, question.end)
        if question.has_time_cut
        else ()
    )
    if TRIP_DAYS in paths:
        trip_hour = (
            local_hour_sql(
                conn, "t.scheduled_start_utc", question.start, question.end, periods=periods
            )
            if question.has_time_cut
            else ""
        )
        filters: list[str] = []
        parameters: list[object] = []
        for name, value in question.cuts().items():
            if name == "line":
                filters.append("t.route_id = ?")
                parameters.append(value)
            elif name == "direction":
                filters.append("t.direction_id = ?")
                parameters.append(value)
            elif name == "hour":
                filters.append(f"({trip_hour}) = ?")
                parameters.append(value)
            elif name == "stop":
                stop_exists = table_scan(paths[SCHEDULED_STOP_TIMES], alias="s")
                filters.append(
                    f"EXISTS (SELECT 1 FROM {stop_exists.relation}"
                    " WHERE s.provider = t.provider AND s.cleaning_version = t.cleaning_version"
                    " AND s.service_date = t.service_date AND s.trip_id = t.trip_id"
                    " AND s.stop_id = ?)"
                )
                parameters.extend([*stop_exists.params, value])
        if (hours := question.hour_range()) is not None:
            clause, bounds = hour_range_sql(trip_hour, hours)
            filters.append(clause)
            parameters.extend(bounds)
        rt_clause, rt_params = route_type_clause(question.route_type, version, alias="t")
        trip_scan = table_scan(
            paths[TRIP_DAYS],
            city=question.city,
            version=version,
            start=question.start,
            end=question.end,
            alias="t",
        )
        trips = conn.execute(
            f"""
            SELECT count(*),
                count(*) FILTER (WHERE wheelchair_accessible = 1),
                count(*) FILTER (WHERE wheelchair_accessible = 2),
                count(*) FILTER (WHERE wheelchair_accessible = 0)
            {trip_scan.from_where}
                AND t.state <> 'added'
                AND {" AND ".join(filters) or "true"} {rt_clause}
            """,
            [*trip_scan.params, *parameters, *rt_params],
        ).fetchone()
        assert trips is not None
        trips_total, trips_accessible, trips_not_accessible, trips_no_information = trips
        counts["trips_total"] = int(trips_total)
        counts["trips_accessible"] = int(trips_accessible)
        counts["trips_not_accessible"] = int(trips_not_accessible)
        counts["trips_no_information"] = int(trips_no_information)
        counts["trips_not_published"] = int(
            trips_total - trips_accessible - trips_not_accessible - trips_no_information
        )
    result = Batch(counts=counts)
    if SCHEDULED_STOP_TIMES in paths:
        stop_hour = (
            local_hour_sql(
                conn,
                "coalesce(s.scheduled_departure_utc, s.scheduled_arrival_utc)",
                question.start,
                question.end,
                periods=periods,
            )
            if question.has_time_cut
            else None
        )
        cut, parameters = cuts(question, stop_hour)
        type_cut, type_params = trip_type_cut(question, version, paths, alias="s")
        stop_scan = table_scan(
            paths[SCHEDULED_STOP_TIMES],
            city=question.city,
            version=version,
            start=question.start,
            end=question.end,
            alias="s",
        )
        rows = conn.execute(
            f"""
            SELECT s.stop_id, max(s.service_date),
                arg_max_null(s.wheelchair_boarding, s.service_date)
            {stop_scan.from_where}
                AND s.stop_id IS NOT NULL
                AND {cut} {type_cut}
            GROUP BY s.stop_id
            """,
            [*stop_scan.params, *parameters, *type_params],
        ).fetchall()
        result.stop_accessibility = {stop: (day, value) for stop, day, value in rows}
    return {(): result}


def accessibility_answer(
    _family: Family,
    selected: tuple[Measure, ...],
    totals: Batch,
    window: ReadWindow,
    *,
    hour: int | None = None,
    hour_range: tuple[int, int] | None = None,
) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
    stops = Counter(value for _, value in totals.stop_accessibility.values())
    counts = totals.counts.copy()
    counts.update(
        stops_total=stops.total(), stops_accessible=stops[1], stops_not_accessible=stops[2],
        stops_no_information=stops[0], stops_not_published=stops[None],
    )
    values: dict[str, float | None] = {}
    states: dict[str, str] = {}
    samples: dict[str, int] = {}
    for measure in selected:
        prefix = "trips" if measure.id == "accessible_trips" else "stops"
        total = counts[f"{prefix}_total"]
        declared = total - counts[f"{prefix}_not_published"]
        if window.no_days_measured:
            measure_state = "not_measured"
        elif total == 0:
            measure_state = "unknown"
        elif declared == 0:
            measure_state = "not_published"
        else:
            measure_state = "measured"
        states[measure.id] = measure_state
        samples[measure.id] = declared
        values[measure.id] = (
            counts[f"{prefix}_accessible"] / declared if measure_state == "measured" else None
        )
    if len(selected) == 1:
        state = states[selected[0].id]
    elif "measured" in states.values():
        state = "measured"
    elif all(value == "not_published" for value in states.values()):
        state = "not_published"
    elif all(value == "not_measured" for value in states.values()):
        state = "not_measured"
    else:
        state = "unknown"
    evidence: dict[str, Any] = {
        "counts": {key: counts[key] if window.included else None for key in ACCESSIBILITY_COUNTS},
        "excluded": {},
        "measure_states": states,
    }
    return state, values, evidence, samples


ACCESSIBILITY = Family(
    id=ACCESSIBILITY_ID,
    label=Text("Accessibility", "Accessibilité"),
    method_version="accessibility-v2",
    since="2026-11-22",
    tables=(TRIP_DAYS, SCHEDULED_STOP_TIMES),
    query=accessibility_rows,
    evaluator=accessibility_answer,
    minimum_sample=1,
    minimum_cleaning_version=ACCESSIBILITY_VERSION,
    columns=ACCESSIBILITY_COUNTS,
    counts=Text(
        "Divides scheduled trips or distinct served stops declared wheelchair accessible by "
        "those with a published declaration. Each scheduled trip or distinct served stop "
        "counts once, using each stop’s declaration on its latest service date in the "
        "selection. In GTFS, 1 means accessible and 0 means no information.",
        "Divise les trajets prévus ou les arrêts distincts desservis déclarés accessibles en "
        "fauteuil roulant par ceux qui comportent une déclaration publiée. Chaque trajet prévu "
        "ou arrêt distinct desservi compte une fois, selon la déclaration de l’arrêt à sa "
        "dernière date de service dans la sélection. En GTFS, 1 signifie accessible et 0 "
        "signifie aucune information.",
    ),
    exclusions=Text(
        "Added trips are left out, and trips or stops in schedules without an accessibility "
        "field are marked not published rather than counted as zero.",
        "Les trajets ajoutés sont exclus, et les trajets ou arrêts dont l’horaire ne publie "
        "pas le champ d’accessibilité sont indiqués comme non publiés, jamais comptés comme zéro.",
    ),
    limits=Text(
        "It reflects what the agency declares in its timetable, not whether a ramp worked or "
        "an elevator was in service. A stop inherits its parent station’s declaration when it "
        "publishes none of its own.",
        "Elle reflète ce que déclare la société de transport dans son horaire, et non si une "
        "rampe fonctionnait ou si un ascenseur était en service. Un arrêt hérite de la "
        "déclaration de sa station parente lorsqu’il n’en publie pas lui-même.",
    ),
    measures=(
        Measure(
            "accessible_trips",
            "share",
            Text(
                "Share of scheduled trips the agency declares wheelchair accessible.",
                "Part des trajets prévus que la société de transport déclare accessibles en "
                "fauteuil roulant.",
            ),
            ranking_kinds=(),
        ),
        Measure(
            "accessible_stops",
            "share",
            Text(
                "Share of distinct served stops the agency declares wheelchair accessible.",
                "Part des arrêts distincts desservis que la société de transport déclare "
                "accessibles en fauteuil roulant.",
            ),
            ranking_kinds=(),
        ),
    ),
)
