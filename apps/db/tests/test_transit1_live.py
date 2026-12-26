import json
import logging
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile
from zoneinfo import ZoneInfo

import pytest
from botocore.exceptions import ClientError
from declaration_fixtures import build_declaration
from google.transit.gtfs_realtime_pb2 import FeedMessage, VehiclePosition

from transit_ops.clean_day_inputs import declaration_for
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.live.models import (
    FeedStatus,
    LiveSnapshot,
    LiveStopUpdate,
    LiveTripUpdate,
)
from transit_ops.live.playback import (
    NO_CAPTURES_EXIT_CODE,
    READ_FALLBACKS,
    LivePublisher,
)
from transit_ops.live.publication import (
    LivePublication,
    MemoryPublicationTarget,
    TargetSpec,
)
from transit_ops.live.silent_trips import TripSpan, count_silent_trips
from transit_ops.s3 import ObjectStorageError

NOW = datetime(2026, 11, 23, 0, 0, 5, tzinfo=UTC)


def test_private_live_publisher_refuses_destination(tmp_path):
    raw = LocalBronzeStorage(storage_backend="local", root=tmp_path / "raw")
    destination = LocalBronzeStorage(storage_backend="local", root=tmp_path / "destination")
    manifest = declaration_for("sto")
    private = manifest.model_copy(update={"stage": "candidate"})
    publisher = LivePublisher(private, raw, "")
    with pytest.raises(ValueError, match="requires an active public city"):
        publisher.run(destination, "", once=True)
    assert not destination.root.exists()


def message() -> FeedMessage:
    feed = FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    feed.header.timestamp = int(NOW.timestamp()) - 12
    return feed


def capture(
    root: Path, endpoint: str, message: FeedMessage, captured: datetime, *, city: str = "stm"
) -> Path:
    body = message.SerializeToString()
    name = f"{captured:%Y%m%dT%H%M%S%fZ}__{sha256(body).hexdigest()[:12]}__{endpoint}.pb"
    path = root / city / endpoint / f"captured_at_utc={captured:%Y-%m-%d}" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(body)
    return path


def test_live_projection_retains_measurements_and_uses_the_previous_utc_day(tmp_path):
    vehicles = message()
    entity = vehicles.entity.add(id="run")
    entity.vehicle.position.latitude = 45.5
    entity.vehicle.position.longitude = -73.6
    entity.vehicle.vehicle.id = "40001"
    entity.vehicle.trip.trip_id = "a-trip"
    entity.vehicle.current_status = VehiclePosition.STOPPED_AT
    entity.vehicle.occupancy_status = VehiclePosition.EMPTY
    entity.vehicle.current_stop_sequence = 1
    captured = NOW - timedelta(seconds=10)
    capture(tmp_path, "vehicle_positions", vehicles, captured)

    updates = message()
    update = updates.entity.add(id="update").trip_update
    update.trip.trip_id = "a-trip"
    stop = update.stop_time_update.add(stop_id="a-stop", stop_sequence=1)
    stop.departure.delay = 0
    stop.departure.time = int(NOW.timestamp()) + 600
    capture(tmp_path, "trip_updates", updates, NOW)

    publisher = LivePublisher(declaration_for("stm"), LocalBronzeStorage("local", tmp_path))
    snapshot = publisher.poll(NOW)
    assert snapshot.vehicle_positions is not None
    row = snapshot.vehicle_positions[0]
    assert (row.latitude, row.trip_id, row.status, row.occupancy) == (
        45.5,
        "a-trip",
        VehiclePosition.STOPPED_AT,
        VehiclePosition.EMPTY,
    )
    assert row.bearing is None
    assert row.delay is None
    assert snapshot.trip_updates is not None
    assert snapshot.trip_updates[0].stops[0].departure_delay == 0
    assert snapshot.alerts is None
    assert snapshot.feeds["i3_alerts"].captured_at is None
    assert snapshot.feeds["vehicle_positions"].captured_at == captured.isoformat()
    assert snapshot.feeds["vehicle_positions"].bytes == len(vehicles.SerializeToString())
    assert snapshot.feeds["trip_updates"].bytes == len(updates.SerializeToString())
    assert snapshot.feeds["vehicle_positions"].expected_every_seconds == (
        publisher.manifest.endpoints["vehicle_positions"].interval_seconds
    )


DEMO_NOW = datetime(2026, 11, 24, 17, 15, tzinfo=UTC)


def demo_city(tmp_path, gaps, trips, vehicles, realtime=None):
    """A two-mode city (route 1 metro, routes 24 and 25 bus) with one capture of positions.

    A vehicle whose route_id is None reports only its trip_id."""
    manifest = build_declaration(
        stage="public",
        lines_without_live_data=gaps,
        feeds=[
            {"family": "schedule", "url": "https://example.test/schedule.zip"},
            {
                "family": "vehicle_positions",
                "url": "https://example.test/vehicles.pb",
                "every_seconds": 20,
            },
        ],
        **(realtime or {}),
    )
    archive_bytes = BytesIO()
    with ZipFile(archive_bytes, "w") as archive:
        archive.writestr("routes.txt", "route_id,route_type\n1,1\n24,3\n25,700\n")
        archive.writestr(
            "trips.txt",
            "trip_id,route_id,service_id\n"
            + "".join(f"{trip},{route},wk\n" for trip, route in trips),
        )
        archive.writestr(
            "stop_times.txt",
            "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
            + "".join(
                f"{trip},1,s1,12:00:00,12:00:00\n{trip},2,s2,13:00:00,13:00:00\n"
                for trip, _ in trips
            ),
        )
        archive.writestr(
            "calendar.txt",
            "service_id,start_date,end_date,monday,tuesday,wednesday,thursday,friday,saturday,sunday\n"
            "wk,20261123,20261128,1,1,1,1,1,1,1\n",
        )
    body = archive_bytes.getvalue()
    digest = sha256(body).hexdigest()
    sched_dir = tmp_path / "raw" / "archive" / "v1" / "schedules" / "demo"
    sched_dir.mkdir(parents=True)
    (sched_dir / f"{digest}.zip").write_bytes(body)
    (sched_dir / "editions.json").write_text(
        json.dumps(
            {
                "provider": "demo",
                "editions": [
                    {"effective_date": "2026-11-23", "path": f"{digest}.zip", "sha256": digest}
                ],
            }
        ),
        encoding="utf-8",
    )
    feed = FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    feed.header.timestamp = int(DEMO_NOW.timestamp())
    for eid, vid, route_id, trip_id in vehicles:
        v = feed.entity.add(id=eid).vehicle
        v.vehicle.id = vid
        if route_id is not None:
            v.trip.route_id = route_id
        v.trip.trip_id = trip_id
        v.position.latitude = 45.5
        v.position.longitude = -73.6
    capture(
        tmp_path / "raw", "vehicle_positions", feed, DEMO_NOW - timedelta(seconds=5), city="demo"
    )
    dest = LocalBronzeStorage("local", tmp_path / "dest")
    publisher = LivePublisher(
        manifest, LocalBronzeStorage("local", tmp_path / "raw"), clock=lambda: DEMO_NOW
    )
    publisher.run(dest, "", once=True)
    return json.loads(dest.read_bytes("live/v2/demo.json"))


def test_live_vehicles_filters_route_types_declared_lines_without_live_data(tmp_path):
    # Declare gap purely via route_types (empty route_ids), matching STM metro / O-Train config.
    published = demo_city(
        tmp_path,
        [{"gap_id": "metro", "route_types": [1], "route_ids": []}],
        [("m1", "1"), ("b1", "24")],
        [("e-metro", "v1", "1", "m1"), ("e-surface", "v2", "24", "b1")],
    )
    assert [v["route_id"] for v in published["vehicle_positions"]] == ["24"]
    assert [v["route_type"] for v in published["vehicle_positions"]] == [3]


def test_live_publisher_excludes_trip_only_and_hidden_route_gap_vehicles(tmp_path):
    # Calgary-like: raw vehicle route stays unpublished and the metro is a line without
    # live data. One metro vehicle carries only its scheduled trip_id, another only a raw
    # metro route_id with an unscheduled trip; the bus carries only its trip_id.
    published = demo_city(
        tmp_path,
        [{"gap_id": "metro", "route_types": [1], "route_ids": []}],
        [("m1", "1"), ("b1", "24")],
        [
            ("e-metro-trip", "v1", None, "m1"),
            ("e-metro-raw", "v2", "1", "unscheduled"),
            ("e-bus", "v3", None, "b1"),
        ],
        realtime={"unpublished_vehicle_fields": ["route"]},
    )
    assert [
        (v["vehicle_id"], v["trip_id"], v["route_id"], v["route_type"])
        for v in published["vehicle_positions"]
    ] == [("v3", "b1", "24", 3)]
    # The metro trip stays out of the silent counts, as before.
    assert "1" not in published["by_route_type"]


def test_live_snapshot_carries_vehicle_types_and_per_type_silent_totals(tmp_path):
    # Metro m1 and bus b1 report; metro m2 and buses b2 (route 24) and x1 (extended type 700,
    # read as bus) say nothing past the start grace.
    published = demo_city(
        tmp_path,
        [],
        [("m1", "1"), ("m2", "1"), ("b1", "24"), ("b2", "24"), ("x1", "25")],
        [("e-metro", "v1", "1", "m1"), ("e-bus", "v2", "24", "b1")],
    )
    assert {v["route_id"]: v["route_type"] for v in published["vehicle_positions"]} == {
        "1": 1,
        "24": 3,
    }
    assert {trip["trip_id"]: trip["route_type"] for trip in published["silent_trips"]} == {
        "m2": 1,
        "b2": 3,
        "x1": 3,
    }
    assert published["by_route_type"] == {
        "1": {"scheduled_now": 2, "non_responding": 1, "cancelled_now": 0},
        "3": {"scheduled_now": 3, "non_responding": 2, "cancelled_now": 0},
    }
    # The per-type totals add up to the city's.
    for field in ("scheduled_now", "non_responding", "cancelled_now"):
        assert sum(item[field] for item in published["by_route_type"].values()) == published[field]


def test_silent_counts_split_mixed_modes_and_cancellations_by_vehicle_type():
    zone = ZoneInfo("America/Toronto")
    day = date(2026, 11, 24)
    trips = (
        TripSpan("tram-a", "T", 12 * 3600, 13 * 3600),
        TripSpan("tram-b", "T", 12 * 3600, 13 * 3600),
        TripSpan("bus-a", "B", 12 * 3600, 13 * 3600),
        TripSpan("ferry-a", "F", 14 * 3600, 15 * 3600),  # Not under way.
        TripSpan("unknown-a", "U", 12 * 3600, 13 * 3600),  # Route without a type.
    )
    counts = count_silent_trips(
        DEMO_NOW,
        zone,
        {day: trips},
        reports=[("tram-a", day)],
        cancellations=[("bus-a", day)],
        route_types={"T": 0, "B": 3, "F": 4},
    )
    assert (counts.scheduled_now, counts.non_responding, counts.cancelled_now) == (3, 2, 1)
    assert counts.by_route_type == {
        "0": {"scheduled_now": 2, "non_responding": 1, "cancelled_now": 0},
        "3": {"scheduled_now": 0, "non_responding": 0, "cancelled_now": 1},
    }
    assert counts.silent_trips is not None
    assert {trip["trip_id"]: trip["route_type"] for trip in counts.silent_trips} == {
        "tram-b": 0,
        "unknown-a": None,
    }
    wire = counts.to_wire()
    assert wire["by_route_type"] == counts.by_route_type

    untyped = count_silent_trips(
        DEMO_NOW, zone, {day: trips}, reports=[("tram-a", day)], cancellations=[]
    )
    assert untyped.by_route_type is None
    assert untyped.silent_trips is not None
    assert all("route_type" not in trip for trip in untyped.silent_trips)


def test_observed_empty_feed_and_corrupt_successor_keep_distinct_states(tmp_path):
    publisher = LivePublisher(declaration_for("stm"), LocalBronzeStorage("local", tmp_path))
    unavailable = publisher.poll(NOW)
    assert unavailable.vehicle_positions is None
    assert unavailable.feeds["vehicle_positions"].bytes is None
    first = NOW + timedelta(seconds=20)
    capture(tmp_path, "vehicle_positions", message(), first)
    assert publisher.poll(first).vehicle_positions == ()

    # One unreadable successor leaves the last good capture in use, still healthy.
    second = first + timedelta(seconds=20)
    capture(tmp_path, "vehicle_positions", message(), second).write_bytes(b"corrupt")
    snapshot = publisher.poll(second)
    assert snapshot.vehicle_positions == ()
    feed = snapshot.feeds["vehicle_positions"]
    assert feed.captured_at == first.isoformat()
    assert feed.read_failed is False
    assert feed.bytes == len(message().SerializeToString())

    # A run of unreadable captures is a read failure; the last good one stays shown.
    third = second + timedelta(seconds=20)
    for offset in range(READ_FALLBACKS):
        later = third - timedelta(seconds=offset)
        capture(tmp_path, "vehicle_positions", message(), later).write_bytes(b"corrupt")
    feed = publisher.poll(third).feeds["vehicle_positions"]
    assert feed.captured_at == first.isoformat()
    assert feed.read_failed is True


def test_city_poll_publishes_no_inline_updates_and_scopes_durable_trip_ranges(
    tmp_path, monkeypatch
):
    updates = message()
    for trip_id, route_id, stop_id in (
        ("linked", "24", "common"),
        ("other", "25", "common"),
        ("unassigned", "", "single"),
    ):
        update = updates.entity.add(id=trip_id).trip_update
        update.trip.trip_id = trip_id
        if route_id:
            update.trip.route_id = route_id
        stop = update.stop_time_update.add(stop_id=stop_id, stop_sequence=1)
        stop.departure.time = int(NOW.timestamp()) + 600
    past = updates.entity[0].trip_update.stop_time_update.add(stop_id="past", stop_sequence=2)
    past.arrival.time = int(NOW.timestamp()) - 600
    dwelling = updates.entity[0].trip_update.stop_time_update.add(
        stop_id="dwelling", stop_sequence=3
    )
    dwelling.arrival.time = int(NOW.timestamp()) - 600
    dwelling.departure.time = int(NOW.timestamp()) + 60
    capture(tmp_path, "trip_updates", updates, NOW)
    source = LocalBronzeStorage("local", tmp_path)
    publisher = LivePublisher(declaration_for("stm"), source, clock=lambda: NOW)
    observed = publisher.poll(NOW)
    assert observed.trip_updates is not None
    assert [stop.stop_id for stop in observed.trip_updates[0].stops] == [
        "common",
        "past",
        "dwelling",
    ]
    monkeypatch.setattr(publisher, "poll", lambda _: observed)
    dest = LocalBronzeStorage("local", tmp_path / "published")
    publisher.run(dest, "", once=True)

    main = json.loads(dest.read_bytes("live/v2/stm.json"))
    assert main["version"] == 2 and "trip_updates" not in main
    assert main["feeds"]["trip_updates"]["captured_at"] == NOW.isoformat()
    packed = dest.read_bytes("live/v2/stm/trips.bin")
    index = json.loads(dest.read_bytes("live/v2/stm/trips.json"))

    def read(scope):
        start, length = index["ranges"][scope]
        return json.loads(packed[start : start + length])

    assert read("trip:unassigned")["trip_id"] == "unassigned"
    assert [row[0] for row in read("stop:common")] == ["linked", "other"]
    assert [row["trip_id"] for row in read("line:24")] == ["linked"]
    assert "stop:past" not in index["ranges"]
    assert [row[0] for row in read("stop:dwelling")] == ["linked"]

    # A scoped publication failure must leave the main city report available.
    small = MemoryPublicationTarget()
    outcome = LivePublication([TargetSpec(small)], max_trip_bundle_bytes=1).publish(observed, NOW)
    assert not outcome.ok
    assert json.loads(small.objects["live/v2/stm.json"].body)["version"] == 2
    assert "live/v2/stm/trips.json" not in small.objects


def test_installer_dry_check_requires_real_movement_captures(tmp_path):
    source = LocalBronzeStorage("local", tmp_path / "empty")
    publisher = LivePublisher(declaration_for("stm"), source)
    dest = LocalBronzeStorage("local", tmp_path / "scratch")
    with pytest.raises(SystemExit) as error:
        publisher.run(dest, "", once=True, require_captures=True)
    assert error.value.code == NO_CAPTURES_EXIT_CODE
    assert NO_CAPTURES_EXIT_CODE not in {0, 1, 2, 124, 126, 127}
    assert NO_CAPTURES_EXIT_CODE < 128
    assert not dest.exists("live/v2/stm.json")


def test_installer_dry_check_fails_when_a_capture_exists_and_cannot_be_read(tmp_path):
    raw_root = tmp_path / "raw"
    capture(raw_root, "vehicle_positions", message(), NOW).write_bytes(b"not-a-protobuf")
    capture(raw_root, "trip_updates", message(), NOW)
    publisher = LivePublisher(
        declaration_for("stm"), LocalBronzeStorage("local", raw_root), clock=lambda: NOW
    )
    dest = LocalBronzeStorage("local", tmp_path / "scratch")
    with pytest.raises(SystemExit) as error:
        publisher.run(dest, "", once=True, require_captures=True)
    # An unreadable capture is not told apart from a reader broken by the release.
    assert error.value.code == 1
    assert not dest.exists("live/v2/stm.json")


def test_installer_dry_check_keeps_general_failure_for_storage_and_publication_errors(tmp_path):
    class _FailingSource(LocalBronzeStorage):
        def list_keys(self, prefix: str):
            err = ObjectStorageError(f"Failed to list {prefix}")
            err.__cause__ = ClientError({"Error": {"Code": "AccessDenied"}}, "ListObjectsV2")
            raise err

    source_publisher = LivePublisher(
        declaration_for("stm"), _FailingSource("local", tmp_path / "raw"), clock=lambda: NOW
    )
    dest = LocalBronzeStorage("local", tmp_path / "scratch")
    with pytest.raises(SystemExit) as storage_error:
        source_publisher.run(dest, "", once=True, require_captures=True)
    assert storage_error.value.code == 1
    assert not dest.exists("live/v2/stm.json")

    raw_root = tmp_path / "valid-raw"
    capture(raw_root, "vehicle_positions", message(), NOW)
    capture(raw_root, "trip_updates", message(), NOW)

    class _FailingDestination(LocalBronzeStorage):
        def put_overwrite(
            self, storage_path: str, body: bytes, *, content_type: str = "application/json"
        ) -> str:
            raise OSError("disk full")

    publish_publisher = LivePublisher(
        declaration_for("stm"), LocalBronzeStorage("local", raw_root), clock=lambda: NOW
    )
    with pytest.raises(SystemExit) as publish_error:
        publish_publisher.run(
            _FailingDestination("local", tmp_path / "broken-dest"),
            "",
            once=True,
            require_captures=True,
        )
    assert publish_error.value.code == 1

    ok_dest = LocalBronzeStorage("local", tmp_path / "ok-dest")
    publish_publisher.run(ok_dest, "", once=True, require_captures=True)
    assert ok_dest.exists("live/v2/stm.json")


class _CountingStorage(LocalBronzeStorage):
    def __init__(self, root: Path):
        super().__init__("local", root)
        object.__setattr__(self, "list_calls", [])
        object.__setattr__(self, "read_calls", [])

    def list_keys(self, prefix: str):
        self.list_calls.append(prefix)  # type: ignore[attr-defined]
        return super().list_keys(prefix)

    def read_bytes(self, storage_path: str) -> bytes:
        self.read_calls.append(storage_path)  # type: ignore[attr-defined]
        return super().read_bytes(storage_path)


def _write_pointer(
    path: Path,
    city: str,
    updated_at: datetime,
    feeds: dict[str, dict[str, object]],
) -> None:
    path.write_text(
        json.dumps(
            {
                "provider": city,
                "updated_at": updated_at.isoformat(),
                "feeds": feeds,
            }
        ),
        encoding="utf-8",
    )


def test_capture_pointer_eliminates_list_keys_and_reads_exact_objects(tmp_path):
    now = datetime(2026, 11, 23, 14, 20, 30, tzinfo=UTC)
    vehicles = message()
    entity = vehicles.entity.add(id="veh-1")
    entity.vehicle.position.latitude = 45.5
    entity.vehicle.position.longitude = -73.6
    entity.vehicle.vehicle.id = "40001"
    entity.vehicle.trip.trip_id = "trip-1"
    v_captured = now - timedelta(seconds=5)
    v_path = capture(tmp_path, "vehicle_positions", vehicles, v_captured)
    v_key = v_path.relative_to(tmp_path).as_posix()
    v_digest = sha256(v_path.read_bytes()).hexdigest()

    updates = message()
    update = updates.entity.add(id="upd-1").trip_update
    update.trip.trip_id = "trip-1"
    stop = update.stop_time_update.add(stop_id="stop-1", stop_sequence=1)
    stop.departure.time = int(now.timestamp()) + 300
    t_captured = now - timedelta(seconds=10)
    t_path = capture(tmp_path, "trip_updates", updates, t_captured)
    t_key = t_path.relative_to(tmp_path).as_posix()
    t_digest = sha256(t_path.read_bytes()).hexdigest()

    alert_body = json.dumps({"alerts": []}).encode()
    a_captured = now - timedelta(seconds=60)
    a_digest = sha256(alert_body).hexdigest()
    a_name = f"{a_captured:%Y%m%dT%H%M%S%fZ}__{a_digest[:12]}__i3_alerts.json"
    a_path = tmp_path / "stm" / "i3_alerts" / f"captured_at_utc={a_captured:%Y-%m-%d}" / a_name
    a_path.parent.mkdir(parents=True, exist_ok=True)
    a_path.write_bytes(alert_body)
    a_key = a_path.relative_to(tmp_path).as_posix()

    pointer = tmp_path / "heartbeat.json"
    _write_pointer(
        pointer,
        "stm",
        now,
        {
            "vehicle_positions": {
                "captured_at": v_captured.isoformat(),
                "key": v_key,
                "sha256": v_digest,
            },
            "trip_updates": {
                "captured_at": t_captured.isoformat(),
                "key": t_key,
                "sha256": t_digest,
            },
            "i3_alerts": {
                "captured_at": a_captured.isoformat(),
                "key": a_key,
                "sha256": a_digest,
            },
        },
    )

    storage = _CountingStorage(tmp_path)
    publisher = LivePublisher(declaration_for("stm"), storage, capture_state=pointer)
    snapshot = publisher.poll(now)

    assert storage.list_calls == []  # type: ignore[attr-defined]
    assert set(storage.read_calls) == {v_key, t_key, a_key}  # type: ignore[attr-defined]
    assert snapshot.feeds["vehicle_positions"].captured_at == v_captured.isoformat()
    assert snapshot.feeds["trip_updates"].captured_at == t_captured.isoformat()
    assert snapshot.feeds["i3_alerts"].captured_at == a_captured.isoformat()
    assert snapshot.vehicle_positions is not None and len(snapshot.vehicle_positions) == 1

    # Polling again before any new capture arrives performs zero list or get calls.
    next_poll = now + timedelta(seconds=20)
    _write_pointer(
        pointer,
        "stm",
        next_poll,
        {
            "vehicle_positions": {
                "captured_at": v_captured.isoformat(),
                "key": v_key,
                "sha256": v_digest,
            },
            "trip_updates": {
                "captured_at": t_captured.isoformat(),
                "key": t_key,
                "sha256": t_digest,
            },
            "i3_alerts": {
                "captured_at": a_captured.isoformat(),
                "key": a_key,
                "sha256": a_digest,
            },
        },
    )
    storage.read_calls.clear()  # type: ignore[attr-defined]
    publisher.poll(next_poll)
    assert storage.list_calls == []  # type: ignore[attr-defined]
    assert storage.read_calls == []  # type: ignore[attr-defined]


def test_capture_pointer_accepted_across_utc_hour_boundary_when_fresh(tmp_path):
    now = datetime(2026, 11, 23, 14, 0, 15, tzinfo=UTC)
    prev = now - timedelta(seconds=25)  # 13:59:50 UTC, still well inside the fresh window.
    vehicles = message()
    entity = vehicles.entity.add(id="veh-1")
    entity.vehicle.position.latitude = 45.5
    entity.vehicle.position.longitude = -73.6
    entity.vehicle.vehicle.id = "40001"
    prev_path = capture(tmp_path, "vehicle_positions", vehicles, prev)
    prev_key = prev_path.relative_to(tmp_path).as_posix()

    pointer = tmp_path / "heartbeat.json"
    _write_pointer(
        pointer,
        "stm",
        prev,
        {
            "vehicle_positions": {
                "captured_at": prev.isoformat(),
                "key": prev_key,
                "sha256": sha256(prev_path.read_bytes()).hexdigest(),
            }
        },
    )

    storage = _CountingStorage(tmp_path)
    publisher = LivePublisher(declaration_for("stm"), storage, capture_state=pointer)
    snapshot = publisher.poll(now)

    assert not any("vehicle_positions" in prefix for prefix in storage.list_calls)  # type: ignore[attr-defined]
    assert snapshot.feeds["vehicle_positions"].captured_at == prev.isoformat()
    assert prev_key in storage.read_calls  # type: ignore[attr-defined]


def _attempt_fixture(tmp_path: Path, now: datetime) -> tuple[Path, Path, datetime]:
    """A trip update capture shown 100 s ago and its pointer entry."""
    updates = message()
    updates.entity.add(id="upd-1").trip_update.trip.trip_id = "trip-1"
    shown = now - timedelta(seconds=100)
    path = capture(tmp_path, "trip_updates", updates, shown)
    return tmp_path / "heartbeat.json", path, shown


def _attempt_entry(
    path: Path, root: Path, captured: datetime, attempted: datetime, **extra: object
) -> dict[str, object]:
    return {
        "captured_at": captured.isoformat(),
        "key": path.relative_to(root).as_posix(),
        "sha256": sha256(path.read_bytes()).hexdigest(),
        "attempted_at": attempted.isoformat(),
        **extra,
    }


def test_live_answer_says_when_the_source_was_asked_and_why_it_failed(tmp_path):
    now = datetime(2026, 11, 23, 14, 0, 15, tzinfo=UTC)
    pointer, path, shown = _attempt_fixture(tmp_path, now)
    attempted = now - timedelta(seconds=8)
    _write_pointer(
        pointer,
        "stm",
        now - timedelta(seconds=2),
        {
            "trip_updates": _attempt_entry(
                path,
                tmp_path,
                shown,
                attempted,
                status="error",
                error="DecodeError",
                failure="source_unreadable",
            )
        },
    )
    storage = _CountingStorage(tmp_path)
    publisher = LivePublisher(declaration_for("stm"), storage, capture_state=pointer)
    feed = publisher.poll(now).feeds["trip_updates"]
    assert feed.captured_at == shown.isoformat()
    assert (feed.attempted_at, feed.attempt_failure) == (attempted.isoformat(), "source_unreadable")
    wire = feed.to_wire()
    assert (wire["attempted_at"], wire["attempt_failure"]) == (
        attempted.isoformat(),
        "source_unreadable",
    )


@pytest.mark.parametrize(
    ("case", "expected"),
    [
        ("succeeded", "attempted"),
        ("own_failure", "attempted"),
        ("newer_capture_not_shown", "attempted"),
        ("older_worker", "attempted"),
        ("old_attempt", "attempted"),
        ("unparseable_captured_at", "attempted"),
        ("old_heartbeat", None),
        ("no_heartbeat", None),
        ("other_city", None),
        ("future_heartbeat", None),
    ],
)
def test_live_answer_blames_the_source_only_when_the_heartbeat_shows_it(tmp_path, case, expected):
    now = datetime(2026, 11, 23, 14, 0, 15, tzinfo=UTC)
    pointer, path, shown = _attempt_fixture(tmp_path, now)
    attempted = now - timedelta(seconds=8)
    updated = now - timedelta(seconds=2)
    city = "stm"
    details: dict[str, object] = {
        "status": "error",
        "error": "DecodeError",
        "failure": "source_unreadable",
    }
    if case == "succeeded":
        details = {"status": "active", "error": None, "failure": None}
    elif case == "own_failure":
        details = {"status": "error", "error": "Concurrent object write", "failure": "capture"}
    elif case == "older_worker":
        details = {"status": "error", "error": "DecodeError"}
    elif case == "old_attempt":
        attempted = now - timedelta(seconds=600)
    elif case == "old_heartbeat":
        updated = now - timedelta(seconds=600)
    elif case == "other_city":
        city = "sto"
    elif case == "future_heartbeat":
        updated = now + timedelta(seconds=60)
    entry = _attempt_entry(path, tmp_path, shown, attempted, **details)
    if case == "newer_capture_not_shown":
        # The worker holds a newer file than the answer shows: the gap is on this side.
        entry["captured_at"] = (now - timedelta(seconds=40)).isoformat()
        del entry["key"]
    elif case == "unparseable_captured_at":
        entry["captured_at"] = "not-a-timestamp"
        del entry["key"]
    if case != "no_heartbeat":
        _write_pointer(pointer, city, updated, {"trip_updates": entry})
    storage = _CountingStorage(tmp_path)
    publisher = LivePublisher(declaration_for("stm"), storage, capture_state=pointer)
    feed = publisher.poll(now).feeds["trip_updates"]
    assert feed.captured_at == shown.isoformat()
    assert feed.attempted_at == (attempted.isoformat() if expected else None)
    assert feed.attempt_failure is None
    assert "attempt_failure" not in feed.to_wire()
    if expected is None:
        assert "attempted_at" not in feed.to_wire()


@pytest.mark.parametrize("mode", ["missing", "corrupt", "stale", "missing_key"])
def test_capture_pointer_falls_back_to_list_keys_when_unusable(tmp_path, mode):
    now = datetime(2026, 11, 23, 14, 0, 15, tzinfo=UTC)
    v_captured = now - timedelta(seconds=5)
    vehicles = message()
    entity = vehicles.entity.add(id="veh-1")
    entity.vehicle.position.latitude = 45.5
    entity.vehicle.position.longitude = -73.6
    entity.vehicle.vehicle.id = "40001"
    v_path = capture(tmp_path, "vehicle_positions", vehicles, v_captured)

    pointer = tmp_path / "heartbeat.json"
    if mode == "corrupt":
        pointer.write_text("{not-json", encoding="utf-8")
    elif mode == "stale":
        old = now - timedelta(seconds=120)
        old_path = capture(tmp_path, "vehicle_positions", vehicles, old)
        _write_pointer(
            pointer,
            "stm",
            old,
            {
                "vehicle_positions": {
                    "captured_at": old.isoformat(),
                    "key": old_path.relative_to(tmp_path).as_posix(),
                    "sha256": sha256(old_path.read_bytes()).hexdigest(),
                }
            },
        )
    elif mode == "missing_key":
        # Pointer names a fresh key absent from storage; fallback must find v_path.
        ghost_captured = now - timedelta(seconds=2)
        ghost_digest = sha256(b"absent").hexdigest()
        ghost_key = (
            f"stm/vehicle_positions/captured_at_utc={ghost_captured:%Y-%m-%d}/"
            f"{ghost_captured:%Y%m%dT%H%M%S%fZ}__{ghost_digest[:12]}__vehicle_positions.pb"
        )
        _write_pointer(
            pointer,
            "stm",
            now,
            {
                "vehicle_positions": {
                    "captured_at": ghost_captured.isoformat(),
                    "key": ghost_key,
                    "sha256": ghost_digest,
                }
            },
        )

    storage = _CountingStorage(tmp_path)
    publisher = LivePublisher(declaration_for("stm"), storage, capture_state=pointer)
    snapshot = publisher.poll(now)

    assert any("vehicle_positions" in prefix for prefix in storage.list_calls)  # type: ignore[attr-defined]
    assert snapshot.feeds["vehicle_positions"].captured_at == v_captured.isoformat()
    assert snapshot.feeds["vehicle_positions"].read_failed is False
    assert v_path.relative_to(tmp_path).as_posix() in storage.read_calls  # type: ignore[attr-defined]


def test_unchanged_trip_partitions_skip_put_and_republish_on_change_or_failure(monkeypatch):
    target = MemoryPublicationTarget()
    fail_next: set[str] = set()
    real_put = target.put

    def tracked_put(key: str, body: bytes, *, content_type: str = "application/json") -> str:
        if key in fail_next:
            fail_next.remove(key)
            raise OSError("transient write error")
        return real_put(key, body, content_type=content_type)

    monkeypatch.setattr(target, "put", tracked_put)
    publication = LivePublication([TargetSpec(target)])

    updates = (
        LiveTripUpdate(
            trip_id="trip-1",
            route_id="24",
            direction_id=0,
            start_date="20261123",
            start_time="14:00:00",
            relationship=0,
            delay=0,
            stops=(
                LiveStopUpdate(
                    stop_id="stop-1",
                    sequence=1,
                    arrival=None,
                    departure=int(NOW.timestamp()) + 600,
                    arrival_delay=None,
                    departure_delay=0,
                    relationship=0,
                ),
            ),
        ),
    )
    feed_t1 = FeedStatus(
        family="trip_updates",
        captured_at=NOW.isoformat(),
        source_at=NOW.isoformat(),
        fresh_for_seconds=90,
        source_lag_seconds=0,
        read_failed=False,
        expected_every_seconds=30,
        bytes=128,
    )
    snap_t1 = LiveSnapshot(
        city="stm",
        stable_vehicle_ids=None,
        feeds={"trip_updates": feed_t1},
        vehicle_positions=None,
        trip_updates=updates,
        alerts=None,
    )

    # Initial publish writes snapshot, trips.bin and trips.json.
    assert publication.publish(snap_t1, NOW).ok
    assert [write.key for write in target.writes] == [
        "live/v2/stm.json",
        "live/v2/stm/trips.bin",
        "live/v2/stm/trips.json",
    ]
    first_index = json.loads(target.objects["live/v2/stm/trips.json"].body)
    assert first_index["etag"]

    # Identical payload and feed metadata skip every write.
    target.writes.clear()
    assert publication.publish(snap_t1, NOW).ok
    assert target.writes == []

    # New capture timestamp with identical trip updates skips trips.bin and reuses its ETag.
    feed_t2 = replace(feed_t1, captured_at=(NOW + timedelta(seconds=30)).isoformat())
    snap_t2 = replace(snap_t1, feeds={"trip_updates": feed_t2})
    assert publication.publish(snap_t2, NOW + timedelta(seconds=30)).ok
    assert [write.key for write in target.writes] == [
        "live/v2/stm.json",
        "live/v2/stm/trips.json",
    ]
    second_index = json.loads(target.objects["live/v2/stm/trips.json"].body)
    assert second_index["etag"] == first_index["etag"]
    assert second_index["feed"]["captured_at"] == feed_t2.captured_at

    # When bytes change and trips.bin fails, digest is not updated so the retry writes both.
    changed_updates = (replace(updates[0], delay=120),)
    feed_t3 = replace(feed_t1, captured_at=(NOW + timedelta(seconds=60)).isoformat())
    snap_t3 = replace(snap_t1, feeds={"trip_updates": feed_t3}, trip_updates=changed_updates)
    target.writes.clear()
    fail_next.add("live/v2/stm/trips.bin")
    failed = publication.publish(snap_t3, NOW + timedelta(seconds=60))
    assert not failed.ok
    assert [write.key for write in target.writes] == ["live/v2/stm.json"]

    target.writes.clear()
    assert publication.publish(snap_t3, NOW + timedelta(seconds=60)).ok
    assert [write.key for write in target.writes] == [
        "live/v2/stm/trips.bin",
        "live/v2/stm/trips.json",
    ]
    third_index = json.loads(target.objects["live/v2/stm/trips.json"].body)
    assert third_index["etag"] != first_index["etag"]


def test_publication_skips_unchanged_snapshot_and_retries_after_failure(monkeypatch):
    target = MemoryPublicationTarget()
    attempts: list[str] = []
    fail_first = True
    real_put = target.put

    def tracked_put(key: str, body: bytes, *, content_type: str = "application/json") -> str:
        nonlocal fail_first
        attempts.append(key)
        if fail_first:
            fail_first = False
            raise OSError("temporary failure")
        return real_put(key, body, content_type=content_type)

    monkeypatch.setattr(target, "put", tracked_put)
    publication = LivePublication([TargetSpec(target)])

    base_feed = FeedStatus(
        family="vehicle_positions",
        captured_at=NOW.isoformat(),
        source_at=NOW.isoformat(),
        fresh_for_seconds=60,
        source_lag_seconds=0,
        read_failed=False,
        expected_every_seconds=20,
        bytes=64,
    )
    base_snapshot = LiveSnapshot(
        city="stm",
        stable_vehicle_ids=None,
        feeds={"vehicle_positions": base_feed},
        vehicle_positions=(),
        trip_updates=None,
        alerts=None,
    )
    updated_snapshot = replace(
        base_snapshot,
        feeds={
            "vehicle_positions": replace(
                base_feed, captured_at=(NOW + timedelta(seconds=20)).isoformat()
            )
        },
    )

    # Tick 1 failed, tick 2 retried and succeeded, tick 3 skipped identical snapshot,
    # tick 4 republished after captured_at changed.
    assert not publication.publish(base_snapshot, NOW).ok
    assert publication.publish(base_snapshot, NOW).ok
    assert publication.publish(base_snapshot, NOW).ok
    assert publication.publish(updated_snapshot, NOW).ok
    assert attempts == ["live/v2/stm.json", "live/v2/stm.json", "live/v2/stm.json"]
    final_doc = json.loads(target.objects["live/v2/stm.json"].body)
    assert (
        final_doc["feeds"]["vehicle_positions"]["captured_at"]
        == (NOW + timedelta(seconds=20)).isoformat()
    )


def test_capture_read_storage_error_logs_location_and_formatted_cause(tmp_path, caplog):
    class _FailingStorage(LocalBronzeStorage):
        def list_keys(self, prefix: str):
            err = ObjectStorageError(
                f"Failed to list {prefix} via https://u:s3cret@r2.invalid/?X-Amz-Signature=abc"
            )
            err.__cause__ = ClientError({"Error": {"Code": "AccessDenied"}}, "ListObjectsV2")
            raise err

    publisher = LivePublisher(declaration_for("stm"), _FailingStorage("local", tmp_path))
    with caplog.at_level(logging.WARNING, logger="transit_ops.live.playback"):
        snapshot = publisher.poll(NOW)
    assert snapshot.feeds["vehicle_positions"].read_failed is True
    assert any(
        "S3 ListObjectsV2 failed (AccessDenied)" in record.getMessage()
        and "vehicle_positions" in record.getMessage()
        for record in caplog.records
    )
    assert "s3cret" not in caplog.text
    assert "X-Amz-Signature" not in caplog.text


def test_linux_service_units_expose_world_readable_capture_state():
    ops_dir = Path(__file__).resolve().parents[1] / "ops" / "linux"
    capture_unit = (ops_dir / "transit-capture@.service").read_text(encoding="utf-8")
    live_unit = (ops_dir / "transit-live@.service").read_text(encoding="utf-8")
    assert "RuntimeDirectory=transit-capture-%i" in capture_unit
    assert "RuntimeDirectoryMode=0755" in capture_unit
    assert "--heartbeat /run/transit-capture-%i/heartbeat.json" in capture_unit
    assert "--capture-state /run/transit-capture-%i/heartbeat.json" in live_unit


def test_vehicles_resolve_route_id_and_route_type_from_schedule_when_raw_route_is_unpublished():
    from transit_ops.live.playback import _vehicles

    manifest = declaration_for("calgary")
    message = FeedMessage()
    message.header.gtfs_realtime_version = "2.0"
    message.header.timestamp = int(NOW.timestamp())

    bus = message.entity.add(id="bus-1").vehicle
    bus.vehicle.id = "v-bus"
    bus.trip.trip_id = "trip-bus"
    bus.position.latitude = 51.045
    bus.position.longitude = -114.07

    # Even if a stray CTrain (route_type 0) appeared with trip_id only, gap exclusion filters it.
    lrt = message.entity.add(id="lrt-1").vehicle
    lrt.vehicle.id = "v-lrt"
    lrt.trip.trip_id = "trip-lrt"
    lrt.position.latitude = 51.046
    lrt.position.longitude = -114.071

    rows = _vehicles(
        message,
        NOW,
        NOW,
        manifest,
        route_types={"301": 3, "201": 0},
        trip_routes={"trip-bus": "301", "trip-lrt": "201"},
    )
    assert len(rows) == 1
    assert rows[0].trip_id == "trip-bus"
    assert rows[0].route_id == "301"
    assert rows[0].route_type == 3


def test_live_publisher_writes_local_offset_pause_window_during_quiet_hours(tmp_path):
    """During a declared quiet_hours pause, every feed carries the local-offset pause window."""
    from transit_ops.providers.declaration import QuietHours

    manifest = declaration_for("translink")
    publisher = LivePublisher(manifest, LocalBronzeStorage("local", tmp_path))
    target = MemoryPublicationTarget()
    publication = LivePublication([TargetSpec(target)])

    # 2026-12-26 02:14 Vancouver time (BC stays at UTC-7 all year -> 09:14 UTC).
    during = datetime(2026, 12, 26, 9, 14, 0, tzinfo=UTC)
    paused_snapshot = publisher.poll(during)
    expected = {
        "from": "2026-12-26T02:00:00-07:00",
        "until": "2026-12-26T04:00:00-07:00",
    }
    assert publication.publish(paused_snapshot, during).ok
    live_doc = json.loads(target.objects["live/v2/translink.json"].body)
    trips_doc = json.loads(target.objects["live/v2/translink/trips.json"].body)
    for feed_doc in live_doc["feeds"].values():
        assert feed_doc["paused"] == expected
    assert trips_doc["feed"]["paused"] == expected

    # Right after the pause ends (04:00:30 Vancouver time), before the first post-pause
    # capture arrives, every feed keeps paused for up to one poll interval plus 60 s.
    just_after = datetime(2026, 12, 26, 11, 0, 30, tzinfo=UTC)
    grace_snapshot = publisher.poll(just_after)
    for feed_doc in grace_snapshot.to_public_wire()["feeds"].values():
        assert feed_doc["paused"] == expected

    # As soon as vehicle_positions receives its first capture after 04:00 (04:00:47),
    # that feed clears paused while trip_updates and service_alerts wait for theirs.
    first_vp = datetime(2026, 12, 26, 11, 0, 47, tzinfo=UTC)
    vp, _, _ = _translink_captures(first_vp)
    capture(tmp_path, "vehicle_positions", vp, first_vp, city="translink")
    partial_doc = publisher.poll(datetime(2026, 12, 26, 11, 0, 50, tzinfo=UTC)).to_public_wire()
    assert "paused" not in partial_doc["feeds"]["vehicle_positions"]
    assert partial_doc["feeds"]["trip_updates"]["paused"] == expected
    assert partial_doc["feeds"]["service_alerts"]["paused"] == expected

    # Without any post-pause capture, each feed drops paused once its grace (interval + 60 s)
    # ends: vehicles 04:03:30 (150+60 s), trips 04:06:00 (300+60 s), alerts 04:21:00 (1200+60 s).
    empty_publisher = LivePublisher(manifest, LocalBronzeStorage("local", tmp_path / "no-resume"))
    at_04_03_30 = empty_publisher.poll(
        datetime(2026, 12, 26, 11, 3, 30, tzinfo=UTC)
    ).to_public_wire()
    assert "paused" not in at_04_03_30["feeds"]["vehicle_positions"]
    assert at_04_03_30["feeds"]["trip_updates"]["paused"] == expected
    assert at_04_03_30["feeds"]["service_alerts"]["paused"] == expected
    at_04_06_00 = empty_publisher.poll(
        datetime(2026, 12, 26, 11, 6, 0, tzinfo=UTC)
    ).to_public_wire()
    assert "paused" not in at_04_06_00["feeds"]["trip_updates"]
    assert at_04_06_00["feeds"]["service_alerts"]["paused"] == expected
    at_04_21_00 = empty_publisher.poll(
        datetime(2026, 12, 26, 11, 21, 0, tzinfo=UTC)
    ).to_public_wire()
    assert "paused" not in at_04_21_00["feeds"]["service_alerts"]

    # Wrap-past-midnight quiet_hours (23:00 to 05:00) resolves start on the prior local day.
    wrapping = manifest.model_copy(
        update={"quiet_hours": QuietHours(start_local="23:00", end_local="05:00")}
    )
    wrap_publisher = LivePublisher(wrapping, LocalBronzeStorage("local", tmp_path))
    after_midnight = datetime(2026, 12, 26, 8, 30, 0, tzinfo=UTC)  # 01:30 -07:00
    wrap_doc = wrap_publisher.poll(after_midnight).to_public_wire()
    assert wrap_doc["feeds"]["vehicle_positions"]["paused"] == {
        "from": "2026-12-25T23:00:00-07:00",
        "until": "2026-12-26T05:00:00-07:00",
    }

    # Slower quiet_hours (with interval_seconds set) is not a pause.
    slower = manifest.model_copy(
        update={
            "quiet_hours": QuietHours(
                start_local="02:00", end_local="04:00", interval_seconds=300
            )
        }
    )
    slower_publisher = LivePublisher(slower, LocalBronzeStorage("local", tmp_path))
    slower_doc = slower_publisher.poll(during).to_public_wire()
    assert "paused" not in slower_doc["feeds"]["vehicle_positions"]


def _translink_captures(captured: datetime) -> tuple[FeedMessage, FeedMessage, FeedMessage]:
    vp = FeedMessage()
    vp.header.gtfs_realtime_version = "2.0"
    vp.header.timestamp = int(captured.timestamp()) - 5
    ent = vp.entity.add(id="v1")
    ent.vehicle.vehicle.id = "9101"
    ent.vehicle.trip.trip_id = "T1"
    ent.vehicle.trip.route_id = "99"
    ent.vehicle.position.latitude = 49.26
    ent.vehicle.position.longitude = -123.12

    tu = FeedMessage()
    tu.header.gtfs_realtime_version = "2.0"
    tu.header.timestamp = int(captured.timestamp()) - 5
    upd = tu.entity.add(id="u1").trip_update
    upd.trip.trip_id = "T1"
    upd.trip.route_id = "99"
    stop = upd.stop_time_update.add(stop_id="50001", stop_sequence=1)
    stop.departure.time = int(captured.timestamp()) + 300
    stop.departure.delay = 60

    al = FeedMessage()
    al.header.gtfs_realtime_version = "2.0"
    al.header.timestamp = int(captured.timestamp()) - 5
    alert = al.entity.add(id="a1").alert
    alert.header_text.translation.add(text="Night work", language="en")
    return vp, tu, al


def test_live_publisher_restart_during_pause_recovers_from_spool_or_storage(tmp_path):
    """A restart >1 h into quiet hours recovers pre-pause readings from spool or storage."""
    from transit_ops.raw_spool import RawSpool, feed_kinds

    manifest = declaration_for("translink")
    before_pause = datetime(2026, 12, 26, 8, 58, 0, tzinfo=UTC)  # 01:58 -07:00
    restart_at = datetime(2026, 12, 26, 10, 33, 0, tzinfo=UTC)  # 03:33 -07:00
    expected_pause = {
        "from": "2026-12-26T02:00:00-07:00",
        "until": "2026-12-26T04:00:00-07:00",
    }
    vp, tu, al = _translink_captures(before_pause)

    # 1. Pre-pause captures still in local spool: recover without touching raw storage.
    spool_root = tmp_path / "spool"
    raw_empty = tmp_path / "raw-empty"
    spool = RawSpool(spool_root, "translink", max_bytes=10 * 1024 * 1024, max_packed_hours=6)
    for endpoint, msg in (
        ("vehicle_positions", vp),
        ("trip_updates", tu),
        ("service_alerts", al),
    ):
        capture(spool_root, endpoint, msg, before_pause, city="translink")
        spool.record_poll(endpoint, datetime(2026, 12, 26, 10, 0, 0, tzinfo=UTC), "not_scheduled")

    list_calls: list[str] = []

    class TrackingRaw(LocalBronzeStorage):
        def list_keys(self, prefix: str):
            list_calls.append(prefix)
            return super().list_keys(prefix)

    publisher_spool = LivePublisher(
        manifest, TrackingRaw("local", raw_empty), raw_spool=spool_root
    )
    snap_spool = publisher_spool.poll(restart_at)
    assert list_calls == []
    assert snap_spool.vehicle_positions is not None and len(snap_spool.vehicle_positions) == 1
    assert snap_spool.trip_updates is not None and len(snap_spool.trip_updates) == 1
    assert snap_spool.alerts is not None and len(snap_spool.alerts) == 1
    for feed_doc in snap_spool.to_public_wire()["feeds"].values():
        assert feed_doc["captured_at"] == before_pause.isoformat()
        assert feed_doc["paused"] == expected_pause

    # 2. Spool has only quiet polls, raw storage holds loose pre-pause captures.
    spool_polls_only = tmp_path / "spool-polls-only"
    raw_loose = tmp_path / "raw-loose"
    spool2 = RawSpool(
        spool_polls_only, "translink", max_bytes=10 * 1024 * 1024, max_packed_hours=6
    )
    for endpoint, msg in (
        ("vehicle_positions", vp),
        ("trip_updates", tu),
        ("service_alerts", al),
    ):
        capture(raw_loose, endpoint, msg, before_pause, city="translink")
        spool2.record_poll(endpoint, datetime(2026, 12, 26, 10, 0, 0, tzinfo=UTC), "not_scheduled")

    publisher_loose = LivePublisher(
        manifest, LocalBronzeStorage("local", raw_loose), raw_spool=spool_polls_only
    )
    snap_loose = publisher_loose.poll(restart_at)
    assert snap_loose.vehicle_positions is not None and len(snap_loose.vehicle_positions) == 1
    assert snap_loose.trip_updates is not None and len(snap_loose.trip_updates) == 1
    assert snap_loose.feeds["vehicle_positions"].captured_at == before_pause.isoformat()
    assert snap_loose.feeds["vehicle_positions"].paused is not None

    # 3. Spool was pruned after shipping the 08:xx hour pack to raw storage.
    raw_packed_root = tmp_path / "raw-packed"
    raw_packed_root.mkdir()
    raw_packed = LocalBronzeStorage("local", raw_packed_root)
    shipped, failed = spool.flush(
        raw_packed,
        feed_kinds(manifest),
        before=datetime(2026, 12, 26, 9, 5, 0, tzinfo=UTC),
    )
    assert len(shipped) == 3 and not failed
    publisher_packed = LivePublisher(manifest, raw_packed, raw_spool=spool_polls_only)
    snap_packed = publisher_packed.poll(restart_at)
    assert snap_packed.vehicle_positions is not None and len(snap_packed.vehicle_positions) == 1
    assert snap_packed.trip_updates is not None and len(snap_packed.trip_updates) == 1
    assert snap_packed.alerts is not None and len(snap_packed.alerts) == 1
    for feed_doc in snap_packed.to_public_wire()["feeds"].values():
        assert feed_doc["captured_at"] == before_pause.isoformat()
        assert feed_doc["paused"] == expected_pause

    # 4. Neither spool nor storage has any capture: publish paused snapshot with no readings
    # and do not re-list raw storage on subsequent ticks during the same pause.
    empty_list_calls: list[str] = []

    class EmptyTrackingRaw(LocalBronzeStorage):
        def list_keys(self, prefix: str):
            empty_list_calls.append(prefix)
            return super().list_keys(prefix)

    publisher_none = LivePublisher(
        manifest, EmptyTrackingRaw("local", tmp_path / "raw-none"), raw_spool=spool_polls_only
    )
    target = MemoryPublicationTarget()
    publication = LivePublication([TargetSpec(target)])
    snap_none = publisher_none.poll(restart_at)
    assert publication.publish(snap_none, restart_at).ok
    live_doc = json.loads(target.objects["live/v2/translink.json"].body)
    trips_doc = json.loads(target.objects["live/v2/translink/trips.json"].body)
    assert live_doc["vehicle_positions"] is None
    assert live_doc["alerts"] is None
    for feed_doc in live_doc["feeds"].values():
        assert feed_doc["captured_at"] is None
        assert feed_doc["paused"] == expected_pause
    assert trips_doc["feed"]["captured_at"] is None
    assert trips_doc["feed"]["paused"] == expected_pause
    assert trips_doc["ranges"] == {}

    first_lists = len(empty_list_calls)
    assert first_lists > 0
    publisher_none.poll(restart_at + timedelta(seconds=60))
    assert len(empty_list_calls) == first_lists
