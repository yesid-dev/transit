"""Daily capture coverage (hours covered), missing-data split, and weekly rollups."""

from __future__ import annotations

import re
from contextlib import nullcontext
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from time import perf_counter
from typing import Any, Literal

import duckdb

from transit_engine.cancellation import check_query
from transit_engine.capture import (
    CONTINUOUS_COVERAGE_SQL,
    MAX_POLL_SPACING_SECONDS,
    REALTIME_FEED_PATTERN,
    capture_gap_seconds,
    poll_coverage_sql,
    provider_declaration,
    set_poll_age_limits,
)
from transit_engine.cities import public_declaration, service_query, service_zone
from transit_engine.clean_manifest import (
    FEED_POLLS,
    STOP_ELIGIBILITY_VERSION,
    STOP_EVENTS,
    TRIP_DAYS,
    source_date,
)
from transit_engine.measures.model import (
    PUNCTUALITY_COVERAGE,
    Language,
    Text,
    render_csv,
)
from transit_engine.rollups import (
    hydrate_day_coverage,
    inspect_local_cold_manifest,
    load_validated_rollup,
)
from transit_engine.store import CITY, ProbeSession, Store, scheduled_live_trip_sql

# v2 judges each endpoint of a split family and the city's declared poll spacing.
MISSING_DATA_METHOD_VERSION = "missing-data-v2"
# A v1 rollup read only unsuffixed realtime feeds at the default spacing; it still
# agrees with v2 for a city that publishes each family from one unsuffixed feed.
_UNSPLIT_METHOD_VERSION = "missing-data-v1"
# Match fleet_supply.py: an hour counts as covered when >= 80% has continuous feed capture.
MIN_HOUR_CAPTURE_COVERAGE = 0.8
# Flag a day as partial when fewer than 90% of scheduled service hours were covered.
PARTIAL_DAY_HOURS_RATIO = 0.9
# Exclude service days below the punctuality minimum observed-stop floor from multi-day totals.
MIN_DAY_OBSERVED_SHARE = PUNCTUALITY_COVERAGE[0]
MAX_DAYS = 400
_REQUIRED_TABLES = (STOP_EVENTS, TRIP_DAYS, FEED_POLLS)


@dataclass(frozen=True)
class DayCoverageSummary:
    service_date: str
    week_start: str
    scheduled_hours: int
    covered_hours: int
    hours_coverage_share: float | None
    partial_day: bool
    missing_hours: tuple[int, ...]
    scheduled_stops: int
    observed_stops: int
    bus_silent_stops: int
    feed_down_stops: int
    scheduled_trips: int
    ran_trips: int
    missing_trips: int
    unconfirmed_trips: int
    feed_down_trips: int
    usable_polls: int
    empty_polls: int
    error_polls: int
    stale_or_duplicate_polls: int
    largest_gap_seconds: int | None

    @property
    def observed_share(self) -> float | None:
        return (
            self.observed_stops / self.scheduled_stops
            if self.scheduled_stops > 0
            else None
        )

    @property
    def below_min_coverage(self) -> bool:
        share = self.observed_share
        return share is not None and share < MIN_DAY_OBSERVED_SHARE

    @property
    def bus_silent_trips(self) -> int:
        return self.missing_trips + self.unconfirmed_trips


def week_start_date(day: date) -> date:
    """Return the Monday starting the ISO week containing `day`."""
    return day - timedelta(days=day.weekday())


def service_anchor_utc(day: date, declaration: dict[str, Any]) -> datetime:
    """GTFS local-noon-minus-12-elapsed-hours service day anchor in UTC."""
    tz = service_zone(declaration)
    noon = datetime.combine(day, time(12), tz)
    return noon.astimezone(UTC) - timedelta(hours=12)


def merge_intervals(intervals: list[tuple[float, float]]) -> list[tuple[float, float]]:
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


def covered_seconds(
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


def _share(numerator: int, denominator: int) -> float | None:
    return numerator / denominator if denominator > 0 else None


def _stop_breakdown(
    scheduled: int, observed: int, bus_silent: int, feed_down: int
) -> dict[str, Any]:
    missing = bus_silent + feed_down
    return {
        "scheduled": scheduled,
        "observed": observed,
        "bus_silent": bus_silent,
        "feed_down": feed_down,
        "missing": missing,
        "observed_share": _share(observed, scheduled),
        "missing_share": _share(missing, scheduled),
        "bus_silent_share": _share(bus_silent, scheduled),
        "feed_down_share": _share(feed_down, scheduled),
    }


def _trip_breakdown(
    scheduled: int, ran: int, missing: int, unconfirmed: int, feed_down: int
) -> dict[str, Any]:
    bus_silent = missing + unconfirmed
    total_missing = bus_silent + feed_down
    return {
        "scheduled": scheduled,
        "ran": ran,
        "bus_silent": bus_silent,
        "missing": missing,
        "unconfirmed": unconfirmed,
        "feed_down": feed_down,
        "total_missing": total_missing,
        "ran_share": _share(ran, scheduled),
        "missing_share": _share(total_missing, scheduled),
        "bus_silent_share": _share(bus_silent, scheduled),
        "feed_down_share": _share(feed_down, scheduled),
    }


def summarize_hours_covered(summaries: list[DayCoverageSummary]) -> dict[str, Any] | None:
    """Aggregate daily hours-covered summaries for punctuality evidence."""
    if not summaries:
        return None
    scheduled = sum(item.scheduled_hours for item in summaries)
    covered = sum(item.covered_hours for item in summaries)
    partial_dates = [item.service_date for item in summaries if item.partial_day]
    result: dict[str, Any] = {
        "covered": covered,
        "scheduled": scheduled,
        "share": _share(covered, scheduled),
        "partial_day": bool(partial_dates),
        "partial_days": len(partial_dates),
        "days_evaluated": len(summaries),
    }
    if len(summaries) == 1:
        result["missing_hours"] = list(summaries[0].missing_hours)
    elif partial_dates:
        result["partial_dates"] = partial_dates
    return result


def _coverage_partial_key(
    city: str,
    day_iso: str,
    version: str,
    receipt_sha: str,
    *,
    has_feed_polls: bool,
    has_trip_days: bool,
) -> tuple[str, ...]:
    return (
        "day_coverage_v2",
        city,
        day_iso,
        version,
        receipt_sha,
        "1" if has_feed_polls else "0",
        "1" if has_trip_days else "0",
    )


def rollup_method_versions(city: str, manifest: dict[str, Any] | None) -> tuple[str, ...]:
    """Daily rollup method versions that agree with this engine for the city and day."""
    if manifest is None:
        return (MISSING_DATA_METHOD_VERSION,)
    recorded = manifest.get("scorecard_declaration") or {}
    feeds = provider_declaration(city).get("feeds")
    split = isinstance(feeds, list) and any(
        isinstance(feed, dict)
        and feed.get("endpoint")
        and re.match(REALTIME_FEED_PATTERN, str(feed.get("family", "")))
        for feed in feeds
    )
    if (
        split
        or recorded.get("feed_endpoints")
        or recorded.get("endpoint_idle")
        or capture_gap_seconds(city, manifest) != MAX_POLL_SPACING_SECONDS
    ):
        return (MISSING_DATA_METHOD_VERSION,)
    return (MISSING_DATA_METHOD_VERSION, _UNSPLIT_METHOD_VERSION)


def _try_load_day_coverage_rollup(
    store: Store,
    conn: duckdb.DuckDBPyConnection | None,
    city: str,
    version: str,
    day: date,
    receipt_sha: str | None,
    manifest: dict[str, Any] | None,
) -> DayCoverageSummary | None:
    rollup = load_validated_rollup(store, conn, city, version, day, receipt_sha)
    if rollup is None:
        return None
    return hydrate_day_coverage(
        rollup,
        day=day,
        expected_method_versions=rollup_method_versions(city, manifest),
    )


def compute_day_coverage(
    conn: duckdb.DuckDBPyConnection,
    store: Store,
    city: str,
    version: str,
    day: date,
    declaration: dict[str, Any],
    *,
    stop_events_path: str,
    trip_days_path: str | None,
    feed_polls_path: str | None,
    manifest: dict[str, Any],
    receipt_sha: str | None = None,
    try_rollup: bool = True,
) -> DayCoverageSummary:
    """Compute (or load from PartialResults cache) one day's coverage and missing split."""
    day_iso = day.isoformat()

    def _compute() -> DayCoverageSummary:
        check_query()
        if try_rollup and feed_polls_path is not None and trip_days_path is not None:
            from_rollup = _try_load_day_coverage_rollup(
                store,
                conn,
                city,
                version,
                day,
                receipt_sha,
                manifest,
            )
            if from_rollup is not None:
                return from_rollup
        anchor_ts = service_anchor_utc(day, declaration).timestamp()
        merged_coverage: list[tuple[float, float]] = []
        usable_polls = 0
        empty_polls = 0
        error_polls = 0
        stale_or_duplicate_polls = 0
        largest_gap_seconds: int | None = None

        if feed_polls_path is not None:
            set_poll_age_limits(conn, city, {day_iso: manifest}, [day_iso])
            coverage_rows = conn.execute(
                f"""
                WITH {poll_coverage_sql()}, {CONTINUOUS_COVERAGE_SQL}
                SELECT epoch(covered_from), epoch(covered_to)
                FROM continuous_coverage
                WHERE service_date = ?
                ORDER BY covered_from
                """,
                [feed_polls_path, city, version, day, day, day],
            ).fetchall()
            merged_coverage = merge_intervals(
                [
                    (float(start_ts) - anchor_ts, float(end_ts) - anchor_ts)
                    for start_ts, end_ts in coverage_rows
                    if start_ts is not None and end_ts is not None and end_ts >= start_ts
                ]
            )
            poll_stats = conn.execute(
                f"""
                WITH {poll_coverage_sql()}, poll_gaps AS (
                    SELECT epoch(
                        captured_at_utc - lag(captured_at_utc) OVER (
                            PARTITION BY service_date, endpoint ORDER BY captured_at_utc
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
                [feed_polls_path, city, version, day, day, day, day, day, day, day],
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
            stop_scan = store.scan(stop_events_path, city=city, version=version, day=day)
            stop_row = conn.execute(
                f"""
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
                {stop_scan.from_where}
                """,
                [anchor_ts, *stop_scan.params],
            ).fetchone()
        elif trip_days_path is not None:
            trip_scan = store.scan(trip_days_path, city=city, version=version, day=day)
            stop_scan = store.scan(stop_events_path, city=city, version=version, day=day, alias="s")
            live_trip = scheduled_live_trip_sql()
            stop_row = conn.execute(
                f"""
                WITH trips AS (
                    SELECT trip_id,
                        {live_trip} AND state != 'cancelled' AS scheduled,
                        state_reason IS NOT DISTINCT FROM 'capture_gap' AS capture_gap
                    {trip_scan.from_where}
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
                FROM {stop_scan.relation}
                JOIN trips t ON t.trip_id = s.trip_id
                WHERE {stop_scan.where}
                """,
                [*trip_scan.params, anchor_ts, *stop_scan.params],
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
            overlap = covered_seconds(merged_coverage, slot * 3600.0, (slot + 1) * 3600.0)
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
            trip_scan = store.scan(trip_days_path, city=city, version=version, day=day)
            live_trip = scheduled_live_trip_sql()
            trip_row = conn.execute(
                f"""
                SELECT
                    count(*) FILTER ({live_trip} AND state != 'cancelled') AS scheduled,
                    count(*) FILTER ({live_trip} AND state = 'ran') AS ran,
                    count(*) FILTER ({live_trip} AND state = 'missing') AS missing,
                    count(*) FILTER ({live_trip} AND state = 'unconfirmed') AS unconfirmed,
                    count(*) FILTER (
                        {live_trip}
                        AND state = 'not_measured'
                        AND state_reason = 'capture_gap'
                    ) AS feed_down
                {trip_scan.from_where}
                """,
                [*trip_scan.params],
            ).fetchone()
            if trip_row is not None:
                scheduled_trips = int(trip_row[0] or 0)
                ran_trips = int(trip_row[1] or 0)
                missing_trips = int(trip_row[2] or 0)
                unconfirmed_trips = int(trip_row[3] or 0)
                feed_down_trips = int(trip_row[4] or 0)

        return DayCoverageSummary(
            service_date=day_iso,
            week_start=week_start_date(day).isoformat(),
            scheduled_hours=scheduled_hours,
            covered_hours=covered_hours,
            hours_coverage_share=hours_share,
            partial_day=partial_day,
            missing_hours=tuple(missing_hours_list),
            scheduled_stops=scheduled_stops,
            observed_stops=observed_stops,
            bus_silent_stops=bus_silent_stops,
            feed_down_stops=feed_down_stops,
            scheduled_trips=scheduled_trips,
            ran_trips=ran_trips,
            missing_trips=missing_trips,
            unconfirmed_trips=unconfirmed_trips,
            feed_down_trips=feed_down_trips,
            usable_polls=usable_polls,
            empty_polls=empty_polls,
            error_polls=error_polls,
            stale_or_duplicate_polls=stale_or_duplicate_polls,
            largest_gap_seconds=largest_gap_seconds,
        )

    if store.partial_results is not None and receipt_sha is not None:
        key = _coverage_partial_key(
            city,
            day_iso,
            version,
            receipt_sha,
            has_feed_polls=feed_polls_path is not None,
            has_trip_days=trip_days_path is not None,
        )
        return store.partial_results.read_or_compute(key, _compute)
    return _compute()


def _probe_day_tables(
    store: Store,
    session: ProbeSession | duckdb.DuckDBPyConnection | None,
    city: str,
    version: str,
    day: date,
) -> tuple[str, str | None, dict[str, str] | None, dict[str, Any] | None, str | None]:
    inspection = store.inspect_day(session, city, day, _REQUIRED_TABLES, version=version)
    if inspection.status != "present":
        return inspection.status, inspection.reason, None, inspection.manifest, None
    assert inspection.data_directory is not None
    paths = {table: f"{inspection.data_directory}/{table}" for table in _REQUIRED_TABLES}
    return "present", None, paths, inspection.manifest, inspection.manifest_sha256


def missing_data(
    store: Store, city: str, start: date, end: date
) -> dict[str, Any]:
    """Daily and weekly missing-data split (vehicle silent vs. feed down) and hours covered."""
    started = perf_counter()
    if not CITY.fullmatch(city):
        raise ValueError("invalid city")
    if start > end:
        raise ValueError("provide an ordered service date range")
    if (end - start).days + 1 > MAX_DAYS:
        raise ValueError(f"the range must be at most {MAX_DAYS} days")
    declaration, _ = public_declaration(city)
    version = str(store.cleaning_version)

    days_out: list[dict[str, Any]] = []
    summaries: list[DayCoverageSummary] = []
    days_pending = 0
    days_not_measured = 0
    days_missing = 0
    latest_source_date = ""

    probed: list[
        tuple[
            date,
            str,
            str | None,
            dict[str, str] | None,
            dict[str, Any] | None,
            str | None,
            DayCoverageSummary | None,
        ]
    ] = []
    with store.probe_session() as probe_session:
        for offset in range((end - start).days + 1):
            day = start + timedelta(days=offset)
            hydrated: DayCoverageSummary | None = None
            cold_local = inspect_local_cold_manifest(store, city, day, version, _REQUIRED_TABLES)
            if cold_local is not None:
                cold_manifest, cold_sha = cold_local
                hydrated = _try_load_day_coverage_rollup(
                    store, None, city, version, day, cold_sha, cold_manifest
                )
                if hydrated is not None:
                    probed.append((day, "present", None, None, cold_manifest, cold_sha, hydrated))
                    continue

            status, reason, paths, manifest, receipt_sha = _probe_day_tables(
                store, probe_session, city, version, day
            )
            if status == "present" and receipt_sha is not None:
                hydrated = _try_load_day_coverage_rollup(
                    store,
                    probe_session.connection,
                    city,
                    version,
                    day,
                    receipt_sha,
                    manifest,
                )
                if hydrated is None and store.partial_results is not None:
                    cached = store.partial_results.get(
                        _coverage_partial_key(
                            city,
                            day.isoformat(),
                            version,
                            receipt_sha,
                            has_feed_polls=True,
                            has_trip_days=True,
                        )
                    )
                    if isinstance(cached, DayCoverageSummary):
                        hydrated = cached
            probed.append((day, status, reason, paths, manifest, receipt_sha, hydrated))

    live_paths = [
        path
        for item in probed
        if item[3] is not None and item[6] is None
        for path in item[3].values()
    ]
    query_ctx = service_query(store, city) if live_paths else nullcontext(None)
    with query_ctx as conn:
        if conn is not None:
            store.prepare_paths(conn, live_paths)
        for day, status, reason, paths, manifest, receipt_sha, hydrated in probed:
            day_iso = day.isoformat()
            wk_iso = week_start_date(day).isoformat()
            if manifest is None or (hydrated is None and paths is None):
                if status in ("missing", "incomplete"):
                    days_pending += 1
                    days_missing += 1
                else:
                    days_not_measured += 1
                days_out.append(
                    {
                        "service_date": day_iso,
                        "week_start": wk_iso,
                        "status": status,
                        "reason": reason,
                        "partial_day": False,
                        "covered_hours": None,
                        "scheduled_hours": None,
                        "hours_coverage_share": None,
                        "missing_hours": [],
                        "stops": None,
                        "trips": None,
                        "polls": None,
                    }
                )
                continue

            if hydrated is not None:
                summary = hydrated
            else:
                assert conn is not None and paths is not None
                summary = compute_day_coverage(
                    conn,
                    store,
                    city,
                    version,
                    day,
                    declaration,
                    stop_events_path=paths[STOP_EVENTS],
                    trip_days_path=paths[TRIP_DAYS],
                    feed_polls_path=paths[FEED_POLLS],
                    manifest=manifest,
                    receipt_sha=receipt_sha,
                    try_rollup=False,
                )
            summaries.append(summary)
            updated = source_date(manifest)
            if updated and updated > latest_source_date:
                latest_source_date = updated
            day_status = (
                "not_measured"
                if summary.below_min_coverage
                else "partial"
                if summary.partial_day
                else "measured"
            )
            days_out.append(
                {
                    "service_date": day_iso,
                    "week_start": wk_iso,
                    "status": day_status,
                    "reason": "insufficient_coverage" if summary.below_min_coverage else None,
                    "partial_day": summary.partial_day,
                    "covered_hours": summary.covered_hours,
                    "scheduled_hours": summary.scheduled_hours,
                    "hours_coverage_share": summary.hours_coverage_share,
                    "missing_hours": list(summary.missing_hours),
                    "stops": _stop_breakdown(
                        summary.scheduled_stops,
                        summary.observed_stops,
                        summary.bus_silent_stops,
                        summary.feed_down_stops,
                    ),
                    "trips": _trip_breakdown(
                        summary.scheduled_trips,
                        summary.ran_trips,
                        summary.missing_trips,
                        summary.unconfirmed_trips,
                        summary.feed_down_trips,
                    ),
                    "polls": {
                        "usable": summary.usable_polls,
                        "empty": summary.empty_polls,
                        "error": summary.error_polls,
                        "stale_or_duplicate": summary.stale_or_duplicate_polls,
                        "largest_gap_seconds": summary.largest_gap_seconds,
                    },
                }
            )

    # Weekly rollups in chronological order (Monday-start ISO weeks covering [start, end]).
    by_week_days: dict[str, list[dict[str, Any]]] = {}
    by_week_summaries: dict[str, list[DayCoverageSummary]] = {}
    first_week = week_start_date(start)
    last_week = week_start_date(end)
    cursor = first_week
    while cursor <= last_week:
        wk = cursor.isoformat()
        by_week_days[wk] = []
        by_week_summaries[wk] = []
        cursor += timedelta(days=7)
    for row in days_out:
        by_week_days[row["week_start"]].append(row)
    for item in summaries:
        by_week_summaries[item.week_start].append(item)

    weeks_out: list[dict[str, Any]] = []
    for wk, wk_rows in by_week_days.items():
        wk_start_dt = date.fromisoformat(wk)
        wk_end_dt = wk_start_dt + timedelta(days=6)
        wk_items = by_week_summaries[wk]
        wk_cov_hours = sum(item.covered_hours for item in wk_items)
        wk_sched_hours = sum(item.scheduled_hours for item in wk_items)
        weeks_out.append(
            {
                "week_start": wk,
                "week_end": wk_end_dt.isoformat(),
                "days_in_range": len(wk_rows),
                "days_measured": len(wk_items),
                "days_partial": sum(1 for item in wk_items if item.partial_day),
                "days_below_min_coverage": sum(
                    1 for item in wk_items if item.below_min_coverage
                ),
                "covered_hours": wk_cov_hours if wk_items else None,
                "scheduled_hours": wk_sched_hours if wk_items else None,
                "hours_coverage_share": (
                    _share(wk_cov_hours, wk_sched_hours) if wk_items else None
                ),
                "stops": (
                    _stop_breakdown(
                        sum(item.scheduled_stops for item in wk_items),
                        sum(item.observed_stops for item in wk_items),
                        sum(item.bus_silent_stops for item in wk_items),
                        sum(item.feed_down_stops for item in wk_items),
                    )
                    if wk_items
                    else None
                ),
                "trips": (
                    _trip_breakdown(
                        sum(item.scheduled_trips for item in wk_items),
                        sum(item.ran_trips for item in wk_items),
                        sum(item.missing_trips for item in wk_items),
                        sum(item.unconfirmed_trips for item in wk_items),
                        sum(item.feed_down_trips for item in wk_items),
                    )
                    if wk_items
                    else None
                ),
            }
        )

    total_cov_hours = sum(item.covered_hours for item in summaries)
    total_sched_hours = sum(item.scheduled_hours for item in summaries)
    summary_out = {
        "days_in_range": len(days_out),
        "days_measured": len(summaries),
        "days_partial": sum(1 for item in summaries if item.partial_day),
        "days_below_min_coverage": sum(1 for item in summaries if item.below_min_coverage),
        "days_not_measured": days_not_measured,
        "days_missing": days_missing,
        "covered_hours": total_cov_hours if summaries else None,
        "scheduled_hours": total_sched_hours if summaries else None,
        "hours_coverage_share": (
            _share(total_cov_hours, total_sched_hours) if summaries else None
        ),
        "stops": (
            _stop_breakdown(
                sum(item.scheduled_stops for item in summaries),
                sum(item.observed_stops for item in summaries),
                sum(item.bus_silent_stops for item in summaries),
                sum(item.feed_down_stops for item in summaries),
            )
            if summaries
            else None
        ),
        "trips": (
            _trip_breakdown(
                sum(item.scheduled_trips for item in summaries),
                sum(item.ran_trips for item in summaries),
                sum(item.missing_trips for item in summaries),
                sum(item.unconfirmed_trips for item in summaries),
                sum(item.feed_down_trips for item in summaries),
            )
            if summaries
            else None
        ),
    }

    return {
        "city": city,
        "from": start.isoformat(),
        "to": end.isoformat(),
        "cleaning_version": version,
        "method_version": MISSING_DATA_METHOD_VERSION,
        "summary": summary_out,
        "days": days_out,
        "weeks": weeks_out,
        "evidence": {
            "city": city,
            "start_date": start.isoformat(),
            "end_date": end.isoformat(),
            "cleaning_version": version,
            "method_version": MISSING_DATA_METHOD_VERSION,
            "min_hour_capture_coverage": MIN_HOUR_CAPTURE_COVERAGE,
            "partial_day_hours_ratio": PARTIAL_DAY_HOURS_RATIO,
            "days_pending": days_pending,
            **({"source_date": latest_source_date} if latest_source_date else {}),
            "query_ms": round((perf_counter() - started) * 1000, 1),
        },
    }


_DAY_CSV_COLUMNS: dict[str, Text] = {
    "service_date": Text("Service date", "Date de service"),
    "week_start": Text("Week starting", "Semaine du"),
    "status": Text("Status", "État"),
    "partial_day": Text("Partial day", "Journée partielle"),
    "covered_hours": Text("Covered hours", "Heures couvertes"),
    "scheduled_hours": Text("Scheduled hours", "Heures prévues"),
    "hours_coverage_share": Text("Hours coverage share", "Part d’heures couvertes"),
    "scheduled_stops": Text("Scheduled stop arrivals", "Passages prévus"),
    "observed_stops": Text("Observed stop arrivals", "Passages observés"),
    "bus_silent_stops": Text("Vehicle silent stop arrivals", "Passages sans signal de véhicule"),
    "feed_down_stops": Text("Feed down stop arrivals", "Passages sans flux utilisable"),
    "missing_stop_share": Text("Missing stop share", "Part de passages manquants"),
    "bus_silent_stop_share": Text("Vehicle silent stop share", "Part sans signal de véhicule"),
    "feed_down_stop_share": Text("Feed down stop share", "Part sans flux utilisable"),
    "scheduled_trips": Text("Scheduled trips", "Trajets prévus"),
    "ran_trips": Text("Ran trips", "Trajets effectués"),
    "bus_silent_trips": Text("Vehicle silent trips", "Trajets sans signal de véhicule"),
    "feed_down_trips": Text("Feed down trips", "Trajets sans flux utilisable"),
}

_WEEK_CSV_COLUMNS: dict[str, Text] = {
    "week_start": Text("Week starting", "Semaine du"),
    "week_end": Text("Week ending", "Fin de semaine"),
    "days_in_range": Text("Days in range", "Jours dans la période"),
    "days_measured": Text("Measured days", "Jours mesurés"),
    "days_partial": Text("Partial days", "Jours partiels"),
    "covered_hours": Text("Covered hours", "Heures couvertes"),
    "scheduled_hours": Text("Scheduled hours", "Heures prévues"),
    "hours_coverage_share": Text("Hours coverage share", "Part d’heures couvertes"),
    "scheduled_stops": Text("Scheduled stop arrivals", "Passages prévus"),
    "observed_stops": Text("Observed stop arrivals", "Passages observés"),
    "bus_silent_stops": Text("Vehicle silent stop arrivals", "Passages sans signal de véhicule"),
    "feed_down_stops": Text("Feed down stop arrivals", "Passages sans flux utilisable"),
    "missing_stop_share": Text("Missing stop share", "Part de passages manquants"),
    "bus_silent_stop_share": Text("Vehicle silent stop share", "Part sans signal de véhicule"),
    "feed_down_stop_share": Text("Feed down stop share", "Part sans flux utilisable"),
    "scheduled_trips": Text("Scheduled trips", "Trajets prévus"),
    "ran_trips": Text("Ran trips", "Trajets effectués"),
    "bus_silent_trips": Text("Vehicle silent trips", "Trajets sans signal de véhicule"),
    "feed_down_trips": Text("Feed down trips", "Trajets sans flux utilisable"),
}


def missing_data_csv(
    answer: dict[str, Any],
    language: Language,
    *,
    group: Literal["day", "week"] = "day",
) -> str:
    if group == "week":
        rows = []
        for wk in answer["weeks"]:
            stops = wk["stops"] or {}
            trips = wk["trips"] or {}
            rows.append(
                {
                    "week_start": wk["week_start"],
                    "week_end": wk["week_end"],
                    "days_in_range": wk["days_in_range"],
                    "days_measured": wk["days_measured"],
                    "days_partial": wk["days_partial"],
                    "covered_hours": wk["covered_hours"],
                    "scheduled_hours": wk["scheduled_hours"],
                    "hours_coverage_share": wk["hours_coverage_share"],
                    "scheduled_stops": stops.get("scheduled"),
                    "observed_stops": stops.get("observed"),
                    "bus_silent_stops": stops.get("bus_silent"),
                    "feed_down_stops": stops.get("feed_down"),
                    "missing_stop_share": stops.get("missing_share"),
                    "bus_silent_stop_share": stops.get("bus_silent_share"),
                    "feed_down_stop_share": stops.get("feed_down_share"),
                    "scheduled_trips": trips.get("scheduled"),
                    "ran_trips": trips.get("ran"),
                    "bus_silent_trips": trips.get("bus_silent"),
                    "feed_down_trips": trips.get("feed_down"),
                }
            )
        return render_csv(_WEEK_CSV_COLUMNS, rows, language)

    rows = []
    for day in answer["days"]:
        stops = day["stops"] or {}
        trips = day["trips"] or {}
        rows.append(
            {
                "service_date": day["service_date"],
                "week_start": day["week_start"],
                "status": day["status"],
                "partial_day": day["partial_day"],
                "covered_hours": day["covered_hours"],
                "scheduled_hours": day["scheduled_hours"],
                "hours_coverage_share": day["hours_coverage_share"],
                "scheduled_stops": stops.get("scheduled"),
                "observed_stops": stops.get("observed"),
                "bus_silent_stops": stops.get("bus_silent"),
                "feed_down_stops": stops.get("feed_down"),
                "missing_stop_share": stops.get("missing_share"),
                "bus_silent_stop_share": stops.get("bus_silent_share"),
                "feed_down_stop_share": stops.get("feed_down_share"),
                "scheduled_trips": trips.get("scheduled"),
                "ran_trips": trips.get("ran"),
                "bus_silent_trips": trips.get("bus_silent"),
                "feed_down_trips": trips.get("feed_down"),
            }
        )
    return render_csv(_DAY_CSV_COLUMNS, rows, language)
