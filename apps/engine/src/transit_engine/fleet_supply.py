"""Hourly or 15-minute fleet supply vs. scheduled demand from clean Parquet."""

from __future__ import annotations

from collections import defaultdict
from contextlib import nullcontext
from datetime import UTC, date, datetime, time, timedelta
from time import perf_counter
from typing import Any

import duckdb

from transit_engine.cancellation import check_query, track_connection
from transit_engine.capture import poll_coverage_sql, set_poll_age_limits
from transit_engine.cities import public_declaration, service_query, service_zone
from transit_engine.clean_manifest import (
    FEED_POLLS,
    SCHEDULED_STOP_TIMES,
    TRIP_DAYS,
    VEHICLE_POSITIONS,
    parse_manifest,
)
from transit_engine.measures.families.vehicles import (
    _tracked_vehicles_ctes,
    vehicle_cadence_join,
    vehicle_cadence_sql,
    vehicle_duration_us_sql,
    vehicle_end_sql,
    vehicle_tail_sql,
)
from transit_engine.measures.model import STATES, Language, Text, format_gtfs_time, render_csv
from transit_engine.series import DAY_TYPES
from transit_engine.store import CITY, Store

FLEET_SUPPLY_METHOD_VERSION = "fleet-supply-v1"
VALID_STEPS = (15, 60)
# Require at least 80% continuous vehicle_positions capture coverage inside a time slot.
MIN_SLOT_COVERAGE_SHARE = 0.8
_REQUIRED_TABLES = (TRIP_DAYS, SCHEDULED_STOP_TIMES, VEHICLE_POSITIONS, FEED_POLLS)
_MAX_SERVICE_HOURS = 30

_SLOT_CSV_COLUMNS = {
    "slot": Text("Time slot", "Plage horaire"),
    "state": Text("State", "État"),
    "scheduled_trips_active": Text(
        "Mean scheduled trips (live-tracked)", "Moyenne de trajets prévus (suivis)"
    ),
    "scheduled_no_live_data": Text(
        "Mean scheduled trips (no live data)", "Moyenne de trajets prévus (sans suivi)"
    ),
    "vehicles_in_service": Text("Mean vehicles in service", "Moyenne de véhicules en service"),
    "vehicles_out_of_service": Text(
        "Mean vehicles out of service", "Moyenne de véhicules hors service"
    ),
    "supply_gap": Text("Supply gap", "Écart d’offre"),
    "supply_ratio": Text("Supply ratio", "Ratio d’offre"),
    "trips_cancelled_active": Text("Mean cancelled trips", "Moyenne de trajets annulés"),
    "trips_missing_active": Text("Mean missing trips", "Moyenne de trajets manquants"),
    "capture_coverage": Text("Capture coverage", "Couverture de capture"),
}

_UNMEASURED_CSV_COLUMNS = {
    "city": Text("City", "Ville"),
    "service_date": Text("Service date", "Date de service"),
    "state": Text("State", "État"),
    "reason": Text("Reason", "Raison"),
}

_REASON_LABELS: dict[str, Text] = {
    "no_vehicle_positions_feed": Text(
        "No live vehicle positions feed",
        "Aucun flux de positions de véhicules en direct",
    ),
    "unstable_vehicle_ids": Text(
        "Unstable vehicle identifiers",
        "Identifiants de véhicules instables",
    ),
    "capture_gap": Text(
        "Vehicle-position capture gap",
        "Lacune de capture des positions de véhicules",
    ),
    "no_manifest": Text("Service date not built yet", "Date de service pas encore construite"),
    "invalid_manifest": Text("Receipt unreadable", "Reçu illisible"),
    "file_missing": Text("Clean table missing", "Table propre manquante"),
    "size_mismatch": Text("Clean table incomplete", "Table propre incomplète"),
    "no_raw_captures": Text("No raw captures archived", "Aucune capture brute archivée"),
    "no_schedule_edition": Text("No GTFS timetable archived", "Aucun horaire GTFS archivé"),
    "schedule_archive_unreadable": Text(
        "Archived GTFS timetable unreadable", "Horaire GTFS archivé illisible"
    ),
}


def _day_type(day: date) -> str:
    return DAY_TYPES[day.weekday()]


def _has_vehicle_positions_feed(declaration: dict[str, Any]) -> bool:
    feeds = declaration.get("feeds") or ()
    return any(
        isinstance(feed, dict) and feed.get("family") == "vehicle_positions" for feed in feeds
    )


def _probe_day(
    store: Store,
    conn: duckdb.DuckDBPyConnection | None,
    city: str,
    version: str,
    day: date,
) -> tuple[dict[str, Any], dict[str, str] | None, dict[str, Any] | None]:
    check_query()
    directory = f"{store.root.rstrip('/')}/{city}/{day.isoformat()}/v{version}"
    manifest_bytes, present = store.probe_directory(conn, directory)
    base: dict[str, Any] = {
        "service_date": day.isoformat(),
        "day_type": _day_type(day),
        "cleaning_version": version,
        "status": "missing",
        "reason": None,
    }
    if manifest_bytes is None:
        return {**base, "reason": "no_manifest"}, None, None
    parsed = parse_manifest(manifest_bytes, city, day.isoformat(), version)
    if parsed is None:
        return {**base, "reason": "invalid_manifest"}, None, None
    manifest, identities = parsed
    if not identities:
        return (
            {**base, "status": "not_measured", "reason": str(manifest["status"])},
            None,
            manifest,
        )
    paths: dict[str, str] = {}
    for table in _REQUIRED_TABLES:
        if table not in identities:
            return {**base, "status": "incomplete", "reason": "file_missing"}, None, manifest
        path = f"{directory}/{table}"
        size = store.file_size(conn, path, present=present)
        if size is None:
            return {**base, "status": "incomplete", "reason": "file_missing"}, None, manifest
        if size != identities[table][1]:
            return {**base, "status": "incomplete", "reason": "size_mismatch"}, None, manifest
        paths[table] = path
    return {**base, "status": "present", "reason": None}, paths, manifest


def _unmeasured_answer(
    *,
    city: str,
    day: date,
    step: int,
    version: str,
    state: str,
    reason: str | None,
    day_info: dict[str, Any],
    days_pending: int,
    started: float,
) -> dict[str, Any]:
    return {
        "city": city,
        "service_date": day.isoformat(),
        "day_type": _day_type(day),
        "step_minutes": step,
        "state": state,
        "state_text": STATES[state]._asdict(),
        "reason": reason,
        "day": day_info,
        "summary": None,
        "slots": [],
        "evidence": {
            "cleaning_version": version,
            "method_version": FLEET_SUPPLY_METHOD_VERSION,
            "min_slot_coverage_share": MIN_SLOT_COVERAGE_SHARE,
            "days_pending": days_pending,
            "query_ms": round((perf_counter() - started) * 1000, 1),
        },
    }


def _service_anchor_utc(day: date, declaration: dict[str, Any]) -> datetime:
    tz = service_zone(declaration)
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


def _subtract_intervals(
    base: list[tuple[float, float]], subtract: list[tuple[float, float]]
) -> list[tuple[float, float]]:
    """Subtract merged `subtract` intervals from merged `base` intervals."""
    if not base or not subtract:
        return base
    remaining: list[tuple[float, float]] = []
    sub_idx = 0
    sub_len = len(subtract)
    for start, end in base:
        cursor = start
        while sub_idx < sub_len and subtract[sub_idx][1] <= cursor:
            sub_idx += 1
        scan = sub_idx
        while scan < sub_len and subtract[scan][0] < end:
            s_start, s_end = subtract[scan]
            if s_start > cursor:
                remaining.append((cursor, min(s_start, end)))
            cursor = max(cursor, s_end)
            if cursor >= end:
                break
            scan += 1
        if cursor < end:
            remaining.append((cursor, end))
    return remaining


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


def _accumulate_interval_seconds(
    buckets: list[float], start_s: float, end_s: float, step_s: int, max_slots: int
) -> int:
    """Add exact overlap seconds of [start_s, end_s) to each touched slot; return max index."""
    limit = max_slots * step_s
    clamped_start = max(0.0, start_s)
    clamped_end = min(float(limit), end_s)
    if clamped_end <= clamped_start:
        return -1
    first = int(clamped_start // step_s)
    last = min(max_slots - 1, int((clamped_end - 1e-6) // step_s))
    for idx in range(first, last + 1):
        slot_start = idx * step_s
        slot_end = slot_start + step_s
        overlap = min(clamped_end, slot_end) - max(clamped_start, slot_start)
        if overlap > 0:
            buckets[idx] += overlap
    return last


def fleet_supply(
    store: Store,
    city: str,
    day: date,
    *,
    step: int = 60,
) -> dict[str, Any]:
    """Compute time-weighted concurrent fleet supply vs. scheduled demand for one service date."""
    started = perf_counter()
    if not CITY.fullmatch(city):
        raise ValueError("invalid city")
    if step not in VALID_STEPS:
        raise ValueError("step must be 15 or 60 minutes")
    declaration, _ = public_declaration(city)
    version = str(store.cleaning_version)

    if not _has_vehicle_positions_feed(declaration):
        return _unmeasured_answer(
            city=city,
            day=day,
            step=step,
            version=version,
            state="not_tracked",
            reason="no_vehicle_positions_feed",
            day_info={
                "service_date": day.isoformat(),
                "day_type": _day_type(day),
                "cleaning_version": version,
                "status": "not_tracked",
                "reason": "no_vehicle_positions_feed",
            },
            days_pending=0,
            started=started,
        )

    probe_ctx = track_connection(store.connect()) if store.s3_endpoint else nullcontext(None)
    with probe_ctx as probe_conn:
        day_info, paths, manifest = _probe_day(store, probe_conn, city, version, day)

    if paths is None or manifest is None:
        days_pending = 1 if day_info["status"] in ("missing", "incomplete") else 0
        return _unmeasured_answer(
            city=city,
            day=day,
            step=step,
            version=version,
            state="not_measured",
            reason=day_info["reason"],
            day_info=day_info,
            days_pending=days_pending,
            started=started,
        )

    anchor_utc = _service_anchor_utc(day, declaration)
    anchor_ts = anchor_utc.timestamp()
    step_s = step * 60
    max_slots = (_MAX_SERVICE_HOURS * 3600) // step_s

    with service_query(store, city) as conn:
        check_query()
        set_poll_age_limits(conn, city, {day.isoformat(): manifest}, [day.isoformat()])

        # 1. Compute continuous vehicle_positions capture coverage FIRST so a capture outage
        #    is never mislabelled as unstable vehicle identifiers.
        coverage_rows = conn.execute(
            f"""
            WITH {poll_coverage_sql()}
            SELECT epoch(covered_from), epoch(covered_to)
            FROM coverage
            WHERE service_date = ? AND feed = 'vehicle_positions'
            ORDER BY covered_from
            """,
            [paths[FEED_POLLS], city, version, day, day, day],
        ).fetchall()
        merged_coverage = _merge_intervals(
            [
                (float(start_ts) - anchor_ts, float(end_ts) - anchor_ts)
                for start_ts, end_ts in coverage_rows
                if start_ts is not None and end_ts is not None and end_ts >= start_ts
            ]
        )
        if not merged_coverage:
            return _unmeasured_answer(
                city=city,
                day=day,
                step=step,
                version=version,
                state="not_measured",
                reason="capture_gap",
                day_info=day_info,
                days_pending=0,
                started=started,
            )

        # 2. Check whether any vehicle-position readings exist before running the stable-ID gate.
        pos_count_row = conn.execute(
            """
            SELECT count(*)
            FROM read_parquet(?, hive_partitioning = false)
            WHERE provider = ? AND cleaning_version = ?
            """,
            [paths[VEHICLE_POSITIONS], city, version],
        ).fetchone()
        if not pos_count_row or int(pos_count_row[0]) == 0:
            return _unmeasured_answer(
                city=city,
                day=day,
                step=step,
                version=version,
                state="not_measured",
                reason="capture_gap",
                day_info=day_info,
                days_pending=0,
                started=started,
            )

        # 3. Verify stable vehicle IDs with the exact rule used across Vehicles measures.
        check_query()
        tracked_row = conn.execute(
            f"""
            WITH positions AS MATERIALIZED (
                SELECT vehicle_id, readings, service_date, trip_id
                FROM read_parquet(?, hive_partitioning = false)
                WHERE provider = ? AND cleaning_version = ?
            ), ran_source AS (
                SELECT service_date, trip_id, vehicle_id, state
                FROM read_parquet(?, hive_partitioning = false)
                WHERE provider = ? AND cleaning_version = ? AND service_date = ?
            ), {_tracked_vehicles_ctes("positions", "ran_source")}
            """,
            [
                paths[VEHICLE_POSITIONS],
                city,
                version,
                paths[TRIP_DAYS],
                city,
                version,
                day,
            ],
        ).fetchone()
        stable_ids: list[str] | None = tracked_row[0] if tracked_row else None
        if not stable_ids:
            return _unmeasured_answer(
                city=city,
                day=day,
                step=step,
                version=version,
                state="not_tracked",
                reason="unstable_vehicle_ids",
                day_info=day_info,
                days_pending=0,
                started=started,
            )

        # 4. Scheduled trips joined with scheduled_stop_times endpoints and delivery outcomes.
        check_query()
        trip_rows = conn.execute(
            """
            WITH sched AS (
                SELECT
                    trip_id,
                    arg_min(
                        coalesce(scheduled_departure_seconds, scheduled_arrival_seconds),
                        stop_sequence
                    ) AS first_sec,
                    arg_max(
                        coalesce(scheduled_arrival_seconds, scheduled_departure_seconds),
                        stop_sequence
                    ) AS last_sec
                FROM read_parquet(?, hive_partitioning = false)
                WHERE provider = ? AND cleaning_version = ? AND service_date = ?
                GROUP BY trip_id
            )
            SELECT
                t.state,
                t.state_reason,
                t.route_has_live_data,
                s.first_sec,
                s.last_sec
            FROM read_parquet(?, hive_partitioning = false) t
            LEFT JOIN sched s USING (trip_id)
            WHERE t.provider = ? AND t.cleaning_version = ? AND t.service_date = ?
                AND t.state <> 'added'
            """,
            [
                paths[SCHEDULED_STOP_TIMES],
                city,
                version,
                day,
                paths[TRIP_DAYS],
                city,
                version,
                day,
            ],
        ).fetchall()

        # 5. Stable vehicle active intervals (excluding unscheduled 'added' trips so supply
        #    and demand compare scheduled live-tracked service like-for-like).
        check_query()
        tail = vehicle_tail_sql("next_capture", "last_seen_at_utc", "cadence_us")
        end_expr = vehicle_end_sql("captured_at_utc", "last_seen_at_utc", tail, "cadence_us")
        dur_expr = vehicle_duration_us_sql(
            "captured_at_utc", "last_seen_at_utc", tail, "cadence_us"
        )
        position_rows = conn.execute(
            f"""
            WITH cadence AS ({vehicle_cadence_sql()}),
            added_trips AS (
                SELECT trip_id
                FROM read_parquet(?, hive_partitioning = false)
                WHERE provider = ? AND cleaning_version = ? AND service_date = ?
                    AND state = 'added'
            ),
            ordered AS (
                SELECT
                    vehicle_id,
                    captured_at_utc,
                    last_seen_at_utc,
                    service_date,
                    trip_id,
                    lead(captured_at_utc) OVER (
                        PARTITION BY vehicle_id ORDER BY captured_at_utc
                    ) AS next_capture
                FROM read_parquet(?, hive_partitioning = false)
                WHERE provider = ? AND cleaning_version = ?
                    AND vehicle_id = ANY(?)
            ),
            extended AS (
                SELECT
                    o.vehicle_id,
                    (o.trip_id IS NOT NULL AND o.service_date = ?) AS in_service,
                    epoch(o.captured_at_utc) AS start_ts,
                    epoch({end_expr}) AS end_ts,
                    {dur_expr} AS duration_us
                FROM ordered o
                LEFT JOIN added_trips a ON a.trip_id = o.trip_id
                {vehicle_cadence_join("o.last_seen_at_utc")}
                WHERE (
                    o.trip_id IS NOT NULL AND o.service_date = ? AND a.trip_id IS NULL
                ) OR (
                    o.trip_id IS NULL
                    AND o.captured_at_utc < ?
                    AND o.last_seen_at_utc >= ?
                )
            )
            SELECT vehicle_id, in_service, start_ts, end_ts, duration_us
            FROM extended
            """,
            [
                paths[FEED_POLLS],
                city,
                version,
                paths[TRIP_DAYS],
                city,
                version,
                day,
                paths[VEHICLE_POSITIONS],
                city,
                version,
                stable_ids,
                day,
                day,
                anchor_utc + timedelta(hours=_MAX_SERVICE_HOURS),
                anchor_utc,
            ],
        ).fetchall()

    # Aggregate time-weighted scheduled seconds by slot and daily trip totals.
    sched_live_sec: list[float] = [0.0] * max_slots
    sched_no_live_sec: list[float] = [0.0] * max_slots
    cancelled_sec: list[float] = [0.0] * max_slots
    missing_sec: list[float] = [0.0] * max_slots

    scheduled_live_trips = 0
    scheduled_no_live_trips = 0
    trips_ran = 0
    trips_cancelled = 0
    trips_missing = 0
    trips_unconfirmed = 0
    trips_capture_gap = 0
    trips_not_measured = 0
    scheduled_live_seconds = 0
    timed_live_trips = 0
    max_active_slot = (24 * 3600) // step_s - 1

    for state, state_reason, route_has_live_data, first_sec, last_sec in trip_rows:
        has_live = bool(route_has_live_data) and state_reason != "route_without_live_data"
        if has_live:
            scheduled_live_trips += 1
            if state == "ran":
                trips_ran += 1
            elif state == "cancelled":
                trips_cancelled += 1
            elif state == "missing":
                trips_missing += 1
            elif state == "unconfirmed":
                trips_unconfirmed += 1
            else:
                trips_not_measured += 1
                if state_reason == "capture_gap":
                    trips_capture_gap += 1
        else:
            scheduled_no_live_trips += 1

        if first_sec is None or last_sec is None or last_sec < first_sec:
            continue
        if has_live:
            scheduled_live_seconds += int(last_sec) - int(first_sec)
            timed_live_trips += 1
        end_bound = float(last_sec) if last_sec > first_sec else float(first_sec) + 1.0
        if has_live:
            last_idx = _accumulate_interval_seconds(
                sched_live_sec, float(first_sec), end_bound, step_s, max_slots
            )
            if state == "cancelled":
                _accumulate_interval_seconds(
                    cancelled_sec, float(first_sec), end_bound, step_s, max_slots
                )
            elif state == "missing":
                _accumulate_interval_seconds(
                    missing_sec, float(first_sec), end_bound, step_s, max_slots
                )
        else:
            last_idx = _accumulate_interval_seconds(
                sched_no_live_sec, float(first_sec), end_bound, step_s, max_slots
            )
        if last_idx > max_active_slot:
            max_active_slot = last_idx

    # Group vehicle intervals by vehicle_id, merge overlapping segments per vehicle so
    # one vehicle never contributes > 1.0 concurrent vehicle in any slot, then accumulate.
    in_service_raw: dict[str, list[tuple[float, float]]] = defaultdict(list)
    out_of_service_raw: dict[str, list[tuple[float, float]]] = defaultdict(list)
    distinct_in_service: set[str] = set()
    distinct_out_of_service: set[str] = set()
    in_service_us = 0

    for vehicle_id, in_service, start_ts, end_ts, duration_us in position_rows:
        if start_ts is None or end_ts is None:
            continue
        rel_start = float(start_ts) - anchor_ts
        rel_end = max(rel_start, float(end_ts) - anchor_ts)
        if rel_end <= 0 or rel_start >= _MAX_SERVICE_HOURS * 3600:
            continue
        vid = str(vehicle_id)
        if in_service:
            distinct_in_service.add(vid)
            in_service_raw[vid].append((rel_start, rel_end))
            if duration_us is not None and duration_us > 0:
                in_service_us += int(duration_us)
        else:
            distinct_out_of_service.add(vid)
            out_of_service_raw[vid].append((rel_start, rel_end))

    in_service_sec: list[float] = [0.0] * max_slots
    out_of_service_sec: list[float] = [0.0] * max_slots
    merged_in_by_vehicle: dict[str, list[tuple[float, float]]] = {}

    for vid, raw_intervals in in_service_raw.items():
        merged = _merge_intervals(raw_intervals)
        merged_in_by_vehicle[vid] = merged
        for start_s, end_s in merged:
            last_idx = _accumulate_interval_seconds(
                in_service_sec, start_s, end_s, step_s, max_slots
            )
            if last_idx > max_active_slot:
                max_active_slot = last_idx

    for vid, raw_intervals in out_of_service_raw.items():
        merged_out = _merge_intervals(raw_intervals)
        exclusive_out = _subtract_intervals(merged_out, merged_in_by_vehicle.get(vid, []))
        for start_s, end_s in exclusive_out:
            _accumulate_interval_seconds(out_of_service_sec, start_s, end_s, step_s, max_slots)

    total_slots = max_active_slot + 1
    slots: list[dict[str, Any]] = []
    measured_slots = 0
    unmeasured_slots = 0
    coverage_sum = 0.0

    peak_scheduled: tuple[float, str | None] = (0.0, None)
    peak_in_service: tuple[float, str | None] = (0.0, None)
    worst_deficit: tuple[float, str | None] | None = None

    for idx in range(total_slots):
        start_sec = idx * step_s
        end_sec = (idx + 1) * step_s
        label = format_gtfs_time(start_sec)[:5]
        covered = _covered_seconds(merged_coverage, float(start_sec), float(end_sec))
        coverage_share = round(min(1.0, max(0.0, covered / step_s)), 4)
        coverage_sum += coverage_share
        is_measured = coverage_share >= MIN_SLOT_COVERAGE_SHARE

        sched_live = round(sched_live_sec[idx] / step_s, 2)
        sched_no_live = round(sched_no_live_sec[idx] / step_s, 2)
        cancelled_mean = round(cancelled_sec[idx] / step_s, 2)
        missing_mean = round(missing_sec[idx] / step_s, 2)

        if sched_live > peak_scheduled[0]:
            peak_scheduled = (sched_live, label)

        if is_measured:
            measured_slots += 1
            active_mean = round(in_service_sec[idx] / step_s, 2)
            out_mean = round(out_of_service_sec[idx] / step_s, 2)
            gap = round(active_mean - sched_live, 2)
            ratio = round(active_mean / sched_live, 4) if sched_live > 0 else None
            if active_mean > peak_in_service[0]:
                peak_in_service = (active_mean, label)
            if sched_live > 0 and gap < 0 and (worst_deficit is None or gap < worst_deficit[0]):
                worst_deficit = (gap, label)
            slot_state = "measured"
            vehicles_in: float | None = active_mean
            vehicles_out: float | None = out_mean
            supply_gap: float | None = gap
            supply_ratio: float | None = ratio
        else:
            unmeasured_slots += 1
            slot_state = "not_measured"
            vehicles_in = None
            vehicles_out = None
            supply_gap = None
            supply_ratio = None

        slots.append(
            {
                "slot": label,
                "start_seconds": start_sec,
                "end_seconds": end_sec,
                "state": slot_state,
                "capture_coverage": coverage_share,
                "scheduled_trips_active": sched_live,
                "scheduled_no_live_data": sched_no_live,
                "vehicles_in_service": vehicles_in,
                "vehicles_out_of_service": vehicles_out,
                "supply_gap": supply_gap,
                "supply_ratio": supply_ratio,
                "trips_cancelled_active": cancelled_mean,
                "trips_missing_active": missing_mean,
            }
        )

    day_state = "measured" if measured_slots > 0 else "not_measured"
    scheduled_hours = (
        round(scheduled_live_seconds / 3600, 2)
        if timed_live_trips == scheduled_live_trips
        else None
    )
    observed_hours = round(in_service_us / 3_600_000_000, 2) if measured_slots > 0 else None

    return {
        "city": city,
        "service_date": day.isoformat(),
        "day_type": _day_type(day),
        "step_minutes": step,
        "state": day_state,
        "state_text": STATES[day_state]._asdict(),
        "reason": None if day_state == "measured" else "capture_gap",
        "day": day_info,
        "summary": {
            "scheduled_live_trips": scheduled_live_trips,
            "scheduled_no_live_data_trips": scheduled_no_live_trips,
            "trips_ran": trips_ran,
            "trips_cancelled": trips_cancelled,
            "trips_missing": trips_missing,
            "trips_unconfirmed": trips_unconfirmed,
            "trips_not_measured": trips_not_measured,
            "trips_capture_gap": trips_capture_gap,
            "distinct_vehicles_in_service": len(distinct_in_service),
            "distinct_vehicles_out_of_service": len(
                distinct_out_of_service - distinct_in_service
            ),
            "scheduled_hours": scheduled_hours,
            "observed_vehicle_hours": observed_hours,
            "peak_scheduled_trips": peak_scheduled[0],
            "peak_scheduled_slot": peak_scheduled[1],
            "peak_vehicles_in_service": peak_in_service[0] if measured_slots > 0 else None,
            "peak_vehicles_slot": peak_in_service[1] if measured_slots > 0 else None,
            "worst_deficit": worst_deficit[0] if worst_deficit is not None else None,
            "worst_deficit_slot": worst_deficit[1] if worst_deficit is not None else None,
            "measured_slots": measured_slots,
            "unmeasured_slots": unmeasured_slots,
            "total_slots": total_slots,
            "capture_coverage_share": round(coverage_sum / total_slots, 4) if total_slots else 0.0,
        },
        "slots": slots,
        "evidence": {
            "cleaning_version": version,
            "method_version": FLEET_SUPPLY_METHOD_VERSION,
            "min_slot_coverage_share": MIN_SLOT_COVERAGE_SHARE,
            "days_pending": 0,
            "query_ms": round((perf_counter() - started) * 1000, 1),
        },
    }


def _localized_reason(reason: str | None, language: Language) -> str:
    if not reason:
        return ""
    label = _REASON_LABELS.get(reason)
    return getattr(label, language) if label is not None else reason


def fleet_supply_csv(answer: dict[str, Any], language: Language) -> str:
    if answer["state"] != "measured" or not answer["slots"]:
        return render_csv(
            _UNMEASURED_CSV_COLUMNS,
            [
                {
                    "city": answer["city"],
                    "service_date": answer["service_date"],
                    "state": answer["state_text"][language],
                    "reason": _localized_reason(answer["reason"], language),
                }
            ],
            language,
        )
    return render_csv(
        _SLOT_CSV_COLUMNS,
        [
            {
                **slot,
                "state": getattr(STATES[slot["state"]], language),
            }
            for slot in answer["slots"]
        ],
        language,
    )
