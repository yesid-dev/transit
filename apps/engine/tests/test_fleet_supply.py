import asyncio
import json
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from test_engine import FRIDAY, THURSDAY, Trip, _build_store, http
from test_historical_measures import _write_table

from transit_engine.clean_manifest import FEED_POLLS, TRIP_DAYS, VEHICLE_POSITIONS
from transit_engine.fleet_supply import fleet_supply, fleet_supply_csv
from transit_engine.server import Engine
from transit_engine.store import Store

TORONTO = ZoneInfo("America/Toronto")


def _anchor(day: date) -> datetime:
    return datetime.combine(day, time(12), TORONTO).astimezone(UTC) - timedelta(hours=12)


def _write_fleet_fixtures(
    store: Store,
    day: date,
    *,
    poll_hours: tuple[int, ...],
    positions: list[tuple[object, ...]],
    trip_vehicles: dict[str, str] | None = None,
) -> None:
    anchor = _anchor(day)
    polls: list[tuple[object, ...]] = []
    for hour in poll_hours:
        for minute in range(60):
            ts = anchor + timedelta(hours=hour, minutes=minute)
            polls.append(("vehicle_positions", ts, ts - timedelta(seconds=15), "ok", 10))
    # Add boundary poll at end of last contiguous hour so coverage spans the full hour.
    if poll_hours:
        end_ts = anchor + timedelta(hours=max(poll_hours) + 1)
        polls.append(("vehicle_positions", end_ts, end_ts - timedelta(seconds=15), "ok", 10))

    with store.connect() as conn:
        # Ensure trip_days includes vehicle_id like real v12 clean days.
        trip_path = store.root + f"/stm/{day.isoformat()}/v12/{TRIP_DAYS}"
        existing = conn.execute(
            "SELECT trip_id, route_id, direction_id, state, state_reason, "
            "route_has_live_data, epoch(scheduled_start_utc) FROM read_parquet(?)",
            [trip_path],
        ).fetchall()
        mapping = trip_vehicles or {}
        _write_table(
            conn,
            store,
            day,
            TRIP_DAYS,
            "trip_id VARCHAR, route_id VARCHAR, direction_id INTEGER, state VARCHAR, "
            "state_reason VARCHAR, route_has_live_data BOOLEAN, scheduled_start_utc TIMESTAMPTZ, "
            "vehicle_id VARCHAR",
            [
                (
                    row[0],
                    row[1],
                    row[2],
                    row[3],
                    row[4],
                    row[5],
                    datetime.fromtimestamp(float(row[6]), UTC) if row[6] is not None else None,
                    mapping.get(str(row[0])),
                )
                for row in existing
            ],
        )
        _write_table(
            conn,
            store,
            day,
            FEED_POLLS,
            "feed VARCHAR, captured_at_utc TIMESTAMPTZ, feed_timestamp_utc TIMESTAMPTZ, "
            "result VARCHAR, entity_count BIGINT",
            polls,
        )
        _write_table(
            conn,
            store,
            day,
            VEHICLE_POSITIONS,
            "vehicle_id VARCHAR, captured_at_utc TIMESTAMPTZ, last_seen_at_utc TIMESTAMPTZ, "
            "readings BIGINT, trip_id VARCHAR, route_id VARCHAR",
            positions,
        )


def _trip(
    trip_id: str,
    line: str,
    state: str,
    offset_minutes: int,
    *,
    duration_minutes: int = 45,
    live: bool = True,
    reason: str | None = None,
) -> Trip:
    return Trip(
        trip_id,
        line,
        0,
        state,
        reason,
        live,
        (0,) if state == "ran" else (None,),
        offset_minutes,
        duration_minutes=duration_minutes,
    )


def test_fleet_supply_hourly_and_15min_with_capture_gap_gating(tmp_path: Path) -> None:
    day = THURSDAY
    anchor = _anchor(day)
    # _build_store starts trips at 07:00 local (+ offset_minutes).
    trips = (
        _trip("T1", "10", "ran", 0, duration_minutes=45),  # 07:00..07:45 (live)
        _trip("T2", "10", "ran", 10, duration_minutes=40),  # 07:10..07:50 (live)
        _trip("T3", "10", "cancelled", 15, duration_minutes=30),  # 07:15..07:45 (cancelled)
        _trip(
            "T_NOLIVE",
            "99",
            "not_measured",
            5,
            duration_minutes=45,
            live=False,
            reason="route_without_live_data",
        ),
        _trip("T4", "10", "missing", 60, duration_minutes=45),  # 08:00..08:45 (missing)
        _trip("T5", "10", "ran", 120, duration_minutes=45),  # 09:00..09:45 (live)
    )
    store = _build_store(tmp_path, 12, {day: trips})

    # Continuous polls during 07:00 and 09:00, intentional capture gap during 08:00!
    positions = [
        (
            "V1",
            anchor + timedelta(hours=7, minutes=0),
            anchor + timedelta(hours=7, minutes=45),
            45,
            "T1",
            "10",
        ),
        (
            "V2",
            anchor + timedelta(hours=7, minutes=10),
            anchor + timedelta(hours=7, minutes=50),
            40,
            "T2",
            "10",
        ),
        # V3 is out of service (trip_id=None) during 07:00
        (
            "V3",
            anchor + timedelta(hours=7, minutes=5),
            anchor + timedelta(hours=7, minutes=30),
            25,
            None,
            None,
        ),
        # V1 also runs T5 at 09:00
        (
            "V1",
            anchor + timedelta(hours=9, minutes=0),
            anchor + timedelta(hours=9, minutes=45),
            45,
            "T5",
            "10",
        ),
    ]
    _write_fleet_fixtures(store, day, poll_hours=(7, 9), positions=positions)

    answer = fleet_supply(store, "stm", day, step=60)
    assert answer["state"] == "measured"
    assert answer["evidence"]["days_pending"] == 0

    by_slot = {slot["slot"]: slot for slot in answer["slots"]}

    # Hour 07:00 is covered: 3 live scheduled, 1 no-live, 2 in service, 1 out of service.
    slot_7 = by_slot["07:00"]
    assert slot_7["state"] == "measured"
    assert slot_7["scheduled_trips_active"] == 3
    assert slot_7["scheduled_no_live_data"] == 1
    assert slot_7["vehicles_in_service"] == 2
    assert slot_7["vehicles_out_of_service"] == 1
    assert slot_7["supply_gap"] == -1
    assert slot_7["trips_cancelled_active"] == 1
    assert slot_7["trips_missing_active"] == 0

    # Hour 08:00 had a capture gap -> MUST be not_measured with null live counts (never fake 0!).
    slot_8 = by_slot["08:00"]
    assert slot_8["state"] == "not_measured"
    assert slot_8["scheduled_trips_active"] == 1
    assert slot_8["trips_missing_active"] == 1
    assert slot_8["vehicles_in_service"] is None
    assert slot_8["vehicles_out_of_service"] is None
    assert slot_8["supply_gap"] is None
    assert slot_8["supply_ratio"] is None

    # Hour 09:00 is covered: 1 scheduled, 1 in service, gap 0.
    slot_9 = by_slot["09:00"]
    assert slot_9["state"] == "measured"
    assert slot_9["scheduled_trips_active"] == 1
    assert slot_9["vehicles_in_service"] == 1
    assert slot_9["supply_gap"] == 0

    summary = answer["summary"]
    assert summary["scheduled_live_trips"] == 5
    assert summary["scheduled_no_live_data_trips"] == 1
    assert summary["trips_ran"] == 3
    assert summary["trips_cancelled"] == 1
    assert summary["trips_missing"] == 1
    assert summary["distinct_vehicles_in_service"] == 2
    assert summary["distinct_vehicles_out_of_service"] == 1
    assert summary["peak_scheduled_trips"] == 3
    assert summary["peak_scheduled_slot"] == "07:00"
    assert summary["peak_vehicles_in_service"] == 2
    assert summary["worst_deficit"] == -1
    assert summary["worst_deficit_slot"] == "07:00"
    assert summary["measured_slots"] == 2

    # 15-minute step splits 07:00 into 4 slots and preserves 08:00 capture gap.
    quarter = fleet_supply(store, "stm", day, step=15)
    assert quarter["state"] == "measured"
    q_slots = {slot["slot"]: slot for slot in quarter["slots"]}
    assert q_slots["07:15"]["vehicles_in_service"] == 2
    assert q_slots["07:15"]["scheduled_trips_active"] == 3
    assert q_slots["08:00"]["state"] == "not_measured"


def test_fleet_supply_marks_unstable_vehicle_ids_not_tracked(tmp_path: Path) -> None:
    day = THURSDAY
    anchor = _anchor(day)
    store = _build_store(tmp_path, 12, {day: (_trip("T1", "10", "ran", 0),)})
    # Every vehicle has only 1 reading -> fails MIN_STABLE_ID_READINGS.
    positions = [
        ("V1", anchor + timedelta(hours=7), anchor + timedelta(hours=7), 1, "T1", "10"),
    ]
    _write_fleet_fixtures(store, day, poll_hours=(7,), positions=positions)

    answer = fleet_supply(store, "stm", day)
    assert answer["state"] == "not_tracked"
    assert answer["reason"] == "unstable_vehicle_ids"
    assert answer["summary"] is None
    assert answer["evidence"]["days_pending"] == 0


def test_fleet_supply_missing_day_and_http_json_csv(tmp_path: Path) -> None:
    day = THURSDAY
    anchor = _anchor(day)
    store = _build_store(tmp_path, 12, {day: (_trip("T1", "10", "ran", 0),)})
    positions = [
        (
            "V1",
            anchor + timedelta(hours=7),
            anchor + timedelta(hours=7, minutes=40),
            40,
            "T1",
            "10",
        ),
    ]
    _write_fleet_fixtures(store, day, poll_hours=(7,), positions=positions)
    engine = Engine(store, concurrency=2, queue_size=4, queue_wait_ms=1000)

    # Missing day
    missing = fleet_supply(store, "stm", FRIDAY)
    assert missing["state"] == "not_measured"
    assert missing["evidence"]["days_pending"] == 1
    assert "Not measured" in fleet_supply_csv(missing, "en")

    # HTTP JSON
    status, headers, body = asyncio.run(http(engine, "/fleet-supply", f"city=stm&date={day}"))
    assert status == 200
    assert headers[b"x-transit-days-pending"] == b"0"
    payload = json.loads(body)
    assert payload["state"] == "measured"

    # HTTP CSV in French
    csv_status, csv_headers, csv_body = asyncio.run(
        http(engine, "/fleet-supply", f"city=stm&date={day}&step=60&format=csv&lang=fr")
    )
    assert csv_status == 200
    assert csv_headers[b"content-type"].startswith(b"text/csv")
    assert "Véhicules en service" in csv_body.decode("utf-8")

    # Validation
    bad_step, _, _ = asyncio.run(http(engine, "/fleet-supply", f"city=stm&date={day}&step=30"))
    assert bad_step == 400
    missing_date, _, _ = asyncio.run(http(engine, "/fleet-supply", "city=stm"))
    assert missing_date == 400
