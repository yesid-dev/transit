import sqlite3
from collections import Counter
from contextlib import closing
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from transit_ops.live.models import LiveStopUpdate, LiveTripUpdate, LiveVehiclePosition
from transit_ops.live.silent_trips import TripSpan
from transit_ops.live.trip_delays import reconcile_delays
from transit_ops.live.trip_schedule import DaySchedule

ZONE = ZoneInfo("America/Toronto")
NOW = datetime(2026, 11, 25, 6, 14, tzinfo=UTC)
DAY = date(2026, 11, 24)
EXPECTED = int(datetime(2026, 11, 25, 6, 15, tzinfo=UTC).timestamp())


def position(trip="T", sequence=3, stop="stop", *, day="20261124"):
    return LiveVehiclePosition(
        trip_id=trip,
        stop_sequence=sequence,
        stop_id=stop,
        start_date=day,
        start_time="25:10:00",
        direction_id=0,
    )


def call(*, arrival=None, departure=None, status=0, stop="stop", sequence=3, delay=None):
    return LiveStopUpdate(
        sequence=sequence,
        stop_id=stop,
        relationship=status,
        arrival=arrival,
        departure=departure,
        arrival_delay=delay,
        departure_delay=None,
    )


def report(*stops, trip="T", status=0, age=0, delay=None, day="20261124"):
    return LiveTripUpdate(
        trip_id=trip,
        route_id="A",
        direction_id=0,
        start_date=day,
        start_time=None,
        relationship=status,
        published_at=None if age == 0 else int(NOW.timestamp()) - age,
        delay=delay,
        stops=tuple(stops),
    )


def schedule(tmp_path, day=DAY, first=90600, stop_time=90900):
    path = tmp_path / f"{day}.sqlite"
    with closing(sqlite3.connect(path)) as conn, conn:
        conn.execute(
            "CREATE TABLE stops (trip TEXT, seq INTEGER, stop TEXT,"
            " arrival INTEGER, departure INTEGER)"
        )
        conn.executemany(
            "INSERT INTO stops VALUES (?, ?, ?, ?, ?)",
            [
                ("T", 2, "previous", stop_time - 60, stop_time - 30),
                ("T", 3, "stop", stop_time, stop_time + 30),
                ("T", 4, "next", stop_time + 120, stop_time + 150),
                ("T", 5, "terminus", stop_time + 300, None),
                ("T", 6, "loop", stop_time + 420, stop_time + 440),
                ("T", 7, "loop", stop_time + 540, stop_time + 560),
            ],
        )
    return {
        day: DaySchedule(path, {"T": TripSpan("T", "A", first, stop_time + 540, 0, "Terminus Est")})
    }


@pytest.mark.parametrize(
    ("vehicle", "stops", "expected"),
    [
        (position(), [call(sequence=4, stop="next", arrival=EXPECTED + 145)], 25),
        (
            position(),
            [
                call(sequence=4, stop="next", arrival=EXPECTED + 145),
                call(arrival=EXPECTED + 10),
            ],
            10,
        ),
        (position(), [call(sequence=2, stop="previous", arrival=EXPECTED + 5)], None),
        (
            position(sequence=None, stop="loop"),
            [call(sequence=7, stop="loop", arrival=EXPECTED + 560)],
            None,
        ),
        (
            position(),
            [
                call(sequence=4, stop="next", status=1),
                call(sequence=5, stop="terminus", arrival=EXPECTED + 350),
            ],
            50,
        ),
        (
            position(sequence=None),
            [call(sequence=4, stop="next", arrival=EXPECTED + 145)],
            25,
        ),
        (
            position(stop="next"),
            [call(sequence=4, stop="next", arrival=EXPECTED + 145)],
            None,
        ),
        (
            position(),
            [
                call(sequence=5, stop="terminus", arrival=EXPECTED + 100),
                call(sequence=4, stop="next", arrival=EXPECTED + 145),
            ],
            25,
        ),
        (
            position(),
            [
                call(sequence=4, stop="next", arrival=EXPECTED - 80),
                call(sequence=5, stop="terminus", arrival=EXPECTED + 350),
            ],
            50,
        ),
    ],
    ids=[
        "reported call dropped",
        "reported call preferred",
        "never use preceding call",
        "unqualified loop stop",
        "skip and advance",
        "resolve stop id from schedule",
        "conflicting stop and sequence",
        "advance by sequence",
        "skip expired predictions",
    ],
)
def test_vehicle_uses_first_usable_call_at_or_after_reported_stop(
    tmp_path, vehicle, stops, expected
):
    vehicles, _ = reconcile_delays(
        [vehicle], [report(*stops)], schedule(tmp_path), ZONE, NOW, update_window=90
    )
    assert vehicles[0].delay == expected


def test_coverage_counts_identified_vehicles_and_why_delays_are_missing(tmp_path):
    coverage = Counter()
    day = schedule(tmp_path)
    reconcile_delays(
        [
            position(),
            position(sequence=None, stop="loop"),
            position(trip="absent"),
            position(trip=None),
        ],
        [report(call(sequence=4, stop="next", status=1))],
        day,
        ZONE,
        NOW,
        update_window=90,
        coverage=coverage,
    )
    reconcile_delays([position()], [], day, ZONE, NOW, update_window=90, coverage=coverage)
    assert coverage == {"skipped": 1, "ambiguous": 1, "no_schedule": 1, "no_update": 1}


def test_dated_trip_matches_when_both_feeds_disagree_with_scheduled_direction(tmp_path):
    vehicle = replace(position(), direction_id=1)
    update = replace(report(call(arrival=EXPECTED + 15)), direction_id=1)
    positions, trips = reconcile_delays(
        [vehicle], [update], schedule(tmp_path), ZONE, NOW, update_window=90
    )
    assert positions[0].delay == trips[0].stops[0].arrival_delay == 15


def test_unchanged_prediction_in_fresh_feed_remains_usable(tmp_path):
    positions, trips = reconcile_delays(
        [position()],
        [report(call(arrival=EXPECTED + 20), age=1200)],
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=90,
    )
    assert positions[0].delay == trips[0].stops[0].arrival_delay == 20


@pytest.mark.parametrize(
    ("following", "expected", "reason"),
    [
        ([call(sequence=4, stop="next", arrival=EXPECTED + 145)], 25, "delay"),
        ([call(sequence=4, stop="next", arrival=EXPECTED - 480)], None, "expired"),
        ([], None, "expired"),
    ],
)
def test_expired_reported_call_cannot_supply_a_delay(tmp_path, following, expected, reason):
    coverage = Counter()
    old = call(arrival=int(NOW.timestamp()) - 600, delay=5)
    positions, trips = reconcile_delays(
        [position()],
        [report(old, *following, delay=25)],
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=90,
        coverage=coverage,
    )
    assert positions[0].delay == expected
    assert trips[0].stops[0].arrival == old.arrival
    assert trips[0].stops[0].arrival_delay is None
    assert trips[0].stops[0].scheduled_arrival == EXPECTED
    assert coverage == {reason: 1}


def test_call_at_tolerance_uses_latest_arrival_or_departure(tmp_path):
    stop = call(
        arrival=int(NOW.timestamp()) - 600,
        departure=int(NOW.timestamp()) - 90,
        delay=12,
    )
    positions, trips = reconcile_delays(
        [position()], [report(stop)], schedule(tmp_path), ZONE, NOW, update_window=90
    )
    assert positions[0].delay == trips[0].stops[0].arrival_delay == 12


def test_stale_trip_feed_clears_vehicle_and_stop_delay(tmp_path):
    positions, trips = reconcile_delays(
        [position()],
        [report(call(arrival=EXPECTED, delay=15), delay=15)],
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=0,
    )
    assert positions[0].delay is None
    assert trips[0].delay is None
    assert trips[0].stops[0].arrival_delay is None
    assert trips[0].stops[0].scheduled_arrival == EXPECTED
    assert trips[0].trip_headsign == "Terminus Est"
    # The trip's first timetabled departure and stop, for feeds with no start time.
    assert trips[0].scheduled_start == EXPECTED - 300
    assert trips[0].scheduled_origin == "previous"


def test_unmatched_trip_has_no_timetable_start(tmp_path):
    update = report(call(arrival=EXPECTED), trip="unknown")
    _, [trip] = reconcile_delays(None, [update], schedule(tmp_path), ZONE, NOW, update_window=90)
    assert (trip.scheduled_start, trip.scheduled_origin) == (None, None)


@pytest.mark.parametrize("difference", [-61, -60, 0, 300, 301])
def test_midnight_matches_absolute_arrival_and_retains_second_boundaries(tmp_path, difference):
    positions, trips = reconcile_delays(
        [position()],
        [report(call(arrival=EXPECTED + difference))],
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=90,
    )
    assert positions[0].delay == difference
    assert trips[0].stops[0].arrival_delay == difference


def test_departure_is_used_without_arrival_or_position_stop_identity(tmp_path):
    positions, trips = reconcile_delays(
        [position(sequence=None, stop=None)],
        [report(call(departure=EXPECTED + 22, stop=None))],
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=90,
    )
    assert positions[0].delay == -8
    assert trips[0].stops[0].stop_id == "stop"
    assert trips[0].stops[0].departure_delay == -8


def test_feed_delays_take_precedence(tmp_path):
    positions, trips = reconcile_delays(
        [position()],
        [report(call(arrival=EXPECTED + 300, delay=0), delay=15)],
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=90,
    )
    assert positions[0].delay == 0
    assert trips[0].delay == 15


@pytest.mark.parametrize(
    "updates",
    [
        [report(call(arrival=EXPECTED, delay=10), status=1)],
        [report(call(arrival=EXPECTED, delay=10), trip="unscheduled")],
        [report(call(arrival=EXPECTED, delay=10)), report(call(arrival=EXPECTED, delay=10))],
        [report(call(arrival=EXPECTED, delay=10, status=1))],
        [report(call(arrival=EXPECTED, delay=10, sequence=3, stop="next"))],
        [report(call(arrival=EXPECTED, delay=10, sequence=99, stop="other"))],
        [report(call(arrival=EXPECTED, delay=10, stop="loop", sequence=None))],
    ],
)
def test_does_not_label_unmatched_ambiguous_or_stale_predictions(tmp_path, updates):
    positions, trips = reconcile_delays(
        [position()],
        updates,
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=90,
    )
    assert positions[0].delay is None
    assert all(trip.stops[0].arrival_delay is None for trip in trips)


@pytest.mark.parametrize(
    ("day", "utc_arrival", "scheduled"),
    [
        (date(2026, 3, 8), datetime(2026, 3, 8, 6, 15, tzinfo=UTC), 8100),
        (date(2026, 11, 1), datetime(2026, 11, 1, 5, 15, tzinfo=UTC), 900),
        (date(2026, 11, 1), datetime(2026, 11, 1, 6, 15, tzinfo=UTC), 4500),
    ],
)
def test_elapsed_schedule_handles_clock_changes(tmp_path, day, utc_arrival, scheduled):
    instant = utc_arrival - timedelta(seconds=50)
    vehicle = replace(position(day=day.strftime("%Y%m%d")), start_time=None)
    update = replace(
        report(call(arrival=int(utc_arrival.timestamp()) + 42), day=day.strftime("%Y%m%d")),
        published_at=int(instant.timestamp()),
    )
    positions, trips = reconcile_delays(
        [vehicle],
        [update],
        schedule(tmp_path, day, scheduled - 60, scheduled),
        ZONE,
        instant,
        update_window=90,
    )
    assert positions[0].delay == 42
    assert trips[0].stops[0].scheduled_arrival == int(utc_arrival.timestamp())
    assert trips[0].stops[0].scheduled_departure == int(utc_arrival.timestamp()) + 30


@pytest.mark.parametrize("hint", ["20261124", "20261125"])
def test_midnight_position_and_update_use_running_service_day(tmp_path, hint):
    now = datetime(2026, 11, 25, 5, 30, tzinfo=UTC)
    predicted = int(datetime(2026, 11, 25, 5, 35, tzinfo=UTC).timestamp()) + 45
    vehicle = replace(position(day=hint), start_time="24:10:00", observed_at=now.isoformat())
    update = report(call(arrival=predicted), day=hint)
    positions, trips = reconcile_delays(
        [vehicle],
        [update],
        schedule(tmp_path, first=87000, stop_time=88500),
        ZONE,
        now,
        update_window=90,
    )
    assert positions[0].delay == trips[0].stops[0].arrival_delay == 45
    assert trips[0].stops[0].scheduled_arrival == predicted - 45


@pytest.mark.parametrize(
    ("previous_day", "now_utc", "scheduled_utc", "hint"),
    [
        (date(2026, 3, 7), "2026-03-08T07:10:00+00:00", "2026-03-08T07:20:00+00:00", "20260308"),
        (date(2026, 10, 31), "2026-11-01T06:10:00+00:00", "2026-11-01T06:20:00+00:00", "20261101"),
    ],
)
def test_calendar_date_hint_does_not_lose_overnight_trip_on_clock_change(
    tmp_path, previous_day, now_utc, scheduled_utc, hint
):
    now = datetime.fromisoformat(now_utc)
    predicted = int(datetime.fromisoformat(scheduled_utc).timestamp()) + 25
    vehicle = replace(position(day=hint), start_time="25:50:00", observed_at=now_utc)
    positions, updates = reconcile_delays(
        [vehicle],
        [report(call(arrival=predicted), day=hint)],
        schedule(tmp_path, previous_day, 93000, 94800),
        ZONE,
        now,
        update_window=90,
    )
    assert positions[0].delay == updates[0].delay == 25


@pytest.mark.parametrize(
    ("day", "first", "stop_time", "absolute"),
    [
        (DAY, 93000, 93300, "2026-11-25T06:55:00+00:00"),
        (date(2026, 11, 25), 21600, 21900, "2026-11-25T11:05:00+00:00"),
    ],
)
def test_midnight_advance_notice_uses_scheduled_service_day(
    tmp_path, day, first, stop_time, absolute
):
    now = datetime(2026, 11, 25, 5, 30, tzinfo=UTC)
    predicted = int(datetime.fromisoformat(absolute).timestamp()) + 75
    update = report(call(arrival=predicted), day="20261125")
    _, trips = reconcile_delays(
        None, [update], schedule(tmp_path, day, first, stop_time), ZONE, now, update_window=90
    )
    assert trips[0].stops[0].arrival_delay == 75


@pytest.mark.parametrize(
    ("arrival", "delay"),
    [(EXPECTED + 86400, None), (EXPECTED, -86400), (EXPECTED, 86400)],
)
def test_delays_beyond_cleaner_sanity_bound_are_never_published(tmp_path, arrival, delay):
    positions, trips = reconcile_delays(
        [position()],
        [report(call(arrival=arrival), delay=delay)],
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=90,
    )
    assert positions[0].delay is trips[0].delay is trips[0].stops[0].arrival_delay is None
    assert trips[0].stops[0].scheduled_arrival == EXPECTED


def test_timetable_times_follow_the_matched_stop_even_without_delay(tmp_path):
    update = report(
        call(sequence=6, stop="loop"),
        call(sequence=7, stop=None),
        call(sequence=None, stop="loop"),
        call(sequence=7, stop="next"),
        call(sequence=3, status=1),
        call(sequence=4, stop="next", status=2),
        call(sequence=5, stop="terminus"),
    )
    _, trips = reconcile_delays(None, [update], schedule(tmp_path), ZONE, NOW, update_window=90)
    assert [
        (stop.stop_id, stop.scheduled_arrival, stop.scheduled_departure)
        for stop in trips[0].stops
    ] == [
        ("loop", EXPECTED + 420, EXPECTED + 440),
        ("loop", EXPECTED + 540, EXPECTED + 560),
        ("loop", None, None),
        ("next", None, None),
        ("stop", EXPECTED, EXPECTED + 30),
        ("next", EXPECTED + 120, EXPECTED + 150),
        ("terminus", EXPECTED + 300, None),
    ]
    assert all(stop.arrival_delay is None for stop in trips[0].stops)


@pytest.mark.parametrize(
    ("updates", "headsign", "planned"),
    [
        ([report(call(), trip="absent")], None, None),
        ([report(call(), status=1)], None, None),
        ([report(call(), status=6)], None, None),
        ([report(call()), report(call())], None, None),
        ([report(call(status=1), status=3)], "Terminus Est", EXPECTED),
    ],
    ids=["unknown trip", "added", "duplicated service", "duplicate update", "cancelled"],
)
def test_only_unique_dated_timetable_matches_supply_metadata(tmp_path, updates, headsign, planned):
    _, trips = reconcile_delays(None, updates, schedule(tmp_path), ZONE, NOW, update_window=90)
    for trip in trips:
        assert (trip.trip_headsign, trip.delay) == (headsign, None)
        assert trip.stops[0].scheduled_arrival == planned


@pytest.mark.parametrize(
    "changes",
    [{"direction_id": 1}, {"start_time": "25:10:00", "direction_id": None}],
    ids=["direction-without-start-time", "start-time-without-direction"],
)
def test_timetable_matches_feed_descriptor_shapes(tmp_path, changes):
    update = replace(report(call(arrival=EXPECTED + 15), delay=15), **changes)
    _, trips = reconcile_delays(None, [update], schedule(tmp_path), ZONE, NOW, update_window=90)
    [trip] = trips
    [stop] = trip.stops
    assert trip.trip_headsign == "Terminus Est"
    assert stop.scheduled_arrival == EXPECTED
    assert stop.arrival - stop.scheduled_arrival == stop.arrival_delay == 15


def test_day_schedule_stops_batches_large_trip_sets_and_reuses_connection(tmp_path):
    path = tmp_path / "batched.sqlite"
    with closing(sqlite3.connect(path)) as conn, conn:
        conn.execute(
            "CREATE TABLE stops (trip TEXT, seq INTEGER, stop TEXT,"
            " arrival INTEGER, departure INTEGER, PRIMARY KEY (trip, seq)) WITHOUT ROWID"
        )
        conn.executemany(
            "INSERT INTO stops VALUES (?, ?, ?, ?, ?)",
            [
                (f"T{i:04}", seq, f"S{seq}", 1000 + seq * 60, 1010 + seq * 60)
                for i in range(620)
                for seq in (1, 2)
            ],
        )
    day = DaySchedule(path, {})
    try:
        ids = {f"T{i:04}" for i in range(620)} | {"absent"}
        first = day.stops(ids)
        conn_first = day._conn
        second = day.stops({"T0000", "T0619"})
        assert day._conn is conn_first
        assert len(first) == 621
        assert first["absent"] == []
        assert [row[0] for row in first["T0619"]] == [1, 2]
        assert second["T0000"] == first["T0000"]
    finally:
        day.close()


@pytest.mark.parametrize(
    ("sequence", "stop", "projected"),
    [
        # The sequence names a call; the stop ID comes from another numbering.
        (3, "internal-5126", (3, "stop")),
        # The stop ID names a call; the sequence is an ordinal the timetable does not use.
        (1, "next", (4, "next")),
    ],
    ids=["sequence beside a foreign stop id", "stop id beside an ordinal sequence"],
)
def test_mismatched_stop_numberings_resolve_to_the_one_named_call(
    tmp_path, sequence, stop, projected
):
    coverage = Counter()
    [vehicle], _ = reconcile_delays(
        [position(sequence=sequence, stop=stop)],
        [report(call(sequence=4, stop="next", arrival=EXPECTED + 145))],
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=90,
        coverage=coverage,
    )
    # The update's call at or after the resolved stop: 145 s against 120 s scheduled.
    assert vehicle.delay == 25
    assert (vehicle.stop_sequence, vehicle.stop_id) == projected
    assert coverage == {"delay": 1}


def _numbered_from(first, tmp_path):
    """The timetable of ``schedule`` with its first four calls numbered from ``first``."""
    days = schedule(tmp_path)
    with closing(sqlite3.connect(tmp_path / f"{DAY}.sqlite")) as conn, conn:
        conn.execute("DELETE FROM stops WHERE seq > 5")
        conn.execute("UPDATE stops SET seq = seq - ?", (2 - first,))
    return days


@pytest.mark.parametrize(
    ("first", "ahead", "numbered", "stop", "delay"),
    [
        (0, 1, 1, "stop", 25),  # ION light rail: the timetable from 0, the feed from 1.
        (0, 0, 1, "stop", 25),
        (1, 0, 2, "stop", 25),
        # A stop added during the trip leaves the vehicle's sequence as it is.
        (1, 1, 3, "next", None),
    ],
)
def test_vehicle_giving_only_a_sequence_names_the_stop_its_feed_means(
    tmp_path, first, ahead, numbered, stop, delay
):
    days = _numbered_from(first, tmp_path)
    vehicle = position(sequence=first + 1 + ahead, stop=None)
    update = report(
        call(sequence=first + 1 + ahead, stop="stop", arrival=EXPECTED + 25),
        call(sequence=first + 2 + ahead, stop="next", arrival=EXPECTED + 145),
    )
    vehicles, trips = reconcile_delays([vehicle], [update], days, ZONE, NOW, update_window=90)
    assert (vehicles[0].stop_sequence, vehicles[0].stop_id) == (numbered, stop)
    assert vehicles[0].delay == delay
    if delay is not None:
        assert [(s.sequence, s.stop_id, s.arrival_delay) for s in trips[0].stops] == [
            (first + 1, "stop", 25),
            (first + 2, "next", 25),
        ]


def test_only_scheduled_calls_take_the_timetable_numbers(tmp_path):
    # The feed counts from 1. What names no scheduled call keeps the feed's own number.
    days = _numbered_from(0, tmp_path)
    update = report(
        call(sequence=2, stop="stop", arrival=EXPECTED + 25),
        call(sequence=9, stop=None, arrival=EXPECTED + 400),
    )
    vehicles, trips = reconcile_delays(
        [position(sequence=2, stop=None), position(sequence=9, stop=None)],
        [update],
        days,
        ZONE,
        NOW,
        update_window=90,
    )
    assert [(v.stop_sequence, v.stop_id, v.delay) for v in vehicles] == [
        (1, "stop", 25),
        (9, None, None),
    ]
    assert [(s.sequence, s.stop_id, s.scheduled_arrival) for s in trips[0].stops] == [
        (1, "stop", EXPECTED),
        (9, None, None),
    ]


def test_unclear_numbering_names_no_stop_for_a_vehicle_that_gives_only_a_sequence(tmp_path):
    # A detour stop on a trip counted from 1: its sequence is the next stop's in the
    # timetable, so neither the vehicle nor the detour is matched by number.
    coverage = Counter()
    vehicles, trips = reconcile_delays(
        [position(sequence=2, stop=None)],
        [
            report(
                call(sequence=1, stop="previous", arrival=EXPECTED - 40),
                call(sequence=2, stop="detour", arrival=EXPECTED + 25),
                call(sequence=3, stop="next", arrival=EXPECTED + 145),
            )
        ],
        _numbered_from(0, tmp_path),
        ZONE,
        NOW,
        update_window=90,
        coverage=coverage,
    )
    assert (vehicles[0].stop_sequence, vehicles[0].stop_id, vehicles[0].delay) == (2, None, None)
    assert coverage == {"ambiguous": 1}
    assert [(s.sequence, s.stop_id, s.scheduled_arrival) for s in trips[0].stops] == [
        (1, "previous", None),
        (2, "detour", None),
        (3, "next", None),
    ]


def test_stop_fields_naming_different_calls_fail_closed(tmp_path):
    coverage = Counter()
    [vehicle], _ = reconcile_delays(
        [position(sequence=3, stop="next")],
        [report(call(sequence=4, stop="next", arrival=EXPECTED + 145))],
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=90,
        coverage=coverage,
    )
    assert vehicle.delay is None
    assert (vehicle.stop_sequence, vehicle.stop_id) == (3, "next")
    assert coverage == {"ambiguous": 1}


@pytest.mark.parametrize(
    ("sequence", "stop", "projected"),
    [
        (4, None, (4, "next")),
        (None, "terminus", (5, "terminus")),
        (None, "loop", (None, "loop")),
        (9, None, (9, None)),
        (None, None, (None, None)),
    ],
    ids=["sequence only", "stop id only", "repeated stop", "unknown sequence", "no stop"],
)
def test_vehicle_stop_reference_takes_the_timetable_numbering_without_updates(
    tmp_path, sequence, stop, projected
):
    [vehicle], _ = reconcile_delays(
        [position(sequence=sequence, stop=stop)],
        [],
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=90,
    )
    assert (vehicle.stop_sequence, vehicle.stop_id) == projected


def test_unresolved_vehicle_keeps_its_stop_reference(tmp_path):
    [vehicle], _ = reconcile_delays(
        [position(trip="absent", sequence=4, stop=None)],
        [],
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=90,
    )
    assert (vehicle.stop_sequence, vehicle.stop_id) == (4, None)


@pytest.mark.parametrize(("reported", "expected"), [(None, 0), (5, 0), (1, 1), (0, 0)])
def test_direction_comes_from_the_trip_when_the_feed_omits_or_misstates_it(
    tmp_path, reported, expected
):
    [vehicle], [trip] = reconcile_delays(
        [replace(position(), direction_id=reported)],
        [replace(report(call(arrival=EXPECTED)), direction_id=reported)],
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=90,
    )
    assert vehicle.direction_id == trip.direction_id == expected


def test_unresolved_trip_update_direction_is_left_as_sent(tmp_path):
    _, [trip] = reconcile_delays(
        None,
        [replace(report(call(arrival=EXPECTED), trip="absent"), direction_id=None)],
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=90,
    )
    assert trip.direction_id is None


def test_delay_only_predictions_name_their_instant_from_the_timetable(tmp_path):
    coverage = Counter()
    delay_only = LiveStopUpdate(sequence=4, stop_id="next", arrival_delay=25, departure_delay=25)
    [vehicle], [trip] = reconcile_delays(
        [position()],
        [report(delay_only)],
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=90,
        coverage=coverage,
    )
    [stop] = trip.stops
    assert (stop.arrival, stop.departure) == (None, None)
    assert stop.scheduled_arrival == EXPECTED + 120
    assert stop.predicted_arrival() == EXPECTED + 145
    assert stop.arrival_delay == trip.delay == vehicle.delay == 25
    assert coverage == {"delay": 1}


def test_delay_only_prediction_expires_with_its_timetable_instant(tmp_path):
    from transit_ops.live.models import FeedStatus
    from transit_ops.live.playback import _public_trip_updates

    # Predicted 260 s before NOW, 170 s past the 90 s update window.
    passed = LiveStopUpdate(sequence=2, stop_id="previous", arrival_delay=-200)
    coverage = Counter()
    [vehicle], [trip] = reconcile_delays(
        [position(sequence=2, stop="previous")],
        [replace(report(passed), delay=45)],
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=90,
        coverage=coverage,
    )
    [stop] = trip.stops
    assert stop.arrival_delay is None
    assert "expired_at" not in stop.to_wire()
    assert trip.delay is vehicle.delay is None
    assert coverage == {"expired": 1}
    feed = FeedStatus(
        family="trip_updates",
        captured_at=NOW.isoformat(),
        source_at=NOW.isoformat(),
        fresh_for_seconds=90,
        source_lag_seconds=0,
        read_failed=False,
    )
    assert _public_trip_updates([trip], feed)[0].stops == ()


@pytest.mark.parametrize(
    ("sequence", "stop_id"),
    [(3, "internal-stop"), (1, "stop")],
    ids=["foreign stop id beside timetable sequence", "ordinal sequence beside timetable stop id"],
)
def test_trip_update_resolves_one_field_stop_fallback(tmp_path, sequence, stop_id):
    [vehicle], [trip] = reconcile_delays(
        [position(sequence=sequence, stop=stop_id)],
        [report(call(arrival=EXPECTED + 25, sequence=sequence, stop=stop_id))],
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=90,
    )
    [stop] = trip.stops
    assert (stop.sequence, stop.stop_id) == (3, "stop")
    assert stop.scheduled_arrival == EXPECTED
    assert stop.arrival_delay == trip.delay == vehicle.delay == 25


def test_trip_update_fails_closed_on_ambiguous_or_conflicting_stop_reference(tmp_path):
    update = report(
        call(arrival=EXPECTED + 25, sequence=3, stop="next"),
        call(arrival=EXPECTED + 440, sequence=99, stop="loop"),
    )
    [vehicle], [trip] = reconcile_delays(
        [position()], [update], schedule(tmp_path), ZONE, NOW, update_window=90
    )
    assert vehicle.delay is trip.delay is None
    assert all(
        stop.scheduled_arrival is None and stop.arrival_delay is None for stop in trip.stops
    )


def test_out_of_bounds_arrival_timestamp_is_cleared_and_keeps_exact_stop_feed_delay(tmp_path):
    days = schedule(tmp_path)
    [v_no_feed], [t_no_feed] = reconcile_delays(
        [position()],
        [report(call(arrival=EXPECTED + 86_400), delay=None)],
        days,
        ZONE,
        NOW,
        update_window=90,
    )
    [stop_no_feed] = t_no_feed.stops
    assert stop_no_feed.scheduled_arrival == EXPECTED
    assert stop_no_feed.arrival is None
    assert stop_no_feed.arrival_delay is None
    assert stop_no_feed.predicted_arrival() is None
    assert t_no_feed.delay is v_no_feed.delay is None

    # When the matched exact stop has no usable prediction time, main's rule falls back
    # to the trip-level feed delay while keeping the out-of-bounds stop fields cleared.
    [v_with_feed], [t_with_feed] = reconcile_delays(
        [position()],
        [report(call(arrival=EXPECTED + 86_400), delay=15)],
        days,
        ZONE,
        NOW,
        update_window=90,
    )
    [stop_with_feed] = t_with_feed.stops
    assert stop_with_feed.scheduled_arrival == EXPECTED
    assert stop_with_feed.arrival is None
    assert stop_with_feed.arrival_delay is None
    assert stop_with_feed.predicted_arrival() is None
    assert t_with_feed.delay is None
    assert v_with_feed.delay == 15


def test_unmatched_vehicle_and_trip_update_drop_invalid_direction_id(tmp_path):
    [vehicle], [trip] = reconcile_delays(
        [replace(position(trip="absent"), direction_id=7)],
        [replace(report(call(arrival=EXPECTED), trip="absent"), direction_id=7)],
        schedule(tmp_path),
        ZONE,
        NOW,
        update_window=90,
    )
    assert vehicle.direction_id is None
    assert trip.direction_id is None
