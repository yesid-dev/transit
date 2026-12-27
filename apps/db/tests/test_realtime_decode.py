from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest
from google.transit.gtfs_realtime_pb2 import FeedMessage, VehiclePosition

from transit_ops.gtfs.vehicle_instance_rule import SANITY_DELAY_SECONDS
from transit_ops.realtime_decode import (
    RECORD_POLICY,
    DecodePolicy,
    StopCallIndex,
    bounded_delay,
    bounded_predicted_second,
    decode_stop_forecast,
    decode_stop_sample,
    decode_trip_updates,
    decode_vehicle_positions,
    iter_record_trip_updates,
    iter_record_vehicles,
    plausible_source_second,
    resolve_stop_call,
    source_second,
    unique_vehicle_labels,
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
        (1, "loop", (1, "loop"), "call"),
        (4, "loop", (4, "loop"), "call"),
        (2, "mid", (2, "mid"), "call"),
        # Single field supplied.
        (2, None, (2, "mid"), "call"),
        (99, None, None, "no_schedule"),
        (None, "mid", (2, "mid"), "call"),
        (None, "loop", None, "ambiguous"),
        (None, "unknown", None, "no_schedule"),
        # One-field fallback when the other field matches zero calls on a contiguous trip.
        (9, "mid", (2, "mid"), "call"),
        (2, "internal-999", (2, "mid"), "call"),
        (9, "loop", None, "ambiguous"),
        # Conflict: both fields name different scheduled calls -> fail closed.
        (1, "mid", None, "ambiguous"),
        (2, "loop", None, "ambiguous"),
        # Neither matches or neither supplied.
        (99, "internal-999", None, "no_schedule"),
        (None, None, None, "no_schedule"),
        (None, "", None, "no_schedule"),
    ],
)
def test_stop_call_index_one_field_fallback_and_conflict_guard(
    sequence, stop_id, expected_call, expected_reason
):
    calls = [(1, "loop"), (2, "mid"), (3, "next"), (4, "loop")]
    index = StopCallIndex.from_calls(calls, lambda c: c[0], lambda c: c[1])
    assert index.has_sequence_gaps is False
    assert index.resolve(sequence, stop_id) == (expected_call, expected_reason)
    assert resolve_stop_call(
        calls, sequence, stop_id, sequence_of=lambda c: c[0], stop_id_of=lambda c: c[1]
    ) == (expected_call, expected_reason)


def test_stop_call_index_fails_closed_on_seq_fallback_when_timetable_has_gaps():
    # Timetable skips sequence 3: an ordinal sequence 4 (<= len(calls) == 4) with a foreign
    # stop id could belong to the 4th stop (sequence 5), NOT sequence 4 ("s3").
    calls = [(1, "s1"), (2, "s2"), (4, "s3"), (5, "s4")]
    index = StopCallIndex.from_calls(calls, lambda c: c[0], lambda c: c[1])
    assert index.has_sequence_gaps is True
    assert index.resolve_detailed(4, "foreign-4") == (None, "no_schedule")
    assert index.resolve(4, "foreign-4") == (None, "no_schedule")
    # Sequence 5 exceeds len(calls) == 4, so it can only be a timetable sequence, not a position.
    assert index.resolve_detailed(5, "foreign-5") == ((5, "s4"), "fallback_seq")
    # Matching by unique timetable stop_id still works, and exact match still works.
    assert index.resolve_detailed(3, "s3") == ((4, "s3"), "fallback_stop_id")
    assert index.resolve_detailed(4, "s3") == ((4, "s3"), "exact")
    # GPS-verified callers may opt into gapped fallback_seq explicitly.
    assert index.resolve_detailed(4, "foreign-4", allow_gapped_seq_fallback=True) == (
        (4, "s3"),
        "fallback_seq",
    )


def _numbered_index(timetable):
    calls = [(int(seq), stop) for seq, stop in (call.split(":") for call in timetable.split())]
    return StopCallIndex.from_calls(calls, lambda c: c[0], lambda c: c[1])


@pytest.mark.parametrize(
    ("timetable", "pairs", "expected"),
    [
        # ION light rail: the timetable counts from 0, its trip updates from 1.
        ("0:a 1:b 2:c", [(1, "a"), (2, "b"), (3, "c")], "from_one"),
        ("0:a 1:b 2:c", [(3, "c")], "from_one"),
        ("0:a 1:b 2:c 3:a", [(1, "a"), (4, "a")], "from_one"),
        # Both count from 0, as at Rouyn-Noranda.
        ("0:a 1:b 2:c", [(0, "a"), (1, "b")], "timetable"),
        ("0:a 1:b 2:c 3:a", [(3, "a")], "timetable"),
        # A stop added before the first one: stop 0 is a detour stop, has no name, or its
        # sequence is left out as the field's default. A count from 1 never says 0.
        ("0:a 1:b 2:c", [(0, "detour"), (1, "a"), (2, "b")], "timetable"),
        ("0:a 1:b 2:c", [(0, None), (1, "a"), (2, "b")], "timetable"),
        ("0:a 1:b 2:c", [(None, "detour"), (1, "a"), (2, "b")], "timetable"),
        # A detour stop at sequence 1, with stop 0 dropped.
        ("0:a 1:b 2:c", [(1, "detour"), (2, "c")], "timetable"),
        ("0:a 1:b 2:c", [(1, "a"), (2, "c")], "unclear"),
        ("0:a 1:b 2:c", [(1, "detour"), (2, "b"), (3, "c")], "unclear"),
        # Odd sequences with one accidental hit.
        ("0:a 1:b 2:c", [(7, "c"), (1, "a"), (9, "b")], "unclear"),
        # The same stop twice in a row can be read both ways.
        ("0:a 1:a 2:b", [(1, "a"), (2, "a")], "unclear"),
        # A stop added during the trip, as at Halifax and Guelph, is not a numbering.
        ("1:a 2:b 3:c", [(3, "b"), (4, "c")], "timetable"),
        # Gapped timetables, as at exo and Longueuil.
        ("10:a 20:b 30:c", [(11, "a"), (21, "b")], "timetable"),
        ("0:a 5:b 6:c", [(1, "a"), (6, "b")], "timetable"),
        # No pair tells.
        ("0:a 1:b 2:c", [(1, None), (1, "elsewhere"), (9, "b")], None),
        ("0:a 1:b 2:c", [], None),
    ],
)
def test_feed_numbering_is_told_from_the_pairs_of_one_update(timetable, pairs, expected):
    assert _numbered_index(timetable).numbering(pairs) == expected


@pytest.mark.parametrize(
    ("numbering", "sequence", "stop_id", "expected"),
    [
        ("from_one", 1, None, (0, "a")),
        ("from_one", 1, "a", (0, "a")),
        ("from_one", 3, None, (2, "c")),
        ("from_one", 0, None, None),
        ("from_one", 4, None, None),
        # A pair that names a call exactly stands.
        ("from_one", 1, "b", (1, "b")),
        ("unclear", 1, "b", (1, "b")),
        ("unclear", 1, None, None),
        ("unclear", 1, "detour", None),
        ("unclear", None, "b", (1, "b")),
    ],
)
def test_calls_are_resolved_in_the_numbering_of_the_feed(numbering, sequence, stop_id, expected):
    index = replace(_numbered_index("0:a 1:b 2:c"), feed_numbering=numbering)
    assert index.resolve(sequence, stop_id)[0] == expected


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
        bounds=(-74.0, 45.0, -73.0, 46.0),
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


def test_stop_call_index_resolve_detailed_distinguishes_exact_single_and_fallback():
    calls = [(10, "loop"), (20, "mid"), (30, "end"), (40, "loop")]
    index = StopCallIndex.from_calls(calls, lambda c: c[0], lambda c: c[1])
    assert index.resolve_detailed(20, "mid") == ((20, "mid"), "exact")
    assert index.resolve_detailed(20, None) == ((20, "mid"), "single_field")
    assert index.resolve_detailed(None, "mid") == ((20, "mid"), "single_field")
    # Sequence 20 exceeds len(calls) == 4, so it is unambiguously a timetable sequence.
    assert index.resolve_detailed(20, "internal-999") == ((20, "mid"), "fallback_seq")
    assert index.resolve_detailed(2, "mid") == ((20, "mid"), "fallback_stop_id")
    assert index.resolve_detailed(10, "mid") == (None, "ambiguous")
    assert index.resolve_detailed(2, "loop") == (None, "ambiguous")
    assert index.resolve_detailed(99, "internal-999") == (None, "no_schedule")
    # When a gapped sequence <= len(calls), seq fallback fails closed unless opted in.
    small_gap = StopCallIndex.from_calls(
        [(1, "loop"), (2, "mid"), (4, "end"), (5, "loop")], lambda c: c[0], lambda c: c[1]
    )
    assert small_gap.resolve_detailed(4, "internal-999") == (None, "no_schedule")
    assert small_gap.resolve_detailed(4, "internal-999", allow_gapped_seq_fallback=True) == (
        (4, "end"),
        "fallback_seq",
    )
    contiguous = StopCallIndex.from_calls(
        [(1, "loop"), (2, "mid"), (3, "end"), (4, "loop")], lambda c: c[0], lambda c: c[1]
    )
    assert contiguous.resolve_detailed(2, "internal-999") == ((2, "mid"), "fallback_seq")


def test_lazy_record_decoders_enforce_bounds_and_filter_trips():
    feed = FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    feed.header.timestamp = int(HEADER.timestamp())
    u1 = feed.entity.add(id="u1").trip_update
    u1.trip.trip_id = "keep"
    s1 = u1.stop_time_update.add(stop_sequence=1, stop_id="s1")
    s1.arrival.time = 1000 + SANITY_DELAY_SECONDS + 1
    s1.departure.delay = 60
    s2 = u1.stop_time_update.add(stop_sequence=2, stop_id="s2")
    s2.arrival.time = 1100
    s2.arrival.uncertainty = 0
    u2 = feed.entity.add(id="u2").trip_update
    u2.trip.trip_id = "skip"

    cap_s = int(CAPTURED.timestamp())
    hdr_s = int(HEADER.timestamp())
    updates = list(iter_record_trip_updates(feed, cap_s, hdr_s, trip_filter={"keep"}.__contains__))
    assert [u.trip_id for u in updates] == ["keep"]
    # Out-of-bounds arrival.time is rejected and falls through to bounded departure.delay.
    assert decode_stop_forecast(updates[0].raw.stop_time_update[0], 1000, 1020, 1200, True) == (
        1080,
        "departure",
        False,
    )
    assert decode_stop_sample(updates[0].raw.stop_time_update[0], "arrival", 1000, 1200) is None
    assert decode_stop_sample(updates[0].raw.stop_time_update[0], "departure", 1020, 1200) == 1080
    # Past exact report (uncertainty == 0) is reported, not sampled.
    assert decode_stop_forecast(updates[0].raw.stop_time_update[1], 1000, 1000, 1200, False) == (
        1100,
        "arrival",
        True,
    )
    assert decode_stop_sample(updates[0].raw.stop_time_update[1], "arrival", 1000, 1200) is None

    vp_feed = FeedMessage()
    vp_feed.header.gtfs_realtime_version = "2.0"
    v = vp_feed.entity.add(id="v1").vehicle
    v.vehicle.id = "bus-1"
    v.trip.trip_id = "keep"
    v.current_stop_sequence = 3
    v.stop_id = "s3"
    v.position.latitude, v.position.longitude = 45.5, -73.6
    vehicles = list(iter_record_vehicles(vp_feed, cap_s, hdr_s))
    assert len(vehicles) == 1
    assert (vehicles[0].vehicle_id, vehicles[0].stop_sequence, vehicles[0].stop_id) == (
        "bus-1",
        3,
        "s3",
    )


def test_unique_vehicle_labels_drops_empty_equal_and_non_unique_pairs():
    pairs = [
        ("id-1", " 101 "),
        ("id-1", "101"),
        ("id-2", "id-2"),
        ("id-3", "   "),
        ("id-4", None),
        (None, "999"),
        ("id-5", "shared"),
        ("id-6", "shared"),
        ("id-7", "first"),
        ("id-7", "second"),
        ("id-8", "208"),
    ]
    assert unique_vehicle_labels(pairs) == {"id-1": "101", "id-8": "208"}


def test_vehicle_label_decoding_respects_source_and_stable_vehicle_ids():
    feed = FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    v1 = feed.entity.add(id="e1").vehicle
    v1.vehicle.id = "uuid-1"
    v1.vehicle.label = " 4201 "
    v1.position.latitude, v1.position.longitude = 45.5, -73.6
    v2 = feed.entity.add(id="e2").vehicle
    v2.vehicle.id = "same-id"
    v2.vehicle.label = "same-id"
    v2.position.latitude, v2.position.longitude = 45.5, -73.6

    # Off by default: no labels decoded.
    assert [r.vehicle_label for r in decode_vehicle_positions(feed, CAPTURED, HEADER)] == [
        None,
        None,
    ]
    cap_s, hdr_s = int(CAPTURED.timestamp()), int(HEADER.timestamp())
    assert [r.vehicle_label for r in iter_record_vehicles(feed, cap_s, hdr_s)] == [None, None]

    # Enabled with stable ids: trimmed differing label kept, equal-to-id dropped.
    rec = list(iter_record_vehicles(feed, cap_s, hdr_s, vehicle_label_source="label"))
    assert [r.vehicle_label for r in rec] == ["4201", None]
    live_stable = decode_vehicle_positions(
        feed,
        CAPTURED,
        HEADER,
        DecodePolicy(
            vehicle_label_source="label",
            stable_vehicle_ids=True,
            respect_stable_vehicle_ids=True,
        ),
    )
    assert [r.vehicle_label for r in live_stable] == ["4201", None]

    # Unstable vehicle ids suppress both vehicle_id and vehicle_label in live mode.
    live_unstable = decode_vehicle_positions(
        feed,
        CAPTURED,
        HEADER,
        DecodePolicy(
            vehicle_label_source="label",
            stable_vehicle_ids=False,
            respect_stable_vehicle_ids=True,
        ),
    )
    assert [(r.vehicle_id, r.vehicle_label) for r in live_unstable] == [(None, None), (None, None)]


def test_unique_vehicle_labels_drops_label_equal_to_another_vehicles_id() -> None:
    # Vehicle 40141 claims label "40175" while unlabelled vehicle 40175 was seen that day;
    # vehicle 40142 claims label "40143" while labelled vehicle 40143 was seen that day.
    pairs = [
        ("40141", "40175"),
        ("40175", None),
        ("40142", "40143"),
        ("40143", "3001"),
        ("40144", "3002"),
    ]
    assert unique_vehicle_labels(pairs) == {"40143": "3001", "40144": "3002"}
    # Also drops when the colliding id is passed via seen_vehicle_ids only.
    assert unique_vehicle_labels(
        [("40141", "40175"), ("40144", "3002")], seen_vehicle_ids={"40141", "40175", "40144"}
    ) == {"40144": "3002"}
