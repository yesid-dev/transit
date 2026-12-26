"""Declared route_id prefix that rotates with each timetable period (GO Transit)."""

from __future__ import annotations

import hashlib
import io
import json
import logging
from dataclasses import fields
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile
from zoneinfo import ZoneInfo

import duckdb
import pytest
import yaml
from google.transit.gtfs_realtime_pb2 import FeedMessage, TripDescriptor
from test_schedule_id_normalization import _declaration_payload

from transit_ops.clean_day_inputs import clean_from_inputs, load_contexts
from transit_ops.clean_day_output import write_clean_day
from transit_ops.clean_day_realtime import DayCapture
from transit_ops.edition_in_force import Edition
from transit_ops.gtfs.rt_identity import RouteIdentity
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.live.playback import LivePublisher
from transit_ops.live.trip_schedule import SCHEDULE_ERRORS, build_days
from transit_ops.providers.alert_record import AlertRecord, InformedEntity
from transit_ops.providers.declaration import (
    DeclarationError,
    load_declaration,
    load_providers,
)
from transit_ops.providers.display import provider_display
from transit_ops.providers.schedule import InvalidScheduleEdition
from transit_ops.providers.schedule_archive import ArchiveScheduleContext
from transit_ops.providers.schedule_ids import ScheduleIdNormalizer
from transit_ops.settings import Settings

PATTERN = "^[0-9]{8}-"
OLD = "11260127-"
NEW = "01270427-"
# A Tuesday in each timetable period of the transition edition.
OLD_DAY = date(2026, 12, 29)
NEW_DAY = date(2027, 1, 5)
ZONE = ZoneInfo("America/Toronto")
CONFIG = Path(__file__).resolve().parents[1] / "config" / "providers"


def _go_zip(
    *,
    routes: str | None = None,
    trips: str | None = None,
) -> bytes:
    """A GO-shaped edition: route_id carries the period prefix, every other ID is bare."""
    members = {
        "agency.txt": (
            "agency_id,agency_name,agency_url,agency_timezone\n"
            "GO,GO Transit,https://example.test,America/Toronto\n"
        ),
        "routes.txt": routes
        or (
            "route_id,agency_id,route_short_name,route_long_name,route_type\n"
            f"{OLD}LW,GO,LW,Lakeshore West,2\n"
            f"{OLD}BR,GO,BR,Barrie,2\n"
            f"{NEW}LW,GO,LW,Lakeshore West,2\n"
            f"{NEW}BR,GO,BR,Barrie,2\n"
        ),
        "stops.txt": (
            "stop_id,stop_name,stop_lat,stop_lon\n"
            "UN,Union Station,43.6453,-79.3806\n"
            "WR,West Harbour,43.2660,-79.8660\n"
        ),
        "calendar.txt": (
            "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
            "20261221,1,1,1,1,1,1,1,20261221,20270101\n"
            "20270102,1,1,1,1,1,1,1,20270102,20270423\n"
        ),
        "shapes.txt": (
            "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
            "457280,43.6453,-79.3806,1\n"
            "457280,43.2660,-79.8660,2\n"
        ),
        "trips.txt": trips
        or (
            "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n"
            f"{OLD}LW,20261221,20261229-12-12481,West Harbour,0,457280\n"
            f"{NEW}LW,20270102,20270422-12-12481,West Harbour,0,457280\n"
        ),
        "stop_times.txt": (
            "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
            "20261229-12-12481,08:00:00,08:00:00,UN,1\n"
            "20261229-12-12481,09:00:00,09:00:00,WR,2\n"
            "20270422-12-12481,08:00:00,08:00:00,UN,1\n"
            "20270422-12-12481,09:00:00,09:00:00,WR,2\n"
        ),
    }
    buffer = io.BytesIO()
    with ZipFile(buffer, "w", ZIP_DEFLATED) as archive:
        for name, content in members.items():
            archive.writestr(name, content)
    return buffer.getvalue()


def _payload(route_pattern: str | None = PATTERN, **extra: object) -> dict[str, object]:
    payload = _declaration_payload(None)
    payload["id"] = "fixture_route_prefix"
    payload["overrides"] = {"bounds": [-81.15, 42.85, -78.10, 44.52]}
    if route_pattern is not None:
        payload["route_id_prefix_pattern"] = route_pattern
    payload.update(extra)
    return payload


def _manifest(tmp_path: Path, route_pattern: str | None = PATTERN, **extra: object):
    path = tmp_path / "fixture_route_prefix.yaml"
    path.write_text(yaml.safe_dump(_payload(route_pattern, **extra)), encoding="utf-8")
    return load_declaration(path)


def _context(archive: bytes, days: list[date], pattern: str | None = PATTERN):
    return ArchiveScheduleContext(
        provider_id="fixture_route_prefix",
        dataset_version_id=1,
        edition_sha256=hashlib.sha256(archive).hexdigest(),
        archive_bytes=archive,
        service_dates=days,
        timezone=ZONE,
        route_id_prefix_pattern=pattern,
    )


def _message(stamp: int) -> FeedMessage:
    message = FeedMessage()
    message.header.gtfs_realtime_version = "2.0"
    message.header.timestamp = stamp
    return message


def _vehicle(stamp: int, trip_id: str, route_id: str, start_date: str) -> bytes:
    message = _message(stamp)
    entity = message.entity.add(id="v1")
    entity.vehicle.vehicle.id = "1001"
    entity.vehicle.trip.trip_id = trip_id
    entity.vehicle.trip.route_id = route_id
    entity.vehicle.trip.start_date = start_date
    entity.vehicle.stop_id = "UN"
    entity.vehicle.current_stop_sequence = 1
    entity.vehicle.position.latitude = 43.6453
    entity.vehicle.position.longitude = -79.3806
    entity.vehicle.timestamp = stamp
    return message.SerializeToString()


def _update(stamp: int, trip_id: str, route_id: str, start_date: str) -> bytes:
    message = _message(stamp)
    entity = message.entity.add(id=f"{trip_id}_1001")
    entity.trip_update.vehicle.id = "1001"
    entity.trip_update.trip.trip_id = trip_id
    entity.trip_update.trip.route_id = route_id
    entity.trip_update.trip.start_date = start_date
    entity.trip_update.timestamp = stamp
    stop = entity.trip_update.stop_time_update.add()
    stop.stop_sequence = 2
    stop.stop_id = "WR"
    stop.arrival.time = stamp + 300
    stop.arrival.delay = 60
    return message.SerializeToString()


def _alert(stamp: int, route_id: str) -> bytes:
    message = _message(stamp)
    entity = message.entity.add(id="a1")
    informed = entity.alert.informed_entity.add()
    informed.route_id = route_id
    header = entity.alert.header_text.translation.add()
    header.language = "en"
    header.text = "Delays"
    return message.SerializeToString()


# Declaration


def test_declaration_accepts_route_prefix_and_keeps_it_private(tmp_path: Path) -> None:
    manifest = _manifest(tmp_path)
    assert manifest.route_id_prefix_pattern == PATTERN
    assert manifest.schedule_id_prefix_pattern is None
    shown = json.dumps(provider_display(manifest, Settings(_env_file=None)))
    assert "route_id_prefix_pattern" not in shown
    assert PATTERN not in shown


@pytest.mark.parametrize("bad", ["[0-9]{8}-", "^[0-9]*", "^(?:|[0-9]{8}-)", "^[unclosed"])
def test_declaration_rejects_invalid_route_prefix(tmp_path: Path, bad: str) -> None:
    with pytest.raises(DeclarationError, match="route_id_prefix_pattern"):
        _manifest(tmp_path, bad)


def test_declaration_rejects_route_prefix_beside_schedule_prefix(tmp_path: Path) -> None:
    with pytest.raises(DeclarationError, match="route_id_prefix_pattern.*schedule_id_prefix"):
        _manifest(tmp_path, schedule_id_prefix_pattern="^[A-Z]{3,6}[0-9]{2}")


def test_go_transit_declares_its_route_prefix_and_measured_lags() -> None:
    providers = load_providers(CONFIG, env={})
    assert providers["gotransit"].route_id_prefix_pattern == PATTERN
    assert providers["gotransit"].schedule_id_prefix_pattern is None
    assert providers["stl"].route_id_prefix_pattern is None
    lags = {
        city: providers[city].live_source_lag_seconds
        for city in ("burlington", "translink", "gotransit", "cornwall", "saskatoon", "roam")
    }
    assert lags == {
        "burlington": 60,
        "translink": 60,
        "gotransit": 30,
        "cornwall": 30,
        "saskatoon": 30,
        "roam": 30,
    }
    for city in lags:
        assert providers[city].stage == ("capturing" if city == "translink" else "public")
    go = ScheduleIdNormalizer.from_pattern(providers["gotransit"].route_id_prefix_pattern)
    assert go is not None
    stripped = {raw: go.strip(raw) for raw in ("11260127-LW", "01270427-21", "457280")}
    assert stripped == {"11260127-LW": "LW", "01270427-21": "21", "457280": "457280"}
    # GO trip IDs such as 20270422-12-12481 match the pattern too, which is why it
    # applies to route IDs alone; the static readers keep trip IDs as published.


# Static schedule


def test_single_prefix_edition_strips_route_ids_only() -> None:
    archive = _go_zip(
        routes=(
            "route_id,agency_id,route_short_name,route_long_name,route_type\n"
            f"{NEW}LW,GO,LW,Lakeshore West,2\n"
        ),
        trips=(
            "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n"
            f"{NEW}LW,20270102,20270422-12-12481,West Harbour,0,457280\n"
        ),
    )
    context = _context(archive, [NEW_DAY])
    assert dict(context.route_types) == {"LW": 2}
    assert context.days[NEW_DAY].route_ids == frozenset({"LW"})
    assert context.days[NEW_DAY].trip_ids == frozenset({"20270422-12-12481"})
    trip = context.trip(NEW_DAY, "20270422-12-12481")
    assert trip is not None
    assert (trip.route_id, trip.service_id, trip.shape_id) == ("LW", "20270102", "457280")
    assert context.stop(NEW_DAY, "UN") is not None
    assert set(context.route_shapes) == {"LW"}


def test_transition_edition_keeps_one_route_per_line_across_both_periods(
    caplog: pytest.LogCaptureFixture,
) -> None:
    with caplog.at_level(logging.INFO):
        context = _context(_go_zip(), [OLD_DAY, NEW_DAY])
    assert dict(context.route_types) == {"BR": 2, "LW": 2}
    assert [(row["id"], row["short"], row["long"]) for row in context.search_routes] == [
        ("BR", "BR", "Barrie"),
        ("LW", "LW", "Lakeshore West"),
    ]
    assert context.days[OLD_DAY].route_ids == frozenset({"LW"})
    assert context.days[NEW_DAY].route_ids == frozenset({"LW"})
    old_trip = context.trip(OLD_DAY, "20261229-12-12481")
    new_trip = context.trip(NEW_DAY, "20270422-12-12481")
    assert old_trip is not None and new_trip is not None
    assert old_trip.route_id == new_trip.route_id == "LW"
    assert [branch["headsign"] for branch in context.route_directions["LW"]] == ["West Harbour"]
    assert context.schedule_id_prefix is None
    assert context.route_id_prefix == ScheduleIdNormalizer.from_pattern(PATTERN)
    assert context.for_dates([NEW_DAY]).route_id_prefix == context.route_id_prefix
    assert any(f"{NEW.rstrip('-')}-, {OLD.rstrip('-')}-" in rec.message for rec in caplog.records)


def test_transition_edition_keeps_the_first_row_of_a_repeated_route() -> None:
    archive = _go_zip(
        routes=(
            "route_id,agency_id,route_short_name,route_long_name,route_type,route_color\n"
            f"{OLD}LW,GO,LW,Lakeshore West,2,00853F\n"
            f"{NEW}LW,GO,LW,Lakeshore West (new),2,98002E\n"
        )
    )
    context = _context(archive, [OLD_DAY])
    assert [(row["id"], row["long"], row["color"]) for row in context.search_routes] == [
        ("LW", "Lakeshore West", "00853F")
    ]


def test_transition_edition_accepts_changed_route_short_name(tmp_path: Path) -> None:
    # Real GO transition files can change route_short_name (e.g. BR -> Barrie) with same route_type.
    archive = _go_zip(
        routes=(
            "route_id,agency_id,route_short_name,route_long_name,route_type\n"
            f"{OLD}LW,GO,LW,Lakeshore West,2\n"
            f"{OLD}BR,GO,BR,Barrie,2\n"
            f"{NEW}LW,GO,LW,Lakeshore West,2\n"
            f"{NEW}BR,GO,Barrie,Barrie,2\n"
        )
    )
    context = _context(archive, [OLD_DAY, NEW_DAY])
    assert dict(context.route_types) == {"BR": 2, "LW": 2}
    assert [(row["id"], row["short"]) for row in context.search_routes] == [
        ("BR", "BR"),
        ("LW", "LW"),
    ]

    manifest = _manifest(tmp_path)
    source = tmp_path / "go_short_change.zip"
    source.write_bytes(archive)
    built = build_days(source, tmp_path / "go.sqlite", manifest, [OLD_DAY, NEW_DAY])
    try:
        assert built[OLD_DAY] is not None and built[NEW_DAY] is not None
        assert dict(built[NEW_DAY].route_types) == {"BR": 2, "LW": 2}
    finally:
        for ds in built.values():
            if ds is not None:
                ds.close()


def test_routes_that_strip_alike_must_agree_on_route_type() -> None:
    archive = _go_zip(
        routes=(
            "route_id,agency_id,route_short_name,route_long_name,route_type\n"
            f"{OLD}LW,GO,LW,Lakeshore West,2\n"
            f"{NEW}LW,GO,LW,Lakeshore West bus,3\n"
        )
    )
    with pytest.raises(InvalidScheduleEdition) as caught:
        _context(archive, [OLD_DAY])
    assert caught.value.reason == "route_id_prefix_conflict"


def test_a_route_id_that_is_all_prefix_refuses_the_edition() -> None:
    archive = _go_zip(
        routes=(
            "route_id,agency_id,route_short_name,route_long_name,route_type\n"
            f"{OLD}LW,GO,LW,Lakeshore West,2\n"
            f"{NEW},GO,X,Nothing left,3\n"
        )
    )
    with pytest.raises(InvalidScheduleEdition) as caught:
        _context(archive, [OLD_DAY])
    assert caught.value.reason == "route_id_prefix_empty"


def test_unmatched_route_prefix_warns_and_keeps_route_ids(
    caplog: pytest.LogCaptureFixture,
) -> None:
    archive = _go_zip(
        routes=(
            "route_id,agency_id,route_short_name,route_long_name,route_type\n"
            "LW,GO,LW,Lakeshore West,2\n"
        ),
        trips=(
            "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n"
            "LW,20261221,20261229-12-12481,West Harbour,0,457280\n"
        ),
    )
    with caplog.at_level(logging.WARNING):
        context = _context(archive, [OLD_DAY])
    assert dict(context.route_types) == {"LW": 2}
    assert any(
        "route_id_prefix_pattern" in rec.message and "0 of" in rec.message for rec in caplog.records
    )


def test_without_a_route_prefix_the_edition_reads_as_published() -> None:
    context = _context(_go_zip(), [OLD_DAY, NEW_DAY], pattern=None)
    assert set(context.route_types) == {f"{OLD}LW", f"{OLD}BR", f"{NEW}LW", f"{NEW}BR"}
    assert context.route_id_prefix is None


# Realtime resolution


def test_route_identity_resolves_either_period_prefix_to_the_stripped_route() -> None:
    prefix = ScheduleIdNormalizer.from_pattern(PATTERN)
    identity = RouteIdentity.from_routes([("LW", "LW"), ("21", "21")], route_prefix=prefix)
    assert identity.resolve(f"{OLD}LW") == "LW"
    assert identity.resolve(f"{NEW}LW") == "LW"
    assert identity.resolve("LW") == "LW"
    assert identity.resolve(f"{NEW}21") == "21"
    assert identity.resolve("") == ""
    # A route missing from the day's schedule keeps the canonical stripped form.
    assert identity.resolve(f"{NEW}KI") == "KI"

    for prefixed in (f"{OLD}LW", f"{NEW}LW"):
        trip = TripDescriptor(trip_id="20270422-12-12481", route_id=prefixed)
        identity.resolve_descriptor(trip)
        assert trip.route_id == "LW"
        assert trip.trip_id == "20270422-12-12481"

    record = AlertRecord.__new__(AlertRecord)
    for item in fields(AlertRecord):
        object.__setattr__(record, item.name, None)
    object.__setattr__(
        record,
        "informed_entities",
        (
            InformedEntity(None, f"{OLD}LW", None, None, None, None, {}),
            InformedEntity(None, f"{NEW}LW", None, "UN", None, None, {}),
            InformedEntity(None, None, None, "WR", None, None, {}),
        ),
    )
    (resolved,) = identity.resolve_alerts([record])
    assert [(item.route_id, item.stop_id) for item in resolved.informed_entities] == [
        ("LW", None),
        ("LW", "UN"),
        (None, "WR"),
    ]


def test_route_identity_without_a_prefix_keeps_prefixed_ids() -> None:
    identity = RouteIdentity.from_routes([("LW", "LW")])
    assert identity.resolve(f"{OLD}LW") == f"{OLD}LW"
    assert identity != RouteIdentity.from_routes(
        [("LW", "LW")], route_prefix=ScheduleIdNormalizer.from_pattern(PATTERN)
    )


@pytest.mark.parametrize(
    ("day", "trip_id", "realtime_prefix"),
    [
        (OLD_DAY, "20261229-12-12481", OLD),
        (NEW_DAY, "20270422-12-12481", NEW),
        # A feed still on the old prefix after the timetable change resolves the same way.
        (NEW_DAY, "20270422-12-12481", OLD),
    ],
)
def test_clean_day_writes_one_route_id_across_the_timetable_change(
    tmp_path: Path, day: date, trip_id: str, realtime_prefix: str
) -> None:
    manifest = _manifest(tmp_path)
    archive = _go_zip()
    edition = Edition("schedule.zip", hashlib.sha256(archive).hexdigest())
    schedules, ignored = load_contexts(manifest, day, {day: (edition,)}, lambda _: archive)
    assert ignored == []
    route = f"{realtime_prefix}LW"
    start = day.strftime("%Y%m%d")
    # 08:05 and 08:06 Toronto time (EST, UTC-5).
    first = datetime(day.year, day.month, day.day, 13, 5, tzinfo=UTC)
    second = first + timedelta(minutes=1)
    captures = [
        DayCapture(
            "vehicle_positions",
            "vehicle_positions",
            at,
            f"vp{index}.pb",
            _vehicle(int(at.timestamp()), trip_id, route, start),
        )
        for index, at in enumerate((first, second))
    ] + [
        DayCapture(
            "trip_updates",
            "trip_updates",
            at,
            f"tu{index}.pb",
            _update(int(at.timestamp()), trip_id, route, start),
        )
        for index, at in enumerate((first, second))
    ]
    captures.append(
        DayCapture(
            "service_alerts",
            "service_alerts",
            first,
            "sa.pb",
            _alert(int(first.timestamp()), route),
        )
    )

    captures.sort(key=lambda capture: capture.captured_at_utc)
    cleaned = clean_from_inputs(manifest, day, schedules, captures)

    assert set(cleaned.trips) == {trip_id}
    assert cleaned.trips[trip_id].route_id == "LW"
    assert cleaned.trips[trip_id].first_capture is not None
    assert cleaned.live_routes == {"LW"}
    assert cleaned.alerts is not None
    assert [
        entity.route_id
        for version in cleaned.alerts.values()
        for entity in version.record.informed_entities
    ] == ["LW"]

    staged = write_clean_day(cleaned, tmp_path / "clean_root")
    route_ids = set()
    for table in sorted(staged.glob("*.parquet")):
        columns = duckdb.sql(
            f"DESCRIBE SELECT * FROM read_parquet('{table.as_posix()}')"
        ).fetchall()
        if any(column[0] == "route_id" for column in columns):
            route_ids |= {
                row[0]
                for row in duckdb.sql(
                    f"SELECT DISTINCT route_id FROM read_parquet('{table.as_posix()}')"
                    " WHERE route_id IS NOT NULL"
                ).fetchall()
            }
    assert route_ids == {"LW"}


def test_live_schedule_keeps_one_route_per_line_on_both_sides_of_the_change(
    tmp_path: Path,
) -> None:
    manifest = _manifest(tmp_path)
    source = tmp_path / "gtfs.zip"
    source.write_bytes(_go_zip())
    built = build_days(source, tmp_path / "live.sqlite", manifest, [OLD_DAY, NEW_DAY])
    old, new = built[OLD_DAY], built[NEW_DAY]
    assert old is not None and new is not None
    try:
        assert {trip.route_id for trip in old.trips.values()} == {"LW"}
        assert {trip.route_id for trip in new.trips.values()} == {"LW"}
        assert dict(old.route_types) == {"LW": 2, "BR": 2}
        assert old.route_identity == new.route_identity
        for prefix in (OLD, NEW):
            assert new.route_identity.resolve(f"{prefix}LW") == "LW"
    finally:
        old.close()
        new.close()


def test_live_schedule_refuses_routes_that_disagree_on_route_type(tmp_path: Path) -> None:
    manifest = _manifest(tmp_path)
    source = tmp_path / "gtfs.zip"
    source.write_bytes(
        _go_zip(
            routes=(
                "route_id,agency_id,route_short_name,route_long_name,route_type\n"
                f"{OLD}LW,GO,LW,Lakeshore West,2\n"
                f"{NEW}LW,GO,LW,Lakeshore West bus,3\n"
            )
        )
    )
    with pytest.raises(SCHEDULE_ERRORS, match="disagree on route_type"):
        build_days(source, tmp_path / "live.sqlite", manifest, [OLD_DAY])


def test_live_playback_resolves_prefixed_realtime_routes(tmp_path: Path) -> None:
    manifest = _manifest(tmp_path)
    source = tmp_path / "gtfs.zip"
    source.write_bytes(_go_zip())
    now = datetime(2027, 1, 5, 13, 5, tzinfo=UTC)
    today = now.astimezone(ZONE).date()
    built = build_days(source, tmp_path / "live.sqlite", manifest, [today])
    schedule = built[today]
    assert schedule is not None
    stamp = int(now.timestamp()) - 10
    start = today.strftime("%Y%m%d")
    root = tmp_path / "raw"
    for endpoint, body in (
        ("vehicle_positions", _vehicle(stamp, "20270422-12-12481", f"{OLD}LW", start)),
        ("trip_updates", _update(stamp, "20270422-12-12481", f"{NEW}LW", start)),
    ):
        name = f"{now:%Y%m%dT%H%M%S%fZ}__{hashlib.sha256(body).hexdigest()[:12]}__{endpoint}.pb"
        path = root / manifest.id / endpoint / f"captured_at_utc={now:%Y-%m-%d}" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(body)
    publisher = LivePublisher(manifest, LocalBronzeStorage("local", root))
    try:
        # Even before a schedule edition finishes loading, prefixed realtime route IDs strip.
        initial = publisher.poll(now)
        assert [(row.trip_id, row.route_id) for row in initial.trip_updates or ()] == [
            ("20270422-12-12481", "LW")
        ]
        assert [row.route_id for row in initial.vehicle_positions or ()] == ["LW"]

        publisher.use_schedule({today: schedule}, today)
        snapshot = publisher.poll(now)
    finally:
        schedule.close()

    assert [(row.trip_id, row.route_id) for row in snapshot.trip_updates or ()] == [
        ("20270422-12-12481", "LW")
    ]
    assert [row.route_id for row in snapshot.vehicle_positions or ()] == ["LW"]
