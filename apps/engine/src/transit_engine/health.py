"""Report which clean tables exist for each requested service day."""

from datetime import date, timedelta
from typing import Any

import duckdb

from transit_engine.clean_manifest import (
    ALERTS,
    FEED_POLLS,
    PREDICTION_SAMPLES,
    SCHEDULED_STOP_TIMES,
    SEGMENT_RUNS,
    STOP_EVENTS,
    TRIP_DAYS,
    VEHICLE_POSITIONS,
    source_date,
)
from transit_engine.store import CITY, ProbeSession, Store

MAX_DAYS = 400
TABLES = (
    ("stop_events", STOP_EVENTS),
    ("trip_days", TRIP_DAYS),
    ("scheduled_stop_times", SCHEDULED_STOP_TIMES),
    ("vehicle_positions", VEHICLE_POSITIONS),
    ("feed_polls", FEED_POLLS),
    ("alerts", ALERTS),
    ("prediction_samples", PREDICTION_SAMPLES),
    ("segment_runs", SEGMENT_RUNS),
)


def data_health(store: Store, city: str, start: date, end: date) -> dict[str, Any]:
    """Describe each day's manifest and table files without reading Parquet contents."""
    if not CITY.fullmatch(city):
        raise ValueError("invalid city")
    if start > end:
        raise ValueError("provide an ordered service date range")
    if (end - start).days + 1 > MAX_DAYS:
        raise ValueError(f"the range must be at most {MAX_DAYS} days")
    version = str(store.cleaning_version)
    with store.probe_session() as probe_session:
        days = [
            _day(store, probe_session, city, version, start + timedelta(days=offset))
            for offset in range((end - start).days + 1)
        ]
    return {
        "city": city,
        "from": start.isoformat(),
        "to": end.isoformat(),
        "cleaning_version": version,
        "days": days,
    }


def _day(
    store: Store,
    session: ProbeSession | duckdb.DuckDBPyConnection | None,
    city: str,
    version: str,
    day: date,
) -> dict[str, Any]:
    inspection = store.inspect_day(
        session, city, day, tuple(name for _, name in TABLES), version=version
    )
    missing = {
        "service_date": day.isoformat(),
        "status": "missing",
        "cleaning_version": version,
        "built_at_utc": None,
        "tables": {key: {"status": "missing"} for key, _ in TABLES},
    }
    if inspection.status == "missing":
        return {**missing, "reason": inspection.reason}
    assert inspection.manifest is not None
    manifest = inspection.manifest
    if inspection.status == "not_measured":
        return {
            "service_date": day.isoformat(),
            "status": "not_measured",
            "reason": inspection.reason,
            "cleaning_version": version,
            "built_at_utc": manifest["built_at_utc"],
            "tables": {key: {"status": "not_measured"} for key, _ in TABLES},
        }
    assert inspection.identities is not None and inspection.table_sizes is not None
    identities = inspection.identities
    table_sizes = inspection.table_sizes
    files = manifest["files"]
    tables: dict[str, Any] = {}
    complete = True
    for key, name in TABLES:
        if name not in identities:
            if name == ALERTS and manifest.get("alerts") == "not_tracked":
                tables[key] = {"status": "not_tracked"}
            else:
                tables[key] = {"status": "missing"}
            continue
        size = table_sizes.get(name)
        if size == identities[name][1]:
            tables[key] = {"status": "present", "rows": files[name]["rows"]}
        elif size is None:
            tables[key] = {"status": "missing", "reason": "file_missing"}
            complete = False
        else:
            tables[key] = {"status": "missing", "reason": "size_mismatch"}
            complete = False
    updated = source_date(manifest)
    return {
        "service_date": day.isoformat(),
        "status": "present" if complete else "incomplete",
        "cleaning_version": version,
        "built_at_utc": manifest["built_at_utc"],
        "tables": tables,
        **({"source_date": updated} if complete and updated else {}),
    }
