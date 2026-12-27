import json
from collections import Counter
from dataclasses import replace
from datetime import UTC, date, datetime, time, timedelta
from hashlib import sha256
from io import BytesIO, StringIO
from pathlib import Path
from typing import Any, BinaryIO, cast
from zipfile import ZipFile
from zoneinfo import ZoneInfo

import boto3
import duckdb
import pytest
from botocore.exceptions import ClientError
from google.transit.gtfs_realtime_pb2 import Alert, FeedMessage, TripDescriptor, VehiclePosition
from history_fixtures import encode_manifest, scripted_feed_day, write_pack
from plain_day import Capture, recompute
from typer.testing import CliRunner

from transit_ops import clean_day_inputs, clean_days
from transit_ops.clean_day import CLEANING_VERSION, CleanDay, Reading, Stop, Trip, build_clean_day
from transit_ops.clean_day_inputs import archived_captures
from transit_ops.clean_day_lock import claim_clean_day
from transit_ops.clean_day_output import version_key, write_clean_day
from transit_ops.clean_day_realtime import DayCapture, FeedPoll
from transit_ops.clean_day_summary import summarize
from transit_ops.cli import app
from transit_ops.history.manifest import build_manifest
from transit_ops.history.poll_record import PollRecord
from transit_ops.ingestion.common import (
    build_bronze_object_storage_path,
    build_i3_object_storage_path,
    build_realtime_object_storage_path,
)
from transit_ops.ingestion.storage import S3BronzeStorage
from transit_ops.providers.declaration import load_declaration
from transit_ops.providers.schedule_archive import ArchiveScheduleContext
from transit_ops.stretch_day import stretch_key_prefix

DAY = date(2026, 6, 1)
NEXT = date(2026, 6, 2)
MIDNIGHT = datetime(2026, 6, 2, 4, tzinfo=UTC)
TRIPS = {
    "night": ("r", ["24:00:00", "24:05:00", "24:10:00", "24:15:00"]),
    "cancel": ("r", ["14:00:00"]),
    "missing": ("r", ["15:00:00"]),
    "capture_gap": ("r", ["15:05:00", "15:10:00"]),
    "forecast": ("r", ["16:00:00"]),
    "gap": ("metro", ["17:00:00"]),
}


def _edition(
    path: Path,
    trips: dict[str, tuple[str, list[str]]],
    day: date,
    *,
    route_type: int = 1,
    coords: str | tuple[str, ...] = "45.5,-73.6",
) -> dict[str, str]:
    with ZipFile(path, "w") as archive:
        archive.writestr("routes.txt", f"route_id,route_type\nr,3\nmetro,{route_type}\n")
        archive.writestr(
            "trips.txt",
            "route_id,service_id,trip_id,direction_id\n"
            + "".join(f"{route},s,{trip},0\n" for trip, (route, _) in trips.items()),
        )
        archive.writestr(
            "stops.txt",
            "stop_id,stop_name,stop_lat,stop_lon\n"
            + "".join(
                f"s{seq},Stop {seq},{pair}\n"
                for seq, pair in enumerate((coords,) * 4 if isinstance(coords, str) else coords, 1)
            ),
        )
        archive.writestr(
            "stop_times.txt",
            "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
            + "".join(
                f"{trip},{seq},s{seq},{time},{time}\n"
                for trip, (_, times) in trips.items()
                for seq, time in enumerate(times, 1)
            ),
        )
        archive.writestr(
            "calendar_dates.txt",
            "service_id,date,exception_type\n"
            + "".join(f"s,{day + timedelta(days=offset):%Y%m%d},1\n" for offset in range(4)),
        )
    return {
        "effective_date": day.isoformat(),
        "path": path.name,
        "sha256": sha256(path.read_bytes()).hexdigest(),
    }


def _seed_current_manifests(dest: Path, today: date, *missing: date) -> None:
    for days_ago in range(1, 15):
        day = today - timedelta(days=days_ago)
        if day not in missing:
            marker = dest / version_key("stm", day) / "manifest.json"
            marker.parent.mkdir(parents=True, exist_ok=True)
            marker.write_text("{}", encoding="utf-8")


def test_delayed_cleaning_skips_built_days_and_ignores_dates_before_window(tmp_path: Path) -> None:
    raw, dest = tmp_path / "raw", tmp_path / "clean"
    today = date(2026, 11, 23)
    _seed_current_manifests(dest, today)
    summary = StringIO()

    clean_days.run_clean_days(
        "stm",
        str(raw),
        str(dest),
        selection=datetime(2026, 11, 24, 2, 56, tzinfo=UTC),
        summary=summary,
    )

    report = summary.getvalue()
    assert "- Built: none\n" in report
    assert "- Still incomplete: 2026-11-23\n" in report
    skipped = ", ".join(f"2026-11-{day:02}" for day in range(9, 23))
    assert f"- Skipped as already built: {skipped}\n" in report
    assert "2026-11-08" not in report


@pytest.mark.parametrize("scheduled", [True, False])
def test_days_before_the_declared_first_day_are_neither_built_nor_marked(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, scheduled: bool
) -> None:
    raw, dest = tmp_path / "raw", tmp_path / "clean"
    today = date(2026, 11, 23)
    _seed_current_manifests(dest, today)
    declaration = clean_days.declaration_for("stm").model_copy(
        update={"clean_days_from": date(2026, 11, 20)}
    )
    monkeypatch.setattr(clean_days, "declaration_for", lambda _: declaration)
    summary = StringIO()

    clean_days.run_clean_days(
        "stm",
        str(raw),
        str(dest),
        selection=(
            datetime(2026, 11, 24, 2, 56, tzinfo=UTC) if scheduled else ("2026-11-15", "2026-11-22")
        ),
        summary=summary,
    )

    report = summary.getvalue()
    assert "- Skipped as already built: 2026-11-20, 2026-11-21, 2026-11-22\n" in report
    assert "2026-11-19" not in report
    assert "- Built: none\n" in report
    assert "- Recorded as not measured: none\n" in report


def test_clean_days_command_takes_one_kind_of_selection(tmp_path: Path) -> None:
    common = ["clean-days", "--provider", "stm", "--source", str(tmp_path), "--dest", str(tmp_path)]
    for extra in (
        [],
        ["--from", "2026-06-01"],
        ["--from", "2026-06-01", "--to", "2026-06-01", "--scheduled-at", "2026-06-02T16:17:00Z"],
        ["--scheduled-at", "2026-06-02T16:17:00"],
    ):
        result = CliRunner().invoke(app, [*common, *extra])
        assert result.exit_code == 2, (extra, result.output)


def test_clean_days_command_appends_its_summary(tmp_path: Path) -> None:
    dest = tmp_path / "clean"
    _seed_current_manifests(dest, date(2026, 11, 23))
    summary = tmp_path / "summary.md"
    summary.write_text("Earlier\n", encoding="utf-8")
    result = CliRunner().invoke(
        app,
        [
            "clean-days",
            "--provider",
            "stm",
            "--source",
            str(tmp_path / "raw"),
            "--dest",
            str(dest),
            "--scheduled-at",
            "2026-11-24T02:56:00+00:00",
            "--summary",
            str(summary),
        ],
    )
    assert result.exit_code == 0, result.output
    report = summary.read_text(encoding="utf-8")
    assert report.startswith("Earlier\n## Clean service days for stm\n")
    assert "- Built: none\n" in report


@pytest.mark.parametrize(
    ("zone", "hour", "minute", "ready"),
    [
        ("America/Toronto", 11, 59, False),
        ("America/Toronto", 12, 0, True),
        ("America/Vancouver", 12, 0, False),
        ("America/Vancouver", 15, 0, True),
    ],
)
def test_scheduled_cleaning_catches_up_only_after_local_overnight_margin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, zone: str, hour: int, minute: int, ready: bool
) -> None:
    raw, dest = tmp_path / "raw", tmp_path / "clean"
    today = date(2026, 11, 25)
    missed, yesterday = date(2026, 11, 23), date(2026, 11, 24)
    _seed_current_manifests(dest, today, missed, yesterday)
    # An older version does not count as built for the current cleaner.
    old_marker = dest / "stm" / str(missed) / f"v{int(CLEANING_VERSION) - 1}" / "manifest.json"
    old_marker.parent.mkdir(parents=True)
    old_marker.write_text("{}", encoding="utf-8")
    declaration = clean_days.declaration_for("stm").model_copy(update={"timezone": zone})
    monkeypatch.setattr(clean_days, "declaration_for", lambda _: declaration)

    archive = raw / "archive/v1/schedules/stm"
    archive.mkdir(parents=True)
    temporary_zip = archive / "schedule.zip"
    edition = _edition(temporary_zip, {"night": ("r", ["28:00:00"])}, missed)
    edition["path"] = f"{edition['sha256']}.zip"
    temporary_zip.rename(archive / edition["path"])
    (archive / "editions.json").write_text(
        json.dumps({"provider": "stm", "editions": [edition]}), encoding="utf-8"
    )
    _archive_capture(raw, datetime.combine(missed, time(18), UTC))
    _archive_capture(raw, datetime.combine(yesterday, time(18), UTC))
    summary = StringIO()

    clean_days.run_clean_days(
        "stm",
        str(raw),
        str(dest),
        selection=datetime(2026, 11, 25, hour, minute, tzinfo=UTC),
        summary=summary,
    )

    report = summary.getvalue()
    built = f"{missed}, {yesterday}" if ready else str(missed)
    incomplete = str(today) if ready else f"{yesterday}, {today}"
    assert f"- Built: {built}\n" in report
    assert f"- Still incomplete: {incomplete}\n" in report
    assert (dest / version_key("stm", missed) / "manifest.json").is_file()
    assert (dest / version_key("stm", yesterday) / "manifest.json").is_file() is ready
    assert (dest / "search/v1" / f"{version_key('stm', yesterday)}.json").is_file() is ready


def _feed(published: datetime) -> FeedMessage:
    feed = FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    feed.header.timestamp = int(published.timestamp())
    return feed


def test_dated_notice_uses_latest_decoded_source_update(tmp_path: Path) -> None:
    _index(tmp_path)
    manifest = clean_day_inputs.declaration_for("stm")
    licence = manifest.download_licence
    assert licence is not None
    dated_licence = licence.model_copy(update={"source_date_required": True})
    schedules = clean_day_inputs.schedule_contexts(manifest, DAY, tmp_path / "editions.json")
    captures = [
        DayCapture(
            "trip_updates", "trip_updates", captured, str(index), _feed(source).SerializeToString()
        )
        for index, (captured, source) in enumerate(
            [
                (MIDNIGHT, MIDNIGHT - timedelta(minutes=1)),
                (MIDNIGHT + timedelta(minutes=2), MIDNIGHT + timedelta(minutes=1)),
                (MIDNIGHT + timedelta(minutes=3), MIDNIGHT + timedelta(days=1)),
            ]
        )
    ]
    legacy = clean_day_inputs.clean_from_inputs(manifest, DAY, schedules, captures)
    assert legacy.source_date is None
    dated = manifest.model_copy(update={"download_licence": dated_licence})
    cleaned = clean_day_inputs.clean_from_inputs(dated, DAY, schedules, captures)
    output = write_clean_day(cleaned, tmp_path / "out")
    receipt = json.loads((output / "manifest.json").read_bytes())
    assert receipt["source_date"] == NEXT.isoformat()
    assert receipt["service_date"] == DAY.isoformat()


def _save(
    root: Path, feed: FeedMessage, family: str, captured: datetime, provider: str = "stm"
) -> None:
    payload = feed.SerializeToString()
    key = build_realtime_object_storage_path(
        provider, family, captured, sha256(payload).hexdigest()
    )
    path = root / key
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(payload)


@pytest.mark.parametrize("has_stopped", [False, True])
def test_gps_observation_requires_a_feed_without_stopped_reports(
    tmp_path: Path, has_stopped: bool
) -> None:
    edition = _edition(
        tmp_path / "schedule.zip",
        {"gps": ("r", ["12:00:00", "12:02:00", "12:03:00", "12:04:00"])},
        DAY,
        coords=("45.5,-73.6", "45.5,-73.61", "45.5,-73.62", "45.5,-73.621"),
    )
    (tmp_path / "editions.json").write_text(
        json.dumps({"provider": "stm", "editions": [edition]}), encoding="utf-8"
    )
    noon = datetime(2026, 6, 1, 16, tzinfo=UTC)
    captures: list[Capture] = []
    for published, forecasts in (
        (0, {1: 20, 2: 120, 3: 190}),
        (170, {2: 180 if has_stopped else 125}),
    ):
        captured = noon + timedelta(seconds=published)
        feed = _feed(captured)
        update = feed.entity.add(id="forecast").trip_update
        update.trip.trip_id, update.trip.start_date = "gps", "20260601"
        update.vehicle.id = "vehicle"
        for sequence, estimate in forecasts.items():
            event = update.stop_time_update.add(stop_sequence=sequence).arrival
            event.time = int(noon.timestamp()) + estimate
            if estimate < published:
                event.uncertainty = 0
        _save(tmp_path, feed, "trip_updates", captured)
        captures.append(("trip_updates", captured, feed.SerializeToString()))
    for seconds, longitude, ident in (
        (-60, -73.6, "vehicle"),
        (0, -73.6001, "vehicle"),
        (50, -73.608, "vehicle"),
        (80, -73.6102, "vehicle"),
        (100, -73.61, "vehicle"),
        (140, -73.621, "other-vehicle"),
        (160, -73.6205, "vehicle"),  # Within 50 m of both stops 3 and 4.
        (240, -73.621, "vehicle"),
        (300, -73.622, "gapped-vehicle"),
        (500, -73.621, "gapped-vehicle"),  # An outside fix 200 seconds earlier is too old.
    ):
        captured = noon + timedelta(seconds=seconds)
        feed = _feed(captured)
        vehicle = feed.entity.add(id="gps").vehicle
        vehicle.trip.trip_id, vehicle.trip.start_date = "gps", "20260601"
        vehicle.vehicle.id = ident
        if seconds == 100:
            vehicle.current_status = VehiclePosition.IN_TRANSIT_TO
        vehicle.position.latitude, vehicle.position.longitude = 45.5, longitude
        _save(tmp_path, feed, "vehicle_positions", captured)
        captures.append(("vehicle_positions", captured, feed.SerializeToString()))
    if has_stopped:
        captured = noon + timedelta(minutes=5)
        feed = _feed(captured)
        vehicle = feed.entity.add(id="elsewhere").vehicle
        vehicle.current_status = VehiclePosition.STOPPED_AT
        _save(tmp_path, feed, "vehicle_positions", captured)
        captures.append(("vehicle_positions", captured, feed.SerializeToString()))
    else:
        captured = noon + timedelta(seconds=270)
        feed = _feed(captured)
        update = feed.entity.add(id="exact").trip_update
        update.trip.trip_id, update.trip.start_date = "gps", "20260601"
        event = update.stop_time_update.add(stop_sequence=4).arrival
        event.time = int(noon.timestamp()) + 240
        event.uncertainty = 0
        _save(tmp_path, feed, "trip_updates", captured)
        captures.append(("trip_updates", captured, feed.SerializeToString()))
    with duckdb.connect() as db:
        rows = _rows(db, _run(tmp_path, DAY) / "stop_events.parquet")
    by_sequence = {row["stop_sequence"]: row for row in rows}
    _, _, plain = recompute(
        tmp_path / "schedule.zip",
        captures,
        DAY,
        {"r"},
        zone=ZoneInfo("America/Toronto"),
        no_live_types=set(),
    )
    if has_stopped:
        assert [by_sequence[seq]["basis"] for seq in range(1, 5)] == [
            "trip_update_passed",
            "trip_update_passed",
            "trip_update_passed",
            "not_observed",
        ]
        assert by_sequence[2]["delay_seconds"] == 60
        assert not any(reading.basis == "vehicle_nearby" for reading in plain.values())
    else:
        for seq, seconds, event in ((1, 0, "departure"), (2, 73, "arrival")):
            row = by_sequence[seq]
            assert row["basis"] == "vehicle_nearby"
            assert row["observed_event"] == event
            observed = noon + timedelta(seconds=seconds)
            assert row["observed_at_utc"] == observed
            assert plain["gps", seq].basis == "vehicle_nearby"
            assert plain["gps", seq].second == int(observed.timestamp())
        assert by_sequence[3]["basis"] == "trip_update_passed"
        assert by_sequence[4]["basis"] == plain["gps", 4].basis == "trip_update_reported"


def test_overnight_origin_departure_terminus_and_stop_capture_gap(tmp_path: Path) -> None:
    edition = _edition(
        tmp_path / "overnight.zip",
        {"night": ("r", ["24:00:00", "24:02:00", "24:06:00", "24:08:00"])},
        DAY,
        coords=("45.5,-73.6", "45.5,-73.61", "45.5,-73.62", "45.5,-73.63"),
    )
    (tmp_path / "editions.json").write_text(
        json.dumps({"provider": "stm", "editions": [edition]}), encoding="utf-8"
    )
    for seconds, sequence, lon, status in (
        (-120, 1, -73.6, VehiclePosition.STOPPED_AT),
        (0, 1, -73.6, VehiclePosition.STOPPED_AT),
        (30, 2, -73.602, VehiclePosition.IN_TRANSIT_TO),
        (45, 1, -73.6, VehiclePosition.STOPPED_AT),  # Regression after progression.
        (360, 3, -73.62, VehiclePosition.STOPPED_AT),
        (480, 4, -73.6302, VehiclePosition.IN_TRANSIT_TO),
    ):
        captured = MIDNIGHT + timedelta(seconds=seconds)
        feed = _feed(captured)
        vehicle = feed.entity.add(id="v").vehicle
        vehicle.trip.trip_id, vehicle.trip.start_date = "night", "20260602"
        vehicle.vehicle.id = "v"
        vehicle.current_stop_sequence = sequence
        vehicle.current_status = status
        vehicle.position.latitude, vehicle.position.longitude = 45.5, lon
        _save(tmp_path, feed, "vehicle_positions", captured)
    for seconds in range(-300, 541, 60):
        captured = MIDNIGHT + timedelta(seconds=seconds)
        feed = _feed(captured)
        feed.entity.add(id="poll")
        _save(tmp_path, feed, "trip_updates", captured)

    directory = _run(tmp_path, DAY)
    with duckdb.connect() as db:
        stops = sorted(
            _rows(db, directory / "stop_events.parquet"), key=lambda r: r["stop_sequence"]
        )
        (trip,) = _rows(db, directory / "trip_days.parquet")
    assert trip["state"] == "ran"
    assert stops[0]["observed_event"] == "departure"
    assert stops[0]["observed_at_utc"] == MIDNIGHT
    assert stops[1]["basis"] == "not_observed"
    assert stops[1]["trip_exclusion_reason"] == "capture_gap"
    assert stops[2]["basis"] == "vehicle_stopped"
    assert stops[2]["trip_exclusion_reason"] is None
    assert stops[3]["basis"] == "not_observed"
    assert trip["terminus_reached_at_utc"] == MIDNIGHT + timedelta(minutes=8)
    assert trip["terminus_vehicle_id"] == "v"


def test_segment_runs_keep_service_dates_and_apply_static_guards(tmp_path: Path) -> None:
    midnight = int(MIDNIGHT.timestamp())
    first = Stop(
        "first",
        midnight - 60,
        midnight - 60,
        Reading(midnight - 60, None, "vehicle_stopped", "departure"),
    )
    second = Stop(
        "second",
        midnight + 60,
        midnight + 90,
        Reading(midnight + 60, None, "vehicle_stopped", "arrival"),
    )
    stops = {19: second, 3: first}
    trip = Trip("r", 1, midnight - 60, stops, end=midnight + 90)
    trips = {
        "valid": trip,
        "no_live": replace(trip, route_id="rail", relationship=(0, TripDescriptor.CANCELED)),
        "cancelled": replace(trip, relationship=(0, TripDescriptor.CANCELED)),
        "capture_gap": replace(
            trip,
            stops={
                3: replace(first, observed=None),
                19: replace(second, observed=None),
            },
        ),
        "missing": replace(trip, stops={3: first, 19: replace(second, observed=None)}),
        "incomparable": replace(
            trip,
            stops={
                3: first,
                19: replace(second, observed=Reading(midnight, None, "vehicle_nearby", "arrival")),
            },
        ),
        "invalid": replace(trip, stops={3: first, 19: replace(second, arrival=midnight - 60)}),
        "negative": replace(
            trip,
            stops={
                3: first,
                19: replace(
                    second, observed=Reading(midnight - 61, None, "vehicle_stopped", "arrival")
                ),
            },
        ),
        "excessive": replace(
            trip,
            stops={
                3: first,
                19: replace(
                    second, observed=Reading(midnight + 541, None, "vehicle_stopped", "arrival")
                ),
            },
        ),
        "added": replace(trip, added=True),
        "no_route": replace(trip, route_id=None),
        "only_one": replace(trip, stops={3: first}),
    }
    day = CleanDay(
        "stm", DAY, "a" * 64, trips, {"r"}, midnight - 86_400, ZoneInfo("America/Toronto")
    )
    with duckdb.connect() as db:
        directory = write_clean_day(day, tmp_path)
        rows = _rows(db, directory / "segment_runs.parquet")
        next_day = write_clean_day(replace(day, date=NEXT, trips={"valid": trip}), tmp_path)
        (next_run,) = _rows(db, next_day / "segment_runs.parquet")
    assert {row["trip_id"]: row["exclusion"] for row in rows} == {
        "valid": None,
        "no_live": "route_without_live_data",
        "cancelled": "cancelled",
        "capture_gap": "capture_gap",
        "missing": "missing_observation",
        "incomparable": "incomparable_basis",
        "invalid": "invalid_scheduled_run",
        "negative": "negative_observed_run",
        "excessive": "excessive_observed_run",
    }
    (run,) = [row for row in rows if row["trip_id"] == "valid"]
    assert run == {
        "provider": "stm",
        "cleaning_version": CLEANING_VERSION,
        "service_date": DAY,
        "trip_id": "valid",
        "route_id": "r",
        "direction_id": 1,
        "from_stop": "first",
        "to_stop": "second",
        "from_sequence": 3,
        "to_sequence": 19,
        "observed_departure_at": MIDNIGHT - timedelta(minutes=1),
        "observed_arrival_at": MIDNIGHT + timedelta(minutes=1),
        "scheduled_departure_at": MIDNIGHT - timedelta(minutes=1),
        "scheduled_run_seconds": 120,
        "observed_run_seconds": 120,
        "from_basis": "vehicle_stopped",
        "to_basis": "vehicle_stopped",
        "exclusion": None,
    }
    assert next_run == {**run, "service_date": NEXT}


def _capture_fixture(root: Path) -> None:
    stamp = MIDNIGHT - timedelta(hours=6)
    feed = _feed(stamp)
    cancel = feed.entity.add(id="cancel").trip_update
    cancel.trip.trip_id = "cancel"
    cancel.trip.start_date = "20260601"
    cancel.trip.schedule_relationship = TripDescriptor.CANCELED
    withdrawn = feed.entity.add(id="withdrawn").trip_update
    withdrawn.trip.trip_id = "night"
    withdrawn.trip.start_date = "20260601"
    withdrawn.trip.schedule_relationship = TripDescriptor.CANCELED
    forecast = feed.entity.add(id="forecast").trip_update
    forecast.trip.trip_id = "forecast"
    forecast.trip.start_date = "20260601"
    forecast.stop_time_update.add(stop_sequence=1).arrival.time = int(stamp.timestamp()) + 60
    extra = feed.entity.add(id="TR123").trip_update
    extra.trip.trip_id = "TR123"
    extra.trip.route_id = "r"
    extra.trip.start_date = "20260601"
    extra.trip.schedule_relationship = TripDescriptor.ADDED
    item = extra.stop_time_update.add(stop_sequence=1, stop_id="s1")
    item.arrival.time = int(stamp.timestamp()) - 20
    item.arrival.uncertainty = 0
    _save(root, feed, "trip_updates", stamp)
    _save(root, feed, "trip_updates", stamp + timedelta(seconds=30))
    feed.entity.add().CopyFrom(feed.entity[0])
    _save(root, feed, "trip_updates", stamp + timedelta(seconds=40))

    # Both feeds bracket the silent 15:00 trip. Vehicle polls lapse during
    # the later trip even though the trip-update feed stays current.
    for minute in range(-5, 12):
        stamp = MIDNIGHT - timedelta(hours=9) + timedelta(minutes=minute)
        feed = _feed(stamp)
        feed.entity.add(id="coverage").trip_update.trip.route_id = "r"
        _save(root, feed, "trip_updates", stamp)
        if not 2 <= minute <= 5:
            published = stamp - timedelta(minutes=minute - 1) if 6 <= minute <= 7 else stamp
            feed = _feed(published)
            feed.entity.add(id=f"coverage-{minute}").vehicle.trip.route_id = "r"
            _save(root, feed, "vehicle_positions", stamp)

    for seconds, delay in ((-60, 20), (-30, 10)):
        stamp = MIDNIGHT + timedelta(seconds=seconds)
        feed = _feed(stamp)
        entity = feed.entity.add(id="night")
        update = entity.trip_update
        update.trip.trip_id = "night"
        update.trip.start_date = "20260601"
        update.trip.schedule_relationship = TripDescriptor.SCHEDULED
        update.vehicle.id = "v1"
        update.stop_time_update.add(stop_sequence=1).arrival.delay = delay
        update.stop_time_update.add(stop_sequence=2).departure.delay = -40
        feed.entity.add().CopyFrom(entity)
        _save(root, feed, "trip_updates", stamp)

    for seconds, seq, lat, status in (
        (45, 1, 45.51, VehiclePosition.STOPPED_AT),
        (520, 3, 45.50, VehiclePosition.IN_TRANSIT_TO),
        (633, 3, 45.50, VehiclePosition.STOPPED_AT),
        (650, 3, 45.50, VehiclePosition.STOPPED_AT),
        (670, 3, 45.50, VehiclePosition.STOPPED_AT),
        (680, 3, 45.50003, VehiclePosition.STOPPED_AT),  # GPS jitter
        (700, 3, 45.50, VehiclePosition.STOPPED_AT),
        (730, 3, 45.50, VehiclePosition.STOPPED_AT),
        (790, 3, 45.50, VehiclePosition.STOPPED_AT),  # Exactly 60 seconds keeps the interval.
        (860, 3, 45.50, VehiclePosition.STOPPED_AT),  # Same state after a reporting gap.
        (870, 3, 45.5002, VehiclePosition.STOPPED_AT),  # Movement alone exceeds 15 m.
        (880, 3, 45.5002, VehiclePosition.STOPPED_AT),  # Occupancy alone changes.
    ):
        stamp = MIDNIGHT + timedelta(seconds=seconds)
        feed = _feed(stamp)
        vehicle = feed.entity.add(id="v1").vehicle
        vehicle.trip.trip_id = "night"  # Match the previous service day's window without a date.
        vehicle.vehicle.id = "v1"
        vehicle.current_stop_sequence = seq
        vehicle.current_status = status
        vehicle.position.latitude = lat
        vehicle.position.longitude = -73.6
        if seconds == 880:
            vehicle.occupancy_status = VehiclePosition.FEW_SEATS_AVAILABLE
            vehicle.occupancy_percentage = 42
        if seconds == 650:
            feed.entity.add().CopyFrom(feed.entity[0])
        _save(root, feed, "vehicle_positions", stamp)
        if seconds == 790:
            # A replay during the gap does not extend vehicle reporting.
            _save(root, feed, "vehicle_positions", stamp + timedelta(seconds=40))

    stamp = MIDNIGHT + timedelta(seconds=930)
    feed = _feed(stamp)
    update = feed.entity.add(id="night").trip_update
    update.trip.trip_id = "night"
    update.trip.start_date = "20260601"
    update.vehicle.id = "v1"
    update.stop_time_update.add(stop_sequence=1).arrival.delay = 900
    arrival = update.stop_time_update.add(stop_sequence=4).arrival
    arrival.time = int(stamp.timestamp()) - 5
    arrival.uncertainty = 0
    _save(root, feed, "trip_updates", stamp)
    _save(root, _feed(stamp), "trip_updates", stamp + timedelta(seconds=10))
    malformed = b"not protobuf"
    key = build_realtime_object_storage_path(
        "stm", "trip_updates", stamp + timedelta(seconds=20), sha256(malformed).hexdigest()
    )
    (root / key).write_bytes(malformed)


def _run(root: Path, day: date, provider: str = "stm") -> Path:
    result = CliRunner().invoke(app, _args(root, day, provider))
    assert result.exit_code == 0, (result.output, result.exception)
    return root / "out" / version_key(provider, day)


def _args(root: Path, day: date, provider: str = "stm") -> list[str]:
    return [
        "clean-day",
        "--provider",
        provider,
        "--date",
        day.isoformat(),
        "--bronze",
        str(root),
        "--editions",
        str(root / "editions.json"),
        "--out",
        str(root / "out"),
    ]


def _index(root: Path) -> list[dict[str, str]]:
    editions = [
        _edition(root / "old.zip", TRIPS, DAY),
        _edition(root / "new.zip", {"night": ("r", ["10:00:00"])}, NEXT),
    ]
    (root / "editions.json").write_text(
        json.dumps({"provider": "stm", "editions": editions}),
        encoding="utf-8",
    )
    return editions


def _rows(db: duckdb.DuckDBPyConnection, path: Path) -> list[dict[str, Any]]:
    source = db.read_parquet(str(path))
    periods = (
        "list_transform(active_periods, lambda p: struct_pack("
        "start_utc := timezone('UTC', p.start_utc), end_utc := timezone('UTC', p.end_utc)"
        ")) AS active_periods"
    )
    projection = ", ".join(
        periods
        if name == "active_periods"
        else f"timezone('UTC', {name}) AS {name}"
        if column_type == duckdb.sqltypes.TIMESTAMP_TZ
        else name
        for name, column_type in zip(source.columns, source.types, strict=True)
    )
    return [
        dict(
            zip(
                source.columns,
                (
                    value.replace(tzinfo=UTC) if isinstance(value, datetime) else value
                    for value in row
                ),
                strict=True,
            )
        )
        for row in source.project(projection).fetchall()
    ]


def _verify_manifest(
    db: duckdb.DuckDBPyConnection, directory: Path, edition: dict[str, str]
) -> None:
    manifest = json.loads((directory / "manifest.json").read_bytes())
    expected = {
        "trip_days.parquet",
        "stop_events.parquet",
        "scheduled_stop_times.parquet",
        "vehicle_positions.parquet",
        "feed_polls.parquet",
        "prediction_samples.parquet",
        "segment_runs.parquet",
    }
    assert manifest["schedule_sha256"] == edition["sha256"]
    assert manifest["cleaning_version"] == CLEANING_VERSION
    declaration = clean_day_inputs.declaration_for(manifest["provider"])
    assert manifest["scorecard_declaration"] == {
        "timezone": declaration.timezone,
        "live_source_lag_seconds": declaration.live_source_lag_seconds,
        "feeds": [
            *sorted(set(clean_day_inputs.realtime_feeds(declaration).values())),
            *(["alerts"] if "alerts" not in manifest else []),
        ],
        "unpublished_vehicle_fields": declaration.unpublished_vehicle_fields,
    }
    if manifest["provider"] == "octranspo":
        assert manifest["alerts"] == "not_tracked"
    else:
        assert "alerts" not in manifest
        expected.add("alerts.parquet")
    assert set(manifest["files"]) == {p.name for p in directory.glob("*.parquet")} == expected
    for name in expected:
        path = directory / name
        metadata = dict(
            db.execute("SELECT key, value FROM parquet_kv_metadata(?)", [str(path)]).fetchall()
        )
        assert metadata[b"schedule_sha256"] == edition["sha256"].encode()
        assert metadata[b"cleaning_version"] == CLEANING_VERSION.encode()
        rows = _rows(db, path)
        assert all(row["cleaning_version"] == CLEANING_VERSION for row in rows)
        payload = path.read_bytes()
        assert manifest["files"][name] == {
            "rows": len(rows),
            "sha256": sha256(payload).hexdigest(),
            "byte_size": len(payload),
        }


@pytest.mark.parametrize("continuous", [False, True])
def test_prediction_samples_use_latest_publication_in_each_covered_bucket(
    tmp_path: Path, continuous: bool
) -> None:
    editions = _index(tmp_path)
    observed = MIDNIGHT + timedelta(minutes=5)
    leads = [50, 100, 150, 200, 250, 350, 400, 450, 500, 550, 610, 0]
    if continuous:
        leads.extend(range(660, 2461, 60))
    for lead in leads:
        captured = observed - timedelta(seconds=lead)
        poll = _feed(captured)
        poll.entity.add(id="poll")
        _save(tmp_path, poll, "trip_updates", captured)
    for lead, capture_lead, error in (
        (1500, 1499, -26),  # In the 20-minute bucket, across a capture outage.
        (2400, 2399, -28),  # At the exclusive cap.
        (601, 599, -12),
        (310, 309, 17),
        (300, 298, 31),
        (180, 125, 2**62),  # Invalid timestamp at the cutoff cannot mask a valid prediction.
        (180, 120, 20),
        (230, 100, 99),  # An older publication arrives after the 3-minute candidate.
        (60, 57, -4),
        (59, 56, 50),
    ):
        published = observed - timedelta(seconds=lead)
        captured = observed - timedelta(seconds=capture_lead)
        feed = _feed(captured)
        update = feed.entity.add(id="night").trip_update
        update.trip.trip_id = "night"
        update.trip.start_date = "20260601"
        update.timestamp = int(published.timestamp())
        arrival = update.stop_time_update.add(stop_sequence=2).arrival
        if lead == 300:
            arrival.delay = error
        else:
            arrival.time = int(observed.timestamp()) + error
        _save(tmp_path, feed, "trip_updates", captured)

    feed = _feed(observed)
    vehicle = feed.entity.add(id="v1").vehicle
    vehicle.trip.trip_id = "night"
    vehicle.trip.start_date = "20260601"
    vehicle.vehicle.id = "v1"
    vehicle.current_stop_sequence = 2
    vehicle.current_status = VehiclePosition.STOPPED_AT
    vehicle.position.latitude = 45.5
    vehicle.position.longitude = -73.6
    _save(tmp_path, feed, "vehicle_positions", observed)

    directory = _run(tmp_path, DAY)
    with duckdb.connect() as db:
        stops = _rows(db, directory / "stop_events.parquet")
        samples = _rows(db, directory / "prediction_samples.parquet")
        _verify_manifest(db, directory, editions[0])
    night = {row["stop_sequence"]: row for row in stops if row["trip_id"] == "night"}
    assert night[1]["observed_at_utc"] is None
    assert night[2]["observed_at_utc"] == observed
    expected = [(1, 60, -4), (3, 180, 20), (5, 300, 31), (10, 601, -12)]
    if continuous:
        expected.append((20, 1500, -26))
    assert samples == [
        {
            "provider": "stm",
            "service_date": DAY,
            "route_id": "r",
            "direction_id": 0,
            "trip_id": "night",
            "stop_id": "s2",
            "stop_sequence": 2,
            "basis": "vehicle_stopped",
            "observed_event": "arrival",
            "cleaning_version": CLEANING_VERSION,
            "horizon_minutes": horizon,
            "published_at_utc": observed - timedelta(seconds=lead),
            "predicted_at_utc": observed + timedelta(seconds=error),
            "error_seconds": error,
            "actual_lead_seconds": lead,
        }
        for horizon, lead, error in expected
    ]


def _alert_body(description: str) -> bytes:
    return json.dumps(
        {
            "messages": [
                {
                    "id": "night-work",
                    "header": {"fr": "Travaux", "en": "Construction"},
                    "description": {"en": description},
                    "informed_entities": [{"route_short_name": "r", "stop_code": "s1"}],
                    "activePeriod": [{"start": int(MIDNIGHT.timestamp()) - 600}],
                    "cause": "Agency cause",
                    "effect": "Agency effect",
                }
            ]
        }
    ).encode()


def test_clean_i3_alert_versions_across_local_midnight(tmp_path: Path) -> None:
    editions = _index(tmp_path)
    first, repeat, revised, later = (
        MIDNIGHT + timedelta(minutes=minute) for minute in (-10, -5, -1, 0)
    )
    original, updated = _alert_body("Use the temporary stop"), _alert_body("Use stop 2")
    for captured, body in (
        (first, original),
        (repeat, original),
        (revised, updated),
        (later, updated),
    ):
        path = tmp_path / build_i3_object_storage_path(
            provider_id="stm", captured_at_utc=captured, checksum_sha256=sha256(body).hexdigest()
        )
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(body)
        _save(tmp_path, _feed(captured), "trip_updates", captured)

    current, following = _run(tmp_path, DAY), _run(tmp_path, NEXT)
    with duckdb.connect(config={"TimeZone": "UTC"}) as db:
        for directory, edition in zip((current, following), editions, strict=True):
            _verify_manifest(db, directory, edition)
        rows = _rows(db, current / "alerts.parquet")
        next_rows = _rows(db, following / "alerts.parquet")

    initial, changed = sorted(rows, key=lambda row: row["first_seen_at_utc"])
    assert initial["version"] != changed["version"]
    assert initial["description_en"] == "Use the temporary stop"
    assert changed["description_en"] == "Use stop 2"
    assert (initial["first_seen_at_utc"], initial["last_seen_at_utc"]) == (first, repeat)
    assert (changed["first_seen_at_utc"], changed["last_seen_at_utc"]) == (revised, revised)
    assert next_rows == [
        {**changed, "service_date": NEXT, "first_seen_at_utc": later, "last_seen_at_utc": later}
    ]
    for row in rows:
        assert (row["alert_id"], row["source"]) == ("night-work", "api_i3_json")
        assert (row["header_en"], row["header_fr"], row["description_fr"]) == (
            "Construction",
            "Travaux",
            None,
        )
        assert row["active_periods"] == [{"start_utc": first.replace(tzinfo=None), "end_utc": None}]
        assert (row["route_ids"], row["stop_ids"]) == (["r"], ["s1"])
        assert (row["cause"], row["effect"]) == ("Agency cause", "Agency effect")


def test_clean_declared_gtfs_rt_alert_feed(tmp_path: Path) -> None:
    provider = "sto"
    edition = _edition(tmp_path / "schedule.zip", TRIPS, DAY)
    (tmp_path / "editions.json").write_text(
        json.dumps({"provider": provider, "editions": [edition]}), encoding="utf-8"
    )
    captured = MIDNIGHT - timedelta(hours=1)
    feed = _feed(captured)
    alert = feed.entity.add(id="test-alert").alert
    alert.header_text.translation.add(language="fr", text="Arrêt déplacé")
    selector = alert.informed_entity.add(route_id="r", stop_id="s1", direction_id=0)
    alert.cause, alert.effect = Alert.CONSTRUCTION, Alert.DETOUR
    _save(tmp_path, feed, "service_alerts", captured, provider)
    selector.direction_id = 1
    _save(tmp_path, feed, "service_alerts", captured + timedelta(minutes=1), provider)

    destination = _run(tmp_path, DAY, provider)
    with duckdb.connect(config={"TimeZone": "UTC"}) as db:
        _verify_manifest(db, destination, edition)
        rows = _rows(db, destination / "alerts.parquet")
        polls = _rows(db, destination / "feed_polls.parquet")
    assert [(p["feed"], p["result"], p["entity_count"]) for p in polls] == [
        ("service_alerts", "ok", 1),
        ("service_alerts", "ok", 1),
    ]
    assert len({r["version"] for r in rows}) == len(rows) == 2
    for row in rows:
        assert row["source"] == "gtfs_rt_service_alerts"
        assert (row["route_ids"], row["stop_ids"]) == (["r"], ["s1"])
        assert (row["header_en"], row["header_fr"]) == (None, "Arrêt déplacé")
        assert (row["cause"], row["effect"]) == ("CONSTRUCTION", "DETOUR")


def test_alert_feed_polls_record_every_attempt(tmp_path: Path) -> None:
    provider = "sto"
    edition = _edition(tmp_path / "schedule.zip", TRIPS, DAY)
    (tmp_path / "editions.json").write_text(
        json.dumps({"provider": provider, "editions": [edition]}), encoding="utf-8"
    )
    captured = MIDNIGHT - timedelta(hours=1)
    feed = _feed(captured)
    alert = feed.entity.add(id="a").alert
    alert.informed_entity.add(route_id="r")
    _save(tmp_path, feed, "service_alerts", captured, provider)
    _save(tmp_path, feed, "service_alerts", captured + timedelta(seconds=30), provider)
    _save(
        tmp_path,
        _feed(captured + timedelta(minutes=1)),
        "service_alerts",
        captured + timedelta(minutes=1),
        provider,
    )
    malformed = b"not protobuf"
    key = build_realtime_object_storage_path(
        "sto", "service_alerts", captured + timedelta(minutes=2), sha256(malformed).hexdigest()
    )
    (tmp_path / key).write_bytes(malformed)

    destination = _run(tmp_path, DAY, provider)
    with duckdb.connect(config={"TimeZone": "UTC"}) as db:
        polls = _rows(db, destination / "feed_polls.parquet")
    assert [p["feed"] for p in polls] == ["service_alerts"] * 4
    assert [(p["result"], p["entity_count"], p["feed_timestamp_utc"]) for p in polls] == [
        ("ok", 1, captured),
        ("duplicate", 1, captured),
        ("empty", 0, captured + timedelta(minutes=1)),
        ("error", None, None),
    ]
    assert [p["captured_at_utc"] for p in polls] == [
        captured + timedelta(seconds=offset) for offset in (0, 30, 60, 120)
    ]
    assert [p["payload_bytes"] for p in polls] == [
        len(feed.SerializeToString()),
        len(feed.SerializeToString()),
        len(_feed(captured + timedelta(minutes=1)).SerializeToString()),
        len(malformed),
    ]
    assert len({p["attempt_id"] for p in polls}) == 4
    assert polls[-1]["attempt_id"] == (tmp_path / key).name


def test_i3_alert_feed_polls(tmp_path: Path) -> None:
    _index(tmp_path)
    captured = MIDNIGHT - timedelta(hours=1)
    original = _alert_body("Use the temporary stop")
    for stamp, body in (
        (captured, original),
        (captured + timedelta(seconds=30), original),
        (captured + timedelta(minutes=1), b'{"messages": []}'),
        (captured + timedelta(minutes=2), b"invalid JSON"),
        (captured + timedelta(minutes=3), b"null"),
    ):
        path = tmp_path / build_i3_object_storage_path(
            provider_id="stm", captured_at_utc=stamp, checksum_sha256=sha256(body).hexdigest()
        )
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(body)
        _save(tmp_path, _feed(stamp), "trip_updates", stamp)

    destination = _run(tmp_path, DAY)
    with duckdb.connect(config={"TimeZone": "UTC"}) as db:
        polls = _rows(db, destination / "feed_polls.parquet")
    alert_polls = [p for p in polls if p["feed"] == "i3_alerts"]
    assert [(p["result"], p["entity_count"], p["feed_timestamp_utc"]) for p in alert_polls] == [
        ("ok", 1, None),
        ("duplicate", 1, None),
        ("empty", 0, None),
        ("error", None, None),
        ("error", None, None),
    ]


def _verify_schedule(
    db: duckdb.DuckDBPyConnection, directory: Path, edition: dict[str, str], anchor: datetime
) -> None:
    schedule = _rows(db, directory / "scheduled_stop_times.parquet")
    stops = _rows(db, directory / "stop_events.parquet")
    scheduled_trips = {
        row["trip_id"]
        for row in _rows(db, directory / "trip_days.parquet")
        if row["state"] != "added"
    }
    fields = (
        "provider",
        "service_date",
        "trip_id",
        "route_id",
        "direction_id",
        "cleaning_version",
        "stop_id",
        "stop_sequence",
        "scheduled_arrival_utc",
        "scheduled_departure_utc",
    )
    assert [{key: row[key] for key in fields} for row in schedule] == [
        {key: row[key] for key in fields} for row in stops if row["trip_id"] in scheduled_trips
    ]
    for row in schedule:
        assert row["schedule_sha256"] == edition["sha256"]
        for event in ("arrival", "departure"):
            scheduled = row[f"scheduled_{event}_utc"]
            seconds = (scheduled - anchor).total_seconds() if scheduled is not None else None
            assert row[f"scheduled_{event}_seconds"] == seconds


def test_private_summary_reports_an_unmeasured_day_without_table_counts(tmp_path: Path) -> None:
    (tmp_path / "manifest.json").write_text(
        json.dumps({"provider": "test", "service_date": "2026-06-01", "status": "no_raw_captures"}),
        encoding="utf-8",
    )
    summary = StringIO()
    assert not summarize(tmp_path, summary)
    assert "Recorded as unmeasured: `no_raw_captures`." in summary.getvalue()
    assert "| Table |" not in summary.getvalue()


def test_private_details_reports_alert_languages_and_unmatched_stop_ids(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("TRANSIT_CLEAN_BUILDER_COMMIT", "7" * 40)
    # The synthetic day predates the declared first day; lift the cut-off for this check.
    private = clean_days.declaration_for("sto").model_copy(update={"clean_days_from": None})
    monkeypatch.setattr(clean_days, "declaration_for", lambda _: private)
    archive = tmp_path / "archive" / "v1" / "schedules" / "sto"
    archive.mkdir(parents=True)
    edition = _edition(tmp_path / "schedule.zip", TRIPS, DAY)
    name = f"{edition['sha256']}.zip"
    (archive / name).write_bytes((tmp_path / "schedule.zip").read_bytes())
    (archive / "editions.json").write_text(
        json.dumps({"provider": "sto", "editions": [{**edition, "path": name}]}),
        encoding="utf-8",
    )
    stamp = MIDNIGHT - timedelta(hours=12)
    feed = _feed(stamp)
    vehicle = feed.entity.add(id="vehicle").vehicle
    vehicle.vehicle.id = "v1"
    vehicle.stop_id = "unknown-stop"
    vehicle.position.latitude = 45.5
    vehicle.position.longitude = -75.6
    vehicle.occupancy_status = VehiclePosition.FEW_SEATS_AVAILABLE
    _save(tmp_path, feed, "vehicle_positions", stamp, "sto")
    feed = _feed(stamp)
    alert = feed.entity.add(id="service").alert
    alert.header_text.translation.add(text="Private alert", language="en")
    alert.header_text.translation.add(text="Alerte privée", language="fr")
    alert.description_text.translation.add(text="Untagged")
    _save(tmp_path, feed, "service_alerts", stamp, "sto")
    output = tmp_path / "private"
    result = CliRunner().invoke(
        app,
        [
            "clean-days",
            "--provider",
            "sto",
            "--from",
            DAY.isoformat(),
            "--to",
            DAY.isoformat(),
            "--source",
            str(tmp_path),
            "--dest",
            str(output),
        ],
    )
    assert result.exit_code == 0, result.output
    summary = StringIO()
    assert summarize(output / version_key("sto", DAY), summary, source=str(tmp_path))
    report = summary.getvalue()
    assert f"Builder commit `{'7' * 40}`." in report
    assert 'vehicle_positions: "unknown-stop": 1' in report
    assert '"omitted": 1' in report
    assert "Occupancy supplied: 1/1 (100.0%)" in report
    assert 'header_text: "en": 1' in report
    assert 'header_text: "fr": 1' in report
    assert 'description_text: "(untagged)": 1' in report


def test_clean_day_math_and_edition_switch(tmp_path: Path) -> None:
    editions = _index(tmp_path)
    _capture_fixture(tmp_path)
    first = _run(tmp_path, DAY)
    later = _run(tmp_path, NEXT)
    summary = StringIO()
    assert summarize(first, summary)
    assert f"**Scheduled trips** {len(TRIPS)}, including 1 schedule-only." in summary.getvalue()
    assert "**Ran with no vehicle ID** 0 of 1." in summary.getvalue()
    assert "| trip_updates | duplicate |" in summary.getvalue()
    archive = tmp_path / "archive" / "v1" / "schedules" / "stm"
    archive.mkdir(parents=True)
    pinned = []
    for entry in editions:
        name = f"{entry['sha256']}.zip"
        (archive / name).write_bytes((tmp_path / entry["path"]).read_bytes())
        pinned.append({**entry, "path": name})
    (archive / "editions.json").write_text(
        json.dumps({"provider": "stm", "editions": pinned}), encoding="utf-8"
    )
    details = StringIO()
    assert summarize(first, details, source=str(tmp_path))
    evidence = details.getvalue()
    assert "largest gap" in evidence
    assert '"added": 2' in evidence
    assert "vehicle_stopped: within radius: 1" in evidence
    assert f"Schedule verification: {len(TRIPS)} trips" in evidence
    with duckdb.connect(config={"TimeZone": "UTC"}) as db:
        trips = _rows(db, first / "trip_days.parquet")
        stops = _rows(db, first / "stop_events.parquet")
        _verify_stop_eligibility(db, first)
        next_stops = _rows(db, later / "stop_events.parquet")
        for directory, edition, anchor in zip(
            (first, later), editions, (MIDNIGHT - timedelta(days=1), MIDNIGHT), strict=True
        ):
            _verify_manifest(db, directory, edition)
            _verify_schedule(db, directory, edition, anchor)
        positions = _rows(db, first / "vehicle_positions.parquet")
        assert not _rows(db, later / "vehicle_positions.parquet")
        polls = _rows(db, first / "feed_polls.parquet")
    assert [
        (row["captured_at_utc"], row["last_seen_at_utc"], row["readings"]) for row in positions
    ] == [
        (MIDNIGHT + timedelta(seconds=first), MIDNIGHT + timedelta(seconds=last), count)
        for first, last, count in (
            (45, 45, 1),
            (520, 520, 1),
            (633, 790, 7),
            (860, 860, 1),
            (870, 870, 1),
            (880, 880, 1),
        )
    ]
    assert all(
        (r["vehicle_id"], r["service_date"], r["trip_id"], r["route_id"])
        == ("v1", DAY, "night", "r")
        for r in positions
    )
    assert positions[-1]["occupancy_status"] == VehiclePosition.FEW_SEATS_AVAILABLE
    assert positions[-1]["occupancy_percentage"] == 42
    assert len(polls) == len(list((tmp_path / "stm").rglob("*.pb")))
    by_result = {r["result"]: r for r in polls}
    assert Counter(r["result"] for r in polls) == {
        "ok": len(polls) - 4,
        "duplicate": 2,
        "empty": 1,
        "error": 1,
    }
    duplicate = next(r for r in polls if r["feed"] == "trip_updates" and r["result"] == "duplicate")
    original = next(
        r
        for r in polls
        if r["feed"] == "trip_updates"
        and r["captured_at_utc"] == duplicate["captured_at_utc"] - timedelta(seconds=30)
    )
    for value in ("feed_timestamp_utc", "payload_bytes", "entity_count"):
        assert duplicate[value] == original[value]
    assert by_result["empty"]["entity_count"] == 0
    assert by_result["error"]["entity_count"] is None
    assert [(r["trip_id"], r["scheduled_arrival_utc"]) for r in next_stops] == [
        ("night", MIDNIGHT + timedelta(hours=10)),
    ]
    assert next_stops[0]["observed_at_utc"] is None
    assert [(r["trip_id"], r["stop_sequence"]) for r in stops] == sorted(
        {(r["trip_id"], r["stop_sequence"]) for r in stops}
    )
    assert all(r["service_date"] == DAY for r in trips + stops)

    # Recompute expected totals from the seed's scheduled rows and the handful
    # of independently enumerated facts injected into the feeds.
    evidence = {
        ("night", 1): ("trip_update_passed", 10),
        ("night", 2): ("trip_update_passed", -40),
        ("night", 3): ("vehicle_stopped", 33),
        ("night", 4): ("trip_update_reported", 25),
        ("TR123", 1): ("trip_update_reported", None),
    }
    expected_bases = Counter(basis for basis, _ in evidence.values())
    expected_bases["not_observed"] = sum(len(times) for _, times in TRIPS.values()) - 4
    assert Counter(r["basis"] for r in stops) == expected_bases
    assert {r["trip_id"] for r in trips if r["state"] != "added"} == TRIPS.keys()
    public_states = {
        "night": "ran",
        "cancel": "cancelled",
        "missing": "missing",
        "forecast": "unconfirmed",
        "gap": "not_measured",
        "capture_gap": "not_measured",
        "TR123": "added",
    }
    assert Counter(row["state"] for row in trips) == Counter(
        public_states.get(trip) for trip in (*TRIPS, "TR123")
    )
    states = {r["trip_id"]: r for r in trips}
    assert len(states) == len(trips) == len(TRIPS) + 1
    assert all(states[trip]["state"] == state for trip, state in public_states.items())
    assert states["cancel"]["first_capture_utc"] == states["cancel"]["last_capture_utc"]
    assert states["cancel"]["cancellation_notice_utc"] == MIDNIGHT - timedelta(hours=6)
    assert states["night"]["cancellation_notice_utc"] == MIDNIGHT - timedelta(hours=6)
    assert states["gap"]["route_has_live_data"] is False
    assert states["gap"]["route_type"] == 1
    assert states["night"]["route_type"] == 3
    assert states["gap"]["state_reason"] == "route_without_live_data"
    assert states["capture_gap"]["route_has_live_data"] is True
    assert states["capture_gap"]["state_reason"] == "capture_gap"
    assert all(row["state_reason"] is None for row in trips if row["state"] != "not_measured")
    assert states["forecast"]["route_has_live_data"] is True
    assert states["forecast"]["first_capture_utc"]
    assert states["night"]["vehicle_id"] == "v1"
    for trip, (_, expected) in TRIPS.items():
        selected = [r for r in stops if r["trip_id"] == trip]
        observed = [r["observed_at_utc"] for r in selected if r["observed_at_utc"] is not None]
        absent = [r for r in selected if r["basis"] == "not_observed"]
        assert len(expected) == len(observed) + len(absent)
        assert observed == sorted(observed)
        if states[trip]["state"] == "ran":
            assert observed
        if states[trip]["state"] == "missing":
            assert not observed
    for row in stops:
        basis, delay = evidence.get((row["trip_id"], row["stop_sequence"]), ("not_observed", None))
        assert (row["basis"], row["delay_seconds"]) == (basis, delay)
        arrival, departure = row["scheduled_arrival_utc"], row["scheduled_departure_utc"]
        if arrival is not None:
            assert departure >= arrival
        if delay is not None:
            expected_time = departure if row["observed_event"] == "departure" else arrival
            assert (row["observed_at_utc"] - expected_time).total_seconds() == delay
    counts = Counter(row["state"] for row in trips)
    assert len(TRIPS) == sum(
        counts[state] for state in ("ran", "cancelled", "missing", "unconfirmed", "not_measured")
    )
    unchanged = {path.name: path.read_bytes() for path in first.glob("*.parquet")}
    result = CliRunner().invoke(app, _args(tmp_path, DAY))
    assert result.exit_code == 1 and "already exists" in result.output
    assert {path.name: path.read_bytes() for path in first.glob("*.parquet")} == unchanged

    receipt = json.loads((first / "manifest.json").read_bytes())
    assert receipt["provider"] == "stm" and receipt["service_date"] == DAY.isoformat()
    assert receipt["cleaning_version"] == CLEANING_VERSION
    assert receipt["schedule_sha256"] == editions[0]["sha256"]
    assert datetime.fromisoformat(receipt["built_at_utc"]).utcoffset() == timedelta(0)
    assert Counter(receipt["row_counts_by_state"]) == counts
    assert Counter(receipt["row_counts_by_basis"]) == expected_bases


def test_local_archive_reads_the_selected_capture_bytes(tmp_path: Path) -> None:
    provider = load_declaration(
        Path(__file__).resolve().parents[1] / "config" / "providers" / "stm.yaml"
    )
    record, payloads = scripted_feed_day(  # type: ignore[no-untyped-call]
        provider_id="stm", endpoint_key="trip_updates"
    )
    pack_path = tmp_path / "pack.xz"
    with pack_path.open("wb") as stream:
        pack = write_pack(payloads, stream)
    assert pack is not None
    captures = tuple(
        replace(entry, stream=part.stream, offset=part.offset)
        for entry, part in zip(record.captures[:3], pack.captures, strict=True)
    )
    manifest = build_manifest(
        replace(record, captures=(*captures, *record.captures[3:])),
        feed_endpoint_id=1,
        feed_kind="trip_updates",
        content_version=1,
        supersedes=None,
        pack_path=pack_path.name,
        pack=pack,
        sealed_at_utc=record.captures[-1].captured_at_utc,
        sealed_by="test",
    )
    path = tmp_path / "manifest.json.gz"
    path.write_bytes(encode_manifest(manifest))
    start, end = captures[1].captured_at_utc, record.captures[-1].captured_at_utc
    rows = list(archived_captures(provider, tmp_path, [path], start, end))
    assert [
        (row.captured_at_utc, row.payload) for row in rows if isinstance(row, DayCapture)
    ] == list(zip((start, captures[2].captured_at_utc), payloads[1:], strict=True))
    assert [
        (row.attempt_id, row.result, row.feed_timestamp_utc, row.payload_bytes)
        for row in rows
        if isinstance(row, FeedPoll)
    ] == [("3", "error", None, None), ("4", "error", None, None), ("5", "error", None, 7)]
    with pytest.raises(ValueError, match="duplicate capture"):
        list(archived_captures(provider, tmp_path, [path, path], start, end))


def _verify_stop_eligibility(db: duckdb.DuckDBPyConnection, directory: Path) -> None:
    manifest = json.loads((directory / "manifest.json").read_bytes())
    zone = manifest["scorecard_declaration"]["timezone"]
    mismatches = db.execute(
        """
        WITH legacy AS (
            SELECT s.*, t.route_has_live_data AS trip_live,
                CASE WHEN t.scheduled_start_utc IS NULL THEN 'added'
                    WHEN t.state = 'cancelled' THEN 'cancelled'
                    WHEN NOT t.route_has_live_data THEN 'route_without_live_data'
                    WHEN t.state_reason = 'capture_gap' THEN 'capture_gap'
                END AS exclusion,
                hour(timezone(?, coalesce(s.scheduled_departure_utc, s.scheduled_arrival_utc)))
                    AS local_hour,
                epoch(t.scheduled_start_utc)
                    - epoch(timezone(?, s.service_date + INTERVAL '12 hours')) + 43200
                    AS start_seconds
            FROM read_parquet(?) s JOIN read_parquet(?) t USING (provider, service_date, trip_id)
        )
        SELECT trip_id, stop_sequence FROM legacy
        WHERE (trip_exclusion_reason IS DISTINCT FROM exclusion AND NOT (
                exclusion IS NULL AND observed_at_utc IS NULL
                AND trip_exclusion_reason IS NOT DISTINCT FROM 'capture_gap'
            ))
            OR route_has_live_data IS DISTINCT FROM trip_live
            OR scheduled_local_hour IS DISTINCT FROM local_hour
            OR service_weekday IS DISTINCT FROM isodow(service_date)
            OR scheduled_start_seconds IS DISTINCT FROM start_seconds
        """,
        [zone, zone, str(directory / "stop_events.parquet"), str(directory / "trip_days.parquet")],
    ).fetchall()
    assert mismatches == []


@pytest.mark.parametrize("vehicles_enabled", [True, False])
def test_ottawa_service_day(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, vehicles_enabled: bool
) -> None:
    day = date(2026, 11, 1)
    # Local noon minus 12 elapsed hours is 05:00 UTC on the fall DST transition,
    # even though 00:00 wall time still has the previous offset.
    scheduled = datetime(2026, 11, 2, 5, tzinfo=UTC)
    edition = _edition(
        tmp_path / "ottawa.zip",
        {
            "night": ("r", ["24:00:00", "24:05:00", "24:10:00"]),
            "quiet": ("r", ["24:00:00"]),
            "train": ("metro", ["24:00:00"]),
            "clock_change": ("r", ["00:45:00", "01:00:00", "02:00:00"]),
        },
        day,
        route_type=0,
        coords="45.4,-75.7",
    )
    provider = "octranspo"
    (tmp_path / "editions.json").write_text(
        json.dumps({"provider": provider, "editions": [edition]}), encoding="utf-8"
    )
    if not vehicles_enabled:
        declared = clean_day_inputs.declaration_for(provider)
        declaration = declared.model_copy(
            update={
                "feeds": [feed for feed in declared.feeds if feed.family != "vehicle_positions"]
            }
        )
        monkeypatch.setattr(clean_day_inputs, "declaration_for", lambda _: declaration)

    # 150-second-old feed headers fall inside Ottawa's declared lag allowance.
    for seconds in range(-300, 301, 60):
        captured = scheduled + timedelta(seconds=seconds)
        for family in ("trip_updates", "vehicle_positions"):
            feed = _feed(captured - timedelta(seconds=150))
            feed.entity.add(id="poll")
            if family == "vehicle_positions" and seconds == -60:
                unknown = feed.entity.add(id="unassigned").vehicle
                unknown.vehicle.id = "unassigned"
                unknown.position.latitude, unknown.position.longitude = 45.4, -75.7
            _save(tmp_path, feed, family, captured, provider)

    published = scheduled + timedelta(seconds=20)
    updates = _feed(published)
    night = updates.entity.add(id="bus").trip_update
    night.trip.trip_id = "night"
    night.trip.start_time = "24:00:00"
    night.vehicle.id = "bus-007"
    night.stop_time_update.add(stop_id="s1").arrival.delay = 12
    wrong = updates.entity.add(id="wrong").trip_update
    wrong.trip.trip_id = "night"
    wrong.trip.start_time = "24:15:00"
    item = wrong.stop_time_update.add(stop_sequence=3)
    item.arrival.time = int(published.timestamp())
    item.arrival.uncertainty = 0
    train = updates.entity.add(id="train").trip_update
    train.trip.trip_id = "train"
    train.trip.start_date = "20261101"
    train.stop_time_update.add(stop_id="s1").arrival.CopyFrom(item.arrival)
    reported_at = scheduled + timedelta(minutes=10, seconds=24)
    exact = _feed(reported_at + timedelta(seconds=10))
    update = exact.entity.add(id="exact").trip_update
    update.trip.trip_id = "night"
    update.trip.start_date = "20261101"
    arrival = update.stop_time_update.add(stop_id="s3").arrival
    arrival.time, arrival.uncertainty = int(reported_at.timestamp()), 0
    _save(tmp_path, updates, "trip_updates", published, provider)
    _save(tmp_path, exact, "trip_updates", reported_at + timedelta(seconds=10), provider)

    stopped_at = scheduled + timedelta(minutes=5, seconds=10)
    positions = _feed(stopped_at)
    vehicle = positions.entity.add(id="position").vehicle
    vehicle.trip.trip_id = "night"
    vehicle.trip.start_date = "20261101"
    vehicle.stop_id = "s2"
    vehicle.vehicle.id = "bus-007"
    vehicle.current_status = VehiclePosition.STOPPED_AT
    vehicle.position.latitude, vehicle.position.longitude = 45.4, -75.7
    _save(tmp_path, positions, "vehicle_positions", stopped_at, provider)
    _save(tmp_path, _feed(stopped_at), "service_alerts", stopped_at, provider)

    destination = _run(tmp_path, day, provider)
    manifest = json.loads((destination / "manifest.json").read_bytes())
    assert manifest["scorecard_declaration"]["live_source_lag_seconds"] == 60
    with duckdb.connect() as db:
        _verify_manifest(db, destination, edition)
        _verify_schedule(db, destination, edition, scheduled - timedelta(days=1))
        _verify_stop_eligibility(db, destination)
        position_rows = _rows(db, destination / "vehicle_positions.parquet")
        polls = _rows(db, destination / "feed_polls.parquet")
        trips = {row["trip_id"]: row for row in _rows(db, destination / "trip_days.parquet")}
        events = _rows(db, destination / "stop_events.parquet")
        stops = {row["stop_id"]: row for row in events if row["trip_id"] == "night"}
        assert [
            (row["scheduled_local_hour"], row["service_weekday"])
            for row in events
            if row["trip_id"] == "clock_change"
        ] == [(1, 7), (1, 7), (2, 7)]
        assert all(
            (row["scheduled_local_hour"], row["service_weekday"]) == (0, 7)
            for row in stops.values()
        )
    assert len(position_rows) == 2 * int(vehicles_enabled)
    assert Counter(r["feed"] for r in polls) == (
        {"trip_updates": 13, "vehicle_positions": 12} if vehicles_enabled else {"trip_updates": 13}
    )
    if vehicles_enabled:
        unassigned, bus = position_rows
        assert (unassigned["vehicle_id"], unassigned["service_date"], unassigned["trip_id"]) == (
            "unassigned",
            None,
            None,
        )
        assert unassigned["feed_timestamp_utc"] == scheduled - timedelta(seconds=210)
        assert bus["service_date"] == day
        assert bus["observed_at_utc"] == stopped_at
    assert trips["night"]["scheduled_start_utc"] == scheduled
    assert trips["night"]["state"] == "ran"
    assert trips["quiet"]["state"] == "missing"
    assert trips["train"]["state_reason"] == "route_without_live_data"
    assert trips["train"]["first_capture_utc"] is None
    assert [
        (stops[key]["basis"], stops[key]["delay_seconds"], stops[key]["vehicle_id"])
        for key in ("s1", "s2", "s3")
    ] == [
        ("trip_update_passed", 12, "bus-007") if vehicles_enabled else ("not_observed", None, None),
        ("vehicle_stopped", 10, "bus-007") if vehicles_enabled else ("not_observed", None, None),
        ("trip_update_reported", 24, None),
    ]


@pytest.mark.parametrize(
    ("day", "start_time", "dated"),
    [
        # OC Transpo counts start_time from local midnight, an hour off GTFS service
        # time on the clock-change days. 10:00 service time is 15:00 UTC on the
        # fall-back day (11 h after midnight) and 14:00 UTC on the spring-forward day
        # (9 h after midnight).
        (date(2026, 11, 1), "11:00:00", True),
        (date(2027, 3, 14), "09:00:00", True),
        (date(2026, 11, 1), "10:00:00", True),
        # On an ordinary day an hour-off start_time still names no trip.
        (date(2026, 11, 8), "11:00:00", False),
    ],
)
def test_ottawa_positions_get_their_day_across_clock_changes(
    tmp_path: Path, day: date, start_time: str, dated: bool
) -> None:
    edition = _edition(
        tmp_path / "ottawa.zip",
        {"morning": ("r", ["10:00:00", "10:05:00", "10:10:00"])},
        day,
        route_type=0,
        coords="45.4,-75.7",
    )
    (tmp_path / "editions.json").write_text(
        json.dumps({"provider": "octranspo", "editions": [edition]}), encoding="utf-8"
    )
    manifest = clean_day_inputs.declaration_for("octranspo")
    schedules = clean_day_inputs.schedule_contexts(manifest, day, tmp_path / "editions.json")
    departure = datetime.combine(day, time(12), ZoneInfo("America/Toronto")).astimezone(UTC)
    departure -= timedelta(hours=2)  # noon minus twelve hours, plus 10:00 of service time
    captured = departure + timedelta(minutes=4)
    positions = _feed(captured)
    vehicle = positions.entity.add(id="bus").vehicle
    vehicle.trip.trip_id = "morning"
    vehicle.trip.start_time = start_time  # no start_date, as OC Transpo sends
    vehicle.vehicle.id = "bus-1"
    vehicle.timestamp = int(captured.timestamp())
    vehicle.position.latitude, vehicle.position.longitude = 45.4, -75.7
    captures = [
        DayCapture(family, family, captured, family, payload)
        for family, payload in (
            ("vehicle_positions", positions.SerializeToString()),
            ("trip_updates", _feed(captured).SerializeToString()),
        )
    ]
    cleaned = clean_day_inputs.clean_from_inputs(manifest, day, schedules, captures)
    output = write_clean_day(cleaned, tmp_path / "out")
    with duckdb.connect() as db:
        (row,) = _rows(db, output / "vehicle_positions.parquet")
    assert row["trip_id"] == "morning"
    assert row["service_date"] == (day if dated else None)


def _archive_capture(root: Path, stamp: datetime, alert_body: bytes | None = None) -> None:
    endpoint = "trip_updates" if alert_body is None else "i3_alerts"
    index_family = "realtime_snapshot" if alert_body is None else "alert_snapshot"
    record, _ = scripted_feed_day(  # type: ignore[no-untyped-call]
        provider_id="stm", endpoint_key=endpoint, index_family=index_family
    )
    record = cast(PollRecord, record)
    feed = _feed(stamp)
    update = feed.entity.add(id="scheduled").trip_update
    update.trip.trip_id = "night"
    update.trip.start_date = f"{stamp:%Y%m%d}"
    payload = feed.SerializeToString() if alert_body is None else alert_body
    base = f"archive/v1/captures/stm/{endpoint}/{stamp:%Y/%m/%Y-%m-%d}.c"
    pack_key = f"{base}10.pack.xz"
    pack_path = root / pack_key
    pack_path.parent.mkdir(parents=True, exist_ok=True)
    with pack_path.open("wb") as stream:
        pack = write_pack([payload], stream)
    assert pack is not None
    capture = replace(
        record.captures[0],
        captured_at_utc=stamp,
        object_created_at_utc=stamp,
        started_at_utc=stamp,
        feed_timestamp_utc=stamp,
        byte_size=len(payload),
        sha256=sha256(payload).hexdigest(),
    )
    poll = replace(
        record.polls[0],
        requested_at_utc=stamp,
        started_at_utc=stamp,
        completed_at_utc=stamp,
        time_utc=stamp,
        feed_timestamp_utc=stamp,
    )
    failed = replace(
        record.polls[3],
        time_utc=stamp + timedelta(seconds=30),
        started_at_utc=stamp + timedelta(seconds=30),
        completed_at_utc=stamp + timedelta(seconds=30),
        requested_at_utc=stamp + timedelta(seconds=30),
    )
    duplicate = replace(
        failed,
        ingestion_run_id=4,
        status="skipped_identical",
        duplicate_of_row_id=poll.capture_row_id,
        time_utc=stamp + timedelta(seconds=60),
        feed_timestamp_utc=stamp,
        feed_timestamp_source="header" if alert_body is None else "capture_time",
        entity_count=1,
    )
    manifest = build_manifest(
        replace(
            record,
            feed_day=replace(record.feed_day, utc_date=stamp.date()),
            captures=(capture,),
            polls=(poll, failed, duplicate),
            processing=(),
        ),
        feed_endpoint_id=1,
        feed_kind=endpoint,
        content_version=10,
        supersedes=2,
        pack_path=pack_key,
        pack=pack,
        sealed_at_utc=stamp,
        sealed_by="test",
    )
    (root / f"{base}2.manifest.json.gz").write_bytes(b"older version")
    (root / f"{base}10.manifest.json.gz").write_bytes(encode_manifest(manifest))


class _FakeS3:
    def __init__(self, root: Path) -> None:
        self.root = root
        self.writes: list[str] = []
        self.locks: dict[str, tuple[str, dict[str, str]]] = {}
        self.fail_upload: str | None = None

    def head_object(self, *, Bucket: str, Key: str) -> dict[str, object]:  # noqa: N803
        if Key in self.locks:
            etag, metadata = self.locks[Key]
            return {
                "ETag": etag,
                "Metadata": metadata,
                "LastModified": datetime(2026, 6, 2, 12, tzinfo=UTC),
                "ResponseMetadata": {"HTTPHeaders": {"date": "Tue, 02 Jun 2026 12:00:00 GMT"}},
            }
        if not (self.root / Bucket / Key).is_file():
            raise ClientError(
                {"Error": {"Code": "404"}, "ResponseMetadata": {"HTTPStatusCode": 404}},
                "HeadObject",
            )
        return {}

    def list_objects_v2(self, *, Bucket: str, Prefix: str) -> dict[str, object]:  # noqa: N803
        root = self.root / Bucket
        return {
            "Contents": [
                {"Key": key}
                for path in root.rglob("*")
                if path.is_file()
                if (key := path.relative_to(root).as_posix()).startswith(Prefix)
            ]
        }

    def get_object(self, *, Bucket: str, Key: str) -> dict[str, BytesIO]:  # noqa: N803
        return {"Body": BytesIO((self.root / Bucket / Key).read_bytes())}

    def put_object(
        self,
        *,
        Bucket: str,
        Key: str,
        Body: BinaryIO | bytes,
        IfNoneMatch: str | None = None,  # noqa: N803
        IfMatch: str | None = None,  # noqa: N803
        Metadata: dict[str, str] | None = None,
        ChecksumSHA256: str | None = None,  # noqa: N803
    ) -> dict[str, str]:
        assert Bucket == "clean"
        if Metadata is not None:
            assert isinstance(Body, bytes)
            assert (IfNoneMatch, IfMatch).count(None) == 1
            etag, _ = self.locks.get(Key, (None, {}))
            if (IfNoneMatch == "*" and etag is not None) or (
                IfMatch is not None and IfMatch != etag
            ):
                raise ClientError({"ResponseMetadata": {"HTTPStatusCode": 412}}, "PutObject")
            etag = f'"{sha256(Body).hexdigest()}"'
            self.locks[Key] = (etag, Metadata)
            return {"ETag": etag}
        assert IfNoneMatch == "*"
        if self.fail_upload and Key.endswith(self.fail_upload):
            raise ClientError({"Error": {"Code": "ServiceUnavailable"}}, "PutObject")
        data = Body if isinstance(Body, bytes) else Body.read()
        if ChecksumSHA256 is not None:
            import base64

            actual_b64 = base64.b64encode(sha256(data).digest()).decode("ascii")
            assert ChecksumSHA256 == actual_b64
        path = self.root / Bucket / Key
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            with path.open("xb") as target:
                target.write(data)
        except FileExistsError as exc:
            raise ClientError(
                {
                    "ResponseMetadata": {
                        "HTTPStatusCode": 412,
                        "HTTPHeaders": {},
                        "RequestId": "",
                        "HostId": "",
                        "RetryAttempts": 0,
                    }
                },
                "PutObject",
            ) from exc
        self.writes.append(Key)
        return {"ChecksumSHA256": ChecksumSHA256} if ChecksumSHA256 is not None else {}


@pytest.mark.parametrize("remote", [False, True])
def test_range_builds_skips_and_continues(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, remote: bool
) -> None:
    raw = tmp_path / "raw" / "in"
    dest = tmp_path / "clean" / "out"
    raw.mkdir(parents=True)
    third = DAY + timedelta(days=2)
    editions = []
    for day in (DAY, third):
        stamp = datetime(day.year, day.month, day.day, 16, tzinfo=UTC)
        path = raw / f"{day}.zip"
        entry = _edition(path, {"night": ("r", ["12:00:00"])}, day)
        key = build_bronze_object_storage_path(
            provider_id="stm",
            endpoint_key="static_schedule",
            partition_label="ingested_at_utc",
            observed_at_utc=stamp - timedelta(hours=10),
            object_name="schedule.zip",
            checksum_sha256=entry["sha256"],
        )
        original = raw / key
        original.parent.mkdir(parents=True, exist_ok=True)
        path.rename(original)
        archive = raw / "archive" / "v1" / "schedules" / "stm" / f"{entry['sha256']}.zip"
        archive.parent.mkdir(parents=True, exist_ok=True)
        if remote:
            original.rename(archive)
        else:
            archive.write_bytes(original.read_bytes())
        editions.append({**entry, "path": archive.name})
        if day == third:
            feed = _feed(stamp)
            update = feed.entity.add(id="scheduled").trip_update
            update.trip.trip_id = "night"
            update.trip.start_date = f"{day:%Y%m%d}"
            _save(raw, feed, "trip_updates", stamp)
        else:
            _archive_capture(raw, stamp)
        alert_body = json.loads(_alert_body("An archived alert"))
        alert = alert_body["messages"][0]
        del alert["informed_entities"]
        alert.update(routes=["r", "metro"], stops=["s1", "s2"])
        _archive_capture(raw, stamp, json.dumps(alert_body).encode())

    source, destination = str(raw), str(dest)
    fake = _FakeS3(tmp_path)
    if remote:
        (archive.parent / "editions.json").write_text(
            json.dumps({"provider": "stm", "editions": editions}), encoding="utf-8"
        )
        source, destination = "s3://raw/in", "s3://clean/out"
        for role in ("SOURCE", "DEST"):
            monkeypatch.setenv(f"CLEAN_{role}_S3_ENDPOINT", "https://example.invalid")
            monkeypatch.setenv(f"CLEAN_{role}_S3_ACCESS_KEY_ID", f"{role}-test")
            monkeypatch.setenv(f"CLEAN_{role}_S3_SECRET_ACCESS_KEY", "dummy")
        monkeypatch.setattr(boto3.session.Session, "client", lambda *a, **k: fake)
    args = [
        "clean-days",
        "--provider",
        "stm",
        "--source",
        source,
        "--dest",
        destination,
        "--from",
        DAY.isoformat(),
        "--to",
    ]
    marker = f"{version_key('stm', DAY)}/manifest.json"
    runner = CliRunner()
    if remote:
        storage = S3BronzeStorage("s3", "clean", "https://example.invalid", fake)
        with claim_clean_day(storage, f"out/stm/{DAY}") as acquired:
            assert acquired
            attempt = runner.invoke(app, [*args, DAY.isoformat()])
            assert attempt.exit_code == 0
            assert "Deferred 1 locked service days" in attempt.output
            assert not fake.writes
            # Simulate an acquisition based on a HEAD that ran before the winner's PUT.
            head = fake.head_object

            def stale_head(*, Bucket: str, Key: str) -> dict[str, object]:  # noqa: N803
                if Key.startswith("locks/clean-days/"):
                    raise ClientError({"ResponseMetadata": {"HTTPStatusCode": 404}}, "HeadObject")
                return head(Bucket=Bucket, Key=Key)

            with monkeypatch.context() as stale:
                stale.setattr(fake, "head_object", stale_head)
                attempt = runner.invoke(app, [*args, DAY.isoformat()])
                assert attempt.exit_code == 0
                assert "Deferred 1 locked service days" in attempt.output
                assert not fake.writes
        for name in (
            "feed_polls.parquet",
            "prediction_samples.parquet",
            "segment_runs.parquet",
            "alerts.parquet",
        ):
            fake.fail_upload = name
            attempt = runner.invoke(app, [*args, DAY.isoformat()])
            assert attempt.exit_code == 1 and "ServiceUnavailable" in attempt.output
            assert not (dest / marker).exists()
        fake.fail_upload = None
    earlier = DAY - timedelta(days=1)
    _archive_capture(raw, datetime.combine(earlier, time(16), UTC))
    earlier_marker = f"{version_key('stm', earlier)}/manifest.json"
    first = runner.invoke(app, [*args[:-2], earlier.isoformat(), "--to", DAY.isoformat()])
    assert first.exit_code == 0, (first.output, first.exception)
    assert "Built 1, skipped 0, no raw captures 0, no schedule edition 1, failed 0" in first.output
    # clean-days builds v12 days only: the VM stretch unit is the one stretch builder.
    assert "Stretch timing" not in first.output and "Stretch months" not in first.output
    assert not (dest / "stretch").exists()
    earlier_receipt = json.loads((dest / earlier_marker).read_bytes())
    assert earlier_receipt["status"] == "no_schedule_edition"
    assert earlier_receipt["provider"] == "stm"
    assert earlier_receipt["service_date"] == str(earlier)
    assert earlier_receipt["cleaning_version"] == CLEANING_VERSION
    assert "files" not in earlier_receipt
    assert list((dest / earlier_marker).parent.iterdir()) == [dest / earlier_marker]
    search_key = f"search/v1/{version_key('stm', DAY)}.json"
    search = json.loads((dest / search_key).read_bytes())
    assert search["date"] == str(DAY)
    assert any(route["id"] == "r" for route in search["routes"])
    map_key = f"maps/v1/{version_key('stm', DAY)}.json"
    schedule_map = json.loads((dest / map_key).read_bytes())
    assert schedule_map == {"date": str(DAY), "route_shapes": {}}
    corridor_key = f"corridors/v1/{version_key('stm', DAY)}.json"
    corridors = json.loads((dest / corridor_key).read_bytes())
    assert corridors == {"date": str(DAY), "paths": []}
    rollup_path = f"rollups/v1/{version_key('stm', DAY)}.json"
    rollup = json.loads((dest / rollup_path).read_bytes())
    assert rollup["provider"] == "stm"
    assert rollup["service_date"] == str(DAY)
    assert rollup["cleaning_version"] == CLEANING_VERSION
    assert rollup["manifest_sha256"] == sha256((dest / marker).read_bytes()).hexdigest()
    assert not (dest / f"rollups/v1/{version_key('stm', earlier)}.json").exists()
    if remote:
        assert fake.writes.count(f"out/{search_key}") == 1
        fake.writes.remove(f"out/{search_key}")
        assert fake.writes.count(f"out/{map_key}") == 1
        fake.writes.remove(f"out/{map_key}")
        assert fake.writes.count(f"out/{corridor_key}") == 1
        fake.writes.remove(f"out/{corridor_key}")
        assert fake.writes.count(f"out/{rollup_path}") == 1
        fake.writes.remove(f"out/{rollup_path}")
        earlier_key = f"out/{earlier_marker}"
        assert fake.writes.count(earlier_key) == 1
        fake.writes.remove(earlier_key)
        assert fake.writes[:9] == [
            f"out/{version_key('stm', DAY)}/{name}"
            for name in (
                "trip_days.parquet",
                "stop_events.parquet",
                "scheduled_stop_times.parquet",
                "vehicle_positions.parquet",
                "feed_polls.parquet",
                "prediction_samples.parquet",
                "segment_runs.parquet",
                "alerts.parquet",
                "manifest.json",
            )
        ]
        assert len(fake.writes) == 9
        # The VM stretch unit (--run-stretch) times the measured day's stretches:
        # content-named tables, receipt last.
        clean_days.run_clean_days(
            "stm",
            source,
            destination,
            selection=(earlier.isoformat(), DAY.isoformat()),
            clean_tables=False,
            stretch_tables=True,
        )
        stretch = f"out/{stretch_key_prefix('stm', DAY)}/"
        assert [key.removeprefix(stretch).split("-")[0] for key in fake.writes[9:13]] == [
            "stretches",
            "stretch_passes",
            "stretch_summary",
            "manifest.json",
        ]
        assert all(key.startswith(stretch) for key in fake.writes[9:13])
        # The day's month has closed, so its rollup follows: two tables, receipt last.
        month = f"out/stretch/v13/stm/months/{DAY:%Y-%m}-"
        assert [key.rsplit("/", 1)[-1].split("-")[0] for key in fake.writes[13:]] == [
            "stretch_summary",
            "stretches",
            "manifest.json",
        ]
        assert all(key.startswith(month) for key in fake.writes[13:])
    with duckdb.connect() as db:
        polls = _rows(db, (dest / marker).with_name("feed_polls.parquet"))
        alerts = _rows(db, (dest / marker).with_name("alerts.parquet"))
    assert len(alerts) == 1 and alerts[0]["description_en"] == "An archived alert"
    assert (alerts[0]["route_ids"], alerts[0]["stop_ids"]) == (["metro", "r"], ["s1", "s2"])
    alert_polls = [r for r in polls if r["feed"] == "i3_alerts"]
    assert [(r["attempt_id"], r["result"], r["entity_count"]) for r in alert_polls] == [
        ("0", "ok", 1),
        ("3", "error", None),
        ("4", "duplicate", 1),
    ]
    assert all(r["feed_timestamp_utc"] is None for r in alert_polls)
    assert alert_polls[1]["payload_bytes"] is None
    assert alert_polls[2]["payload_bytes"] == alert_polls[0]["payload_bytes"]
    polls = [r for r in polls if r["feed"] == "trip_updates"]
    assert [r["result"] for r in polls] == ["ok", "error", "duplicate"]
    assert polls[1]["payload_bytes"] is None
    assert polls[2]["payload_bytes"] == polls[0]["payload_bytes"]
    assert polls[2]["feed_timestamp_utc"] == polls[0]["feed_timestamp_utc"]
    manifest = (dest / marker).read_bytes()
    result = runner.invoke(app, [*args[:-2], earlier.isoformat(), "--to", third.isoformat()])
    assert result.exit_code == 0, (result.output, result.exception)
    assert "Built 1, skipped 2, no raw captures 1, no schedule edition 0, failed 0" in result.output
    assert (dest / marker).read_bytes() == manifest
    unmeasured = dest / version_key("stm", NEXT)
    receipt = json.loads((unmeasured / "manifest.json").read_bytes())
    assert receipt["status"] == "no_raw_captures"
    assert receipt["provider"] == "stm"
    assert receipt["service_date"] == NEXT.isoformat()
    assert receipt["cleaning_version"] == CLEANING_VERSION
    assert datetime.fromisoformat(receipt["built_at_utc"]).utcoffset() == timedelta(0)
    assert "builder_git_commit" in receipt
    assert "files" not in receipt
    assert list(unmeasured.glob("*.parquet")) == []
    if remote:
        assert f"out/{version_key('stm', NEXT)}/manifest.json" in fake.writes
        assert not any(
            key.startswith(f"out/{version_key('stm', NEXT)}/")
            and not key.endswith("/manifest.json")
            for key in fake.writes
        )
    latest = json.loads((dest / version_key("stm", third) / "manifest.json").read_bytes())
    assert latest["schedule_sha256"] == entry["sha256"]
    assert latest["row_counts_by_state"]["unconfirmed"] == 1
    third_corridor_key = f"corridors/v1/{version_key('stm', third)}.json"
    assert json.loads((dest / third_corridor_key).read_bytes()) == {
        "date": str(third),
        "paths": [],
    }
    if remote:
        assert f"out/{corridor_key}" not in fake.writes
        assert fake.writes.count(f"out/{third_corridor_key}") == 1
    with duckdb.connect() as db:
        third_polls = _rows(db, dest / version_key("stm", third) / "feed_polls.parquet")
    assert [row["result"] for row in third_polls if row["feed"] == "trip_updates"] == ["ok"]
    assert [row["result"] for row in third_polls if row["feed"] == "i3_alerts"] == [
        "ok",
        "error",
        "duplicate",
    ]


@pytest.mark.parametrize("previous_edition", [True, False])
def test_unreadable_bronze_original_does_not_become_an_edition(
    tmp_path: Path, previous_edition: bool
) -> None:
    raw = tmp_path / "raw"
    raw.mkdir()
    third = NEXT + timedelta(days=1)
    first = DAY if previous_edition else NEXT
    days = (DAY, NEXT, third) if previous_edition else (NEXT, third)
    checksums = {}
    ignored = []
    for day in days:
        path = raw / "schedule.zip"
        if day == NEXT:
            path.write_bytes(b"<!DOCTYPE html><title>Schedule unavailable</title>")
        else:
            _edition(path, {"scheduled": ("r", ["12:00:00"])}, day)
        checksums[day] = sha256(path.read_bytes()).hexdigest()
        stamp = datetime.combine(day, time(16), UTC)
        key = build_bronze_object_storage_path(
            provider_id="stm",
            endpoint_key="static_schedule",
            partition_label="ingested_at_utc",
            observed_at_utc=stamp - timedelta(hours=10),
            object_name=path.name,
            checksum_sha256=checksums[day],
        )
        original = raw / key
        original.parent.mkdir(parents=True)
        path.rename(original)
        if day == NEXT:
            ignored.append({"object_key": key, "sha256": checksums[day]})
        feed = _feed(stamp)
        trip = feed.entity.add(id="scheduled").trip_update.trip
        trip.trip_id = "scheduled"
        trip.start_date = f"{day:%Y%m%d}"
        _save(raw, feed, "trip_updates", stamp)

    dest = tmp_path / "clean"
    result = CliRunner().invoke(
        app,
        [
            "clean-days",
            "--provider",
            "stm",
            "--from",
            str(first),
            "--to",
            str(third),
            "--source",
            str(raw),
            "--dest",
            str(dest),
        ],
    )
    assert result.exit_code == 0, result.output
    for day in days:
        directory = dest / version_key("stm", day)
        marker = directory / "manifest.json"
        manifest = json.loads(marker.read_bytes())
        assert manifest["ignored_invalid_original"] == ignored
        if day == NEXT and not previous_edition:
            assert manifest["status"] == "schedule_archive_unreadable"
            assert list(directory.iterdir()) == [marker]
        else:
            effective = DAY if day == NEXT else day
            assert manifest["schedule_sha256"] == checksums[effective]
            assert manifest["files"]["trip_days.parquet"]["rows"] == 1
            assert manifest["row_counts_by_state"]["unconfirmed"] == 1


def _wheelchair_edition(path: Path, *, include_wheelchair: bool = True) -> dict[str, str]:
    trips = {
        "night": ("r", ["24:00:00", "24:05:00", "24:10:00"]),
        "plain": ("r", ["14:00:00"]),
        "unknown": ("r", ["16:00:00"]),
    }
    with ZipFile(path, "w") as archive:
        archive.writestr("routes.txt", "route_id,route_type\nr,3\n")
        if include_wheelchair:
            archive.writestr(
                "trips.txt",
                "route_id,service_id,trip_id,direction_id,wheelchair_accessible\n"
                + "r,s,night,0,1\nr,s,plain,0,2\nr,s,unknown,0,\n",
            )
            archive.writestr(
                "stops.txt",
                "stop_id,stop_name,stop_lat,stop_lon,wheelchair_boarding,parent_station\n"
                + "s1,Stop 1,45.5,-73.6,1,\n"
                + "s2,Stop 2,45.5,-73.6,2,\n"
                + "s3,Stop 3,45.5,-73.6,,s1\n"
                + "s4,Stop 4,45.5,-73.6,,\n",
            )
        else:
            archive.writestr(
                "trips.txt",
                "route_id,service_id,trip_id,direction_id\n"
                + "r,s,night,0\nr,s,plain,0\nr,s,unknown,0\n",
            )
            archive.writestr(
                "stops.txt",
                "stop_id,stop_name,stop_lat,stop_lon\n"
                + "s1,Stop 1,45.5,-73.6\ns2,Stop 2,45.5,-73.6\n"
                + "s3,Stop 3,45.5,-73.6\ns4,Stop 4,45.5,-73.6\n",
            )
        archive.writestr(
            "stop_times.txt",
            "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
            + "".join(
                f"{trip},{seq},s{seq},{time},{time}\n"
                for trip, (_, times) in trips.items()
                for seq, time in enumerate(times, 1)
            ),
        )
        archive.writestr(
            "calendar_dates.txt",
            "service_id,date,exception_type\n"
            + "".join(f"s,{DAY + timedelta(days=offset):%Y%m%d},1\n" for offset in range(4)),
        )
    return {
        "effective_date": DAY.isoformat(),
        "path": path.name,
        "sha256": sha256(path.read_bytes()).hexdigest(),
    }


def _run_wheelchair(root: Path, include_wheelchair: bool) -> Path:
    edition = _wheelchair_edition(root / "schedule.zip", include_wheelchair=include_wheelchair)
    (root / "editions.json").write_text(
        json.dumps({"provider": "stm", "editions": [edition]}), encoding="utf-8"
    )
    _save(root, _feed(MIDNIGHT - timedelta(hours=6)), "trip_updates", MIDNIGHT - timedelta(hours=6))
    destination = _run(root, DAY)
    return destination


def test_clean_day_copies_wheelchair_accessibility(tmp_path: Path) -> None:
    destination = _run_wheelchair(tmp_path, include_wheelchair=True)
    with duckdb.connect(config={"TimeZone": "UTC"}) as db:
        trips = {row["trip_id"]: row for row in _rows(db, destination / "trip_days.parquet")}
        schedule = {
            (row["trip_id"], row["stop_sequence"]): row
            for row in _rows(db, destination / "scheduled_stop_times.parquet")
        }
    assert {key: row["wheelchair_accessible"] for key, row in trips.items()} == {
        "night": 1,
        "plain": 2,
        "unknown": 0,
    }
    assert [
        (schedule[key]["stop_id"], schedule[key]["wheelchair_boarding"]) for key in sorted(schedule)
    ] == [
        ("s1", 1),
        ("s2", 2),
        ("s3", 1),  # Inherited from its parent station s1.
        ("s1", 1),
        ("s1", 1),
    ]
    assert len(trips) == 3
    assert len(schedule) == 5


def test_clean_day_absent_wheelchair_columns_are_null(tmp_path: Path) -> None:
    destination = _run_wheelchair(tmp_path, include_wheelchair=False)
    with duckdb.connect(config={"TimeZone": "UTC"}) as db:
        trips = _rows(db, destination / "trip_days.parquet")
        schedule = _rows(db, destination / "scheduled_stop_times.parquet")
    assert all(row["wheelchair_accessible"] is None for row in trips)
    assert all(row["wheelchair_boarding"] is None for row in schedule)
    assert len(trips) == 3
    assert len(schedule) == 5


@pytest.mark.parametrize("broken", [False, True], ids=["vehicle clock", "broken vehicle clock"])
def test_broken_vehicle_clock_gives_way_to_the_feed_clock(tmp_path: Path, broken: bool) -> None:
    day = date(2026, 11, 8)
    edition = _edition(
        tmp_path / "day.zip",
        {"morning": ("r", ["10:00:00", "10:05:00", "10:10:00"])},
        day,
        route_type=0,
        coords="45.4,-75.7",
    )
    (tmp_path / "editions.json").write_text(
        json.dumps({"provider": "octranspo", "editions": [edition]}), encoding="utf-8"
    )
    manifest = clean_day_inputs.declaration_for("octranspo")
    schedules = clean_day_inputs.schedule_contexts(manifest, day, tmp_path / "editions.json")
    departure = datetime.combine(day, time(10), ZoneInfo("America/Toronto")).astimezone(UTC)
    captured = departure + timedelta(minutes=4)
    positions = _feed(captured - timedelta(seconds=10))
    vehicle = positions.entity.add(id="bus").vehicle
    vehicle.trip.trip_id = "morning"
    vehicle.vehicle.id = "bus-1"
    # A vehicle clock counting from 1970 beside an accurate feed clock.
    vehicle.timestamp = 11_199_232 if broken else int(captured.timestamp()) - 20
    vehicle.position.latitude, vehicle.position.longitude = 45.4, -75.7
    captures = [
        DayCapture(family, family, captured, family, payload)
        for family, payload in (
            ("vehicle_positions", positions.SerializeToString()),
            ("trip_updates", _feed(captured).SerializeToString()),
        )
    ]
    cleaned = clean_day_inputs.clean_from_inputs(manifest, day, schedules, captures)
    output = write_clean_day(cleaned, tmp_path / "out")
    with duckdb.connect() as db:
        (row,) = _rows(db, output / "vehicle_positions.parquet")
    assert row["trip_id"] == "morning"
    assert row["service_date"] == day
    expected = captured - timedelta(seconds=10 if broken else 20)
    assert row["observed_at_utc"] == expected


def _schedule_archive(root: Path, day: date) -> None:
    archive = root / "archive/v1/schedules/stm"
    archive.mkdir(parents=True)
    temporary = archive / "schedule.zip"
    edition = _edition(temporary, {"night": ("r", ["28:00:00"])}, day)
    edition["path"] = f"{edition['sha256']}.zip"
    temporary.rename(archive / edition["path"])
    (archive / "editions.json").write_text(
        json.dumps({"provider": "stm", "editions": [edition]}), encoding="utf-8"
    )


def test_schedule_index_is_published_for_a_city_whose_first_day_is_today(tmp_path: Path) -> None:
    raw, dest = tmp_path / "raw", tmp_path / "clean"
    today = date(2026, 12, 5)
    _schedule_archive(raw, today)
    now = datetime(2026, 12, 5, 17, tzinfo=UTC)
    storage = clean_days.storage_for_location
    raw_storage, raw_prefix = storage(str(raw), "SOURCE")
    clean_storage, clean_prefix = storage(str(dest), "DEST")
    declaration = clean_days.declaration_for("stm")

    def publish(at: datetime) -> str:
        return clean_days.publish_schedule_index(
            declaration, raw_storage, raw_prefix, clean_storage, clean_prefix, at
        )

    assert publish(now - timedelta(days=1)) == "no_schedule_edition"
    assert publish(now) == "published"
    for index in ("search", "maps", "corridors"):
        written = json.loads((dest / f"{index}/v1/{version_key('stm', today)}.json").read_bytes())
        assert written["date"] == str(today)
    search = json.loads((dest / f"search/v1/{version_key('stm', today)}.json").read_bytes())
    assert any(route["id"] == "r" for route in search["routes"])
    # A recent index, early or nightly, stays as it is.
    assert publish(now + timedelta(days=6)) == "present"
    assert publish(now + timedelta(days=7)) == "published"


def test_nightly_clean_day_keeps_an_early_index_from_a_replaced_edition(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    raw, dest = tmp_path / "raw", tmp_path / "clean"
    day = date(2026, 11, 24)
    _seed_current_manifests(dest, date(2026, 11, 25), day)
    _schedule_archive(raw, day)
    _archive_capture(raw, datetime.combine(day, time(18), UTC))
    early = dest / f"search/v1/{version_key('stm', day)}.json"
    early.parent.mkdir(parents=True)
    early.write_text('{"date":"2026-11-24","routes":[],"stops":[]}', encoding="utf-8")
    summary = StringIO()

    clean_days.run_clean_days(
        "stm",
        str(raw),
        str(dest),
        selection=datetime(2026, 11, 25, 15, tzinfo=UTC),
        summary=summary,
    )

    assert f"- Built: {day}\n" in summary.getvalue()
    assert (dest / version_key("stm", day) / "manifest.json").is_file()
    assert json.loads(early.read_bytes())["routes"] == []
    assert "kept an earlier schedule index" in capsys.readouterr().err


def test_publish_schedule_index_command_reports_each_city(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = []

    def fake(declaration, raw, raw_prefix, clean, clean_prefix, now):
        calls.append(declaration.id)
        if declaration.id == "octranspo":
            raise ValueError("unreadable schedule")
        return "published"

    monkeypatch.setattr(clean_days, "publish_schedule_index", fake)
    result = CliRunner().invoke(
        app,
        [
            "publish-schedule-index",
            "--source",
            str(tmp_path / "raw"),
            "--dest",
            str(tmp_path / "clean"),
            "--provider",
            "stm",
            "--provider",
            "octranspo",
        ],
    )
    assert result.exit_code == 1
    assert calls == ["stm", "octranspo"]
    outcomes = json.loads(result.stdout)
    assert outcomes["stm"] == "published"
    assert outcomes["octranspo"].startswith("failed: ")


def _demo_schedule(
    tmp_path: Path,
    *,
    day: date = DAY,
    trip_directions: dict[str, str] | None = None,
    sequences: tuple[int, ...] = (10, 20, 30),
    times: tuple[str, ...] = ("12:00:00", "12:10:00", "12:20:00"),
) -> dict[date, Any]:
    from transit_ops.providers.schedule_archive import ArchiveScheduleContext

    directions = trip_directions or {"t1": "0"}
    zip_path = tmp_path / "demo.zip"
    coords = ("45.5000,-73.6000", "45.5100,-73.6000", "45.5200,-73.6000")
    with ZipFile(zip_path, "w") as archive:
        archive.writestr("routes.txt", "route_id,route_type\nr1,3\n")
        archive.writestr(
            "trips.txt",
            "route_id,service_id,trip_id,direction_id\n"
            + "".join(f"r1,s,{tid},{d}\n" for tid, d in directions.items()),
        )
        archive.writestr(
            "stops.txt",
            "stop_id,stop_name,stop_lat,stop_lon\n"
            + "".join(
                f"stop{idx},Stop {idx},{pair}\n"
                for idx, pair in enumerate(coords[: len(sequences)], 1)
            ),
        )
        archive.writestr(
            "stop_times.txt",
            "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
            + "".join(
                f"{tid},{seq},stop{idx},{t},{t}\n"
                for tid in directions
                for idx, (seq, t) in enumerate(zip(sequences, times, strict=False), 1)
            ),
        )
        archive.writestr(
            "calendar_dates.txt",
            "service_id,date,exception_type\n"
            + "".join(f"s,{day + timedelta(days=offset):%Y%m%d},1\n" for offset in (-1, 0, 1)),
        )
    raw = zip_path.read_bytes()
    context = ArchiveScheduleContext(
        provider_id="demo",
        dataset_version_id=1,
        edition_sha256=sha256(raw).hexdigest(),
        archive_bytes=raw,
        service_dates=(day - timedelta(days=1), day, day + timedelta(days=1)),
        timezone=ZoneInfo("America/Toronto"),
    )
    return {d: context for d in (day - timedelta(days=1), day, day + timedelta(days=1))}


def test_clean_day_bounds_forecasts_on_time_and_delay_but_keeps_gps_stopped_actuals(
    tmp_path: Path,
) -> None:
    # Build two trips: t1 tests forecast promotion and prediction sampling within
    # coverage; t2 has a longer span (12:00..13:30) so a GPS-verified STOPPED_AT
    # actual >3 h late (+11_100 s at stop2) stays inside the trip instance window.
    day = DAY
    zip_path = tmp_path / "demo_bounds.zip"
    with ZipFile(zip_path, "w") as archive:
        archive.writestr("routes.txt", "route_id,route_type\nr1,3\n")
        archive.writestr(
            "trips.txt",
            "route_id,service_id,trip_id,direction_id\nr1,s,t1,0\nr1,s,t2,0\n",
        )
        archive.writestr(
            "stops.txt",
            "stop_id,stop_name,stop_lat,stop_lon\n"
            "stop1,Stop 1,45.5000,-73.6000\n"
            "stop2,Stop 2,45.5100,-73.6000\n"
            "stop3,Stop 3,45.5200,-73.6000\n",
        )
        archive.writestr(
            "stop_times.txt",
            "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
            "t1,10,stop1,12:00:00,12:00:00\n"
            "t1,20,stop2,12:02:00,12:02:00\n"
            "t1,30,stop3,12:05:00,12:05:00\n"
            "t2,10,stop1,12:00:00,12:00:00\n"
            "t2,20,stop2,12:05:00,12:05:00\n"
            "t2,30,stop3,13:30:00,13:30:00\n",
        )
        archive.writestr(
            "calendar_dates.txt",
            "service_id,date,exception_type\n"
            + "".join(f"s,{day + timedelta(days=offset):%Y%m%d},1\n" for offset in range(-1, 2)),
        )
    raw = zip_path.read_bytes()
    context = ArchiveScheduleContext(
        provider_id="demo",
        dataset_version_id=1,
        edition_sha256=sha256(raw).hexdigest(),
        archive_bytes=raw,
        service_dates=(day - timedelta(days=1), day, day + timedelta(days=1)),
        timezone=ZoneInfo("America/Toronto"),
    )
    schedules = {d: context for d in (day - timedelta(days=1), day, day + timedelta(days=1))}
    zone = ZoneInfo("America/Toronto")
    t12 = datetime.combine(DAY, time(12, 0), zone).astimezone(UTC)

    # Bogus forecasts beyond the 3 h sanity bound:
    # - stop1 (time) and stop2 (delay) are >3 h early and fall BEFORE passage at 12:05,
    #   so unbounded code promotes both to trip_update_passed;
    # - stop3 (delay) is >3 h late and published 4 min before GPS-observed arrival at 12:05
    #   under continuous trip_updates coverage, so unbounded code writes a prediction sample.
    tu_bad = _feed(t12 + timedelta(minutes=1))
    u_bad = tu_bad.entity.add(id="u1").trip_update
    u_bad.trip.trip_id, u_bad.trip.start_date = "t1", DAY.strftime("%Y%m%d")
    u_bad.vehicle.id = "v1"
    u_bad.stop_time_update.add(stop_sequence=10, stop_id="stop1").arrival.time = (
        int(t12.timestamp()) - 20_000
    )
    u_bad.stop_time_update.add(stop_sequence=20, stop_id="stop2").arrival.delay = -20_000
    u_bad.stop_time_update.add(stop_sequence=30, stop_id="stop3").arrival.delay = 20_000

    # Keep trip_updates coverage continuous across [12:01, 12:05] (<=120 s between polls).
    tu_mid1 = _feed(t12 + timedelta(minutes=2, seconds=30))
    tu_mid1.entity.add(id="k1").trip_update.trip.trip_id = "other"
    tu_mid2 = _feed(t12 + timedelta(minutes=4))
    tu_mid2.entity.add(id="k2").trip_update.trip.trip_id = "other"
    tu_end = _feed(t12 + timedelta(minutes=5, seconds=30))
    tu_end.entity.add(id="k3").trip_update.trip.trip_id = "other"

    # Vehicle v1 stops at stop3 on t1 at 12:05, passing stop1 and stop2 and observing stop3.
    vp_t1 = _feed(t12 + timedelta(minutes=5))
    v1 = vp_t1.entity.add(id="v1").vehicle
    v1.trip.trip_id, v1.trip.start_date = "t1", DAY.strftime("%Y%m%d")
    v1.vehicle.id = "v1"
    v1.current_stop_sequence = 30
    v1.stop_id = "stop3"
    v1.current_status = VehiclePosition.STOPPED_AT
    v1.position.latitude, v1.position.longitude = 45.5200, -73.6000

    # Vehicle v2 reports GPS-verified STOPPED_AT on t2 stop2 >3 h late (+11_100 s).
    late_actual = t12 + timedelta(minutes=5) + timedelta(seconds=11_100)
    vp_late = _feed(late_actual)
    v_late = vp_late.entity.add(id="v2").vehicle
    v_late.trip.trip_id, v_late.trip.start_date = "t2", DAY.strftime("%Y%m%d")
    v_late.vehicle.id = "v2"
    v_late.current_stop_sequence = 20
    v_late.stop_id = "stop2"
    v_late.current_status = VehiclePosition.STOPPED_AT
    v_late.position.latitude, v_late.position.longitude = 45.5100, -73.6000

    captures = [
        DayCapture(
            "trip_updates",
            "trip_updates",
            t12 + timedelta(minutes=1),
            "1",
            tu_bad.SerializeToString(),
        ),
        DayCapture(
            "trip_updates",
            "trip_updates",
            t12 + timedelta(minutes=2, seconds=30),
            "2",
            tu_mid1.SerializeToString(),
        ),
        DayCapture(
            "trip_updates",
            "trip_updates",
            t12 + timedelta(minutes=4),
            "3",
            tu_mid2.SerializeToString(),
        ),
        DayCapture(
            "vehicle_positions",
            "vehicle_positions",
            t12 + timedelta(minutes=5),
            "4",
            vp_t1.SerializeToString(),
        ),
        DayCapture(
            "trip_updates",
            "trip_updates",
            t12 + timedelta(minutes=5, seconds=30),
            "5",
            tu_end.SerializeToString(),
        ),
        DayCapture(
            "vehicle_positions",
            "vehicle_positions",
            late_actual,
            "6",
            vp_late.SerializeToString(),
        ),
    ]
    cleaned = build_clean_day("demo", DAY, schedules, captures)
    stops = {(row[2], row[7]): row for row in cleaned.stop_rows()}
    # Out-of-bounds absolute-time and delay forecasts must not promote on passage.
    assert stops[("t1", 10)][12] == "not_observed"
    assert stops[("t1", 20)][12] == "not_observed"
    assert stops[("t1", 30)][12] == "vehicle_stopped"
    # GPS-verified vehicle_stopped actual at +11_100 s stays intact on t2 stop2.
    assert stops[("t2", 20)][12] == "vehicle_stopped"
    assert stops[("t2", 20)][11] == 11_100
    # Out-of-bounds forecasts must not enter prediction_samples either.
    assert list(cleaned.prediction_rows()) == []


def test_clean_day_normalizes_invalid_direction_id_on_scheduled_and_added_trips(
    tmp_path: Path,
) -> None:
    schedules = _demo_schedule(tmp_path, trip_directions={"t_bad": "11", "t_ok": "1"})
    zone = ZoneInfo("America/Toronto")
    t12 = datetime.combine(DAY, time(12, 0), zone).astimezone(UTC)

    tu = _feed(t12)
    added = tu.entity.add(id="added").trip_update
    added.trip.trip_id = "extra_1"
    added.trip.route_id = "r1"
    added.trip.start_date = DAY.strftime("%Y%m%d")
    added.trip.schedule_relationship = TripDescriptor.ADDED
    added.trip.direction_id = 11
    added.stop_time_update.add(stop_sequence=1, stop_id="stop1").arrival.time = int(t12.timestamp())

    captures = [
        DayCapture("trip_updates", "trip_updates", t12, "1", tu.SerializeToString()),
    ]
    cleaned = build_clean_day("demo", DAY, schedules, captures)
    dirs = {row[2]: row[4] for row in cleaned.trip_rows()}
    assert dirs == {"t_bad": None, "t_ok": 1, "extra_1": None}


def test_clean_day_shared_one_field_stop_fallback_and_conflict_drop(tmp_path: Path) -> None:
    schedules = _demo_schedule(tmp_path, sequences=(10, 20, 30))
    zone = ZoneInfo("America/Toronto")
    t12 = datetime.combine(DAY, time(12, 0), zone).astimezone(UTC)
    s2_sched = int((t12 + timedelta(minutes=10)).timestamp())

    # Trip update uses ordinal sequence beside timetable stop_id for stop2,
    # and a conflicting pair (sequence=10, stop_id="stop3") that must be dropped.
    tu = _feed(t12 + timedelta(minutes=5))
    u = tu.entity.add(id="u1").trip_update
    u.trip.trip_id, u.trip.start_date = "t1", DAY.strftime("%Y%m%d")
    u.vehicle.id = "v1"
    u.stop_time_update.add(stop_sequence=2, stop_id="stop2").arrival.time = s2_sched + 30
    u.stop_time_update.add(stop_sequence=10, stop_id="stop3").arrival.time = s2_sched + 600

    # Vehicle stops at stop1 using timetable sequence 10 beside a foreign stop_id,
    # then stops at stop3 using ordinal sequence 3 beside timetable stop_id "stop3"
    # (corroborating stop2's forecast on passage).
    vp1 = _feed(t12 + timedelta(seconds=20))
    v1 = vp1.entity.add(id="v1").vehicle
    v1.trip.trip_id, v1.trip.start_date = "t1", DAY.strftime("%Y%m%d")
    v1.vehicle.id = "v1"
    v1.current_stop_sequence = 10
    v1.stop_id = "internal-10"
    v1.current_status = VehiclePosition.STOPPED_AT
    v1.position.latitude, v1.position.longitude = 45.5000, -73.6000

    vp3 = _feed(t12 + timedelta(minutes=21))
    v3 = vp3.entity.add(id="v1").vehicle
    v3.trip.trip_id, v3.trip.start_date = "t1", DAY.strftime("%Y%m%d")
    v3.vehicle.id = "v1"
    v3.current_stop_sequence = 3
    v3.stop_id = "stop3"
    v3.current_status = VehiclePosition.STOPPED_AT
    v3.position.latitude, v3.position.longitude = 45.5200, -73.6000

    # Conflicting VP reference (sequence=20, stop_id="stop3") must fail closed.
    vp_conflict = _feed(t12 + timedelta(minutes=11))
    vc = vp_conflict.entity.add(id="v1").vehicle
    vc.trip.trip_id, vc.trip.start_date = "t1", DAY.strftime("%Y%m%d")
    vc.vehicle.id = "v1"
    vc.current_stop_sequence = 20
    vc.stop_id = "stop3"
    vc.current_status = VehiclePosition.STOPPED_AT
    vc.position.latitude, vc.position.longitude = 45.5100, -73.6000

    captures = [
        DayCapture(
            "vehicle_positions",
            "vehicle_positions",
            t12 + timedelta(seconds=20),
            "1",
            vp1.SerializeToString(),
        ),
        DayCapture(
            "trip_updates",
            "trip_updates",
            t12 + timedelta(minutes=5),
            "2",
            tu.SerializeToString(),
        ),
        DayCapture(
            "vehicle_positions",
            "vehicle_positions",
            t12 + timedelta(minutes=11),
            "3",
            vp_conflict.SerializeToString(),
        ),
        DayCapture(
            "vehicle_positions",
            "vehicle_positions",
            t12 + timedelta(minutes=21),
            "4",
            vp3.SerializeToString(),
        ),
    ]
    cleaned = build_clean_day("demo", DAY, schedules, captures)
    stops = {row[7]: row for row in cleaned.stop_rows()}
    assert stops[10][12] == "vehicle_stopped"
    assert stops[10][11] == 20
    assert stops[20][12] == "trip_update_passed"
    assert stops[20][11] == 30
    assert stops[30][12] == "vehicle_stopped"
    assert stops[30][11] == 60


def test_clean_day_one_field_fallback_requires_proximity_before_advancing_progress(
    tmp_path: Path,
) -> None:
    # Reproduce an out-of-order stop-id fallback: the vehicle sends bogus sequence
    # numbers 24, 25, 26 beside timetable stop_ids for stops 5, 3, 4 while far from
    # stop 5 in transit. Without a proximity check on one-field fallback progress,
    # the first reading jumps progress to 5 at 683 m away, dropping 3 and 4 as
    # backwards and leaving the origin layover unconfirmed.
    day = DAY
    zip_path = tmp_path / "demo_fallback_order.zip"
    coords = (
        ("stop1", "45.5000,-73.6000", "12:00:00"),
        ("stop2", "45.5020,-73.6000", "12:02:00"),
        ("stop3", "45.5040,-73.6000", "12:04:00"),
        ("stop4", "45.5060,-73.6000", "12:06:00"),
        ("stop5", "45.5080,-73.6000", "12:08:00"),
        ("stop6", "45.5100,-73.6000", "12:10:00"),
    )
    with ZipFile(zip_path, "w") as archive:
        archive.writestr("routes.txt", "route_id,route_type\nr1,3\n")
        archive.writestr("trips.txt", "route_id,service_id,trip_id,direction_id\nr1,s,t1,0\n")
        archive.writestr(
            "stops.txt",
            "stop_id,stop_name,stop_lat,stop_lon\n"
            + "".join(f"{sid},Stop {i},{pos}\n" for i, (sid, pos, _) in enumerate(coords, 1)),
        )
        archive.writestr(
            "stop_times.txt",
            "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
            + "".join(f"t1,{i},{sid},{t},{t}\n" for i, (sid, _, t) in enumerate(coords, 1)),
        )
        archive.writestr(
            "calendar_dates.txt",
            "service_id,date,exception_type\n"
            + "".join(f"s,{day + timedelta(days=offset):%Y%m%d},1\n" for offset in range(-1, 2)),
        )
    raw = zip_path.read_bytes()
    context = ArchiveScheduleContext(
        provider_id="demo",
        dataset_version_id=1,
        edition_sha256=sha256(raw).hexdigest(),
        archive_bytes=raw,
        service_dates=(day - timedelta(days=1), day, day + timedelta(days=1)),
        timezone=ZoneInfo("America/Toronto"),
    )
    schedules = {d: context for d in (day - timedelta(days=1), day, day + timedelta(days=1))}
    zone = ZoneInfo("America/Toronto")
    t12 = datetime.combine(DAY, time(12, 0), zone).astimezone(UTC)

    def _vp(offset_s: int, seq: int, stop_id: str, lat: float, status: int) -> DayCapture:
        ts = t12 + timedelta(seconds=offset_s)
        feed = _feed(ts)
        v = feed.entity.add(id="v1").vehicle
        v.trip.trip_id, v.trip.start_date = "t1", DAY.strftime("%Y%m%d")
        v.vehicle.id = "v1"
        v.current_stop_sequence = seq
        v.stop_id = stop_id
        v.current_status = status
        v.position.latitude, v.position.longitude = lat, -73.6000
        return DayCapture(
            "vehicle_positions",
            "vehicle_positions",
            ts,
            f"vp-{offset_s}",
            feed.SerializeToString(),
        )

    tu = _feed(t12 + timedelta(seconds=30))
    u = tu.entity.add(id="u1").trip_update
    u.trip.trip_id, u.trip.start_date = "t1", DAY.strftime("%Y%m%d")
    u.vehicle.id = "v1"
    for seq, sid, offset_s in (
        (2, "stop2", 125),
        (3, "stop3", 245),
        (4, "stop4", 365),
        (5, "stop5", 485),
    ):
        u.stop_time_update.add(stop_sequence=seq, stop_id=sid).arrival.time = (
            int(t12.timestamp()) + offset_s
        )

    captures = [
        # Origin layover at stop1 (exact match, within 50 m).
        _vp(10, 1, "stop1", 45.5000, VehiclePosition.STOPPED_AT),
        DayCapture(
            "trip_updates",
            "trip_updates",
            t12 + timedelta(seconds=30),
            "tu-30",
            tu.SerializeToString(),
        ),
        # Bogus sequence 24 beside stop5 while near stop2 (689 m from stop5): must NOT jump to 5.
        _vp(90, 24, "stop5", 45.5018, VehiclePosition.IN_TRANSIT_TO),
        # Bogus sequence 25 beside stop3 while midway between stop2 and stop3 (> 50 m from stop3,
        # nearest stop is stop2/stop3): advances progress to 3, releases origin layover, promotes 2.
        _vp(250, 25, "stop3", 45.5030, VehiclePosition.IN_TRANSIT_TO),
        # Bogus sequence 26 beside stop4 while between stop3 and stop4 (> 50 m from stop4,
        # nearest stop is stop4): advances progress to 4, promoting stop3.
        _vp(370, 26, "stop4", 45.5052, VehiclePosition.IN_TRANSIT_TO),
        # Exact stop6 reading: promotes stop4 and stop5.
        _vp(610, 6, "stop6", 45.5100, VehiclePosition.STOPPED_AT),
    ]
    cleaned = build_clean_day("demo", DAY, schedules, captures)
    stops = {row[7]: row for row in cleaned.stop_rows()}
    assert stops[1][12] == "vehicle_stopped"
    assert stops[1][11] == 10
    assert stops[2][12] == "trip_update_passed"
    assert stops[2][11] == 5
    assert stops[3][12] == "trip_update_passed"
    assert stops[3][11] == 5
    assert stops[4][12] == "trip_update_passed"
    assert stops[4][11] == 5
    assert stops[5][12] == "trip_update_passed"
    assert stops[5][11] == 5
    assert stops[6][12] == "vehicle_stopped"
    assert stops[6][11] == 10


def _line_trip(
    tmp_path: Path, count: int, *, first: int = 1
) -> tuple[dict[date, ArchiveScheduleContext], datetime]:
    """Trip t1 from 12:00 with stops every 0.002 degrees north (222 m) and 2 minutes."""
    zip_path = tmp_path / "line.zip"
    with ZipFile(zip_path, "w") as archive:
        archive.writestr("routes.txt", "route_id,route_type\nr1,3\n")
        archive.writestr("trips.txt", "route_id,service_id,trip_id,direction_id\nr1,s,t1,0\n")
        archive.writestr(
            "stops.txt",
            "stop_id,stop_name,stop_lat,stop_lon\n"
            + "".join(
                f"stop{i},Stop {i},{45.5 + 0.002 * (i - 1):.4f},-73.6\n"
                for i in range(1, count + 1)
            ),
        )
        archive.writestr(
            "stop_times.txt",
            "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
            + "".join(
                f"t1,{i - 1 + first},stop{i},12:{2 * (i - 1):02}:00,12:{2 * (i - 1):02}:00\n"
                for i in range(1, count + 1)
            ),
        )
        archive.writestr(
            "calendar_dates.txt",
            "service_id,date,exception_type\n"
            + "".join(f"s,{DAY + timedelta(days=offset):%Y%m%d},1\n" for offset in range(-1, 2)),
        )
    raw = zip_path.read_bytes()
    dates = (DAY - timedelta(days=1), DAY, DAY + timedelta(days=1))
    context = ArchiveScheduleContext(
        provider_id="demo",
        dataset_version_id=1,
        edition_sha256=sha256(raw).hexdigest(),
        archive_bytes=raw,
        service_dates=dates,
        timezone=ZoneInfo("America/Toronto"),
    )
    noon = datetime.combine(DAY, time(12, 0), ZoneInfo("America/Toronto")).astimezone(UTC)
    return dict.fromkeys(dates, context), noon


def _line_position(
    noon: datetime,
    offset: int,
    lat: float,
    *,
    seq: int | None = None,
    status: int | None = None,
    idle: int = 0,
    idle_status: int | None = None,
    named: bool = True,
) -> DayCapture:
    """A vehicle position for v1 on t1, beside ``idle`` vehicles without a trip."""
    captured = noon + timedelta(seconds=offset)
    feed = _feed(captured)
    vehicle = feed.entity.add(id="v1").vehicle
    vehicle.trip.trip_id, vehicle.trip.start_date = "t1", DAY.strftime("%Y%m%d")
    vehicle.vehicle.id = "v1"
    if seq is not None:
        vehicle.current_stop_sequence = seq
        if named:
            vehicle.stop_id = f"stop{seq}"
    if status is not None:
        vehicle.current_status = status
    vehicle.position.latitude, vehicle.position.longitude = lat, -73.6
    for index in range(idle):
        parked = feed.entity.add(id=f"idle{index}").vehicle
        parked.vehicle.id = f"idle{index}"
        if idle_status is not None:
            parked.current_status = idle_status
        parked.position.latitude, parked.position.longitude = 45.4, -73.7
    return DayCapture(
        "vehicle_positions", "vehicle_positions", captured, f"vp-{offset}", feed.SerializeToString()
    )


@pytest.mark.parametrize("stop_reporting_feed", [False, True])
def test_sparse_stopped_reports_keep_gps_near_the_stop(
    tmp_path: Path, stop_reporting_feed: bool
) -> None:
    # One STOPPED_AT reading among hundreds no longer marks the whole feed as one that
    # reports its vehicles at stops: GPS near the stop still counts, and the stopped
    # report keeps precedence where it was made. A feed whose vehicles report STOPPED_AT
    # often stays measured by those reports alone.
    assert CLEANING_VERSION == "14"
    schedules, noon = _line_trip(tmp_path, 5)
    idle_status = VehiclePosition.STOPPED_AT if stop_reporting_feed else None
    captures = [
        _line_position(noon, offset, lat, idle=30, idle_status=idle_status)
        for offset, lat in (
            (0, 45.5000),  # At the origin.
            (20, 45.5000),  # Still at the origin: departure.
            (60, 45.5010),  # 111 m from stops 1 and 2.
            (100, 45.5020),  # Stop 2, entered at 82 seconds.
            (150, 45.5030),
        )
    ]
    captures.append(
        _line_position(
            noon,
            200,
            45.5040,
            seq=3,
            status=VehiclePosition.STOPPED_AT,
            idle=30,
            idle_status=idle_status,
        )
    )
    captures += [
        _line_position(noon, offset, lat, idle=30, idle_status=idle_status)
        for offset, lat in ((260, 45.5050), (300, 45.5060))  # Stop 4, entered at 282.
    ]
    cleaned = build_clean_day("demo", DAY, schedules, captures)
    stops = {row[7]: (row[12], row[11]) for row in cleaned.stop_rows()}
    if stop_reporting_feed:
        assert stops == {
            1: ("not_observed", None),
            2: ("not_observed", None),
            3: ("vehicle_stopped", -40),
            4: ("not_observed", None),
            5: ("not_observed", None),
        }
    else:
        assert stops == {
            1: ("vehicle_nearby", 20),
            2: ("vehicle_nearby", -38),
            3: ("vehicle_stopped", -40),
            4: ("vehicle_nearby", -78),
            5: ("not_observed", None),
        }


def test_stop_field_naming_a_later_timepoint_waits_for_the_vehicle_position(
    tmp_path: Path,
) -> None:
    # Some feeds name the next timepoint as the current stop minutes before the vehicle
    # passes the stops ahead of it. Progress to that stop waits until the position agrees,
    # so forecasts for the intermediate stops still mark their passage.
    schedules, noon = _line_trip(tmp_path, 6)
    forecast = _feed(noon - timedelta(seconds=30))
    update = forecast.entity.add(id="u1").trip_update
    update.trip.trip_id, update.trip.start_date = "t1", DAY.strftime("%Y%m%d")
    update.vehicle.id = "v1"
    for seq in range(2, 7):
        update.stop_time_update.add(stop_sequence=seq).arrival.time = int(
            (noon + timedelta(seconds=120 * (seq - 1) + 5)).timestamp()
        )
    captures = [
        DayCapture(
            "trip_updates",
            "trip_updates",
            noon - timedelta(seconds=30),
            "tu",
            forecast.SerializeToString(),
        ),
        _line_position(noon, 0, 45.5000, seq=1, status=VehiclePosition.STOPPED_AT),
        # Names timepoint 5 while still at the origin, then just past stop 2.
        _line_position(noon, 30, 45.5001, seq=5, status=VehiclePosition.IN_TRANSIT_TO),
        _line_position(noon, 130, 45.5021, seq=5, status=VehiclePosition.IN_TRANSIT_TO),
        # Back to stop 4, 55 m before it: a genuine pass over stops 2 and 3.
        _line_position(noon, 300, 45.5055, seq=4, status=VehiclePosition.INCOMING_AT),
        # Between stops 4 and 5, nearer stop 5.
        _line_position(noon, 420, 45.5075, seq=5, status=VehiclePosition.IN_TRANSIT_TO),
        _line_position(noon, 600, 45.5100, seq=6, status=VehiclePosition.STOPPED_AT),
    ]
    cleaned = build_clean_day("demo", DAY, schedules, captures)
    stops = {row[7]: (row[12], row[13], row[11]) for row in cleaned.stop_rows()}
    assert stops == {
        1: ("vehicle_stopped", "departure", 0),
        2: ("trip_update_passed", "arrival", 5),
        3: ("trip_update_passed", "arrival", 5),
        4: ("trip_update_passed", "arrival", 5),
        5: ("trip_update_passed", "arrival", 5),
        6: ("vehicle_stopped", "arrival", 0),
    }


type _Names = tuple[tuple[int | None, str | None, int], ...]


def _bare_feed(
    noon: datetime,
    updates: dict[int, _Names],
    positions: tuple[tuple[int, int, float, int], ...],
) -> list[DayCapture]:
    """Trip updates of t1 beside positions that give a sequence and no stop.

    ``updates`` maps a second after noon to ``(sequence, stop, predicted second)`` entries;
    a position is ``(second, sequence, latitude, status)``.
    """
    captures = []
    for offset, entries in updates.items():
        captured = noon + timedelta(seconds=offset)
        feed = _feed(captured)
        update = feed.entity.add(id="u1").trip_update
        update.trip.trip_id, update.trip.start_date = "t1", DAY.strftime("%Y%m%d")
        update.vehicle.id = "v1"
        for sequence, stop_id, predicted in entries:
            item = update.stop_time_update.add()
            if sequence is not None:
                item.stop_sequence = sequence
            if stop_id is not None:
                item.stop_id = stop_id
            item.arrival.time = item.departure.time = int(noon.timestamp()) + predicted
        captures.append(
            DayCapture(
                "trip_updates", "trip_updates", captured, f"tu{offset}", feed.SerializeToString()
            )
        )
    for offset, sequence, latitude, status in positions:
        captures.append(
            _line_position(noon, offset, latitude, seq=sequence, status=status, named=False)
        )
    return sorted(captures, key=lambda capture: capture.captured_at_utc)


def _readings(cleaned: CleanDay) -> dict[object, tuple[object, object]]:
    return {row[7]: (row[12], row[11]) for row in cleaned.stop_rows()}


_AT = VehiclePosition.STOPPED_AT
_TO = VehiclePosition.IN_TRANSIT_TO
_MISSED = ("not_observed", None)
_UNSEEN = dict.fromkeys(range(3), _MISSED)
_SEEN = {0: ("vehicle_stopped", 20), 1: ("trip_update_passed", 20), 2: ("vehicle_stopped", 20)}


def _three_stops(
    tmp_path: Path,
    sequences: tuple[int, ...],
    ahead: int,
    updates: dict[int, _Names],
    early: tuple[tuple[int, int, float, int], ...] = (),
) -> dict[object, tuple[object, object]]:
    """t1 stops at stop1, passes stop2 and ends at stop3, all 20 seconds late."""
    schedules = _demo_schedule(tmp_path, sequences=sequences)
    noon = datetime.combine(DAY, time(12, 0), ZoneInfo("America/Toronto")).astimezone(UTC)
    first, second, last = (sequence + ahead for sequence in sequences)
    positions = (
        *early,
        (20, first, 45.5000, _AT),
        (120, second, 45.5060, _TO),
        (700, last, 45.5110, _TO),
        (1220, last, 45.5200, _AT),
    )
    cleaned = build_clean_day("demo", DAY, schedules, _bare_feed(noon, updates, positions))
    # The recorded positions keep the sequence the feed gave.
    assert {row[12] for row in cleaned.vehicle_rows()} == {first, second, last}
    return _readings(cleaned)


@pytest.mark.parametrize(
    ("sequences", "ahead"),
    [
        ((0, 1, 2), 1),  # ION light rail.
        ((0, 1, 2), 0),  # Both count from 0.
        ((1, 2, 3), 0),
        ((10, 20, 30), 0),
        ((0, 5, 6), 0),
    ],
)
def test_clean_day_matches_positions_that_give_only_a_sequence(
    tmp_path: Path, sequences: tuple[int, ...], ahead: int
) -> None:
    updates = {
        -60: tuple(
            (sequence + ahead, f"stop{index + 1}", 600 * index + 20)
            for index, sequence in enumerate(sequences)
        )
    }
    rows = _three_stops(tmp_path, sequences, ahead, updates)
    assert rows == dict(zip(sequences, _SEEN.values(), strict=True))


@pytest.mark.parametrize("status", [_AT, _TO])
def test_position_before_the_first_update_costs_no_stop(tmp_path: Path, status: int) -> None:
    # Positions come every 20 seconds and updates every 30. Read with the feed's number,
    # the early position would already be past the first stop.
    updates: dict[int, _Names] = {-60: ((1, "stop1", 20), (2, "stop2", 620), (3, "stop3", 1220))}
    assert _three_stops(tmp_path, (0, 1, 2), 1, updates, ((-80, 1, 45.5000, status),)) == _SEEN


@pytest.mark.parametrize(
    ("entries", "passed"),
    [
        # A stop added before the first one: a detour stop at 0, one without a name, or one
        # whose sequence is left out as the field's default.
        (((0, "detour", 0), (1, "stop1", 20), (2, "stop2", 620)), False),
        (((0, None, 20), (1, "stop1", 20), (2, "stop2", 620)), False),
        (((None, "detour", 0), (1, "stop1", 20), (2, "stop2", 620)), False),
        # A detour stop at sequence 1, with stop 0 dropped.
        (((1, "detour", 620), (2, "stop3", 1220)), True),
        (((1, "stop1", 620), (2, "stop3", 1220)), False),
        # Odd sequences with one accidental hit.
        (((1, "stop1", 20), (7, "stop9", 620)), False),
        (((7, "stop2", 620), (1, "stop1", 20)), True),
    ],
)
def test_odd_updates_leave_a_feed_that_counts_from_zero_as_it_was(
    tmp_path: Path, entries: _Names, passed: bool
) -> None:
    rows = _three_stops(tmp_path, (0, 1, 2), 0, {-60: entries})
    assert rows == (_SEEN if passed else {**_SEEN, 1: _MISSED})


def test_clean_day_moves_no_position_without_evidence_from_a_zero_based_timetable(
    tmp_path: Path,
) -> None:
    # The pairs name each stop one sequence late, but this timetable counts from 1: a stop
    # was added before these, so a sequence alone still says what it always said.
    drifted: dict[int, _Names] = {-60: ((2, "stop1", 20), (3, "stop2", 620), (4, "stop3", 1220))}
    assert _three_stops(tmp_path, (1, 2, 3), 1, drifted)[1] == _MISSED
    # Updates that name no stop tell nothing about the numbering.
    unnamed: dict[int, _Names] = {-60: ((1, None, 20), (2, None, 620), (3, None, 1220))}
    assert _three_stops(tmp_path, (0, 1, 2), 1, unnamed) == _UNSEEN


def _six_stop_run(ahead: int) -> tuple[tuple[int, int, float, int], ...]:
    """A vehicle that leaves on time and reaches a stop every 2 minutes, 5 seconds late."""
    run: list[tuple[int, int, float, int]] = []
    for stop in range(6):
        latitude, due = 45.5 + 0.002 * stop, 120 * stop + 5
        if stop:
            run.append((due - 60, stop + ahead, latitude - 0.001, _TO))
        run.append((due, stop + ahead, latitude, _AT))
    return tuple(run)


def _six_forecasts(first: int = 0, detour: int | None = None) -> _Names:
    """What a feed that counts from 1 forecasts from stop ``first`` on."""
    return tuple(
        (stop + 1, "detour" if stop == detour else f"stop{stop + 1}", 120 * stop + 5)
        for stop in range(first, 6)
    )


def test_detour_on_a_trip_counted_from_one_loses_it_rather_than_misreads_it(
    tmp_path: Path,
) -> None:
    # The first update already names the detour, so its pairs agree with neither numbering.
    # The trip is lost, as before, and no stop gets the time of another.
    schedules, noon = _line_trip(tmp_path, 6, first=0)
    captures = _bare_feed(noon, {-60: _six_forecasts(detour=2)}, _six_stop_run(ahead=1))
    cleaned = build_clean_day("demo", DAY, schedules, captures)
    assert _readings(cleaned) == dict.fromkeys(range(6), _MISSED)


def test_detour_announced_during_a_trip_keeps_its_right_stops_and_samples(
    tmp_path: Path,
) -> None:
    # The first two stops are read before the detour is announced. Its forecast then stands
    # beside the sequence of stop 4, which the vehicle reaches later.
    schedules, noon = _line_trip(tmp_path, 6, first=0)
    updates = {-60: _six_forecasts(), 150: _six_forecasts(2, detour=2)}
    cleaned = build_clean_day(
        "demo", DAY, schedules, _bare_feed(noon, updates, _six_stop_run(ahead=1))
    )
    right = ("vehicle_stopped", 5)
    assert _readings(cleaned) == {0: right, 1: right} | dict.fromkeys(range(2, 6), _MISSED)
    # The replay may lose samples of such a trip; it never gives a stop another one's.
    assert all(row[13] == 0 for row in cleaned.prediction_rows())
    trip = cleaned.trips["t1"]
    assert trip.numbering == "unclear"
    assert trip.locate(3, "detour") is None


def test_updates_are_sampled_in_the_numbering_they_were_read_in(tmp_path: Path) -> None:
    schedules, noon = _line_trip(tmp_path, 6, first=0)
    # Polls close enough together to cover the time between a forecast and its stop.
    updates = {offset: _six_forecasts(max(0, offset // 120)) for offset in range(-60, 640, 30)}
    cleaned = build_clean_day(
        "demo", DAY, schedules, _bare_feed(noon, updates, _six_stop_run(ahead=1))
    )
    samples = list(cleaned.prediction_rows())
    assert {row[7] for row in samples} >= {1, 2, 3, 4, 5}
    assert all(row[13] == 0 for row in samples)


def test_clean_day_keeps_an_added_trip_in_its_own_numbering() -> None:
    trip = Trip("r1", 0, None, {}, added=True)
    update = _feed(MIDNIGHT).entity.add(id="u1").trip_update
    for seq, stop_id in ((1, "stop1"), (2, "stop2")):
        update.stop_time_update.add(stop_sequence=seq, stop_id=stop_id)
        assert trip.locate(seq, stop_id) is not None
    trip.learn_numbering(update.stop_time_update)
    located = trip.locate(1, None)
    assert located is not None and located[1].stop_id == "stop1"


def test_clean_day_trip_update_seq_fallback_fails_closed_on_gapped_timetable(
    tmp_path: Path,
) -> None:
    # Timetable has a gap in stop_sequence (1, 2, 4, 5 - missing 3).
    # An ordinal TripUpdate stop_sequence=4 with a foreign stop_id belongs to the 4th stop
    # (seq=5), NOT seq=4 ("stop3"). Without a proximity check, seq fallback must fail closed.
    day = DAY
    zip_path = tmp_path / "demo_gapped_tu.zip"
    rows = (
        (1, "stop1", "45.5000,-73.6000", "12:00:00"),
        (2, "stop2", "45.5020,-73.6000", "12:02:00"),
        (4, "stop3", "45.5040,-73.6000", "12:04:00"),
        (5, "stop4", "45.5060,-73.6000", "12:06:00"),
    )
    with ZipFile(zip_path, "w") as archive:
        archive.writestr("routes.txt", "route_id,route_type\nr1,3\n")
        archive.writestr("trips.txt", "route_id,service_id,trip_id,direction_id\nr1,s,t1,0\n")
        archive.writestr(
            "stops.txt",
            "stop_id,stop_name,stop_lat,stop_lon\n"
            + "".join(f"{sid},Stop {seq},{pos}\n" for seq, sid, pos, _ in rows),
        )
        archive.writestr(
            "stop_times.txt",
            "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
            + "".join(f"t1,{seq},{sid},{t},{t}\n" for seq, sid, _, t in rows),
        )
        archive.writestr(
            "calendar_dates.txt",
            "service_id,date,exception_type\n"
            + "".join(f"s,{day + timedelta(days=offset):%Y%m%d},1\n" for offset in range(-1, 2)),
        )
    raw = zip_path.read_bytes()
    context = ArchiveScheduleContext(
        provider_id="demo",
        dataset_version_id=1,
        edition_sha256=sha256(raw).hexdigest(),
        archive_bytes=raw,
        service_dates=(day - timedelta(days=1), day, day + timedelta(days=1)),
        timezone=ZoneInfo("America/Toronto"),
    )
    schedules = {d: context for d in (day - timedelta(days=1), day, day + timedelta(days=1))}
    zone = ZoneInfo("America/Toronto")
    t12 = datetime.combine(DAY, time(12, 0), zone).astimezone(UTC)

    tu = _feed(t12 + timedelta(seconds=30))
    u = tu.entity.add(id="u1").trip_update
    u.trip.trip_id, u.trip.start_date = "t1", DAY.strftime("%Y%m%d")
    u.vehicle.id = "v1"
    # Ordinal sequence 4 + foreign stop id must NOT attach to timetable seq=4 ("stop3").
    u.stop_time_update.add(stop_sequence=4, stop_id="foreign-4").arrival.time = (
        int(t12.timestamp()) + 365
    )
    # Exact match on stop2 still works.
    u.stop_time_update.add(stop_sequence=2, stop_id="stop2").arrival.time = (
        int(t12.timestamp()) + 125
    )

    vp = _feed(t12 + timedelta(seconds=420))
    v = vp.entity.add(id="v1").vehicle
    v.trip.trip_id, v.trip.start_date = "t1", DAY.strftime("%Y%m%d")
    v.vehicle.id = "v1"
    v.current_stop_sequence = 5
    v.stop_id = "stop4"
    v.current_status = VehiclePosition.STOPPED_AT
    v.position.latitude, v.position.longitude = 45.5060, -73.6000

    captures = [
        DayCapture(
            "trip_updates",
            "trip_updates",
            t12 + timedelta(seconds=30),
            "tu",
            tu.SerializeToString(),
        ),
        DayCapture(
            "vehicle_positions",
            "vehicle_positions",
            t12 + timedelta(seconds=420),
            "vp",
            vp.SerializeToString(),
        ),
    ]
    cleaned = build_clean_day("demo", DAY, schedules, captures)
    stops = {row[7]: row for row in cleaned.stop_rows()}
    assert stops[2][12] == "trip_update_passed"
    assert stops[4][12] == "not_observed"
    assert stops[5][12] == "vehicle_stopped"


def test_fallback_progress_previous_stop_requires_vehicle_past_previous_toward_matched(
    tmp_path: Path,
) -> None:
    from transit_ops.clean_day import _fallback_progress_ok, _scheduled

    day = DAY
    zip_path = tmp_path / "demo_prior_geom.zip"
    rows = (
        (1, "s1", "45.5000,-73.6000", "12:00:00"),
        (2, "s2", "45.5040,-73.6000", "12:02:00"),
        (3, "s3", "45.5080,-73.6000", "12:04:00"),
    )
    with ZipFile(zip_path, "w") as archive:
        archive.writestr("routes.txt", "route_id,route_type\nr1,3\n")
        archive.writestr("trips.txt", "route_id,service_id,trip_id,direction_id\nr1,s,t1,0\n")
        archive.writestr(
            "stops.txt",
            "stop_id,stop_name,stop_lat,stop_lon\n"
            + "".join(f"{sid},Stop {seq},{pos}\n" for seq, sid, pos, _ in rows),
        )
        archive.writestr(
            "stop_times.txt",
            "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
            + "".join(f"t1,{seq},{sid},{t},{t}\n" for seq, sid, _, t in rows),
        )
        archive.writestr(
            "calendar_dates.txt",
            "service_id,date,exception_type\n"
            + "".join(f"s,{day + timedelta(days=offset):%Y%m%d},1\n" for offset in range(-1, 2)),
        )
    raw = zip_path.read_bytes()
    context = ArchiveScheduleContext(
        provider_id="demo",
        dataset_version_id=1,
        edition_sha256=sha256(raw).hexdigest(),
        archive_bytes=raw,
        service_dates=(day,),
        timezone=ZoneInfo("America/Toronto"),
    )
    anchor = int(context.service_day_start(day).timestamp())
    trip = _scheduled(context, day, "t1", anchor)

    # Approaching s1 (south of s1 at 45.4990, farther from s2 than s1 is): must NOT pass s1.
    assert _fallback_progress_ok(trip, 2, (45.4990, -73.6000), context, day) is False
    # Right at s1 (distance to s2 equals distance(s1, s2)): must NOT pass s1 yet.
    assert _fallback_progress_ok(trip, 2, (45.5000, -73.6000), context, day) is False
    # Departed s1 toward s2 (45.5010, still closer to s1 than s2, but closer to s2 than s1 is).
    assert _fallback_progress_ok(trip, 2, (45.5010, -73.6000), context, day) is True
    # Closer to matched stop s2 (45.5030): accepted directly.
    assert _fallback_progress_ok(trip, 2, (45.5030, -73.6000), context, day) is True


def test_clean_day_drops_predictions_published_over_30s_after_predicted_time(
    tmp_path: Path,
) -> None:
    day = DAY
    zip_path = tmp_path / "demo_past_forecast.zip"
    rows = (
        (1, "s1", "45.5000,-73.6000", "12:00:00"),
        (2, "s2", "45.5020,-73.6000", "12:02:00"),
        (3, "s3", "45.5040,-73.6000", "12:04:00"),
        (4, "s4", "45.5060,-73.6000", "12:06:00"),
        (5, "s5", "45.5080,-73.6000", "12:08:00"),
    )
    with ZipFile(zip_path, "w") as archive:
        archive.writestr("routes.txt", "route_id,route_type\nr1,3\n")
        archive.writestr("trips.txt", "route_id,service_id,trip_id,direction_id\nr1,s,t1,0\n")
        archive.writestr(
            "stops.txt",
            "stop_id,stop_name,stop_lat,stop_lon\n"
            + "".join(f"{sid},Stop {seq},{pos}\n" for seq, sid, pos, _ in rows),
        )
        archive.writestr(
            "stop_times.txt",
            "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
            + "".join(f"t1,{seq},{sid},{t},{t}\n" for seq, sid, _, t in rows),
        )
        archive.writestr(
            "calendar_dates.txt",
            "service_id,date,exception_type\n"
            + "".join(f"s,{day + timedelta(days=offset):%Y%m%d},1\n" for offset in range(-1, 2)),
        )
    raw = zip_path.read_bytes()
    context = ArchiveScheduleContext(
        provider_id="demo",
        dataset_version_id=1,
        edition_sha256=sha256(raw).hexdigest(),
        archive_bytes=raw,
        service_dates=(day - timedelta(days=1), day, day + timedelta(days=1)),
        timezone=ZoneInfo("America/Toronto"),
    )
    schedules = {d: context for d in (day - timedelta(days=1), day, day + timedelta(days=1))}
    zone = ZoneInfo("America/Toronto")
    t12 = datetime.combine(DAY, time(12, 0), zone).astimezone(UTC)
    base_s = int(t12.timestamp())

    # Capture 1 (12:01:30): valid pre-arrival forecast for stop 2 (12:02:05, pub - est = -35s).
    tu1 = _feed(t12 + timedelta(seconds=90))
    u1 = tu1.entity.add(id="u1").trip_update
    u1.trip.trip_id, u1.trip.start_date = "t1", DAY.strftime("%Y%m%d")
    u1.vehicle.id = "v1"
    u1.stop_time_update.add(stop_sequence=2, stop_id="s2").arrival.time = base_s + 125

    # Capture 2 (12:03:00):
    # - stop 2 gets a retroactive estimate (12:02:15, pub - est = +45s > 30s) -> dropped,
    #   preserving the earlier 12:02:05 pre-arrival forecast.
    # - stop 3 gets ONLY a retroactive estimate (12:02:20, pub - est = +40s > 30s) -> dropped.
    # - stop 4 gets an estimate within the 30s tolerance (12:02:30, pub - est = +30s) -> kept.
    tu2 = _feed(t12 + timedelta(seconds=180))
    u2 = tu2.entity.add(id="u2").trip_update
    u2.trip.trip_id, u2.trip.start_date = "t1", DAY.strftime("%Y%m%d")
    u2.vehicle.id = "v1"
    u2.stop_time_update.add(stop_sequence=2, stop_id="s2").arrival.time = base_s + 135
    u2.stop_time_update.add(stop_sequence=3, stop_id="s3").arrival.time = base_s + 140
    u2.stop_time_update.add(stop_sequence=4, stop_id="s4").arrival.time = base_s + 150

    # Capture 3 (12:06:00): vehicle passes stops 2, 3, and 4 (arrives at stop 5).
    vp = _feed(t12 + timedelta(seconds=360))
    v = vp.entity.add(id="v1").vehicle
    v.trip.trip_id, v.trip.start_date = "t1", DAY.strftime("%Y%m%d")
    v.vehicle.id = "v1"
    v.current_stop_sequence = 5
    v.stop_id = "s5"
    v.current_status = VehiclePosition.STOPPED_AT
    v.position.latitude, v.position.longitude = 45.5080, -73.6000

    captures = [
        DayCapture(
            "trip_updates",
            "trip_updates",
            t12 + timedelta(seconds=90),
            "tu1",
            tu1.SerializeToString(),
        ),
        DayCapture(
            "trip_updates",
            "trip_updates",
            t12 + timedelta(seconds=180),
            "tu2",
            tu2.SerializeToString(),
        ),
        DayCapture(
            "vehicle_positions",
            "vehicle_positions",
            t12 + timedelta(seconds=360),
            "vp",
            vp.SerializeToString(),
        ),
    ]
    cleaned = build_clean_day("demo", DAY, schedules, captures)
    stops = {row[7]: row for row in cleaned.stop_rows()}
    assert stops[2][12] == "trip_update_passed"
    assert stops[2][10] == datetime.fromtimestamp(base_s + 125, UTC)
    assert stops[3][12] == "not_observed"
    assert stops[4][12] == "trip_update_passed"
    assert stops[4][10] == datetime.fromtimestamp(base_s + 150, UTC)


def test_clean_day_vehicle_labels_side_file_uniqueness_and_unlabelled_omission(
    tmp_path: Path,
) -> None:
    from transit_ops.clean_days import _publish_vehicle_labels
    from transit_ops.ingestion.storage import LocalBronzeStorage

    schedules = _demo_schedule(tmp_path)
    zone = ZoneInfo("America/Toronto")
    t12 = datetime.combine(DAY, time(12, 0), zone).astimezone(UTC)

    vp1 = _feed(t12 + timedelta(seconds=10))
    for eid, vid, lbl in (
        ("e1", "uuid-1", "1001"),
        ("e2", "uuid-2", "uuid-2"),
        ("e3", "uuid-3", "dup"),
        ("e4", "uuid-4", "dup"),
        ("e5", "uuid-5", "first"),
        ("e6", "40141", "40175"),
        ("e7", "40175", ""),
    ):
        v = vp1.entity.add(id=eid).vehicle
        v.vehicle.id = vid
        if lbl:
            v.vehicle.label = lbl
        v.position.latitude, v.position.longitude = 45.5000, -73.6000

    vp2 = _feed(t12 + timedelta(seconds=40))
    v5 = vp2.entity.add(id="e5").vehicle
    v5.vehicle.id = "uuid-5"
    v5.vehicle.label = "second"
    v5.position.latitude, v5.position.longitude = 45.5000, -73.6000

    captures = [
        DayCapture(
            "vehicle_positions",
            "vehicle_positions",
            t12 + timedelta(seconds=10),
            "1",
            vp1.SerializeToString(),
        ),
        DayCapture(
            "vehicle_positions",
            "vehicle_positions",
            t12 + timedelta(seconds=40),
            "2",
            vp2.SerializeToString(),
        ),
    ]

    unlabelled = build_clean_day("demo", DAY, schedules, captures)
    assert unlabelled.vehicle_labels == {}

    labelled = build_clean_day("demo", DAY, schedules, captures, vehicle_label_source="label")
    assert labelled.vehicle_labels == {"uuid-1": "1001"}

    storage = LocalBronzeStorage("local", tmp_path / "clean")
    _publish_vehicle_labels(storage, "", DAY, "demo", unlabelled.vehicle_labels)
    assert not (tmp_path / "clean" / "vehicle_labels").exists()

    _publish_vehicle_labels(storage, "", DAY, "demo", labelled.vehicle_labels)
    target = (
        tmp_path
        / "clean"
        / "vehicle_labels"
        / "v1"
        / "demo"
        / DAY.isoformat()
        / f"v{CLEANING_VERSION}.json"
    )
    assert json.loads(target.read_text(encoding="utf-8")) == {"uuid-1": "1001"}


def test_build_day_writes_vehicle_labels_before_manifest_publish(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from declaration_fixtures import build_declaration

    from transit_ops import clean_days
    from transit_ops.ingestion.storage import LocalBronzeStorage

    schedules = _demo_schedule(tmp_path)
    declaration = build_declaration(vehicle_label_source="label")
    events: list[str] = []

    fake_cleaned = build_clean_day("demo", DAY, schedules, [])
    fake_cleaned.vehicle_labels = {"uuid-1": "1001"}

    monkeypatch.setattr(clean_days, "day_captures", lambda *args, **kwargs: (True, iter(())))
    monkeypatch.setattr(clean_days, "_publish_search_schedule", lambda *args, **kwargs: None)
    monkeypatch.setattr(clean_days, "clean_from_inputs", lambda *args, **kwargs: fake_cleaned)
    monkeypatch.setattr(
        clean_days,
        "_publish_vehicle_labels",
        lambda *args, **kwargs: events.append("labels"),
    )
    monkeypatch.setattr(
        clean_days,
        "publish_clean_day",
        lambda *args, **kwargs: events.append("manifest"),
    )

    raw = LocalBronzeStorage("local", tmp_path / "raw")
    clean = LocalBronzeStorage("local", tmp_path / "clean")
    clean_days._build_day(
        declaration,
        DAY,
        {DAY: ()},
        raw,
        "",
        clean,
        "",
        scheduled_at=None,
        schedule_cache={},
        ignored_cache={},
        archive_cache={},
        preloaded=(schedules, []),
    )
    assert events == ["labels", "manifest"]

    # If publishing labels fails transiently, manifest publish is skipped so the day retries.
    events.clear()

    def boom(*args: object, **kwargs: object) -> None:
        events.append("labels-failed")
        raise OSError("transient R2 error")

    monkeypatch.setattr(clean_days, "_publish_vehicle_labels", boom)
    with pytest.raises(OSError, match="transient R2 error"):
        clean_days._build_day(
            declaration,
            DAY,
            {DAY: ()},
            raw,
            "",
            clean,
            "",
            scheduled_at=None,
            schedule_cache={},
            ignored_cache={},
            archive_cache={},
            preloaded=(schedules, []),
        )
    assert events == ["labels-failed"]
