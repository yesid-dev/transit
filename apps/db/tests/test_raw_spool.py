import gzip
import hashlib
import io
import json
import os
import random
import re
import subprocess
import sys
from datetime import UTC, datetime, time, timedelta
from hashlib import sha256
from pathlib import Path
from zoneinfo import ZoneInfo

import duckdb
import pytest
from capture_fixtures import CONFIG, NOW, write_samples
from test_raw_capture import CITY, _run_until, feeds  # noqa: F401
from test_update_live_prune import CAPTURE_SCRIPT, _extract_function, _find_bash
from typer.testing import CliRunner

from transit_ops import clean_days, raw_capture, raw_spool
from transit_ops.capture_coverage.rules import PollFacts, covered_intervals
from transit_ops.clean_days import day_captures, run_clean_days
from transit_ops.cli import app
from transit_ops.core.models import CaptureDownloadLimit, CaptureQuietHours
from transit_ops.history.manifest import (
    ManifestInvalid,
    decode_hour_manifest,
    decode_manifest,
    hour_keys,
    hour_layout,
)
from transit_ops.history.pack import PackCorrupt, StreamEntry, read_pack, write_pack
from transit_ops.ingestion.common import (
    build_realtime_object_storage_path,
    build_static_object_storage_path,
)
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.live.playback import LivePublisher
from transit_ops.providers.registry import load_provider_manifest
from transit_ops.raw_capture import (
    CaptureRunner,
    backoff_after_429,
    in_quiet_hours,
    parse_retry_after,
    quiet_hours_end,
)
from transit_ops.raw_spool import (
    SPOOL_MAX_HOURS_ENV,
    SPOOL_MAX_MIB_ENV,
    RawSpool,
    SpoolHour,
    SpoolRetention,
)

ZONE = ZoneInfo("America/Toronto")


class Unlisted(LocalBronzeStorage):
    """Raw storage that fails any listing, to prove a reader stayed on local disk."""

    def list_keys(self, prefix):
        raise AssertionError(f"Unexpected raw listing {prefix}")


def similar_payloads(count=12, size=40_000):
    rng = random.Random(83)
    base = bytearray(rng.randbytes(size))
    items = []
    for index in range(count):
        base[index * 7 : index * 7 + 3] = rng.randbytes(3)
        items.append(bytes(base))
    return items


def zstd_pack(items):
    out = io.BytesIO()
    result = write_pack(iter(items), out, source_bytes=sum(map(len, items)))
    return out.getvalue(), result


# zstd format 2 packs


def test_zstd_pack_round_trips_and_is_deterministic():
    items = similar_payloads()
    data, result = zstd_pack(items)
    again, _ = zstd_pack([bytes(item) for item in items])
    assert data == again
    assert result.sha256 == hashlib.sha256(data).hexdigest()
    assert result.byte_size == len(data)
    # Long-distance matching stores near-identical captures as their differences.
    assert len(data) < sum(map(len, items)) // 5
    assert list(read_pack(io.BytesIO(data), result.streams, result.captures, codec="zstd")) == (
        items
    )
    assert [c.sha256 for c in result.captures] == [sha256(x).hexdigest() for x in items]


def test_zstd_pack_detects_corruption_truncation_and_trailing_bytes():
    items = similar_payloads(6)
    data, result = zstd_pack(items)
    damaged = bytearray(data)
    damaged[len(damaged) // 2] ^= 0x40
    with pytest.raises(PackCorrupt):
        list(read_pack(io.BytesIO(damaged), result.streams, result.captures, codec="zstd"))
    with pytest.raises(PackCorrupt):
        list(read_pack(io.BytesIO(data[:-4]), result.streams, result.captures, codec="zstd"))
    stream = result.streams[0]
    longer = StreamEntry(0, 0, stream.byte_size + 1, stream.source_bytes, 0, stream.capture_count)
    with pytest.raises(PackCorrupt):
        list(read_pack(io.BytesIO(data + b"!"), [longer], result.captures, codec="zstd"))
    # A format 1 reader refuses a zstd frame rather than misreading it.
    with pytest.raises(PackCorrupt):
        list(read_pack(io.BytesIO(data), result.streams, result.captures))
    with pytest.raises(ValueError, match="declared source size"):
        write_pack(iter(items), io.BytesIO(), source_bytes=1)


# Spool hours and format 2 manifests


def spool_capture(spool, feed, at, payload):
    digest = sha256(payload).hexdigest()
    key = build_realtime_object_storage_path(CITY, feed, at, digest)
    spool.write_capture(key, payload)
    spool.record_poll(feed, at, "stored", name=key.rsplit("/", 1)[-1], entity_count=1)
    return key


def test_hour_manifest_is_deterministic_self_verifying_and_records_quiet_polls(tmp_path):
    spool = RawSpool(tmp_path / "spool", CITY, max_bytes=1 << 30)
    start = datetime(2026, 11, 23, 6, tzinfo=UTC)
    payloads = similar_payloads(3, 5_000)
    for index, payload in enumerate(payloads):
        spool_capture(spool, "trip_updates", start + timedelta(seconds=30 * index), payload)
    spool.record_poll("trip_updates", start + timedelta(seconds=100), "failed", error="HTTP 500")
    spool.record_poll("trip_updates", start + timedelta(seconds=120), "not_scheduled")
    hour = SpoolHour("trip_updates", start.date(), 6)
    manifest, pack, encoded = spool.build_hour(hour, "trip_updates")
    again = spool.build_hour(hour, "trip_updates")
    assert (pack, encoded) == again[1:]
    assert decode_hour_manifest(encoded) == manifest
    assert [p.ordinal for p in manifest.polls] == [1, 2, 3, 4, 5]
    assert [p.status for p in manifest.polls] == [
        "stored",
        "stored",
        "stored",
        "failed",
        "not_scheduled",
    ]
    assert [c.ordinal for c in manifest.captures] == [1, 2, 3]
    assert manifest.codec == "zstd" and manifest.codec_params["long_distance_matching"] == 1
    assert manifest.pack is not None
    assert manifest.pack.path == hour_keys(CITY, "trip_updates", start.date(), 6)[0]
    streams, packed = hour_layout(manifest)
    assert list(read_pack(io.BytesIO(pack), streams, packed, codec="zstd")) == payloads

    document = json.loads(gzip.decompress(encoded))
    document["polls"][3]["status"] = "stored"
    with pytest.raises(ManifestInvalid):
        decode_hour_manifest(gzip.compress(json.dumps(document).encode()))
    document = json.loads(gzip.decompress(encoded))
    document["polls"][4]["error"] = "edited"
    with pytest.raises(ManifestInvalid, match="digest"):
        decode_hour_manifest(gzip.compress(json.dumps(document).encode()))
    with pytest.raises(ManifestInvalid):
        decode_manifest(encoded)


def test_spool_files_are_atomic_and_world_readable(tmp_path):
    spool = RawSpool(tmp_path / "spool", CITY, max_bytes=1 << 30)
    key = spool_capture(spool, "vehicle_positions", NOW, b"payload")
    path = tmp_path / "spool" / key
    assert path.read_bytes() == b"payload"
    assert not [p for p in path.parent.iterdir() if p.name.endswith(".tmp")]
    if os.name != "nt":
        assert path.stat().st_mode & 0o777 == 0o644
        assert path.parent.stat().st_mode & 0o777 == 0o755


def test_prune_frees_only_verified_hours_and_keeps_recent_and_unpacked(tmp_path):
    storage = LocalBronzeStorage("local", tmp_path / "raw")
    storage.root.mkdir()
    spool = RawSpool(tmp_path / "spool", CITY, max_bytes=1)
    now = datetime(2026, 11, 23, 18, 30, tzinfo=UTC)
    for hour in (14, 15, 16, 17, 18):
        spool_capture(
            spool, "trip_updates", now.replace(hour=hour, minute=5), f"payload {hour}".encode()
        )
    for hour in (15, 16, 17):
        spool.ship_hour(storage, "", SpoolHour("trip_updates", now.date(), hour), "trip_updates")
    # Hour 15's manifest is gone from raw storage, so its spool copy must stay.
    storage.root.joinpath(hour_keys(CITY, "trip_updates", now.date(), 15)[1]).unlink()
    freed, over = spool.prune(storage, now=now)
    assert freed > 0 and over > 0
    left = {p.name[:11] for p in spool._capture_files("trip_updates")}
    assert left == {"20261123T14", "20261123T15", "20261123T17", "20261123T18"}
    assert spool.pending_hours(now) == [SpoolHour("trip_updates", now.date(), 14)]


class _CountingStorage(LocalBronzeStorage):
    """Local raw storage that counts reads and existence checks."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.reads: list[str] = []
        self.checks: list[str] = []

    def read_bytes(self, storage_path):
        self.reads.append(storage_path)
        return super().read_bytes(storage_path)

    def exists(self, storage_path):
        self.checks.append(storage_path)
        return super().exists(storage_path)


def test_ship_hour_trusts_a_verified_upload_without_reading_it_back(tmp_path):
    storage = _CountingStorage("local", tmp_path / "raw")
    storage.root.mkdir()
    spool = RawSpool(tmp_path / "spool", CITY, max_bytes=1 << 30)
    at = datetime(2026, 11, 23, 14, 5, tzinfo=UTC)
    spool_capture(spool, "trip_updates", at, b"payload")
    hour = SpoolHour("trip_updates", at.date(), 14)
    manifest = spool.ship_hour(storage, "", hour, "trip_updates")
    assert storage.reads == [] and storage.checks == []
    pack_key, manifest_key = hour_keys(CITY, "trip_updates", at.date(), 14)
    assert decode_hour_manifest(storage.read_bytes(manifest_key)) == manifest
    assert storage.root.joinpath(pack_key).is_file()
    assert spool.marker_path(hour).exists()

    # Shipping the same hour again reads the existing objects back and matches them.
    spool.marker_path(hour).unlink()
    storage.reads.clear()
    assert spool.ship_hour(storage, "", hour, "trip_updates") == manifest
    assert sorted(storage.reads) == sorted([pack_key, manifest_key])


def test_ship_hour_refuses_a_different_existing_object_and_leaves_no_marker(tmp_path):
    storage = LocalBronzeStorage("local", tmp_path / "raw")
    storage.root.mkdir()
    spool = RawSpool(tmp_path / "spool", CITY, max_bytes=1 << 30)
    at = datetime(2026, 11, 23, 14, 5, tzinfo=UTC)
    spool_capture(spool, "trip_updates", at, b"payload")
    hour = SpoolHour("trip_updates", at.date(), 14)
    _, manifest_key = hour_keys(CITY, "trip_updates", at.date(), 14)
    storage.put_bytes_if_absent(b"someone else", manifest_key)
    with pytest.raises(raw_spool.SpoolError, match="different object"):
        spool.ship_hour(storage, "", hour, "trip_updates")
    assert not spool.marker_path(hour).exists()


# Capture worker with a spool


def _store_schedule(storage, paths, base, tmp_path):
    schedule = tmp_path / f"schedule-{storage.root.name}"
    schedule.write_bytes(paths["/GTFS.zip"])
    storage.put_if_absent(
        schedule,
        build_static_object_storage_path(
            CITY, "static_schedule", NOW, base + "/GTFS.zip", sha256(paths["/GTFS.zip"]).hexdigest()
        ),
    )


def _capture(manifest, clock, storage, *, seconds=95, **kwargs):
    clock.elapsed = 0
    clock.adjustment = timedelta()
    runner = CaptureRunner(manifest, storage, clock=clock, wall=clock.wall, **kwargs)
    _run_until(runner, clock, seconds)
    clock.adjustment = timedelta(hours=1)
    runner.maintain(final=True)
    clock.adjustment = timedelta()
    return runner


def _clean_rows(raw, clean, monkeypatch):
    """Rows of every clean table, plus the day's Parquet checksums.

    Month folders fold in each day manifest, whose build time differs per run,
    so their hash segment is dropped from the comparison key.
    """
    undated = clean_days.declaration_for(CITY).model_copy(update={"clean_days_from": None})
    monkeypatch.setattr(clean_days, "declaration_for", lambda _: undated)
    day = NOW.date().isoformat()
    run_clean_days(CITY, str(raw), str(clean), selection=(day, day))
    rows = {}
    with duckdb.connect() as db:
        for path in sorted(clean.rglob("*.parquet")):
            key = re.sub(r"-[0-9a-f]{16}(?=/)", "", path.relative_to(clean).as_posix())
            rows[key] = db.execute(
                "SELECT CAST(t AS VARCHAR) AS r FROM read_parquet(?) t ORDER BY r", [str(path)]
            ).fetchall()
    assert rows
    files = json.loads(next(clean.glob(f"{CITY}/{day}/v*/manifest.json")).read_bytes())["files"]
    return rows, files


def _inputs(storage, manifest):
    _, captures = day_captures(
        storage, "", manifest, NOW - timedelta(hours=1), NOW + timedelta(hours=2)
    )
    return [
        (type(c).__name__, c.feed, c.captured_at_utc, c.attempt_id, getattr(c, "payload", None))
        for c in captures
    ]


def test_hourly_packs_match_per_poll_objects_for_clean_days(feeds, tmp_path, monkeypatch):  # noqa: F811
    manifest, clock, calls, _, paths, base = feeds
    legacy = LocalBronzeStorage("local", tmp_path / "legacy")
    packed = LocalBronzeStorage("local", tmp_path / "packed")
    dual = LocalBronzeStorage("local", tmp_path / "dual")
    for storage in (legacy, packed, dual):
        storage.root.mkdir()
        _store_schedule(storage, paths, base, tmp_path)
    _capture(manifest, clock, legacy)
    spool_root = tmp_path / "spool"
    runner = _capture(manifest, clock, packed, spool=RawSpool(spool_root, CITY, max_bytes=1 << 30))
    _capture(
        manifest,
        clock,
        dual,
        spool=RawSpool(tmp_path / "dual-spool", CITY, max_bytes=1 << 30),
        dual_write=True,
    )

    # Realtime captures reach raw storage only as one pack and manifest per feed-hour.
    keys = sorted(packed.list_keys(""))
    assert not [k for k in keys if "/captured_at_utc=" in k]
    hour = NOW.hour
    for feed in ("trip_updates", "vehicle_positions", "service_alerts"):
        pack_key, manifest_key = hour_keys(CITY, feed, NOW.date(), hour)
        assert pack_key in keys and manifest_key in keys
    assert len([k for k in keys if k.startswith("packs/v2/")]) == 6
    heartbeat = json.loads(packed.read_bytes(f"heartbeats/v1/{CITY}.json"))
    assert heartbeat["feeds"]["vehicle_positions"]["status"] == "active"
    assert heartbeat["feeds"]["vehicle_positions"]["last_capture_at_utc"] is not None
    assert all(
        (spool_root / CITY / f / "packed" / f"{NOW:%Y-%m-%dT%H}.json").exists()
        for f in runner.feed_kinds
    )

    legacy_inputs = _inputs(legacy, manifest)
    assert legacy_inputs and _inputs(packed, manifest) == legacy_inputs
    # During dual writes each capture exists twice and is read once.
    assert _inputs(dual, manifest) == legacy_inputs
    expected = _clean_rows(legacy.root, tmp_path / "clean-legacy", monkeypatch)
    assert _clean_rows(packed.root, tmp_path / "clean-packed", monkeypatch) == expected
    assert _clean_rows(dual.root, tmp_path / "clean-dual", monkeypatch) == expected

    # The live publisher reads fresh captures from the spool with no raw storage request.
    reader = LivePublisher(manifest, Unlisted("local", packed.root), raw_spool=spool_root)
    live = reader.poll(NOW + timedelta(seconds=96))
    assert live.vehicle_positions and all(f.captured_at for f in live.feeds.values())
    assert not any(f.read_failed for f in live.feeds.values())


def test_live_reader_falls_back_to_raw_storage_without_a_fresh_spool(tmp_path):
    manifest = load_provider_manifest(CONFIG / f"{CITY}.yaml")
    _, samples = write_samples(tmp_path, NOW)
    raw = LocalBronzeStorage("local", tmp_path / "raw")
    raw.root.mkdir()
    payload = samples["vehicle_positions"].read_bytes()
    digest = sha256(payload).hexdigest()
    raw.put_bytes_if_absent(
        payload, build_realtime_object_storage_path(CITY, "vehicle_positions", NOW, digest)
    )
    missing = LivePublisher(manifest, raw, raw_spool=tmp_path / "absent")
    assert missing.poll(NOW + timedelta(seconds=5)).feeds["vehicle_positions"].captured_at
    stale = RawSpool(tmp_path / "spool", CITY, max_bytes=1 << 30)
    old = NOW - timedelta(minutes=50)
    spool_capture(stale, "vehicle_positions", old, payload)
    reader = LivePublisher(manifest, raw, raw_spool=tmp_path / "spool")
    status = reader.poll(NOW + timedelta(seconds=5)).feeds["vehicle_positions"]
    assert status.captured_at == NOW.isoformat()


@pytest.mark.parametrize(
    ("status", "age"),
    [("not_scheduled", timedelta(minutes=55)), ("failed", timedelta(seconds=30))],
)
def test_live_reader_makes_no_raw_listing_while_the_worker_spools_without_fresh_captures(
    tmp_path, status, age
):
    manifest = load_provider_manifest(CONFIG / f"{CITY}.yaml")
    _, samples = write_samples(tmp_path, NOW)
    payload = samples["vehicle_positions"].read_bytes()
    spool = RawSpool(tmp_path / "spool", CITY, max_bytes=1 << 30)
    spool_capture(spool, "vehicle_positions", NOW - timedelta(hours=3), payload)
    now = NOW + timedelta(seconds=5)
    for feed in ("trip_updates", "vehicle_positions", "service_alerts"):
        spool.record_poll(feed, now - age, status)
    # A quiet hour or a failing source leaves nothing newer in raw storage either.
    reader = LivePublisher(manifest, Unlisted("local", tmp_path / "raw"), raw_spool=spool.root)
    live = reader.poll(now)
    assert not any(feed.read_failed for feed in live.feeds.values())
    assert not any(feed.captured_at for feed in live.feeds.values())


def test_live_reader_reads_raw_storage_once_the_spool_stops_recording_polls(tmp_path):
    manifest = load_provider_manifest(CONFIG / f"{CITY}.yaml")
    _, samples = write_samples(tmp_path, NOW)
    raw = LocalBronzeStorage("local", tmp_path / "raw")
    raw.root.mkdir()
    payload = samples["vehicle_positions"].read_bytes()
    raw.put_bytes_if_absent(
        payload,
        build_realtime_object_storage_path(
            CITY, "vehicle_positions", NOW, sha256(payload).hexdigest()
        ),
    )
    spool = RawSpool(tmp_path / "spool", CITY, max_bytes=1 << 30)
    # A paused poll older than an hour: the worker no longer spools this feed.
    spool.record_poll("vehicle_positions", NOW - timedelta(minutes=70), "not_scheduled")
    reader = LivePublisher(manifest, raw, raw_spool=spool.root)
    status = reader.poll(NOW + timedelta(seconds=5)).feeds["vehicle_positions"]
    assert status.captured_at == NOW.isoformat()


def test_quiet_hours_pause_realtime_polls_and_pack_not_scheduled(feeds, tmp_path):  # noqa: F811
    manifest, clock, calls, _, _, _ = feeds
    # NOW is 13:00 in Toronto.
    quiet = CaptureQuietHours(start_local=time(12), end_local=time(14))
    manifest = manifest.model_copy(update={"capture_quiet_hours": quiet})
    storage = LocalBronzeStorage("local", tmp_path / "raw")
    storage.root.mkdir()
    spool = RawSpool(tmp_path / "spool", CITY, max_bytes=1 << 30)
    runner = CaptureRunner(manifest, storage, clock=clock, wall=clock.wall, spool=spool)
    _run_until(runner, clock, 300)
    assert not [path for _, path, _ in calls if path != "/GTFS.zip"]
    assert {p.status for p in runner.polls if p.feed.endpoint_key != "static_schedule"} == {
        "not_scheduled"
    }
    clock.adjustment = timedelta(hours=1)
    runner.maintain(final=True)
    heartbeat = json.loads(storage.read_bytes(f"heartbeats/v1/{CITY}.json"))
    assert heartbeat["feeds"]["trip_updates"]["status"] == "not_scheduled"
    pack_key, manifest_key = hour_keys(CITY, "trip_updates", NOW.date(), NOW.hour)
    hour = decode_hour_manifest(storage.read_bytes(manifest_key))
    assert hour.pack is None and not storage.exists(pack_key)
    assert [p.status for p in hour.polls] == ["not_scheduled"]
    # The next wake is the next UTC hour (14:00 local, the window end), but the
    # worker still wakes to refresh its remote heartbeat during the pause.
    due = {p.feed.endpoint_key: p.due for p in runner.polls}
    assert due["trip_updates"] >= 3600
    clock.adjustment = timedelta()
    assert 0 < runner.step() <= 900


def test_quiet_hours_with_an_interval_poll_slowly(feeds, tmp_path):  # noqa: F811
    manifest, clock, calls, _, _, _ = feeds
    quiet = CaptureQuietHours(start_local=time(12), end_local=time(14), interval_seconds=120)
    manifest = manifest.model_copy(update={"capture_quiet_hours": quiet})
    storage = LocalBronzeStorage("local", tmp_path)
    runner = CaptureRunner(manifest, storage, clock=clock, wall=clock.wall)
    _run_until(runner, clock, 300)
    times = [elapsed for elapsed, path, _ in calls if path == "/trip_updates"]
    assert len(times) == 3 and all(b - a >= 120 for a, b in zip(times, times[1:], strict=False))


@pytest.mark.parametrize(
    ("local", "inside"),
    [
        (time(1, 29), False),
        (time(1, 30), True),
        (time(3), True),
        (time(4, 29), True),
        (time(4, 30), False),
        (time(23), False),
    ],
)
def test_quiet_hours_wrap_and_local_timezone(local, inside):
    quiet = CaptureQuietHours(start_local=time(1, 30), end_local=time(4, 30))
    at = datetime.combine(NOW.date(), local, tzinfo=ZONE).astimezone(UTC)
    assert in_quiet_hours(quiet, ZONE, at) is inside
    night = CaptureQuietHours(start_local=time(23), end_local=time(5))
    assert in_quiet_hours(night, ZONE, datetime(2026, 11, 24, 4, tzinfo=UTC))  # 23:00 local
    assert in_quiet_hours(night, ZONE, datetime(2026, 11, 24, 9, tzinfo=UTC))  # 04:00 local
    assert not in_quiet_hours(night, ZONE, datetime(2026, 11, 24, 10, tzinfo=UTC))  # 05:00
    end = quiet_hours_end(night, ZONE, datetime(2026, 11, 24, 4, tzinfo=UTC))
    assert end == datetime(2026, 11, 24, 10, tzinfo=UTC)


# HTTP 429 and rate-limit groups


def test_retry_after_is_parsed_and_capped():
    now = datetime(2026, 11, 23, 18, tzinfo=UTC)
    assert parse_retry_after("120", now) == 120
    assert parse_retry_after("Mon, 23 Nov 2026 18:02:00 GMT", now) == 120
    assert parse_retry_after("Mon, 23 Nov 2026 17:00:00 GMT", now) == 0
    assert parse_retry_after("soon", now) is None
    assert parse_retry_after(None, now) is None
    assert parse_retry_after("9" * 11, now) is None
    # A daily quota's Retry-After never pauses capture for a day.
    assert backoff_after_429(86_400, 1) == 300
    assert backoff_after_429(5, 1) == 60
    assert [backoff_after_429(None, n) for n in (1, 2, 3, 4, 8)] == [60, 120, 240, 300, 300]
    assert backoff_after_429(86_400, 1, cap=900) == 900


def test_a_429_pauses_only_its_group_and_never_for_the_quota_window(feeds, tmp_path):  # noqa: F811
    manifest, clock, calls, failed, _, _ = feeds
    day = CaptureDownloadLimit(requests=100_000, window_seconds=86_400)
    shared = manifest.feeds["trip_updates"].model_copy(update={"rate_limit_group": "shared"})
    manifest = manifest.model_copy(
        update={
            "capture_download_limit": CaptureDownloadLimit(requests=1000, window_seconds=600),
            "capture_rate_limit_groups": {"shared": day},
            "feeds": {**manifest.feeds, "trip_updates": shared},
        }
    )
    failed["/trip_updates"] = 429
    storage = LocalBronzeStorage("local", tmp_path / "raw")
    storage.root.mkdir()
    rate = tmp_path / "rate.json"
    runner = CaptureRunner(manifest, storage, clock=clock, wall=clock.wall, rate_state=rate)
    _run_until(runner, clock, 1)
    assert set(runner.paused_until) == {"shared"}
    assert runner.paused_until["shared"] - clock.elapsed <= 60
    _run_until(runner, clock, 200)
    trip_times = [t for t, path, _ in calls if path == "/trip_updates"]
    vehicle_times = [t for t, path, _ in calls if path == "/vehicle_positions"]
    assert trip_times[:3] == [0, 60, 180]
    assert len(vehicle_times) >= 6
    assert rate.exists() and (tmp_path / "rate.shared.json").exists()


def test_budget_groups_do_not_hold_up_other_feeds(feeds, tmp_path):  # noqa: F811
    manifest, clock, calls, _, _, _ = feeds
    shared = manifest.feeds["trip_updates"].model_copy(update={"rate_limit_group": "shared"})
    manifest = manifest.model_copy(
        update={
            "capture_download_limit": None,
            "capture_rate_limit_groups": {
                "shared": CaptureDownloadLimit(requests=1, window_seconds=3600)
            },
            "feeds": {**manifest.feeds, "trip_updates": shared},
        }
    )
    storage = LocalBronzeStorage("local", tmp_path / "raw")
    storage.root.mkdir()
    runner = CaptureRunner(manifest, storage, clock=clock, wall=clock.wall)
    _run_until(runner, clock, 125)
    assert len([t for t, path, _ in calls if path == "/trip_updates"]) == 1
    assert len([t for t, path, _ in calls if path == "/vehicle_positions"]) == 5


# Coverage spacing


def _poll(seconds):
    return PollFacts(
        "trip_updates", NOW + timedelta(seconds=seconds), "stored", None, None, None, 1, True
    )


def test_max_gap_seconds_widens_covered_intervals():
    polls = [_poll(0), _poll(150), _poll(300)]
    assert len(covered_intervals(polls)) == 3
    wide = covered_intervals(polls, max_gap_seconds=300)
    assert [(i.start_utc, i.end_utc, i.usable_poll_count) for i in wide] == [
        (NOW, NOW + timedelta(seconds=300), 3)
    ]
    with pytest.raises(ValueError):
        covered_intervals(polls, max_gap_seconds=0)


# Deployment


def test_update_capture_provisions_a_static_account_despite_a_dynamic_user(tmp_path):
    function = _extract_function(
        CAPTURE_SCRIPT.read_text(encoding="utf-8"), "provision_capture_account"
    )
    assert "getent -s files group transit-capture" in function
    assert "getent -s files passwd transit-capture" in function
    harness = (
        "set -euo pipefail\n"
        'work=$WORK_DIR; command -v cygpath >/dev/null 2>&1 && work=$(cygpath -u "$WORK_DIR")\n'
        'log="$work/calls.log"; : >"$log"\n'
        # nss-systemd answers for the DynamicUser while the old unit runs;
        # the local files do not know the account yet.
        "getent() { [[ $1 == -s ]] && return 2; return 0; }\n"
        'groupadd() { echo "groupadd $*" >>"$log"; }\n'
        'useradd() { echo "useradd $*" >>"$log"; }\n'
        'install() { echo "install $*" >>"$log"; }\n'
        "spool=/var/lib/transit-capture/spool\n"
        f"{function}\n"
        "provision_capture_account\n"
        'cat "$log"\n'
    )
    result = subprocess.run(
        [_find_bash(), "-c", harness],
        env={**os.environ, "WORK_DIR": str(tmp_path)},
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert "groupadd --system transit-capture" in result.stdout
    assert "useradd --system --gid transit-capture" in result.stdout
    assert "install -d -m 0755 -o transit-capture -g transit-capture" in result.stdout


def test_units_share_the_spool_with_a_static_account():
    ops = CAPTURE_SCRIPT.parent
    capture = (ops / "transit-capture@.service").read_text(encoding="utf-8")
    assert "DynamicUser=yes" not in capture
    assert "User=transit-capture" in capture and "UMask=0022" in capture
    assert "EnvironmentFile=-/etc/transit-capture/spool.env" in capture
    assert "ReadWritePaths=-/var/lib/transit-capture/spool" in capture
    for unit in ("transit-live@.service", "transit-clean-days.service"):
        text = (ops / unit).read_text(encoding="utf-8")
        assert "ReadOnlyPaths=-/var/lib/transit-capture/spool" in text


def test_schedule_check_reads_an_optional_city_environment():
    schedule = (CAPTURE_SCRIPT.parent / "transit-schedule-capture@.service").read_text(
        encoding="utf-8"
    )
    lines = schedule.splitlines()
    # Keyed static sources get their secret; a keyless city without a file still starts.
    assert "EnvironmentFile=-/etc/transit-capture/%i.env" in lines
    assert "EnvironmentFile=/etc/transit-capture/%i.env" not in lines
    assert "EnvironmentFile=/etc/transit-capture/r2-write.env" in lines


@pytest.mark.parametrize(("declared", "used"), [(None, 120), (300, 300)])
def test_clean_days_use_the_declared_max_gap(monkeypatch, declared, used):
    from transit_ops import clean_day_inputs

    manifest = load_provider_manifest(CONFIG / f"{CITY}.yaml")
    realtime = manifest.realtime.model_copy(update={"max_gap_seconds": declared})
    manifest = manifest.model_copy(update={"realtime": realtime})
    seen = {}

    class Stop(Exception):
        pass

    def build(*_args, **kwargs):
        seen.update(kwargs)
        raise Stop

    class Schedule:
        route_types: dict[str, int] = {}
        timezone = ZONE
        search_routes: tuple[dict[str, object], ...] = ()

    monkeypatch.setattr(clean_day_inputs, "build_clean_day", build)
    with pytest.raises(Stop):
        clean_day_inputs.clean_from_inputs(manifest, NOW.date(), {NOW.date(): Schedule()}, [])
    assert seen["max_gap_seconds"] == used


@pytest.mark.parametrize("declared", [None, 300, 360])
def test_clean_day_receipt_records_only_a_declared_max_gap(monkeypatch, declared):
    from types import SimpleNamespace

    from transit_ops import clean_day_inputs

    manifest = load_provider_manifest(CONFIG / f"{CITY}.yaml")
    realtime = manifest.realtime.model_copy(update={"max_gap_seconds": declared})
    manifest = manifest.model_copy(update={"realtime": realtime})

    class Schedule:
        route_types: dict[str, int] = {}
        timezone = ZONE
        search_routes: tuple[dict[str, object], ...] = ()
        schedule_id_prefix = None

    def build(*_args, **_kwargs):
        return SimpleNamespace(feed_polls=(), endpoint_idle={})

    monkeypatch.setattr(clean_day_inputs, "build_clean_day", build)
    result = clean_day_inputs.clean_from_inputs(
        manifest, NOW.date(), {NOW.date(): Schedule()}, []
    )
    # An undeclared spacing leaves the receipt byte-identical to earlier ones.
    recorded = result.scorecard_declaration
    assert recorded.get("max_gap_seconds") == declared
    assert ("max_gap_seconds" in recorded) is (declared is not None)


def test_zstd_output_is_bounded_per_chunk_and_extra_frames_fail():
    from transit_ops import history

    items = [b"\0" * (2 << 20), b"\0" * (2 << 20)]
    data, result = zstd_pack(items)
    assert len(data) < 4096
    stream = result.streams[0]
    chunks = list(history.pack._decoded_zstd(io.BytesIO(data), stream))
    assert max(map(len, chunks)) <= history.pack._CHUNK
    assert sum(map(len, chunks)) == sum(map(len, items))
    # A second, valid frame inside the declared size is refused, not ignored.
    extra = zstd_pack([b"x"])[0]
    longer = StreamEntry(0, 0, len(data) + len(extra), stream.source_bytes, 0, 2)
    with pytest.raises(PackCorrupt, match="follow"):
        list(read_pack(io.BytesIO(data + extra), [longer], result.captures, codec="zstd"))
    # A frame that claims less original data than it holds stops at the limit.
    short = StreamEntry(0, 0, len(data), stream.source_bytes - 1, 0, 2)
    with pytest.raises(PackCorrupt):
        list(read_pack(io.BytesIO(data), [short], result.captures, codec="zstd"))
    truncated = StreamEntry(0, 0, len(data) - 8, stream.source_bytes, 0, 2)
    with pytest.raises(PackCorrupt):
        list(read_pack(io.BytesIO(data[:-8]), [truncated], result.captures, codec="zstd"))


def test_spool_ships_and_prunes_oldest_hours_first_across_feeds(tmp_path):
    storage = LocalBronzeStorage("local", tmp_path / "raw")
    storage.root.mkdir()
    spool = RawSpool(tmp_path / "spool", CITY, max_bytes=1 << 30)
    day = datetime(2026, 11, 22, tzinfo=UTC)
    stamps = [
        ("vehicle_positions", day.replace(hour=3)),
        ("trip_updates", day.replace(hour=9)),
        ("vehicle_positions", day.replace(hour=9)),
        ("alerts_feed", day + timedelta(days=1, hours=1)),
        ("trip_updates", day + timedelta(days=1)),
    ]
    for feed, at in stamps:
        spool_capture(spool, feed, at + timedelta(minutes=1), f"{feed} {at}".encode())
    now = day + timedelta(days=1, hours=5)
    order = [(h.day, h.hour, h.feed) for h in spool.pending_hours(now)]
    assert order == sorted((at.date(), at.hour, feed) for feed, at in stamps)
    kinds = {feed: "trip_updates" for feed, _ in stamps}
    shipped, failed = spool.flush(storage, kinds, before=now)
    assert not failed
    assert [(m.utc_date, m.utc_hour) for m in shipped] == [
        (at.date(), at.hour) for _, at in sorted(stamps, key=lambda s: (s[1], s[0]))
    ]
    # Pruning frees the oldest verified hour first, whatever its feed is named.
    first = sorted(stamps, key=lambda s: s[1])[0]
    spool.max_bytes = spool.used_bytes() - 1
    spool.prune(storage, now=now)
    remaining = {(h.feed, h.start) for f in spool.feeds() for h in spool.hours(f)}
    assert (first[0], first[1]) not in remaining
    assert len(remaining) == len(stamps) - 1


def test_quiet_hours_end_finds_the_repeated_hour_on_a_fall_back_night():
    quiet = CaptureQuietHours(start_local=time(0, 30), end_local=time(1, 30))
    # 06:15 UTC on 2026-11-01 is 01:15 EST, the second 01:15 of the night.
    at = datetime(2026, 11, 1, 6, 15, tzinfo=UTC)
    assert in_quiet_hours(quiet, ZONE, at)
    assert quiet_hours_end(quiet, ZONE, at) == datetime(2026, 11, 1, 6, 30, tzinfo=UTC)
    first = datetime(2026, 11, 1, 5, 15, tzinfo=UTC)  # 01:15 EDT
    assert quiet_hours_end(quiet, ZONE, first) == datetime(2026, 11, 1, 5, 30, tzinfo=UTC)


def test_update_capture_moves_dynamic_user_state_and_restores_it_on_rollback(tmp_path):
    text = CAPTURE_SCRIPT.read_text(encoding="utf-8")
    functions = "\n".join(
        _extract_function(text, name) for name in ("migrate_state_dirs", "restore_state_dirs")
    )
    harness = (
        "set -euo pipefail\n"
        'work=$WORK_DIR; command -v cygpath >/dev/null 2>&1 && work=$(cygpath -u "$WORK_DIR")\n'
        'state_root="$work/var/lib"; log="$work/calls.log"; : >"$log"\n'
        'mkdir -p "$state_root/private/transit-capture-stm"\n'
        'mkdir -p "$state_root/transit-capture-octranspo"\n'
        'echo "[1,2]" >"$state_root/private/transit-capture-stm/rate.json"\n'
        'ln -s private/transit-capture-stm "$state_root/transit-capture-stm"\n'
        '[[ -L "$state_root/transit-capture-stm" ]] || { echo NOSYMLINK; exit 0; }\n'
        'systemctl() { echo "systemctl $*" >>"$log"; }\n'
        'chown() { echo "chown $*" >>"$log"; }\n'
        "cities=(stm octranspo)\nmigrated=()\n"
        f"{functions}\n"
        "migrate_state_dirs\n"
        'echo "MIGRATED:${migrated[*]}"\n'
        '[[ -d "$state_root/transit-capture-stm" && ! -L "$state_root/transit-capture-stm" ]]'
        " && echo MOVED\n"
        '[[ ! -e "$state_root/private/transit-capture-stm" ]] && echo PRIVATE_GONE\n'
        'cat "$state_root/transit-capture-stm/rate.json"\n'
        "restore_state_dirs\n"
        '[[ -L "$state_root/transit-capture-stm" ]] && echo RELINKED\n'
        'cat "$state_root/private/transit-capture-stm/rate.json"\n'
        'cat "$log"\n'
    )
    env = {**os.environ, "WORK_DIR": str(tmp_path)}
    if sys.platform == "win32":
        env["MSYS"] = "winsymlinks:native"
    result = subprocess.run(
        [_find_bash(), "-c", harness], env=env, capture_output=True, text=True, check=False
    )
    assert result.returncode == 0, result.stderr
    if "NOSYMLINK" in result.stdout:
        pytest.skip("This host cannot create symbolic links")
    out = result.stdout
    # Only the city with DynamicUser state moves; its rate state survives both ways.
    assert "MIGRATED:stm\n" in out
    assert "MOVED" in out and "PRIVATE_GONE" in out and "RELINKED" in out
    assert out.count("[1,2]") == 2
    assert "systemctl stop transit-capture@stm.service" in out
    assert "chown -R transit-capture:transit-capture" in out
    assert "octranspo" not in out.split("MIGRATED:")[1].split("\n")[0]
    # The rollback restores the state before the old unit is restarted.
    cleanup = _extract_function(text, "cleanup")
    assert cleanup.index("restore_state_dirs") < cleanup.index('activate "$previous"')
    main = text[text.index("switch_attempted=true\n") :]
    assert main.index("migrate_state_dirs") < main.index("systemctl restart")


# Spool retention: byte quota and age limit

RETENTION_NOW = datetime(2026, 11, 23, 18, 30, tzinfo=UTC)
RETENTION_ENV = (SPOOL_MAX_MIB_ENV, SPOOL_MAX_HOURS_ENV)


@pytest.fixture
def no_retention_env(monkeypatch):
    for name in RETENTION_ENV:
        monkeypatch.delenv(name, raising=False)
    return monkeypatch


def _retention_spool(tmp_path, hours, shipped, **limits):
    storage = LocalBronzeStorage("local", tmp_path / "raw")
    storage.root.mkdir()
    spool = RawSpool(tmp_path / "spool", CITY, **{"max_bytes": 1 << 30, **limits})
    for hour in hours:
        at = RETENTION_NOW.replace(hour=hour, minute=5)
        spool_capture(spool, "trip_updates", at, f"payload {hour}".encode())
    for hour in shipped:
        spool.ship_hour(
            storage, "", SpoolHour("trip_updates", RETENTION_NOW.date(), hour), "trip_updates"
        )
    return spool, storage


def _hours_left(spool):
    return sorted(hour.hour for hour in spool.hours("trip_updates"))


def test_age_limit_prunes_old_verified_hours_under_the_byte_quota(tmp_path):
    # Hour 10 was never packed and hour 9's manifest is gone from raw storage.
    hours = range(8, 19)
    spool, storage = _retention_spool(
        tmp_path, hours, [h for h in range(8, 18) if h != 10], max_packed_hours=6
    )
    storage.root.joinpath(hour_keys(CITY, "trip_updates", RETENTION_NOW.date(), 9)[1]).unlink()
    assert spool.used_bytes() < spool.max_bytes

    freed, over = spool.prune(storage, now=RETENTION_NOW)

    assert freed > 0 and over == 0
    # Six UTC hours stay: 13:00 to the current 18:00.
    assert _hours_left(spool) == [9, 10, 13, 14, 15, 16, 17, 18]
    assert spool.pending_hours(RETENTION_NOW) == [
        SpoolHour("trip_updates", RETENTION_NOW.date(), 10)
    ]
    polls = spool.feed_dir("trip_updates") / "polls"
    assert sorted(p.name[11:13] for p in polls.iterdir()) == [
        "09", "10", "13", "14", "15", "16", "17", "18"
    ]  # fmt: skip
    # A second pass has nothing left to free.
    assert spool.prune(storage, now=RETENTION_NOW) == (0, 0)


def test_shortest_age_limit_keeps_the_current_and_previous_hours(tmp_path):
    # Even packed and verified, the current and previous hours stay.
    spool, storage = _retention_spool(tmp_path, range(14, 19), range(14, 19), max_packed_hours=2)
    spool.prune(storage, now=RETENTION_NOW)
    assert _hours_left(spool) == [17, 18]


def test_no_age_limit_prunes_only_above_the_byte_quota(tmp_path):
    retention = SpoolRetention(max_mib=1, max_hours=0)
    assert retention.max_packed_hours is None
    spool, storage = _retention_spool(
        tmp_path, range(8, 19), range(8, 18), max_bytes=retention.max_bytes
    )
    assert spool.prune(storage, now=RETENTION_NOW) == (0, 0)
    assert _hours_left(spool) == list(range(8, 19))

    spool.max_bytes = spool.used_bytes() - 1
    freed, over = spool.prune(storage, now=RETENTION_NOW)
    assert freed > 0 and over == 0
    assert _hours_left(spool) == list(range(9, 19))


def test_byte_quota_still_prunes_inside_the_age_limit(tmp_path, caplog):
    spool, storage = _retention_spool(
        tmp_path, range(8, 19), range(8, 18), max_bytes=1, max_packed_hours=6
    )
    with caplog.at_level("ERROR", logger="transit_ops.raw_spool"):
        freed, over = spool.prune(storage, now=RETENTION_NOW)
    # Hours 13 to 16 are young enough but the spool is over quota; 17 and 18 stay.
    assert freed > 0 and over > 0
    assert _hours_left(spool) == [17, 18]
    assert "over its quota" in caplog.text


@pytest.mark.parametrize(("max_mib", "max_hours"), [(1, 0), (1, 2), (1024, 6), (50_000, 720)])
def test_spool_retention_accepts_valid_limits(max_mib, max_hours):
    retention = SpoolRetention(max_mib=max_mib, max_hours=max_hours)
    assert retention.max_bytes == max_mib * 1024 * 1024
    assert retention.max_packed_hours == (max_hours or None)
    spool = retention.open(Path("spool"), CITY)
    assert (spool.max_bytes, spool.max_packed_hours) == (
        retention.max_bytes,
        retention.max_packed_hours,
    )


@pytest.mark.parametrize(
    ("max_mib", "max_hours", "names"),
    [(0, 6, SPOOL_MAX_MIB_ENV), (-1, 6, SPOOL_MAX_MIB_ENV), (1024, 1, SPOOL_MAX_HOURS_ENV)]
    + [(1024, -1, SPOOL_MAX_HOURS_ENV)],
)
def test_spool_retention_refuses_invalid_limits(max_mib, max_hours, names):
    with pytest.raises(ValueError, match=names):
        SpoolRetention(max_mib=max_mib, max_hours=max_hours)


@pytest.mark.parametrize("hours", [0, 1, -2])
def test_raw_spool_refuses_an_age_limit_below_two_hours(tmp_path, hours):
    with pytest.raises(ValueError, match="at least 2 hours"):
        RawSpool(tmp_path, CITY, max_bytes=1, max_packed_hours=hours)


def test_default_retention_is_one_gib_and_six_hours():
    assert SpoolRetention() == SpoolRetention(max_mib=1024, max_hours=6)


class _Opened(Exception):
    pass


def _record_retention(monkeypatch):
    seen = []

    def open_spool(self, root, city):
        seen.append(self)
        raise _Opened

    monkeypatch.setattr(SpoolRetention, "open", open_spool)
    return seen


RETENTION_CASES = [
    ({}, [], SpoolRetention(1024, 6)),
    ({SPOOL_MAX_MIB_ENV: "2048", SPOOL_MAX_HOURS_ENV: "0"}, [], SpoolRetention(2048, 0)),
    ({SPOOL_MAX_MIB_ENV: "", SPOOL_MAX_HOURS_ENV: " 12 "}, [], SpoolRetention(1024, 12)),
    (
        {SPOOL_MAX_MIB_ENV: "2048", SPOOL_MAX_HOURS_ENV: "12"},
        ["--spool-max-mib", "64", "--spool-max-hours", "3"],
        SpoolRetention(64, 3),
    ),
    # A flag replaces the environment, so a bad value there is never read.
    ({SPOOL_MAX_HOURS_ENV: "1"}, ["--spool-max-hours", "0"], SpoolRetention(1024, 0)),
]
INVALID_RETENTION = [
    ({SPOOL_MAX_MIB_ENV: "0"}, [], f"{SPOOL_MAX_MIB_ENV} must be a positive"),
    ({SPOOL_MAX_MIB_ENV: "1.5"}, [], "not a whole number"),
    ({SPOOL_MAX_MIB_ENV: "lots"}, [], f"not a whole number (also read from {SPOOL_MAX_MIB_ENV})"),
    ({SPOOL_MAX_HOURS_ENV: "1"}, [], f"{SPOOL_MAX_HOURS_ENV} must be 0"),
    ({SPOOL_MAX_HOURS_ENV: "-3"}, [], "not a whole number"),
    ({}, ["--spool-max-hours", "1"], f"{SPOOL_MAX_HOURS_ENV} must be 0"),
    ({}, ["--spool-max-mib", "0"], f"{SPOOL_MAX_MIB_ENV} must be a positive"),
]


def _pack_argv(tmp_path, flags):
    return [CITY, "--spool-dir", str(tmp_path / "spool"), "--provider-dir", str(CONFIG), *flags]


@pytest.mark.parametrize(("env", "flags", "expected"), RETENTION_CASES)
def test_pack_raw_spool_reads_limits_from_flags_then_environment(
    no_retention_env, tmp_path, env, flags, expected
):
    for name, value in env.items():
        no_retention_env.setenv(name, value)
    seen = _record_retention(no_retention_env)
    assert raw_spool.main(_pack_argv(tmp_path, flags)) == 1
    assert seen == [expected]


@pytest.mark.parametrize(("env", "flags", "message"), INVALID_RETENTION)
def test_pack_raw_spool_refuses_invalid_limits(
    no_retention_env, tmp_path, capsys, env, flags, message
):
    for name, value in env.items():
        no_retention_env.setenv(name, value)
    seen = _record_retention(no_retention_env)
    with pytest.raises(SystemExit) as raised:
        raw_spool.main(_pack_argv(tmp_path, flags))
    assert raised.value.code == 2
    assert message in capsys.readouterr().err
    assert seen == []


def _capture_argv(tmp_path, flags, *mode):
    return [
        "raw_capture",
        CITY,
        "--spool-dir",
        str(tmp_path / "spool"),
        "--rate-state",
        str(tmp_path / "rate.json"),
        *mode,
        *flags,
    ]


@pytest.mark.parametrize(("env", "flags", "expected"), RETENTION_CASES)
def test_capture_worker_reads_limits_from_flags_then_environment(
    no_retention_env, tmp_path, env, flags, expected
):
    for name, value in env.items():
        no_retention_env.setenv(name, value)
    bronze = tmp_path / "bronze"
    bronze.mkdir()
    no_retention_env.setenv("BRONZE_STORAGE_BACKEND", "local")
    no_retention_env.setenv("BRONZE_LOCAL_ROOT", str(bronze))
    seen = _record_retention(no_retention_env)
    no_retention_env.setattr(sys, "argv", _capture_argv(tmp_path, flags))
    assert raw_capture.main() == 1
    assert seen == [expected]


@pytest.mark.parametrize(("env", "flags", "message"), INVALID_RETENTION)
def test_capture_config_check_refuses_invalid_limits(
    no_retention_env, tmp_path, capsys, env, flags, message
):
    # update-capture.sh runs --check-config with spool.env before restarting workers.
    for name, value in env.items():
        no_retention_env.setenv(name, value)
    no_retention_env.setattr(sys, "argv", _capture_argv(tmp_path, flags, "--check-config"))
    with pytest.raises(SystemExit) as raised:
        raw_capture.main()
    assert raised.value.code == 2
    assert message in capsys.readouterr().err


def test_cli_pack_raw_spool_forwards_only_the_limits_it_was_given(no_retention_env, tmp_path):
    calls = []

    def pack(argv):
        calls.append(argv)
        return 0

    no_retention_env.setattr(raw_spool, "main", pack)
    spool = str(tmp_path / "spool")
    runner = CliRunner()
    assert runner.invoke(app, ["pack-raw-spool", CITY, "--spool-dir", spool]).exit_code == 0
    flags = ["--spool-max-mib", "64", "--spool-max-hours", "0"]
    assert runner.invoke(app, ["pack-raw-spool", CITY, "--spool-dir", spool, *flags]).exit_code == 0
    assert calls == [[CITY, "--spool-dir", spool], [CITY, "--spool-dir", spool, *flags]]


def test_cli_pack_raw_spool_refuses_an_invalid_environment_limit(no_retention_env, tmp_path):
    no_retention_env.setenv(SPOOL_MAX_HOURS_ENV, "1")
    seen = _record_retention(no_retention_env)
    result = CliRunner().invoke(
        app, ["pack-raw-spool", CITY, "--spool-dir", str(tmp_path / "spool")]
    )
    assert result.exit_code == 2
    assert seen == []


def test_capture_rollout_checks_the_spool_limits_before_a_restart():
    ops = CAPTURE_SCRIPT.parent
    unit = (ops / "transit-capture@.service").read_text(encoding="utf-8")
    for name in RETENTION_ENV:
        assert name in unit
    text = CAPTURE_SCRIPT.read_text(encoding="utf-8")
    start = text.index('for city in "$@"; do\n  unit="transit-capture-check')
    check = text[start : text.index("done\n", start)]
    assert "-p EnvironmentFile=-/etc/transit-capture/spool.env" in check
    assert "--check-config" in check
    # The check runs before the switch and the restart of running workers.
    switch = text.index("switch_attempted=true\n")
    assert start < switch < text.index('systemctl restart "${running[@]}"', switch)
