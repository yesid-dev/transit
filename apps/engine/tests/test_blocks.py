import asyncio
import json
from datetime import UTC, date, datetime
from pathlib import Path

from test_engine import FRIDAY, THURSDAY, Trip, _build_store, http
from test_historical_measures import _write_table

from transit_engine.answer_contract import BlockShiftsAnswer, violations
from transit_engine.blocks import block_shifts, block_shifts_csv
from transit_engine.clean_manifest import TRIP_DAYS
from transit_engine.server import Engine
from transit_engine.store import Store


def _trip(
    trip_id: str,
    line: str,
    direction: int,
    state: str,
    offset_minutes: int,
    *,
    duration_minutes: int = 30,
    delays: tuple[int | None, ...] = (60, 180),
) -> Trip:
    return Trip(
        trip_id,
        line,
        direction,
        state,
        None,
        True,
        delays if state == "ran" else (None,),
        offset_minutes,
        duration_minutes=duration_minutes,
    )


def _rewrite_trip_days(
    store: Store,
    day: date,
    *,
    version: int,
    vehicles: dict[str, str | None],
    blocks: dict[str, str | None] | None,
) -> None:
    path = store.root + f"/stm/{day.isoformat()}/v{version}/{TRIP_DAYS}"
    with store.connect() as conn:
        existing = conn.execute(
            "SELECT trip_id, route_id, direction_id, state, state_reason, "
            "route_has_live_data, epoch(scheduled_start_utc) FROM read_parquet(?)",
            [path],
        ).fetchall()
        cols = (
            "trip_id VARCHAR, route_id VARCHAR, direction_id INTEGER, state VARCHAR, "
            "state_reason VARCHAR, route_has_live_data BOOLEAN, scheduled_start_utc TIMESTAMPTZ, "
            "vehicle_id VARCHAR"
        )
        if blocks is not None:
            cols += ", block_id VARCHAR"
        rows = []
        for row in existing:
            tid = str(row[0])
            ts = datetime.fromtimestamp(float(row[6]), UTC) if row[6] is not None else None
            base: tuple[object, ...] = (
                tid,
                row[1],
                row[2],
                row[3],
                row[4],
                row[5],
                ts,
                vehicles.get(tid),
            )
            if blocks is not None:
                base = (*base, blocks.get(tid))
            rows.append(base)
        _write_table(conn, store, day, TRIP_DAYS, cols, rows)


def test_blocks_v13_swap_graph_layovers_delays_and_line_candidates(tmp_path: Path) -> None:
    day = THURSDAY
    trips = (
        _trip("T1", "88", 0, "ran", 0, duration_minutes=30, delays=(30, 240)),  # 07:00..07:30
        _trip("T2", "11", 1, "ran", 40, duration_minutes=20, delays=(210, 420)),  # 07:40..08:00
        _trip("T3", "11", 0, "cancelled", 70, duration_minutes=20),  # 08:10..08:30
        _trip("T4", "88", 1, "ran", 100, duration_minutes=30, delays=(0, 60)),  # 08:40..09:10
        _trip("T5", "55", 0, "ran", 140, duration_minutes=25, delays=(0, 0)),  # 09:20..09:45
        _trip("T_OTHER", "99", 0, "ran", 0, duration_minutes=30),
    )
    store = _build_store(tmp_path, 13, {day: trips})
    _rewrite_trip_days(
        store,
        day,
        version=13,
        vehicles={
            "T1": "V100",
            "T2": "V100",
            "T3": None,
            "T4": "V200",  # Swap onto BLK-1!
            "T5": "V200",  # V200 also works BLK-2!
            "T_OTHER": "V999",
        },
        blocks={
            "T1": "BLK-1",
            "T2": "BLK-1",
            "T3": "BLK-1",
            "T4": "BLK-1",
            "T5": "BLK-2",
            "T_OTHER": "BLK-9",
        },
    )

    answer = block_shifts(store, "stm", day, block="BLK-1")
    assert violations(BlockShiftsAnswer, answer) == []
    assert answer["state"] == "measured"
    assert answer["block_tracking"] == "published"
    assert answer["summary"]["block_count"] == 2
    assert answer["summary"]["vehicle_count"] == 2
    assert answer["summary"]["swap_count"] == 1
    assert answer["summary"]["cancelled_count"] == 1
    assert answer["summary"]["routes_touched"] == ["11", "55", "88"]
    assert [row["trip_id"] for row in answer["trips"]] == ["T1", "T2", "T3", "T4", "T5"]

    by_id = {row["trip_id"]: row for row in answer["trips"]}
    assert by_id["T1"]["scheduled_layover_seconds"] is None
    assert by_id["T2"]["scheduled_layover_seconds"] == 600  # 07:30 -> 07:40
    assert by_id["T2"]["first_delay_seconds"] == 210
    assert by_id["T2"]["last_delay_seconds"] == 420
    assert by_id["T4"]["swapped_from_vehicle"] == "V100"
    assert by_id["T5"]["swapped_from_vehicle"] is None

    # Line lookup lists blocks working route 88.
    line_answer = block_shifts(store, "stm", day, line="88")
    assert violations(BlockShiftsAnswer, line_answer) == []
    assert line_answer["state"] == "measured"
    assert [c["id"] for c in line_answer["candidates"]] == ["BLK-1"]
    assert line_answer["candidates"][0]["kind"] == "block"
    assert line_answer["candidates"][0]["cancelled_count"] == 1

    # Vehicle lookup computes layovers across blocks for V200 (09:10 -> 09:20 = 600s).
    veh_answer = block_shifts(store, "stm", day, vehicle="V200")
    assert violations(BlockShiftsAnswer, veh_answer) == []
    veh_by_id = {row["trip_id"]: row for row in veh_answer["trips"]}
    assert veh_by_id["T5"]["scheduled_layover_seconds"] == 600
    assert veh_by_id["T4"]["swapped_from_vehicle"] == "V100"


def test_blocks_v13_not_published_and_v12_fallback(tmp_path: Path) -> None:
    day = THURSDAY
    trips = (
        _trip("T1", "88", 0, "ran", 0, duration_minutes=30),
        _trip("T2", "88", 1, "ran", 40, duration_minutes=30),
    )

    # v13 store where agency omits block_id (all NULL).
    v13_dir = tmp_path / "v13"
    v13_store = _build_store(v13_dir, 13, {day: trips})
    _rewrite_trip_days(
        v13_store,
        day,
        version=13,
        vehicles={"T1": "V100", "T2": "V100"},
        blocks={"T1": None, "T2": None},
    )
    blk_res = block_shifts(v13_store, "stm", day, block="BLK-1")
    assert blk_res["state"] == "not_published"
    assert blk_res["block_tracking"] == "not_published"
    assert blk_res["reason"] == "blocks_not_published"

    veh_res = block_shifts(v13_store, "stm", day, vehicle="V100")
    assert veh_res["state"] == "measured"
    assert veh_res["block_tracking"] == "not_published"
    assert [t["trip_id"] for t in veh_res["trips"]] == ["T1", "T2"]

    # v12 store without block_id column at all.
    v12_dir = tmp_path / "v12"
    v12_store = _build_store(v12_dir, 12, {day: trips})
    _rewrite_trip_days(
        v12_store,
        day,
        version=12,
        vehicles={"T1": "V100", "T2": "V100"},
        blocks=None,
    )
    v12_blk = block_shifts(v12_store, "stm", day, block="BLK-1")
    assert v12_blk["state"] == "not_tracked"
    assert v12_blk["block_tracking"] == "not_tracked"
    assert v12_blk["reason"] == "requires_v13"

    v12_veh = block_shifts(v12_store, "stm", day, vehicle="V100")
    assert v12_veh["state"] == "measured"
    assert v12_veh["block_tracking"] == "not_tracked"
    assert len(v12_veh["trips"]) == 2

    v12_line = block_shifts(v12_store, "stm", day, line="88")
    assert v12_line["candidates"][0]["kind"] == "vehicle"
    assert v12_line["candidates"][0]["id"] == "V100"


def test_blocks_http_json_csv_and_validation(tmp_path: Path) -> None:
    day = THURSDAY
    store = _build_store(tmp_path, 13, {day: (_trip("T1", "88", 0, "ran", 0),)})
    _rewrite_trip_days(
        store, day, version=13, vehicles={"T1": "V100"}, blocks={"T1": "BLK-1"}
    )
    engine = Engine(store, concurrency=2, queue_size=4, queue_wait_ms=1000)

    status, headers, body = asyncio.run(
        http(engine, "/blocks", f"city=stm&date={day}&block=BLK-1")
    )
    assert status == 200
    assert headers[b"x-transit-days-pending"] == b"0"
    assert json.loads(body)["state"] == "measured"

    csv_status, csv_headers, csv_body = asyncio.run(
        http(engine, "/blocks", f"city=stm&date={day}&block=BLK-1&format=csv&lang=fr")
    )
    assert csv_status == 200
    assert csv_headers[b"content-type"].startswith(b"text/csv")
    assert "Changement de véhicule" in csv_body.decode("utf-8")

    missing = block_shifts(store, "stm", FRIDAY, block="BLK-1")
    assert missing["state"] == "not_measured"
    assert missing["evidence"]["days_pending"] == 1
    assert "Date de service pas encore construite" in block_shifts_csv(missing, "fr")

    # Reject missing or multiple selectors.
    no_sel, _, _ = asyncio.run(http(engine, "/blocks", f"city=stm&date={day}"))
    assert no_sel == 400
    two_sel, _, _ = asyncio.run(
        http(engine, "/blocks", f"city=stm&date={day}&block=BLK-1&vehicle=V100")
    )
    assert two_sel == 400


def test_blocks_per_line_fallback_and_hop_truncation(tmp_path: Path) -> None:
    day = THURSDAY
    # Chain of 6 alternating block-vehicle hops exceeds MAX_BFS_HOPS (4), plus unblocked line 77.
    trips = (
        _trip("H1", "10", 0, "ran", 0),
        _trip("H2", "10", 0, "ran", 30),
        _trip("H3", "10", 0, "ran", 60),
        _trip("H4", "10", 0, "ran", 90),
        _trip("H5", "10", 0, "ran", 120),
        _trip("H6", "10", 0, "ran", 150),
        _trip("U1", "77", 0, "ran", 0),
    )
    store = _build_store(tmp_path, 13, {day: trips})
    _rewrite_trip_days(
        store,
        day,
        version=13,
        vehicles={
            "H1": "V1",
            "H2": "V1",
            "H3": "V2",
            "H4": "V2",
            "H5": "V3",
            "H6": "V3",
            "U1": "V77",
        },
        blocks={
            "H1": "B1",
            "H2": "B2",
            "H3": "B2",
            "H4": "B3",
            "H5": "B3",
            "H6": "B4",
            "U1": None,  # Line 77 has no block_id even though other lines do.
        },
    )
    # Depth 0: B1 -> 1: V1 -> 2: B2 -> 3: V2 -> 4: B3 (has unvisited neighbor V3 -> truncated!)
    hop_answer = block_shifts(store, "stm", day, block="B1")
    assert hop_answer["state"] == "measured"
    assert hop_answer["summary"]["graph_truncated"] is True

    # Per-line fallback: line 77 falls back to vehicle candidates with block_tracking=not_published.
    unblocked_line = block_shifts(store, "stm", day, line="77")
    assert unblocked_line["state"] == "measured"
    assert unblocked_line["block_tracking"] == "not_published"
    assert unblocked_line["candidates"][0]["kind"] == "vehicle"
    assert unblocked_line["candidates"][0]["id"] == "V77"
