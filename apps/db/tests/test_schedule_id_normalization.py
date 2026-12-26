"""Declared booking-code prefix normalization across every static GTFS schedule reader."""

from __future__ import annotations

import csv
import hashlib
import io
import json
import logging
import sqlite3
from contextlib import closing
from datetime import UTC, date, datetime
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile
from zoneinfo import ZoneInfo

import pytest
import yaml
from google.transit.gtfs_realtime_pb2 import FeedMessage

from transit_ops.clean_day_inputs import clean_from_inputs, load_contexts
from transit_ops.clean_day_output import write_clean_day
from transit_ops.clean_day_realtime import DayCapture
from transit_ops.edition_in_force import Edition
from transit_ops.feed_validation import realtime_schedule
from transit_ops.live.trip_schedule import SCHEDULE_ERRORS, build_days
from transit_ops.providers.declaration import DeclarationError, load_declaration
from transit_ops.providers.display import provider_display
from transit_ops.providers.schedule import InvalidScheduleEdition
from transit_ops.providers.schedule_archive import ArchiveScheduleContext
from transit_ops.settings import Settings
from transit_ops.stretch_day import build_from_clean_dir

SERVICE_DAY = date(2026, 12, 7)


def _gtfs_zip(prefix: str, *, extra_files: dict[str, str] | None = None) -> bytes:
    """Build a minimal valid static GTFS archive whose IDs start with ``prefix``."""
    p = prefix
    members: dict[str, str] = {
        "agency.txt": (
            "agency_id,agency_name,agency_url,agency_timezone,agency_lang\n"
            "EX,Example Transit,https://example.test,America/Toronto,fr\n"
        ),
        "routes.txt": (
            "route_id,agency_id,route_short_name,route_long_name,route_type\n"
            f"{p}12E,EX,12,Est,3\n"
        ),
        "stops.txt": (
            "stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station\n"
            f"{p}ST1,1000,Station,45.55,-73.70,1,\n"
            f"{p}41001,41001,Arret A,45.551,-73.701,0,{p}ST1\n"
            f"{p}CP41002,41002,Arret B,45.560,-73.710,0,\n"
        ),
        "calendar.txt": (
            "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
            f"{p}SEM,1,1,1,1,1,0,0,20261101,20270131\n"
        ),
        "calendar_dates.txt": (
            "service_id,date,exception_type\n"
            f"{p}SEM,20261225,2\n"
        ),
        "shapes.txt": (
            "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
            f"{p}12E1,45.551,-73.701,1\n"
            f"{p}12E1,45.560,-73.710,2\n"
        ),
        "trips.txt": (
            "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n"
            f"{p}12E,{p}SEM,{p}12E_T1,Est,0,{p}12E1\n"
        ),
        "stop_times.txt": (
            "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
            f"{p}12E_T1,08:00:00,08:00:00,{p}41001,1\n"
            f"{p}12E_T1,08:10:00,08:10:00,{p}CP41002,2\n"
        ),
    }
    if extra_files:
        members.update(extra_files)
    buf = io.BytesIO()
    with ZipFile(buf, "w", ZIP_DEFLATED) as zf:
        for name, content in members.items():
            zf.writestr(name, content)
    return buf.getvalue()


def _declaration_payload(prefix_pattern: str | None) -> dict[str, object]:
    payload: dict[str, object] = {
        "declaration": 2,
        "id": "fixture_prefix",
        "name": "Example Prefix Transit",
        "labels": {
            "en": {"city": "Exampleville", "operator": "EPT"},
            "fr": {"city": "Exampleville", "operator": "EPT", "city_of": "d’Exampleville"},
        },
        "timezone": "America/Toronto",
        "default_locale": "fr",
        "feed_languages": ["fr"],
        "stage": "capturing",
        "capture_enabled": True,
        "licence": {
            "name": "Open",
            "terms_url": "https://example.test/terms",
            "review": "accepted",
        },
        "attribution": {"en": "Example", "fr": "Exemple"},
        "reading_population": "vehicle_evidence",
        "feeds": [
            {"family": "schedule", "format": "gtfs", "url": "https://example.test/gtfs.zip"},
            {
                "family": "vehicle_positions",
                "format": "gtfs-rt",
                "url": "https://example.test/vp.pb",
                "every_seconds": 60,
            },
            {
                "family": "trip_updates",
                "format": "gtfs-rt",
                "url": "https://example.test/tu.pb",
                "every_seconds": 60,
            },
            {
                "family": "alerts",
                "format": "gtfs-rt",
                "url": "https://example.test/sa.pb",
                "every_seconds": 300,
            },
        ],
        "overrides": {"bounds": [-74.0, 45.4, -73.4, 45.8]},
    }
    if prefix_pattern is not None:
        payload["schedule_id_prefix_pattern"] = prefix_pattern
    return payload


def _load_manifest(tmp_path: Path, prefix_pattern: str | None):
    path = tmp_path / "fixture_prefix.yaml"
    path.write_text(yaml.safe_dump(_declaration_payload(prefix_pattern)), encoding="utf-8")
    return load_declaration(path)


def _vp_pb(ts: int, trip_id: str, route_id: str, stop_id: str) -> bytes:
    msg = FeedMessage()
    msg.header.gtfs_realtime_version = "2.0"
    msg.header.timestamp = ts
    ent = msg.entity.add()
    ent.id = "v1"
    ent.vehicle.vehicle.id = "1001"
    ent.vehicle.trip.trip_id = trip_id
    ent.vehicle.trip.route_id = route_id
    ent.vehicle.trip.start_date = "20261207"
    ent.vehicle.stop_id = stop_id
    ent.vehicle.current_stop_sequence = 1
    ent.vehicle.position.latitude = 45.551
    ent.vehicle.position.longitude = -73.701
    ent.vehicle.timestamp = ts
    return msg.SerializeToString()


def _tu_pb(ts: int, trip_id: str, route_id: str, stop_id: str) -> bytes:
    msg = FeedMessage()
    msg.header.gtfs_realtime_version = "2.0"
    msg.header.timestamp = ts
    ent = msg.entity.add()
    ent.id = f"{trip_id}_1001"
    ent.trip_update.vehicle.id = "1001"
    ent.trip_update.trip.trip_id = trip_id
    ent.trip_update.trip.route_id = route_id
    ent.trip_update.trip.start_date = "20261207"
    ent.trip_update.timestamp = ts
    stu = ent.trip_update.stop_time_update.add()
    stu.stop_sequence = 2
    stu.stop_id = stop_id
    stu.arrival.time = ts + 300
    stu.arrival.delay = 60
    return msg.SerializeToString()


def _sa_pb(ts: int, route_id: str, stop_id: str) -> bytes:
    msg = FeedMessage()
    msg.header.gtfs_realtime_version = "2.0"
    msg.header.timestamp = ts
    ent = msg.entity.add()
    ent.id = "a1"
    ie = ent.alert.informed_entity.add()
    ie.route_id = route_id
    ie.stop_id = stop_id
    hdr = ent.alert.header_text.translation.add()
    hdr.language = "fr"
    hdr.text = "Detour"
    return msg.SerializeToString()


def test_declaration_accepts_valid_schedule_id_prefix_pattern(tmp_path: Path) -> None:
    manifest = _load_manifest(tmp_path, "^[A-Z]{3,6}[0-9]{2}")
    assert manifest.schedule_id_prefix_pattern == "^[A-Z]{3,6}[0-9]{2}"
    shown = provider_display(manifest, Settings(_env_file=None))
    assert "schedule_id_prefix_pattern" not in json.dumps(shown)


@pytest.mark.parametrize(
    "bad_pattern",
    [
        "[A-Z]{4}[0-9]{2}",  # not anchored with ^
        "^[A-Z]*",  # matches empty string
        "^(?:|[A-Z]{2})",  # matches empty string
        "^[unclosed",  # invalid regex
    ],
)
def test_declaration_rejects_invalid_schedule_id_prefix_pattern(
    tmp_path: Path, bad_pattern: str
) -> None:
    path = tmp_path / "fixture_prefix.yaml"
    path.write_text(yaml.safe_dump(_declaration_payload(bad_pattern)), encoding="utf-8")
    with pytest.raises(DeclarationError, match="schedule_id_prefix_pattern"):
        load_declaration(path)


@pytest.mark.parametrize("booking", ["OCTO26", "JANV27", "ETE27", "HIVER27"])
def test_archive_context_normalizes_booking_prefix_and_handles_rollover(booking: str) -> None:
    raw_zip = _gtfs_zip(booking)
    raw_sha = hashlib.sha256(raw_zip).hexdigest()
    ctx = ArchiveScheduleContext(
        provider_id="fixture_prefix",
        dataset_version_id=1,
        edition_sha256=raw_sha,
        archive_bytes=raw_zip,
        service_dates=[SERVICE_DAY],
        timezone=ZoneInfo("America/Toronto"),
        schedule_id_prefix_pattern="^[A-Z]{3,6}[0-9]{2}",
    )

    assert ctx.edition_sha256 == raw_sha
    assert ctx.days[SERVICE_DAY].trip_ids == frozenset({"12E_T1"})
    assert ctx.days[SERVICE_DAY].route_ids == frozenset({"12E"})
    assert ctx.route_types == {"12E": 3}
    trip = ctx.trip(SERVICE_DAY, "12E_T1")
    assert trip is not None
    assert trip.route_id == "12E"
    assert trip.service_id == "SEM"
    assert trip.shape_id == "12E1"
    stop = ctx.stop(SERVICE_DAY, "41001")
    assert stop is not None and stop.parent_station == "ST1"
    assert [st.stop_id for st in ctx.stop_times(SERVICE_DAY, "12E_T1")] == ["41001", "CP41002"]
    index = ctx.search_index(SERVICE_DAY)
    assert [r["id"] for r in index["routes"]] == ["12E"]
    assert [s["id"] for s in index["stops"]] == ["41001", "CP41002"]
    assert "12E" in ctx.route_directions
    assert "12E" in ctx.route_shapes
    assert ctx.schedule_id_prefix is not None
    assert ctx.schedule_id_prefix["prefix"] == booking
    matched_ids = ctx.schedule_id_prefix["matched_ids"]
    assert isinstance(matched_ids, int) and matched_ids > 0


def test_clean_day_and_stretch_day_join_unprefixed_realtime_against_prefixed_static(
    tmp_path: Path,
) -> None:
    manifest = _load_manifest(tmp_path, "^[A-Z]{3,6}[0-9]{2}")
    raw_zip = _gtfs_zip("OCTO26")
    raw_sha = hashlib.sha256(raw_zip).hexdigest()
    edition = Edition("schedule.zip", raw_sha)
    schedules, ignored = load_contexts(
        manifest, SERVICE_DAY, {SERVICE_DAY: (edition,)}, lambda _: raw_zip
    )
    assert ignored == []

    # 08:05 local EST = 13:05 UTC on 2026-12-07
    t1 = datetime(2026, 12, 7, 13, 5, 0, tzinfo=UTC)
    t2 = datetime(2026, 12, 7, 13, 6, 0, tzinfo=UTC)
    t1_s = int(t1.timestamp())
    t2_s = int(t2.timestamp())
    captures = [
        DayCapture(
            "vehicle_positions",
            "vehicle_positions",
            t1,
            "vp1.pb",
            _vp_pb(t1_s, "12E_T1", "12E", "41001"),
        ),
        DayCapture(
            "trip_updates",
            "trip_updates",
            t1,
            "tu1.pb",
            _tu_pb(t1_s, "12E_T1", "12E", "CP41002"),
        ),
        DayCapture(
            "service_alerts",
            "service_alerts",
            t1,
            "sa1.pb",
            _sa_pb(t1_s, "12E", "41001"),
        ),
        DayCapture(
            "vehicle_positions",
            "vehicle_positions",
            t2,
            "vp2.pb",
            _vp_pb(t2_s, "12E_T1", "12E", "41001"),
        ),
        DayCapture(
            "trip_updates",
            "trip_updates",
            t2,
            "tu2.pb",
            _tu_pb(t2_s, "12E_T1", "12E", "CP41002"),
        ),
    ]
    cleaned = clean_from_inputs(manifest, SERVICE_DAY, schedules, captures)

    assert set(cleaned.trips) == {"12E_T1"}
    trip = cleaned.trips["12E_T1"]
    assert trip.route_id == "12E"
    assert cleaned.live_routes == {"12E"}
    assert trip.first_capture is not None
    assert any(interval.first.state.trip_id == "12E_T1" for interval in cleaned.vehicle_positions)
    assert cleaned.alerts is not None and len(cleaned.alerts) == 1

    # Stage v13 clean day and verify stretch_day joins against the raw (still-prefixed) ZIP!
    staged = write_clean_day(cleaned, tmp_path / "clean_root")
    receipt = json.loads((staged / "manifest.json").read_text(encoding="utf-8"))
    assert receipt["schedule_sha256"] == raw_sha
    assert receipt["schedule_id_prefix"]["prefix"] == "OCTO26"
    assert receipt["schedule_id_prefix"]["matched_ids"] > 0

    stretch_tmp = tmp_path / "stretch_tmp"
    stretch_tmp.mkdir()
    stretch = build_from_clean_dir(
        "fixture_prefix",
        SERVICE_DAY,
        staged,
        raw_zip,
        stretch_tmp,
        schedule_id_prefix_pattern=manifest.schedule_id_prefix_pattern,
    )
    assert stretch.facts.intervals > 0
    assert stretch.facts.unknown_trip == 0
    assert stretch.facts.trips_without_shape == 0
    assert stretch.facts.placed > 0


def test_live_schedule_reader_normalizes_prefixed_ids(tmp_path: Path) -> None:
    manifest = _load_manifest(tmp_path, "^[A-Z]{3,6}[0-9]{2}")
    zip_path = tmp_path / "gtfs.zip"
    zip_path.write_bytes(_gtfs_zip("OCTO26"))
    db_path = tmp_path / "live.sqlite"

    built = build_days(zip_path, db_path, manifest, [SERVICE_DAY])
    day_sched = built[SERVICE_DAY]
    assert day_sched is not None
    try:
        assert set(day_sched.trips) == {"12E_T1"}
        assert day_sched.trips["12E_T1"].route_id == "12E"
        assert dict(day_sched.route_types) == {"12E": 3}
        assert day_sched.route_identity.resolve("12") == "12E"
        with closing(sqlite3.connect(db_path)) as conn:
            rows = conn.execute("SELECT trip, seq, stop FROM stops ORDER BY seq").fetchall()
        assert rows == [("12E_T1", 1, "41001"), ("12E_T1", 2, "CP41002")]
    finally:
        day_sched.close()


def test_feed_validation_realtime_schedule_normalizes_zip_and_drops_non_wkt_areas(
    tmp_path: Path,
) -> None:
    raw_path = tmp_path / "schedule.zip"
    raw_bytes = _gtfs_zip("OCTO26", extra_files={"areas.txt": "area_id,area_name\nA1,Zone\n"})
    raw_path.write_bytes(raw_bytes)

    rewritten = realtime_schedule(
        raw_path,
        tmp_path,
        schedule_id_prefix_pattern="^[A-Z]{3,6}[0-9]{2}",
        provider_id="fixture_prefix",
    )
    assert rewritten != raw_path
    assert raw_path.read_bytes() == raw_bytes
    with ZipFile(rewritten) as zf:
        assert "areas.txt" not in zf.namelist()
        routes = list(csv.DictReader(io.TextIOWrapper(zf.open("routes.txt"), encoding="utf-8")))
        trips = list(csv.DictReader(io.TextIOWrapper(zf.open("trips.txt"), encoding="utf-8")))
        stops = list(csv.DictReader(io.TextIOWrapper(zf.open("stops.txt"), encoding="utf-8")))
        stop_times = list(
            csv.DictReader(io.TextIOWrapper(zf.open("stop_times.txt"), encoding="utf-8"))
        )
        calendar = list(csv.DictReader(io.TextIOWrapper(zf.open("calendar.txt"), encoding="utf-8")))
        shapes = list(csv.DictReader(io.TextIOWrapper(zf.open("shapes.txt"), encoding="utf-8")))

    assert [r["route_id"] for r in routes] == ["12E"]
    assert [(t["trip_id"], t["route_id"], t["service_id"], t["shape_id"]) for t in trips] == [
        ("12E_T1", "12E", "SEM", "12E1")
    ]
    assert [(s["stop_id"], s["parent_station"]) for s in stops] == [
        ("ST1", ""),
        ("41001", "ST1"),
        ("CP41002", ""),
    ]
    assert [(st["trip_id"], st["stop_id"]) for st in stop_times] == [
        ("12E_T1", "41001"),
        ("12E_T1", "CP41002"),
    ]
    assert [c["service_id"] for c in calendar] == ["SEM"]
    assert {s["shape_id"] for s in shapes} == {"12E1"}


def test_unmatched_declared_prefix_logs_warning_and_reports_zero_matches(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    # A booking format change (e.g. numeric-only or unprefixed) that matches 0 IDs must warn.
    raw_zip = _gtfs_zip("2027_")
    raw_sha = hashlib.sha256(raw_zip).hexdigest()

    with caplog.at_level(logging.WARNING):
        ctx = ArchiveScheduleContext(
            provider_id="fixture_prefix",
            dataset_version_id=1,
            edition_sha256=raw_sha,
            archive_bytes=raw_zip,
            service_dates=[SERVICE_DAY],
            timezone=ZoneInfo("America/Toronto"),
            schedule_id_prefix_pattern="^[A-Z]{3,6}[0-9]{2}",
        )
    assert ctx.schedule_id_prefix == {"prefix": None, "matched_ids": 0}
    assert any(
        "schedule_id_prefix_pattern" in rec.message and "0 of" in rec.message
        for rec in caplog.records
    )

    manifest = _load_manifest(tmp_path, "^[A-Z]{3,6}[0-9]{2}")
    zip_path = tmp_path / "unmatched.zip"
    zip_path.write_bytes(raw_zip)
    caplog.clear()
    with caplog.at_level(logging.WARNING):
        built = build_days(zip_path, tmp_path / "unmatched.sqlite", manifest, [SERVICE_DAY])
    assert built[SERVICE_DAY] is not None
    built[SERVICE_DAY].close()
    assert any(
        "schedule_id_prefix_pattern" in rec.message and "0 of" in rec.message
        for rec in caplog.records
    )


def test_prefix_stripping_collision_fails_closed() -> None:
    # Two different routes normalizing to the same route_id must fail closed.
    buf = io.BytesIO()
    with ZipFile(io.BytesIO(_gtfs_zip("OCTO26"))) as src, ZipFile(buf, "w", ZIP_DEFLATED) as dst:
        for info in src.infolist():
            content = src.read(info).decode("utf-8")
            if info.filename == "routes.txt":
                content += "JANV2712E,EX,12,Est Rail,2\n"
            dst.writestr(info.filename, content)
    colliding = buf.getvalue()
    with pytest.raises(InvalidScheduleEdition, match="route_id_prefix_conflict"):
        ArchiveScheduleContext(
            provider_id="fixture_prefix",
            dataset_version_id=1,
            edition_sha256=hashlib.sha256(colliding).hexdigest(),
            archive_bytes=colliding,
            service_dates=[SERVICE_DAY],
            timezone=ZoneInfo("America/Toronto"),
            schedule_id_prefix_pattern="^[A-Z]{3,6}[0-9]{2}",
        )


def test_partial_shapes_and_overlapping_calendar_dates_only_services_fail_closed() -> None:
    # Unprefixed shape_id in shapes.txt alongside prefixed IDs must fail closed.
    buf_shape = io.BytesIO()
    with (
        ZipFile(io.BytesIO(_gtfs_zip("OCTO26"))) as src,
        ZipFile(buf_shape, "w", ZIP_DEFLATED) as dst,
    ):
        for info in src.infolist():
            content = src.read(info).decode("utf-8")
            if info.filename == "shapes.txt":
                content += "12E1,45.551,-73.701,1\n"
            dst.writestr(info.filename, content)
    shape_zip = buf_shape.getvalue()
    with pytest.raises(InvalidScheduleEdition, match="id_prefix_partial_match"):
        ArchiveScheduleContext(
            provider_id="fixture_prefix",
            dataset_version_id=1,
            edition_sha256=hashlib.sha256(shape_zip).hexdigest(),
            archive_bytes=shape_zip,
            service_dates=[SERVICE_DAY],
            timezone=ZoneInfo("America/Toronto"),
            schedule_id_prefix_pattern="^[A-Z]{3,6}[0-9]{2}",
        )

    # Overlapping calendar_dates-only trips sharing a plain trip_id on one date fail closed.
    buf_cal = io.BytesIO()
    with (
        ZipFile(io.BytesIO(_gtfs_zip("OCTO26"))) as src,
        ZipFile(buf_cal, "w", ZIP_DEFLATED) as dst,
    ):
        for info in src.infolist():
            content = src.read(info).decode("utf-8")
            if info.filename == "calendar_dates.txt":
                content += "OCTO26HOL,20261226,1\nJANV27HOL,20261226,1\n"
            elif info.filename == "trips.txt":
                content += (
                    "OCTO2612E,OCTO26HOL,OCTO2612E_HOL,Est,0,OCTO2612E1\n"
                    "OCTO2612E,JANV27HOL,JANV2712E_HOL,Est,0,OCTO2612E1\n"
                )
            elif info.filename == "stop_times.txt":
                content += (
                    "OCTO2612E_HOL,09:00:00,09:00:00,OCTO2641001,1\n"
                    "JANV2712E_HOL,09:00:00,09:00:00,OCTO2641001,1\n"
                )
            dst.writestr(info.filename, content)
    cal_zip = buf_cal.getvalue()
    with pytest.raises(InvalidScheduleEdition, match="trip_id_prefix_conflict"):
        ArchiveScheduleContext(
            provider_id="fixture_prefix",
            dataset_version_id=1,
            edition_sha256=hashlib.sha256(cal_zip).hexdigest(),
            archive_bytes=cal_zip,
            service_dates=[SERVICE_DAY],
            timezone=ZoneInfo("America/Toronto"),
            schedule_id_prefix_pattern="^[A-Z]{3,6}[0-9]{2}",
        )


def test_partial_match_and_empty_remainder_fail_closed(tmp_path: Path) -> None:
    # Partial match: one extra stop omits the booking prefix while the rest carry OCTO26.
    buf_partial = io.BytesIO()
    with (
        ZipFile(io.BytesIO(_gtfs_zip("OCTO26"))) as src,
        ZipFile(buf_partial, "w", ZIP_DEFLATED) as dst,
    ):
        for info in src.infolist():
            content = src.read(info).decode("utf-8")
            if info.filename == "stops.txt":
                content += "99999,99999,Unprefixed,45.57,-73.72,0,\n"
            dst.writestr(info.filename, content)
    partial_zip = buf_partial.getvalue()
    with pytest.raises(InvalidScheduleEdition, match="id_prefix_partial_match"):
        ArchiveScheduleContext(
            provider_id="fixture_prefix",
            dataset_version_id=1,
            edition_sha256=hashlib.sha256(partial_zip).hexdigest(),
            archive_bytes=partial_zip,
            service_dates=[SERVICE_DAY],
            timezone=ZoneInfo("America/Toronto"),
            schedule_id_prefix_pattern="^[A-Z]{3,6}[0-9]{2}",
        )

    # An ID that is entirely prefix leaves nothing behind and must fail closed.
    buf_empty = io.BytesIO()
    with (
        ZipFile(io.BytesIO(_gtfs_zip("OCTO26"))) as src,
        ZipFile(buf_empty, "w", ZIP_DEFLATED) as dst,
    ):
        for info in src.infolist():
            content = src.read(info).decode("utf-8")
            if info.filename == "routes.txt":
                content += "JANV27,EX,99,Empty,3\n"
            dst.writestr(info.filename, content)
    empty_zip = buf_empty.getvalue()
    with pytest.raises(InvalidScheduleEdition, match="id_prefix_empty"):
        ArchiveScheduleContext(
            provider_id="fixture_prefix",
            dataset_version_id=1,
            edition_sha256=hashlib.sha256(empty_zip).hexdigest(),
            archive_bytes=empty_zip,
            service_dates=[SERVICE_DAY],
            timezone=ZoneInfo("America/Toronto"),
            schedule_id_prefix_pattern="^[A-Z]{3,6}[0-9]{2}",
        )

    # Live schedule reader also fails closed with a handled ValueError (in SCHEDULE_ERRORS).
    manifest = _load_manifest(tmp_path, "^[A-Z]{3,6}[0-9]{2}")
    partial_path = tmp_path / "partial.zip"
    partial_path.write_bytes(partial_zip)
    with pytest.raises(ValueError, match="matched only"):
        build_days(partial_path, tmp_path / "partial.sqlite", manifest, [SERVICE_DAY])


def test_realtime_schedule_normalizes_reference_tables_and_falls_back_on_csv_or_prefix_errors(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    extra = {
        "transfers.txt": (
            "from_stop_id,to_stop_id,from_route_id,to_route_id,"
            "from_trip_id,to_trip_id,transfer_type\n"
            "OCTO2641001,OCTO26CP41002,OCTO2612E,OCTO2612E,OCTO2612E_T1,OCTO2612E_T1,2\n"
        ),
        "pathways.txt": (
            "pathway_id,from_stop_id,to_stop_id,pathway_mode,is_bidirectional\n"
            "PW1,OCTO26ST1,OCTO2641001,1,1\n"
        ),
        "fare_rules.txt": "fare_id,route_id\nF1,OCTO2612E\n",
        "stop_areas.txt": "area_id,stop_id\nA1,OCTO2641001\n",
        "attributions.txt": (
            "attribution_id,agency_id,route_id,trip_id,organization_name,is_producer\n"
            "AT1,EX,OCTO2612E,OCTO2612E_T1,Example,1\n"
        ),
    }
    raw_path = tmp_path / "refs.zip"
    raw_path.write_bytes(_gtfs_zip("OCTO26", extra_files=extra))
    rewritten = realtime_schedule(
        raw_path,
        tmp_path,
        schedule_id_prefix_pattern="^[A-Z]{3,6}[0-9]{2}",
        provider_id="fixture_prefix",
    )
    with ZipFile(rewritten) as zf:
        transfers = list(
            csv.DictReader(io.TextIOWrapper(zf.open("transfers.txt"), encoding="utf-8"))
        )
        pathways = list(
            csv.DictReader(io.TextIOWrapper(zf.open("pathways.txt"), encoding="utf-8"))
        )
        fare_rules = list(
            csv.DictReader(io.TextIOWrapper(zf.open("fare_rules.txt"), encoding="utf-8"))
        )
        stop_areas = list(
            csv.DictReader(io.TextIOWrapper(zf.open("stop_areas.txt"), encoding="utf-8"))
        )
        attributions = list(
            csv.DictReader(io.TextIOWrapper(zf.open("attributions.txt"), encoding="utf-8"))
        )
    assert transfers[0]["from_stop_id"] == "41001"
    assert transfers[0]["to_stop_id"] == "CP41002"
    assert transfers[0]["from_route_id"] == "12E"
    assert transfers[0]["to_route_id"] == "12E"
    assert transfers[0]["from_trip_id"] == "12E_T1"
    assert transfers[0]["to_trip_id"] == "12E_T1"
    assert (pathways[0]["from_stop_id"], pathways[0]["to_stop_id"]) == ("ST1", "41001")
    assert fare_rules[0]["route_id"] == "12E"
    assert stop_areas[0]["stop_id"] == "41001"
    assert (
        attributions[0]["agency_id"],
        attributions[0]["route_id"],
        attributions[0]["trip_id"],
    ) == (
        "EX",
        "12E",
        "12E_T1",
    )

    # Malformed CSV (oversized field triggers csv.Error) must fall back to published schedule.
    bad_csv_path = tmp_path / "bad_csv.zip"
    oversized = "A" * (csv.field_size_limit() + 10)
    bad_csv_path.write_bytes(
        _gtfs_zip(
            "OCTO26",
            extra_files={"routes.txt": f"route_id,route_type\nOCTO26{oversized},3\n"},
        )
    )
    bad_csv_out = tmp_path / "bad_csv_out"
    bad_csv_out.mkdir()
    caplog.clear()
    with caplog.at_level(logging.WARNING):
        fallback = realtime_schedule(
            bad_csv_path,
            bad_csv_out,
            schedule_id_prefix_pattern="^[A-Z]{3,6}[0-9]{2}",
            provider_id="fixture_prefix",
        )
    assert fallback == bad_csv_path
    assert not (bad_csv_out / "schedule-realtime.zip").exists()
    assert any(
        "published schedule" in rec.message and "Error" in rec.message for rec in caplog.records
    )

    # Prefix consistency error (ValueError) must also fall back rather than aborting the loop.
    mixed_path = tmp_path / "mixed.zip"
    mixed_path.write_bytes(
        _gtfs_zip(
            "OCTO26",
            extra_files={"routes.txt": "route_id,route_type\nOCTO2612E,3\n99N,3\n"},
        )
    )
    mixed_out = tmp_path / "mixed_out"
    mixed_out.mkdir()
    caplog.clear()
    with caplog.at_level(logging.WARNING):
        fallback2 = realtime_schedule(
            mixed_path,
            mixed_out,
            schedule_id_prefix_pattern="^[A-Z]{3,6}[0-9]{2}",
            provider_id="fixture_prefix",
        )
    assert fallback2 == mixed_path
    assert not (mixed_out / "schedule-realtime.zip").exists()
    assert any(
        "published schedule" in rec.message and "ScheduleIdPrefixError" in rec.message
        for rec in caplog.records
    )


def test_live_schedule_reader_handles_short_rows_as_schedule_error(tmp_path: Path) -> None:
    manifest = _load_manifest(tmp_path, "^[A-Z]{3,6}[0-9]{2}")
    # Short row in trips.txt: DictReader yields None for missing columns.
    short_zip = tmp_path / "short_row.zip"
    short_zip.write_bytes(
        _gtfs_zip(
            "OCTO26",
            extra_files={"trips.txt": "route_id,service_id,trip_id\nOCTO2612E\n"},
        )
    )
    with pytest.raises(SCHEDULE_ERRORS) as exc_info:
        build_days(short_zip, tmp_path / "short.sqlite", manifest, [SERVICE_DAY])
    assert not isinstance(exc_info.value, TypeError)


def test_archive_context_logs_prefix_summary_and_undeclared_omits_manifest_field(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    raw_zip = _gtfs_zip("OCTO26")
    raw_sha = hashlib.sha256(raw_zip).hexdigest()
    with caplog.at_level(logging.INFO):
        ctx = ArchiveScheduleContext(
            provider_id="fixture_prefix",
            dataset_version_id=1,
            edition_sha256=raw_sha,
            archive_bytes=raw_zip,
            service_dates=[SERVICE_DAY],
            timezone=ZoneInfo("America/Toronto"),
            schedule_id_prefix_pattern="^[A-Z]{3,6}[0-9]{2}",
        )
    assert ctx.schedule_id_prefix is not None
    assert ctx.schedule_id_prefix["prefix"] == "OCTO26"
    matched_ids = ctx.schedule_id_prefix["matched_ids"]
    assert isinstance(matched_ids, int) and matched_ids > 0
    assert any(
        "OCTO26" in rec.message and str(matched_ids) in rec.message for rec in caplog.records
    )

    plain_manifest = _load_manifest(tmp_path, None)
    schedules, _ = load_contexts(
        plain_manifest,
        SERVICE_DAY,
        {SERVICE_DAY: (Edition("s.zip", raw_sha),)},
        lambda _: raw_zip,
    )
    t1 = datetime(2026, 12, 7, 13, 5, 0, tzinfo=UTC)
    vp = _vp_pb(int(t1.timestamp()), "OCTO2612E_T1", "OCTO2612E", "OCTO2641001")
    cleaned = clean_from_inputs(
        plain_manifest,
        SERVICE_DAY,
        schedules,
        [DayCapture("vehicle_positions", "vehicle_positions", t1, "vp.pb", vp)],
    )
    staged = write_clean_day(cleaned, tmp_path / "plain_clean")
    receipt = json.loads((staged / "manifest.json").read_text(encoding="utf-8"))
    assert "schedule_id_prefix" not in receipt


def test_undeclared_provider_never_strips_matching_prefix() -> None:
    raw_zip = _gtfs_zip("OCTO26")
    raw_sha = hashlib.sha256(raw_zip).hexdigest()
    ctx = ArchiveScheduleContext(
        provider_id="fixture_plain",
        dataset_version_id=1,
        edition_sha256=raw_sha,
        archive_bytes=raw_zip,
        service_dates=[SERVICE_DAY],
        timezone=ZoneInfo("America/Toronto"),
    )
    assert ctx.days[SERVICE_DAY].trip_ids == frozenset({"OCTO2612E_T1"})
    assert ctx.days[SERVICE_DAY].route_ids == frozenset({"OCTO2612E"})
    assert ctx.schedule_id_prefix is None
