import argparse
import json
import logging
import sys
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from threading import Thread
from urllib.parse import parse_qs, urlsplit
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile, ZipInfo
from zoneinfo import ZoneInfo

import duckdb
import pytest
from capture_fixtures import CONFIG, NOW, write_samples
from google.transit.gtfs_realtime_pb2 import FeedMessage

from transit_ops import clean_days, raw_capture
from transit_ops.clean_days import run_clean_days
from transit_ops.core.models import CaptureDownloadLimit
from transit_ops.ingestion.common import (
    build_realtime_object_storage_path,
    build_service_alerts_object_storage_path,
    build_static_object_storage_path,
)
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.live.playback import LivePublisher
from transit_ops.providers.declaration import load_declaration
from transit_ops.providers.display import provider_display
from transit_ops.raw_capture import (
    CaptureError,
    CaptureRunner,
    _already_stored,
    _static_content_digest,
    family_endpoints,
    in_local_hour_window,
    main,
    parse_hour_window,
)
from transit_ops.settings import Settings

CITY = "sto"
PUBLIC = "test-public-credential"
PRIVATE = "test-private-credential"


class Clock:
    elapsed = 0.0
    adjustment = timedelta()

    def __call__(self):
        return self.elapsed

    def wall(self):
        return NOW + timedelta(seconds=self.elapsed) + self.adjustment


@pytest.fixture
def feeds(tmp_path, monkeypatch):
    static, samples = write_samples(tmp_path, NOW)
    message = FeedMessage.FromString(samples["trip_updates"].read_bytes())
    trip = message.entity[0].trip_update
    trip.trip.start_date = NOW.strftime("%Y%m%d")
    matching = trip.stop_time_update[0]
    matching.departure.time = int(NOW.replace(hour=17).timestamp())
    matching.departure.uncertainty = 0
    unknown = trip.stop_time_update.add(stop_id="UNKNOWN", stop_sequence=2)
    unknown.arrival.time = int(NOW.replace(hour=17, minute=10).timestamp())
    unknown.arrival.uncertainty = 0
    samples["trip_updates"].write_bytes(message.SerializeToString())
    message = FeedMessage.FromString(samples["vehicle_positions"].read_bytes())
    message.entity[0].vehicle.position.latitude = 45.45
    message.entity[0].vehicle.position.longitude = -75.7
    position = message.entity.add(id="unassigned").vehicle
    position.vehicle.id = "unassigned"
    position.stop_id = "UNKNOWN"
    position.position.latitude = 45.46
    position.position.longitude = -75.7
    samples["vehicle_positions"].write_bytes(message.SerializeToString())
    paths = {
        "/GTFS.zip": static.read_bytes(),
        **{
            f"/{key}": samples[key].read_bytes()
            for key in ("trip_updates", "vehicle_positions", "service_alerts")
        },
    }
    calls = []
    failed = {}
    clock = Clock()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            url = urlsplit(self.path)
            calls.append((clock.elapsed, url.path, parse_qs(url.query)))
            status = failed.get(url.path, 200)
            body = paths[url.path] if status == 200 else self.path.encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_port}"
        manifest = load_declaration(CONFIG / f"{CITY}.yaml")
        for feed in manifest.feeds:
            path = (
                "/GTFS.zip" if feed.endpoint_key == "static_schedule" else f"/{feed.endpoint_key}"
            )
            monkeypatch.setenv(feed.url_env, base + path)
        monkeypatch.setenv("STO_PUBLIC_KEY", PUBLIC)
        monkeypatch.setenv("STO_PRIVATE_KEY", PRIVATE)
        try:
            yield manifest, clock, calls, failed, paths, base
        finally:
            server.shutdown()
            thread.join()


def _run_until(runner, clock, seconds):
    while clock.elapsed < seconds:
        clock.elapsed += runner.step()


def _first_poll(feed):
    """Seconds after NOW until the daemon first fetches a feed with its declared phase."""
    phase = feed.phase_seconds
    return 0 if phase is None else int((phase - NOW.timestamp()) % feed.interval_seconds)


def _signature(at):
    return sha256(f"{PRIVATE}{at:%Y%m%dT%H%MZ}".encode()).hexdigest().upper()


def test_dry_run_uses_legacy_layout_and_writes_nothing(feeds, tmp_path, capsys):
    manifest, clock, calls, _, paths, base = feeds
    before = set(tmp_path.rglob("*"))
    assert CaptureRunner(manifest, None, clock=clock, wall=clock.wall).run() == 0
    records = {row["feed"]: row for row in map(json.loads, capsys.readouterr().out.splitlines())}
    assert set(tmp_path.rglob("*")) == before
    assert len(calls) == len(records) == 4
    for endpoint, row in records.items():
        static = endpoint == "static_schedule"
        path = "/GTFS.zip" if static else f"/{endpoint}"
        body = paths[path]
        digest = sha256(body).hexdigest()
        if static:
            expected = build_static_object_storage_path(CITY, endpoint, NOW, base + path, digest)
        elif endpoint == "service_alerts":
            expected = build_service_alerts_object_storage_path(
                provider_id=CITY, captured_at_utc=NOW, checksum_sha256=digest
            )
        else:
            expected = build_realtime_object_storage_path(CITY, endpoint, NOW, digest)
        assert row == {
            "feed": endpoint,
            "bytes": len(body),
            "count": 7 if static else 2 if endpoint == "vehicle_positions" else 1,
            "key": expected,
        }
    assert calls[0][2] == {}
    assert all(query == {"key": [PUBLIC], "hash": [_signature(NOW)]} for _, _, query in calls[1:])


def test_capture_restart_partial_failure_and_private_consumers(
    feeds, tmp_path, caplog, capsys, monkeypatch
):
    manifest, clock, calls, failed, paths, base = feeds
    manifest = manifest.model_copy(update={"stage": "candidate"})
    raw = tmp_path / "raw"
    raw.mkdir()
    storage = LocalBronzeStorage("local", raw)
    heartbeat = tmp_path / "heartbeat.json"
    # The daemon stores the schedule once a day at its declared phase, not at start,
    # so this run begins with the schedule an earlier daily download stored.
    assert _first_poll(manifest.endpoints["static_schedule"]) > 1
    schedule = tmp_path / "schedule-download"
    schedule.write_bytes(paths["/GTFS.zip"])
    storage.put_if_absent(
        schedule,
        build_static_object_storage_path(
            CITY,
            "static_schedule",
            NOW,
            base + "/GTFS.zip",
            sha256(paths["/GTFS.zip"]).hexdigest(),
        ),
    )
    kwargs = {"clock": clock, "wall": clock.wall, "heartbeat": heartbeat}
    runner = CaptureRunner(manifest, storage, **kwargs)
    caplog.set_level(logging.INFO)
    failed["/service_alerts"] = 401
    _run_until(runner, clock, 1)
    heartbeat_doc = json.loads(heartbeat.read_text())
    assert heartbeat_doc["feeds"]["service_alerts"]["error"] == "HTTP 401"
    assert heartbeat_doc["feeds"]["service_alerts"]["key"] is None
    # The remote heartbeat says whose side the failure is on, without request data.
    remote = runner.remote_heartbeat(NOW)["feeds"]
    assert remote["service_alerts"]["failure"] == "capture"
    assert remote["service_alerts"]["error"] == "HTTP 401"
    assert remote["vehicle_positions"]["failure"] is None
    assert all(value not in json.dumps(remote) for value in (PUBLIC, PRIVATE, base))
    vp_heartbeat = heartbeat_doc["feeds"]["vehicle_positions"]
    assert vp_heartbeat["key"] is not None
    assert vp_heartbeat["sha256"] == sha256(paths["/vehicle_positions"]).hexdigest()
    assert (raw / vp_heartbeat["key"]).read_bytes() == paths["/vehicle_positions"]
    assert all(value not in caplog.text for value in (PUBLIC, PRIVATE, _signature(NOW), base))
    first = {
        p.relative_to(raw).as_posix(): (p.read_bytes(), p.stat().st_mtime_ns)
        for p in raw.rglob("*")
        if p.is_file()
    }
    assert len(first) == 3
    del failed["/service_alerts"]
    clock.elapsed = 0
    restarted = CaptureRunner(manifest, storage, **kwargs)
    _run_until(restarted, clock, 1)
    keys = {p.relative_to(raw).as_posix(): p for p in raw.rglob("*") if p.is_file()}
    assert len(keys) == 4
    assert all(path != "/GTFS.zip" for _, path, _ in calls)
    for key, (body, mtime) in first.items():
        assert keys[key].stat().st_mtime_ns == mtime and keys[key].read_bytes() == body
    for key, dest in keys.items():
        endpoint = key.split("/")[1]
        assert (
            dest.read_bytes()
            == paths["/GTFS.zip" if endpoint == "static_schedule" else f"/{endpoint}"]
        )

    private = LivePublisher(manifest, storage, capture_state=heartbeat)
    with monkeypatch.context() as patch:
        patch.setattr(
            LocalBronzeStorage,
            "list_keys",
            lambda _self, prefix: (_ for _ in ()).throw(
                AssertionError(f"Unexpected list_keys({prefix})")
            ),
        )
        live = private.poll(NOW + timedelta(seconds=1))
    assert live.vehicle_positions is not None and len(live.vehicle_positions) == 2
    assert all(feed.captured_at for feed in live.feeds.values())
    with pytest.raises(ValueError, match="active public city"):
        private.run(storage, "", once=True)

    clean = tmp_path / "clean"
    day = NOW.date().isoformat()
    # The synthetic day predates the declared first day; lift the cut-off for this check.
    undated = clean_days.declaration_for(CITY).model_copy(update={"clean_days_from": None})
    monkeypatch.setattr(clean_days, "declaration_for", lambda _: undated)
    run_clean_days(CITY, str(raw), str(clean), selection=(day, day))
    assert "Built 1" in capsys.readouterr().out
    events = next(clean.rglob("stop_events.parquet"))
    with duckdb.connect() as db:
        rows = db.execute(
            "SELECT stop_id FROM read_parquet(?) WHERE observed_at_utc IS NOT NULL", [str(events)]
        ).fetchall()
        assert not db.execute(
            "SELECT 1 FROM read_parquet(?) WHERE stop_id = 'UNKNOWN'", [str(events)]
        ).fetchall()
    assert rows == [("S",), ("S2",)]

    # Eligibility is based on elapsed time even if the wall clock moves back.
    clock.adjustment = timedelta(seconds=-90)
    _run_until(restarted, clock, 62)
    for elapsed, path, query in calls:
        if elapsed > 0 and path != "/GTFS.zip":
            assert query["hash"] == [_signature(NOW + timedelta(seconds=elapsed - 90))]
    assert any(elapsed >= 60 for elapsed, _, _ in calls)


def test_rolling_provider_budget_survives_process_restart(feeds, tmp_path):
    manifest, clock, calls, failed, _, _ = feeds
    failed["/trip_updates"] = 500
    manifest = manifest.model_copy(
        update={"capture_download_limit": CaptureDownloadLimit(requests=3, window_seconds=60)}
    )
    storage = LocalBronzeStorage("local", tmp_path)
    kwargs = {"clock": clock, "wall": clock.wall, "rate_state": tmp_path / "rate.json"}
    assert CaptureRunner(manifest, storage, **kwargs).step() == 0
    runner = CaptureRunner(manifest, storage, **kwargs)
    assert runner.step() == runner.step() == 0
    assert runner.step() == 60
    clock.elapsed = 60
    _run_until(runner, clock, 240)
    assert len(calls) > 3
    assert all(sum(at <= other < at + 60 for other, _, _ in calls) <= 3 for at, _, _ in calls)
    runner.stop.set()
    assert runner.run() == 0


def test_declared_cadence_and_aggregate_budget(feeds, tmp_path):
    manifest, clock, calls, _, _, _ = feeds
    storage = LocalBronzeStorage("local", tmp_path)
    runner = CaptureRunner(manifest, storage, clock=clock, wall=clock.wall)
    _run_until(runner, clock, 600)
    assert len(calls) == 42
    for feed in manifest.feeds:
        path = "/GTFS.zip" if feed.endpoint_key == "static_schedule" else f"/{feed.endpoint_key}"
        times = [elapsed for elapsed, captured, _ in calls if captured == path]
        assert times == list(range(_first_poll(feed), 600, feed.interval_seconds))
    # The schedule waits for 05:25 UTC (00:25 in Toronto): after local midnight and
    # before the first trips, whatever time the worker started.
    static = manifest.endpoints["static_schedule"]
    due = {poll.feed.endpoint_key: poll.due for poll in runner.polls}["static_schedule"]
    assert due == _first_poll(static)
    assert NOW + timedelta(seconds=due) == datetime(2026, 11, 24, 5, 25, tzinfo=UTC)
    # The capture budget stays out of the show-provider view.
    assert "capture_download_limit" not in provider_display(manifest, Settings(_env_file=None))


def test_schedule_check_stores_each_edition_once_and_only_the_named_feed(feeds, tmp_path):
    # OC Transpo publishes editions with new trip ids overnight; a timer checks the
    # static feed alone before service and must keep one object per edition.
    manifest, clock, calls, failed, paths, _ = feeds
    raw = tmp_path / "raw"
    raw.mkdir()
    storage = LocalBronzeStorage("local", raw)
    static = frozenset({"static_schedule"})

    def check():
        runner = CaptureRunner(
            manifest, storage, clock=clock, wall=clock.wall, endpoints=static, once=True
        )
        status = runner.run()
        return status, sorted(p.name for p in raw.rglob("*.zip"))

    status, first = check()
    assert status == 0 and len(first) == 1
    assert {path for _, path, _ in calls} == {"/GTFS.zip"}

    clock.elapsed = 3600
    assert check() == (0, first)

    edition = BytesIO()
    with ZipFile(BytesIO(paths["/GTFS.zip"])) as previous, ZipFile(edition, "w") as following:
        for member in previous.infolist():
            following.writestr(member, previous.read(member))
        following.writestr("feed_info.txt", "feed_version\nnext\n")
    paths["/GTFS.zip"] = edition.getvalue()
    clock.elapsed = 7200
    status, second = check()
    assert status == 0 and len(second) == 2 and set(first) < set(second)

    failed["/GTFS.zip"] = 503
    clock.elapsed = 10800
    assert check() == (1, second)
    assert len(calls) == 4

    with pytest.raises(CaptureError, match="Unknown or disabled"):
        CaptureRunner(manifest, storage, endpoints=frozenset({"nope"}), once=True)


def test_daemon_stores_an_unchanged_schedule_archive_once(feeds, tmp_path):
    # Daily re-uploads of one archive used to add an edition a day, pushing the
    # editions in force out of the schedule lookback (Burlington and Saskatoon).
    manifest, clock, calls, _, paths, _ = feeds
    static = manifest.endpoints["static_schedule"].model_copy(
        update={"every_seconds": 86400, "phase_seconds": None}
    )
    manifest = manifest.model_copy(update={"feeds": [static]})
    raw = tmp_path / "raw"
    raw.mkdir()
    storage = LocalBronzeStorage("local", raw)

    def zips():
        return sorted(p.name for p in raw.rglob("*.zip"))

    runner = CaptureRunner(manifest, storage, clock=clock, wall=clock.wall)
    _run_until(runner, clock, 2 * 86400 + 1)
    first = zips()
    assert len(calls) == 3 and len(first) == 1

    # A restarted daemon finds the newest stored capture by its content digest.
    restarted = CaptureRunner(manifest, storage, clock=clock, wall=clock.wall)
    _run_until(restarted, clock, 3 * 86400 + 1)
    assert len(calls) == 4 and zips() == first

    edition = BytesIO()
    with ZipFile(BytesIO(paths["/GTFS.zip"])) as previous, ZipFile(edition, "w") as following:
        for member in previous.infolist():
            following.writestr(member, previous.read(member))
        following.writestr("feed_info.txt", "feed_version\nnext\n")
    paths["/GTFS.zip"] = edition.getvalue()
    _run_until(restarted, clock, 4 * 86400 + 1)
    assert len(calls) == 5 and len(zips()) == 2 and set(first) < set(zips())


def test_static_schedule_conditional_get_skips_download_and_storage_on_304(
    tmp_path, monkeypatch
):
    from capture_fixtures import write_samples

    static_zip, _ = write_samples(tmp_path, NOW)
    current_body = static_zip.read_bytes()
    current_etag = '"edition-1"'
    requests_seen: list[tuple[str | None, int]] = []

    class ConditionalHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            if_none_match = self.headers.get("If-None-Match")
            if if_none_match == current_etag:
                requests_seen.append((if_none_match, 304))
                self.send_response(304)
                self.send_header("ETag", current_etag)
                self.end_headers()
                return
            requests_seen.append((if_none_match, 200))
            self.send_response(200)
            self.send_header("ETag", current_etag)
            self.send_header("Content-Length", str(len(current_body)))
            self.end_headers()
            self.wfile.write(current_body)

        def log_message(self, *_args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), ConditionalHandler) as server:
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        try:
            base = f"http://127.0.0.1:{server.server_port}"
            manifest = load_declaration(CONFIG / f"{CITY}.yaml")
            env_var = manifest.endpoints["static_schedule"].url_env
            monkeypatch.setenv(env_var, base + "/GTFS.zip")
            raw = tmp_path / "raw"
            raw.mkdir()
            storage = LocalBronzeStorage("local", raw)
            state = tmp_path / "static-state.json"
            clock = Clock()
            static = frozenset({"static_schedule"})

            # First check downloads edition-1 and saves ETag.
            assert (
                CaptureRunner(
                    manifest,
                    storage,
                    static_state=state,
                    clock=clock,
                    wall=clock.wall,
                    endpoints=static,
                    once=True,
                ).run()
                == 0
            )
            stored_first = sorted(p.name for p in raw.rglob("*.zip"))
            assert len(stored_first) == 1
            assert requests_seen == [(None, 200)]

            # Second check sends If-None-Match and skips body download and storage on 304.
            clock.elapsed = 3600
            assert (
                CaptureRunner(
                    manifest,
                    storage,
                    static_state=state,
                    clock=clock,
                    wall=clock.wall,
                    endpoints=static,
                    once=True,
                ).run()
                == 0
            )
            assert sorted(p.name for p in raw.rglob("*.zip")) == stored_first
            assert requests_seen == [(None, 200), ('"edition-1"', 304)]

            # New edition with new ETag downloads and stores a second archive.
            edition = BytesIO()
            with ZipFile(BytesIO(current_body)) as prev, ZipFile(edition, "w") as nxt:
                for member in prev.infolist():
                    nxt.writestr(member, prev.read(member))
                nxt.writestr("feed_info.txt", "feed_version\nv2\n")
            current_body = edition.getvalue()
            current_etag = '"edition-2"'
            clock.elapsed = 7200
            assert (
                CaptureRunner(
                    manifest,
                    storage,
                    static_state=state,
                    clock=clock,
                    wall=clock.wall,
                    endpoints=static,
                    once=True,
                ).run()
                == 0
            )
            assert len(list(raw.rglob("*.zip"))) == 2
            assert requests_seen[-1] == ('"edition-1"', 200)
        finally:
            server.shutdown()
            thread.join()


def _rebuilt(data, when, *, compression=ZIP_DEFLATED, reverse=False):
    """The same archive members written again with a new entry timestamp, as a dynamic
    download produces on every request."""
    with ZipFile(BytesIO(data)) as source:
        members = [(info.filename, source.read(info)) for info in source.infolist()]
    if reverse:
        members.reverse()
    rebuilt = BytesIO()
    with ZipFile(rebuilt, "w") as target:
        for name, body in members:
            target.writestr(ZipInfo(name, date_time=when), body, compress_type=compression)
    return rebuilt.getvalue()


def _changed(data):
    rebuilt = BytesIO()
    with ZipFile(BytesIO(data)) as source, ZipFile(rebuilt, "w") as target:
        for info in source.infolist():
            target.writestr(info, source.read(info))
        target.writestr("feed_info.txt", "feed_version\nnext\n")
    return rebuilt.getvalue()


def test_static_content_digest_ignores_zip_metadata_but_not_content(feeds):
    _, _, _, _, paths, _ = feeds
    original = paths["/GTFS.zip"]
    regenerated = _rebuilt(original, (2026, 12, 23, 1, 0, 0))
    later = _rebuilt(original, (2026, 12, 23, 2, 0, 0), compression=ZIP_STORED, reverse=True)
    assert len({sha256(body).digest() for body in (original, regenerated, later)}) == 3
    digests = {_static_content_digest(body) for body in (original, regenerated, later)}
    assert len(digests) == 1
    assert _static_content_digest(_changed(original)) not in digests
    # A member renamed with identical bytes is a change too.
    renamed = BytesIO()
    with ZipFile(BytesIO(original)) as source, ZipFile(renamed, "w") as target:
        for index, info in enumerate(source.infolist()):
            name = "extra.txt" if index == 0 else info.filename
            target.writestr(name, source.read(info))
    assert _static_content_digest(renamed.getvalue()) not in digests
    # Bytes that are not a readable archive keep their raw digest.
    for body in (b"not a zip", original[: len(original) // 2]):
        assert _static_content_digest(body) == sha256(body).hexdigest()


def _check_static(manifest, storage, clock, state=None):
    return CaptureRunner(
        manifest,
        storage,
        static_state=state,
        clock=clock,
        wall=clock.wall,
        endpoints=frozenset({"static_schedule"}),
        once=True,
    ).run()


@pytest.mark.parametrize("with_state", [True, False])
def test_regenerated_schedule_archive_with_new_entry_timestamps_is_stored_once(
    feeds, tmp_path, monkeypatch, with_state
):
    # roam, saguenay, medicinehat, linter and rouynnoranda rebuild their archive on
    # every request: byte-identical CSV files under new ZIP entry timestamps.
    manifest, clock, calls, _, paths, _ = feeds
    raw = tmp_path / "raw"
    raw.mkdir()
    storage = LocalBronzeStorage("local", raw)
    state = tmp_path / "static-state.json" if with_state else None
    reads = []
    read_bytes = LocalBronzeStorage.read_bytes

    def counted(self, path):
        reads.append(path)
        return read_bytes(self, path)

    monkeypatch.setattr(LocalBronzeStorage, "read_bytes", counted)

    def zips():
        return sorted(p.name for p in raw.rglob("*.zip"))

    original = paths["/GTFS.zip"]
    assert _check_static(manifest, storage, clock, state) == 0
    first = zips()
    assert len(first) == 1
    if state is not None:
        saved = json.loads(state.read_text(encoding="utf-8"))["feeds"]["static_schedule"]
        assert saved["content_sha256"] == _static_content_digest(original)
        assert saved["sha256"] == sha256(original).hexdigest()

    for hour in range(1, 5):
        paths["/GTFS.zip"] = _rebuilt(original, (2026, 12, 23, hour, 0, 0))
        clock.elapsed = 3600 * hour
        assert _check_static(manifest, storage, clock, state) == 0
        assert zips() == first
    assert len(calls) == 5
    # With a state file the content digest settles it; a cold start reads the
    # newest stored capture once per check.
    assert len(reads) == (0 if with_state else 4)
    if state is not None:
        saved = json.loads(state.read_text(encoding="utf-8"))["feeds"]["static_schedule"]
        assert saved["sha256"] == sha256(paths["/GTFS.zip"]).hexdigest()
        assert saved["content_sha256"] == _static_content_digest(original)

    paths["/GTFS.zip"] = _rebuilt(_changed(original), (2026, 12, 23, 5, 0, 0))
    clock.elapsed = 3600 * 5
    assert _check_static(manifest, storage, clock, state) == 0
    second = zips()
    assert len(second) == 2 and set(first) < set(second)
    stored = [p for p in raw.rglob("*.zip") if p.name not in first]
    assert stored[0].read_bytes() == paths["/GTFS.zip"]


def test_state_without_content_digest_compares_the_newest_capture_once(feeds, tmp_path):
    # A static-state.json written before content digests carries only the raw digest.
    manifest, clock, _, _, paths, _ = feeds
    raw = tmp_path / "raw"
    raw.mkdir()
    storage = LocalBronzeStorage("local", raw)
    state = tmp_path / "static-state.json"
    original = paths["/GTFS.zip"]
    assert _check_static(manifest, storage, clock, state) == 0
    first = sorted(p.name for p in raw.rglob("*.zip"))
    document = json.loads(state.read_text(encoding="utf-8"))
    del document["feeds"]["static_schedule"]["content_sha256"]
    state.write_text(json.dumps(document), encoding="utf-8")

    paths["/GTFS.zip"] = _rebuilt(original, (2026, 12, 23, 1, 0, 0))
    clock.elapsed = 3600
    assert _check_static(manifest, storage, clock, state) == 0
    assert sorted(p.name for p in raw.rglob("*.zip")) == first
    saved = json.loads(state.read_text(encoding="utf-8"))["feeds"]["static_schedule"]
    assert saved["content_sha256"] == _static_content_digest(original)


def test_unreadable_newest_capture_stores_rather_than_skips(feeds, tmp_path, monkeypatch):
    _, _, _, _, paths, _ = feeds
    raw = tmp_path / "raw"
    raw.mkdir()
    storage = LocalBronzeStorage("local", raw)
    original = paths["/GTFS.zip"]
    key = f"sto/static_schedule/ingested_at_utc=2026-12-23/20261223T010000Z__{'a' * 12}__GTFS.zip"
    storage.put_bytes_if_absent(original, key, sha256_hex=sha256(original).hexdigest())
    content = _static_content_digest(original)
    probe = key.replace("2026-12-23", "2026-12-24")
    assert _already_stored(storage, probe, "b" * 64, content)
    assert not _already_stored(storage, probe, "b" * 64)
    assert not _already_stored(storage, probe, "b" * 64, _static_content_digest(_changed(original)))

    def broken(self, path):
        raise OSError("read failed")

    monkeypatch.setattr(LocalBronzeStorage, "read_bytes", broken)
    assert not _already_stored(storage, probe, "b" * 64, content)


def test_static_schedule_check_needs_no_rate_state_for_a_limited_provider(
    feeds, tmp_path, monkeypatch
):
    # A daily public schedule check must not need the daemon's rate-state file:
    # the archive is keyless, and a second state file would diverge from the
    # budget the capture daemon owns.
    manifest, _, calls, _, _, _ = feeds
    assert manifest.capture_download_limit is not None

    bronze = tmp_path / "bronze"
    bronze.mkdir()
    monkeypatch.setenv("BRONZE_STORAGE_BACKEND", "local")
    monkeypatch.setenv("BRONZE_LOCAL_ROOT", str(bronze))
    monkeypatch.setattr(
        sys, "argv", ["raw_capture", CITY, "--feed", "static_schedule", "--once"]
    )

    assert main() == 0
    assert {path for _, path, _ in calls} == {"/GTFS.zip"}
    assert len(list(bronze.rglob("*.zip"))) == 1


def test_authenticated_feed_still_fails_closed_without_rate_state(feeds, monkeypatch, capsys):
    manifest, _, _, _, _, _ = feeds
    assert manifest.capture_download_limit is not None
    monkeypatch.setattr(sys, "argv", ["raw_capture", CITY, "--feed", "trip_updates", "--once"])

    with pytest.raises(SystemExit) as raised:
        main()
    assert raised.value.code == 2
    assert "--rate-state is required" in capsys.readouterr().err


def _bronze(tmp_path, monkeypatch):
    bronze = tmp_path / "bronze"
    bronze.mkdir()
    monkeypatch.setenv("BRONZE_STORAGE_BACKEND", "local")
    monkeypatch.setenv("BRONZE_LOCAL_ROOT", str(bronze))
    return bronze


def test_schedule_family_check_skips_outside_the_local_hour_window(feeds, tmp_path, monkeypatch):
    _, _, calls, _, _, _ = feeds
    bronze = _bronze(tmp_path, monkeypatch)
    # 18:00 UTC is 13:00 in the city's declared timezone, outside 00..04.
    monkeypatch.setattr(raw_capture, "_utc_now", lambda: NOW)
    monkeypatch.setattr(
        sys,
        "argv",
        ["raw_capture", CITY, "--feed-family", "schedule", "--local-hour-window", "00..04"],
    )

    assert main() == 0
    assert calls == []
    assert not list(bronze.rglob("*"))


def test_schedule_family_check_inside_the_window_stores_one_copy_without_validators(
    feeds, tmp_path, monkeypatch
):
    # The test server sends neither ETag nor Last-Modified, so each hourly check
    # downloads the archive again; only its content checksum prevents a copy.
    _, _, calls, _, _, _ = feeds
    bronze = _bronze(tmp_path, monkeypatch)
    state = tmp_path / "static-state.json"
    # 06:30 UTC is 01:30 in the city's declared timezone.
    monkeypatch.setattr(raw_capture, "_utc_now", lambda: datetime(2026, 11, 24, 6, 30, tzinfo=UTC))
    argv = [
        "raw_capture",
        CITY,
        "--feed-family",
        "schedule",
        "--local-hour-window",
        "00..04",
        "--static-state",
        str(state),
        "--once",
    ]
    monkeypatch.setattr(sys, "argv", argv)
    assert main() == 0
    assert main() == 0
    state.unlink()
    assert main() == 0

    assert [path for _, path, _ in calls] == ["/GTFS.zip"] * 3
    assert len(list(bronze.rglob("*.zip"))) == 1


@pytest.mark.parametrize(
    ("window", "hour", "inside"),
    [
        ((0, 4), 0, True),
        ((0, 4), 4, True),
        ((0, 4), 5, False),
        ((22, 2), 23, True),
        ((22, 2), 1, True),
        ((22, 2), 12, False),
    ],
)
def test_local_hour_window_is_inclusive_and_may_wrap(window, hour, inside):
    zone = ZoneInfo("America/Edmonton")
    at = datetime(2026, 7, 1, hour, 30, tzinfo=zone)
    assert in_local_hour_window(window, zone, at) is inside


@pytest.mark.parametrize("value", ["0..4", "00..23", "22..02"])
def test_hour_window_accepts_hours_in_range(value):
    start, end = parse_hour_window(value)
    assert 0 <= start <= 23 and 0 <= end <= 23


@pytest.mark.parametrize("value", ["00..24", "4", "00-04", "a..b"])
def test_hour_window_refuses_invalid_values(value):
    with pytest.raises(argparse.ArgumentTypeError):
        parse_hour_window(value)


def test_feed_family_selects_every_endpoint_of_the_family():
    manifest = load_declaration(CONFIG / f"{CITY}.yaml")
    rail = manifest.endpoints["static_schedule"].model_copy(update={"endpoint": "rail"})
    manifest = manifest.model_copy(update={"feeds": [*manifest.feeds, rail]})
    assert family_endpoints(manifest, "schedule") == {"static_schedule", "static_schedule_rail"}
    with pytest.raises(CaptureError):
        family_endpoints(manifest, "geometry")


def test_realtime_download_accept_header_supports_nonstandard_protobuf_mime_types():
    from threading import Event

    seen: list[str | None] = []
    payload = b"\x0a\x02\x08\x02"

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            accept = self.headers.get("Accept")
            seen.append(accept)
            if not accept or "*/*" not in accept:
                self.send_response(406)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/protocol-buffer")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_args):
            pass

    manifest = load_declaration(CONFIG / "edmonton.yaml")
    feed = manifest.endpoints["vehicle_positions"]
    clock = Clock()
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}/VehiclePositions.pb"
            result = raw_capture._request(feed, url, NOW, Event(), clock, limited=False)
        finally:
            server.shutdown()
            thread.join()

    assert result.data == payload
    assert seen == ["application/x-protobuf, application/octet-stream;q=0.9, */*;q=0.1"]


def _trip_update_calls(calls):
    return [at for at, path, _ in calls if path == "/trip_updates"]


def test_unreadable_live_file_keeps_the_poll_pace_and_names_the_source(feeds, tmp_path):
    manifest, clock, calls, _, paths, _ = feeds
    feed = manifest.endpoints["trip_updates"]
    interval = feed.interval_seconds
    first = _first_poll(feed)
    # A complete answer that is cut off inside its first field.
    paths["/trip_updates"] = b"\x0a\x05abc"
    heartbeat = tmp_path / "heartbeat.json"
    storage = LocalBronzeStorage("local", tmp_path)
    runner = CaptureRunner(manifest, storage, clock=clock, wall=clock.wall, heartbeat=heartbeat)
    _run_until(runner, clock, first + 2 * interval + 1)
    assert _trip_update_calls(calls) == [first, first + interval, first + 2 * interval]
    entry = json.loads(heartbeat.read_text())["feeds"]["trip_updates"]
    assert entry["status"] == "error"
    assert entry["error"] == "DecodeError"
    assert entry["failure"] == "source_unreadable"
    assert entry["captured_at"] is None


def test_failing_live_server_still_backs_off_and_names_the_source(feeds, tmp_path):
    manifest, clock, calls, failed, _, _ = feeds
    feed = manifest.endpoints["trip_updates"]
    interval = feed.interval_seconds
    first = _first_poll(feed)
    failed["/trip_updates"] = 503
    heartbeat = tmp_path / "heartbeat.json"
    storage = LocalBronzeStorage("local", tmp_path)
    runner = CaptureRunner(manifest, storage, clock=clock, wall=clock.wall, heartbeat=heartbeat)
    _run_until(runner, clock, first + 3 * interval + 1)
    assert _trip_update_calls(calls) == [first, first + interval, first + 3 * interval]
    entry = json.loads(heartbeat.read_text())["feeds"]["trip_updates"]
    assert (entry["error"], entry["failure"]) == ("HTTP 503", "source_unreachable")

    # A readable file clears the failure.
    del failed["/trip_updates"]
    _run_until(runner, clock, first + 7 * interval + 1)
    entry = json.loads(heartbeat.read_text())["feeds"]["trip_updates"]
    assert (entry["status"], entry["error"], entry["failure"]) == ("active", None, None)


def test_failing_live_server_is_asked_again_within_five_minutes(feeds, tmp_path):
    manifest, clock, calls, failed, _, _ = feeds
    first = _first_poll(manifest.endpoints["trip_updates"])
    failed["/trip_updates"] = 503
    storage = LocalBronzeStorage("local", tmp_path)
    runner = CaptureRunner(manifest, storage, clock=clock, wall=clock.wall)
    _run_until(runner, clock, first + 3600)
    polls = _trip_update_calls(calls)
    gaps = [later - earlier for earlier, later in zip(polls, polls[1:], strict=False)]
    # The wait doubles up to the live ceiling and stays there, so capture resumes
    # within minutes of the source coming back.
    assert max(gaps) == raw_capture.LIVE_BACKOFF_SECONDS
    assert gaps[-3:] == [raw_capture.LIVE_BACKOFF_SECONDS] * 3


@pytest.mark.parametrize(
    ("error", "kind"),
    [
        (raw_capture.SourceUnreadable("Incomplete GTFS-Realtime message"), "source_unreadable"),
        (raw_capture.CaptureHTTPError(408), "source_unreachable"),
        (raw_capture.CaptureHTTPError(500), "source_unreachable"),
        (raw_capture.CaptureHTTPError(503), "source_unreachable"),
        (raw_capture.CaptureHTTPError(302), "capture"),
        (raw_capture.CaptureHTTPError(400), "capture"),
        (raw_capture.CaptureHTTPError(401), "capture"),
        (raw_capture.CaptureHTTPError(403), "capture"),
        (raw_capture.CaptureHTTPError(404), "capture"),
        (raw_capture.CaptureHTTPError(410), "capture"),
        (raw_capture.CaptureHTTPError(429), "capture"),
        (raw_capture.SourceUnreachable("Empty download"), "source_unreachable"),
        (CaptureError("Concurrent object write"), "capture"),
        (OSError("disk full"), "capture"),
    ],
)
def test_failure_kind_names_whose_side_a_failed_poll_is_on(error, kind):
    assert raw_capture.failure_kind(error) == kind


def test_unreadable_json_alerts_are_the_source_side():
    with pytest.raises(raw_capture.SourceUnreadable):
        raw_capture.count_json_alerts(b"{not json")


@pytest.mark.parametrize(
    ("status", "expected_failure"),
    [
        (401, "capture"),
        (403, "capture"),
        (429, "capture"),
        (302, "capture"),
        (408, "source_unreachable"),
        (503, "source_unreachable"),
    ],
)
def test_http_status_and_refused_redirect_attribution(feeds, tmp_path, status, expected_failure):
    manifest, clock, calls, failed, _, _ = feeds
    feed = manifest.endpoints["trip_updates"]
    first = _first_poll(feed)
    failed["/trip_updates"] = status
    heartbeat = tmp_path / "heartbeat.json"
    storage = LocalBronzeStorage("local", tmp_path)
    runner = CaptureRunner(
        manifest,
        storage,
        clock=clock,
        wall=clock.wall,
        heartbeat=heartbeat,
        endpoints=frozenset({"trip_updates"}),
    )
    _run_until(runner, clock, first + 1)
    entry = json.loads(heartbeat.read_text())["feeds"]["trip_updates"]
    assert (entry["error"], entry["failure"]) == (f"HTTP {status}", expected_failure)
    if status == 429:
        # 429 pause logic is unchanged.
        assert runner.paused_until[""] == first + raw_capture.DEFAULT_429_BACKOFF_SECONDS
        assert len(_trip_update_calls(calls)) == 1


def test_all_feeds_timing_out_stay_inside_attempt_and_heartbeat_bounds(tmp_path, monkeypatch):
    # Drive a full multi-feed city against a source where every request hits the daemon
    # download timeout and verify both attempt gaps and heartbeat ages stay inside bounds.
    manifest = load_declaration(CONFIG / "grt.yaml")
    clock = Clock()
    heartbeat = tmp_path / "heartbeat.json"
    storage = LocalBronzeStorage("local", tmp_path / "raw")
    attempt_times: dict[str, list[float]] = {
        key: [] for key in manifest.endpoints
    }
    heartbeat_updates: list[float] = []
    max_movement_attempt_age_before_rewrite = 0.0
    prev_stamps: dict[str, float] = {}
    movement_feeds = {
        key
        for key, feed in manifest.endpoints.items()
        if feed.feed_kind.value in ("trip_updates", "vehicle_positions")
    }

    def slow_timeout(*_args, **_kwargs):
        # Worst-case slow-drip timeout: DOWNLOAD_SECONDS deadline plus one 5 s socket timeout.
        clock.elapsed += raw_capture.DOWNLOAD_SECONDS + 5
        raise raw_capture.SourceUnreachable("Download interrupted or timed out")

    monkeypatch.setattr(raw_capture, "_request", slow_timeout)
    runner = CaptureRunner(manifest, storage, clock=clock, wall=clock.wall, heartbeat=heartbeat)
    # Run past backoff saturation across every feed.
    while clock.elapsed < 3600:
        wait = runner.step()
        if wait > 0:
            clock.elapsed += wait
            continue
        doc = json.loads(heartbeat.read_text())
        updated = (datetime.fromisoformat(doc["updated_at"]) - NOW).total_seconds()
        heartbeat_updates.append(updated)
        for key, prev in prev_stamps.items():
            if key in movement_feeds:
                max_movement_attempt_age_before_rewrite = max(
                    max_movement_attempt_age_before_rewrite, updated - prev
                )
        for key, entry in doc["feeds"].items():
            if entry["attempted_at"] is None:
                continue
            stamp = (datetime.fromisoformat(entry["attempted_at"]) - NOW).total_seconds()
            if not attempt_times[key] or attempt_times[key][-1] != stamp:
                attempt_times[key].append(stamp)
            prev_stamps[key] = stamp

    publisher_and_edge = 20 + 5
    # Leave at least 30 s of margin under the 330 s retry window.
    probe_budget = 330 - 30
    for key in movement_feeds:
        stamps = attempt_times[key]
        assert len(stamps) >= 5
        max_gap = max(later - earlier for earlier, later in zip(stamps, stamps[1:], strict=False))
        assert max_gap + publisher_and_edge <= probe_budget
    assert max_movement_attempt_age_before_rewrite + publisher_and_edge <= probe_budget
    max_hb_gap = max(
        later - earlier
        for earlier, later in zip(heartbeat_updates, heartbeat_updates[1:], strict=False)
    )
    assert max_hb_gap <= raw_capture.LIVE_BACKOFF_SECONDS + 120


def test_ssl_and_read1_errors_are_source_unreachable_without_leaking_text(monkeypatch):
    import http.client
    import ssl
    from threading import Event

    manifest = load_declaration(CONFIG / "edmonton.yaml")
    feed = manifest.endpoints["vehicle_positions"]

    class FailingResponse:
        headers: dict[str, str] = {}

        def __init__(self, exc: BaseException) -> None:
            self._exc = exc

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def read1(self, _size: int) -> bytes:
            raise self._exc

    class FakeOpener:
        def __init__(self, exc: BaseException) -> None:
            self._exc = exc

        def open(self, _request, timeout: int = 5):
            return FailingResponse(self._exc)

    for exc, expected_name in (
        (ssl.SSLError("secret-ssl-token"), "SSLError"),
        (ssl.SSLEOFError("secret-eof-token"), "SSLEOFError"),
        (ConnectionResetError("secret-rst-token"), "ConnectionResetError"),
        (http.client.IncompleteRead(b"secret-partial"), "IncompleteRead"),
    ):
        monkeypatch.setattr(raw_capture, "build_opener", lambda *_a, _e=exc: FakeOpener(_e))
        with pytest.raises(raw_capture.SourceUnreachable) as raised:
            raw_capture._request(
                feed, "https://example.invalid/feed.pb", NOW, Event(), Clock(), limited=False
            )
        assert str(raised.value) == expected_name
        assert "secret-" not in str(raised.value)

    # Bare OSError is not classed as the source's failure.
    monkeypatch.setattr(
        raw_capture, "build_opener", lambda *_a: FakeOpener(OSError("local-disk-error"))
    )
    with pytest.raises(OSError, match="local-disk-error") as raised_os:
        raw_capture._request(
            feed, "https://example.invalid/feed.pb", NOW, Event(), Clock(), limited=False
        )
    assert raw_capture.failure_kind(raised_os.value) == "capture"


def test_shutdown_during_poll_does_not_pair_new_attempt_with_old_failure(
    feeds, tmp_path, monkeypatch
):
    manifest, clock, _, failed, _, _ = feeds
    feed = manifest.endpoints["trip_updates"]
    first = _first_poll(feed)
    failed["/trip_updates"] = 503
    heartbeat = tmp_path / "heartbeat.json"
    storage = LocalBronzeStorage("local", tmp_path / "raw")
    runner = CaptureRunner(
        manifest,
        storage,
        clock=clock,
        wall=clock.wall,
        heartbeat=heartbeat,
        endpoints=frozenset({"trip_updates"}),
    )
    _run_until(runner, clock, first + 1)
    before = json.loads(heartbeat.read_text())["feeds"]["trip_updates"]
    assert before["failure"] == "source_unreachable"
    old_attempt = before["attempted_at"]

    # Next poll downloads fine, but stop is set before success is recorded.
    del failed["/trip_updates"]
    real_artifact = raw_capture._artifact

    def stop_during_artifact(*args, **kwargs):
        runner.stop.set()
        return real_artifact(*args, **kwargs)

    monkeypatch.setattr(raw_capture, "_artifact", stop_during_artifact)
    clock.elapsed = runner.polls[0].due
    assert runner.step() == 0
    after = json.loads(heartbeat.read_text())["feeds"]["trip_updates"]
    assert after["attempted_at"] == old_attempt
    assert runner.polls[0].attempted_at == old_attempt


def test_unreadable_file_resets_backoff_streak_before_a_later_server_error(feeds, tmp_path):
    manifest, clock, calls, failed, paths, _ = feeds
    feed = manifest.endpoints["trip_updates"]
    interval = feed.interval_seconds
    first = _first_poll(feed)
    paths["/trip_updates"] = b"\x0a\x05abc"
    storage = LocalBronzeStorage("local", tmp_path / "raw")
    runner = CaptureRunner(
        manifest,
        storage,
        clock=clock,
        wall=clock.wall,
        endpoints=frozenset({"trip_updates"}),
    )
    # First poll: unreadable file -> normal interval.
    _run_until(runner, clock, first + 1)
    assert _trip_update_calls(calls) == [first]
    assert runner.polls[0].failures == 1

    # Second poll: HTTP 503 -> must back off by 1 interval, not 2.
    failed["/trip_updates"] = 503
    _run_until(runner, clock, first + 2 * interval + 1)
    assert _trip_update_calls(calls) == [first, first + interval, first + 2 * interval]

    # One-shot mode still exits 1 on an unreadable file.
    del failed["/trip_updates"]
    once_runner = CaptureRunner(
        manifest,
        storage,
        clock=clock,
        wall=clock.wall,
        endpoints=frozenset({"trip_updates"}),
        once=True,
    )
    assert once_runner.run() == 1


def test_truncated_chunked_response_is_source_unreachable():
    from threading import Event

    class TruncatedChunkedHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self):
            self.send_response(200)
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            # Announce a 10-byte chunk, send only 3 bytes, then close the socket.
            self.wfile.write(b"a\r\nabc")
            self.wfile.flush()
            self.close_connection = True

        def log_message(self, *_args):
            pass

    manifest = load_declaration(CONFIG / "edmonton.yaml")
    feed = manifest.endpoints["vehicle_positions"]
    with ThreadingHTTPServer(("127.0.0.1", 0), TruncatedChunkedHandler) as server:
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}/feed.pb"
            with pytest.raises(raw_capture.SourceUnreachable) as raised:
                raw_capture._request(feed, url, NOW, Event(), Clock(), limited=False)
        finally:
            server.shutdown()
            thread.join()
    assert str(raised.value) == "IncompleteRead"


def test_stop_during_download_is_classed_as_capture(feeds, tmp_path, monkeypatch):
    from threading import Event

    manifest, clock, _, _, _, _ = feeds
    feed = manifest.endpoints["trip_updates"]
    stop = Event()

    class StoppingResponse:
        headers: dict[str, str] = {}

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def read1(self, _size: int) -> bytes:
            stop.set()
            return b"partial"

    class FakeOpener:
        def open(self, _request, timeout: int = 5):
            return StoppingResponse()

    monkeypatch.setattr(raw_capture, "build_opener", lambda *_a: FakeOpener())
    with pytest.raises(CaptureError) as raised:
        raw_capture._request(
            feed, "https://example.invalid/feed.pb", NOW, stop, clock, limited=False
        )
    assert not isinstance(raised.value, raw_capture.SourceUnreachable)
    assert raw_capture.failure_kind(raised.value) == "capture"

    # Also verify through CaptureRunner.step().
    storage = LocalBronzeStorage("local", tmp_path / "raw")
    runner = CaptureRunner(
        manifest,
        storage,
        clock=clock,
        wall=clock.wall,
        endpoints=frozenset({"trip_updates"}),
    )

    class RunnerStoppingResponse(StoppingResponse):
        def read1(self, _size: int) -> bytes:
            runner.stop.set()
            return b"partial"

    class RunnerFakeOpener:
        def open(self, _request, timeout: int = 5):
            return RunnerStoppingResponse()

    monkeypatch.setattr(raw_capture, "build_opener", lambda *_a: RunnerFakeOpener())
    clock.elapsed = _first_poll(feed)
    assert runner.step() == 0
    assert runner.polls[0].failure == "capture"


@pytest.mark.parametrize("error_factory", ["url_error", "http_exception"])
def test_network_exception_text_never_reaches_error_heartbeat_or_log(
    feeds, tmp_path, caplog, monkeypatch, error_factory
):
    from http.client import HTTPException
    from urllib.error import URLError

    secret = "FAKE_SECRET_TOKEN_DO_NOT_LEAK"
    exc: Exception = (
        URLError(f"https://source.invalid/feed?key={secret}")
        if error_factory == "url_error"
        else HTTPException(f"bad header with {secret}")
    )
    expected_name = type(exc).__name__

    class FailingOpener:
        def open(self, _request, timeout: int = 5):
            raise exc

    manifest, clock, _, _, _, _ = feeds
    first = _first_poll(manifest.endpoints["trip_updates"])
    heartbeat = tmp_path / "heartbeat.json"
    storage = LocalBronzeStorage("local", tmp_path / "raw")
    monkeypatch.setattr(raw_capture, "build_opener", lambda *_a: FailingOpener())
    caplog.set_level(logging.WARNING)
    runner = CaptureRunner(
        manifest,
        storage,
        clock=clock,
        wall=clock.wall,
        heartbeat=heartbeat,
        endpoints=frozenset({"trip_updates"}),
    )
    _run_until(runner, clock, first + 1)
    assert runner.polls[0].error == expected_name
    assert runner.polls[0].failure == "source_unreachable"
    hb_text = heartbeat.read_text(encoding="utf-8")
    assert secret not in (runner.polls[0].error or "")
    assert secret not in hb_text
    assert secret not in caplog.text


def test_failing_static_feed_keeps_the_one_hour_backoff_ceiling(feeds, tmp_path):
    manifest, clock, calls, failed, _, _ = feeds
    static_feed = manifest.endpoints["static_schedule"]
    first = _first_poll(static_feed)
    failed["/GTFS.zip"] = 503
    storage = LocalBronzeStorage("local", tmp_path / "raw")
    runner = CaptureRunner(
        manifest,
        storage,
        clock=clock,
        wall=clock.wall,
        endpoints=frozenset({"static_schedule"}),
    )
    clock.elapsed = first
    _run_until(runner, clock, first + 25000)
    polls = [at for at, path, _ in calls if path == "/GTFS.zip"]
    gaps = [later - earlier for earlier, later in zip(polls, polls[1:], strict=False)]
    assert max(gaps) == 3600
    assert gaps[-2:] == [3600, 3600]
