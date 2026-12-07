import asyncio
import csv
import io
import json
from dataclasses import replace
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from test_engine import THURSDAY, Trip, _build_store, http
from test_historical_measures import _write_table

from transit_engine.answer_contract import GpsIntegrityAnswer, violations
from transit_engine.clean_manifest import VEHICLE_POSITIONS
from transit_engine.gps_integrity import gps_integrity, gps_integrity_csv
from transit_engine.measures import methods
from transit_engine.partials import PartialResults
from transit_engine.server import Engine
from transit_engine.store import Store

TORONTO = ZoneInfo("America/Toronto")


def _anchor(day: date) -> datetime:
    return datetime.combine(day, time(12), TORONTO).astimezone(UTC) - timedelta(hours=12)


def _write_positions(
    store: Store,
    day: date,
    rows: list[tuple[object, ...]],
) -> None:
    with store.connect() as conn:
        _write_table(
            conn,
            store,
            day,
            VEHICLE_POSITIONS,
            "vehicle_id VARCHAR, route_id VARCHAR, observed_at_utc TIMESTAMPTZ, "
            "captured_at_utc TIMESTAMPTZ, last_seen_at_utc TIMESTAMPTZ, readings BIGINT, "
            "latitude DOUBLE, longitude DOUBLE",
            rows,
        )


def test_gps_integrity_flags_null_island_out_of_bounds_and_teleport_jumps(
    tmp_path: Path,
) -> None:
    day = THURSDAY
    anchor = _anchor(day)
    t0 = anchor + timedelta(hours=8)
    trips = (Trip("T1", "10", 0, "ran", None, True, (0, 30), 60),)
    store = replace(_build_store(tmp_path, 13, {day: trips}), partial_results=PartialResults())

    # STM bounds from stm.yaml: [-74.1, 45.25, -73.2, 45.75].
    t60 = t0 + timedelta(seconds=60)
    t90 = t0 + timedelta(seconds=90)
    t30 = t0 + timedelta(seconds=30)
    t600 = t0 + timedelta(seconds=600)
    positions: list[tuple[object, ...]] = [
        # Normal Montreal trajectory (~25 km/h over 60s -> ~417 m)
        ("V1", "10", t0, t0, t0, 1, 45.5017, -73.5673),
        ("V1", "10", t60, t60, t60, 1, 45.5050, -73.5673),
        # Teleport jump: ~5.5 km in 30 s (~660 km/h) on V1
        ("V1", "10", t90, t90, t90, 1, 45.5550, -73.5673),
        # Null island (0, 0) on V2
        ("V2", "24", t0, t0, t0, 1, 0.0, 0.0),
        # Outside declared STM bounds (Ottawa coordinates!) on V2
        ("V2", "24", t30, t30, t30, 1, 45.4215, -75.6972),
        # Missing coordinates on V3 (counted separately, NOT flagged as impossible GPS)
        ("V3", "80", t0, t0, t0, 1, None, None),
        # Long gap (>300s) between two valid Montreal points should NOT flag as teleport
        ("V4", "80", t0, t0, t0, 1, 45.4500, -73.6000),
        ("V4", "80", t600, t600, t600, 1, 45.5500, -73.5500),
    ]
    _write_positions(store, day, positions)

    answer = gps_integrity(store, "stm", day, day)
    assert violations(GpsIntegrityAnswer, answer) == []
    assert answer["state"] == "measured"
    assert answer["method_version"] == "gps-integrity-v1"
    assert answer["bounds"] == [-74.1, 45.25, -73.2, 45.75]

    summary = answer["summary"]
    assert summary["total_positions"] == 8
    assert summary["with_coords"] == 7
    assert summary["missing_coords"] == 1
    assert summary["null_island"] == 1
    assert summary["out_of_bounds"] == 1
    assert summary["teleport_jumps"] == 1
    assert summary["flagged_positions"] == 3
    assert summary["affected_vehicles"] == 2  # V1, V2
    assert summary["affected_routes"] == 2  # 10, 24

    kinds = [ex["kind"] for ex in answer["examples"]]
    assert kinds == ["teleport_jump", "null_island", "out_of_bounds"]
    jump = answer["examples"][0]
    assert jump["vehicle_id"] == "V1"
    assert jump["route_id"] == "10"
    assert jump["distance_m"] > 5000
    assert jump["implied_speed_kmh"] > 500

    # Cached read via PartialResults returns identical summary.
    cached = gps_integrity(store, "stm", day, day)
    assert cached["summary"] == summary


def test_gps_integrity_http_endpoint_weekly_csv_and_catalog(tmp_path: Path) -> None:
    next_monday = THURSDAY + timedelta(days=4)
    trips = (Trip("T1", "10", 0, "ran", None, True, (0, 30), 60),)
    store = _build_store(tmp_path, 13, {THURSDAY: trips, next_monday: trips})
    t0 = _anchor(THURSDAY) + timedelta(hours=8)
    t1 = _anchor(next_monday) + timedelta(hours=8)
    _write_positions(store, THURSDAY, [("V1", "10", t0, t0, t0, 1, 0.0, 0.0)])
    _write_positions(store, next_monday, [("V2", "24", t1, t1, t1, 1, 45.5017, -73.5673)])

    engine = Engine(store, concurrency=1, queue_size=4, queue_wait_ms=1000)
    status, headers, body = asyncio.run(
        http(
            engine,
            "/gps-integrity",
            f"city=stm&from={THURSDAY.isoformat()}&to={next_monday.isoformat()}",
        )
    )
    assert status == 200
    assert headers[b"content-type"] == b"application/json"
    payload = json.loads(body)
    assert len(payload["weeks"]) == 2
    assert payload["weeks"][0]["null_island"] == 1
    assert payload["weeks"][1]["flagged_positions"] == 0

    csv_status, csv_headers, csv_body = asyncio.run(
        http(
            engine,
            "/gps-integrity",
            f"city=stm&from={THURSDAY.isoformat()}&to={next_monday.isoformat()}"
            "&group=week&format=csv&lang=fr",
        )
    )
    assert csv_status == 200
    assert csv_headers[b"content-type"] == b"text/csv; charset=utf-8"
    rows = list(csv.reader(io.StringIO(csv_body.decode("utf-8"))))
    assert rows[0][0] == "Semaine du"
    assert len(rows) == 3

    day_csv = list(csv.reader(io.StringIO(gps_integrity_csv(payload, "en", group="day"))))
    assert day_csv[0][0] == "Service date"
    assert len(day_csv) == 1 + (next_monday - THURSDAY).days + 1

    assert any(entry["id"] == "gps_integrity" for entry in methods())
