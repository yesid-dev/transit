"""Split-mode endpoints, live schedule order, edition choice and adapter edge cases."""

import json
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

from transit_ops.capture_coverage import PollFacts, judge_polls, union_intervals
from transit_ops.capture_coverage.rules import CoveredInterval
from transit_ops.clean_day import build_clean_day
from transit_ops.clean_day_inputs import (
    Edition,
    clean_from_inputs,
    declaration_for,
    load_contexts,
)
from transit_ops.clean_day_realtime import DayCapture
from transit_ops.clean_days import discover_editions
from transit_ops.core.models import ProviderManifest
from transit_ops.gtfs.rt_identity import RouteIdentity
from transit_ops.gtfs.types import normalize_route_type
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.live.models import FeedStatus
from transit_ops.live.playback import (
    LivePublisher,
    _active_trip_feed,
    _captured_by_feed,
    combined_feed,
    idle_endpoints,
)
from transit_ops.live.silent_trips import feed_is_fresh
from transit_ops.live.trip_schedule import LiveTripSchedule, _calendar
from transit_ops.providers.alert_record import AlertIdentityInputs, AlertRecord, InformedEntity
from transit_ops.providers.compat import manifest_from_declaration
from transit_ops.providers.declaration import DeclarationError, load_declaration
from transit_ops.providers.schedule import InvalidScheduleEdition
from transit_ops.providers.schedule_archive import ArchiveScheduleContext
from transit_ops.providers.schedule_merge import merged_schedule_archive
from transit_ops.raw_capture import CaptureError, CaptureRunner, _source

FIXTURE = Path(__file__).parent / "fixtures/providers/fixture_city.yaml"
WINNIPEG = ZoneInfo("America/Winnipeg")
DAY = date(2026, 6, 1)
HEADER = "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
STOPS = "stop_id,stop_name,stop_lat,stop_lon\na,A,49.9,-97.1\nb,B,49.91,-97.11\n"


def _gtfs(
    routes: str,
    trips: str,
    stop_times: str,
    calendar: str = HEADER + "s,1,1,1,1,1,1,1,20260501,20260731\n",
    extra: dict[str, bytes] | None = None,
) -> bytes:
    data = BytesIO()
    with ZipFile(data, "w") as archive:
        archive.writestr("routes.txt", routes)
        archive.writestr("trips.txt", trips)
        archive.writestr("stops.txt", STOPS)
        archive.writestr("stop_times.txt", stop_times)
        archive.writestr("calendar.txt", calendar)
        for name, body in (extra or {}).items():
            archive.writestr(name, body)
    return data.getvalue()


def _times(trip: str, first: str, last: str) -> str:
    return f"{trip},1,a,{first},{first}\n{trip},2,b,{last},{last}\n"


def _context(archive: bytes, days=(DAY,), zone=WINNIPEG) -> ArchiveScheduleContext:
    return ArchiveScheduleContext(
        provider_id="fixture_city",
        dataset_version_id=1,
        edition_sha256=sha256(archive).hexdigest(),
        archive_bytes=archive,
        service_dates=days,
        timezone=zone,
    )


def _declare(tmp_path: Path, feeds: list[dict]) -> ProviderManifest:
    payload = yaml.safe_load(FIXTURE.read_text(encoding="utf-8"))
    payload["feeds"] = feeds
    path = tmp_path / "fixture_city.yaml"
    path.write_text(yaml.safe_dump(payload), encoding="utf-8")
    return manifest_from_declaration(load_declaration(path))


# A city whose buses run all night and whose metro closes overnight.
NIGHT_CITY = _gtfs(
    "route_id,route_short_name,route_type\nB,10,3\nM,1,1\n",
    "route_id,service_id,trip_id\nB,s,bus_night\nM,s,metro_day\n",
    "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
    + _times("bus_night", "26:00:00", "26:30:00")
    + _times("metro_day", "10:00:00", "12:00:00"),
)
# Local midnight of DAY is 05:00 UTC.
METRO_FIRST = datetime(2026, 6, 1, 15, tzinfo=UTC)
METRO_LAST = datetime(2026, 6, 1, 17, tzinfo=UTC)


def _updates(at: datetime, trip_id: str) -> bytes:
    message = FeedMessage()
    message.header.gtfs_realtime_version = "2.0"
    message.header.timestamp = int((at - timedelta(seconds=5)).timestamp())
    update = message.entity.add(id=trip_id).trip_update
    update.trip.trip_id = trip_id
    update.trip.start_date = DAY.strftime("%Y%m%d")
    return message.SerializeToString()


def _polls(endpoint: str, trip: str, start: datetime, end: datetime) -> list[DayCapture]:
    captures = []
    at = start
    while at <= end:
        captures.append(
            DayCapture("trip_updates", endpoint, at, at.isoformat(), _updates(at, trip))
        )
        at += timedelta(seconds=30)
    return captures


def _night_city_captures() -> list[DayCapture]:
    bus = _polls(
        "trip_updates_bus",
        "bus_night",
        METRO_FIRST - timedelta(hours=1),
        METRO_LAST + timedelta(hours=1),
    )
    night = datetime(2026, 6, 2, 6, 30, tzinfo=UTC)
    bus += _polls("trip_updates_bus", "bus_night", night, night + timedelta(minutes=70))
    # The metro endpoint stops publishing at 15:30 UTC, in the middle of its service.
    metro = _polls(
        "trip_updates_metro",
        "metro_day",
        METRO_FIRST - timedelta(hours=1),
        METRO_FIRST + timedelta(minutes=30),
    )
    return sorted(bus + metro, key=lambda capture: (capture.captured_at_utc, capture.feed))


ENDPOINTS = {"trip_updates_bus": "trip_updates", "trip_updates_metro": "trip_updates"}


def _night_city(route_types) -> list[tuple[datetime, datetime]]:
    clean = build_clean_day(
        "fixture_city",
        DAY,
        {DAY: _context(NIGHT_CITY)},
        _night_city_captures(),
        required_feeds=("trip_updates",),
        feed_endpoints=ENDPOINTS,
        endpoint_route_types=route_types,
    )
    return [(c.start_utc, c.end_utc) for c in clean.coverage["trip_updates"]]


def test_a_closed_mode_does_not_uncover_the_night_service_of_another():
    covered = _night_city({"trip_updates_metro": frozenset({1})})
    night = datetime(2026, 6, 2, 6, 30, tzinfo=UTC)
    assert (night, night + timedelta(minutes=70)) in covered
    # The metro outage during its own service still leaves the family uncovered.
    assert (METRO_FIRST - timedelta(hours=1), METRO_FIRST + timedelta(minutes=30)) in covered
    assert not any(
        start < METRO_LAST - timedelta(minutes=1) and end > METRO_FIRST + timedelta(minutes=31)
        for start, end in covered
    )
    assert (METRO_LAST, METRO_LAST + timedelta(hours=1)) in covered

    # Without declared modes every endpoint constrains the family all day.
    assert _night_city(None) == [
        (METRO_FIRST - timedelta(hours=1), METRO_FIRST + timedelta(minutes=30))
    ]


def test_the_day_receipt_names_split_endpoints_and_their_idle_times(tmp_path):
    manifest = _declare(
        tmp_path,
        [
            {"family": "schedule", "url": "https://example.org/gtfs.zip"},
            {"family": "trip_updates", "endpoint": "bus", "url": "https://example.org/b.pb"},
            {
                "family": "trip_updates",
                "endpoint": "metro",
                "url": "https://example.org/m.pb",
                "route_types": [1],
            },
        ],
    )
    assert manifest.feeds["trip_updates_metro"].route_types == (1,)
    clean = clean_from_inputs(manifest, DAY, {DAY: _context(NIGHT_CITY)}, _night_city_captures())
    declared = clean.scorecard_declaration or {}
    assert declared["feed_endpoints"] == {"trip_updates": sorted(ENDPOINTS)}
    idle = declared["endpoint_idle"]
    assert list(idle) == ["trip_updates_metro"]
    assert [datetime.fromisoformat(end) for _, end in idle["trip_updates_metro"]][0] == (
        METRO_FIRST - timedelta(minutes=5)
    )


def test_single_endpoint_receipts_are_unchanged(tmp_path):
    manifest = _declare(
        tmp_path,
        [
            {"family": "schedule", "url": "https://example.org/gtfs.zip"},
            {"family": "trip_updates", "url": "https://example.org/t.pb"},
        ],
    )
    captures = [
        DayCapture("trip_updates", "trip_updates", c.captured_at_utc, c.attempt_id, c.payload)
        for c in _polls("x", "bus_night", METRO_FIRST, METRO_FIRST + timedelta(minutes=5))
    ]
    clean = clean_from_inputs(manifest, DAY, {DAY: _context(NIGHT_CITY)}, captures)
    assert set(clean.scorecard_declaration or {}) == {
        "timezone",
        "live_source_lag_seconds",
        "feeds",
        "unpublished_vehicle_fields",
    }


def test_empty_polls_outside_an_endpoints_own_service_are_usable():
    at = METRO_FIRST - timedelta(hours=3)
    polls = [
        PollFacts(
            "trip_updates",
            at + timedelta(seconds=30 * step),
            "stored",
            None,
            at + timedelta(seconds=30 * step - 5),
            "header",
            0,
            True,
            "metro",
        )
        for step in range(3)
    ]
    window = [(at - timedelta(hours=1), METRO_LAST + timedelta(hours=1))]
    kwargs = dict(read_source="worker_facts", consumed_captures=None, source_lag_seconds=0)
    assert {v.reason for v in judge_polls(polls, service_spans=window, **kwargs)} == {
        "unusable_empty"
    }
    own = {("trip_updates", "metro"): [(METRO_FIRST, METRO_LAST)]}
    assert {
        v.reason for v in judge_polls(polls, service_spans=window, endpoint_spans=own, **kwargs)
    } == {None}


def test_union_joins_close_intervals_only():
    at = METRO_FIRST
    joined = union_intervals(
        [
            CoveredInterval(at, at + timedelta(minutes=5), 3),
            CoveredInterval(at + timedelta(minutes=6), at + timedelta(minutes=9), 2),
            CoveredInterval(at + timedelta(minutes=20), at + timedelta(minutes=25), 1),
        ],
        max_gap_seconds=120,
    )
    assert joined == [
        CoveredInterval(at, at + timedelta(minutes=9), 5),
        CoveredInterval(at + timedelta(minutes=20), at + timedelta(minutes=25), 1),
    ]


@pytest.mark.parametrize(
    "feed",
    [
        {"family": "alerts", "route_types": [1]},
        {"family": "trip_updates", "route_types": []},
        {"family": "trip_updates", "route_types": [1, 1]},
    ],
)
def test_route_types_are_refused_where_they_mean_nothing(tmp_path, feed):
    feed = {"url": "https://example.org/x.pb", **feed}
    with pytest.raises(DeclarationError, match="route_types"):
        _declare(tmp_path, [{"family": "schedule", "url": "https://example.org/g.zip"}, feed])


# Live publication: schedule first, every endpoint of a family


def _status(captured: str | None, *, failed: bool = False, source: str | None = None):
    return FeedStatus("trip_updates", captured, source or captured, 60, 0, failed, 30, 10)


@pytest.mark.parametrize(
    ("first", "second", "captured", "failed"),
    [
        (_status(None, failed=True), _status("2026-11-23T00:00:00+00:00"), None, True),
        (_status("2026-11-23T00:00:00+00:00"), _status(None, failed=True), None, True),
        (
            _status("2026-11-23T00:00:00+00:00"),
            _status("2026-11-22T23:59:40+00:00"),
            "2026-11-22T23:59:40+00:00",
            False,
        ),
    ],
)
def test_a_family_is_as_fresh_as_its_stalest_endpoint(first, second, captured, failed):
    combined = combined_feed({"trip_updates_a": first, "trip_updates_b": second}, "trip_updates")
    assert combined is not None
    assert (combined.captured_at, combined.read_failed) == (captured, failed)
    assert combined_feed({"only": first}, "trip_updates") is first
    assert combined_feed({}, "trip_updates") is None


def test_capture_times_are_keyed_by_endpoint_only_for_split_families():
    feeds = {
        "trip_updates_a": _status("2026-11-23T00:00:00+00:00"),
        "trip_updates_b": _status("2026-11-23T00:00:01+00:00"),
        "vehicle_positions": FeedStatus("vehicle_positions", "x", "x", 60, 0, False),
    }
    assert _captured_by_feed(feeds) == {
        "trip_updates_a": "2026-11-23T00:00:00+00:00",
        "trip_updates_b": "2026-11-23T00:00:01+00:00",
        "vehicle_positions": "x",
    }


LIVE_NOW = datetime(2026, 11, 23, 0, 0, 5, tzinfo=UTC)


def _live_city(root: Path) -> LivePublisher:
    schedule = _gtfs(
        "route_id,route_short_name,route_type\nR1,1,3\n",
        "route_id,service_id,trip_id\nR1,s,t1\n",
        "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
        + _times("t1", "18:30:00", "19:30:00"),
        HEADER + "s,1,1,1,1,1,1,1,20261101,20261231\n",
    )
    observed = datetime(2026, 11, 1, 8, tzinfo=UTC)
    folder = root / "stm" / "static_schedule" / f"ingested_at_utc={observed:%Y-%m-%d}"
    folder.mkdir(parents=True)
    name = f"{observed:%Y%m%dT%H%M%S%fZ}__{sha256(schedule).hexdigest()[:12]}__gtfs.zip"
    (folder / name).write_bytes(schedule)
    message = FeedMessage()
    message.header.gtfs_realtime_version = "2.0"
    message.header.timestamp = int(LIVE_NOW.timestamp()) - 10
    update = message.entity.add(id="t1").trip_update
    update.trip.route_id = "1"
    update.stop_time_update.add(stop_sequence=2).arrival.time = int(LIVE_NOW.timestamp()) + 60
    body = message.SerializeToString()
    capture = root / "stm" / "trip_updates" / "captured_at_utc=2026-11-23"
    capture.mkdir(parents=True)
    (capture / f"20261123T000000000000Z__{sha256(body).hexdigest()[:12]}__x.pb").write_bytes(body)
    return LivePublisher(
        declaration_for("stm"), LocalBronzeStorage("local", root), clock=lambda: LIVE_NOW
    )


def test_inspect_delays_reads_captures_with_the_schedule_already_loaded(tmp_path):
    publisher = _live_city(tmp_path / "raw")
    report = publisher.inspect_delays(LIVE_NOW)
    rows = publisher.captures["trip_updates"].rows
    assert [(row.trip_id, row.route_id) for row in rows] == [("t1", "R1")]
    assert report["captured_at"]["trip_updates"] == "2026-11-23T00:00:00+00:00"


def test_one_publication_reads_captures_with_the_schedule_already_loaded(tmp_path):
    publisher = _live_city(tmp_path / "raw")
    publisher.run(LocalBronzeStorage("local", tmp_path / "out"), "", once=True)
    rows = publisher.captures["trip_updates"].rows
    assert [(row.trip_id, row.route_id) for row in rows] == [("t1", "R1")]


def _vehicle_capture(root: Path, body: bytes, captured: datetime) -> None:
    name = f"{captured:%Y%m%dT%H%M%S%fZ}__{sha256(body).hexdigest()[:12]}__x.pb"
    path = root / "stm" / "vehicle_positions" / f"captured_at_utc={captured:%Y-%m-%d}" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(body)


def _vehicles() -> bytes:
    message = FeedMessage()
    message.header.gtfs_realtime_version = "2.0"
    message.header.timestamp = int(LIVE_NOW.timestamp()) - 40
    entity = message.entity.add(id="v")
    entity.vehicle.vehicle.id = "v"
    entity.vehicle.position.latitude = 45.5
    entity.vehicle.position.longitude = -73.6
    return message.SerializeToString()


def test_a_newer_corrupt_capture_leaves_the_loaded_one_healthy(tmp_path):
    valid = LIVE_NOW - timedelta(seconds=30)
    _vehicle_capture(tmp_path, _vehicles(), valid)
    publisher = LivePublisher(declaration_for("stm"), LocalBronzeStorage("local", tmp_path))
    assert publisher.poll(LIVE_NOW).feeds["vehicle_positions"].captured_at == valid.isoformat()

    later = LIVE_NOW + timedelta(seconds=25)
    _vehicle_capture(tmp_path, _vehicles()[:-7], later - timedelta(seconds=2))
    feed = publisher.poll(later).feeds["vehicle_positions"]
    assert (feed.captured_at, feed.read_failed) == (valid.isoformat(), False)


def test_a_feed_with_only_corrupt_captures_still_fails(tmp_path):
    _vehicle_capture(tmp_path, _vehicles()[:-7], LIVE_NOW - timedelta(seconds=2))
    publisher = LivePublisher(declaration_for("stm"), LocalBronzeStorage("local", tmp_path))
    feed = publisher.poll(LIVE_NOW).feeds["vehicle_positions"]
    assert (feed.captured_at, feed.read_failed) == (None, True)


# Edition choice


def test_live_calendar_coverage_ignores_removed_dates_and_empty_calendars():
    data = _gtfs(
        "route_id,route_type\nR,3\n",
        "route_id,service_id,trip_id\nR,s,t\n",
        "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
        + _times("t", "09:00:00", "09:10:00"),
        HEADER + "s,1,1,1,1,1,1,1,20260501,20260531\n",
        {"calendar_dates.txt": b"service_id,date,exception_type\ns,20260715,2\ns,20260410,1\n"},
    )
    with ZipFile(BytesIO(data)) as archive:
        assert _calendar(archive).coverage == (date(2026, 4, 10), date(2026, 5, 31))
    empty = BytesIO()
    with ZipFile(BytesIO(data)) as source, ZipFile(empty, "w") as target:
        for name in source.namelist():
            if name == "calendar.txt":
                target.writestr(name, HEADER)
            elif name == "calendar_dates.txt":
                target.writestr(name, "service_id,date,exception_type\n")
            else:
                target.writestr(name, source.read(name))
    with ZipFile(BytesIO(empty.getvalue())) as archive:
        calendar = _calendar(archive)
        assert calendar.coverage is None and calendar.on(DAY) is None


def _edition(calendar_from: str, calendar_to: str, trip: str) -> bytes:
    return _gtfs(
        "route_id,route_type\nR,3\n",
        f"route_id,service_id,trip_id\nR,s,{trip}\n",
        "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
        + _times(trip, "09:00:00", "09:10:00"),
        HEADER + f"s,1,1,1,1,1,1,1,{calendar_from},{calendar_to}\n",
    )


RUNNING = _edition("20260501", "20260731", "running")
EXPIRED = _edition("20260101", "20260520", "expired")
FUTURE = _edition("20260615", "20260930", "future")


def test_an_expired_edition_between_does_not_stop_the_search():
    files = {"running": RUNNING, "expired": EXPIRED, "future": FUTURE}
    editions = {
        DAY - timedelta(days=60): (Edition("running", sha256(RUNNING).hexdigest()),),
        DAY - timedelta(days=20): (Edition("expired", sha256(EXPIRED).hexdigest()),),
        DAY - timedelta(days=2): (Edition("future", sha256(FUTURE).hexdigest()),),
    }
    contexts, _ = load_contexts(declaration_for("stm"), DAY, editions, files.__getitem__)
    assert contexts[DAY].days[DAY].trip_ids == {"running"}


def test_load_contexts_retains_only_selected_editions_and_parses_each_once(monkeypatch):
    import gc
    import weakref

    import transit_ops.clean_day_inputs as inputs_mod

    parsed_digests: list[str] = []
    real_init = ArchiveScheduleContext.__init__

    def counting_init(self, **kwargs):
        parsed_digests.append(kwargs["edition_sha256"])
        return real_init(self, **kwargs)

    monkeypatch.setattr(inputs_mod.ArchiveScheduleContext, "__init__", counting_init)

    rollover_old = _edition("20260501", "20260601", "old_run")
    rollover_new = _edition("20260602", "20260731", "new_run")
    files = {
        "expired": EXPIRED,
        "old": rollover_old,
        "new": rollover_new,
        "future": FUTURE,
    }
    ed_expired = Edition("expired", sha256(EXPIRED).hexdigest())
    ed_old = Edition("old", sha256(rollover_old).hexdigest())
    ed_new = Edition("new", sha256(rollover_new).hexdigest())
    ed_future = Edition("future", sha256(FUTURE).hexdigest())
    editions = {
        DAY - timedelta(days=60): (ed_expired,),
        DAY - timedelta(days=30): (ed_old,),
        DAY - timedelta(days=3): (ed_new,),
        DAY - timedelta(days=1): (ed_future,),
    }
    cache: dict[Edition, ArchiveScheduleContext | None] = {}
    archive_cache: dict[str, bytes] = {}
    span_cache: dict[Edition, tuple[date, date] | None] = {}

    # On DAY (2026-06-01): DAY and DAY-1 use ed_old; DAY+1 uses ed_new.
    # Neither ed_expired nor ed_future should be parsed or retained.
    selected, _ = load_contexts(
        declaration_for("stm"),
        DAY,
        editions,
        files.__getitem__,
        cache=cache,
        archive_cache=archive_cache,
        span_cache=span_cache,
    )
    assert selected[DAY].days[DAY].trip_ids == {"old_run"}
    assert selected[DAY - timedelta(days=1)].days[DAY - timedelta(days=1)].trip_ids == {"old_run"}
    assert selected[DAY + timedelta(days=1)].days[DAY + timedelta(days=1)].trip_ids == {"new_run"}
    assert selected[DAY] is selected[DAY - timedelta(days=1)]
    assert set(cache) == {ed_old, ed_new}
    assert set(archive_cache) == {ed_old.sha256, ed_new.sha256}
    assert parsed_digests == [ed_old.sha256, ed_new.sha256]

    old_ref = weakref.ref(selected[DAY])
    del selected

    # Two days later (2026-06-03): all three days use ed_new. ed_old is evicted
    # from cache and archive_cache, and ed_new is reused without re-parsing.
    parsed_digests.clear()
    later, _ = load_contexts(
        declaration_for("stm"),
        DAY + timedelta(days=2),
        editions,
        files.__getitem__,
        cache=cache,
        archive_cache=archive_cache,
        span_cache=span_cache,
    )
    assert set(cache) == {ed_new}
    assert set(archive_cache) == {ed_new.sha256}
    assert parsed_digests == []
    assert later[DAY + timedelta(days=2)].days[DAY + timedelta(days=2)].trip_ids == {"new_run"}
    gc.collect()
    assert old_ref() is None


def _original(root: Path, city: str, endpoint: str, observed: datetime, body: bytes) -> None:
    folder = root / city / endpoint / f"ingested_at_utc={observed:%Y-%m-%d}"
    folder.mkdir(parents=True, exist_ok=True)
    name = f"{observed:%Y%m%dT%H%M%S%fZ}__{sha256(body).hexdigest()[:12]}__gtfs.zip"
    (folder / name).write_bytes(body)


def test_live_schedule_looks_past_an_expired_edition_between(tmp_path):
    raw = tmp_path / "raw"
    for observed, body in (
        (datetime(2026, 4, 1, 8, tzinfo=UTC), RUNNING),
        (datetime(2026, 5, 10, 8, tzinfo=UTC), EXPIRED),
        (datetime(2026, 5, 30, 8, tzinfo=UTC), FUTURE),
    ):
        _original(raw, "stm", "static_schedule", observed, body)
    workspace = tmp_path / "work"
    workspace.mkdir()
    with ThreadPoolExecutor(max_workers=1) as executor:
        schedule = LiveTripSchedule(
            declaration_for("stm"), LocalBronzeStorage("local", raw), "", executor, workspace
        )
        days = schedule._load(DAY)
        try:
            assert days[DAY] is not None and set(days[DAY].trips) == {"running"}
        finally:
            for item in days.values():
                if item is not None:
                    item.close()
            schedule.close()


def test_each_schedule_endpoint_chooses_its_own_edition_in_force(tmp_path):
    manifest = _declare(
        tmp_path,
        [
            {"family": "schedule", "endpoint": "bus", "url": "https://example.org/b.zip"},
            {"family": "schedule", "endpoint": "rail", "url": "https://example.org/r.zip"},
        ],
    )
    raw = tmp_path / "raw"
    rail = _gtfs(
        "route_id,route_type\nL,0\n",
        "route_id,service_id,trip_id\nL,s,rail\n",
        "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
        + _times("rail", "09:00:00", "09:10:00"),
    )
    _original(
        raw, "fixture_city", "static_schedule_bus", datetime(2026, 5, 1, 8, tzinfo=UTC), RUNNING
    )
    _original(
        raw, "fixture_city", "static_schedule_bus", datetime(2026, 5, 30, 8, tzinfo=UTC), FUTURE
    )
    _original(
        raw, "fixture_city", "static_schedule_rail", datetime(2026, 5, 1, 9, tzinfo=UTC), rail
    )
    storage = LocalBronzeStorage("local", raw)

    editions = discover_editions(storage, "", manifest)
    contexts, _ = load_contexts(manifest, DAY, editions, storage.read_bytes)
    # The bus endpoint's archive published ahead of its service gives way to the
    # running one, although the rail endpoint's calendar covers the date.
    assert contexts[DAY].days[DAY].trip_ids == {"running", "rail"}


# Routes by service day, and in alerts


def test_route_short_names_resolve_against_the_trips_own_service_day():
    before = _gtfs(
        "route_id,route_short_name,route_type\n1-v1,1,3\n",
        "route_id,service_id,trip_id\n1-v1,s,old\n",
        "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
        + _times("old", "09:00:00", "09:20:00"),
    )
    after = _gtfs(
        "route_id,route_short_name,route_type\n1-v2,1,3\n",
        "route_id,service_id,trip_id\n1-v2,s,t1\n",
        "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
        + _times("t1", "09:00:00", "09:20:00"),
    )
    previous = DAY - timedelta(days=1)
    start = datetime(2026, 6, 1, 14, tzinfo=UTC)
    message = FeedMessage()
    message.header.gtfs_realtime_version = "2.0"
    message.header.timestamp = int(start.timestamp()) - 5
    update = message.entity.add(id="e").trip_update
    update.trip.trip_id = "t1"
    update.trip.route_id = "1"
    update.trip.start_date = DAY.strftime("%Y%m%d")
    update.stop_time_update.add(stop_sequence=2, stop_id="b").arrival.time = int(start.timestamp())
    capture = DayCapture("trip_updates", "trip_updates", start, "1", message.SerializeToString())
    clean = build_clean_day(
        "fixture_city",
        DAY,
        {previous: _context(before, (previous,)), DAY: _context(after)},
        [capture],
        required_feeds=("trip_updates",),
    )
    assert clean.trips["t1"].first_capture is not None


def _alert(route_id: str) -> AlertRecord:
    entity = InformedEntity(None, route_id, None, None, None, None, {})
    identity = AlertIdentityInputs(**{key: None for key in AlertIdentityInputs.__annotations__})
    return AlertRecord(
        0, "a", {}, {}, {}, None, None, None, None, None, (), (entity,), None, None, identity, {}
    )


def test_alert_route_short_names_name_their_route():
    identity = RouteIdentity.from_routes([("1-v2", "1"), ("2", None)])
    resolved = identity.resolve_alerts([_alert("1"), _alert("2"), _alert("9")])
    assert [record.informed_entities[0].route_id for record in resolved] == ["1-v2", "2", "9"]


def test_live_alerts_carry_resolved_routes(tmp_path):
    manifest = declaration_for("sto")
    endpoint = next(key for key, feed in manifest.feeds.items() if key == "service_alerts")
    message = FeedMessage()
    message.header.gtfs_realtime_version = "2.0"
    message.header.timestamp = int(LIVE_NOW.timestamp()) - 10
    alert = message.entity.add(id="a1").alert
    alert.informed_entity.add(route_id="1")
    alert.header_text.translation.add(text="Detour", language="en")
    body = message.SerializeToString()
    folder = tmp_path / "sto" / endpoint / "captured_at_utc=2026-11-23"
    folder.mkdir(parents=True)
    (folder / f"20261123T000000000000Z__{sha256(body).hexdigest()[:12]}__x.pb").write_bytes(body)
    publisher = LivePublisher(manifest, LocalBronzeStorage("local", tmp_path))
    publisher._route_identity = RouteIdentity.from_routes([("1-v2", "1")])
    alerts = publisher.poll(LIVE_NOW).alerts or ()
    assert [row["routes"] for row in alerts] == [["1-v2"]]


# Adapter edge cases


def test_negative_route_types_are_refused():
    with pytest.raises(ValueError, match="negative"):
        normalize_route_type(-1)


def test_merge_copies_binary_and_unreadable_extra_members():
    bus = _gtfs(
        "route_id,route_type\nR,3\n",
        "route_id,service_id,trip_id\nR,s,t\n",
        "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
        + _times("t", "09:00:00", "09:10:00"),
        extra={"logo.png": b"\x89PNG\x00\xff", "notes.txt": b"\xff\xfe not utf-8"},
    )
    rail = _gtfs(
        "route_id,route_type\nL,0\n",
        "route_id,service_id,trip_id\nL,s,r\n",
        "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
        + _times("r", "09:00:00", "09:10:00"),
    )
    merged = merged_schedule_archive([bus, rail])
    assert merged == merged_schedule_archive([bus, rail])
    with ZipFile(BytesIO(merged)) as archive:
        assert archive.read("logo.png") == b"\x89PNG\x00\xff"
        assert archive.read("notes.txt") == b"\xff\xfe not utf-8"
        assert {info.compress_type for info in archive.infolist()} == {8}
    assert _context(merged).days[DAY].trip_ids == {"t", "r"}


def test_merge_refuses_parts_that_expand_too_far(monkeypatch):
    from transit_ops.providers import schedule_merge

    monkeypatch.setattr(schedule_merge, "MAX_MERGED_UNCOMPRESSED_BYTES", 100)
    with pytest.raises(InvalidScheduleEdition, match="oversized"):
        merged_schedule_archive([RUNNING, FUTURE])


def test_a_single_feed_check_keeps_other_endpoints_static_state(tmp_path):
    manifest = declaration_for("sto")
    state = tmp_path / "static.json"
    other = {"sha256": "a" * 64, "key": "sto/static_schedule_rail/x.zip", "etag": '"e"'}
    state.write_text(
        json.dumps({"provider": "sto", "feeds": {"static_schedule_rail": other}}), encoding="utf-8"
    )
    runner = CaptureRunner(
        manifest,
        LocalBronzeStorage("local", tmp_path / "raw"),
        static_state=state,
        endpoints=frozenset({"static_schedule"}),
        once=True,
    )
    runner.polls[0].sha256 = "b" * 64
    runner._save_static_state()
    saved = json.loads(state.read_text(encoding="utf-8"))["feeds"]
    assert saved["static_schedule_rail"] == other
    assert saved["static_schedule"]["sha256"] == "b" * 64


@pytest.mark.parametrize("allow", [False, True])
def test_http_feeds_need_an_explicit_declaration(tmp_path, allow, monkeypatch):
    feed = {"family": "trip_updates", "url": "http://example.org/t.pb"}
    schedule = {"family": "schedule", "url": "https://example.org/g.zip"}
    if not allow:
        with pytest.raises(DeclarationError, match="must use https unless allow_http"):
            _declare(tmp_path, [schedule, feed])
        return
    manifest = _declare(tmp_path, [schedule, {**feed, "allow_http": True}])
    assert _source(manifest.feeds["trip_updates"]) == "http://example.org/t.pb"
    refused = manifest.feeds["trip_updates"].model_copy(update={"allow_http": False})
    with pytest.raises(CaptureError, match="HTTPS"):
        _source(refused)
    with pytest.raises(DeclarationError, match="cannot be combined with auth"):
        _declare(
            tmp_path,
            [
                schedule,
                {
                    **feed,
                    "allow_http": True,
                    "auth": {"header": "X-Api-Key", "secret_env": "EXAMPLE_KEY"},
                },
            ],
        )


def test_combined_feed_respects_mixed_cadence_expiry_and_idle_filtering():
    now = datetime(2026, 11, 23, 12, 0, 0, tzinfo=UTC)
    bus = FeedStatus(
        "trip_updates",
        (now - timedelta(seconds=10)).isoformat(),
        (now - timedelta(seconds=15)).isoformat(),
        60,
        0,
        False,
    )
    rail = FeedStatus(
        "trip_updates",
        (now - timedelta(seconds=70)).isoformat(),
        (now - timedelta(seconds=75)).isoformat(),
        180,
        0,
        False,
    )
    merged = combined_feed({"trip_updates_bus": bus, "trip_updates_rail": rail}, "trip_updates")
    assert merged is not None
    assert merged.captured_at == rail.captured_at
    assert feed_is_fresh(merged, now) is True
    assert feed_is_fresh(merged, now + timedelta(seconds=51)) is False

    stale_idle = FeedStatus("trip_updates", None, None, 60, 0, True)
    active = _active_trip_feed(
        {"trip_updates_bus": bus, "trip_updates_metro": stale_idle},
        {"trip_updates_metro"},
    )
    assert active is not None
    assert active.captured_at == bus.captured_at
    assert active.read_failed is False


def test_idle_endpoints_returns_empty_when_no_schedule_days_loaded(tmp_path):
    manifest = _declare(
        tmp_path,
        [
            {"family": "schedule", "url": "https://example.org/g.zip"},
            {
                "family": "trip_updates",
                "endpoint": "metro",
                "route_types": [1],
                "url": "https://example.org/m.pb",
            },
        ],
    )
    assert idle_endpoints(manifest, {}, WINNIPEG, LIVE_NOW) == set()


def test_use_schedule_clears_cached_captures_when_schedule_arrives(tmp_path):
    publisher = _live_city(tmp_path / "raw")
    # First poll before schedule arrives cannot resolve omitted trip_id / route short name.
    first = publisher.poll(LIVE_NOW)
    assert first.trip_updates == ()
    assert "trip_updates" in publisher.captures

    with publisher._schedule_workspace() as schedule:
        days = schedule.at(LIVE_NOW, wait=True)
        publisher.use_schedule(days, LIVE_NOW.astimezone(schedule.zone).date())
    assert publisher.captures == {}
    second = publisher.poll(LIVE_NOW)
    assert [(row.trip_id, row.route_id) for row in second.trip_updates or ()] == [("t1", "R1")]
