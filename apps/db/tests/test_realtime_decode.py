from datetime import UTC, datetime, timedelta

import pytest
from google.transit.gtfs_realtime_pb2 import FeedMessage, VehiclePosition

from transit_ops.core.models import ProviderBoundsConfig
from transit_ops.gtfs.vehicle_instance_rule import SANITY_DELAY_SECONDS
from transit_ops.realtime_decode import (
    RECORD_POLICY,
    DecodePolicy,
    StopCallIndex,
    bounded_delay,
    bounded_predicted_second,
    decode_trip_updates,
    decode_vehicle_positions,
    plausible_source_second,
    resolve_stop_call,
    source_second,
    valid_direction_id,
)

CAPTURED = datetime(2026, 12, 5, 17, 0, 10, tzinfo=UTC)
HEADER = CAPTURED - timedelta(seconds=10)
BROKEN_CLOCK = 11_199_232


@pytest.mark.parametrize(
    ("value", "expected"),
    [(0, 0), (1, 1), (None, None), (-1, None), (2, None), (3, None), (12, None)],
)
def test_valid_direction_id_accepts_only_gtfs_values(value, expected):
    assert valid_direction_id(value) == expected


@pytest.mark.parametrize(
    ("delay", "expected"),
    [
        (None, None),
        (0, 0),
        (SANITY_DELAY_SECONDS, SANITY_DELAY_SECONDS),
        (-SANITY_DELAY_SECONDS, -SANITY_DELAY_SECONDS),
        (SANITY_DELAY_SECONDS + 1, None),
        (-(SANITY_DELAY_SECONDS + 1), None),
    ],
)
def test_bounded_delay_enforces_sanity_limit(delay, expected):
    assert bounded_delay(delay) == expected


@pytest.mark.parametrize(
    ("time", "delay", "scheduled", "expected"),
    [
        (100_000, None, 100_000, 100_000),
        (100_000 + SANITY_DELAY_SECONDS, None, 100_000, 100_000 + SANITY_DELAY_SECONDS),
        (100_000 - SANITY_DELAY_SECONDS, None, 100_000, 100_000 - SANITY_DELAY_SECONDS),
        (100_000 + SANITY_DELAY_SECONDS + 1, None, 100_000, None),
        (100_000 - SANITY_DELAY_SECONDS - 1, None, 100_000, None),
        # Explicit out-of-bounds time must not silently fall back to delay.
        (100_000 + SANITY_DELAY_SECONDS + 60, 30, 100_000, None),
        # Without a scheduled instant (added trip), positive time passes through.
        (100_500, None, None, 100_500),
        (None, 120, None, None),
        # Delay-only prediction against scheduled instant.
        (None, 120, 100_000, 100_120),
        (None, -SANITY_DELAY_SECONDS, 100_000, 100_000 - SANITY_DELAY_SECONDS),
        (None, SANITY_DELAY_SECONDS + 1, 100_000, None),
        (None, -(SANITY_DELAY_SECONDS + 1), 100_000, None),
        (0, 45, 100_000, 100_045),
        (None, None, 100_000, None),
    ],
)
def test_bounded_predicted_second_bounds_both_time_and_delay(time, delay, scheduled, expected):
    assert bounded_predicted_second(time, delay, scheduled) == expected


def test_source_clock_plausibility_and_clamping():
    captured = int(CAPTURED.timestamp())
    assert plausible_source_second(captured - 60, captured)
    assert not plausible_source_second(0, captured)
    assert not plausible_source_second(BROKEN_CLOCK, captured)
    assert source_second(captured - 30, 7, captured) == captured - 30
    assert source_second(captured + 30, 7, captured) == captured
    assert source_second(BROKEN_CLOCK, 7, captured) == 7


@pytest.mark.parametrize(
    ("sequence", "stop_id", "expected_call", "expected_reason"),
    [
        # Exact matches, including a repeated loop stop disambiguated by sequence.
        (10, "loop", (10, "loop"), "call"),
        (40, "loop", (40, "loop"), "call"),
        (20, "mid", (20, "mid"), "call"),
        # Single field supplied.
        (20, None, (20, "mid"), "call"),
        (99, None, None, "no_schedule"),
        (None, "mid", (20, "mid"), "call"),
        (None, "loop", None, "ambiguous"),
        (None, "unknown", None, "no_schedule"),
        # One-field fallback when the other field matches zero calls on the trip.
        (2, "mid", (20, "mid"), "call"),
        (20, "internal-999", (20, "mid"), "call"),
        (2, "loop", None, "ambiguous"),
        # Conflict: both fields name different scheduled calls -> fail closed.
        (10, "mid", None, "ambiguous"),
        (20, "loop", None, "ambiguous"),
        # Neither matches or neither supplied.
        (99, "internal-999", None, "no_schedule"),
        (None, None, None, "no_schedule"),
        (None, "", None, "no_schedule"),
    ],
)
def test_stop_call_index_one_field_fallback_and_conflict_guard(
    sequence, stop_id, expected_call, expected_reason
):
    calls = [(10, "loop"), (20, "mid"), (30, "next"), (40, "loop")]
    index = StopCallIndex.from_calls(calls, lambda c: c[0], lambda c: c[1])
    assert index.resolve(sequence, stop_id) == (expected_call, expected_reason)
    assert resolve_stop_call(
        calls, sequence, stop_id, sequence_of=lambda c: c[0], stop_id_of=lambda c: c[1]
    ) == (expected_call, expected_reason)


def test_decode_vehicle_positions_applies_live_and_record_policies():
    feed = FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    feed.header.timestamp = int(HEADER.timestamp())

    ent = feed.entity.add(id="e1")
    v = ent.vehicle
    v.vehicle.id = "veh-42"
    v.trip.trip_id = "trip-1"
    v.trip.route_id = "route-1"
    v.trip.direction_id = 7
    v.stop_id = "stop-5"
    v.current_stop_sequence = 5
    v.position.latitude = 45.5
    v.position.longitude = -73.6
    v.position.bearing = 360.0
    v.position.speed = -1.0
    v.timestamp = BROKEN_CLOCK

    out_of_bounds = feed.entity.add(id="e2").vehicle
    out_of_bounds.vehicle.id = "veh-oob"
    out_of_bounds.position.latitude = 10.0
    out_of_bounds.position.longitude = 10.0

    # Record policy keeps both entities, unmasked fields, raw status (None), and clamps clock.
    rec_rows = decode_vehicle_positions(feed, CAPTURED, HEADER, RECORD_POLICY)
    assert len(rec_rows) == 2
    r1 = rec_rows[0]
    assert r1.vehicle_id == "veh-42"
    assert r1.trip_id == "trip-1"
    assert r1.route_id == "route-1"
    assert r1.direction_id is None
    assert r1.raw_current_status is None
    assert r1.current_status is None
    assert r1.bearing is None
    assert r1.speed_mps is None
    assert r1.source_second == int(HEADER.timestamp())
    assert r1.observed_at_utc == HEADER

    # Live policy filters bounds, masks unpublished fields, hides unstable IDs, defaults status.
    live_policy = DecodePolicy(
        unpublished_vehicle_fields=frozenset({"route", "occupancy"}),
        bounds=ProviderBoundsConfig(
            min_latitude=45.0, max_latitude=46.0, min_longitude=-74.0, max_longitude=-73.0
        ),
        stable_vehicle_ids=False,
        mask_unpublished=True,
        filter_bounds=True,
        require_coords=True,
        default_in_transit_status=True,
        respect_stable_vehicle_ids=True,
    )
    live_rows = decode_vehicle_positions(feed, CAPTURED, HEADER, live_policy)
    assert len(live_rows) == 1
    lv = live_rows[0]
    assert lv.vehicle_id is None
    assert lv.route_id is None
    assert lv.raw_route_id == "route-1"
    assert lv.direction_id is None
    assert lv.current_status == VehiclePosition.IN_TRANSIT_TO
    assert lv.raw_current_status is None


def test_decode_trip_updates_validates_direction_clock_and_exact_flags():
    feed = FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    feed.header.timestamp = int(HEADER.timestamp())

    u1 = feed.entity.add(id="u1").trip_update
    u1.trip.trip_id = "t1"
    u1.trip.direction_id = 12
    u1.timestamp = BROKEN_CLOCK
    s1 = u1.stop_time_update.add(stop_sequence=4, stop_id="s4")
    s1.arrival.time = int(CAPTURED.timestamp()) - 5
    s1.arrival.uncertainty = 0
    s1.departure.delay = 90

    u2 = feed.entity.add(id="u2").trip_update
    u2.trip.route_id = "r1"  # empty trip_id

    rows = decode_trip_updates(feed, CAPTURED, HEADER, require_trip_id=True)
    assert len(rows) == 1
    row = rows[0]
    assert row.trip_id == "t1"
    assert row.direction_id is None
    assert row.published_second == int(HEADER.timestamp())
    assert len(row.stops) == 1
    stop = row.stops[0]
    assert stop.arrival_exact is True
    assert stop.departure_exact is False
    assert stop.arrival_time == int(CAPTURED.timestamp()) - 5
    assert stop.departure_delay == 90
