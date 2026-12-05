"""Read and strictly validate daily rollups/v1 diagnostic summaries."""

from __future__ import annotations

import json
import math
from datetime import date, timedelta
from hashlib import sha256
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

import duckdb

from transit_engine.clean_manifest import parse_manifest
from transit_engine.store import CITY, COLD_MARKER, Store, parse_cold_marker

if TYPE_CHECKING:
    from transit_engine.coverage import DayCoverageSummary
    from transit_engine.gps_integrity import DayGpsIntegrity

ROLLUPS_PREFIX = "rollups/v1"
ROLLUP_SCHEMA_VERSION = 1


def rollup_path(store: Store, city: str, day: date, version: str) -> str:
    return f"{store.root.rstrip('/')}/{ROLLUPS_PREFIX}/{city}/{day.isoformat()}/v{version}.json"


def _is_nonneg_int(value: object) -> bool:
    return type(value) is int and value >= 0


def _is_finite_number(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _week_start_iso(day: date) -> str:
    return (day - timedelta(days=day.weekday())).isoformat()


def inspect_local_cold_manifest(
    store: Store,
    city: str,
    day: date,
    version: str,
    required_tables: tuple[str, ...],
) -> tuple[dict[str, Any], str] | None:
    """Validate a local cold day's manifest and .cold-r2 marker without touching R2."""
    if store.s3_endpoint is not None or not store.cold_r2_root or not CITY.fullmatch(city):
        return None
    day_dir = Path(store.root) / city / day.isoformat() / f"v{version}"
    try:
        manifest_bytes = (day_dir / "manifest.json").read_bytes()
        cold_raw = (day_dir / COLD_MARKER).read_bytes()
    except OSError:
        return None
    receipt_sha = sha256(manifest_bytes).hexdigest()
    if not parse_cold_marker(cold_raw, receipt_sha):
        return None
    parsed = parse_manifest(manifest_bytes, city, day.isoformat(), version)
    if parsed is None:
        return None
    manifest, identities = parsed
    if not identities or not all(table in identities for table in required_tables):
        return None
    return manifest, receipt_sha


def load_validated_rollup(
    store: Store,
    conn: duckdb.DuckDBPyConnection | None,
    city: str,
    version: str,
    day: date,
    receipt_sha: str | None,
) -> dict[str, Any] | None:
    """Read rollups/v1/{city}/{day}/v{version}.json and strictly verify its identity."""
    if receipt_sha is None or not CITY.fullmatch(city):
        return None
    raw = store.read_bytes(conn, rollup_path(store, city, day, version))
    if raw is None:
        return None
    try:
        payload = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(payload, dict):
        return None
    if (
        payload.get("schema_version") != ROLLUP_SCHEMA_VERSION
        or payload.get("provider") != city
        or payload.get("service_date") != day.isoformat()
        or payload.get("cleaning_version") != version
        or payload.get("manifest_sha256") != receipt_sha
    ):
        return None
    return payload


def _bounds_match(
    raw_bounds: object, expected_bounds: tuple[float, float, float, float] | None
) -> bool:
    if expected_bounds is None:
        return raw_bounds is None
    if not isinstance(raw_bounds, list) or len(raw_bounds) != 4:
        return False
    if not all(_is_finite_number(item) for item in raw_bounds):
        return False
    parsed = tuple(float(item) for item in raw_bounds)
    return parsed == expected_bounds


def hydrate_day_gps_integrity(
    rollup: dict[str, Any],
    *,
    day: date,
    expected_method_version: str,
    expected_bounds: tuple[float, float, float, float] | None,
) -> DayGpsIntegrity | None:
    """Validate and hydrate a DayGpsIntegrity record from a validated rollup payload."""
    from transit_engine.gps_integrity import DayGpsIntegrity, GpsAnomalyExample

    section = rollup.get("gps_integrity")
    if not isinstance(section, dict):
        return None
    if section.get("method_version") != expected_method_version:
        return None
    if not _bounds_match(section.get("bounds"), expected_bounds):
        return None
    week_start = _week_start_iso(day)
    if section.get("week_start") != week_start:
        return None

    int_fields = (
        "total_positions",
        "with_coords",
        "missing_coords",
        "null_island",
        "out_of_bounds",
        "teleport_jumps",
        "flagged_positions",
        "affected_vehicles",
        "affected_routes",
    )
    for field in int_fields:
        if not _is_nonneg_int(section.get(field)):
            return None

    total_positions: int = section["total_positions"]
    with_coords: int = section["with_coords"]
    missing_coords: int = section["missing_coords"]
    null_island: int = section["null_island"]
    out_of_bounds: int = section["out_of_bounds"]
    teleport_jumps: int = section["teleport_jumps"]
    flagged_positions: int = section["flagged_positions"]
    affected_vehicles: int = section["affected_vehicles"]
    affected_routes: int = section["affected_routes"]

    if with_coords + missing_coords != total_positions:
        return None
    if null_island + out_of_bounds + teleport_jumps != flagged_positions:
        return None

    raw_vehicles = section.get("flagged_vehicle_ids")
    raw_routes = section.get("flagged_route_ids")
    if (
        not isinstance(raw_vehicles, list)
        or not all(isinstance(v, str) for v in raw_vehicles)
        or len(raw_vehicles) != affected_vehicles
    ):
        return None
    if (
        not isinstance(raw_routes, list)
        or not all(isinstance(r, str) for r in raw_routes)
        or len(raw_routes) != affected_routes
    ):
        return None

    raw_examples = section.get("examples")
    if not isinstance(raw_examples, list):
        return None

    day_iso = day.isoformat()
    examples: list[GpsAnomalyExample] = []
    for item in raw_examples:
        if not isinstance(item, dict):
            return None
        kind = item.get("kind")
        if kind not in ("null_island", "out_of_bounds", "teleport_jump"):
            return None
        typed_kind: Literal["null_island", "out_of_bounds", "teleport_jump"] = kind
        if (
            item.get("service_date") != day_iso
            or not isinstance(item.get("vehicle_id"), str)
            or (item.get("route_id") is not None and not isinstance(item.get("route_id"), str))
            or not isinstance(item.get("observed_at_utc"), str)
            or not _is_finite_number(item.get("latitude"))
            or not _is_finite_number(item.get("longitude"))
        ):
            return None
        prev_lat = item.get("prev_latitude")
        prev_lon = item.get("prev_longitude")
        dist_m = item.get("distance_m")
        elapsed_s = item.get("elapsed_seconds")
        speed_kmh = item.get("implied_speed_kmh")
        for opt in (prev_lat, prev_lon, dist_m, elapsed_s, speed_kmh):
            if opt is not None and not _is_finite_number(opt):
                return None
        examples.append(
            GpsAnomalyExample(
                service_date=day_iso,
                kind=typed_kind,
                vehicle_id=item["vehicle_id"],
                route_id=item.get("route_id"),
                observed_at_utc=item["observed_at_utc"],
                latitude=float(item["latitude"]),
                longitude=float(item["longitude"]),
                prev_latitude=float(prev_lat) if prev_lat is not None else None,
                prev_longitude=float(prev_lon) if prev_lon is not None else None,
                distance_m=float(dist_m) if dist_m is not None else None,
                elapsed_seconds=float(elapsed_s) if elapsed_s is not None else None,
                implied_speed_kmh=float(speed_kmh) if speed_kmh is not None else None,
            )
        )

    return DayGpsIntegrity(
        service_date=day_iso,
        week_start=week_start,
        total_positions=total_positions,
        with_coords=with_coords,
        missing_coords=missing_coords,
        null_island=null_island,
        out_of_bounds=out_of_bounds,
        teleport_jumps=teleport_jumps,
        flagged_positions=flagged_positions,
        affected_vehicles=affected_vehicles,
        affected_routes=affected_routes,
        flagged_vehicle_ids=tuple(raw_vehicles),
        flagged_route_ids=tuple(raw_routes),
        examples=tuple(examples),
    )


def hydrate_day_coverage(
    rollup: dict[str, Any],
    *,
    day: date,
    expected_method_version: str,
) -> DayCoverageSummary | None:
    """Validate and hydrate a DayCoverageSummary record from a validated rollup payload."""
    from transit_engine.coverage import DayCoverageSummary

    section = rollup.get("missing_data")
    if not isinstance(section, dict):
        return None
    if section.get("method_version") != expected_method_version:
        return None
    week_start = _week_start_iso(day)
    if section.get("week_start") != week_start:
        return None

    int_fields = (
        "scheduled_hours",
        "covered_hours",
        "scheduled_stops",
        "observed_stops",
        "bus_silent_stops",
        "feed_down_stops",
        "scheduled_trips",
        "ran_trips",
        "missing_trips",
        "unconfirmed_trips",
        "feed_down_trips",
        "usable_polls",
        "empty_polls",
        "error_polls",
        "stale_or_duplicate_polls",
    )
    for field in int_fields:
        if not _is_nonneg_int(section.get(field)):
            return None

    partial_day = section.get("partial_day")
    if type(partial_day) is not bool:
        return None

    raw_share = section.get("hours_coverage_share")
    if raw_share is not None and not _is_finite_number(raw_share):
        return None
    hours_share = float(raw_share) if raw_share is not None else None

    raw_missing_hours = section.get("missing_hours")
    if not isinstance(raw_missing_hours, list) or not all(
        type(hour) is int and 0 <= hour < 24 for hour in raw_missing_hours
    ):
        return None

    raw_gap = section.get("largest_gap_seconds")
    if raw_gap is not None and not _is_nonneg_int(raw_gap):
        return None
    largest_gap_seconds: int | None = raw_gap

    return DayCoverageSummary(
        service_date=day.isoformat(),
        week_start=week_start,
        scheduled_hours=section["scheduled_hours"],
        covered_hours=section["covered_hours"],
        hours_coverage_share=hours_share,
        partial_day=partial_day,
        missing_hours=tuple(raw_missing_hours),
        scheduled_stops=section["scheduled_stops"],
        observed_stops=section["observed_stops"],
        bus_silent_stops=section["bus_silent_stops"],
        feed_down_stops=section["feed_down_stops"],
        scheduled_trips=section["scheduled_trips"],
        ran_trips=section["ran_trips"],
        missing_trips=section["missing_trips"],
        unconfirmed_trips=section["unconfirmed_trips"],
        feed_down_trips=section["feed_down_trips"],
        usable_polls=section["usable_polls"],
        empty_polls=section["empty_polls"],
        error_polls=section["error_polls"],
        stale_or_duplicate_polls=section["stale_or_duplicate_polls"],
        largest_gap_seconds=largest_gap_seconds,
    )
