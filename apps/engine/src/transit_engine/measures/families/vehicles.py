"""Vehicles family: service activity, reporting silences, cadence SQL and vehicle punctuality."""

from __future__ import annotations

from collections import Counter
from dataclasses import replace
from datetime import date
from typing import Any

import duckdb

from transit_engine.capture import (
    CONTINUOUS_COVERAGE_SQL,
    COVERAGE_BUCKET_MS,
    MAX_POLL_AGE_SECONDS,
    MAX_POLL_SPACING_SECONDS,
    feed_family_sql,
    poll_coverage_sql,
    poll_gap_sql,
)
from transit_engine.clean_manifest import (
    FEED_POLLS,
    GPS_TERMINUS_VERSION,
    STOP_EVENTS,
    TRIP_DAYS,
    VEHICLE_POSITIONS,
)
from transit_engine.measures.families.punctuality import (
    PUNCTUALITY,
    punctuality_answer,
    punctuality_query,
)
from transit_engine.measures.model import (
    COVERAGE_COLUMNS,
    EVIDENCE_COLUMNS,
    MIN_VEHICLE_REPORTING_HOURS,
    PUNCTUALITY_BASES,
    PUNCTUALITY_COUNTS,
    TRIP_END_NOT_OBSERVABLE,
    US_PER_HOUR,
    VEHICLE_COMPLETION_IDS,
    VEHICLE_PUNCTUALITY_IDS,
    VEHICLE_RANKING_DEFAULT,
    VEHICLE_REPORTING_IDS,
    VEHICLES_ID,
    Batch,
    EntityKey,
    EntityKind,
    Family,
    Measure,
    Question,
    Text,
    fr_pct,
)
from transit_engine.measures.window import ReadWindow, grouped_batches, route_type_clause
from transit_engine.series import (
    LOCAL_HOUR,
    LOCAL_HOUR_BUCKET,
    local_hour_sql,
    local_offset_periods,
)
from transit_engine.store import parquet_relation, parquet_scope, table_scan

# Each feed publishes at its own cadence, so silences are measured in reporting intervals.
# Carry a reading for up to three intervals. A counted silence also has a five-minute floor.
VEHICLE_REPORTING_GAP_INTERVALS = 3
MIN_REPORTING_SILENCE_MINUTES = 5
_DAY_US = 86_400_000_000
MIN_STABLE_ID_READINGS = 2
MIN_STABLE_READING_SHARE = 0.5
MIN_VEHICLE_TERMINUS_SHARE = 0.5
# One additional gap can move the ranking by at most ten gaps per 100 vehicle-hours.
MIN_VEHICLE_RANKING_HOURS = 10
# Same pre-departure coverage margin as the cleaner's missing-trip test.
TRIP_CAPTURE_LEAD_SECONDS = 300
# Unfinished-trip measures stay not_tracked until live feeds reliably show early trip endings.
_COMPLETION_TRACKED = False

VEHICLE_COUNTS = (
    "days_in_service",
    "service_us",
    "trips_run",
    "reporting_gaps",
    "silent_us",
    "reporting_gaps_capture_gap",
    "reporting_gaps_capture_gap_us",
    "unfinished_trips",
    "completion_sample",
    "completion_capture_gap",
    "completion_unknown",
    "completion_ran_trips",
    "completion_observed_termini",
    "completion_days_below_threshold",
)
VEHICLE_LONGEST_SILENT = ("longest_silent_us", "longest_silent_date")
VEHICLE_STAT_COLUMNS = (*VEHICLE_COUNTS, *VEHICLE_LONGEST_SILENT)


def vehicle_cadence_sql(
    version: str = "cleaning_version = ?", *, source: str | None = None
) -> str:
    # The reporting interval is the median spacing between fresh vehicle-position
    # publications on each UTC day, rounded to whole seconds. Each endpoint of a
    # split family is spaced on its own, so staggered endpoints do not halve it.
    family = feed_family_sql()
    if source is None:
        polls_select = f"""
            SELECT DISTINCT feed, epoch_us(captured_at_utc) AS instant
            FROM {parquet_relation()}
            WHERE provider = ? AND {version} AND {family} = 'vehicle_positions'
                AND result = 'ok'
        """
    else:
        polls_select = f"""
            SELECT DISTINCT feed, epoch_us(captured_at_utc) AS instant
            FROM {source}
            WHERE {family} = 'vehicle_positions' AND result = 'ok'
        """
    return f"""
        SELECT day, nullif(round(quantile_disc(spacing_us, 0.5) / 1000000), 0)::BIGINT
            * 1000000 AS cadence_us
        FROM (
            SELECT instant // {_DAY_US} AS day,
                instant - lag(instant) OVER (PARTITION BY feed ORDER BY instant) AS spacing_us
            FROM ({polls_select})
        )
        WHERE spacing_us IS NOT NULL
        GROUP BY day
    """


def vehicle_cadence_join(last_seen: str, cadence: str = "cadence") -> str:
    return f"LEFT JOIN {cadence} ON {cadence}.day = epoch_us({last_seen}) // {_DAY_US}"


def vehicle_gap_us_sql(cadence_us: str) -> str:
    # An unknown cadence carries nothing forward and leaves every silence unmeasured.
    return f"coalesce({VEHICLE_REPORTING_GAP_INTERVALS} * {cadence_us}, 0)"


def vehicle_tail_sql(next_start: str, last_seen: str, cadence_us: str) -> str:
    # With no next reading, assume one reporting interval.
    return f"coalesce(epoch_us({next_start}) - epoch_us({last_seen}), {cadence_us}, 0)"


def vehicle_end_sql(start: str, last_seen: str, tail: str, cadence_us: str) -> str:
    return (
        f"greatest({start}, {last_seen} + "
        f"least({tail}, {vehicle_gap_us_sql(cadence_us)}) * INTERVAL '1 microsecond')"
    )


def vehicle_duration_us_sql(start: str, last_seen: str, tail: str, cadence_us: str) -> str:
    return (
        f"greatest(0, epoch_us({last_seen}) - epoch_us({start}) "
        f"+ least({tail}, {vehicle_gap_us_sql(cadence_us)}))"
    )


def vehicle_hour_weight_sql(
    hour: str,
    bucket: str = LOCAL_HOUR_BUCKET.format("captured_at_utc"),
    *,
    predicate: str | None = None,
) -> str:
    # Intersect elapsed-hour segments with the local clock hour, including a repeated hour.
    condition = predicate or f"{hour} = ?"
    return f"""
        (SELECT coalesce(sum(
            least(epoch_us(ends_at), epoch_us(hour_start) + 3600000000)
            - greatest(epoch_us(captured_at_utc), epoch_us(hour_start))
        ), 0)::BIGINT
        FROM generate_series({bucket}, ends_at, INTERVAL '1 hour') AS hours(hour_start)
        WHERE {condition})
    """


def _tracked_vehicles_ctes(positions_source: str, trips_source: str) -> str:
    return f"""
        readings AS (
            SELECT vehicle_id, sum(readings) AS n,
                bool_or(service_date IS NOT NULL AND trip_id IS NOT NULL) AS in_service
            FROM {positions_source} GROUP BY vehicle_id
        ), identities AS (
            SELECT *, coalesce(trim(vehicle_id) <> '', false)
                AND n >= {MIN_STABLE_ID_READINGS} AS stable
            FROM readings
        ), ran_trips AS (
            SELECT t.service_date, t.trip_id, coalesce(i.stable, false) AS stable
            FROM {trips_source} t
            LEFT JOIN identities i USING (vehicle_id)
            WHERE t.state = 'ran'
        ), identified_trips AS (
            -- Positions can corroborate a trip whose recorded vehicle ID is unstable.
            SELECT DISTINCT service_date, trip_id
            FROM {positions_source} JOIN identities USING (vehicle_id)
            SEMI JOIN (SELECT service_date, trip_id FROM ran_trips WHERE NOT stable) t
                USING (service_date, trip_id)
            WHERE stable
        ), confirmed_trips AS (
            SELECT avg((t.stable OR p.trip_id IS NOT NULL)::INTEGER) AS share
            FROM ran_trips t LEFT JOIN identified_trips p USING (service_date, trip_id)
        )
        SELECT CASE WHEN sum(n) FILTER (stable) / sum(n) >= {MIN_STABLE_READING_SHARE}
            AND coalesce((SELECT share FROM confirmed_trips), 1) >= {MIN_STABLE_READING_SHARE}
            THEN list(vehicle_id) FILTER (stable) END AS ids,
            list(vehicle_id) FILTER (stable AND in_service) AS in_service_ids
        FROM identities
    """


# Clean positions only contain identified readings. Confirmed trips provide a
# second check for feeds where the cleaner could not assign a stable ID at all.
TRACKED_VEHICLES_SQL = f"""
    WITH positions AS MATERIALIZED (
        SELECT vehicle_id, readings, service_date, trip_id
        FROM {parquet_relation()}
        WHERE {parquet_scope()}
    ), ran_source AS (
        SELECT service_date, trip_id, vehicle_id, state
        FROM {parquet_relation()}
        WHERE {parquet_scope()}
    ), {_tracked_vehicles_ctes("positions", "ran_source")}
"""


def _vehicle_stats_body(
    paths: dict[str, list[str]],
    scope: list[object],
    by_vehicle: bool,
    reporting: bool,
    completion: bool,
    *,
    by_hour: bool = False,
    by_line: bool = False,
    vehicle: str | None = None,
    route_type: int | None = None,
    include_network: bool = False,
    shared_sources: bool = False,
    conn: duckdb.DuckDBPyConnection | None = None,
) -> tuple[str, list[object]]:
    tail = vehicle_tail_sql("next_capture", "last_seen_at_utc", "cadence_us")
    end = vehicle_end_sql("captured_at_utc", "last_seen_at_utc", tail, "cadence_us")
    entity = "vehicle_id" if by_vehicle else "NULL::VARCHAR"
    silence_entity = entity
    service_entity = entity
    service_weight = vehicle_duration_us_sql(
        "captured_at_utc", "last_seen_at_utc", tail, "cadence_us"
    )
    service_days = "count(DISTINCT service_date)"
    service_segments = ""
    trip_starts = ""
    trip_start_join = ""
    keys = (
        "SELECT DISTINCT entity FROM ("
        "SELECT entity FROM service WHERE entity IS NOT NULL "
        "UNION SELECT entity FROM trip_counts WHERE entity IS NOT NULL"
        ")"
        if route_type is not None and by_vehicle
        else f"SELECT {entity} AS entity FROM selected GROUP BY entity"
    )
    if by_line:
        entity = service_entity = "route_id"
        keys = "SELECT entity FROM routes"
    if by_hour:
        start_day, end_day = scope[2], scope[3]
        if conn is not None and isinstance(start_day, date) and isinstance(end_day, date):
            periods = local_offset_periods(conn, start_day, end_day)
            entity = local_hour_sql(
                conn, "trip_starts.start", start_day, end_day, periods=periods
            )
            silence_entity = local_hour_sql(
                conn, "last_seen_at_utc", start_day, end_day, periods=periods
            )
            service_entity = local_hour_sql(
                conn, "hour_start", start_day, end_day, periods=periods
            )
        else:
            entity = LOCAL_HOUR.format("trip_starts.start")
            silence_entity = LOCAL_HOUR.format("last_seen_at_utc")
            service_entity = LOCAL_HOUR.format("hour_start")
        # Attribute a trip once, using the scheduled start or its first position when unscheduled.
        trip_starts = """
            , observed_starts AS (
                SELECT service_date, trip_id, min(observed_at_utc) AS first_position
                FROM positions
                WHERE service_date IS NOT NULL AND trip_id IS NOT NULL
                GROUP BY service_date, trip_id
            ), trip_starts AS (
                SELECT service_date, trip_id, coalesce(scheduled_start_utc, first_position) AS start
                FROM trips FULL JOIN observed_starts USING (service_date, trip_id)
            )
        """
        trip_start_join = "LEFT JOIN trip_starts USING (service_date, trip_id)"
        service_segments = f"""
            CROSS JOIN LATERAL (
                SELECT {end} AS ends_at
            )
            CROSS JOIN LATERAL generate_series({LOCAL_HOUR_BUCKET.format('captured_at_utc')},
                ends_at, INTERVAL '1 hour') AS hours(hour_start)
        """
        service_weight = """
            least(epoch_us(ends_at), epoch_us(hour_start + INTERVAL '1 hour'))
                - greatest(epoch_us(captured_at_utc), epoch_us(hour_start))
        """
        service_days += f" FILTER ({service_weight} > 0)"
        keys = "SELECT range AS entity FROM range(24) WHERE EXISTS (SELECT 1 FROM selected)"
    # Count network service dates and distinct trips before reducing the vehicle rows.
    entity_groups = (
        "GROUP BY GROUPING SETS ((vehicle_id), ())" if include_network else "GROUP BY entity"
    )
    trip_groups = (
        "GROUP BY GROUPING SETS ((vehicle_id, service_date, trip_id), (service_date, trip_id))"
        if include_network else ""
    )
    if include_network:
        keys += (
            " UNION SELECT NULL::VARCHAR WHERE EXISTS (SELECT 1 FROM selected)"
            if route_type is not None and by_vehicle
            else " UNION ALL SELECT NULL::VARCHAR WHERE EXISTS (SELECT 1 FROM selected)"
        )
    rt_clause, rt_params = route_type_clause(route_type, str(scope[1]))
    params: list[object] = []
    city_id = str(scope[0])
    ver_id = str(scope[1])
    start_date = scope[2]
    end_date = scope[3]
    polls_scan = table_scan(paths[FEED_POLLS], city=city_id, version=ver_id)
    if shared_sources:
        if reporting or completion:
            polls_cte = f"""
                day_polls AS MATERIALIZED (
                    SELECT service_date, feed, captured_at_utc, feed_timestamp_utc, result,
                        entity_count
                    {polls_scan.from_where}
                ),
            """
            params.extend(polls_scan.params)
            cadence_cte = f"cadence AS ({vehicle_cadence_sql(source='day_polls')})"
            coverage_sql = f", {poll_coverage_sql(source='day_polls')}"
            coverage_params: list[object] = [start_date, end_date]
        else:
            polls_cte = ""
            cadence_cte = f"cadence AS ({vehicle_cadence_sql()})"
            params.extend(polls_scan.params)
            coverage_sql = ""
            coverage_params = []
        source_ctes = f"""
            {polls_cte}
            {cadence_cte},
            trips AS (
                SELECT * FROM all_trips WHERE service_date BETWEEN ? AND ? {rt_clause}
            )
        """
        params.extend([start_date, end_date, *rt_params])
        position_vehicle_filter = ""
        if vehicle is not None and not by_hour:
            position_vehicle_filter = "WHERE vehicle_id = ?"
            params.append(vehicle)
    else:
        pos_scan = table_scan(paths[VEHICLE_POSITIONS], city=city_id, version=ver_id)
        assert isinstance(start_date, date) and isinstance(end_date, date)
        trip_scan = table_scan(
            paths[TRIP_DAYS], city=city_id, version=ver_id, start=start_date, end=end_date
        )
        if reporting or completion:
            polls_cte = f"""
                day_polls AS MATERIALIZED (
                    SELECT service_date, feed, captured_at_utc, feed_timestamp_utc, result,
                        entity_count
                    {polls_scan.from_where}
                ),
            """
            cadence_cte = f"cadence AS ({vehicle_cadence_sql(source='day_polls')})"
            coverage_sql = f", {poll_coverage_sql(source='day_polls')}"
            coverage_params = [start_date, end_date]
        else:
            polls_cte = ""
            cadence_cte = f"cadence AS ({vehicle_cadence_sql()})"
            coverage_sql = ""
            coverage_params = []
        source_ctes = f"""
            all_positions AS MATERIALIZED (
                SELECT vehicle_id, service_date, trip_id, route_id, observed_at_utc,
                    last_seen_at_utc, captured_at_utc
                {pos_scan.from_where}
            ),
            {polls_cte}
            {cadence_cte},
            trips AS MATERIALIZED (
                SELECT * {trip_scan.from_where}
                    {rt_clause}
            )
        """
        params.extend([*pos_scan.params, *polls_scan.params])
        position_vehicle_filter = ""
        if vehicle is not None and not by_hour:
            position_vehicle_filter = "WHERE vehicle_id = ?"
        params.extend([*trip_scan.params, *rt_params])
        if position_vehicle_filter:
            params.append(vehicle)

    assignment_filter = ""
    trip_vehicle_filter = ""
    assignment_positions = "positions"
    if vehicle is not None and not by_hour:
        if completion:
            # Other vehicles can make a selected trip's assignment ambiguous.
            assignment_positions = "all_positions"
            assignment_filter = "SEMI JOIN selected_trip_keys USING (service_date, trip_id)"
        else:
            trip_vehicle_filter = "AND vehicle_id = ?"
            params.append(vehicle)
    params.extend(coverage_params)

    reporting_sql = ""
    reporting_counts = "0, 0, 0, 0"
    reporting_join = ""
    longest_silent_cols = "NULL::BIGINT, NULL::VARCHAR"
    silence_mode_filter = (
        "AND EXISTS (SELECT 1 FROM trips t "
        "WHERE t.service_date = s.service_date AND t.trip_id = s.trip_id)"
        if route_type is not None
        else ""
    )
    if reporting:
        reporting_sql = f"""
        , vp_coverage_buckets AS (
            SELECT service_date, covered_from, covered_to, unnest(range(
                epoch_ms(covered_from) // {COVERAGE_BUCKET_MS},
                epoch_ms(covered_to) // {COVERAGE_BUCKET_MS} + 1
            )) AS bucket
            FROM coverage
            WHERE feed = 'vehicle_positions'
        ), silences AS (
            SELECT {silence_entity} AS entity,
                s.service_date,
                epoch_us(s.next_capture) - epoch_us(s.last_seen_at_utc) AS gap_us,
                s.cadence_us IS NOT NULL AND c.covered_to IS NOT NULL AS covered
            FROM sequenced s
            LEFT JOIN vp_coverage_buckets c
                ON c.service_date = s.service_date
                AND epoch_ms(s.last_seen_at_utc) // {COVERAGE_BUCKET_MS} = c.bucket
                AND c.covered_from <= s.last_seen_at_utc
                AND c.covered_to >= s.next_capture
            WHERE s.service_date IS NOT NULL AND s.trip_id IS NOT NULL
                AND (s.service_date, s.trip_id) = (s.next_service_date, s.next_trip)
                {silence_mode_filter}
                AND epoch_us(s.next_capture) - epoch_us(s.last_seen_at_utc) > greatest(
                    {vehicle_gap_us_sql("s.cadence_us")},
                    {MIN_REPORTING_SILENCE_MINUTES * 60_000_000}
                )
        ), reporting AS (
            SELECT entity, count(*) FILTER (covered) AS gaps,
                sum(gap_us) FILTER (covered) AS silent_us,
                count(*) FILTER (NOT covered) AS capture_gap,
                sum(gap_us) FILTER (NOT covered) AS capture_gap_us,
                max(gap_us) FILTER (covered) AS longest_silent_us,
                arg_max(service_date::VARCHAR, struct_pack(gap := gap_us, day := service_date))
                    FILTER (covered) AS longest_silent_date
            FROM silences
            {"GROUP BY GROUPING SETS ((entity), ())" if include_network else "GROUP BY entity"}
        )
        """
        reporting_counts = ", ".join(
            f"coalesce(g.{name}, 0)"
            for name in ("gaps", "silent_us", "capture_gap", "capture_gap_us")
        )
        longest_silent_cols = "g.longest_silent_us, g.longest_silent_date"
        reporting_join = "LEFT JOIN reporting g ON k.entity IS NOT DISTINCT FROM g.entity"

    completion_sql = ""
    completion_counts = "0, 0, 0, 0, 0, 0, 0"
    completion_join = ""
    if completion:
        gps_terminus = int(str(scope[1])) >= GPS_TERMINUS_VERSION
        assert isinstance(start_date, date) and isinstance(end_date, date)
        stop_scan = table_scan(
            paths[STOP_EVENTS], city=city_id, version=ver_id, start=start_date, end=end_date,
            alias="s",
        )
        terminus = "NULL::TIMESTAMPTZ"
        if gps_terminus:
            terminus = """CASE WHEN t.terminus_vehicle_id = v.assigned_vehicle
                THEN t.terminus_reached_at_utc END"""
        terminus_observed = "t.terminus_reached_at_utc IS NOT NULL" if gps_terminus else "false"
        candidate_join = ""
        position_scope = ""
        candidate = "true"
        observed_candidate = "observed_at_utc IS NOT NULL"
        if vehicle is not None and not by_hour:
            candidate_join = """
                LEFT JOIN (
                    SELECT service_date, trip_id, true AS selected_trip FROM selected_trip_keys
                ) USING (service_date, trip_id)
            """
            position_scope = """
                JOIN selected USING (vehicle_id)
                SEMI JOIN trip_entities USING (service_date, trip_id)
            """
            candidate = "selected_trip"
            observed_candidate += " AND selected_trip"
        completion_sql = f"""
        , {CONTINUOUS_COVERAGE_SQL},
        endpoints AS (
            SELECT s.service_date, s.trip_id, max(stop_sequence) AS final_stop,
                arg_max_null(coalesce(scheduled_arrival_utc, scheduled_departure_utc),
                    stop_sequence) FILTER ({candidate}) AS scheduled_end,
                arg_max(stop_id, stop_sequence) FILTER ({candidate}) AS final_stop_id,
                max(stop_sequence) FILTER (observed_at_utc IS NOT NULL) AS observed_stop,
                max(observed_at_utc) FILTER ({candidate}) AS last_stop_time,
                arg_max(stop_id, stop_sequence) FILTER ({observed_candidate})
                    AS last_observed_stop_id,
                arg_max(basis, stop_sequence) FILTER ({observed_candidate})
                    AS last_observed_basis,
                min(vehicle_id) FILTER ({observed_candidate}) AS first_stop_id,
                max(vehicle_id) FILTER ({observed_candidate}) AS last_stop_id,
                arg_max_null(vehicle_id, stop_sequence) FILTER ({observed_candidate})
                    AS last_observed_vehicle_id,
                arg_min(stop_id, stop_sequence) AS origin_id,
                arg_min_null(vehicle_id, stop_sequence) AS origin_vehicle_id,
                arg_min_null(observed_at_utc, stop_sequence) AS origin_seen_at,
                arg_min_null(basis, stop_sequence) AS origin_basis
            FROM {stop_scan.relation} {candidate_join}
            WHERE {stop_scan.where}
            GROUP BY s.service_date, s.trip_id
        ), terminus_counts AS (
            SELECT t.service_date, count(*) AS ran_trips,
                count(*) FILTER (e.observed_stop = e.final_stop OR {terminus_observed})
                    AS observed_termini
            FROM trips t LEFT JOIN endpoints e USING (service_date, trip_id)
            WHERE t.state = 'ran'
            GROUP BY t.service_date
        ), terminus_summary AS (
            SELECT coalesce(sum(ran_trips), 0) AS ran_trips,
                coalesce(sum(observed_termini), 0) AS observed_termini,
                count(*) FILTER (observed_termini < {MIN_VEHICLE_TERMINUS_SHARE} * ran_trips)
                    AS days_below_threshold
            FROM terminus_counts
        ), attribution AS (
            SELECT service_date, trip_id, count(DISTINCT vehicle_id) AS assigned_vehicles,
                min(vehicle_id) AS assigned_vehicle
            FROM assignments GROUP BY service_date, trip_id
        ), last_position AS (
            SELECT service_date, trip_id, vehicle_id, max(observed_at_utc) AS seen_at
            FROM positions {position_scope}
            WHERE service_date IS NOT NULL AND trip_id IS NOT NULL
            GROUP BY service_date, trip_id, vehicle_id
        ), candidates AS (
            SELECT a.entity, a.service_date, a.trip_id,
                t.state = 'ran' AND t.route_has_live_data
                    AND t.scheduled_start_utc IS NOT NULL AND e.scheduled_end IS NOT NULL
                    AND e.observed_stop IS NOT NULL AND v.assigned_vehicles = 1
                    AND coalesce(e.first_stop_id, v.assigned_vehicle) = v.assigned_vehicle
                    AND coalesce(e.last_stop_id, v.assigned_vehicle) = v.assigned_vehicle
                    AS assessable,
                coalesce(e.observed_stop = e.final_stop OR ({terminus}) IS NOT NULL, false)
                    AS completed,
                -- Two nearby stopped observations at the same upstream stop corroborate
                -- the reassignment. A different ID alone says nothing about completion.
                EXISTS (
                    SELECT 1 FROM endpoints following
                    JOIN trips next_trip USING (service_date, trip_id)
                    WHERE following.service_date = e.service_date
                        AND following.trip_id <> e.trip_id
                        AND next_trip.state = 'ran'
                        AND e.observed_stop < e.final_stop
                        AND e.last_observed_stop_id <> e.final_stop_id
                        AND e.last_observed_basis = 'vehicle_stopped'
                        AND e.last_observed_vehicle_id = v.assigned_vehicle
                        AND following.origin_basis = 'vehicle_stopped'
                        AND following.origin_vehicle_id = v.assigned_vehicle
                        AND following.origin_id = e.last_observed_stop_id
                        AND following.origin_seen_at > e.last_stop_time
                        AND following.origin_seen_at >= coalesce(lp.seen_at, e.last_stop_time)
                        AND following.origin_seen_at <= e.last_stop_time
                            + to_seconds({poll_gap_sql('e.service_date')})
                        AND following.origin_seen_at < e.scheduled_end
                ) AS reassigned_upstream,
                t.state_reason IS DISTINCT FROM 'capture_gap' AS no_trip_gap,
                t.scheduled_start_utc - INTERVAL '{TRIP_CAPTURE_LEAD_SECONDS} seconds'
                    AS covered_from,
                greatest(e.scheduled_end, e.last_stop_time, t.last_capture_utc, ({terminus})) +
                    to_seconds({poll_gap_sql('a.service_date')}) AS covered_to
            FROM trip_entities a
            JOIN attribution v USING (service_date, trip_id)
            LEFT JOIN trips t USING (service_date, trip_id)
            LEFT JOIN endpoints e USING (service_date, trip_id)
            LEFT JOIN last_position lp ON lp.service_date = a.service_date
                AND lp.trip_id = a.trip_id AND lp.vehicle_id = v.assigned_vehicle
        ), assessed AS (
            SELECT c.*,
                coalesce(c.assessable, false) AND c.no_trip_gap AND cb.covered_to IS NOT NULL
                    AS eligible
            FROM candidates c
            LEFT JOIN coverage_buckets cb
                ON c.service_date = cb.service_date
                AND epoch_ms(c.covered_from) // {COVERAGE_BUCKET_MS} = cb.bucket
                AND c.assessable AND c.no_trip_gap
                AND c.covered_from <= c.covered_to
                AND cb.covered_from <= c.covered_from
                AND cb.covered_to >= c.covered_to
        ), completions AS (
            SELECT entity,
                count(*) FILTER (eligible AND NOT completed AND reassigned_upstream)
                    AS unfinished,
                count(*) FILTER (eligible AND (completed OR reassigned_upstream))
                    AS sample,
                count(*) FILTER (assessable AND NOT eligible) AS capture_gap,
                count(*) FILTER (assessable IS NOT TRUE
                    OR (eligible AND NOT completed AND NOT reassigned_upstream)) AS unknown
            FROM assessed GROUP BY entity
        )
        """
        completion_counts = ", ".join(
            f"coalesce(c.{name}, 0)" for name in ("unfinished", "sample", "capture_gap", "unknown")
        )
        completion_counts += ", tc.ran_trips, tc.observed_termini, tc.days_below_threshold"
        completion_join = """LEFT JOIN completions c ON k.entity IS NOT DISTINCT FROM c.entity
            CROSS JOIN terminus_summary tc"""
        params.extend(stop_scan.params)

    assignment_join = (
        "JOIN trips t USING (service_date, trip_id) "
        "WHERE t.state IN ('ran', 'unconfirmed', 'added')"
        if route_type is not None
        else "LEFT JOIN trips t USING (service_date, trip_id) "
        "WHERE t.state IS NULL OR t.state IN ('ran', 'unconfirmed', 'added')"
    )
    service_mode_filter = (
        "AND EXISTS (SELECT 1 FROM trips t "
        "WHERE t.service_date = sequenced.service_date AND t.trip_id = sequenced.trip_id)"
        if route_type is not None
        else ""
    )
    positions_cte = (
        f"positions AS (SELECT * FROM all_positions {position_vehicle_filter})"
        if position_vehicle_filter
        else "positions AS (SELECT * FROM all_positions)"
    )
    sql = f"""
        WITH {source_ctes},
        {positions_cte},
        selected AS (
            SELECT vehicle_id FROM selected_vehicles
        ), selected_trip_keys AS (
            SELECT service_date, trip_id FROM positions JOIN selected USING (vehicle_id)
            WHERE service_date IS NOT NULL AND trip_id IS NOT NULL
            UNION
            SELECT service_date, trip_id FROM trips JOIN selected USING (vehicle_id)
            WHERE state = 'ran'
        ), assignments AS (
            SELECT vehicle_id, service_date, trip_id, route_id FROM trips
            {assignment_filter}
            WHERE state = 'ran' AND nullif(trim(vehicle_id), '') IS NOT NULL
                {trip_vehicle_filter}
            UNION
            SELECT p.vehicle_id, p.service_date, p.trip_id, coalesce(p.route_id, t.route_id)
            FROM (
                SELECT DISTINCT vehicle_id, service_date, trip_id, route_id
                FROM {assignment_positions} {assignment_filter}
                WHERE service_date IS NOT NULL AND trip_id IS NOT NULL
                    AND nullif(trim(vehicle_id), '') IS NOT NULL
            ) p
            {assignment_join}
        ), sequenced AS (
            SELECT p.*, cadence.cadence_us, lead(trip_id) OVER captured AS next_trip,
                lead(service_date) OVER captured AS next_service_date,
                lead(captured_at_utc) OVER captured AS next_capture
            FROM positions p JOIN selected USING (vehicle_id)
            {vehicle_cadence_join("p.last_seen_at_utc")}
            WINDOW captured AS (
                PARTITION BY vehicle_id ORDER BY captured_at_utc, service_date, trip_id
            )
        )
        {trip_starts}
        , service AS (
            SELECT {service_entity} AS entity,
                {service_days} AS days,
                sum({service_weight}) AS service_us
            FROM sequenced {service_segments}
            WHERE service_date IS NOT NULL AND trip_id IS NOT NULL {service_mode_filter}
            {entity_groups}
        ), trip_entities AS (
            SELECT DISTINCT {entity} AS entity, service_date, trip_id
            FROM assignments JOIN selected USING (vehicle_id) {trip_start_join}
            {trip_groups}
        ), trip_counts AS (
            SELECT entity, count(*) AS trips_run FROM trip_entities GROUP BY entity
        ), routes AS (
            SELECT {entity} AS entity, list(DISTINCT route_id) AS lines
            FROM assignments JOIN selected USING (vehicle_id) {trip_start_join}
            WHERE route_id IS NOT NULL {entity_groups}
        ), keys AS ({keys})
        {coverage_sql}
        {reporting_sql}
        {completion_sql}
        SELECT k.entity, r.lines, coalesce(s.days, 0), coalesce(s.service_us, 0),
            coalesce(t.trips_run, 0), {reporting_counts}, {completion_counts},
            {longest_silent_cols}
        FROM keys k
        LEFT JOIN service s ON k.entity IS NOT DISTINCT FROM s.entity
        LEFT JOIN trip_counts t ON k.entity IS NOT DISTINCT FROM t.entity
        LEFT JOIN routes r ON k.entity IS NOT DISTINCT FROM r.entity
        {reporting_join}
        {completion_join}
    """
    return sql, params


def vehicle_stats_query(
    paths: dict[str, list[str]],
    scope: list[object],
    by_vehicle: bool,
    reporting: bool,
    completion: bool,
    *,
    by_hour: bool = False,
    by_line: bool = False,
    vehicle: str | None = None,
    include_network: bool = False,
    conn: duckdb.DuckDBPyConnection | None = None,
) -> tuple[str, list[object]]:
    """Build vehicle stats SQL against an in-scope selected_vehicles relation."""
    return _vehicle_stats_body(
        paths,
        scope,
        by_vehicle,
        reporting,
        completion,
        by_hour=by_hour,
        by_line=by_line,
        vehicle=vehicle,
        include_network=include_network,
        shared_sources=False,
        conn=conn,
    )


_VEHICLE_PUNCTUALITY_CAUTION = Text(
    "A vehicle’s lateness mostly reflects the lines and hours it is assigned to.",
    "Le retard d’un véhicule reflète surtout les lignes et les heures auxquelles il est affecté.",
)
_VEHICLE_PUNCTUALITY = tuple(
    replace(
        measure,
        id=f"vehicle_{measure.id}",
        counts=PUNCTUALITY.counts,
        exclusions=PUNCTUALITY.exclusions,
        limits=Text(
            f"{_VEHICLE_PUNCTUALITY_CAUTION.en} {PUNCTUALITY.limits.en}",
            f"{_VEHICLE_PUNCTUALITY_CAUTION.fr} {PUNCTUALITY.limits.fr}",
        ),
        extra_tables=(STOP_EVENTS,),
        ranking_kinds=(),
    )
    for measure in PUNCTUALITY.measures
)
VEHICLE_COLUMNS = {
    "days_in_service": Text("Days in service", "Jours en service"),
    "hours_in_service": Text("Vehicle-hours in service", "Heures-véhicules en service"),
    "lines_run": Text("Distinct lines", "Lignes distinctes"),
    "trips_run": Text("Trips run", "Trajets effectués"),
    "reporting_gaps": Text("Times reporting stopped", "Interruptions des signalements"),
    "silent_hours": Text("Hours without reports", "Heures sans signalement"),
    "longest_silent_seconds": Text("Longest silence (s)", "Plus long silence (s)"),
    "longest_silent_date": Text("Date of longest silence", "Date du plus long silence"),
    "reporting_gaps_capture_gap": Text(
        "Silences excluded for data interruptions",
        "Silences exclus pour interruption de la réception",
    ),
    "reporting_gaps_capture_gap_hours": Text(
        "Hours excluded for data interruptions", "Heures exclues pour interruption de la réception"
    ),
    "completion_confirmed_upstream_reassignments": Text(
        "Confirmed upstream reassignments", "Réaffectations confirmées avant le terminus"
    ),
    "completion_sample": Text("Trips assessed for completion", "Trajets évalués"),
    "completion_capture_gap": Text(
        "Trips with data interruptions", "Trajets avec réception interrompue"
    ),
    "completion_unknown": Text("Trips with unknown status", "Trajets à l’état inconnu"),
    **{f"punctuality_{key}": label for key, (_, label) in PUNCTUALITY_COUNTS.items()},
    **{f"punctuality_{key}": label for key, label in PUNCTUALITY_BASES.items()},
    **{
        f"punctuality_{m.id}": m.count_label
        for m in PUNCTUALITY.measures
        if m.count_label is not None
    },
}
_VEHICLE_LIMITS = Text(
    "A reporting gap shows silence in the received feed: it cannot tell whether the vehicle was "
    "in the garage or on the road with a silent transmitter. A day is marked not tracked when "
    f"fewer than {MIN_STABLE_READING_SHARE:.0%} of vehicle readings carry an ID seen at least "
    f"{MIN_STABLE_ID_READINGS} times, or when fewer than that share of confirmed trips link to "
    "those IDs. Repeated IDs provide continuity within the day. Vehicle hours use the times data "
    "was received and never extend past the vehicle’s next report.",
    "Une interruption signale un silence dans le flux reçu\u00a0: elle ne dit pas si le véhicule "
    "était au garage ou sur la route avec un émetteur silencieux. Un jour est marqué comme non "
    f"suivi si moins de {fr_pct(MIN_STABLE_READING_SHARE)} des relevés portent un identifiant vu "
    f"au moins {MIN_STABLE_ID_READINGS} fois, ou si une part inférieure des trajets confirmés est "
    "liée à ces identifiants. La répétition d’un identifiant témoigne de sa continuité dans la "
    "journée. Les heures-véhicules utilisent les heures de réception et ne dépassent jamais le "
    "relevé suivant.",
)
_VEHICLE_REPORTING_EXCLUSIONS = Text(
    "Silences that overlap a data interruption are left out of the count and duration. The "
    "vehicle-position feed must keep arriving throughout the silence, with advancing, nonempty "
    f"publications at most {MAX_POLL_AGE_SECONDS} s old plus the declared source lag and at most "
    f"{MAX_POLL_SPACING_SECONDS} s apart, or the city’s declared longer spacing. Excluded "
    "silences appear separately in the evidence.",
    "Les silences qui coïncident avec une interruption de la réception sont exclus du nombre et "
    "de la durée. La réception du flux de positions doit être continue pendant le silence, avec "
    "des publications non vides et plus récentes que les précédentes datant d’au plus "
    f"{MAX_POLL_AGE_SECONDS}\u00a0s plus le décalage déclaré de la source et espacées d’au plus "
    f"{MAX_POLL_SPACING_SECONDS}\u00a0s, ou de l’espacement plus long déclaré pour la ville. Les "
    "silences exclus figurent à part dans les données justificatives.",
)
_VEHICLE_COMPLETION_METHOD = Text(
    "Trips not finished are marked not tracked because live feeds do not reliably show when "
    "a trip ends early.",
    "Les trajets non terminés sont marqués comme non suivis parce que les flux en direct ne "
    "montrent pas de façon fiable quand un trajet se termine tôt.",
)


def vehicle_rows(
    conn: duckdb.DuckDBPyConnection,
    family: Family,
    paths: dict[str, list[str]],
    question: Question,
    version: str,
    group: EntityKind | None,
    *,
    include_network: bool = False,
) -> dict[EntityKey, Batch]:
    if not _COMPLETION_TRACKED and question.measure in VEHICLE_COMPLETION_IDS:
        return {}
    reporting = question.measure == family.id or question.measure in VEHICLE_REPORTING_IDS
    completion = _COMPLETION_TRACKED and (
        question.measure == family.id or question.measure in VEHICLE_COMPLETION_IDS
    )
    stats, stats_params = _vehicle_stats_body(
        paths,
        [question.city, version, question.start, question.end],
        group == "vehicle" or question.group == "vehicle",
        reporting,
        completion,
        by_hour=question.group == "hour",
        by_line=question.group == "line",
        vehicle=question.vehicle,
        route_type=question.route_type,
        include_network=include_network,
        shared_sources=True,
        conn=conn,
    )
    timing_cte = ""
    timing_rows = ""
    timing_params: list[object] = []
    timing_counters: dict[str, str] = {}
    if group is None and (
        question.measure == family.id or question.measure in VEHICLE_PUNCTUALITY_IDS
    ):
        timing, timing_params, timing_counters, _ = punctuality_query(
            PUNCTUALITY, paths, question, version, None, for_vehicles=True
        )
        timing_columns = ", ".join(("entity", "edge", "routes", *timing_counters))
        timing_cte = f", timing({timing_columns}) AS ({timing})"
        timing_rows = "UNION ALL SELECT NULL, timing, false FROM timing"

    stats_columns = ", ".join(("entity", "routes", *VEHICLE_STAT_COLUMNS))
    pos_scan = table_scan(paths[VEHICLE_POSITIONS], city=question.city, version=version)
    trip_scan = table_scan(paths[TRIP_DAYS], city=question.city, version=version)
    rows = conn.execute(
        f"""
        WITH all_positions AS MATERIALIZED (
            SELECT vehicle_id, readings, service_date, trip_id, route_id, observed_at_utc,
                last_seen_at_utc, captured_at_utc
            {pos_scan.from_where}
        ), all_trips AS MATERIALIZED (
            SELECT * {trip_scan.from_where}
        ), tracking AS (
            WITH {_tracked_vehicles_ctes("all_positions", "all_trips")}
        ), selected_vehicles AS (
            SELECT vehicle_id FROM tracking, unnest(ids) AS stable(vehicle_id)
            WHERE (?::VARCHAR IS NULL OR vehicle_id = ?)
        ), stats({stats_columns}) AS ({stats})
        {timing_cte}
        SELECT stats, NULL, false FROM stats
        {timing_rows}
        UNION ALL SELECT NULL, NULL, true FROM tracking WHERE ids IS NULL
        """,
        [
            *pos_scan.params,
            *trip_scan.params,
            question.vehicle,
            question.vehicle,
            *stats_params,
            *timing_params,
        ],
    ).fetchall()
    results: dict[EntityKey, Batch] = {}
    timing_batches = []
    for stats_row, timing_row, untracked in rows:
        if untracked:
            return {(None,): Batch()}
        if stats_row is not None:
            entity = stats_row["entity"]
            network_total = include_network and entity is None
            key = (entity,) if (group or question.group) and not network_total else ()
            longest_us = stats_row["longest_silent_us"]
            longest_date = stats_row["longest_silent_date"]
            longest_silent = (
                (int(longest_us), str(longest_date))
                if longest_us is not None and longest_date is not None
                else None
            )
            results[key] = Batch(
                counts=Counter(
                    {
                        "tracked_vehicle_days": 1,
                        **{name: stats_row[name] for name in VEHICLE_COUNTS},
                    }
                ),
                vehicle_routes=set(stats_row["routes"] or ()),
                longest_silent=longest_silent,
            )
        elif timing_row is not None:
            timing_batches.append(
                (
                    timing_row["entity"],
                    timing_row["edge"],
                    timing_row["routes"],
                    *(timing_row[name] for name in timing_counters),
                )
            )
    for timing_key, punctuality in grouped_batches(
        timing_batches, timing_counters, "classified", bool(question.group)
    ).items():
        if timing_key in results:
            results[timing_key].update(punctuality)
    return results


def vehicle_answer(
    _family: Family,
    selected: tuple[Measure, ...],
    totals: Batch,
    window: ReadWindow,
    *,
    hour: int | None = None,
    hour_range: tuple[int, int] | None = None,
) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
    counts = totals.counts
    tracked = counts["tracked_vehicle_days"] > 0
    if window.no_days_measured:
        state = "not_measured"
    elif window.not_tracked and len(window.not_tracked) == len(window.included):
        state = "not_tracked"
    else:
        state = "measured" if tracked else "unknown"

    hours = counts["service_us"] / US_PER_HOUR
    completion_sample = counts["completion_sample"]
    days_below_threshold = counts["completion_days_below_threshold"]
    ran_trips = counts["completion_ran_trips"]
    observed_termini = counts["completion_observed_termini"]
    vcounts = {
        "days_in_service": counts["days_in_service"],
        "hours_in_service": hours,
        "lines_run": len(totals.vehicle_routes),
        "trips_run": counts["trips_run"],
        "reporting_gaps": counts["reporting_gaps"],
        "silent_hours": counts["silent_us"] / US_PER_HOUR,
        "completion_sample": completion_sample,
    }
    excluded = {key: counts[key] for key in ("completion_capture_gap", "completion_unknown")}
    states = dict.fromkeys((m.id for m in selected), state)
    completion_ids = states.keys() & VEHICLE_COMPLETION_IDS
    states.update(dict.fromkeys(completion_ids, "not_tracked"))
    values: dict[str, float | None] = dict.fromkeys(states)
    samples = dict.fromkeys(states, 0)
    punctuality_selected = tuple(
        measure for measure in PUNCTUALITY.measures if f"vehicle_{measure.id}" in states
    )
    timing_evidence: dict[str, int | None] = {}
    timing_coverage: dict[str, Any] = {}
    if punctuality_selected:
        timing_window = ReadWindow(
            {},
            measured=window.measured,
            included=window.included if tracked else [],
            missing_in_cut=window.missing_in_cut,
        )
        timing_state, timing_values, timing, timing_samples = punctuality_answer(
            PUNCTUALITY,
            punctuality_selected,
            totals,
            timing_window,
        )
        timing_evidence = {**timing["counts"], **timing["excluded"]}
        timing_coverage = {
            key: timing[key] for key in ("share_observed", *COVERAGE_COLUMNS) if key in timing
        }
        for key, value in timing_values.items():
            name = f"vehicle_{key}"
            states[name] = timing_state if tracked else state
            values[name] = value if tracked else None
            samples[name] = timing_samples[key]
    if tracked:
        for name in states.keys() - VEHICLE_PUNCTUALITY_IDS - completion_ids:
            if name == VEHICLE_RANKING_DEFAULT:
                samples[name] = counts["service_us"]
                if hours >= MIN_VEHICLE_REPORTING_HOURS:
                    values[name] = 100 * counts["reporting_gaps"] / hours
                else:
                    states[name] = "too_few_to_judge"
            else:
                values[name] = vcounts[name.removeprefix("vehicle_")]

    if not any(value is not None for value in values.values()):
        state = next(iter(states.values()))
    reporting_measured = tracked and any(m.id in VEHICLE_REPORTING_IDS for m in selected)
    longest_silent = (
        totals.longest_silent if reporting_measured and counts["reporting_gaps"] > 0 else None
    )
    completion_diagnostics = _COMPLETION_TRACKED and tracked and bool(completion_ids)
    return (
        state,
        values,
        {
            "counts": {
                **{
                    key: value if tracked else None
                    for key, value in vcounts.items()
                    if key
                    not in {
                        "completion_sample",
                        "reporting_gaps",
                        "silent_hours",
                    }
                },
                "completion_confirmed_upstream_reassignments": (
                    counts["unfinished_trips"] if completion_diagnostics else None
                ),
                "completion_sample": completion_sample if completion_diagnostics else None,
                "reporting_gaps": counts["reporting_gaps"] if reporting_measured else None,
                "silent_hours": vcounts["silent_hours"] if reporting_measured else None,
                "longest_silent_seconds": (
                    round(longest_silent[0] / 1_000_000, 1) if longest_silent is not None else None
                ),
                "longest_silent_date": longest_silent[1] if longest_silent is not None else None,
                **{
                    key: timing_evidence.get(key.removeprefix("punctuality_"))
                    for key in VEHICLE_COLUMNS
                    if key.startswith("punctuality_")
                },
            },
            "excluded": {
                **{
                    key: value if completion_diagnostics else None
                    for key, value in excluded.items()
                },
                "reporting_gaps_capture_gap": (
                    counts["reporting_gaps_capture_gap"] if reporting_measured else None
                ),
                "reporting_gaps_capture_gap_hours": (
                    counts["reporting_gaps_capture_gap_us"] / US_PER_HOUR
                    if reporting_measured
                    else None
                ),
            },
            "measure_states": states,
            **(
                {
                    "completion_coverage": {
                        "ran_trips": ran_trips if completion_diagnostics else None,
                        "observed_termini": observed_termini if completion_diagnostics else None,
                        "observed_terminus_share": (
                            observed_termini / ran_trips
                            if completion_diagnostics and ran_trips
                            else None
                        ),
                        "minimum_share": MIN_VEHICLE_TERMINUS_SHARE,
                        "days_below_threshold": days_below_threshold,
                        "reason": TRIP_END_NOT_OBSERVABLE,
                    },
                }
                if completion_ids
                else {}
            ),
            **timing_coverage,
        },
        samples,
    )


VEHICLES = Family(
    id=VEHICLES_ID,
    label=Text("Vehicles", "Véhicules"),
    method_version="vehicles-v5",
    since="2026-11-22",
    tables=(VEHICLE_POSITIONS, TRIP_DAYS, FEED_POLLS),
    query=vehicle_rows,
    evaluator=vehicle_answer,
    minimum_sample=1,
    counts=Text(
        "Follows vehicles carrying a stable identifier during the day across their trip-linked "
        "reports. Network days count dates with at least one tracked vehicle in service; "
        "network hours add time across vehicles, while lines and dated trips count once across "
        "the fleet.",
        "Suit les véhicules dotés d’un identifiant stable au fil de la journée à partir de "
        "leurs relevés liés à un trajet. À l’échelle du réseau, les jours comptent les dates "
        "où au moins un véhicule suivi est en service\u00a0; les heures s’additionnent entre "
        "véhicules, tandis que les lignes et les trajets datés sont comptés une seule fois.",
    ),
    exclusions=Text(
        "Reports without a stable vehicle ID or without a trip link are left out of vehicle "
        "service totals. Because live feeds cannot reliably confirm early trip endings, "
        "unfinished-trip measures remain marked not tracked while diagnostic evidence separates "
        "reached termini, confirmed reassignments, unknown outcomes and data interruptions.",
        "Les relevés sans identifiant de véhicule stable ou sans trajet associé sont exclus "
        "des totaux de service par véhicule. Comme les flux en direct ne permettent pas de "
        "confirmer de façon fiable les fins de trajet anticipées, les mesures sur les trajets "
        "non terminés restent marquées comme non suivies, tandis que les données de diagnostic "
        "distinguent les terminus atteints, les réaffectations confirmées, les issues "
        "inconnues et les interruptions de la réception.",
    ),
    limits=_VEHICLE_LIMITS,
    columns=VEHICLE_COLUMNS,
    evidence_columns={
        "share_observed": EVIDENCE_COLUMNS["share_observed"],
        "days_not_tracked": Text("Days without vehicle tracking", "Jours sans suivi des véhicules"),
    },
    measures=(
        Measure(
            "vehicle_days_in_service",
            "count",
            Text(
                "Days on which a tracked vehicle sent at least one position while on a trip.",
                "Jours où un véhicule suivi a transmis au moins une position pendant un trajet.",
            ),
            ranking_kinds=(),
        ),
        Measure(
            "vehicle_hours_in_service",
            "hours",
            Text(
                "Observed time a vehicle spent on trips. Each reading extends up to three "
                "reporting intervals toward the next state, or one reporting interval for the "
                "final reading, using that day’s median spacing between feed publications.",
                "Durée observée pendant laquelle un véhicule a assuré des trajets. Chaque "
                "relevé est augmenté d’au plus trois intervalles de signalement jusqu’à l’état "
                "suivant, ou d’un intervalle pour le dernier relevé, selon l’écart médian "
                "entre les publications du flux ce jour-là.",
            ),
            ranking_kinds=(),
        ),
        Measure(
            "vehicle_lines_run",
            "count",
            Text(
                "Distinct lines a vehicle served on confirmed trips or trip-linked reports.",
                "Lignes distinctes desservies par un véhicule selon les trajets confirmés et "
                "les relevés liés à un trajet.",
            ),
            ranking_kinds=(),
        ),
        Measure(
            "vehicle_trips_run",
            "count",
            Text(
                "Distinct dated trips confirmed or linked to a vehicle’s position reports.",
                "Trajets datés distincts confirmés ou liés aux relevés de position d’un véhicule.",
            ),
            ranking_kinds=(),
        ),
        Measure(
            "vehicle_reporting_gaps",
            "count",
            Text(
                f"Counts pauses longer than {MIN_REPORTING_SILENCE_MINUTES} minutes and longer "
                "than three times the feed’s median reporting interval that day, between two "
                "successive vehicle reports on the same trip.",
                f"Compte les interruptions de plus de {MIN_REPORTING_SILENCE_MINUTES} minutes "
                "qui dépassent aussi trois fois l’intervalle de signalement médian du flux "
                "ce jour-là, entre deux relevés successifs du véhicule sur le même trajet.",
            ),
            extra_tables=(FEED_POLLS,),
            exclusions=_VEHICLE_REPORTING_EXCLUSIONS,
            ranking_kinds=(),
        ),
        Measure(
            "vehicle_silent_hours",
            "hours",
            Text(
                "Total time spent inside counted reporting gaps.",
                "Durée totale passée dans les interruptions de signalement comptées.",
            ),
            extra_tables=(FEED_POLLS,),
            exclusions=_VEHICLE_REPORTING_EXCLUSIONS,
            ranking_kinds=(),
        ),
        Measure(
            VEHICLE_RANKING_DEFAULT,
            "per_100_vehicle_hours",
            Text(
                "Rate of reporting gaps per 100 observed vehicle-hours in service. A gap "
                f"counts when it exceeds {MIN_REPORTING_SILENCE_MINUTES} minutes and three "
                "times the feed’s median reporting interval that day, between successive "
                "reports on the same trip.",
                "Taux d’interruptions du signal par 100 heures-véhicules observées en service. "
                f"Une interruption compte si elle dépasse {MIN_REPORTING_SILENCE_MINUTES} minutes "
                "et trois fois l’intervalle de signalement médian du flux ce jour-là, entre "
                "deux relevés successifs sur le même trajet.",
            ),
            counts=Text(
                "Divides counted reporting gaps by observed hours in service, scaled to 100 "
                f"hours. Rankings require at least {MIN_VEHICLE_RANKING_HOURS} hours in "
                "service so one gap changes the rate by at most 10 per 100 hours.",
                "Divise le nombre d’interruptions comptées par les heures observées en "
                "service, ramené à 100 heures. Le classement exige au moins "
                f"{MIN_VEHICLE_RANKING_HOURS} heures en service afin qu’une interruption ne "
                "modifie le taux que d’au plus 10 par 100 heures.",
            ),
            extra_tables=(FEED_POLLS,),
            exclusions=_VEHICLE_REPORTING_EXCLUSIONS,
            worst_first_descending=True,
            ranking_kinds=("vehicle",),
            ranking_minimum_sample=MIN_VEHICLE_RANKING_HOURS,
            minimum_sample=MIN_VEHICLE_REPORTING_HOURS,
        ),
        Measure(
            "vehicle_unfinished_trips",
            "count",
            _VEHICLE_COMPLETION_METHOD,
            extra_tables=(STOP_EVENTS, FEED_POLLS),
            ranking_kinds=(),
        ),
        Measure(
            "vehicle_unfinished_trips_per_100_trips",
            "per_100_trips",
            _VEHICLE_COMPLETION_METHOD,
            extra_tables=(STOP_EVENTS, FEED_POLLS),
            ranking_kinds=(),
        ),
        *_VEHICLE_PUNCTUALITY,
    ),
)
