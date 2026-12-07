from datetime import UTC, datetime, timedelta

import pytest
from google.transit.gtfs_realtime_pb2 import FeedMessage, VehiclePosition

from transit_ops.clean_day_inputs import declaration_for
from transit_ops.clean_day_realtime import DayCapture, source_second
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.live.playback import LivePublisher, _trip_updates, _vehicles
from transit_ops.live.trip_instances import position_publication

CAPTURED = datetime(2026, 12, 4, 18, 0, 5, tzinfo=UTC)
HEADER = CAPTURED - timedelta(seconds=12)
# A vehicle clock counting from 1970, beside an accurate feed clock.
BROKEN_CLOCK = 11_199_232


def _manifest(*hidden: str):
    manifest = declaration_for("stm")
    realtime = manifest.realtime.model_copy(update={"unpublished_vehicle_fields": list(hidden)})
    return manifest.model_copy(update={"realtime": realtime})


def _vehicle_feed(**fields: object) -> FeedMessage:
    feed = FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    feed.header.timestamp = int(HEADER.timestamp())
    vehicle = feed.entity.add(id="bus").vehicle
    vehicle.vehicle.id = "bus-1"
    vehicle.trip.trip_id = "trip"
    vehicle.position.latitude, vehicle.position.longitude = 45.5, -73.6
    for name, value in fields.items():
        if name == "direction_id":
            vehicle.trip.direction_id = value  # type: ignore[assignment]
        else:
            setattr(vehicle, name, value)
    return feed


@pytest.mark.parametrize(
    ("timestamp", "header", "observed", "published"),
    [
        (int(CAPTURED.timestamp()) - 30, HEADER, CAPTURED - timedelta(seconds=30), None),
        (BROKEN_CLOCK, HEADER, HEADER, HEADER),
        (BROKEN_CLOCK, datetime(1970, 5, 10, tzinfo=UTC), None, CAPTURED),
        (0, HEADER, HEADER, HEADER),
    ],
    ids=["plausible vehicle clock", "broken vehicle clock", "both clocks broken", "no clock"],
)
def test_broken_vehicle_clock_gives_way_to_the_feed_clock(timestamp, header, observed, published):
    [row] = _vehicles(_vehicle_feed(timestamp=timestamp), CAPTURED, header, _manifest())
    assert row.observed_at == (observed.isoformat() if observed else None)
    assert position_publication(row, CAPTURED) == (published or observed)


def test_broken_update_clock_gives_way_to_the_feed_clock():
    feed = FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    for entity_id, stamp in (("broken", BROKEN_CLOCK), ("plausible", int(HEADER.timestamp()) - 5)):
        update = feed.entity.add(id=entity_id).trip_update
        update.trip.trip_id = entity_id
        update.timestamp = stamp
    broken, plausible = _trip_updates(feed, CAPTURED, HEADER)
    assert broken.published_at == int(HEADER.timestamp())
    assert plausible.published_at == int(HEADER.timestamp()) - 5


def test_source_second_keeps_plausible_clocks_and_never_runs_past_capture():
    captured = int(CAPTURED.timestamp())
    assert source_second(captured - 60, 7, captured) == captured - 60
    assert source_second(captured + 60, 7, captured) == captured
    assert source_second(BROKEN_CLOCK, 7, captured) == 7
    assert source_second(captured + 2 * 86_400, 7, captured) == 7
    assert source_second(0, 7, captured) == 7


@pytest.mark.parametrize(
    ("fields", "hidden", "status"),
    [
        ({"current_stop_sequence": 4}, (), VehiclePosition.IN_TRANSIT_TO),
        ({"stop_id": "s4"}, (), VehiclePosition.IN_TRANSIT_TO),
        (
            {"current_stop_sequence": 4, "current_status": VehiclePosition.STOPPED_AT},
            (),
            VehiclePosition.STOPPED_AT,
        ),
        (
            {"current_stop_sequence": 4, "current_status": VehiclePosition.INCOMING_AT},
            (),
            VehiclePosition.INCOMING_AT,
        ),
        ({}, (), None),
        ({"current_stop_sequence": 4}, ("current_status",), None),
        ({"current_stop_sequence": 4}, ("stop",), None),
    ],
    ids=[
        "omitted beside a sequence",
        "omitted beside a stop id",
        "stopped",
        "incoming",
        "no stop to travel to",
        "status unpublished",
        "stop unpublished",
    ],
)
def test_omitted_stop_status_reads_as_its_declared_default(fields, hidden, status):
    [row] = _vehicles(_vehicle_feed(**fields), CAPTURED, HEADER, _manifest(*hidden))
    assert row.status == status


@pytest.mark.parametrize(("sent", "read"), [(0, 0), (1, 1), (11, None)])
def test_direction_outside_gtfs_values_is_not_published(sent, read):
    [row] = _vehicles(_vehicle_feed(direction_id=sent), CAPTURED, HEADER, _manifest())
    assert row.direction_id == read
    feed = FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    update = feed.entity.add(id="trip").trip_update
    update.trip.trip_id = "trip"
    update.trip.direction_id = sent
    [trip] = _trip_updates(feed, CAPTURED, HEADER)
    assert trip.direction_id == read


def test_reading_never_duplicates_a_trip_from_extra_unnamed_updates(tmp_path):
    feed = FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    feed.header.timestamp = int(HEADER.timestamp())
    for trip_id in ("34194530", "", ""):
        update = feed.entity.add(id="34194530").trip_update
        update.trip.trip_id = trip_id
        update.stop_time_update.add(stop_sequence=1).arrival.delay = 60
    lone = feed.entity.add(id="41").trip_update
    lone.trip.route_id = "24"
    lone.stop_time_update.add(stop_sequence=1).arrival.delay = 30
    publisher = LivePublisher(declaration_for("stm"), LocalBronzeStorage("local", tmp_path))
    publisher._scheduled_trips = frozenset({"34194530", "41"})
    capture = DayCapture(
        "trip_updates", "trip_updates", CAPTURED, "attempt", feed.SerializeToString()
    )
    observation = publisher._read(capture)
    assert [row.trip_id for row in observation.rows] == ["34194530", "41"]


def test_vehicle_display_label_wire_omission_and_uniqueness():
    feed = FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    feed.header.timestamp = int(HEADER.timestamp())
    for eid, vid, lbl in (
        ("e1", "uuid-1", "101"),
        ("e2", "uuid-2", "uuid-2"),
        ("e3", "uuid-3", "dup"),
        ("e4", "uuid-4", "dup"),
    ):
        v = feed.entity.add(id=eid).vehicle
        v.vehicle.id = vid
        v.vehicle.label = lbl
        v.position.latitude, v.position.longitude = 45.5, -73.6

    # Unlabelled declaration omits "label" from every wire object.
    plain_rows = _vehicles(feed, CAPTURED, HEADER, _manifest())
    assert all("label" not in row.to_wire() for row in plain_rows)

    # Labelled declaration emits "label" only for unique labels differing from vehicle_id.
    labelled_manifest = _manifest()
    labelled_manifest = labelled_manifest.model_copy(
        update={
            "realtime": labelled_manifest.realtime.model_copy(
                update={"vehicle_label_source": "label"}
            )
        }
    )
    labelled_rows = _vehicles(feed, CAPTURED, HEADER, labelled_manifest)
    wires = {row.id: row.to_wire() for row in labelled_rows}
    assert wires["e1"]["label"] == "101"
    assert "label" not in wires["e2"]
    assert "label" not in wires["e3"]
    assert "label" not in wires["e4"]
