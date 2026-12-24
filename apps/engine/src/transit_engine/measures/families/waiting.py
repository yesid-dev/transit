"""Waiting and gaps family: headways, bunching, long gaps and excess wait time."""

from __future__ import annotations

from collections import Counter
from dataclasses import replace
from typing import Any

import duckdb

from transit_engine.capture import (
    MAX_POLL_AGE_SECONDS,
    MAX_POLL_SPACING_SECONDS,
    POLL_COVERAGE_SQL,
)
from transit_engine.clean_manifest import FEED_POLLS, STOP_EVENTS, TRIP_DAYS
from transit_engine.measures.model import (
    EVIDENCE_COLUMNS,
    WAITING_ID,
    Batch,
    EntityKey,
    EntityKind,
    Family,
    Measure,
    Question,
    Text,
    compute_state,
    coverage_evidence,
    fr_pct,
)
from transit_engine.measures.window import (
    ReadWindow,
    cuts,
    entity_sql,
    grouped_batches,
    route_type_clause,
)
from transit_engine.schedule import (
    BUNCHING_FRACTION,
    FREQUENT_HEADWAY_SECONDS,
    FREQUENT_SPAN_SECONDS,
    LONG_GAP_MULTIPLE,
    MIN_OBSERVED_HEADWAYS,
    PERIODS,
    periods_text,
)
from transit_engine.series import local_epoch_us_sql, local_offset_periods
from transit_engine.store import table_scan

WAITING_EXCLUDED = {
    "unknown_direction": Text(
        "Scheduled stops with unknown direction", "Arrêts prévus de direction inconnue"
    ),
    "route_without_live_data": Text("Pairs without live data", "Paires sans données en direct"),
    "non_frequent": Text("Pairs outside frequent periods", "Paires hors des périodes fréquentes"),
    "missing_observation": Text(
        "Scheduled headways ending without an observation",
        "Intervalles prévus se terminant sans observation",
    ),
    "capture_gap": Text(
        "Observed headways with interrupted data",
        "Intervalles observés avec réception interrompue",
    ),
    "unknown_passage": Text(
        "Covered intervals with an unobserved passage",
        "Intervalles couverts avec un passage non observé",
    ),
}
WAITING_COLUMNS = {
    "scheduled_headways": Text("Scheduled headways", "Intervalles prévus"),
    "frequent_headways": Text(
        "Scheduled headways with live data in frequent periods",
        "Intervalles prévus avec données en direct en période fréquente",
    ),
    "covered_scheduled_headways": Text(
        "Scheduled headways in comparable windows",
        "Intervalles prévus dans les fenêtres comparables",
    ),
    "observed_headways": Text("Observed headways", "Intervalles observés"),
    "observed_trip_pairs": Text(
        "Distinct observed trip pairs", "Paires de trajets observés distinctes"
    ),
    "scheduled_seconds": Text("Covered scheduled seconds", "Secondes prévues couvertes"),
    "observed_seconds": Text("Covered observed seconds", "Secondes observées couvertes"),
    "wait_weight": Text(
        "Scheduled seconds used to weight excess wait",
        "Secondes prévues servant à pondérer l’attente excédentaire",
    ),
    "weighted_excess": Text(
        "Sum of period excess waits weighted by scheduled seconds",
        "Somme des attentes excédentaires par période, pondérées par les secondes prévues",
    ),
    "scheduled_squared_seconds": Text(
        "Sum of squared scheduled headways", "Somme des carrés des intervalles prévus"
    ),
    "observed_squared_seconds": Text(
        "Sum of squared observed headways", "Somme des carrés des intervalles observés"
    ),
    "bunching": Text("Bunched headways", "Véhicules trop rapprochés"),
    "long_gaps": Text("Long headways", "Intervalles prolongés"),
    **WAITING_EXCLUDED,
}

_WAITING_PERIOD_KEYS = "service_date, route_id, direction_id, stop_id, period"


def _waiting_schedule_summary(
    aggregates: str, entity: str, routes: str, counters: dict[str, str], *, by_stop: bool = False
) -> tuple[str, str]:
    keys = _WAITING_PERIOD_KEYS
    # For distinct, whole-second passages, the positive gaps telescope to the
    # first-to-last span. Keep the ordered calculation for ties, fractional
    # times, or periods where a line's live status differs between trips.
    periods = f"""
        schedule_summary AS (
            SELECT {keys}, count(*) AS scheduled_stops,
                count(*) FILTER (route_has_live_data) AS live_candidates,
                count(*) FILTER (NOT has_observation)
                    - (NOT arg_min(has_observation, event_at))::INTEGER AS missing_after_first,
                (max(event_at) - min(event_at)) / 1000000 AS span_seconds,
                direction_id IS NULL OR (
                    count(DISTINCT event_at) = count(*)
                    AND bool_and(event_at % 1000000 = 0)
                    AND live_candidates IN (0, scheduled_stops)
                ) AS simple
            FROM scheduled_periods GROUP BY {keys}
        ), irregular_pairs AS (
            SELECT p.* EXCLUDE (local_at, trip_order),
                ((event_at - lag(event_at) OVER schedule) / 1000000)::BIGINT AS headway
            FROM scheduled_periods p SEMI JOIN (SELECT * FROM schedule_summary WHERE NOT simple) s
                USING ({keys})
            WINDOW schedule AS (PARTITION BY {keys} ORDER BY event_at, trip_order, stop_sequence)
        ), simple_frequency AS (
            SELECT {keys}, span_seconds / (scheduled_stops - 1) AS scheduled_mean
            FROM schedule_summary
            WHERE simple AND scheduled_stops > 1 AND direction_id IS NOT NULL
                AND live_candidates > 0 AND span_seconds >= {FREQUENT_SPAN_SECONDS}
                AND scheduled_mean <= {FREQUENT_HEADWAY_SECONDS}
        ), irregular_frequency AS (
            SELECT {keys},
                avg(headway) FILTER (route_has_live_data AND headway > 0) AS scheduled_mean
            FROM irregular_pairs GROUP BY {keys}
            HAVING scheduled_mean <= {FREQUENT_HEADWAY_SECONDS}
                AND max(event_at) - min(event_at) >= {FREQUENT_SPAN_SECONDS * 1_000_000}
        ), frequent_periods AS (
            SELECT * FROM simple_frequency UNION ALL SELECT * FROM irregular_frequency
        )
    """
    totals = ", ".join(f"sum({name}) AS {name}" for name in counters)
    schedule_keys = "s.route_id, s.direction_id, s.stop_id" if by_stop else "s.route_id"
    passage_keys = "p.route_id, p.direction_id, p.stop_id" if by_stop else "p.route_id"
    evidence = f"""
        simple_evidence AS (
            SELECT {schedule_keys}, scheduled_stops, live_candidates,
                IF(s.direction_id IS NULL, 0, live_candidates) AS live_direction_stops,
                IF(s.direction_id IS NULL, scheduled_stops, 0) AS unknown_direction,
                IF(s.direction_id IS NULL, 0, scheduled_stops - 1) AS scheduled_headways,
                IF(scheduled_mean IS NULL, 0, scheduled_headways) AS frequent_headways,
                IF(live_candidates = 0, scheduled_headways, 0) AS route_without_live_data,
                scheduled_headways - frequent_headways - route_without_live_data AS non_frequent,
                IF(scheduled_mean IS NULL, 0, missing_after_first) AS missing_observation
            FROM schedule_summary s LEFT JOIN simple_frequency f USING ({keys})
            WHERE simple
        ), irregular_evidence AS (
            SELECT {passage_keys}, {aggregates}
            FROM (
                SELECT p.*, f.scheduled_mean IS NOT NULL AS frequent
                FROM irregular_pairs p LEFT JOIN irregular_frequency f USING ({keys})
            ) p
            GROUP BY {passage_keys}
        ), schedule_evidence AS (
            SELECT {entity} AS entity, {routes} AS routes, {totals}
            FROM (SELECT * FROM simple_evidence UNION ALL BY NAME SELECT * FROM irregular_evidence)
            GROUP BY entity
        )
    """
    return periods, evidence


def waiting_rows(
    conn: duckdb.DuckDBPyConnection,
    family: Family,
    paths: dict[str, list[str]],
    question: Question,
    version: str,
    group: EntityKind | None,
) -> dict[EntityKey, Batch]:
    trip_cut, trip_cut_params = cuts(
        replace(question, hour=None, departure=None), None, stop_sql=None
    )
    stop_cut = "AND s.stop_id = ?" if question.stop is not None else ""
    cut, cut_params = cuts(question, "local_hour")
    window = [question.city, version, question.start, question.end]
    entity = entity_sql(group, question.group, "local_hour")

    periods = local_offset_periods(conn, question.start, question.end)
    scheduled_local = local_epoch_us_sql(
        conn, "scheduled_at", question.start, question.end, periods=periods
    )
    observed_local = local_epoch_us_sql(
        conn, "observed_at", question.start, question.end, periods=periods
    )
    scheduled_start = (
        "scheduled_start_utc"
        if question.departure is not None or question.group == "departure" or group == "departure"
        else "NULL::TIMESTAMPTZ"
    )
    routes = "list(DISTINCT route_id)" if group else "NULL"
    # Both sequences reset at period boundaries so that, for example, a planned
    # overnight break cannot contribute its wait to the morning period.
    schedule_counts = {
        "scheduled_stops": "count(*)",
        "live_candidates": "count(*) FILTER (route_has_live_data)",
        "live_direction_stops": "count(direction_id) FILTER (route_has_live_data)",
        "unknown_direction": "count(*) FILTER (direction_id IS NULL)",
        "scheduled_headways": "count(*) FILTER (headway > 0)",
        "frequent_headways": "count(*) FILTER (frequent AND headway > 0)",
        "route_without_live_data": "count(*) FILTER (headway > 0 AND NOT route_has_live_data)",
        "non_frequent": "count(*) FILTER (headway > 0 AND route_has_live_data AND NOT frequent)",
        "missing_observation": "count(*) FILTER (frequent AND headway > 0 AND NOT has_observation)",
    }
    observed_counts = {
        "observed_headways": "count(*) FILTER (eligible)",
        "observed_trip_pairs": (
            "count(DISTINCT (service_date, least(previous_trip, trip_id), "
            "greatest(previous_trip, trip_id))) FILTER (eligible AND previous_trip <> trip_id)"
        ),
        "observed_seconds": "sum(headway) FILTER (eligible)",
        "observed_squared_seconds": "sum(headway * headway) FILTER (eligible)",
        "capture_gap": "count(*) FILTER (NOT covered)",
        "unknown_passage": "count(*) FILTER (covered AND NOT eligible)",
    }
    observed_counts.update(
        {m.id: f"count(*) FILTER (eligible AND ({m.band}))" for m in family.measures if m.band}
    )
    wait_counts: tuple[str, ...] = (
        "covered_scheduled_headways", "scheduled_seconds", "scheduled_squared_seconds",
    )
    if question.layer_map:
        layer_counts = ("scheduled_stops", "live_candidates", "live_direction_stops")
        schedule_counts = {
            key: schedule_counts[key] for key in (*layer_counts, "frequent_headways")
        }
        observed_counts = {"observed_headways": observed_counts["observed_headways"]}
        wait_counts = ()
    counters = (*schedule_counts, *observed_counts, *wait_counts)
    schedule_aggregates = ", ".join(f"{sql} AS {name}" for name, sql in schedule_counts.items())
    observed_aggregates = ", ".join(f"{sql} AS {name}" for name, sql in observed_counts.items())
    period_start = "CASE " + " ".join(
        f"WHEN local_hour < {p.end_hour} THEN {p.start_hour}" for p in PERIODS
    ) + " END"
    period = f"date_diff('day', DATE '1970-01-01', local_at::DATE) * 24 + ({period_start})"
    keys = _WAITING_PERIOD_KEYS
    schedule_sql = f"""
        scheduled_pairs AS (
            SELECT * EXCLUDE (local_at, trip_order), lag(event_at) OVER schedule AS previous_at,
                CASE WHEN direction_id IS NOT NULL
                    THEN ((event_at - previous_at) / 1000000)::BIGINT END AS headway
            FROM scheduled_periods
            WINDOW schedule AS (PARTITION BY {keys} ORDER BY event_at, trip_order, stop_sequence)
        ), frequent_periods AS (
            SELECT {keys},
                avg(headway) FILTER (route_has_live_data AND headway > 0) AS scheduled_mean
            FROM scheduled_pairs
            GROUP BY {keys}
            HAVING scheduled_mean <= {FREQUENT_HEADWAY_SECONDS}
                AND max(event_at) - min(event_at) >= {FREQUENT_SPAN_SECONDS * 1_000_000}
        )
    """
    schedule_evidence = f"""
        schedule_in_cut AS NOT MATERIALIZED (
            SELECT p.*, {entity} AS entity, f.scheduled_mean IS NOT NULL AS frequent
            FROM scheduled_pairs p LEFT JOIN frequent_periods f USING ({keys})
            WHERE {cut}
        ), schedule_evidence AS (
            SELECT entity, {routes} AS routes, {schedule_aggregates}
            FROM schedule_in_cut GROUP BY entity
        )
    """
    comparable_schedule = "SELECT * FROM schedule_in_cut WHERE frequent AND headway > 0"
    schedule_cut_params = cut_params
    if (
        group in (None, "line")
        and question.group in (None, "line_stop")
        and question.hour is None
        and question.hour_range() is None
        and question.departure is None
        and question.layer_hours() is None
    ):
        schedule_sql, schedule_evidence = _waiting_schedule_summary(
            schedule_aggregates, entity, routes, schedule_counts,
            by_stop=question.group == "line_stop",
        )
        comparable_schedule = f"""
            SELECT {entity} AS entity, {keys}, event_at, previous_at,
                ((event_at - previous_at) / 1000000)::BIGINT AS headway
            FROM (
                SELECT {keys}, event_at,
                    lag(event_at) OVER (PARTITION BY {keys} ORDER BY event_at) AS previous_at
                FROM scheduled_periods SEMI JOIN observed_windows USING ({keys})
            )
            WHERE headway > 0
        """
        schedule_cut_params = []
    # Each batch holds one service day. Share the projected scan across the
    # scheduled, observed and unknown passages for that day.
    trip_type, trip_type_params = route_type_clause(question.route_type, version)
    stop_scan = table_scan(
        paths[STOP_EVENTS],
        city=question.city,
        version=version,
        start=question.start,
        end=question.end,
        alias="s",
    )
    trip_scan = table_scan(
        paths[TRIP_DAYS],
        city=question.city,
        version=version,
        start=question.start,
        end=question.end,
    )
    rows = conn.execute(
        f"""
        WITH events AS MATERIALIZED (
            SELECT service_date, trip_order, stop_id, stop_sequence, route_id, direction_id,
                scheduled_start_utc, route_has_live_data,
                state IN ('ran', 'unconfirmed') AS might_have_run,
                CASE WHEN state <> 'added' THEN
                    coalesce(scheduled_arrival_utc, scheduled_departure_utc)
                END AS scheduled_at,
                CASE WHEN route_has_live_data AND direction_id IS NOT NULL
                    THEN observed_at_utc END AS observed_at
            FROM (
                SELECT s.service_date, t.trip_order, s.stop_id, s.stop_sequence,
                    t.route_id, t.direction_id, t.route_has_live_data, t.scheduled_start_utc,
                    t.state, s.scheduled_arrival_utc, s.scheduled_departure_utc, s.observed_at_utc
                FROM {stop_scan.relation}
                JOIN (
                    -- Preserve trip-id order at tied timestamps without carrying
                    -- trip strings through every stop sequence and distinct pair.
                    SELECT provider, cleaning_version, service_date, trip_id, route_id,
                        direction_id, route_has_live_data, {scheduled_start} AS scheduled_start_utc,
                        state,
                        row_number() OVER (PARTITION BY service_date ORDER BY trip_id)
                            AS trip_order
                    {trip_scan.from_where}
                        AND route_id IS NOT NULL
                        AND ({trip_cut}) {trip_type}
                ) t
                    USING (provider, cleaning_version, service_date, trip_id)
                WHERE {stop_scan.where} {stop_cut}
            )
        ), scheduled_periods AS NOT MATERIALIZED (
            SELECT service_date, trip_order, stop_id, stop_sequence, route_id, direction_id,
                scheduled_start_utc, route_has_live_data,
                observed_at IS NOT NULL AS has_observation,
                epoch_us(scheduled_at) AS event_at,
                make_timestamp({scheduled_local}) AS local_at,
                hour(local_at) AS local_hour,
                {period} AS period
            FROM events WHERE scheduled_at IS NOT NULL
        ), {schedule_sql},
        observed_periods AS (
            SELECT service_date, trip_order AS trip_id, stop_id, stop_sequence, route_id,
                direction_id, scheduled_start_utc, epoch_us(observed_at) AS event_at,
                epoch_us(scheduled_at) AS planned_at,
                make_timestamp({observed_local}) AS local_at,
                hour(local_at) AS local_hour,
                {period} AS period
            FROM events
            WHERE observed_at IS NOT NULL
        ), observed_pairs AS (
            SELECT p.* EXCLUDE (local_at, planned_at), f.scheduled_mean,
                lag(event_at) OVER arrivals AS previous_at,
                lag(trip_id) OVER arrivals AS previous_trip,
                abs(planned_at - lag(planned_at) OVER arrivals) / 1000000 AS planned_gap,
                ((event_at - previous_at) / 1000000)::BIGINT AS headway
            FROM observed_periods p JOIN frequent_periods f
                USING (service_date, route_id, direction_id, stop_id, period)
            WINDOW arrivals AS (
                PARTITION BY service_date, route_id, direction_id, stop_id, period
                ORDER BY event_at, trip_id, stop_sequence
            )
        ),
        {POLL_COVERAGE_SQL},
        -- An intersection begins at the start of one feed run, and ends at the
        -- earliest end of the runs active at that moment.
        common_coverage AS (
            SELECT starts.service_date, epoch_us(starts.covered_from) AS covered_from,
                epoch_us(min(c.covered_to)) AS covered_to
            FROM (SELECT DISTINCT service_date, covered_from FROM coverage) starts
            JOIN coverage c ON c.service_date = starts.service_date
                AND c.covered_from <= starts.covered_from AND c.covered_to > starts.covered_from
            JOIN realtime_feed_counts f ON f.service_date = starts.service_date
            GROUP BY starts.service_date, starts.covered_from, f.required_feeds
            HAVING count(*) = f.required_feeds
        ), coverage_hours AS (
            -- A feed run ends before the next begins, so intersections are
            -- disjoint. Index them by UTC hour to limit the interval comparisons.
            SELECT service_date, covered_from, covered_to, coverage_hour
            FROM common_coverage,
                unnest(generate_series(
                    covered_from // 3600000000, covered_to // 3600000000
                )) hours(coverage_hour)
        ), {schedule_evidence},
        observed_in_cut AS (
            SELECT *, {entity} AS entity
            FROM observed_pairs WHERE previous_at IS NOT NULL AND {cut}
        ), unknown_passages AS (
            SELECT service_date, route_id, direction_id, stop_id,
                epoch_us(scheduled_at) AS unknown_at
            FROM events SEMI JOIN frequent_periods
                USING (service_date, route_id, direction_id, stop_id)
            WHERE scheduled_at IS NOT NULL AND observed_at IS NULL
                AND might_have_run
        ), checked_headways AS (
            SELECT p.service_date, p.route_id, p.direction_id, p.stop_id, p.period,
                p.entity, p.trip_id, p.previous_trip, p.headway,
                p.scheduled_mean, p.planned_gap, p.previous_at, p.event_at,
                c.covered_from, u.unknown_at,
                c.covered_from IS NOT NULL AS covered,
                covered AND (u.unknown_at IS NULL OR u.unknown_at <= p.previous_at) AS eligible
            FROM observed_in_cut p LEFT JOIN coverage_hours c
                ON p.service_date = c.service_date AND p.event_at // 3600000000 = c.coverage_hour
                AND p.previous_at >= c.covered_from AND p.event_at <= c.covered_to
            ASOF LEFT JOIN unknown_passages u
                ON p.service_date = u.service_date AND p.route_id = u.route_id
                AND p.direction_id = u.direction_id AND p.stop_id = u.stop_id
                AND p.event_at > u.unknown_at
        ), observed_evidence AS (
            SELECT entity, {observed_aggregates}
            FROM checked_headways GROUP BY entity
        ), observed_windows AS (
            -- Eligible intervals are contiguous within each coverage run and
            -- between unobserved passages. Only this time can inform the schedule.
            SELECT entity, service_date, route_id, direction_id, stop_id, period,
                min(previous_at) AS window_start, max(event_at) AS window_end,
                sum(headway) AS actual_elapsed, sum(headway * headway) AS actual_squared
            FROM checked_headways WHERE eligible
            GROUP BY entity, service_date, route_id, direction_id, stop_id, period,
                covered_from, unknown_at
        ), observed_wait_by_period AS (
            -- Every eligible observed headway counts toward the period's actual
            -- wait, even when its window contains no complete scheduled headway.
            SELECT entity, service_date, route_id, direction_id, stop_id, period,
                sum(actual_elapsed) AS actual_elapsed, sum(actual_squared) AS actual_squared
            FROM observed_windows GROUP BY ALL
        ), scheduled_wait_by_period AS (
            SELECT s.entity, s.service_date, s.route_id, s.direction_id, s.stop_id, s.period,
                count(*) AS scheduled_count, sum(s.headway) AS scheduled_elapsed,
                sum(s.headway * s.headway) AS scheduled_squared
            FROM ({comparable_schedule}) s
            -- Eligible windows are disjoint for each stop/period/entity. A
            -- positive interval fits in at most one, even at a shared boundary.
            JOIN observed_windows w
                ON s.entity = w.entity AND s.service_date = w.service_date
                AND s.route_id = w.route_id AND s.direction_id = w.direction_id
                AND s.stop_id = w.stop_id AND s.period = w.period
                AND s.previous_at >= w.window_start AND s.event_at <= w.window_end
            GROUP BY ALL
        ), waiting AS (
            SELECT entity, sum(scheduled_count) AS covered_scheduled_headways,
                sum(scheduled_elapsed) AS scheduled_seconds,
                sum(scheduled_squared) AS scheduled_squared_seconds,
                sum(scheduled_elapsed) FILTER (actual_elapsed > 0) AS wait_weight,
                -- Sum the same terms in a fixed order regardless of join or thread order.
                sum(0.5 * (actual_squared * (scheduled_elapsed / nullif(actual_elapsed, 0))
                    - scheduled_squared)
                    ORDER BY service_date, route_id, direction_id, stop_id, period
                ) AS weighted_excess
            FROM scheduled_wait_by_period JOIN observed_wait_by_period
                USING (entity, service_date, route_id, direction_id, stop_id, period)
            GROUP BY entity
        )
        SELECT entity, NULL, routes, {", ".join(f"coalesce({name}, 0)" for name in counters)},
            coalesce(wait_weight, 0), coalesce(weighted_excess, 0)
        FROM schedule_evidence FULL JOIN observed_evidence USING (entity)
        LEFT JOIN waiting USING (entity)
        """,
        [
            *stop_scan.relation_params,
            *trip_scan.params,
            *trip_cut_params,
            *trip_type_params,
            *stop_scan.where_params,
            *([question.stop] if stop_cut else []),
            paths[FEED_POLLS],
            *window,
            *schedule_cut_params,
            *cut_params,
        ],
    ).fetchall()
    grouped = bool(group or question.group)
    results = grouped_batches([row[:-2] for row in rows], counters, "observed_headways", grouped)
    for key, *_, wait_weight, weighted_excess in rows:
        batch = results[tuple(key) if grouped else ()]
        batch.counts["wait_weight"] = wait_weight
        batch.waiting_weighted_excess = weighted_excess
    return results


def waiting_state(family: Family, counts: Counter[str], window: ReadWindow) -> str:
    sample = counts["observed_headways"]
    frequent = counts["frequent_headways"]
    if not window.no_days_measured and not frequent and not sample:
        if counts["live_direction_stops"]:
            return "no_frequent_periods"
        if counts["scheduled_stops"] and not counts["live_candidates"]:
            return "no_live_data"
    return compute_state(
        family, sample, frequent, 0, 0, window.no_days_measured,
        coverage_sample=min(sample, frequent),
    )


def waiting_answer(
    family: Family,
    selected: tuple[Measure, ...],
    totals: Batch,
    window: ReadWindow,
    *,
    hour: int | None = None,
    hour_range: tuple[int, int] | None = None,
) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
    counts = totals.counts
    sample = counts["observed_headways"]
    frequent = counts["frequent_headways"]
    covered_sample = min(sample, frequent)
    state = waiting_state(family, counts, window)
    values: dict[str, float | None] = dict.fromkeys(m.id for m in selected)
    states = dict.fromkeys(values, state)
    if state == "measured":
        for measure in selected:
            if measure.ratio:
                numerator, denominator = measure.ratio
                if counts[denominator]:
                    values[measure.id] = counts[numerator] / counts[denominator]
                else:
                    states[measure.id] = "unknown"
            elif counts["wait_weight"]:
                values[measure.id] = totals.waiting_weighted_excess / counts["wait_weight"]
            else:
                states[measure.id] = "unknown"
    evidence = {
        "counts": {
            **{
                key: counts[key] if window.included else None
                for key in WAITING_COLUMNS
                if key not in WAITING_EXCLUDED and key != "weighted_excess"
            },
            "weighted_excess": totals.waiting_weighted_excess if counts["wait_weight"] else None,
        },
        "excluded": {key: counts[key] if window.included else None for key in WAITING_EXCLUDED},
        **coverage_evidence(family, covered_sample, frequent),
        "measure_states": states,
    }
    return (
        states[selected[0].id] if len(selected) == 1 else state,
        values,
        evidence,
        dict.fromkeys(values, sample),
    )


WAITING = Family(
    id=WAITING_ID,
    label=Text("Waiting and gaps", "Attente et intervalles"),
    method_version="4",
    since="2026-11-27",
    tables=(STOP_EVENTS, TRIP_DAYS, FEED_POLLS),
    minimum_sample=MIN_OBSERVED_HEADWAYS,
    coverage=(0.25, 0.50),
    ranking_floors={"line": {"observed_trip_pairs": 20, "observed_headways": 50}},
    counts=Text(
        "Measures time between successive vehicles at a stop during frequent service "
        f"(scheduled every {FREQUENT_HEADWAY_SECONDS // 60} minutes or less). A period is "
        "frequent when the first and last scheduled passages for a line, stop and direction "
        f"are at least {FREQUENT_SPAN_SECONDS // 60} minutes apart on that service date, "
        f"with a mean scheduled gap of at most {FREQUENT_HEADWAY_SECONDS // 60} minutes. "
        "Coverage compares observed intervals with scheduled ones in frequent "
        "periods, up to 100%. For excess wait, each period’s average wait for riders arriving "
        "without checking the timetable is the sum of squared intervals divided by twice their "
        "sum; scheduled wait uses complete scheduled intervals inside windows of known observed "
        "intervals, and periods are weighted by their covered scheduled time. Local periods are "
        f"{periods_text('en')}.",
        "Mesure le temps entre deux véhicules successifs à un arrêt en période de service "
        f"fréquent (horaire prévu aux {FREQUENT_HEADWAY_SECONDS // 60} minutes ou moins). "
        "Une période est fréquente lorsque, pour une ligne, un arrêt et une direction, "
        "le premier et le dernier passage prévus sont espacés d’au moins "
        f"{FREQUENT_SPAN_SECONDS // 60} minutes à cette date de service, avec un intervalle "
        f"prévu moyen d’au plus {FREQUENT_HEADWAY_SECONDS // 60} minutes. La couverture "
        "compare le nombre d’intervalles observés au nombre prévu en période fréquente, "
        "jusqu’à 100\u00a0%. Pour l’attente excédentaire, l’attente moyenne d’un usager "
        "arrivant sans consulter l’horaire vaut, dans chaque période, la somme des carrés des "
        "intervalles divisée par deux fois leur somme\u00a0; l’attente prévue utilise les "
        "intervalles "
        "prévus entièrement compris dans les plages d’intervalles observés connus, et chaque "
        "période est pondérée selon sa durée prévue couverte. Les périodes locales sont "
        f"{periods_text('fr')}.",
    ),
    exclusions=Text(
        "Non-frequent periods, lines without live data, stops with unknown direction and gaps "
        "broken by a missed observation or data interruption are left out. Both passages must "
        "fall in the same local period, and no unobserved trip that ran or could not be confirmed "
        "may be scheduled between them. Every recorded vehicle or trip-update feed must cover the "
        f"entire interval, with usable readings at most {MAX_POLL_SPACING_SECONDS} s apart (or "
        "the city’s declared longer spacing) and "
        f"publication age at most {MAX_POLL_AGE_SECONDS} s plus the declared source lag. The "
        "ending passage sets the hour; a departure filter uses the ending trip’s scheduled "
        "departure.",
        "Les périodes non fréquentes, les lignes sans données en direct, les arrêts sans "
        "direction connue et les intervalles rompus par un passage non observé ou une "
        "interruption de la réception sont exclus. Les deux passages doivent appartenir à la même "
        "période locale, sans trajet effectué ou non confirmé prévu entre eux qui n’aurait pas "
        "été observé à cet arrêt. Chaque flux de positions ou de mises à jour des trajets "
        "enregistré doit couvrir tout l’intervalle, avec des relevés utilisables espacés d’au "
        f"plus {MAX_POLL_SPACING_SECONDS}\u00a0s (ou de l’espacement plus long déclaré pour la "
        "ville) et des publications datant d’au plus "
        f"{MAX_POLL_AGE_SECONDS}\u00a0s plus le décalage déclaré de la source. Le passage qui "
        "termine l’intervalle détermine l’heure, et un filtre par départ utilise l’heure de "
        "départ prévue de ce trajet.",
    ),
    limits=Text(
        "It assumes riders arrive without checking the timetable and does not measure lines "
        f"scheduled wider than {FREQUENT_HEADWAY_SECONDS // 60} minutes. At least "
        f"{MIN_OBSERVED_HEADWAYS} observed intervals are required to report a value.",
        "Elle suppose des usagers qui arrivent sans consulter l’horaire et ne mesure pas les "
        f"lignes dont l’intervalle prévu dépasse {FREQUENT_HEADWAY_SECONDS // 60} minutes. "
        f"Il faut au moins {MIN_OBSERVED_HEADWAYS} intervalles observés pour publier une "
        "valeur.",
    ),
    measures=(
        Measure(
            "observed_headway",
            "seconds",
            Text(
                "Average time between two successive observed vehicles at a stop during "
                "frequent service.",
                "Temps moyen entre deux véhicules observés successifs à un arrêt en période "
                "fréquente.",
            ),
            ratio=("observed_seconds", "observed_headways"),
            ranking_kinds=(),
        ),
        Measure(
            "scheduled_headway",
            "seconds",
            Text(
                "Average scheduled time between vehicles in the same frequent periods where "
                "real intervals were observed.",
                "Temps moyen prévu entre deux véhicules dans les mêmes périodes fréquentes où "
                "les intervalles ont été observés.",
            ),
            ratio=("scheduled_seconds", "covered_scheduled_headways"),
            ranking_kinds=(),
        ),
        Measure(
            "bunching",
            "share",
            Text(
                f"Share of observed intervals shorter than {BUNCHING_FRACTION:.0%} of the "
                "period’s scheduled average, excluding pairs the timetable puts closer "
                "together than that.",
                f"Part des intervalles observés inférieurs à {fr_pct(BUNCHING_FRACTION)} "
                "de l’intervalle prévu moyen de la période, sauf si l’horaire prévoit déjà "
                "un écart inférieur à ce seuil entre les deux trajets.",
            ),
            band=(
                f"headway < {BUNCHING_FRACTION} * scheduled_mean "
                f"AND (planned_gap IS NULL OR planned_gap >= {BUNCHING_FRACTION} * scheduled_mean)"
            ),
            ratio=("bunching", "observed_headways"),
            worst_first_descending=True,
            ranking_kinds=("line",),
        ),
        Measure(
            "long_gaps",
            "share",
            Text(
                f"Share of observed intervals longer than {LONG_GAP_MULTIPLE} times the "
                "period’s scheduled average.",
                f"Part des intervalles observés supérieurs à {LONG_GAP_MULTIPLE} fois "
                "l’intervalle prévu moyen de la période.",
            ),
            band=f"headway > {LONG_GAP_MULTIPLE} * scheduled_mean",
            ratio=("long_gaps", "observed_headways"),
            ranking_kinds=(),
        ),
        Measure(
            "excess_wait_time",
            "seconds",
            Text(
                "How much longer riders wait compared with the schedule on frequent routes. "
                "Within each period, average wait is the sum of squared "
                "intervals divided by twice their sum, comparing observed intervals with "
                "complete scheduled intervals inside the same observed windows and weighting "
                "each period by its covered scheduled time.",
                "Combien de temps de plus on attend par rapport à l’horaire quand les passages "
                "sont fréquents. Dans chaque période, l’attente moyenne est la somme des "
                "carrés des intervalles divisée par deux fois leur somme, en comparant les "
                "intervalles observés aux intervalles prévus entièrement compris dans les "
                "mêmes plages observées, avec une pondération selon la durée prévue couverte.",
            ),
            worst_first_descending=True,
            ranking_kinds=("line",),
        ),
    ),
    query=waiting_rows,
    evaluator=waiting_answer,
    columns={"share_observed": EVIDENCE_COLUMNS["share_observed"], **WAITING_COLUMNS},
)
