"""Compare published GTFS timetables between two service dates from clean Parquet."""

from __future__ import annotations

from collections import Counter, defaultdict
from contextlib import nullcontext
from datetime import date
from time import perf_counter
from typing import Any

import duckdb

from transit_engine.cancellation import check_query, track_connection
from transit_engine.cities import public_declaration, service_query
from transit_engine.clean_manifest import SCHEDULED_STOP_TIMES, parse_manifest
from transit_engine.measures.model import STATES, Language, Text, format_gtfs_time, render_csv
from transit_engine.schedule import PERIODS
from transit_engine.series import DAY_TYPES
from transit_engine.store import CITY, Store

SCHEDULE_DIFF_METHOD_VERSION = "schedule-diff-v1"

_LINE_CSV_COLUMNS = {
    "route_id": Text("Line", "Ligne"),
    "status": Text("Status", "État"),
    "before_trips": Text("Before trips", "Trajets avant"),
    "after_trips": Text("After trips", "Trajets après"),
    "trips_delta": Text("Trips change", "Écart de trajets"),
    "before_hours": Text("Before hours", "Heures avant"),
    "after_hours": Text("After hours", "Heures après"),
    "hours_delta": Text("Hours change", "Écart d’heures"),
}

_DEPARTURE_CSV_COLUMNS = {
    "direction_id": Text("Direction", "Direction"),
    "first_stop_id": Text("Origin stop", "Arrêt d’origine"),
    "departure": Text("Scheduled departure", "Départ prévu"),
    "status": Text("Status", "État"),
    "before_count": Text("Before trips", "Trajets avant"),
    "after_count": Text("After trips", "Trajets après"),
    "delta": Text("Trips change", "Écart de trajets"),
    "before_gap_seconds": Text("Before interval (s)", "Intervalle avant (s)"),
    "after_gap_seconds": Text("After interval (s)", "Intervalle après (s)"),
}

_UNMEASURED_CSV_COLUMNS = {
    "city": Text("City", "Ville"),
    "before": Text("Before date", "Date avant"),
    "after": Text("After date", "Date après"),
    "state": Text("State", "État"),
    "before_status": Text("Before status", "État avant"),
    "after_status": Text("After status", "État après"),
}

_STATUS_LABELS: dict[str, Text] = {
    "added": Text("Added", "Ajouté"),
    "removed": Text("Removed", "Supprimé"),
    "increased": Text("More trips", "En hausse"),
    "decreased": Text("Fewer trips", "En baisse"),
    "unchanged": Text("Unchanged", "Inchangé"),
}


def _day_type(day: date) -> str:
    return DAY_TYPES[day.weekday()]


def _probe_schedule_day(
    store: Store,
    conn: duckdb.DuckDBPyConnection | None,
    city: str,
    version: str,
    day: date,
) -> tuple[dict[str, Any], str | None]:
    check_query()
    directory = f"{store.root.rstrip('/')}/{city}/{day.isoformat()}/v{version}"
    manifest_bytes, present = store.probe_directory(conn, directory)
    base: dict[str, Any] = {
        "service_date": day.isoformat(),
        "day_type": _day_type(day),
        "cleaning_version": version,
        "schedule_sha256": None,
    }
    if manifest_bytes is None:
        return {**base, "status": "missing", "reason": "no_manifest"}, None
    parsed = parse_manifest(manifest_bytes, city, day.isoformat(), version)
    if parsed is None:
        return {**base, "status": "missing", "reason": "invalid_manifest"}, None
    manifest, identities = parsed
    if not identities:
        return {**base, "status": "not_measured", "reason": manifest["status"]}, None
    if SCHEDULED_STOP_TIMES not in identities:
        return {**base, "status": "missing", "reason": "file_missing"}, None
    path = f"{directory}/{SCHEDULED_STOP_TIMES}"
    size = store.file_size(conn, path, present=present)
    if size is None:
        return {**base, "status": "missing", "reason": "file_missing"}, None
    if size != identities[SCHEDULED_STOP_TIMES][1]:
        return {**base, "status": "incomplete", "reason": "size_mismatch"}, None
    return {
        **base,
        "status": "present",
        "reason": None,
        "schedule_sha256": manifest["schedule_sha256"],
    }, path


def _read_day_trips(
    conn: duckdb.DuckDBPyConnection,
    path: str,
    city: str,
    version: str,
    day: date,
    *,
    line: str | None = None,
    direction: int | None = None,
) -> list[tuple[str, int | None, str | None, int | None, int | None, int | None]]:
    """Return (route_id, direction_id, first_stop_id, first_sec, duration_sec, local_hour)."""
    check_query()
    filters = ["provider = ?", "cleaning_version = ?", "service_date = ?", "route_id IS NOT NULL"]
    params: list[object] = [path, city, version, day]
    if line is not None:
        filters.append("route_id = ?")
        params.append(line)
    if direction is not None:
        filters.append("direction_id = ?")
        params.append(direction)
    rows = conn.execute(
        f"""
        WITH trip_bounds AS (
            SELECT
                trip_id,
                route_id,
                direction_id,
                arg_min(stop_id, stop_sequence) AS first_stop_id,
                min(coalesce(scheduled_departure_utc, scheduled_arrival_utc)) AS first_stop_utc,
                arg_min(
                    coalesce(scheduled_departure_seconds, scheduled_arrival_seconds),
                    stop_sequence
                ) AS first_sec,
                arg_max(
                    coalesce(scheduled_arrival_seconds, scheduled_departure_seconds),
                    stop_sequence
                ) AS last_sec
            FROM read_parquet(?, hive_partitioning = false)
            WHERE {" AND ".join(filters)}
            GROUP BY trip_id, route_id, direction_id
        )
        SELECT
            route_id,
            direction_id,
            first_stop_id,
            first_sec,
            CASE WHEN first_sec IS NOT NULL AND last_sec IS NOT NULL AND last_sec >= first_sec
                THEN last_sec - first_sec END AS duration_sec,
            CASE WHEN first_stop_utc IS NOT NULL
                THEN extract(
                    hour FROM timezone(getvariable('service_timezone'), first_stop_utc)
                )::INTEGER
            END AS local_hour
        FROM trip_bounds
        """,
        params,
    ).fetchall()
    return [
        (
            str(route_id),
            int(direction_id) if direction_id is not None else None,
            str(first_stop_id) if first_stop_id is not None else None,
            int(first_sec) if first_sec is not None else None,
            int(duration_sec) if duration_sec is not None else None,
            int(local_hour) if local_hour is not None else None,
        )
        for route_id, direction_id, first_stop_id, first_sec, duration_sec, local_hour in rows
    ]


def _period_for_hour(hour: int | None) -> str | None:
    if hour is None:
        return None
    for period in PERIODS:
        if period.start_hour <= hour < period.end_hour:
            return period.id
    return None


def _summarize_day(
    trips: list[tuple[str, int | None, str | None, int | None, int | None, int | None]],
) -> dict[str, Any]:
    by_period: Counter[str] = Counter()
    by_line_trips: Counter[str] = Counter()
    by_line_seconds: Counter[str] = Counter()
    by_line_timed: Counter[str] = Counter()
    departures: Counter[tuple[int | None, str | None, int]] = Counter()
    total_seconds = 0
    timed_trips = 0

    for route_id, direction_id, first_stop_id, first_sec, duration_sec, local_hour in trips:
        by_line_trips[route_id] += 1
        if duration_sec is not None:
            total_seconds += duration_sec
            timed_trips += 1
            by_line_seconds[route_id] += duration_sec
            by_line_timed[route_id] += 1
        if (period_id := _period_for_hour(local_hour)) is not None:
            by_period[period_id] += 1
        if first_sec is not None:
            departures[(direction_id, first_stop_id, first_sec)] += 1

    return {
        "trips": len(trips),
        "hours": (total_seconds / 3600) if timed_trips == len(trips) else None,
        "timed_trips": timed_trips,
        "lines": set(by_line_trips),
        "by_period": by_period,
        "by_line_trips": by_line_trips,
        "by_line_seconds": by_line_seconds,
        "by_line_timed": by_line_timed,
        "departures": departures,
    }


def _status(before: int, after: int) -> str:
    if before == 0 and after > 0:
        return "added"
    if before > 0 and after == 0:
        return "removed"
    if after > before:
        return "increased"
    if after < before:
        return "decreased"
    return "unchanged"


def _gaps_by_origin(
    departures: Counter[tuple[int | None, str | None, int]],
) -> dict[tuple[int | None, str | None, int], int | None]:
    by_origin: dict[tuple[int | None, str | None], list[int]] = defaultdict(list)
    for (direction_id, first_stop_id, seconds), count in departures.items():
        if count > 0:
            by_origin[(direction_id, first_stop_id)].append(seconds)
    gaps: dict[tuple[int | None, str | None, int], int | None] = {}
    for (direction_id, first_stop_id), times in by_origin.items():
        ordered = sorted(times)
        previous: int | None = None
        for seconds in ordered:
            gaps[(direction_id, first_stop_id, seconds)] = (
                None if previous is None else seconds - previous
            )
            previous = seconds
    return gaps


def _line_hours(summary: dict[str, Any], route_id: str) -> float | None:
    trips = summary["by_line_trips"][route_id]
    if trips == 0:
        return 0.0
    if summary["by_line_timed"][route_id] < trips:
        return None
    return float(summary["by_line_seconds"][route_id]) / 3600


def schedule_diff(
    store: Store,
    city: str,
    before: date,
    after: date,
    *,
    line: str | None = None,
    direction: int | None = None,
) -> dict[str, Any]:
    """Compare published schedules for a city (or one line/direction) on two service dates."""
    started = perf_counter()
    if not CITY.fullmatch(city):
        raise ValueError("invalid city")
    if before >= after:
        raise ValueError("before must be earlier than after")
    if direction is not None and direction not in (0, 1):
        raise ValueError("direction must be 0 or 1")
    if direction is not None and line is None:
        raise ValueError("direction requires line")
    public_declaration(city)

    version = str(store.cleaning_version)
    probe_ctx = track_connection(store.connect()) if store.s3_endpoint else nullcontext(None)
    with probe_ctx as probe_conn:
        before_day, before_path = _probe_schedule_day(store, probe_conn, city, version, before)
        after_day, after_path = _probe_schedule_day(store, probe_conn, city, version, after)

    days_pending = sum(
        day["status"] not in {"present", "not_measured"} for day in (before_day, after_day)
    )
    cuts = {
        key: value
        for key, value in (("line", line), ("direction", direction))
        if value is not None
    }

    if before_path is None or after_path is None:
        return {
            "city": city,
            "before": before.isoformat(),
            "after": after.isoformat(),
            "cuts": cuts,
            "state": "not_measured",
            "state_text": STATES["not_measured"]._asdict(),
            "same_schedule_edition": None,
            "before_day": before_day,
            "after_day": after_day,
            "summary": None,
            "periods": [],
            "lines": [],
            "departures": [],
            "evidence": {
                "cleaning_version": version,
                "method_version": SCHEDULE_DIFF_METHOD_VERSION,
                "days_pending": days_pending,
                "query_ms": round((perf_counter() - started) * 1000, 1),
            },
        }

    with service_query(store, city) as conn:
        before_trips = _read_day_trips(
            conn, before_path, city, version, before, line=line, direction=direction
        )
        after_trips = _read_day_trips(
            conn, after_path, city, version, after, line=line, direction=direction
        )

    before_sum = _summarize_day(before_trips)
    after_sum = _summarize_day(after_trips)
    trips_delta = after_sum["trips"] - before_sum["trips"]
    before_hours = before_sum["hours"]
    after_hours = after_sum["hours"]
    hours_delta = (
        after_hours - before_hours
        if before_hours is not None and after_hours is not None
        else None
    )

    summary = {
        "before_trips": before_sum["trips"],
        "after_trips": after_sum["trips"],
        "trips_delta": trips_delta,
        "trips_delta_pct": trips_delta / before_sum["trips"] if before_sum["trips"] > 0 else None,
        "before_hours": before_hours,
        "after_hours": after_hours,
        "hours_delta": hours_delta,
        "before_lines": len(before_sum["lines"]),
        "after_lines": len(after_sum["lines"]),
        "lines_added": len(after_sum["lines"] - before_sum["lines"]),
        "lines_removed": len(before_sum["lines"] - after_sum["lines"]),
    }

    periods = []
    for period in PERIODS:
        span = period.end_hour - period.start_hour
        b_count = before_sum["by_period"][period.id]
        a_count = after_sum["by_period"][period.id]
        periods.append({
            "period": period.id,
            "period_text": {"en": period.en, "fr": period.fr},
            "start_hour": period.start_hour,
            "end_hour": period.end_hour,
            "before_trips": b_count,
            "after_trips": a_count,
            "trips_delta": a_count - b_count,
            "before_frequency": b_count / span,
            "after_frequency": a_count / span,
            "frequency_delta": (a_count - b_count) / span,
        })

    lines_diff: list[dict[str, Any]] = []
    departures_diff: list[dict[str, Any]] = []
    if line is None:
        all_routes = before_sum["lines"] | after_sum["lines"]
        for route_id in all_routes:
            b_trips = before_sum["by_line_trips"][route_id]
            a_trips = after_sum["by_line_trips"][route_id]
            delta = a_trips - b_trips
            b_h = _line_hours(before_sum, route_id)
            a_h = _line_hours(after_sum, route_id)
            lines_diff.append({
                "route_id": route_id,
                "before_trips": b_trips,
                "after_trips": a_trips,
                "trips_delta": delta,
                "trips_delta_pct": delta / b_trips if b_trips > 0 else None,
                "before_hours": b_h,
                "after_hours": a_h,
                "hours_delta": a_h - b_h if b_h is not None and a_h is not None else None,
                "status": _status(b_trips, a_trips),
            })
        lines_diff.sort(key=lambda row: (-abs(row["trips_delta"]), row["route_id"]))
    else:
        before_gaps = _gaps_by_origin(before_sum["departures"])
        after_gaps = _gaps_by_origin(after_sum["departures"])
        all_slots = sorted(
            set(before_sum["departures"]) | set(after_sum["departures"]),
            key=lambda key: (
                key[0] is None,
                key[0] if key[0] is not None else -1,
                key[2],
                key[1] or "",
            ),
        )
        for direction_id, first_stop_id, seconds in all_slots:
            b_count = before_sum["departures"][(direction_id, first_stop_id, seconds)]
            a_count = after_sum["departures"][(direction_id, first_stop_id, seconds)]
            departures_diff.append({
                "direction_id": direction_id,
                "first_stop_id": first_stop_id,
                "departure": format_gtfs_time(seconds),
                "departure_seconds": seconds,
                "before_count": b_count,
                "after_count": a_count,
                "delta": a_count - b_count,
                "before_gap_seconds": before_gaps.get((direction_id, first_stop_id, seconds)),
                "after_gap_seconds": after_gaps.get((direction_id, first_stop_id, seconds)),
                "status": _status(b_count, a_count),
            })

    return {
        "city": city,
        "before": before.isoformat(),
        "after": after.isoformat(),
        "cuts": cuts,
        "state": "measured",
        "state_text": STATES["measured"]._asdict(),
        "same_schedule_edition": before_day["schedule_sha256"] == after_day["schedule_sha256"],
        "before_day": before_day,
        "after_day": after_day,
        "summary": summary,
        "periods": periods,
        "lines": lines_diff,
        "departures": departures_diff,
        "evidence": {
            "cleaning_version": version,
            "method_version": SCHEDULE_DIFF_METHOD_VERSION,
            "days_pending": days_pending,
            "query_ms": round((perf_counter() - started) * 1000, 1),
        },
    }


def schedule_diff_csv(answer: dict[str, Any], language: Language) -> str:
    if answer["state"] != "measured":
        return render_csv(
            _UNMEASURED_CSV_COLUMNS,
            [{
                "city": answer["city"],
                "before": answer["before"],
                "after": answer["after"],
                "state": answer["state_text"][language],
                "before_status": answer["before_day"]["status"],
                "after_status": answer["after_day"]["status"],
            }],
            language,
        )
    if answer["cuts"].get("line") is not None:
        return render_csv(
            _DEPARTURE_CSV_COLUMNS,
            [
                {
                    **row,
                    "status": getattr(_STATUS_LABELS[row["status"]], language),
                }
                for row in answer["departures"]
            ],
            language,
        )
    return render_csv(
        _LINE_CSV_COLUMNS,
        [
            {
                **row,
                "status": getattr(_STATUS_LABELS[row["status"]], language),
                "before_hours": (
                    round(row["before_hours"], 2) if row["before_hours"] is not None else None
                ),
                "after_hours": (
                    round(row["after_hours"], 2) if row["after_hours"] is not None else None
                ),
                "hours_delta": (
                    round(row["hours_delta"], 2) if row["hours_delta"] is not None else None
                ),
            }
            for row in answer["lines"]
        ],
        language,
    )
