"""Objective per-day GPS position integrity diagnostics over clean vehicle positions."""

from __future__ import annotations

from contextlib import nullcontext
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from time import perf_counter
from typing import Any, Literal

import duckdb

from transit_engine.cancellation import check_query
from transit_engine.cities import public_declaration, service_query
from transit_engine.clean_manifest import VEHICLE_POSITIONS, source_date
from transit_engine.measures.model import Language, Text, render_csv
from transit_engine.rollups import (
    hydrate_day_gps_integrity,
    inspect_local_cold_manifest,
    load_validated_rollup,
)
from transit_engine.store import CITY, ProbeSession, Store
from transit_engine.vehicle_labels import load_vehicle_labels

GPS_INTEGRITY_METHOD_VERSION = "gps-integrity-v1"
MAX_DAYS = 400
NULL_ISLAND_EPSILON_DEG = 0.01
MIN_JUMP_DT_SECONDS = 5.0
MAX_JUMP_DT_SECONDS = 300.0
MIN_JUMP_METRES = 500.0
MAX_PLAUSIBLE_SPEED_KMH = 130.0
MAX_DAY_EXAMPLES = 10
MAX_RANGE_EXAMPLES = 25
_EARTH_RADIUS_M = 6_371_000.0


@dataclass(frozen=True)
class GpsAnomalyExample:
    service_date: str
    kind: Literal["null_island", "out_of_bounds", "teleport_jump"]
    vehicle_id: str
    route_id: str | None
    observed_at_utc: str
    latitude: float
    longitude: float
    prev_latitude: float | None = None
    prev_longitude: float | None = None
    distance_m: float | None = None
    elapsed_seconds: float | None = None
    implied_speed_kmh: float | None = None

    def as_dict(self) -> dict[str, Any]:
        base: dict[str, Any] = {
            "service_date": self.service_date,
            "kind": self.kind,
            "vehicle_id": self.vehicle_id,
            "route_id": self.route_id,
            "observed_at_utc": self.observed_at_utc,
            "latitude": round(self.latitude, 6),
            "longitude": round(self.longitude, 6),
        }
        if self.kind == "teleport_jump":
            base.update(
                {
                    "prev_latitude": (
                        round(self.prev_latitude, 6) if self.prev_latitude is not None else None
                    ),
                    "prev_longitude": (
                        round(self.prev_longitude, 6) if self.prev_longitude is not None else None
                    ),
                    "distance_m": (
                        round(self.distance_m, 1) if self.distance_m is not None else None
                    ),
                    "elapsed_seconds": (
                        round(self.elapsed_seconds, 1)
                        if self.elapsed_seconds is not None
                        else None
                    ),
                    "implied_speed_kmh": (
                        round(self.implied_speed_kmh, 1)
                        if self.implied_speed_kmh is not None
                        else None
                    ),
                }
            )
        return base


@dataclass(frozen=True)
class DayGpsIntegrity:
    service_date: str
    week_start: str
    total_positions: int
    with_coords: int
    missing_coords: int
    null_island: int
    out_of_bounds: int
    teleport_jumps: int
    flagged_positions: int
    affected_vehicles: int
    affected_routes: int
    flagged_vehicle_ids: tuple[str, ...]
    flagged_route_ids: tuple[str, ...]
    examples: tuple[GpsAnomalyExample, ...]


def _week_start(day: date) -> date:
    return day - timedelta(days=day.weekday())


def _share(numerator: int, denominator: int) -> float | None:
    return numerator / denominator if denominator > 0 else None


def _declared_bounds(overrides: dict[str, Any]) -> tuple[float, float, float, float] | None:
    raw = overrides.get("bounds")
    if isinstance(raw, list) and len(raw) == 4 and all(
        isinstance(item, (int, float)) and not isinstance(item, bool) for item in raw
    ):
        west, south, east, north = (float(item) for item in raw)
        if west < east and south < north:
            return (west, south, east, north)
    return None


def _has_vehicle_positions_feed(declaration: dict[str, Any]) -> bool:
    feeds = declaration.get("feeds") or ()
    return any(
        isinstance(feed, dict) and feed.get("family") == "vehicle_positions" for feed in feeds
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


def _bounds_cache_key(bounds: tuple[float, float, float, float] | None) -> str:
    return (
        f"{bounds[0]:.5f},{bounds[1]:.5f},{bounds[2]:.5f},{bounds[3]:.5f}"
        if bounds is not None
        else "none"
    )


def _gps_partial_key(
    city: str,
    day_iso: str,
    version: str,
    bounds: tuple[float, float, float, float] | None,
    receipt_sha: str,
) -> tuple[str, ...]:
    return (
        "day_gps_integrity_v1",
        city,
        day_iso,
        version,
        _bounds_cache_key(bounds),
        receipt_sha,
    )


def _try_load_day_gps_rollup(
    store: Store,
    conn: duckdb.DuckDBPyConnection | None,
    city: str,
    version: str,
    day: date,
    bounds: tuple[float, float, float, float] | None,
    receipt_sha: str | None,
) -> DayGpsIntegrity | None:
    rollup = load_validated_rollup(store, conn, city, version, day, receipt_sha)
    if rollup is None:
        return None
    return hydrate_day_gps_integrity(
        rollup,
        day=day,
        expected_method_version=GPS_INTEGRITY_METHOD_VERSION,
        expected_bounds=bounds,
    )


def compute_day_gps_integrity(
    conn: duckdb.DuckDBPyConnection,
    store: Store,
    city: str,
    version: str,
    day: date,
    bounds: tuple[float, float, float, float] | None,
    *,
    positions_path: str,
    receipt_sha: str | None = None,
    try_rollup: bool = True,
) -> DayGpsIntegrity:
    """Scan one day's vehicle_positions.parquet for impossible GPS coordinates and jumps."""
    day_iso = day.isoformat()

    def _compute() -> DayGpsIntegrity:
        check_query()
        if try_rollup:
            from_rollup = _try_load_day_gps_rollup(
                store,
                conn,
                city,
                version,
                day,
                bounds,
                receipt_sha,
            )
            if from_rollup is not None:
                return from_rollup
        has_bounds = bounds is not None
        west, south, east, north = bounds if bounds is not None else (-180.0, -90.0, 180.0, 90.0)
        oob_expr = (
            "(has_coords AND NOT is_null_island AND "
            "(longitude < ? OR longitude > ? OR latitude < ? OR latitude > ?))"
            if has_bounds
            else "false"
        )
        dist_sql = _haversine_sql("prev_lat", "prev_lon", "latitude", "longitude")
        pos_scan = store.scan(positions_path, city=city, version=version)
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
                {pos_scan.from_where}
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
        params: list[object] = [*pos_scan.params]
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
        flagged_vehicles = tuple(str(v) for v in (summary_row[6] or ())) if summary_row else ()
        flagged_routes = tuple(str(r) for r in (summary_row[7] or ())) if summary_row else ()
        flagged_positions = null_island + out_of_bounds + teleport_jumps

        examples: list[GpsAnomalyExample] = []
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
                examples.append(
                    GpsAnomalyExample(
                        service_date=day_iso,
                        kind=kind,
                        vehicle_id=str(row[1]),
                        route_id=str(row[2]) if row[2] is not None else None,
                        observed_at_utc=_format_epoch_us(row[3]),
                        latitude=float(row[4]),
                        longitude=float(row[5]),
                        prev_latitude=float(row[6]) if row[6] is not None else None,
                        prev_longitude=float(row[7]) if row[7] is not None else None,
                        distance_m=float(row[8]) if row[8] is not None else None,
                        elapsed_seconds=float(row[9]) if row[9] is not None else None,
                        implied_speed_kmh=float(row[10]) if row[10] is not None else None,
                    )
                )

        return DayGpsIntegrity(
            service_date=day_iso,
            week_start=_week_start(day).isoformat(),
            total_positions=total_positions,
            with_coords=with_coords,
            missing_coords=missing_coords,
            null_island=null_island,
            out_of_bounds=out_of_bounds,
            teleport_jumps=teleport_jumps,
            flagged_positions=flagged_positions,
            affected_vehicles=len(flagged_vehicles),
            affected_routes=len(flagged_routes),
            flagged_vehicle_ids=flagged_vehicles,
            flagged_route_ids=flagged_routes,
            examples=tuple(examples),
        )

    if store.partial_results is not None and receipt_sha is not None:
        key = _gps_partial_key(city, day_iso, version, bounds, receipt_sha)
        return store.partial_results.read_or_compute(key, _compute)
    return _compute()


def _probe_positions(
    store: Store,
    session: ProbeSession | duckdb.DuckDBPyConnection | None,
    city: str,
    version: str,
    day: date,
) -> tuple[str, str | None, str | None, dict[str, Any] | None, str | None]:
    inspection = store.inspect_day(session, city, day, (VEHICLE_POSITIONS,), version=version)
    if inspection.status != "present":
        return inspection.status, inspection.reason, None, inspection.manifest, None
    assert inspection.data_directory is not None
    return (
        "present",
        None,
        f"{inspection.data_directory}/{VEHICLE_POSITIONS}",
        inspection.manifest,
        inspection.manifest_sha256,
    )


def gps_integrity(store: Store, city: str, start: date, end: date) -> dict[str, Any]:
    """Compute daily, weekly, and example GPS integrity diagnostics for a city and date range."""
    started = perf_counter()
    if not CITY.fullmatch(city):
        raise ValueError("invalid city")
    if start > end:
        raise ValueError("provide an ordered service date range")
    if (end - start).days + 1 > MAX_DAYS:
        raise ValueError(f"the range must be at most {MAX_DAYS} days")
    declaration, overrides = public_declaration(city)
    version = str(store.cleaning_version)
    bounds = _declared_bounds(overrides)

    if not _has_vehicle_positions_feed(declaration):
        return {
            "city": city,
            "from": start.isoformat(),
            "to": end.isoformat(),
            "cleaning_version": version,
            "method_version": GPS_INTEGRITY_METHOD_VERSION,
            "state": "not_tracked",
            "bounds": list(bounds) if bounds is not None else None,
            "summary": None,
            "days": [],
            "weeks": [],
            "examples": [],
            "evidence": {
                "city": city,
                "start_date": start.isoformat(),
                "end_date": end.isoformat(),
                "cleaning_version": version,
                "method_version": GPS_INTEGRITY_METHOD_VERSION,
                "max_plausible_speed_kmh": MAX_PLAUSIBLE_SPEED_KMH,
                "min_jump_metres": MIN_JUMP_METRES,
                "days_pending": 0,
                "query_ms": round((perf_counter() - started) * 1000, 1),
            },
        }

    probed: list[
        tuple[
            date,
            str,
            str | None,
            str | None,
            dict[str, Any] | None,
            str | None,
            DayGpsIntegrity | None,
        ]
    ] = []
    with store.probe_session() as probe_session:
        for offset in range((end - start).days + 1):
            day = start + timedelta(days=offset)
            hydrated: DayGpsIntegrity | None = None
            cold_local = inspect_local_cold_manifest(
                store, city, day, version, (VEHICLE_POSITIONS,)
            )
            if cold_local is not None:
                cold_manifest, cold_sha = cold_local
                hydrated = _try_load_day_gps_rollup(
                    store, None, city, version, day, bounds, cold_sha
                )
                if hydrated is not None:
                    probed.append((day, "present", None, None, cold_manifest, cold_sha, hydrated))
                    continue

            status, reason, path, manifest, receipt_sha = _probe_positions(
                store, probe_session, city, version, day
            )
            if status == "present" and receipt_sha is not None:
                hydrated = _try_load_day_gps_rollup(
                    store,
                    probe_session.connection,
                    city,
                    version,
                    day,
                    bounds,
                    receipt_sha,
                )
                if hydrated is None and store.partial_results is not None:
                    cached = store.partial_results.get(
                        _gps_partial_key(city, day.isoformat(), version, bounds, receipt_sha)
                    )
                    if isinstance(cached, DayGpsIntegrity):
                        hydrated = cached
            probed.append((day, status, reason, path, manifest, receipt_sha, hydrated))

    days_out: list[dict[str, Any]] = []
    measured: list[DayGpsIntegrity] = []
    days_pending = 0
    days_not_measured = 0
    days_missing = 0
    latest_source_date = ""

    live_paths = [item[3] for item in probed if item[3] is not None and item[6] is None]
    query_ctx = service_query(store, city) if live_paths else nullcontext(None)
    with query_ctx as conn:
        if conn is not None:
            store.prepare_paths(conn, live_paths)
        for day, status, reason, path, manifest, receipt_sha, hydrated in probed:
            day_iso = day.isoformat()
            wk_iso = _week_start(day).isoformat()
            if manifest is None or (hydrated is None and path is None):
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
                        "total_positions": None,
                        "with_coords": None,
                        "missing_coords": None,
                        "null_island": None,
                        "out_of_bounds": None,
                        "teleport_jumps": None,
                        "flagged_positions": None,
                        "flagged_share": None,
                        "affected_vehicles": None,
                        "affected_routes": None,
                    }
                )
                continue

            if hydrated is not None:
                day_result = hydrated
            else:
                assert conn is not None and path is not None
                day_result = compute_day_gps_integrity(
                    conn,
                    store,
                    city,
                    version,
                    day,
                    bounds,
                    positions_path=path,
                    receipt_sha=receipt_sha,
                    try_rollup=False,
                )
            measured.append(day_result)
            updated = source_date(manifest)
            if updated and updated > latest_source_date:
                latest_source_date = updated
            days_out.append(
                {
                    "service_date": day_iso,
                    "week_start": wk_iso,
                    "status": "measured" if day_result.total_positions > 0 else "not_measured",
                    "reason": None if day_result.total_positions > 0 else "no_positions",
                    "total_positions": day_result.total_positions,
                    "with_coords": day_result.with_coords,
                    "missing_coords": day_result.missing_coords,
                    "null_island": day_result.null_island,
                    "out_of_bounds": day_result.out_of_bounds,
                    "teleport_jumps": day_result.teleport_jumps,
                    "flagged_positions": day_result.flagged_positions,
                    "flagged_share": _share(day_result.flagged_positions, day_result.with_coords),
                    "affected_vehicles": day_result.affected_vehicles,
                    "affected_routes": day_result.affected_routes,
                }
            )

    # Weekly rollups (Monday-start ISO weeks).
    by_week_days: dict[str, list[dict[str, Any]]] = {}
    by_week_measured: dict[str, list[DayGpsIntegrity]] = {}
    cursor = _week_start(start)
    last_week = _week_start(end)
    while cursor <= last_week:
        wk = cursor.isoformat()
        by_week_days[wk] = []
        by_week_measured[wk] = []
        cursor += timedelta(days=7)
    for row in days_out:
        by_week_days[row["week_start"]].append(row)
    for item in measured:
        by_week_measured[item.week_start].append(item)

    weeks_out: list[dict[str, Any]] = []
    for wk, wk_rows in by_week_days.items():
        wk_end = (date.fromisoformat(wk) + timedelta(days=6)).isoformat()
        wk_items = by_week_measured[wk]
        if not wk_items:
            weeks_out.append(
                {
                    "week_start": wk,
                    "week_end": wk_end,
                    "days_in_range": len(wk_rows),
                    "days_measured": 0,
                    "total_positions": None,
                    "with_coords": None,
                    "missing_coords": None,
                    "null_island": None,
                    "out_of_bounds": None,
                    "teleport_jumps": None,
                    "flagged_positions": None,
                    "flagged_share": None,
                    "affected_vehicles": None,
                    "affected_routes": None,
                }
            )
            continue
        wk_with_coords = sum(item.with_coords for item in wk_items)
        wk_flagged = sum(item.flagged_positions for item in wk_items)
        wk_vehicles = {v for item in wk_items for v in item.flagged_vehicle_ids}
        wk_routes = {r for item in wk_items for r in item.flagged_route_ids}
        weeks_out.append(
            {
                "week_start": wk,
                "week_end": wk_end,
                "days_in_range": len(wk_rows),
                "days_measured": len(wk_items),
                "total_positions": sum(item.total_positions for item in wk_items),
                "with_coords": wk_with_coords,
                "missing_coords": sum(item.missing_coords for item in wk_items),
                "null_island": sum(item.null_island for item in wk_items),
                "out_of_bounds": sum(item.out_of_bounds for item in wk_items),
                "teleport_jumps": sum(item.teleport_jumps for item in wk_items),
                "flagged_positions": wk_flagged,
                "flagged_share": _share(wk_flagged, wk_with_coords),
                "affected_vehicles": len(wk_vehicles),
                "affected_routes": len(wk_routes),
            }
        )

    total_positions = sum(item.total_positions for item in measured)
    total_with_coords = sum(item.with_coords for item in measured)
    total_flagged = sum(item.flagged_positions for item in measured)
    all_vehicles = {v for item in measured for v in item.flagged_vehicle_ids}
    all_routes = {r for item in measured for r in item.flagged_route_ids}

    kind_priority = {"teleport_jump": 0, "null_island": 1, "out_of_bounds": 2}
    all_examples = sorted(
        (example for item in measured for example in item.examples),
        key=lambda ex: (
            kind_priority[ex.kind],
            -(ex.implied_speed_kmh or 0.0),
            ex.service_date,
            ex.observed_at_utc,
        ),
    )[:MAX_RANGE_EXAMPLES]

    state = "measured" if measured and total_positions > 0 else "not_measured"
    summary_out = (
        {
            "days_in_range": len(days_out),
            "days_measured": len(measured),
            "days_not_measured": days_not_measured,
            "days_missing": days_missing,
            "total_positions": total_positions,
            "with_coords": total_with_coords,
            "missing_coords": sum(item.missing_coords for item in measured),
            "null_island": sum(item.null_island for item in measured),
            "out_of_bounds": sum(item.out_of_bounds for item in measured),
            "teleport_jumps": sum(item.teleport_jumps for item in measured),
            "flagged_positions": total_flagged,
            "flagged_share": _share(total_flagged, total_with_coords),
            "affected_vehicles": len(all_vehicles),
            "affected_routes": len(all_routes),
        }
        if measured
        else None
    )

    example_labels = (
        load_vehicle_labels(
            store,
            city,
            sorted({ex.service_date for ex in all_examples}),
            only_ids={ex.vehicle_id for ex in all_examples},
        )
        if all_examples
        else {}
    )
    examples_out = []
    for example in all_examples:
        entry = example.as_dict()
        if (label := example_labels.get(example.vehicle_id)) is not None:
            entry["vehicle_label"] = label
        examples_out.append(entry)

    return {
        "city": city,
        "from": start.isoformat(),
        "to": end.isoformat(),
        "cleaning_version": version,
        "method_version": GPS_INTEGRITY_METHOD_VERSION,
        "state": state,
        "bounds": list(bounds) if bounds is not None else None,
        "summary": summary_out,
        "days": days_out,
        "weeks": weeks_out,
        "examples": examples_out,
        "evidence": {
            "city": city,
            "start_date": start.isoformat(),
            "end_date": end.isoformat(),
            "cleaning_version": version,
            "method_version": GPS_INTEGRITY_METHOD_VERSION,
            "max_plausible_speed_kmh": MAX_PLAUSIBLE_SPEED_KMH,
            "min_jump_metres": MIN_JUMP_METRES,
            "days_pending": days_pending,
            **({"source_date": latest_source_date} if latest_source_date else {}),
            "query_ms": round((perf_counter() - started) * 1000, 1),
        },
    }


_DAY_CSV_COLUMNS: dict[str, Text] = {
    "service_date": Text("Service date", "Date de service"),
    "week_start": Text("Week starting", "Semaine du"),
    "status": Text("Status", "État"),
    "total_positions": Text("Total positions", "Positions totales"),
    "with_coords": Text("Positions with coordinates", "Positions avec coordonnées"),
    "missing_coords": Text("Positions without coordinates", "Positions sans coordonnées"),
    "null_island": Text("Null island (0, 0)", "Île nulle (0, 0)"),
    "out_of_bounds": Text("Outside service area", "Hors zone de service"),
    "teleport_jumps": Text("Implausible speed jumps", "Sauts de vitesse impossibles"),
    "flagged_positions": Text("Flagged positions", "Positions signalées"),
    "flagged_share": Text("Flagged share", "Part signalée"),
    "affected_vehicles": Text("Affected vehicles", "Véhicules touchés"),
    "affected_routes": Text("Affected lines", "Lignes touchées"),
}

_WEEK_CSV_COLUMNS: dict[str, Text] = {
    "week_start": Text("Week starting", "Semaine du"),
    "week_end": Text("Week ending", "Fin de semaine"),
    "days_in_range": Text("Days in range", "Jours dans la période"),
    "days_measured": Text("Measured days", "Jours mesurés"),
    "total_positions": Text("Total positions", "Positions totales"),
    "with_coords": Text("Positions with coordinates", "Positions avec coordonnées"),
    "missing_coords": Text("Positions without coordinates", "Positions sans coordonnées"),
    "null_island": Text("Null island (0, 0)", "Île nulle (0, 0)"),
    "out_of_bounds": Text("Outside service area", "Hors zone de service"),
    "teleport_jumps": Text("Implausible speed jumps", "Sauts de vitesse impossibles"),
    "flagged_positions": Text("Flagged positions", "Positions signalées"),
    "flagged_share": Text("Flagged share", "Part signalée"),
    "affected_vehicles": Text("Affected vehicles", "Véhicules touchés"),
    "affected_routes": Text("Affected lines", "Lignes touchées"),
}


def gps_integrity_csv(
    answer: dict[str, Any],
    language: Language,
    *,
    group: Literal["day", "week"] = "day",
) -> str:
    if group == "week":
        return render_csv(_WEEK_CSV_COLUMNS, answer["weeks"], language)
    return render_csv(_DAY_CSV_COLUMNS, answer["days"], language)
