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
    "scheduled_trips_active": Text("Scheduled trips (live-tracked)", "Trajets prévus (suivis)"),
    "scheduled_no_live_data": Text("Scheduled trips (no live data)", "Trajets prévus (sans suivi)"),
    "vehicles_in_service": Text("Vehicles in service", "Véhicules en service"),
    "vehicles_out_of_service": Text("Vehicles out of service", "Véhicules hors service"),
    "supply_gap": Text("Supply gap", "Écart d’offre"),
    "supply_ratio": Text("Supply ratio", "Ratio d’offre"),
    "trips_cancelled_active": Text("Cancelled trips", "Trajets annulés"),
    "trips_missing_active": Text("Missing trips", "Trajets manquants"),
    "capture_coverage": Text("Capture coverage", "Couverture de capture"),
}

_UNMEASURED_CSV_COLUMNS = {
    "city": Text("City", "Ville"),
    "service_date": Text("Service date", "Date de service"),
    "state": Text("State", "État"),
    "reason": Text("Reason", "Raison"),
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


def _slot_indices(start_s: float, end_s: float, step_s: int, max_slots: int) -> range:
    # Include the slot of an instantaneous event (start_s == end_s) and every overlapped slot.
    first = max(0, int(start_s // step_s))
    if end_s <= start_s:
        last = first
    else:
        last = int((end_s - 1e-6) // step_s)
    last = min(max_slots - 1, max(first, last))
    return range(first, last + 1) if first < max_slots else range(0)


def fleet_supply(
    store: Store,
    city: str,
    day: date,
    *,
    step: int = 60,
) -> dict[str, Any]:
    """Compute time-bucketed active fleet supply vs. scheduled demand for one service date."""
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

        # 1. Verify stable vehicle IDs with the exact rule used across Vehicles measures.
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

        # 2. Continuous vehicle_positions capture coverage intervals for this service day.
        check_query()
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

        # 3. Scheduled trips joined with scheduled_stop_times endpoints and delivery outcomes.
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

        # 4. Stable vehicle active intervals (in-service vs. out-of-service) with cadence carry.
        check_query()
        tail = vehicle_tail_sql("next_capture", "last_seen_at_utc", "cadence_us")
        end_expr = vehicle_end_sql("captured_at_utc", "last_seen_at_utc", tail, "cadence_us")
        dur_expr = vehicle_duration_us_sql(
            "captured_at_utc", "last_seen_at_utc", tail, "cadence_us"
        )
        position_rows = conn.execute(
            f"""
            WITH cadence AS ({vehicle_cadence_sql()}),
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
                {vehicle_cadence_join("o.last_seen_at_utc")}
                WHERE (o.trip_id IS NOT NULL AND o.service_date = ?)
                    OR (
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

    # Aggregate scheduled trips by slot and daily totals.
    sched_live_by_slot: list[int] = [0] * max_slots
    sched_no_live_by_slot: list[int] = [0] * max_slots
    cancelled_by_slot: list[int] = [0] * max_slots
    missing_by_slot: list[int] = [0] * max_slots

    scheduled_live_trips = 0
    scheduled_no_live_trips = 0
    trips_ran = 0
    trips_cancelled = 0
    trips_missing = 0
    trips_unconfirmed = 0
    trips_capture_gap = 0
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
            elif state_reason == "capture_gap":
                trips_capture_gap += 1
        else:
            scheduled_no_live_trips += 1

        if first_sec is None or last_sec is None or last_sec < first_sec:
            continue
        if has_live:
            scheduled_live_seconds += int(last_sec) - int(first_sec)
            timed_live_trips += 1
        indices = _slot_indices(float(first_sec), float(last_sec), step_s, max_slots)
        if indices:
            max_active_slot = max(max_active_slot, indices[-1])
        for idx in indices:
            if has_live:
                sched_live_by_slot[idx] += 1
                if state == "cancelled":
                    cancelled_by_slot[idx] += 1
                elif state == "missing":
                    missing_by_slot[idx] += 1
            else:
                sched_no_live_by_slot[idx] += 1

    # Aggregate distinct vehicles in service vs. out of service per slot.
    in_service_by_slot: dict[int, set[str]] = defaultdict(set)
    out_of_service_by_slot: dict[int, set[str]] = defaultdict(set)
    distinct_in_service: set[str] = set()
    distinct_out_of_service: set[str] = set()
    in_service_us = 0

    for vehicle_id, in_service, start_ts, end_ts, duration_us in position_rows:
        if start_ts is None or end_ts is None:
            continue
        rel_start = float(start_ts) - anchor_ts
        rel_end = max(rel_start, float(end_ts) - anchor_ts)
        if rel_end < 0 or rel_start >= _MAX_SERVICE_HOURS * 3600:
            continue
        vid = str(vehicle_id)
        if in_service:
            distinct_in_service.add(vid)
            if duration_us is not None and duration_us > 0:
                in_service_us += int(duration_us)
        else:
            distinct_out_of_service.add(vid)
        indices = _slot_indices(rel_start, rel_end, step_s, max_slots)
        if indices and in_service:
            max_active_slot = max(max_active_slot, indices[-1])
        target = in_service_by_slot if in_service else out_of_service_by_slot
        for idx in indices:
            target[idx].add(vid)

    total_slots = max_active_slot + 1
    slots: list[dict[str, Any]] = []
    measured_slots = 0
    unmeasured_slots = 0
    coverage_sum = 0.0

    peak_scheduled: tuple[int, str | None] = (0, None)
    peak_in_service: tuple[int, str | None] = (0, None)
    worst_deficit: tuple[int, str | None] | None = None

    for idx in range(total_slots):
        start_sec = idx * step_s
        end_sec = (idx + 1) * step_s
        label = format_gtfs_time(start_sec)[:5]
        covered = _covered_seconds(merged_coverage, float(start_sec), float(end_sec))
        coverage_share = round(min(1.0, max(0.0, covered / step_s)), 4)
        coverage_sum += coverage_share
        is_measured = coverage_share >= MIN_SLOT_COVERAGE_SHARE

        sched_live = sched_live_by_slot[idx]
        sched_no_live = sched_no_live_by_slot[idx]
        if sched_live > peak_scheduled[0]:
            peak_scheduled = (sched_live, label)

        if is_measured:
            measured_slots += 1
            active_set = in_service_by_slot[idx]
            out_set = out_of_service_by_slot[idx] - active_set
            active_count = len(active_set)
            out_count = len(out_set)
            gap = active_count - sched_live
            ratio = round(active_count / sched_live, 4) if sched_live > 0 else None
            if active_count > peak_in_service[0]:
                peak_in_service = (active_count, label)
            if sched_live > 0 and (worst_deficit is None or gap < worst_deficit[0]):
                worst_deficit = (gap, label)
            slot_state = "measured"
            vehicles_in: int | None = active_count
            vehicles_out: int | None = out_count
            supply_gap: int | None = gap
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
                "trips_cancelled_active": cancelled_by_slot[idx],
                "trips_missing_active": missing_by_slot[idx],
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


def fleet_supply_csv(answer: dict[str, Any], language: Language) -> str:
    if answer["state"] != "measured" or not answer["slots"]:
        return render_csv(
            _UNMEASURED_CSV_COLUMNS,
            [
                {
                    "city": answer["city"],
                    "service_date": answer["service_date"],
                    "state": answer["state_text"][language],
                    "reason": answer["reason"] or "",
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
