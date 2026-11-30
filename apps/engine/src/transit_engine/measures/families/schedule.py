"""Schedule-anchored families: service offered, clear run and accessibility."""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterable
from dataclasses import replace
from datetime import date
from typing import Any

import duckdb

from transit_engine.clean_manifest import (
    FEED_POLLS,
    SCHEDULED_STOP_TIMES,
    SEGMENT_RUNS,
    SEGMENT_RUNS_VERSION,
    TRIP_DAYS,
)
from transit_engine.corridors import MIN_SEGMENT_RUNS, SEGMENT_RUNS_SQL
from transit_engine.measures.model import (
    ACCESSIBILITY_ID,
    CLEAR_RUN_ID,
    CLEAR_RUN_TIME_LOST,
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
)
from transit_engine.schedule import MIN_TRIPS_PER_HOUR, PERIODS, period_sql, periods_text
from transit_engine.series import DAY_TYPES as _DAY_TYPES
from transit_engine.series import HOUR_GROUPS, day_type_sql, local_hour_sql
from transit_engine.series import LOCAL_HOUR as _LOCAL_HOUR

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
    if hourly:
        period_hours = "1"
    elif question.hour is not None:
        count += " FILTER (local_hour = ?)"
        parameters.append(question.hour)
        period_hours = "1"
    elif (hours := question.hour_range()) is not None:
        clause, bounds = hour_range_sql("local_hour", hours)
        count += f" FILTER ({clause})"
        parameters.extend(bounds)
        period_hours = (
            "CASE period "
            + " ".join(
                f"WHEN '{p.id}' THEN "
                f"{sum(1 for h in range(p.start_hour, p.end_hour) if hour_in_range(h, hours))}"
                for p in PERIODS
            )
            + " END"
        )
    entity = entity_sql(None, question.group, "local_hour")
    rows = conn.execute(
        f"""
        WITH timetable AS (
            SELECT service_date, route_id, direction_id, stop_id, trip_id,
                coalesce(scheduled_departure_utc, scheduled_arrival_utc) AS stop_time,
                min(stop_time) OVER (PARTITION BY service_date, trip_id) AS scheduled_start_utc
            FROM read_parquet(?, hive_partitioning = false)
            WHERE provider = ? AND cleaning_version = ? AND service_date BETWEEN ? AND ?
                AND route_id IS NOT NULL
        ), departures AS (
            SELECT service_date, route_id, direction_id,
                {_LOCAL_HOUR.format("min(stop_time)")} AS local_hour
            FROM timetable WHERE stop_time IS NOT NULL AND {cut}
            GROUP BY service_date, route_id, direction_id, trip_id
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
        [
            paths[family.tables[0]],
            question.city,
            version,
            question.start,
            question.end,
            *parameters,
        ],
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
    selected: tuple[Measure, ...],
    offered: list[OfferedCounts],
    included: list[str],
    missing_days: bool,
    hour: int | None,
    *,
    hour_range: tuple[int, int] | None = None,
    schedule_units: set[tuple[str, str, int | None]] | None = None,
) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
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


def _evaluate_offered(
    _family: Family,
    selected: tuple[Measure, ...],
    totals: Batch,
    window: ReadWindow,
    hour: int | None,
    hour_range: tuple[int, int] | None,
) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
    return offered_answer(
        selected, totals.offered, window.included, window.no_days_measured, hour,
        hour_range=hour_range,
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
        "pour chaque ligne et direction aux dates où l’horaire publié inclut cette ligne; une "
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
    evaluator=_evaluate_offered,
    columns=OFFERED_COLUMNS,
    evidence_columns=OFFERED_EVIDENCE,
)


def clear_run_rows(
    conn: duckdb.DuckDBPyConnection,
    family: Family,
    paths: dict[str, list[str]],
    question: Question,
    version: str,
    group: EntityKind | None,
) -> dict[EntityKey, Batch]:
    hour = local_hour_sql(conn, "scheduled_departure_at", question.start, question.end)
    cut, parameters = cuts(question, hour)
    window = [question.city, version, question.start, question.end]
    if question.route_type is not None:
        cut += """ AND (service_date, trip_id) IN (
            SELECT service_date, trip_id FROM read_parquet(?, hive_partitioning = false)
            WHERE provider = ? AND cleaning_version = ? AND service_date BETWEEN ? AND ?
                AND route_type = ?
        )"""
        parameters.extend((paths[TRIP_DAYS], *window, question.route_type))
    runs = SEGMENT_RUNS_SQL.format(
        cut=f"route_id IS NOT NULL AND ({cut})", trip_identity="trip_id,"
    )
    rows = conn.execute(
        f"""
        WITH {runs}, timed_runs AS (
            SELECT *, exclusion IS NULL AND observed_seconds > 0 AS timed FROM runs
        )
        SELECT row(route_id, direction_id, from_stop, to_stop),
            histogram(observed_seconds) FILTER (timed),
            count(*) AS scheduled_runs,
            count(*) FILTER (timed) AS observed_runs,
            count(DISTINCT (service_date, trip_id)) FILTER (timed) AS trips_counted,
            coalesce(sum(observed_seconds) FILTER (timed), 0) AS observed_seconds,
            count(*) FILTER (exclusion = 'route_without_live_data') AS without_live,
            count(*) FILTER (exclusion = 'cancelled') AS cancelled,
            count(*) FILTER (exclusion = 'capture_gap') AS capture_gap
        FROM timed_runs GROUP BY route_id, direction_id, from_stop, to_stop
        """,
        [paths[FEED_POLLS], *window, paths[SEGMENT_RUNS], *window, *parameters],
    ).fetchall()
    names = (
        "scheduled_runs", "observed_runs", "trips_counted", "observed_seconds",
        "route_without_live_data", "cancelled", "capture_gap",
    )
    return {
        tuple(key): Batch(
            counts=Counter(dict(zip(names, counts, strict=True))),
            histogram=Counter(histogram or {}),
        )
        for key, histogram, *counts in rows
    }


CLEAR_RUN = Family(
    id=CLEAR_RUN_ID,
    label=Text("Clear run", "Parcours fluide"),
    method_version="clear-run-v1",
    since="2026-11-27",
    tables=(SEGMENT_RUNS, FEED_POLLS),
    minimum_cleaning_version=SEGMENT_RUNS_VERSION,
    minimum_sample=MIN_SEGMENT_RUNS,
    coverage=(0.25, 0.50),
    query=clear_run_rows,
    counts=Text(
        "Sorts eligible stop-to-stop times for the same line and direction. The clear run "
        "is the observed time at the fastest tenth's boundary. Time lost is the exact median "
        "minus that time. At least 20 runs are needed. By default, the scheduled departure "
        "at the first stop must fall from 06:00 up to midnight in the local time zone.",
        "Classe les durées admissibles entre deux arrêts pour la même ligne et la même direction. "
        "Le parcours fluide est la durée observée à la limite du dixième le plus rapide. "
        "Le temps perdu est la médiane exacte moins cette durée. Il faut au moins 20 parcours. "
        "Par défaut, le départ prévu au premier arrêt doit tomber de 6 h à minuit, heure locale.",
    ),
    exclusions=Text(
        "Uses consecutive stop observations with comparable timing sources and continuous "
        "feed coverage. Runs with missing readings, equal timestamps or implausible times "
        "are left out.",
        "Utilise les signalements à deux arrêts consécutifs, de source comparable, avec une "
        "collecte continue. Les parcours aux relevés manquants, aux heures identiques ou aux "
        "durées invraisemblables sont exclus.",
    ),
    limits=Text(
        "A run can include time spent stopped at one end. The result locates extra time "
        "on the stretch. It cannot identify the cause, and a slowdown shared by all trips "
        "is already part of the reference.",
        "Un parcours peut inclure le temps passé à l’un des deux arrêts. Le résultat situe "
        "le temps supplémentaire sur le tronçon. Il ne précise pas la cause, et un "
        "ralentissement commun à tous les trajets fait déjà partie de la référence.",
    ),
    measures=(Measure(
        CLEAR_RUN_TIME_LOST,
        "seconds",
        Text(
            "Extra time on a typical trip compared with the fastest tenth of observed runs.",
            "Temps supplémentaire d’un trajet typique par rapport au dixième le plus rapide "
            "des parcours observés.",
        ),
        ranking_kinds=(),
    ),),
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
    window = [question.city, version, question.start, question.end]
    if TRIP_DAYS in paths:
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
                filters.append(f"({_LOCAL_HOUR.format('t.scheduled_start_utc')}) = ?")
                parameters.append(value)
            elif name == "stop":
                filters.append(
                    "EXISTS (SELECT 1 FROM read_parquet(?, hive_partitioning = false) s"
                    " WHERE s.provider = t.provider AND s.cleaning_version = t.cleaning_version"
                    " AND s.service_date = t.service_date AND s.trip_id = t.trip_id"
                    " AND s.stop_id = ?)"
                )
                parameters.extend([paths[SCHEDULED_STOP_TIMES], value])
        if (hours := question.hour_range()) is not None:
            clause, bounds = hour_range_sql(_LOCAL_HOUR.format("t.scheduled_start_utc"), hours)
            filters.append(clause)
            parameters.extend(bounds)
        trips = conn.execute(
            f"""
            SELECT count(*),
                count(*) FILTER (WHERE wheelchair_accessible = 1),
                count(*) FILTER (WHERE wheelchair_accessible = 2),
                count(*) FILTER (WHERE wheelchair_accessible = 0)
            FROM read_parquet(?, hive_partitioning = false) t
            WHERE t.provider = ? AND t.cleaning_version = ?
                AND t.service_date BETWEEN ? AND ? AND t.state <> 'added'
                AND {" AND ".join(filters) or "true"}
            """,
            [paths[TRIP_DAYS], *window, *parameters],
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
        hour = _LOCAL_HOUR.format("coalesce(s.scheduled_departure_utc, s.scheduled_arrival_utc)")
        cut, parameters = cuts(question, hour)
        rows = conn.execute(
            f"""
            SELECT s.stop_id, max(s.service_date),
                arg_max_null(s.wheelchair_boarding, s.service_date)
            FROM read_parquet(?, hive_partitioning = false) s
            WHERE s.provider = ? AND s.cleaning_version = ?
                AND s.service_date BETWEEN ? AND ? AND s.stop_id IS NOT NULL AND {cut}
            GROUP BY s.stop_id
            """,
            [paths[SCHEDULED_STOP_TIMES], *window, *parameters],
        ).fetchall()
        result.stop_accessibility = {stop: (day, value) for stop, day, value in rows}
    return {(): result}


def accessibility_answer(
    selected: tuple[Measure, ...], totals: Batch, window: ReadWindow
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


def _evaluate_accessibility(
    _family: Family,
    selected: tuple[Measure, ...],
    totals: Batch,
    window: ReadWindow,
    _hour: int | None,
    _hour_range: tuple[int, int] | None,
) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
    return accessibility_answer(selected, totals, window)


ACCESSIBILITY = Family(
    id=ACCESSIBILITY_ID,
    label=Text("Accessibility", "Accessibilité"),
    method_version="accessibility-v2",
    since="2026-11-22",
    tables=(TRIP_DAYS, SCHEDULED_STOP_TIMES),
    query=accessibility_rows,
    evaluator=_evaluate_accessibility,
    minimum_sample=1,
    minimum_cleaning_version=8,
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
