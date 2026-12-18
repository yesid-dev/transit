"""realtime_scope "static": a city keeps only its own services from a shared realtime feed."""

import json
from datetime import UTC, date, datetime, timedelta
from hashlib import sha256
from pathlib import Path
from types import MappingProxyType
from zipfile import ZipFile

import pytest
from google.transit.gtfs_realtime_pb2 import Alert, FeedMessage, TripDescriptor

from transit_ops.clean_day import CleanDay
from transit_ops.clean_day_inputs import clean_from_inputs, declaration_for, schedule_contexts
from transit_ops.clean_day_realtime import DayCapture
from transit_ops.core.models import ProviderManifest
from transit_ops.gtfs.rt_scope import alert_in_scope
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.live.models import LiveTripUpdate, LiveVehiclePosition
from transit_ops.live.playback import LivePublisher
from transit_ops.live.silent_trips import TripSpan
from transit_ops.live.trip_schedule import DaySchedule
from transit_ops.providers.alert_record import AlertRecord, InformedEntity
from transit_ops.providers.compat import manifest_from_declaration
from transit_ops.providers.declaration import load_declaration

PROVIDERS = Path(__file__).parents[1] / "config" / "providers"
# STO declares GTFS-RT vehicles, trip updates and alerts in America/Toronto.
CITY = "sto"
DAY = date(2026, 6, 1)
NOON = datetime(2026, 6, 1, 16, tzinfo=UTC)
LOCAL_TRIP = "local-1"
# Another municipality's services in the same feed, on a colliding short route "1".
FOREIGN_TRIP = "foreign-9"
FOREIGN_ADDED = "foreign-added"
FOREIGN_STOP = "X99"


def _manifest(scope: str) -> ProviderManifest:
    manifest = declaration_for(CITY)
    realtime = manifest.realtime.model_copy(update={"realtime_scope": scope})
    return manifest.model_copy(update={"realtime": realtime})


def _entity(
    route: str | None = None, trip: str | None = None, stop: str | None = None
) -> InformedEntity:
    return InformedEntity(None, route, None, stop, None, trip, {})


def _alert(*entities: InformedEntity) -> AlertRecord:
    record = AlertRecord.__new__(AlertRecord)
    object.__setattr__(record, "informed_entities", entities)
    return record


@pytest.mark.parametrize(
    ("entities", "kept"),
    [
        ((), True),
        ((_entity(),), True),  # Agency, mode or area only: not attributable.
        ((_entity(route="1"),), True),
        ((_entity(route="1", stop="s1"),), True),
        ((_entity(route="1", stop=FOREIGN_STOP),), False),  # Colliding route, foreign stop.
        ((_entity(trip=FOREIGN_TRIP),), False),
        ((_entity(stop=FOREIGN_STOP), _entity(stop="s2")), True),
        ((_entity(route="99"),), False),
    ],
)
def test_alert_scope_needs_one_informed_entity_naming_only_scheduled_services(
    entities: tuple[InformedEntity, ...], kept: bool
) -> None:
    assert (
        alert_in_scope(
            _alert(*entities),
            trip={LOCAL_TRIP}.__contains__,
            route={"1", "2"}.__contains__,
            stop={"s1", "s2"}.__contains__,
        )
        is kept
    )


def _edition(path: Path) -> dict[str, str]:
    with ZipFile(path, "w") as archive:
        archive.writestr("routes.txt", "route_id,route_short_name,route_type\n1,1,3\n")
        archive.writestr(
            "trips.txt", f"route_id,service_id,trip_id,direction_id\n1,s,{LOCAL_TRIP},0\n"
        )
        archive.writestr(
            "stops.txt",
            "stop_id,stop_name,stop_lat,stop_lon\n"
            + "".join(f"s{seq},Stop {seq},45.45,-75.7{seq}\n" for seq in range(1, 5)),
        )
        archive.writestr(
            "stop_times.txt",
            "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
            + "".join(
                f"{LOCAL_TRIP},{seq},s{seq},12:0{seq}:00,12:0{seq}:00\n" for seq in range(1, 5)
            ),
        )
        archive.writestr(
            "calendar_dates.txt",
            "service_id,date,exception_type\n"
            + "".join(f"s,{DAY + timedelta(days=offset):%Y%m%d},1\n" for offset in range(-1, 3)),
        )
    return {
        "effective_date": DAY.isoformat(),
        "path": path.name,
        "sha256": sha256(path.read_bytes()).hexdigest(),
    }


def _feed(captured: datetime) -> FeedMessage:
    feed = FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    feed.header.timestamp = int(captured.timestamp())
    return feed


def _vehicles(captured: datetime) -> bytes:
    feed = _feed(captured)
    for entity, vehicle_id, trip_id, longitude in (
        ("a", "local-bus", LOCAL_TRIP, -75.71),
        ("b", "foreign-bus", FOREIGN_TRIP, -75.5),
        ("c", "foreign-idle", None, -75.6),
    ):
        vehicle = feed.entity.add(id=entity).vehicle
        vehicle.vehicle.id = vehicle_id
        vehicle.timestamp = int(captured.timestamp())
        if trip_id is not None:
            vehicle.trip.trip_id, vehicle.trip.route_id = trip_id, "1"
        vehicle.position.latitude, vehicle.position.longitude = 45.45, longitude
    return feed.SerializeToString()


def _updates(captured: datetime) -> bytes:
    feed = _feed(captured)
    for entity, trip_id, relationship, stop_id in (
        ("a", LOCAL_TRIP, TripDescriptor.SCHEDULED, "s3"),
        ("b", FOREIGN_TRIP, TripDescriptor.SCHEDULED, FOREIGN_STOP),
        ("c", FOREIGN_ADDED, TripDescriptor.ADDED, FOREIGN_STOP),
    ):
        update = feed.entity.add(id=entity).trip_update
        update.trip.trip_id, update.trip.route_id = trip_id, "1"
        update.trip.start_date = f"{DAY:%Y%m%d}"
        update.trip.schedule_relationship = relationship
        stop = update.stop_time_update.add(stop_sequence=3, stop_id=stop_id)
        # Reported as passed a minute after noon, an exact observation once captured.
        stop.arrival.time = int((NOON + timedelta(minutes=1)).timestamp())
        if captured > NOON + timedelta(minutes=1):
            stop.arrival.uncertainty = 0
    return feed.SerializeToString()


def _alerts(captured: datetime) -> bytes:
    feed = _feed(captured)
    for entity, selectors in (
        ("local", {"route_id": "1", "stop_id": "s1"}),
        ("agency-wide", {"agency_id": "operator"}),
        ("foreign-stop", {"route_id": "1", "stop_id": FOREIGN_STOP}),
        ("foreign-trip", {"trip": FOREIGN_TRIP}),
    ):
        alert = feed.entity.add(id=entity).alert
        alert.header_text.translation.add(language="fr", text=entity)
        alert.cause, alert.effect = Alert.CONSTRUCTION, Alert.DETOUR
        selector = alert.informed_entity.add()
        for key, value in selectors.items():
            if key == "trip":
                selector.trip.trip_id = value
            else:
                setattr(selector, key, value)
    return feed.SerializeToString()


def _captures() -> list[DayCapture]:
    captures = []
    for index, offset in enumerate(range(0, 300, 30)):
        captured = NOON + timedelta(seconds=offset)
        captures.append(
            DayCapture(
                "trip_updates", "trip_updates", captured, f"tu{index}", _updates(captured)
            )
        )
        captures.append(
            DayCapture(
                "vehicle_positions",
                "vehicle_positions",
                captured + timedelta(seconds=1),
                f"vp{index}",
                _vehicles(captured),
            )
        )
    captures.append(
        DayCapture("alerts", "service_alerts", NOON, "alerts", _alerts(NOON))
    )
    return sorted(captures, key=lambda capture: capture.captured_at_utc)


@pytest.fixture
def index(tmp_path: Path) -> Path:
    edition = _edition(tmp_path / "schedule.zip")
    path = tmp_path / "editions.json"
    path.write_text(json.dumps({"provider": CITY, "editions": [edition]}), encoding="utf-8")
    return path


def _clean(scope: str, index: Path) -> CleanDay:
    manifest = _manifest(scope)
    schedules = schedule_contexts(manifest, DAY, index)
    return clean_from_inputs(manifest, DAY, schedules, _captures())


def test_static_scope_cleans_only_the_scheduled_trips_of_a_shared_feed(index: Path) -> None:
    day = _clean("static", index)
    assert {interval.first.vehicle_id for interval in day.vehicle_positions} == {"local-bus"}
    assert set(day.trips) == {LOCAL_TRIP}
    assert day.live_routes == {"1"}
    observed = {
        stop.stop_id for stop in day.trips[LOCAL_TRIP].stops.values() if stop.observed is not None
    }
    assert observed == {"s3"}
    assert day.alerts is not None
    assert {alert_id for alert_id, _, _ in day.alerts} == {"local", "agency-wide"}


def test_all_scope_keeps_every_entity_of_the_feed(index: Path) -> None:
    day = _clean("all", index)
    assert {interval.first.vehicle_id for interval in day.vehicle_positions} == {
        "local-bus",
        "foreign-bus",
        "foreign-idle",
    }
    # Unknown trips dated today, added or marked scheduled, become phantom added trips.
    assert set(day.trips) == {LOCAL_TRIP, FOREIGN_TRIP, FOREIGN_ADDED}
    assert day.trips[FOREIGN_ADDED].added and day.trips[FOREIGN_TRIP].added
    assert day.alerts is not None
    assert {alert_id for alert_id, _, _ in day.alerts} == {
        "local",
        "agency-wide",
        "foreign-stop",
        "foreign-trip",
    }


def _publisher(scope: str, tmp_path: Path, *, schedule: bool = True) -> LivePublisher:
    publisher = LivePublisher(_manifest(scope), LocalBronzeStorage("local", tmp_path))
    if schedule:
        publisher.use_schedule(
            {
                DAY: DaySchedule(
                    tmp_path / "unused.sqlite",
                    {LOCAL_TRIP: TripSpan(LOCAL_TRIP, "1", 43_260, 43_440, 0, None)},
                    route_types=MappingProxyType({"1": 3}),
                    stop_ids=frozenset({"s1", "s2", "s3", "s4"}),
                )
            },
            DAY,
        )
    return publisher


def _live(publisher: LivePublisher) -> dict[str, list[str]]:
    rows = {}
    for family, feed, payload in (
        ("vehicle_positions", "vehicle_positions", _vehicles(NOON)),
        ("trip_updates", "trip_updates", _updates(NOON)),
        ("alerts", "service_alerts", _alerts(NOON)),
    ):
        observation = publisher._read(DayCapture(family, feed, NOON, "attempt", payload))
        rows[family] = sorted(
            str(
                row.vehicle_id
                if isinstance(row, LiveVehiclePosition)
                else row.trip_id
                if isinstance(row, LiveTripUpdate)
                else row.id
            )
            for row in observation.rows
        )
    return rows


def test_static_scope_keeps_foreign_services_off_the_live_map(tmp_path: Path) -> None:
    assert _live(_publisher("static", tmp_path)) == {
        "vehicle_positions": ["local-bus"],
        "trip_updates": [LOCAL_TRIP],
        "alerts": ["agency-wide", "local"],
    }


def test_static_scope_shows_no_realtime_entity_before_a_schedule_loads(tmp_path: Path) -> None:
    rows = _live(_publisher("static", tmp_path, schedule=False))
    assert rows["vehicle_positions"] == rows["trip_updates"] == []
    assert rows["alerts"] == ["agency-wide"]


def test_all_scope_live_reading_is_unchanged(tmp_path: Path) -> None:
    rows = _live(_publisher("all", tmp_path))
    assert rows["vehicle_positions"] == ["foreign-bus", "foreign-idle", "local-bus"]
    assert rows["trip_updates"] == [FOREIGN_TRIP, FOREIGN_ADDED, LOCAL_TRIP]
    assert rows["alerts"] == ["agency-wide", "foreign-stop", "foreign-trip", "local"]


def test_scope_defaults_to_all_and_is_omitted_from_the_manifest() -> None:
    for path in sorted(PROVIDERS.glob("*.yaml")):
        declaration = load_declaration(path)
        manifest = manifest_from_declaration(declaration)
        assert manifest.realtime.realtime_scope == declaration.realtime_scope
        dumped = manifest.model_dump(mode="json")["realtime"]
        if declaration.realtime_scope == "all":
            assert "realtime_scope" not in dumped
        else:
            assert dumped["realtime_scope"] == "static"
