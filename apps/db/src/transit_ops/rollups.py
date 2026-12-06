"""Build, publish, and backfill deterministic daily rollups/v1 diagnostic summaries."""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any
from zoneinfo import ZoneInfo

import duckdb

from transit_ops.clean_day import CLEANING_VERSION
from transit_ops.clean_day_inputs import declaration_for
from transit_ops.core.models import FeedKind, ProviderManifest
from transit_ops.ingestion.storage import BronzeStorage, storage_for_location
from transit_ops.lake.objects import PutOutcome, file_sha256_and_size, put_create_only
from transit_ops.providers.registry import ProviderRegistry

ROLLUPS_PREFIX = "rollups/v1"
ROLLUP_SCHEMA_VERSION = 1

# Keep every diagnostic constant identical to
# apps/engine/src/transit_engine/{gps_integrity,coverage,capture}.py.
GPS_INTEGRITY_METHOD_VERSION = "gps-integrity-v1"
NULL_ISLAND_EPSILON_DEG = 0.01
MIN_JUMP_DT_SECONDS = 5.0
MAX_JUMP_DT_SECONDS = 300.0
MIN_JUMP_METRES = 500.0
MAX_PLAUSIBLE_SPEED_KMH = 130.0
MAX_DAY_EXAMPLES = 10
_EARTH_RADIUS_M = 6_371_000.0

MISSING_DATA_METHOD_VERSION = "missing-data-v1"
MIN_HOUR_CAPTURE_COVERAGE = 0.8
PARTIAL_DAY_HOURS_RATIO = 0.9
MAX_POLL_AGE_SECONDS = 120
MAX_POLL_SPACING_SECONDS = 120
STOP_ELIGIBILITY_VERSION = 9

STOP_EVENTS = "stop_events.parquet"
TRIP_DAYS = "trip_days.parquet"
FEED_POLLS = "feed_polls.parquet"
VEHICLE_POSITIONS = "vehicle_positions.parquet"
COLD_MARKER = ".cold-r2"
# Cap DuckDB RAM while the clean-day Python heap is still live; spills stay within
# run-clean-days.sh's 4608 MiB scratch reserve.
MEMORY_LIMIT = "512MiB"
MAX_TEMP_DIRECTORY_SIZE = "4GiB"

_DAY_MANIFEST_RE = re.compile(r"^([0-9]{4}-[0-9]{2}-[0-9]{2})/v([1-9][0-9]*)/manifest\.json$")


@dataclass(frozen=True)
class RollupBackfillSummary:
    providers: tuple[str, ...]
    cleaning_version: str
    dry_run: bool
    built: int
    already_equal: int
    would_build: int
    skipped_existing: int
    skipped_unmeasured: int
    used_local_mirror: int
    failed: dict[str, str]

    def as_dict(self) -> dict[str, Any]:
        return {
            "providers": list(self.providers),
            "cleaning_version": self.cleaning_version,
            "dry_run": self.dry_run,
            "built": self.built,
            "already_equal": self.already_equal,
            "would_build": self.would_build,
            "skipped_existing": self.skipped_existing,
            "skipped_unmeasured": self.skipped_unmeasured,
            "used_local_mirror": self.used_local_mirror,
            "failed": dict(sorted(self.failed.items())),
        }


def rollup_key(
    provider: str,
    day: date,
    *,
    cleaning_version: str = CLEANING_VERSION,
) -> str:
    return f"{ROLLUPS_PREFIX}/{provider}/{day.isoformat()}/v{cleaning_version}.json"


def _week_start(day: date) -> date:
    return day - timedelta(days=day.weekday())


def _share(numerator: int, denominator: int) -> float | None:
    return numerator / denominator if denominator > 0 else None


def _service_anchor_utc(day: date, timezone: str) -> datetime:
    tz = ZoneInfo(timezone)
    noon = datetime.combine(day, time(12), tz)
    return noon.astimezone(UTC) - timedelta(hours=12)


def _merge_intervals(intervals: list[tuple[float, float]]) -> list[tuple[float, float]]:
    if not intervals:
        return []
    ordered = sorted(intervals)
    merged: list[tuple[float, float]] = [ordered[0]]
    for start, end in ordered[1:]:
        prev_start, prev_end = merged[-1]
        if start <= prev_end:
            merged[-1] = (prev_start, max(prev_end, end))
        else:
            merged.append((start, end))
    return merged


def _covered_seconds(
    merged_runs: list[tuple[float, float]], slot_start: float, slot_end: float
) -> float:
    total = 0.0
    for start, end in merged_runs:
        if end <= slot_start:
            continue
        if start >= slot_end:
            break
        total += min(end, slot_end) - max(start, slot_start)
    return total


def _declared_bounds(declaration: ProviderManifest) -> tuple[float, float, float, float] | None:
    bounds = declaration.provider.bounds
    if bounds is None:
        return None
    west, south, east, north = (
        float(bounds.min_longitude),
        float(bounds.min_latitude),
        float(bounds.max_longitude),
        float(bounds.max_latitude),
    )
    if west < east and south < north:
        return (west, south, east, north)
    return None


def _has_vehicle_positions_feed(declaration: ProviderManifest) -> bool:
    return any(
        feed.is_enabled and feed.feed_kind == FeedKind.VEHICLE_POSITIONS
        for feed in declaration.feeds.values()
    )


def _format_epoch_us(value: object) -> str:
    if isinstance(value, (int, float)):
        return (datetime(1970, 1, 1, tzinfo=UTC) + timedelta(microseconds=int(value))).isoformat()
    return str(value)


def _haversine_sql(lat1: str, lon1: str, lat2: str, lon2: str) -> str:
    return (
        f"(2.0 * {_EARTH_RADIUS_M} * asin(least(1.0, sqrt("
        f"pow(sin(radians(({lat2}) - ({lat1})) / 2.0), 2) + "
        f"cos(radians({lat1})) * cos(radians({lat2})) * "
        f"pow(sin(radians(({lon2}) - ({lon1})) / 2.0), 2)))))"
    )


def _poll_coverage_sql() -> str:
    return f"""
        realtime_polls AS (
            SELECT service_date, feed, captured_at_utc, feed_timestamp_utc, result, entity_count
            FROM read_parquet(?, hive_partitioning = false)
            WHERE provider = ? AND cleaning_version = ? AND service_date BETWEEN ? AND ?
                AND feed IN ('trip_updates', 'vehicle_positions')
        ), realtime_feed_counts AS (
            SELECT service_date, count(DISTINCT feed) AS required_feeds
            FROM realtime_polls GROUP BY service_date
        ), poll_times AS (
            SELECT service_date, feed, captured_at_utc, max(feed_timestamp_utc) AS published
            FROM realtime_polls
            WHERE result = 'ok' AND entity_count > 0 AND feed_timestamp_utc <= captured_at_utc
            GROUP BY service_date, feed, captured_at_utc
        ), poll_history AS (
            SELECT *, max(published) OVER (
                PARTITION BY service_date, feed ORDER BY captured_at_utc
                ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
            ) AS earlier_publication
            FROM poll_times
        ), usable_polls AS (
            SELECT *, epoch(captured_at_utc - lag(captured_at_utc) OVER (
                PARTITION BY service_date, feed ORDER BY captured_at_utc
            )) > {MAX_POLL_SPACING_SECONDS} AS starts_after_gap
            FROM poll_history
            WHERE (earlier_publication IS NULL OR published > earlier_publication)
                AND epoch(captured_at_utc - published) <= coalesce(
                    map_extract_value(getvariable('poll_age_limits'), service_date::VARCHAR),
                    {MAX_POLL_AGE_SECONDS}
                )
        ), poll_runs AS (
            SELECT *, count(*) FILTER (starts_after_gap) OVER (
                PARTITION BY service_date, feed ORDER BY captured_at_utc
            ) AS run
            FROM usable_polls
        ), coverage AS (
            SELECT service_date, feed, min(captured_at_utc) AS covered_from,
                max(captured_at_utc) AS covered_to
            FROM poll_runs GROUP BY service_date, feed, run HAVING count(*) >= 2
        )
    """


_CONTINUOUS_COVERAGE_SQL = """
    continuous_coverage AS (
        SELECT c.service_date, c.covered_from, c.covered_to
        FROM coverage c JOIN realtime_feed_counts f USING (service_date)
        WHERE f.required_feeds = 1
        UNION ALL
        SELECT t.service_date, greatest(t.covered_from, v.covered_from),
            least(t.covered_to, v.covered_to)
        FROM coverage t JOIN coverage v USING (service_date)
        WHERE t.feed = 'trip_updates' AND v.feed = 'vehicle_positions'
            AND t.covered_from <= v.covered_to AND v.covered_from <= t.covered_to
    )
"""


def _poll_age_limit(manifest: dict[str, Any], declaration: ProviderManifest) -> int:
    scorecard_decl = manifest.get("scorecard_declaration")
    lag: object = None
    if isinstance(scorecard_decl, dict):
        lag = scorecard_decl.get("live_source_lag_seconds")
    if lag is None:
        lag = manifest.get("live_source_lag_seconds")
    if lag is None:
        lag = declaration.provider.live_source_lag_seconds
    if isinstance(lag, bool) or not isinstance(lag, int) or lag < 0:
        raise ValueError("live_source_lag_seconds must be a nonnegative integer")
    return MAX_POLL_AGE_SECONDS + lag


def _compute_gps_integrity_section(
    conn: duckdb.DuckDBPyConnection,
    provider: str,
    version: str,
    day: date,
    bounds: tuple[float, float, float, float] | None,
    positions_path: str,
) -> dict[str, Any]:
    day_iso = day.isoformat()
    has_bounds = bounds is not None
    west, south, east, north = bounds if bounds is not None else (-180.0, -90.0, 180.0, 90.0)
    oob_expr = (
        "(has_coords AND NOT is_null_island AND "
        "(longitude < ? OR longitude > ? OR latitude < ? OR latitude > ?))"
        if has_bounds
        else "false"
    )
    dist_sql = _haversine_sql("prev_lat", "prev_lon", "latitude", "longitude")
    base_cte = f"""
        WITH raw_pos AS (
            SELECT
                vehicle_id,
                route_id,
                observed_at_utc,
                captured_at_utc,
                latitude,
                longitude,
                (latitude IS NOT NULL AND longitude IS NOT NULL) AS has_coords,
                (
                    latitude IS NOT NULL
                    AND longitude IS NOT NULL
                    AND abs(latitude) < {NULL_ISLAND_EPSILON_DEG}
                    AND abs(longitude) < {NULL_ISLAND_EPSILON_DEG}
                ) AS is_null_island
            FROM read_parquet(?, hive_partitioning = false)
            WHERE provider = ? AND cleaning_version = ?
        ), classified AS (
            SELECT
                *,
                {oob_expr} AS is_out_of_bounds
            FROM raw_pos
        ), in_bounds AS (
            SELECT
                vehicle_id,
                route_id,
                observed_at_utc,
                captured_at_utc,
                latitude,
                longitude,
                lag(latitude) OVER (
                    PARTITION BY vehicle_id ORDER BY observed_at_utc, captured_at_utc
                ) AS prev_lat,
                lag(longitude) OVER (
                    PARTITION BY vehicle_id ORDER BY observed_at_utc, captured_at_utc
                ) AS prev_lon,
                epoch(observed_at_utc) - epoch(
                    lag(observed_at_utc) OVER (
                        PARTITION BY vehicle_id ORDER BY observed_at_utc, captured_at_utc
                    )
                ) AS dt_s
            FROM classified
            WHERE has_coords AND NOT is_null_island AND NOT is_out_of_bounds
        ), jumps AS (
            SELECT
                vehicle_id,
                route_id,
                observed_at_utc,
                latitude,
                longitude,
                prev_lat,
                prev_lon,
                dt_s,
                {dist_sql} AS dist_m,
                ({dist_sql} / dt_s) * 3.6 AS speed_kmh
            FROM in_bounds
            WHERE prev_lat IS NOT NULL
                AND dt_s >= {MIN_JUMP_DT_SECONDS}
                AND dt_s <= {MAX_JUMP_DT_SECONDS}
        ), flagged_jumps AS (
            SELECT *
            FROM jumps
            WHERE dist_m >= {MIN_JUMP_METRES}
                AND speed_kmh > {MAX_PLAUSIBLE_SPEED_KMH}
        ), flagged_union AS (
            SELECT
                'null_island' AS kind,
                vehicle_id,
                route_id,
                observed_at_utc,
                latitude,
                longitude,
                NULL::DOUBLE AS prev_lat,
                NULL::DOUBLE AS prev_lon,
                NULL::DOUBLE AS dist_m,
                NULL::DOUBLE AS dt_s,
                NULL::DOUBLE AS speed_kmh
            FROM classified
            WHERE is_null_island
            UNION ALL
            SELECT
                'out_of_bounds' AS kind,
                vehicle_id,
                route_id,
                observed_at_utc,
                latitude,
                longitude,
                NULL::DOUBLE,
                NULL::DOUBLE,
                NULL::DOUBLE,
                NULL::DOUBLE,
                NULL::DOUBLE
            FROM classified
            WHERE is_out_of_bounds
            UNION ALL
            SELECT
                'teleport_jump' AS kind,
                vehicle_id,
                route_id,
                observed_at_utc,
                latitude,
                longitude,
                prev_lat,
                prev_lon,
                dist_m,
                dt_s,
                speed_kmh
            FROM flagged_jumps
        )
    """
    params: list[object] = [positions_path, provider, version]
    if has_bounds:
        params.extend([west, east, south, north])

    summary_row = conn.execute(
        f"""
        {base_cte}
        SELECT
            (SELECT count(*) FROM classified) AS total_positions,
            (SELECT count(*) FROM classified WHERE has_coords) AS with_coords,
            (SELECT count(*) FROM classified WHERE NOT has_coords) AS missing_coords,
            (SELECT count(*) FROM classified WHERE is_null_island) AS null_island,
            (SELECT count(*) FROM classified WHERE is_out_of_bounds) AS out_of_bounds,
            (SELECT count(*) FROM flagged_jumps) AS teleport_jumps,
            (SELECT list(DISTINCT vehicle_id ORDER BY vehicle_id)
             FROM flagged_union WHERE vehicle_id IS NOT NULL) AS vehicles,
            (SELECT list(DISTINCT route_id ORDER BY route_id)
             FROM flagged_union WHERE route_id IS NOT NULL) AS routes
        """,
        params,
    ).fetchone()

    total_positions = int(summary_row[0] or 0) if summary_row else 0
    with_coords = int(summary_row[1] or 0) if summary_row else 0
    missing_coords = int(summary_row[2] or 0) if summary_row else 0
    null_island = int(summary_row[3] or 0) if summary_row else 0
    out_of_bounds = int(summary_row[4] or 0) if summary_row else 0
    teleport_jumps = int(summary_row[5] or 0) if summary_row else 0
    flagged_vehicles = [str(v) for v in (summary_row[6] or ())] if summary_row else []
    flagged_routes = [str(r) for r in (summary_row[7] or ())] if summary_row else []
    flagged_positions = null_island + out_of_bounds + teleport_jumps

    examples: list[dict[str, Any]] = []
    if flagged_positions > 0:
        example_rows = conn.execute(
            f"""
            {base_cte}
            SELECT
                kind,
                vehicle_id,
                route_id,
                epoch_us(observed_at_utc) AS observed_us,
                latitude,
                longitude,
                prev_lat,
                prev_lon,
                dist_m,
                dt_s,
                speed_kmh
            FROM flagged_union
            ORDER BY
                CASE kind
                    WHEN 'teleport_jump' THEN 0
                    WHEN 'null_island' THEN 1
                    ELSE 2
                END,
                coalesce(speed_kmh, 0) DESC,
                observed_us DESC
            LIMIT {MAX_DAY_EXAMPLES}
            """,
            params,
        ).fetchall()
        for row in example_rows:
            kind = row[0]
            if kind not in ("null_island", "out_of_bounds", "teleport_jump"):
                continue
            item: dict[str, Any] = {
                "service_date": day_iso,
                "kind": kind,
                "vehicle_id": str(row[1]),
                "route_id": str(row[2]) if row[2] is not None else None,
                "observed_at_utc": _format_epoch_us(row[3]),
                "latitude": float(row[4]),
                "longitude": float(row[5]),
            }
            if kind == "teleport_jump":
                item.update(
                    {
                        "prev_latitude": float(row[6]) if row[6] is not None else None,
                        "prev_longitude": float(row[7]) if row[7] is not None else None,
                        "distance_m": float(row[8]) if row[8] is not None else None,
                        "elapsed_seconds": float(row[9]) if row[9] is not None else None,
                        "implied_speed_kmh": float(row[10]) if row[10] is not None else None,
                    }
                )
            examples.append(item)

    return {
        "method_version": GPS_INTEGRITY_METHOD_VERSION,
        "bounds": list(bounds) if bounds is not None else None,
        "week_start": _week_start(day).isoformat(),
        "total_positions": total_positions,
        "with_coords": with_coords,
        "missing_coords": missing_coords,
        "null_island": null_island,
        "out_of_bounds": out_of_bounds,
        "teleport_jumps": teleport_jumps,
        "flagged_positions": flagged_positions,
        "affected_vehicles": len(flagged_vehicles),
        "affected_routes": len(flagged_routes),
        "flagged_vehicle_ids": flagged_vehicles,
        "flagged_route_ids": flagged_routes,
        "examples": examples,
    }


def _compute_missing_data_section(
    conn: duckdb.DuckDBPyConnection,
    provider: str,
    version: str,
    day: date,
    declaration: ProviderManifest,
    manifest: dict[str, Any],
    *,
    stop_events_path: str,
    trip_days_path: str | None,
    feed_polls_path: str | None,
) -> dict[str, Any]:
    day_iso = day.isoformat()
    anchor_ts = _service_anchor_utc(day, declaration.provider.timezone).timestamp()
    merged_coverage: list[tuple[float, float]] = []
    usable_polls = 0
    empty_polls = 0
    error_polls = 0
    stale_or_duplicate_polls = 0
    largest_gap_seconds: int | None = None

    if feed_polls_path is not None:
        limit = _poll_age_limit(manifest, declaration)
        conn.execute(
            "SET VARIABLE poll_age_limits = map(?::VARCHAR[], ?::BIGINT[])",
            [[day_iso], [limit]],
        )
        poll_cte = _poll_coverage_sql()
        coverage_rows = conn.execute(
            f"""
            WITH {poll_cte}, {_CONTINUOUS_COVERAGE_SQL}
            SELECT epoch(covered_from), epoch(covered_to)
            FROM continuous_coverage
            WHERE service_date = ?
            ORDER BY covered_from
            """,
            [feed_polls_path, provider, version, day, day, day],
        ).fetchall()
        merged_coverage = _merge_intervals(
            [
                (float(start_ts) - anchor_ts, float(end_ts) - anchor_ts)
                for start_ts, end_ts in coverage_rows
                if start_ts is not None and end_ts is not None and end_ts >= start_ts
            ]
        )
        poll_stats = conn.execute(
            f"""
            WITH {poll_cte}, poll_gaps AS (
                SELECT epoch(
                    captured_at_utc - lag(captured_at_utc) OVER (
                        PARTITION BY service_date, feed ORDER BY captured_at_utc
                    )
                ) AS gap_s
                FROM usable_polls
                WHERE service_date = ?
            )
            SELECT
                (SELECT count(*) FROM usable_polls WHERE service_date = ?) AS usable,
                (SELECT count(*) FROM realtime_polls
                 WHERE service_date = ? AND result = 'empty') AS empty_polls,
                (SELECT count(*) FROM realtime_polls
                 WHERE service_date = ? AND result = 'error') AS error_polls,
                (SELECT count(*) FROM realtime_polls
                 WHERE service_date = ? AND result IN ('ok', 'duplicate')) AS stored_non_empty,
                (SELECT max(gap_s) FROM poll_gaps) AS max_gap
            """,
            [feed_polls_path, provider, version, day, day, day, day, day, day, day],
        ).fetchone()
        if poll_stats is not None:
            usable_polls = int(poll_stats[0] or 0)
            empty_polls = int(poll_stats[1] or 0)
            error_polls = int(poll_stats[2] or 0)
            stored_non_empty = int(poll_stats[3] or 0)
            stale_or_duplicate_polls = max(0, stored_non_empty - usable_polls)
            largest_gap_seconds = (
                int(round(float(poll_stats[4]))) if poll_stats[4] is not None else None
            )

    if int(version) >= STOP_ELIGIBILITY_VERSION:
        stop_row = conn.execute(
            """
            SELECT
                count(*) FILTER (
                    trip_exclusion_reason IS NULL OR trip_exclusion_reason = 'capture_gap'
                ) AS scheduled,
                count(*) FILTER (
                    delay_seconds IS NOT NULL AND trip_exclusion_reason IS NULL
                ) AS observed,
                count(*) FILTER (
                    delay_seconds IS NULL AND trip_exclusion_reason IS NULL
                ) AS bus_silent,
                count(*) FILTER (
                    trip_exclusion_reason = 'capture_gap'
                ) AS feed_down,
                list(DISTINCT floor(
                    (epoch(coalesce(scheduled_arrival_utc, scheduled_departure_utc)) - ?)
                    / 3600.0
                )::BIGINT) FILTER (
                    (trip_exclusion_reason IS NULL OR trip_exclusion_reason = 'capture_gap')
                    AND coalesce(scheduled_arrival_utc, scheduled_departure_utc) IS NOT NULL
                ) AS utc_slots,
                list(DISTINCT scheduled_local_hour::BIGINT) FILTER (
                    (trip_exclusion_reason IS NULL OR trip_exclusion_reason = 'capture_gap')
                    AND scheduled_local_hour IS NOT NULL
                ) AS local_hours
            FROM read_parquet(?, hive_partitioning = false)
            WHERE provider = ? AND cleaning_version = ? AND service_date = ?
            """,
            [anchor_ts, stop_events_path, provider, version, day],
        ).fetchone()
    elif trip_days_path is not None:
        stop_row = conn.execute(
            """
            WITH trips AS (
                SELECT trip_id,
                    scheduled_start_utc IS NOT NULL
                        AND state != 'cancelled'
                        AND route_has_live_data AS scheduled,
                    state_reason IS NOT DISTINCT FROM 'capture_gap' AS capture_gap
                FROM read_parquet(?, hive_partitioning = false)
                WHERE provider = ? AND cleaning_version = ? AND service_date = ?
            )
            SELECT
                count(*) FILTER (t.scheduled) AS scheduled,
                count(*) FILTER (
                    t.scheduled AND NOT t.capture_gap AND s.delay_seconds IS NOT NULL
                ) AS observed,
                count(*) FILTER (
                    t.scheduled AND NOT t.capture_gap AND s.delay_seconds IS NULL
                ) AS bus_silent,
                count(*) FILTER (t.scheduled AND t.capture_gap) AS feed_down,
                list(DISTINCT floor(
                    (epoch(coalesce(s.scheduled_arrival_utc, s.scheduled_departure_utc)) - ?)
                    / 3600.0
                )::BIGINT) FILTER (
                    t.scheduled
                    AND coalesce(s.scheduled_arrival_utc, s.scheduled_departure_utc) IS NOT NULL
                ) AS utc_slots,
                NULL::BIGINT[] AS local_hours
            FROM read_parquet(?, hive_partitioning = false) s
            JOIN trips t ON t.trip_id = s.trip_id
            WHERE s.provider = ? AND s.cleaning_version = ? AND s.service_date = ?
            """,
            [
                trip_days_path,
                provider,
                version,
                day,
                anchor_ts,
                stop_events_path,
                provider,
                version,
                day,
            ],
        ).fetchone()
    else:
        stop_row = None

    scheduled_stops = int(stop_row[0] or 0) if stop_row else 0
    observed_stops = int(stop_row[1] or 0) if stop_row else 0
    bus_silent_stops = int(stop_row[2] or 0) if stop_row else 0
    feed_down_stops = int(stop_row[3] or 0) if stop_row else 0
    raw_slots = (stop_row[4] or stop_row[5] or []) if stop_row else []
    scheduled_slots = sorted(int(slot) for slot in raw_slots if slot is not None)

    scheduled_hours = len(scheduled_slots)
    covered_hours = 0
    missing_hours_list: list[int] = []
    threshold_seconds = MIN_HOUR_CAPTURE_COVERAGE * 3600.0
    for slot in scheduled_slots:
        if feed_polls_path is None:
            continue
        overlap = _covered_seconds(merged_coverage, slot * 3600.0, (slot + 1) * 3600.0)
        if overlap >= threshold_seconds:
            covered_hours += 1
        else:
            local_hour = slot % 24
            if local_hour not in missing_hours_list:
                missing_hours_list.append(local_hour)

    hours_share = (
        _share(covered_hours, scheduled_hours) if feed_polls_path is not None else None
    )
    partial_day = hours_share is not None and hours_share < PARTIAL_DAY_HOURS_RATIO

    scheduled_trips = 0
    ran_trips = 0
    missing_trips = 0
    unconfirmed_trips = 0
    feed_down_trips = 0
    if trip_days_path is not None:
        trip_row = conn.execute(
            """
            SELECT
                count(*) FILTER (
                    scheduled_start_utc IS NOT NULL
                    AND state != 'cancelled'
                    AND route_has_live_data
                ) AS scheduled,
                count(*) FILTER (
                    scheduled_start_utc IS NOT NULL
                    AND state = 'ran'
                    AND route_has_live_data
                ) AS ran,
                count(*) FILTER (
                    scheduled_start_utc IS NOT NULL
                    AND state = 'missing'
                    AND route_has_live_data
                ) AS missing,
                count(*) FILTER (
                    scheduled_start_utc IS NOT NULL
                    AND state = 'unconfirmed'
                    AND route_has_live_data
                ) AS unconfirmed,
                count(*) FILTER (
                    scheduled_start_utc IS NOT NULL
                    AND state = 'not_measured'
                    AND state_reason = 'capture_gap'
                    AND route_has_live_data
                ) AS feed_down
            FROM read_parquet(?, hive_partitioning = false)
            WHERE provider = ? AND cleaning_version = ? AND service_date = ?
            """,
            [trip_days_path, provider, version, day],
        ).fetchone()
        if trip_row is not None:
            scheduled_trips = int(trip_row[0] or 0)
            ran_trips = int(trip_row[1] or 0)
            missing_trips = int(trip_row[2] or 0)
            unconfirmed_trips = int(trip_row[3] or 0)
            feed_down_trips = int(trip_row[4] or 0)

    return {
        "method_version": MISSING_DATA_METHOD_VERSION,
        "week_start": _week_start(day).isoformat(),
        "scheduled_hours": scheduled_hours,
        "covered_hours": covered_hours,
        "hours_coverage_share": hours_share,
        "partial_day": partial_day,
        "missing_hours": missing_hours_list,
        "scheduled_stops": scheduled_stops,
        "observed_stops": observed_stops,
        "bus_silent_stops": bus_silent_stops,
        "feed_down_stops": feed_down_stops,
        "scheduled_trips": scheduled_trips,
        "ran_trips": ran_trips,
        "missing_trips": missing_trips,
        "unconfirmed_trips": unconfirmed_trips,
        "feed_down_trips": feed_down_trips,
        "usable_polls": usable_polls,
        "empty_polls": empty_polls,
        "error_polls": error_polls,
        "stale_or_duplicate_polls": stale_or_duplicate_polls,
        "largest_gap_seconds": largest_gap_seconds,
    }


def _open_local_duckdb(temp_dir: Path) -> duckdb.DuckDBPyConnection:
    return duckdb.connect(
        database=":memory:",
        config={
            "threads": 1,
            "autoload_known_extensions": False,
            "autoinstall_known_extensions": False,
            "memory_limit": MEMORY_LIMIT,
            "temp_directory": str(temp_dir),
            "max_temp_directory_size": MAX_TEMP_DIRECTORY_SIZE,
        },
    )


def build_daily_rollup_from_dir(
    declaration: ProviderManifest,
    day: date,
    day_dir: Path,
    *,
    manifest_bytes: bytes | None = None,
    cleaning_version: str = CLEANING_VERSION,
) -> dict[str, Any]:
    """Compute the deterministic rollups/v1 JSON payload from a local measured clean day dir."""
    raw_manifest = (
        manifest_bytes if manifest_bytes is not None else (day_dir / "manifest.json").read_bytes()
    )
    manifest = json.loads(raw_manifest)
    if not isinstance(manifest, dict):
        raise ValueError("Clean day manifest must be a JSON object")
    if manifest.get("status") is not None:
        raise ValueError("Cannot build a rollup for an unmeasured clean day")

    provider = declaration.provider.provider_id
    day_iso = day.isoformat()
    if (
        manifest.get("provider") != provider
        or manifest.get("service_date") != day_iso
        or str(manifest.get("cleaning_version")) != cleaning_version
    ):
        raise ValueError(
            f"Clean day manifest identity does not match {provider}/{day_iso}/v{cleaning_version}"
        )
    files = manifest.get("files")
    if not isinstance(files, dict) or not files:
        raise ValueError("Measured clean day manifest must list Parquet files")

    stop_events = day_dir / STOP_EVENTS
    trip_days = day_dir / TRIP_DAYS
    feed_polls = day_dir / FEED_POLLS
    if STOP_EVENTS not in files or not stop_events.is_file():
        raise ValueError(f"Missing {STOP_EVENTS} in {day_dir}")
    if TRIP_DAYS not in files or not trip_days.is_file():
        raise ValueError(f"Missing {TRIP_DAYS} in {day_dir}")
    if FEED_POLLS not in files or not feed_polls.is_file():
        raise ValueError(f"Missing {FEED_POLLS} in {day_dir}")

    has_vp = _has_vehicle_positions_feed(declaration)
    vehicle_positions = day_dir / VEHICLE_POSITIONS
    if has_vp and (VEHICLE_POSITIONS not in files or not vehicle_positions.is_file()):
        raise ValueError(f"Missing {VEHICLE_POSITIONS} in {day_dir}")

    manifest_sha256 = hashlib.sha256(raw_manifest).hexdigest()
    bounds = _declared_bounds(declaration)

    with (
        TemporaryDirectory(prefix="rollup-duckdb-") as spill_dir,
        _open_local_duckdb(Path(spill_dir)) as conn,
    ):
        gps_section = (
            _compute_gps_integrity_section(
                conn,
                provider,
                cleaning_version,
                day,
                bounds,
                vehicle_positions.as_posix(),
            )
            if has_vp
            else None
        )
        missing_section = _compute_missing_data_section(
            conn,
            provider,
            cleaning_version,
            day,
            declaration,
            manifest,
            stop_events_path=stop_events.as_posix(),
            trip_days_path=trip_days.as_posix(),
            feed_polls_path=feed_polls.as_posix(),
        )

    return {
        "schema_version": ROLLUP_SCHEMA_VERSION,
        "provider": provider,
        "service_date": day_iso,
        "cleaning_version": cleaning_version,
        "manifest_sha256": manifest_sha256,
        "gps_integrity": gps_section,
        "missing_data": missing_section,
    }


def serialize_daily_rollup(payload: dict[str, Any]) -> bytes:
    return (
        json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n"
    ).encode("utf-8")


def publish_daily_rollup(
    payload: dict[str, Any],
    storage: BronzeStorage,
    prefix: str,
) -> PutOutcome:
    """Publish a daily rollup create-only under rollups/v1/{city}/{date}/v{version}.json."""
    storage.ensure_ready()
    provider = str(payload["provider"])
    day = date.fromisoformat(str(payload["service_date"]))
    version = str(payload["cleaning_version"])
    key = f"{prefix}{rollup_key(provider, day, cleaning_version=version)}"
    raw = serialize_daily_rollup(payload)
    with TemporaryDirectory(prefix="daily-rollup-") as temporary:
        path = Path(temporary) / "rollup.json"
        path.write_bytes(raw)
        return put_create_only(storage, path, key)


def _required_tables_for_rollup(declaration: ProviderManifest) -> tuple[str, ...]:
    if _has_vehicle_positions_feed(declaration):
        return (STOP_EVENTS, TRIP_DAYS, FEED_POLLS, VEHICLE_POSITIONS)
    return (STOP_EVENTS, TRIP_DAYS, FEED_POLLS)


def _mirror_matches_manifest(
    mirror_dir: Path,
    manifest: dict[str, Any],
    required_tables: Sequence[str],
) -> bool:
    if (mirror_dir / COLD_MARKER).exists():
        return False
    files = manifest.get("files")
    if not isinstance(files, dict):
        return False
    for name in required_tables:
        meta = files.get(name)
        if not isinstance(meta, dict):
            return False
        expected_sha = meta.get("sha256")
        expected_size = meta.get("byte_size")
        if not isinstance(expected_sha, str) or type(expected_size) is not int:
            return False
        local_path = mirror_dir / name
        if not local_path.is_file() or local_path.stat().st_size != expected_size:
            return False
        actual_sha, actual_size = file_sha256_and_size(local_path)
        if actual_sha != expected_sha or actual_size != expected_size:
            return False
    return True


def _fetch_required_tables(
    storage: BronzeStorage,
    key_dir: str,
    manifest: dict[str, Any],
    required_tables: Sequence[str],
    target_dir: Path,
) -> None:
    files = manifest.get("files")
    if not isinstance(files, dict):
        raise ValueError("Measured manifest missing files mapping")
    for name in required_tables:
        meta = files.get(name)
        if not isinstance(meta, dict):
            raise ValueError(f"Manifest missing {name}")
        expected_sha = meta.get("sha256")
        expected_size = meta.get("byte_size")
        if not isinstance(expected_sha, str) or type(expected_size) is not int:
            raise ValueError(f"Invalid manifest entry for {name}")
        dest = target_dir / name
        digest = hashlib.sha256()
        total = 0
        with storage.open_stream(f"{key_dir}/{name}") as stream, dest.open("wb") as out:
            while chunk := stream.read(64 * 1024):
                digest.update(chunk)
                total += len(chunk)
                out.write(chunk)
        if total != expected_size or digest.hexdigest() != expected_sha:
            raise ValueError(f"Downloaded {name} failed integrity verification")


def _select_providers(
    provider: str | None,
    *,
    project_root: Path,
) -> list[str]:
    registry = ProviderRegistry.from_project_root(project_root=project_root)
    if provider is not None:
        if provider not in registry.list_provider_ids():
            raise ValueError(f"Unknown provider: {provider}")
        return [provider]
    public = [
        item
        for item in registry.list_active_provider_ids()
        if registry.get_public_config(item).enabled
    ]
    capturing = [
        item
        for item in registry.list_provider_ids()
        if item not in public and registry.get_provider(item).capture_enabled
    ]
    selected = [*public, *capturing]
    if not selected:
        raise ValueError("No eligible public or capturing providers declared")
    return selected


def backfill_rollups(
    clean_root: str,
    *,
    provider: str | None = None,
    local_mirror: Path | None = None,
    cleaning_version: str = CLEANING_VERSION,
    dry_run: bool = False,
    project_root: Path | None = None,
) -> RollupBackfillSummary:
    """Backfill missing rollups/v1 JSON summaries for measured clean days."""
    root = project_root or Path(__file__).resolve().parents[2]
    providers_dir = root / "config" / "providers"
    selected_providers = _select_providers(provider, project_root=root)

    storage_role = "SOURCE" if dry_run and clean_root.startswith("s3://") else "DEST"
    try:
        clean_storage, clean_prefix = storage_for_location(clean_root, storage_role)
    except ValueError:
        if dry_run and storage_role == "SOURCE":
            clean_storage, clean_prefix = storage_for_location(clean_root, "DEST")
        else:
            raise

    built = 0
    already_equal = 0
    would_build = 0
    skipped_existing = 0
    skipped_unmeasured = 0
    used_local_mirror = 0
    failed: dict[str, str] = {}

    for provider_id in selected_providers:
        declaration = declaration_for(provider_id, directory=providers_dir)
        required_tables = _required_tables_for_rollup(declaration)

        existing_prefix = f"{clean_prefix}{ROLLUPS_PREFIX}/{provider_id}/"
        existing_rollups = set(clean_storage.list_keys(existing_prefix))

        provider_prefix = f"{clean_prefix}{provider_id}/"
        for key in sorted(clean_storage.list_keys(provider_prefix)):
            rel = key.removeprefix(provider_prefix)
            match = _DAY_MANIFEST_RE.fullmatch(rel)
            if match is None:
                continue
            day_iso, version = match.group(1), match.group(2)
            if version != cleaning_version:
                continue
            try:
                day = date.fromisoformat(day_iso)
                if day.isoformat() != day_iso:
                    continue
            except ValueError:
                continue

            target_key = f"{clean_prefix}{rollup_key(provider_id, day, cleaning_version=version)}"
            if target_key in existing_rollups:
                skipped_existing += 1
                continue

            day_label = f"{provider_id}/{day_iso}/v{version}"
            try:
                mirror_dir = (
                    local_mirror / provider_id / day_iso / f"v{version}"
                    if local_mirror is not None
                    else None
                )
                mirror_manifest = mirror_dir / "manifest.json" if mirror_dir is not None else None
                manifest_bytes = clean_storage.read_bytes(key)
                manifest = json.loads(manifest_bytes)
                if not isinstance(manifest, dict):
                    raise ValueError("Clean day manifest must be a JSON object")
                if manifest.get("status") is not None:
                    skipped_unmeasured += 1
                    continue
                if dry_run:
                    would_build += 1
                    continue

                if (
                    mirror_dir is not None
                    and mirror_manifest is not None
                    and mirror_manifest.is_file()
                    and mirror_manifest.read_bytes() == manifest_bytes
                    and _mirror_matches_manifest(mirror_dir, manifest, required_tables)
                ):
                    payload = build_daily_rollup_from_dir(
                        declaration,
                        day,
                        mirror_dir,
                        manifest_bytes=manifest_bytes,
                        cleaning_version=version,
                    )
                    used_local_mirror += 1
                else:
                    key_dir = f"{clean_prefix}{provider_id}/{day_iso}/v{version}"
                    with TemporaryDirectory(prefix="rollup-backfill-") as temporary:
                        staging = Path(temporary)
                        _fetch_required_tables(
                            clean_storage,
                            key_dir,
                            manifest,
                            required_tables,
                            staging,
                        )
                        payload = build_daily_rollup_from_dir(
                            declaration,
                            day,
                            staging,
                            manifest_bytes=manifest_bytes,
                            cleaning_version=version,
                        )
                outcome = publish_daily_rollup(payload, clean_storage, clean_prefix)
                if outcome == "created":
                    built += 1
                else:
                    already_equal += 1
                existing_rollups.add(target_key)
            except Exception as error:
                failed[day_label] = str(error)

    return RollupBackfillSummary(
        providers=tuple(selected_providers),
        cleaning_version=cleaning_version,
        dry_run=dry_run,
        built=built,
        already_equal=already_equal,
        would_build=would_build,
        skipped_existing=skipped_existing,
        skipped_unmeasured=skipped_unmeasured,
        used_local_mirror=used_local_mirror,
        failed=failed,
    )
