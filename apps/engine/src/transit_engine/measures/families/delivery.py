"""Service delivered family: trips run, cancellations, missing trips, hours and boundaries."""

from __future__ import annotations

from dataclasses import replace
from typing import Any

import duckdb

from transit_engine.clean_manifest import SCHEDULED_STOP_TIMES, STOP_EVENTS, TRIP_DAYS
from transit_engine.histogram import DELAY_BIN_SECONDS
from transit_engine.histogram import percentile as _percentile
from transit_engine.measures.model import (
    BOUNDARIES,
    DELIVERY_COLUMNS,
    DEPARTURE_SECONDS,
    MIN_CANCELLATION_NOTICES,
    MIN_SERVICE_DELIVERED_TRIPS,
    SERVICE_DELIVERED_ID,
    Batch,
    Departure,
    EntityKey,
    EntityKind,
    Family,
    Measure,
    Question,
    Text,
    compute_state,
    coverage_evidence,
    format_gtfs_time,
    single_day_departure,
)
from transit_engine.measures.window import (
    ReadWindow,
    cuts,
    entity_sql,
    grouped_batches,
    route_type_clause,
)
from transit_engine.series import local_hour_sql
from transit_engine.store import ROUTE_WITHOUT_LIVE_DATA, table_scan, trip_without_live_data_sql

DELIVERY_EXCLUDED = ("added", ROUTE_WITHOUT_LIVE_DATA, "capture_gap")
DELIVERY_AGGREGATES = {
    "scheduled": "count(*) FILTER (state <> 'added')",
    "eligible": "count(*) FILTER (eligible)",
    **{
        state: f"count(*) FILTER (state = '{state}')"
        for state in ("ran", "cancelled", "missing", "unconfirmed", "not_measured", "added")
    },
    "route_without_live_data": "count(*) FILTER (without_live_data)",
    "capture_gap": "count(*) FILTER (capture_gap)",
    "cancellation_notices": "count(lead_seconds)",
    "cancellations_announced_after_departure": "count(*) FILTER (lead_seconds < 0)",
    "trips_with_duration": "count(duration) FILTER (eligible)",
    "scheduled_seconds": "coalesce(sum(duration) FILTER (eligible), 0)",
    "ran_seconds": "coalesce(sum(duration) FILTER (state = 'ran'), 0)",
}

BOUNDARY_COUNTS = Text(
    "Counts how often the day’s first or last scheduled departure ran for a chosen line and "
    "day type. All trips tied at that scheduled time count, and at least "
    f"{MIN_SERVICE_DELIVERED_TRIPS} eligible trips are required. Evidence lists the "
    "scheduled departure time and run counts by date.",
    "Compte à quelle fréquence le premier ou le dernier départ prévu de la journée a été "
    "effectué pour une ligne et un type de jour choisis (avec une direction au besoin). "
    "Tous les trajets prévus à cette heure comptent, et il faut au moins "
    f"{MIN_SERVICE_DELIVERED_TRIPS} trajets admissibles. Les données indiquent l’heure "
    "prévue et les trajets effectués par date.",
)
BOUNDARY_LIMITS = Text(
    "It cannot tell the exact time the trip actually departed, only whether it was confirmed. "
    "Dates with no scheduled departure add no trip.",
    "Elle ne révèle pas l’heure réelle du départ, seulement s’il a été confirmé. Les dates "
    "sans départ prévu n’ajoutent aucun trajet.",
)
STOP_DELIVERY_COUNTS = Text(
    "For this stop, each trip scheduled to call here counts once, even if it calls twice. "
    "An outcome applies to the whole trip. A trip that ran may have been confirmed "
    "at another stop.",
    "Ce bilan compte une fois chaque trajet dont l’horaire prévoit un passage à cet arrêt, même "
    "s’il y passe deux fois. L’issue s’applique au trajet entier. Un trajet effectué peut avoir "
    "été confirmé à un autre arrêt.",
)


def service_delivered_rows(
    conn: duckdb.DuckDBPyConnection,
    _family: Family,
    paths: dict[str, list[str]],
    question: Question,
    version: str,
    group: EntityKind | None,
) -> dict[EntityKey, Batch]:
    hour_sql = local_hour_sql(conn, "scheduled_start_utc", question.start, question.end)
    trip_cut = replace(question, stop=None) if question.stop is not None else question
    cut_sql, filters = cuts(trip_cut, hour_sql)
    stop_join = ""
    stop_params: list[object] = []
    if question.stop is not None:
        # A scheduled trip's stop rows keep its timetable, including untimed calls.
        # A semi join keeps one trip instance even if it calls at the stop twice.
        stop_scan = table_scan(
            paths[STOP_EVENTS],
            city=question.city,
            version=version,
            start=question.start,
            end=question.end,
        )
        stop_join = f"""
            SEMI JOIN (
                SELECT service_date, trip_id {stop_scan.from_where} AND stop_id = ?
            ) stops USING (service_date, trip_id)
        """
        stop_params = [*stop_scan.params, question.stop]
    rt_clause, rt_params = route_type_clause(question.route_type, version)
    trip_scan = table_scan(
        paths[TRIP_DAYS],
        city=question.city,
        version=version,
        start=question.start,
        end=question.end,
    )
    trips_sql = f"""
        SELECT service_date, trip_id, route_id, direction_id, scheduled_start_utc, state,
            route_has_live_data,
            {trip_without_live_data_sql()} AS without_live_data,
            state_reason IS NOT DISTINCT FROM 'capture_gap' AS capture_gap,
            state IN ('ran', 'cancelled', 'missing') AS eligible,
            CASE WHEN state = 'cancelled'
                THEN epoch(scheduled_start_utc - cancellation_notice_utc) END AS lead_seconds
        FROM {trip_scan.relation} {stop_join}
        WHERE {trip_scan.where} AND {cut_sql} {rt_clause}
    """
    parameters = [
        *trip_scan.relation_params, *stop_params, *trip_scan.where_params, *filters, *rt_params
    ]
    counters = dict(DELIVERY_AGGREGATES)
    if group:
        counters["live_candidates"] = "count(*) FILTER (state <> 'added' AND route_has_live_data)"
    if group and SCHEDULED_STOP_TIMES in paths:
        counters["squared_duration"] = (
            "coalesce(sum(duration::HUGEINT * duration) FILTER (eligible), 0)"
        )
    aggregates = ", ".join(counters.values())
    trip_ids = single_day_departure(question)
    routes = (
        "list(DISTINCT route_id) FILTER (state <> 'added' AND route_id IS NOT NULL)"
        if group
        else "list(DISTINCT trip_id) FILTER (state <> 'added')"
        if trip_ids
        else "NULL"
    )
    duration_sql = "SELECT trips.*, NULL::BIGINT AS duration FROM trips"
    duration_params: list[object] = []
    if SCHEDULED_STOP_TIMES in paths:
        schedule_filters: list[str] = []
        schedule_params: list[object] = []
        if question.line is not None:
            schedule_filters.append("AND route_id = ?")
            schedule_params.append(question.line)
        if question.lines:
            schedule_filters.append("AND route_id = ANY(?)")
            schedule_params.append(list(question.lines))
        if question.direction is not None:
            schedule_filters.append("AND direction_id = ?")
            schedule_params.append(question.direction)
        sched_scan = table_scan(
            paths[SCHEDULED_STOP_TIMES],
            city=question.city,
            version=version,
            start=question.start,
            end=question.end,
        )
        duration_sql = f"""
            SELECT trips.*, CASE WHEN last_time >= first_time
                THEN last_time - first_time END AS duration
            FROM trips LEFT JOIN (
                SELECT service_date, trip_id,
                    arg_min(coalesce(scheduled_departure_seconds, scheduled_arrival_seconds),
                        stop_sequence) AS first_time,
                    arg_max(coalesce(scheduled_arrival_seconds, scheduled_departure_seconds),
                        stop_sequence) AS last_time
                {sched_scan.from_where} {" ".join(schedule_filters)}
                GROUP BY service_date, trip_id
            ) times USING (service_date, trip_id)
        """
        duration_params = [*sched_scan.params, *schedule_params]
    entity = entity_sql(group, question.group, hour_sql)
    boundaries = question.stop is None and (
        question.line is not None if group is None else question.measure in BOUNDARIES
    )
    boundary_sql = ""
    boundary_rows = ""
    if (
        boundaries
        and question.group != "departure"
        and (question.day_type or question.group)
        and question.hour is None
        and question.hour_range() is None
        and question.departure is None
    ):
        partition = ", route_id" if group == "line" else ""
        if question.group == "direction":
            partition = ", direction_id"
        boundary_sql = f"""
            , scheduled AS (
                SELECT *, {entity} AS entity, ({DEPARTURE_SECONDS})::BIGINT AS departure_seconds
                FROM trips WHERE state <> 'added'
            ), bounds AS (
                SELECT *, min(departure_seconds) OVER day AS first_start,
                    max(departure_seconds) OVER day AS last_start
                FROM scheduled
                WINDOW day AS (PARTITION BY service_date{partition})
            )
        """
        boundary_rows = """
            UNION ALL
            SELECT entity, NULL, NULL, NULL, row(measure, service_date, departure_seconds,
                count(*),
                count(*) FILTER (eligible), count(*) FILTER (state = 'ran'),
                count(*) FILTER (state = 'unconfirmed'),
                count(*) FILTER (without_live_data), count(*) FILTER (capture_gap))
            FROM bounds, LATERAL (VALUES ('first_trip', first_start), ('last_trip', last_start))
                AS edge(measure, start_seconds)
            WHERE departure_seconds = start_seconds
            GROUP BY entity, measure, service_date, departure_seconds
        """
    rows = conn.execute(
        f"""
        WITH trips AS ({trips_sql}), durations AS ({duration_sql})
        {boundary_sql}
        SELECT {entity} AS entity,
            floor(lead_seconds / {DELAY_BIN_SECONDS})::BIGINT * {DELAY_BIN_SECONDS}
                AS lower_edge, {routes}, row({aggregates}), NULL
        FROM durations GROUP BY entity, lower_edge
        {boundary_rows}
        """,
        [*parameters, *duration_params],
    ).fetchall()
    grouped = bool(group or question.group)
    groups = grouped_batches(
        [
            (key, edge, None if trip_ids else routes, *values)
            for key, edge, routes, values, _ in rows
            if values is not None
        ],
        counters,
        "cancellation_notices",
        grouped,
    )
    for key, _, identifiers, _, boundary in rows:
        if identifiers and trip_ids:
            groups[()].trip_ids.update(identifiers)
        if boundary is not None:
            measure, day, seconds, *counts = boundary
            groups[tuple(key) if grouped else ()].departures.append(
                Departure(measure, day.isoformat(), format_gtfs_time(seconds), *counts)
            )
    for batch in groups.values():
        batch.departures.sort(
            key=lambda row: (row.service_date, row.measure, row.scheduled_departure)
        )
    return groups


def delivery_answer(
    family: Family,
    selected: tuple[Measure, ...],
    totals: Batch,
    window: ReadWindow,
    *,
    hour: int | None = None,
    hour_range: tuple[int, int] | None = None,
) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
    counts = totals.counts
    histogram = totals.histogram
    departures = totals.departures
    included = window.included
    missing_days = window.no_days_measured
    scheduled_with_live = counts["scheduled"] - counts["route_without_live_data"]

    def trip_state(sample: int) -> str:
        return compute_state(
            family,
            sample,
            scheduled_with_live,
            counts["capture_gap"],
            counts["route_without_live_data"],
            missing_days,
            coverage_sample=counts["eligible"],
        )

    state = trip_state(counts["eligible"])
    coverage = coverage_evidence(family, counts["eligible"], scheduled_with_live)
    by_boundary: dict[str, dict[str, Any]] = {}
    values: dict[str, float | None] = {}
    states = {}
    samples = {}
    for measure in selected:
        assert measure.ratio is not None
        numerator, denominator = measure.ratio
        top, bottom = counts[numerator], counts[denominator]
        measure_state = state
        sample = bottom
        if measure.id == "service_hours":
            sample = counts["trips_with_duration"] if bottom else 0
            measure_state = trip_state(sample)
        elif measure.id in BOUNDARIES:
            edge = [departure for departure in departures if departure.measure == measure.id]
            top, bottom = sum(row.ran for row in edge), sum(row.eligible for row in edge)
            sample = bottom
            without_live = sum(row.route_without_live_data for row in edge)
            boundary_total = sum(row.scheduled for row in edge) - without_live
            measure_state = compute_state(
                family, bottom, boundary_total, sum(row.capture_gap for row in edge),
                without_live, missing_days,
            )
            by_boundary[measure.id] = coverage_evidence(family, bottom, boundary_total)
        if coverage.get("coverage_reason"):
            measure_state = state
        states[measure.id] = measure_state
        samples[measure.id] = sample
        values[measure.id] = top / bottom if measure_state == "measured" else None
    notices = counts["cancellation_notices"]
    states["median_cancellation_lead_seconds"] = (
        "not_measured" if missing_days
        else "too_few_to_judge" if notices < MIN_CANCELLATION_NOTICES
        else "measured"
    )
    delivery_counts: dict[str, int | float | None] = {
        key: counts[key] if included else None
        for key in DELIVERY_COLUMNS
        if key not in (*DELIVERY_EXCLUDED, "scheduled_hours", "ran_hours")
    }
    for label, key in (("scheduled_hours", "scheduled_seconds"), ("ran_hours", "ran_seconds")):
        delivery_counts[label] = counts[key] / 3600 if counts["trips_with_duration"] else None
    if not any(SCHEDULED_STOP_TIMES in measure.extra_tables for measure in selected):
        delivery_counts["trips_with_duration"] = None
    evidence = {
        "counts": delivery_counts,
        # Keep unconfirmed in the state reconciliation and show why it is outside the rate.
        "excluded": {
            key: counts[key] if included else None for key in (*DELIVERY_EXCLUDED, "unconfirmed")
        },
        **(
            by_boundary[selected[0].id]
            if len(selected) == 1 and selected[0].id in by_boundary
            and not coverage.get("coverage_reason") else coverage
        ),
        **({"boundary_coverage": by_boundary} if by_boundary else {}),
        "share_unconfirmed": (
            counts["unconfirmed"] / scheduled_with_live if scheduled_with_live else None
        ),
        "median_cancellation_lead_seconds": (
            _percentile(sorted(histogram.items()), notices, 50, continuous=True)
            if states["median_cancellation_lead_seconds"] == "measured" else None
        ),
        "cancellation_lead_state": states["median_cancellation_lead_seconds"],
        "boundary_departures": [row._asdict() for row in departures] if departures else None,
        "measure_states": states,
    }
    return states[selected[0].id] if len(selected) == 1 else state, values, evidence, samples


SERVICE_DELIVERED = Family(
    id=SERVICE_DELIVERED_ID,
    label=Text("Service delivered", "Service effectué"),
    method_version="service-delivered-v2",
    since="2026-11-22",
    tables=(TRIP_DAYS,),
    query=service_delivered_rows,
    evaluator=delivery_answer,
    minimum_sample=MIN_SERVICE_DELIVERED_TRIPS,
    coverage=(0.50, 0.80),
    ranking_floors={"line": {"eligible": 30}},
    counts=Text(
        "Each scheduled trip counts once, and rates use trips whose outcome is known: "
        "ran, cancelled or missing. A trip counts as having run if at least one stop was "
        f"confirmed. At least {MIN_SERVICE_DELIVERED_TRIPS} trips with a known outcome are "
        "needed so one trip cannot move the share by more than five percentage points.",
        "Chaque trajet prévu compte une fois, et les taux utilisent les trajets dont l’issue "
        "est connue\u00a0: effectué, annulé ou manquant. Un trajet est compté comme effectué "
        f"s’il a au moins un arrêt confirmé. Il faut au moins {MIN_SERVICE_DELIVERED_TRIPS} "
        "trajets dont l’issue est connue pour qu’un seul trajet ne déplace pas la part de "
        "plus de cinq points de pourcentage.",
    ),
    exclusions=Text(
        "Added trips, lines without live data, data interruptions and unconfirmed trips stay out "
        "of the rate and are shown separately. Unconfirmed trips appeared in the feed without a "
        "confirmed stop, so they count as neither run nor missing.",
        "Les trajets ajoutés, les lignes sans données en direct, les interruptions de la "
        "réception et les trajets non confirmés sont exclus du taux et présentés à part. Les "
        "trajets non confirmés ont été vus sans arrêt confirmé\u00a0; ils ne sont donc comptés ni "
        "comme "
        "effectués ni comme manquants.",
    ),
    limits=Text(
        "It cannot tell whether a trip served every scheduled stop or how many riders were on "
        "board.",
        "Elle ne dit pas si le trajet a desservi tous ses arrêts prévus ni combien d’usagers "
        "étaient à bord.",
    ),
    measures=(
        Measure(
            "trips_run",
            "share",
            Text(
                "Share of scheduled trips with a known outcome that ran.",
                "Part des trajets prévus à l’issue connue qui ont été effectués.",
            ),
            ratio=("ran", "eligible"),
        ),
        Measure(
            "cancelled_trips",
            "share",
            Text(
                "Share of scheduled trips with a known outcome that the agency marked cancelled.",
                "Part des trajets prévus à l’issue connue que la société de transport a marqués "
                "annulés.",
            ),
            counts=Text(
                "Counts cancelled trips and estimates the median advance notice before scheduled "
                "departure. Notice 30 minutes ahead is +30 minutes; negative offsets mark "
                "notices issued after scheduled start and are counted separately.",
                "Compte les trajets annulés et estime le préavis médian avant le départ prévu. "
                "Un avis donné 30 minutes à l’avance vaut +30 minutes\u00a0; un délai négatif "
                "indique "
                "un avis publié après le départ prévu, compté à part.",
            ),
            limits=Text(
                "It cannot tell when riders saw the cancellation, only when the feed published "
                "it. Cancellations without a notice time have no lead time.",
                "Elle ne dit pas quand les usagers ont appris l’annulation, seulement quand le "
                "flux l’a publiée. Sans heure d’avis, le préavis ne peut pas être calculé.",
            ),
            percentile=50,
            ratio=("cancelled", "eligible"),
            worst_first_descending=True,
        ),
        Measure(
            "missing_trips",
            "share",
            Text(
                "Share of scheduled trips with a known outcome that were never seen although data "
                "kept arriving.",
                "Part des trajets prévus à l’issue connue qui n’ont jamais été vus alors que les "
                "données arrivaient sans interruption.",
            ),
            ratio=("missing", "eligible"),
            worst_first_descending=True,
        ),
        Measure(
            "service_hours",
            "share",
            Text(
                "Share of scheduled service hours covered by trips that ran.",
                "Part des heures de service prévues couverte par les trajets effectués.",
            ),
            counts=Text(
                "Adds scheduled durations for trips that ran and divides by all eligible "
                "scheduled hours. Each trip’s duration runs from its first timed stop’s "
                "departure to its last timed stop’s arrival, using the other time at either end "
                f"if needed. At least {MIN_SERVICE_DELIVERED_TRIPS} eligible trips with a "
                "usable duration are required.",
                "Additionne les durées prévues des trajets effectués et les divise par "
                "l’ensemble des heures prévues admissibles. La durée d’un trajet va du départ "
                "du premier arrêt horodaté à l’arrivée au dernier, en prenant l’autre heure au "
                f"besoin. Il faut au moins {MIN_SERVICE_DELIVERED_TRIPS} trajets admissibles "
                "dotés d’une durée utilisable.",
            ),
            limits=Text(
                "It cannot establish actual time in service because durations come from the "
                "timetable. Trips without a usable scheduled duration add no hours.",
                "Elle ne mesure pas la durée réelle du service parce que les durées proviennent "
                "de l’horaire. Les trajets sans durée prévue utilisable n’ajoutent aucune heure.",
            ),
            ratio=("ran_seconds", "scheduled_seconds"),
            extra_tables=(SCHEDULED_STOP_TIMES,),
        ),
        Measure(
            "first_trip",
            "share",
            Text(
                "Share of days when the first scheduled departure ran.",
                "Part des journées où le premier départ prévu a été effectué.",
            ),
            counts=BOUNDARY_COUNTS,
            limits=BOUNDARY_LIMITS,
            ratio=("ran", "eligible"),
        ),
        Measure(
            "last_trip",
            "share",
            Text(
                "Share of days when the last scheduled departure ran.",
                "Part des journées où le dernier départ prévu a été effectué.",
            ),
            counts=BOUNDARY_COUNTS,
            limits=BOUNDARY_LIMITS,
            ratio=("ran", "eligible"),
        ),
    ),
)
