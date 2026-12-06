"""Cities that split one feed family across endpoints, and generic feed adapters."""

from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, timedelta
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile
from zoneinfo import ZoneInfo

import pytest
import yaml
from google.transit.gtfs_realtime_pb2 import FeedMessage

from transit_ops import clean_days
from transit_ops.capture_coverage import (
    CoveredInterval,
    PollFacts,
    covered_intervals,
    intersect_intervals,
    judge_polls,
)
from transit_ops.clean_day import build_clean_day
from transit_ops.clean_day_inputs import Edition, declaration_for, load_contexts
from transit_ops.clean_day_realtime import DayCapture
from transit_ops.clean_days import discover_editions
from transit_ops.core.models import FeedKind
from transit_ops.gtfs.rt_identity import RouteIdentity
from transit_ops.gtfs.types import normalize_route_type
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.live.playback import LivePublisher
from transit_ops.live.silent_trips import TripSpan
from transit_ops.live.trip_schedule import DaySchedule, LiveTripSchedule, build_days
from transit_ops.providers.compat import manifest_from_declaration
from transit_ops.providers.declaration import DeclarationError, load_declaration, load_providers
from transit_ops.providers.schedule import InvalidScheduleEdition
from transit_ops.providers.schedule_archive import ArchiveScheduleContext
from transit_ops.providers.schedule_merge import merged_schedule_archive

FIXTURE = Path(__file__).parent / "fixtures/providers/fixture_city.yaml"
ZONE = ZoneInfo("America/Winnipeg")
DAY = date(2026, 6, 1)
CALENDAR_HEADER = (
    "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
)


def _payload() -> dict:
    return yaml.safe_load(FIXTURE.read_text(encoding="utf-8"))


def _split_payload() -> dict:
    payload = _payload()
    payload["feeds"] = [
        {"family": "schedule", "endpoint": "bus", "url": "https://example.org/bus.zip"},
        {"family": "schedule", "endpoint": "rail", "url": "https://example.org/rail.zip"},
        {"family": "trip_updates", "endpoint": "bus", "url": "https://example.org/bus-tu.pb"},
        {"family": "trip_updates", "endpoint": "rail", "url": "https://example.org/rail-tu.pb"},
        {"family": "vehicle_positions", "url": "https://example.org/vp.pb"},
    ]
    return payload


def _declare(tmp_path: Path, payload: dict):
    path = tmp_path / "fixture_city.yaml"
    path.write_text(yaml.safe_dump(payload), encoding="utf-8")
    return load_declaration(path)


def _gtfs(
    *,
    routes: str = "route_id,route_short_name,route_type\nR1,1,3\n",
    trips: str = "route_id,service_id,trip_id\nR1,s,t1\n",
    stops: str = "stop_id,stop_name,stop_lat,stop_lon\na,A,49.9,-97.1\nb,B,49.91,-97.11\n",
    stop_times: str = (
        "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
        "t1,1,a,09:00:00,09:00:00\nt1,2,b,09:20:00,09:20:00\n"
    ),
    calendar: str = CALENDAR_HEADER + "s,1,1,1,1,1,1,1,20260501,20260731\n",
) -> bytes:
    data = BytesIO()
    with ZipFile(data, "w") as archive:
        archive.writestr("agency.txt", "agency_name,agency_url,agency_timezone\nX,https://x,UTC\n")
        archive.writestr("routes.txt", routes)
        archive.writestr("trips.txt", trips)
        archive.writestr("stops.txt", stops)
        archive.writestr("stop_times.txt", stop_times)
        archive.writestr("calendar.txt", calendar)
    return data.getvalue()


def _context(archive: bytes, days=(DAY,)) -> ArchiveScheduleContext:
    return ArchiveScheduleContext(
        provider_id="fixture_city",
        dataset_version_id=1,
        edition_sha256=sha256(archive).hexdigest(),
        archive_bytes=archive,
        service_dates=days,
        timezone=ZONE,
    )


BUS = _gtfs()
RAIL = _gtfs(
    routes="route_id,route_short_name,route_type\nL1,Line 1,0\n",
    trips="route_id,service_id,trip_id\nL1,s,lrt1\n",
    stop_times=(
        "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
        "lrt1,1,b,09:05:00,09:05:00\nlrt1,2,a,09:15:00,09:15:00\n"
    ),
)


# Declarations and manifests


def test_one_family_may_have_several_named_endpoints(tmp_path):
    declaration = _declare(tmp_path, _split_payload())
    manifest = manifest_from_declaration(declaration)

    assert list(manifest.feeds) == [
        "static_schedule_bus",
        "static_schedule_rail",
        "trip_updates_bus",
        "trip_updates_rail",
        "vehicle_positions",
    ]
    assert manifest.feeds["static_schedule_rail"].feed_kind is FeedKind.STATIC_SCHEDULE
    assert manifest.feeds["trip_updates_bus"].feed_kind is FeedKind.TRIP_UPDATES
    providers = load_providers(tmp_path, env={})
    assert [feed.endpoint_key for feed in providers["fixture_city"].feeds] == list(manifest.feeds)


def test_unnamed_endpoints_keep_their_legacy_keys(tmp_path):
    manifest = manifest_from_declaration(_declare(tmp_path, _payload()))
    assert list(manifest.feeds) == [
        "static_schedule",
        "trip_updates",
        "vehicle_positions",
        "service_alerts",
    ]


@pytest.mark.parametrize(
    "duplicate",
    [
        {"family": "trip_updates", "endpoint": "bus", "url": "https://example.org/again.pb"},
        {"family": "vehicle_positions", "url": "https://example.org/again.pb"},
    ],
)
def test_endpoint_keys_must_be_unique(tmp_path, duplicate):
    payload = _split_payload()
    payload["feeds"].append(duplicate)
    with pytest.raises(DeclarationError, match=r"feeds\[5\]\.endpoint: endpoint key .* is already"):
        _declare(tmp_path, payload)


@pytest.mark.parametrize("name", ["Bus", "-bus", "bus line", ""])
def test_endpoint_names_are_lowercase_slugs(tmp_path, name):
    payload = _split_payload()
    payload["feeds"][0]["endpoint"] = name
    with pytest.raises(DeclarationError, match="endpoint"):
        _declare(tmp_path, payload)


def test_a_schedule_endpoint_is_still_required(tmp_path):
    payload = _split_payload()
    payload["feeds"] = payload["feeds"][2:]
    with pytest.raises(DeclarationError, match="a schedule entry is required"):
        _declare(tmp_path, payload)


# Coverage judged per endpoint


def _poll(endpoint: str | None, at: datetime, header: datetime) -> PollFacts:
    return PollFacts("trip_updates", at, "stored", None, header, "header", 3, True, endpoint)


def test_independent_endpoints_of_one_family_never_hold_each_other_back():
    start = datetime(2026, 6, 1, 14, tzinfo=UTC)
    polls = []
    for step in range(6):
        at = start + timedelta(seconds=30 * step)
        polls.append(_poll("trip_updates_bus", at, at - timedelta(seconds=5)))
        # This endpoint's clock runs behind the other's, but it advances on its own.
        polls.append(_poll("trip_updates_rail", at, at - timedelta(seconds=50)))

    verdicts = judge_polls(
        polls,
        read_source="worker_facts",
        consumed_captures=None,
        service_spans=(),
        source_lag_seconds=0,
    )
    assert [verdict.reason for verdict in verdicts] == [None] * 12

    # Without endpoints the legacy rule is unchanged: one publisher, one history.
    legacy = [replace_endpoint(poll, None) for poll in polls]
    reasons = [
        verdict.reason
        for verdict in judge_polls(
            legacy,
            read_source="worker_facts",
            consumed_captures=None,
            service_spans=(),
            source_lag_seconds=0,
        )
    ]
    assert reasons.count("unusable_not_advanced") == 5


def replace_endpoint(poll: PollFacts, endpoint: str | None) -> PollFacts:
    return PollFacts(
        poll.feed,
        poll.time_utc,
        poll.status,
        poll.capture,
        poll.feed_timestamp_utc,
        poll.feed_timestamp_source,
        poll.entity_count,
        poll.processed,
        endpoint,
    )


def test_covered_intervals_refuses_mixed_endpoints_and_intersect_keeps_common_time():
    at = datetime(2026, 6, 1, 14, tzinfo=UTC)
    with pytest.raises(ValueError, match="single feed endpoint"):
        covered_intervals([_poll("a", at, at), _poll("b", at, at)])

    minute = timedelta(minutes=1)
    first = [
        CoveredInterval(at, at + 10 * minute, 21),
        CoveredInterval(at + 20 * minute, at + 30 * minute, 21),
    ]
    second = [CoveredInterval(at + 5 * minute, at + 25 * minute, 41)]
    assert intersect_intervals([first, second]) == [
        CoveredInterval(at + 5 * minute, at + 10 * minute, 62),
        CoveredInterval(at + 20 * minute, at + 25 * minute, 62),
    ]
    assert intersect_intervals([first]) == first
    assert intersect_intervals([]) == []


def _updates(at: datetime, header: datetime, *entities: tuple[str, str, str]) -> bytes:
    message = FeedMessage()
    message.header.gtfs_realtime_version = "2.0"
    message.header.timestamp = int(header.timestamp())
    for entity_id, trip_id, route_id in entities:
        update = message.entity.add(id=entity_id).trip_update
        update.trip.trip_id = trip_id
        if route_id:
            update.trip.route_id = route_id
        update.trip.start_date = DAY.strftime("%Y%m%d")
        stop = update.stop_time_update.add(stop_sequence=2, stop_id="b")
        stop.arrival.time = int((at + timedelta(minutes=5)).timestamp())
    return message.SerializeToString()


def test_clean_day_family_coverage_is_the_time_every_endpoint_covers():
    schedule = _context(BUS)
    start = datetime(2026, 6, 1, 14, tzinfo=UTC)
    captures = []
    for step in range(41):
        at = start + timedelta(seconds=30 * step)
        payload = _updates(at, at - timedelta(seconds=5), ("e", "t1", "R1"))
        captures.append(DayCapture("trip_updates", "trip_updates_bus", at, f"b{step}", payload))
        if step <= 20:
            lagging = _updates(at, at - timedelta(seconds=50), ("e", "t1", "R1"))
            captures.append(
                DayCapture("trip_updates", "trip_updates_rail", at, f"r{step}", lagging)
            )

    clean = build_clean_day(
        "fixture_city",
        DAY,
        {DAY: schedule},
        captures,
        required_feeds=("trip_updates",),
        feed_endpoints={
            "trip_updates_bus": "trip_updates",
            "trip_updates_rail": "trip_updates",
        },
    )

    # The rail endpoint stopped after ten minutes; its outage is not hidden.
    assert [(c.start_utc, c.end_utc) for c in clean.coverage["trip_updates"]] == [
        (start, start + timedelta(minutes=10))
    ]
    assert {poll.feed for poll in clean.feed_polls} == {"trip_updates_bus", "trip_updates_rail"}


def test_a_declared_endpoint_without_usable_polls_leaves_its_family_uncovered():
    start = datetime(2026, 6, 1, 14, tzinfo=UTC)
    captures = [
        DayCapture(
            "trip_updates",
            "trip_updates_bus",
            start + timedelta(seconds=30 * step),
            str(step),
            _updates(start, start + timedelta(seconds=30 * step - 5), ("e", "t1", "R1")),
        )
        for step in range(10)
    ]
    endpoints = {"trip_updates_bus": "trip_updates", "trip_updates_rail": "trip_updates"}
    clean = build_clean_day(
        "fixture_city",
        DAY,
        {DAY: _context(BUS)},
        captures,
        required_feeds=("trip_updates",),
        feed_endpoints=endpoints,
    )
    assert clean.coverage["trip_updates"] == []
    single = build_clean_day(
        "fixture_city", DAY, {DAY: _context(BUS)}, captures, required_feeds=("trip_updates",)
    )
    assert len(single.coverage["trip_updates"]) == 1


# Descriptor fallbacks


@pytest.mark.parametrize(
    ("entity", "trip_id", "route_id", "seen"),
    [
        ("t1", "", "R1", True),  # trip_id omitted, entity ID is a scheduled trip.
        ("other", "", "R1", False),  # entity ID that is not a scheduled trip.
        ("x", "t1", "1", True),  # bare route short name of exactly one route.
        ("x", "t1", "R9", False),  # an unknown route still disagrees.
        ("x", "t1", "R1", True),
    ],
)
def test_clean_day_resolves_trip_and_route_identity_from_the_schedule(
    entity, trip_id, route_id, seen
):
    start = datetime(2026, 6, 1, 14, tzinfo=UTC)
    capture = DayCapture(
        "trip_updates",
        "trip_updates",
        start,
        "1",
        _updates(start, start - timedelta(seconds=5), (entity, trip_id, route_id)),
    )
    clean = build_clean_day(
        "fixture_city", DAY, {DAY: _context(BUS)}, [capture], required_feeds=("trip_updates",)
    )
    assert (clean.trips["t1"].first_capture is not None) is seen


def test_route_identity_never_overrides_a_direct_match_or_guesses_ambiguity():
    identity = RouteIdentity.from_routes(
        [("1", "9"), ("1-a", "1"), ("2-a", "2"), ("2-b", "2"), ("3-a", "3")]
    )
    assert identity.resolve("1") == "1"
    assert identity.resolve("2") == "2"
    assert identity.resolve("3") == "3-a"
    assert identity.resolve("9") == "1"
    assert identity.resolve("") == ""


# Extended route types


@pytest.mark.parametrize(
    ("value", "base"),
    [
        (3, 3),
        (0, 0),
        (7, 7),
        (11, 11),
        (700, 3),
        (712, 3),
        (109, 2),
        (401, 1),
        (800, 11),
        (900, 0),
        (1000, 4),
        (1300, 6),
        (1700, 1700),
    ],
)
def test_extended_route_types_fold_into_base_types(value, base):
    assert normalize_route_type(value) == base


def test_schedule_readers_publish_base_route_types(tmp_path):
    archive = _gtfs(routes="route_id,route_short_name,route_type\nR1,1,712\n")
    assert dict(_context(archive).route_types) == {"R1": 3}
    path = tmp_path / "e.zip"
    path.write_bytes(archive)
    built = build_days(path, tmp_path / "e.sqlite", declaration_for("stm"), [DAY])
    schedule = built[DAY]
    assert schedule is not None and dict(schedule.route_types) == {"R1": 3}
    schedule.close()


def test_live_schedule_reads_trips_without_block_ids(tmp_path):
    path = tmp_path / "e.zip"
    path.write_bytes(BUS)
    built = build_days(path, tmp_path / "e.sqlite", declaration_for("stm"), [DAY])
    schedule = built[DAY]
    assert schedule is not None and set(schedule.trips) == {"t1"}
    schedule.close()


def test_live_schedule_skips_unstopped_stub_trips_but_rejects_empty_stop_times(
    tmp_path, caplog
):
    import logging

    from transit_ops.providers.schedule import MAX_STUB_TRIP_RATIO

    with_stub = _gtfs(
        trips="route_id,service_id,trip_id,direction_id,trip_headsign\nR1,s,t1,0,East\nR1,s,empty,0,Shuttle\n"
    )
    path = tmp_path / "stub.zip"
    path.write_bytes(with_stub)
    with caplog.at_level(logging.WARNING, logger="transit_ops.live.trip_schedule"):
        built = build_days(path, tmp_path / "stub.sqlite", declaration_for("stm"), [DAY])
    schedule = built[DAY]
    assert schedule is not None and set(schedule.trips) == {"t1"}
    assert any("1 of 2" in record.getMessage() for record in caplog.records)
    schedule.close()

    no_stops = _gtfs(stop_times="trip_id,stop_sequence,stop_id,arrival_time,departure_time\n")
    empty_path = tmp_path / "empty.zip"
    empty_path.write_bytes(no_stops)
    with pytest.raises(ValueError, match="Unsupported or missing scheduled service span"):
        build_days(empty_path, tmp_path / "empty.sqlite", declaration_for("stm"), [DAY])

    caplog.clear()
    valid_count = 18
    stub_count = 2
    assert stub_count / (valid_count + stub_count) > MAX_STUB_TRIP_RATIO
    truncated_trips = (
        "route_id,service_id,trip_id,direction_id,trip_headsign\n"
        + "".join(f"R1,s,t{i},0,East\n" for i in range(valid_count))
        + "".join(f"R1,s,stub{i},0,Shuttle\n" for i in range(stub_count))
    )
    truncated_stops = "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n" + "".join(
        f"t{i},1,a,09:00:00,09:00:00\nt{i},2,b,09:20:00,09:20:00\n" for i in range(valid_count)
    )
    truncated_path = tmp_path / "truncated.zip"
    truncated_path.write_bytes(_gtfs(trips=truncated_trips, stop_times=truncated_stops))
    with caplog.at_level(logging.WARNING, logger="transit_ops.live.trip_schedule"):
        with pytest.raises(ValueError, match="Unsupported or missing scheduled service span"):
            build_days(truncated_path, tmp_path / "truncated.sqlite", declaration_for("stm"), [DAY])
    assert any("2 of 20" in record.getMessage() for record in caplog.records)


# Merged schedule editions


def test_schedule_endpoints_merge_into_one_deterministic_archive():
    merged = merged_schedule_archive([BUS, RAIL])
    assert merged == merged_schedule_archive([BUS, RAIL])
    context = _context(merged)
    assert context.days[DAY].trip_ids == {"t1", "lrt1"}
    assert dict(context.route_types) == {"R1": 3, "L1": 0}
    # Shared stops, calendar and agency appear once.
    with ZipFile(BytesIO(merged)) as archive:
        assert archive.read("stops.txt").decode().count("\na,") == 1
        assert archive.read("calendar.txt").decode().count("\ns,") == 1
        assert archive.read("agency.txt").decode().count("\n") == 2
    assert merged_schedule_archive([BUS]) == BUS


@pytest.mark.parametrize(
    "conflict",
    [
        {"routes": "route_id,route_type\nR1,0\n"},
        {"calendar": CALENDAR_HEADER + "s,1,1,1,1,1,0,0,20260501,20260731\n"},
        {
            "stop_times": "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
            "t1,1,a,09:00:00,09:00:00\nt1,2,b,09:25:00,09:25:00\n"
        },
    ],
)
def test_conflicting_duplicate_ids_refuse_the_merge(conflict):
    with pytest.raises(InvalidScheduleEdition, match="conflicting"):
        merged_schedule_archive([BUS, _gtfs(**conflict)])


def test_agency_contact_url_drift_merges_deterministically_while_identity_conflicts_refuse():
    def with_agency(archive_bytes: bytes, agency_csv: str) -> bytes:
        out = BytesIO()
        with ZipFile(BytesIO(archive_bytes)) as src, ZipFile(out, "w") as dst:
            for info in src.infolist():
                dst.writestr(
                    info.filename,
                    agency_csv if info.filename == "agency.txt" else src.read(info.filename),
                )
        return out.getvalue()

    header = (
        "agency_id,agency_name,agency_url,agency_timezone,"
        "agency_lang,agency_phone,agency_fare_url\n"
    )
    bus_part = with_agency(
        BUS,
        header
        + "A1,Transit Co,http://example.invalid,America/Toronto,en,555-0100,http://example.invalid/old-fares\n",
    )
    rail_part = with_agency(
        RAIL,
        header
        + "A1,Transit Co,https://example.invalid,America/Toronto,en,555-0199,https://example.invalid/fares\n",
    )
    merged = merged_schedule_archive([bus_part, rail_part])
    assert merged == merged_schedule_archive([bus_part, rail_part])
    with ZipFile(BytesIO(merged)) as archive:
        text = archive.read("agency.txt").decode()
        assert text.count("\n") == 2
        assert "http://example.invalid/old-fares" in text

    wrong_tz = with_agency(
        RAIL,
        header
        + "A1,Transit Co,https://example.invalid,America/Vancouver,en,555-0100,https://example.invalid/fares\n",
    )
    with pytest.raises(InvalidScheduleEdition, match="conflicting_agency_ids"):
        merged_schedule_archive([bus_part, wrong_tz])

    wrong_name = with_agency(
        RAIL,
        header
        + "A1,Other Co,https://example.invalid,America/Toronto,en,555-0100,https://example.invalid/fares\n",
    )
    with pytest.raises(InvalidScheduleEdition, match="conflicting_agency_ids"):
        merged_schedule_archive([bus_part, wrong_name])


def _original(root: Path, endpoint: str, observed: datetime, body: bytes) -> None:
    digest = sha256(body).hexdigest()[:12]
    folder = root / "fixture_city" / endpoint / f"ingested_at_utc={observed:%Y-%m-%d}"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / f"{observed:%Y%m%dT%H%M%S%fZ}__{digest}__gtfs.zip").write_bytes(body)


def test_each_schedule_endpoint_contributes_its_newest_edition(tmp_path):
    manifest = manifest_from_declaration(_declare(tmp_path, _split_payload()))
    storage = LocalBronzeStorage("local", tmp_path / "raw")
    raw = tmp_path / "raw"
    _original(raw, "static_schedule_bus", datetime(2026, 5, 20, 8, tzinfo=UTC), BUS)
    _original(raw, "static_schedule_rail", datetime(2026, 5, 22, 8, tzinfo=UTC), RAIL)

    editions = discover_editions(storage, "", manifest)
    # No merged edition before every endpoint has an archive.
    assert sorted(editions) == [date(2026, 5, 22)]
    (edition,) = editions[date(2026, 5, 22)]
    assert [part.key.split("/")[1] for part in edition.parts] == [
        "static_schedule_bus",
        "static_schedule_rail",
    ]

    contexts, ignored = load_contexts(manifest, DAY, editions, storage.read_bytes)
    assert contexts[DAY].days[DAY].trip_ids == {"t1", "lrt1"} and ignored == []
    checksum = contexts[DAY].edition_sha256
    archive = clean_days._schedule_archive(storage, editions, checksum, {}, DAY)
    assert sha256(archive).hexdigest() == checksum


def test_conflicting_endpoint_archives_are_ignored_with_evidence(tmp_path):
    manifest = manifest_from_declaration(_declare(tmp_path, _split_payload()))
    raw = tmp_path / "raw"
    storage = LocalBronzeStorage("local", raw)
    _original(raw, "static_schedule_bus", datetime(2026, 5, 20, 8, tzinfo=UTC), BUS)
    _original(raw, "static_schedule_rail", datetime(2026, 5, 20, 9, tzinfo=UTC), RAIL)
    conflicting = _gtfs(routes="route_id,route_short_name,route_type\nR1,1,0\n")
    _original(raw, "static_schedule_rail", datetime(2026, 5, 25, 9, tzinfo=UTC), conflicting)

    editions = discover_editions(storage, "", manifest)
    contexts, ignored = load_contexts(manifest, DAY, editions, storage.read_bytes)
    assert contexts[DAY].days[DAY].trip_ids == {"t1", "lrt1"}
    assert len(ignored) == 1 and "static_schedule_rail" in ignored[0]["object_key"]


# Calendar-valid edition choice

FUTURE = _gtfs(
    trips="route_id,service_id,trip_id\nR1,s,future1\n",
    stop_times=(
        "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
        "future1,1,a,09:00:00,09:00:00\nfuture1,2,b,09:20:00,09:20:00\n"
    ),
    calendar=CALENDAR_HEADER + "s,1,1,1,1,1,1,1,20260615,20260930\n",
)
EXPIRED = _gtfs(calendar=CALENDAR_HEADER + "s,1,1,1,1,1,1,1,20260101,20260525\n")


@pytest.mark.parametrize(
    ("older", "chosen"), [(BUS, BUS), (EXPIRED, FUTURE)], ids=["older-runs", "none-covers"]
)
def test_an_edition_published_ahead_of_service_gives_way_to_the_running_one(older, chosen):
    files = {"older.zip": older, "future.zip": FUTURE}
    editions = {
        DAY - timedelta(days=20): (Edition("older.zip", sha256(older).hexdigest()),),
        DAY - timedelta(days=2): (Edition("future.zip", sha256(FUTURE).hexdigest()),),
    }
    contexts, _ = load_contexts(declaration_for("stm"), DAY, editions, files.__getitem__)
    assert contexts[DAY].edition_sha256 == sha256(chosen).hexdigest()


def test_live_schedule_skips_a_future_only_edition(tmp_path):
    raw = tmp_path / "raw"
    manifest = declaration_for("stm")
    for observed, body in (
        (datetime(2026, 5, 10, 8, tzinfo=UTC), BUS),
        (datetime(2026, 5, 30, 8, tzinfo=UTC), FUTURE),
    ):
        digest = sha256(body).hexdigest()[:12]
        folder = raw / "stm" / "static_schedule" / f"ingested_at_utc={observed:%Y-%m-%d}"
        folder.mkdir(parents=True, exist_ok=True)
        (folder / f"{observed:%Y%m%dT%H%M%S%fZ}__{digest}__gtfs.zip").write_bytes(body)
    workspace = tmp_path / "work"
    workspace.mkdir()
    with ThreadPoolExecutor(max_workers=1) as executor:
        schedule = LiveTripSchedule(
            manifest, LocalBronzeStorage("local", raw), "", executor, workspace
        )
        try:
            days = schedule._load(DAY)
            today = days[DAY]
            assert today is not None and set(today.trips) == {"t1"}
        finally:
            for item in days.values():
                if item is not None:
                    item.close()
            schedule.close()


# Live playback


NOW = datetime(2026, 11, 23, 0, 0, 5, tzinfo=UTC)


def _live_capture(root: Path, endpoint: str, body: bytes, captured: datetime) -> None:
    name = f"{captured:%Y%m%dT%H%M%S%fZ}__{sha256(body).hexdigest()[:12]}__{endpoint}.pb"
    path = root / "stm" / endpoint / f"captured_at_utc={captured:%Y-%m-%d}" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(body)


def _vehicles(vehicle: str) -> bytes:
    message = FeedMessage()
    message.header.gtfs_realtime_version = "2.0"
    message.header.timestamp = int(NOW.timestamp()) - 40
    entity = message.entity.add(id=vehicle)
    entity.vehicle.vehicle.id = vehicle
    entity.vehicle.position.latitude = 45.5
    entity.vehicle.position.longitude = -73.6
    return message.SerializeToString()


@pytest.mark.parametrize("spool", [False, True])
def test_live_playback_falls_back_past_a_corrupt_capture(tmp_path, spool):
    root = tmp_path / ("spool" if spool else "raw")
    valid = NOW - timedelta(seconds=30)
    _live_capture(root, "vehicle_positions", _vehicles("good"), valid)
    _live_capture(root, "vehicle_positions", _vehicles("cut")[:-7], NOW - timedelta(seconds=5))
    raw = LocalBronzeStorage("local", tmp_path / "raw")
    publisher = LivePublisher(declaration_for("stm"), raw, raw_spool=root if spool else None)

    snapshot = publisher.poll(NOW)

    feed = snapshot.feeds["vehicle_positions"]
    assert feed.captured_at == valid.isoformat() and feed.read_failed is False
    assert [row.vehicle_id for row in snapshot.vehicle_positions or ()] == ["good"]


def test_live_playback_reads_every_endpoint_of_a_family(tmp_path):
    manifest = declaration_for("stm")
    vehicles = manifest.feeds["vehicle_positions"]
    split = {
        **manifest.feeds,
        "vehicle_positions_rail": vehicles.model_copy(
            update={"endpoint_key": "vehicle_positions_rail"}
        ),
    }
    manifest = manifest.model_copy(update={"feeds": split})
    _live_capture(tmp_path, "vehicle_positions", _vehicles("bus"), NOW - timedelta(seconds=10))
    _live_capture(tmp_path, "vehicle_positions_rail", _vehicles("rail"), NOW - timedelta(seconds=8))

    snapshot = LivePublisher(manifest, LocalBronzeStorage("local", tmp_path)).poll(NOW)

    assert sorted(row.vehicle_id or "" for row in snapshot.vehicle_positions or ()) == [
        "bus",
        "rail",
    ]
    assert snapshot.feeds["vehicle_positions_rail"].family == "vehicle_positions"


def test_live_playback_completes_trip_and_route_identity(tmp_path):
    message = FeedMessage()
    message.header.gtfs_realtime_version = "2.0"
    message.header.timestamp = int(NOW.timestamp()) - 10
    update = message.entity.add(id="t1").trip_update
    update.trip.route_id = "1"
    update.stop_time_update.add(stop_sequence=1).arrival.time = int(NOW.timestamp()) + 60
    unknown = message.entity.add(id="not-scheduled").trip_update
    unknown.trip.route_id = "1"
    _live_capture(tmp_path, "trip_updates", message.SerializeToString(), NOW)
    publisher = LivePublisher(declaration_for("stm"), LocalBronzeStorage("local", tmp_path))
    today = NOW.date()
    publisher.use_schedule(
        {
            today: DaySchedule(
                tmp_path / "unused.sqlite",
                {"t1": TripSpan("t1", "R1", 0, 600, 0, None)},
                route_types={"R1": 3},
                route_identity=RouteIdentity.from_routes([("R1", "1")]),
            )
        },
        today,
    )

    snapshot = publisher.poll(NOW)

    assert [(row.trip_id, row.route_id) for row in snapshot.trip_updates or ()] == [("t1", "R1")]
