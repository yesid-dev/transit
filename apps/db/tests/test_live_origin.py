import http.client
import json
import os
import re
import socket
import stat
import sys
import threading
from collections.abc import Iterator
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from pathlib import Path

import pytest

from transit_ops.clean_day_inputs import declaration_for
from transit_ops.ingestion.storage import LocalBronzeStorage, S3BronzeStorage
from transit_ops.live.models import (
    FeedStatus,
    LiveSnapshot,
    LiveStopUpdate,
    LiveTripUpdate,
)
from transit_ops.live.origin_server import (
    LiveOriginServer,
    load_token,
    parse_range,
    resolve_public_file,
)
from transit_ops.live.playback import (
    BUNDLE_GENERATIONS,
    BUNDLE_REFRESH_SECONDS,
    LOCAL_HEARTBEAT_SECONDS,
    BundleState,
    LivePublisher,
    PublicLiveDirectory,
    _prune_bundles,
    _publish,
    _publish_trip_scopes,
)

NOW = datetime(2026, 11, 23, 0, 0, 5, tzinfo=UTC)
BUNDLE_FIELD = re.compile(r"trips\.[a-f0-9]{12}\.bin")


def _updates(delay: int) -> tuple[LiveTripUpdate, ...]:
    return (
        LiveTripUpdate(
            trip_id="trip-1",
            route_id="24",
            direction_id=0,
            start_date="20261123",
            start_time="14:00:00",
            relationship=0,
            delay=delay,
            stops=(
                LiveStopUpdate(
                    stop_id="stop-1",
                    sequence=1,
                    arrival=None,
                    departure=int(NOW.timestamp()) + 600,
                    arrival_delay=None,
                    departure_delay=delay,
                    relationship=0,
                ),
            ),
        ),
    )


def _feed(family: str, at: datetime) -> FeedStatus:
    return FeedStatus(
        family=family,
        captured_at=at.isoformat(),
        source_at=at.isoformat(),
        fresh_for_seconds=90,
        source_lag_seconds=0,
        read_failed=False,
        expected_every_seconds=20,
        bytes=128,
    )


def _snapshot(tick: int) -> LiveSnapshot:
    at = NOW + timedelta(seconds=20 * tick)
    return LiveSnapshot(
        city="stm",
        stable_vehicle_ids=None,
        feeds={
            "vehicle_positions": _feed("vehicle_positions", at),
            "trip_updates": _feed("trip_updates", at),
        },
        vehicle_positions=(),
        trip_updates=_updates(tick),
        alerts=None,
    )


class _Stop(Exception):
    pass


def _run_ticks(tmp_path, monkeypatch, ticks, *, fallback=300, fail=None):
    """Run the dual publication loop for ``ticks`` 20-second ticks; return writes per tick."""
    clock = {"tick": 0}
    writes: list[tuple[int, str, str]] = []
    local = PublicLiveDirectory("live-origin", tmp_path / "public")
    remote = LocalBronzeStorage("r2", tmp_path / "r2")

    def tracked(destination, key, body, mime="application/json"):
        where = "local" if destination is local else "r2"
        writes.append((clock["tick"], where, key))
        if fail is not None and fail(clock["tick"], where, key):
            raise OSError("temporary failure")
        return _publish(destination, key, body, mime)

    def advance(_seconds):
        clock["tick"] += 1
        if clock["tick"] >= ticks:
            raise _Stop

    publisher = LivePublisher(
        declaration_for("stm"),
        LocalBronzeStorage("raw", tmp_path / "raw"),
        clock=lambda: NOW + timedelta(seconds=20 * clock["tick"]),
        sleep=advance,
        publish=tracked,
    )
    monkeypatch.setattr(publisher, "poll", lambda _now: _snapshot(clock["tick"]))
    monkeypatch.setattr(
        "transit_ops.live.playback._scheduled_snapshot",
        lambda snap, *args, **kwargs: replace(snap, schedule=None),
    )
    with pytest.raises(_Stop):
        publisher.run(remote, "", once=False, local=local, r2_fallback_seconds=fallback)
    return local, remote, writes


def test_dual_publication_writes_content_addressed_bundles_and_falls_back_every_five_minutes(
    tmp_path, monkeypatch
):
    local, remote, writes = _run_ticks(tmp_path, monkeypatch, 17)

    local_ticks = sorted({tick for tick, where, key in writes if where == "local"})
    remote_ticks = sorted({tick for tick, where, _ in writes if where == "r2"})
    assert local_ticks == list(range(17))
    # First publication, then once 300 s (15 ticks of 20 s) later.
    assert remote_ticks == [0, 15]
    remote_writes = [key for tick, where, key in writes if where == "r2" and tick == 15]
    bundle_key = next(key for key in remote_writes if "/bundles/" in key)
    # Bundle first, then the legacy object older readers range, then the index naming both.
    assert remote_writes == [
        "live/v2/stm.json",
        bundle_key,
        "live/v2/stm/trips.bin",
        "live/v2/stm/trips.json",
    ]

    for storage, legacy in ((local, False), (remote, True)):
        index = json.loads(storage.read_bytes("live/v2/stm/trips.json"))
        snapshot = json.loads(storage.read_bytes("live/v2/stm.json"))
        assert BUNDLE_FIELD.fullmatch(index["bundle"])
        body = storage.read_bytes(f"live/v2/bundles/stm/{index['bundle']}")
        assert index["bundle"] == f"trips.{sha256(body).hexdigest()[:12]}.bin"
        assert datetime.fromisoformat(index["published_at_utc"]).utcoffset() == timedelta(0)
        assert snapshot["published_at_utc"] == snapshot["published_at"]
        assert storage.exists("live/v2/stm/trips.bin") is legacy
        assert (index["etag"] is not None) is legacy
        start, length = index["ranges"]["trip:trip-1"]
        assert json.loads(body[start : start + length])["trip_id"] == "trip-1"
    local_index = json.loads(local.read_bytes("live/v2/stm/trips.json"))
    remote_index = json.loads(remote.read_bytes("live/v2/stm/trips.json"))
    assert local_index["published_at_utc"] > remote_index["published_at_utc"]

    bundles = sorted(path.name for path in (tmp_path / "public/live/v2/bundles/stm").iterdir())
    assert len(bundles) == BUNDLE_GENERATIONS
    assert local_index["bundle"] in bundles
    if sys.platform != "win32":
        for path in (tmp_path / "public").rglob("*"):
            mode = stat.S_IMODE(path.stat().st_mode)
            assert mode & 0o055 == 0o055 if path.is_dir() else mode == 0o644


def test_fallback_retries_the_next_tick_after_a_failed_r2_publication(tmp_path, monkeypatch):
    _, remote, writes = _run_ticks(
        tmp_path,
        monkeypatch,
        3,
        fail=lambda tick, where, key: where == "r2" and tick == 0 and key.endswith(".json"),
    )
    assert sorted({tick for tick, where, _ in writes if where == "r2"}) == [0, 1]
    assert remote.exists("live/v2/stm/trips.json")


def test_zero_fallback_publishes_r2_every_tick_and_deletes_replaced_r2_bundles(
    tmp_path, monkeypatch
):
    _, remote, writes = _run_ticks(tmp_path, monkeypatch, 5, fallback=0)
    assert sorted({tick for tick, where, _ in writes if where == "r2"}) == [0, 1, 2, 3, 4]
    index = json.loads(remote.read_bytes("live/v2/stm/trips.json"))
    on_r2 = {path.name for path in (tmp_path / "r2/live/v2/bundles/stm").iterdir()}
    assert len(on_r2) == BUNDLE_GENERATIONS
    assert index["bundle"] in on_r2


def test_a_failed_r2_bundle_delete_never_withholds_the_publication(tmp_path, monkeypatch):
    def refuse(self, storage_path):
        raise OSError("delete refused")

    monkeypatch.setattr(LocalBronzeStorage, "delete_overwritable", refuse)
    _, remote, writes = _run_ticks(tmp_path, monkeypatch, 5, fallback=0)
    assert sorted({tick for tick, where, _ in writes if where == "r2"}) == [0, 1, 2, 3, 4]
    on_r2 = {path.name for path in (tmp_path / "r2/live/v2/bundles/stm").iterdir()}
    assert len(on_r2) == 5


def test_destination_only_publication_keeps_the_legacy_trip_contract(tmp_path, monkeypatch):
    dest = LocalBronzeStorage("local", tmp_path / "dest")
    publisher = LivePublisher(
        declaration_for("stm"), LocalBronzeStorage("raw", tmp_path / "raw"), clock=lambda: NOW
    )
    monkeypatch.setattr(publisher, "poll", lambda _now: _snapshot(0))
    monkeypatch.setattr(
        "transit_ops.live.playback._scheduled_snapshot",
        lambda snap, *args, **kwargs: replace(snap, schedule=None),
    )
    publisher.run(dest, "", once=True)
    index = json.loads(dest.read_bytes("live/v2/stm/trips.json"))
    assert "bundle" not in index and "published_at_utc" not in index
    assert index["etag"] and dest.exists("live/v2/stm/trips.bin")
    assert not (tmp_path / "dest/live/v2/bundles").exists()


def test_pruning_keeps_three_generations_and_rewrites_a_returning_bundle(tmp_path):
    directory = PublicLiveDirectory("live-origin", tmp_path)
    state = BundleState()
    feed = _feed("trip_updates", NOW)
    names = []
    for step, delay in enumerate((0, 10, 20, 30, 0)):
        _publish_trip_scopes(
            directory,
            "",
            "stm",
            replace(feed, captured_at=(NOW + timedelta(seconds=step)).isoformat()),
            _updates(delay),
            None,
            now=NOW + timedelta(seconds=step),
            bundles=state,
            legacy=False,
        )
        index = json.loads(directory.read_bytes("live/v2/stm/trips.json"))
        names.append(index["bundle"])
        _prune_bundles(directory, "", "stm", state)
        on_disk = {path.name for path in (tmp_path / "live/v2/bundles/stm").iterdir()}
        assert index["bundle"] in on_disk
        assert len(on_disk) == min(step + 1, BUNDLE_GENERATIONS)
    # The first bundle was pruned after the fourth publication and written again on return.
    assert names[0] == names[4]
    assert set(state.generations) == {names[2], names[3], names[4]}


def test_pruning_after_restart_keeps_the_newest_earlier_bundles(tmp_path):
    folder = tmp_path / "live/v2/bundles/stm"
    folder.mkdir(parents=True)
    for offset, name in enumerate(["trips.aaaaaaaaaaaa.bin", "trips.bbbbbbbbbbbb.bin"]):
        (folder / name).write_bytes(b"x")
        os.utime(folder / name, ns=(offset * 10**9, offset * 10**9))
    (folder / ".trips.cccccccccccc.bin.tmp").write_bytes(b"partial")
    (folder / "notes.txt").write_bytes(b"kept")
    state = BundleState(generations=["trips.dddddddddddd.bin", "trips.eeeeeeeeeeee.bin"])
    for name in state.generations:
        (folder / name).write_bytes(b"x")
    removed = _prune_bundles(PublicLiveDirectory("live-origin", tmp_path), "", "stm", state)
    assert removed == ["trips.aaaaaaaaaaaa.bin"]
    assert sorted(path.name for path in folder.iterdir()) == [
        ".trips.cccccccccccc.bin.tmp",
        "notes.txt",
        "trips.bbbbbbbbbbbb.bin",
        "trips.dddddddddddd.bin",
        "trips.eeeeeeeeeeee.bin",
    ]


def test_public_directory_rejects_keys_outside_its_root(tmp_path):
    directory = PublicLiveDirectory("live-origin", tmp_path / "public")
    with pytest.raises(ValueError):
        directory.put_overwrite("../escape.json", b"{}")
    assert not (tmp_path / "escape.json").exists()


@pytest.fixture
def origin(tmp_path) -> Iterator[tuple[LiveOriginServer, Path]]:
    root = tmp_path / "public"
    bundles = root / "live/v2/bundles/stm"
    bundles.mkdir(parents=True)
    (root / "live/v2/stm.json").write_bytes(b'{"city":"stm"}')
    (bundles / "trips.0123456789ab.bin").write_bytes(bytes(range(100)))
    (root / "live/v2/.hidden.json").write_bytes(b"{}")
    (tmp_path / "secret.json").write_bytes(b'{"secret":true}')
    server = LiveOriginServer(("127.0.0.1", 0), root, "s3cret")
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server, root
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def _request(server, path, method="GET", headers=None, token="s3cret"):
    connection = http.client.HTTPConnection(*server.server_address[:2], timeout=5)
    sent = dict(headers or {})
    if token is not None:
        sent["Authorization"] = f"Bearer {token}"
    try:
        connection.request(method, path, headers=sent)
        response = connection.getresponse()
        return response.status, dict(response.getheaders()), response.read()
    finally:
        connection.close()


def test_origin_serves_ranges_with_immutable_bundles_and_uncached_snapshots(origin):
    server, _ = origin
    bundle = "/live/v2/bundles/stm/trips.0123456789ab.bin"
    status, headers, body = _request(server, bundle, headers={"Range": "bytes=10-19"})
    assert status == 206
    assert body == bytes(range(10, 20))
    assert headers["Content-Range"] == "bytes 10-19/100"
    assert headers["Content-Length"] == "10"
    assert headers["Accept-Ranges"] == "bytes"
    assert headers["Cache-Control"] == "public, max-age=31536000, immutable, no-transform"
    assert re.fullmatch(r'"[0-9a-f]+-64"', headers["ETag"])
    etag = headers["ETag"]

    assert _request(server, bundle, headers={"Range": "bytes=-5"})[2] == bytes(range(95, 100))
    assert _request(server, bundle, headers={"Range": "bytes=90-"})[2] == bytes(range(90, 100))
    status, headers, _ = _request(server, bundle, headers={"Range": "bytes=100-120"})
    assert status == 416 and headers["Content-Range"] == "bytes */100"
    assert _request(server, bundle, headers={"If-Match": '"other"'})[0] == 412
    assert _request(server, bundle, headers={"If-Match": etag, "Range": "bytes=0-0"})[0] == 206
    assert _request(server, bundle, headers={"If-None-Match": etag})[0] == 304

    status, headers, body = _request(server, "/live/v2/stm.json")
    assert status == 200 and body == b'{"city":"stm"}'
    assert headers["Cache-Control"] == "no-store, no-transform"
    assert headers["Content-Type"] == "application/json"
    status, headers, body = _request(server, "/live/v2/stm.json", method="HEAD")
    assert status == 200 and body == b"" and headers["Content-Length"] == "14"


def test_origin_requires_the_bearer_token_except_for_health(origin):
    server, _ = origin
    assert _request(server, "/live/v2/stm.json", token=None)[0] == 401
    assert _request(server, "/live/v2/stm.json", token="wrong")[0] == 401
    status, _, body = _request(server, "/healthz", token=None)
    assert status == 200 and json.loads(body) == {"ok": True}


def test_origin_refuses_traversal_hidden_files_other_paths_and_writes(origin, tmp_path):
    server, root = origin
    for path in (
        "/live/v2/../../secret.json",
        "/live/v2/%2e%2e/%2e%2e/secret.json",
        "/live/v2/..%2f..%2fsecret.json",
        "/live/v2/.hidden.json",
        "/live/v2/bundles\\stm\\trips.0123456789ab.bin",
        "/secret.json",
        "/live/v1/stm.json",
        "/live/v2/stm.txt",
        "/live/v2/missing.json",
    ):
        assert _request(server, path)[0] == 404, path
    for method in ("POST", "PUT", "DELETE", "PATCH", "OPTIONS"):
        status, headers, _ = _request(server, "/live/v2/stm.json", method=method)
        assert status == 405 and headers["Allow"] == "GET, HEAD"
    try:
        (root / "live/v2/link.json").symlink_to(tmp_path / "secret.json")
    except OSError:
        pytest.skip("Symbolic links are not available to this account")
    assert _request(server, "/live/v2/link.json")[0] == 404


def test_origin_path_and_range_parsing(tmp_path):
    (tmp_path / "live/v2").mkdir(parents=True)
    (tmp_path / "live/v2/stm.json").write_bytes(b"{}")
    assert resolve_public_file(tmp_path, "/live/v2/stm.json?x=1") == (
        tmp_path / "live/v2/stm.json"
    ).resolve()
    assert resolve_public_file(tmp_path, "/live/v2/") is None
    assert resolve_public_file(tmp_path, "/live/v2/live") is None
    assert parse_range(None, 10) is None
    assert parse_range("bytes=0-1,4-5", 10) is None
    assert parse_range("items=0-1", 10) is None
    assert parse_range("bytes=5-3", 10) is None
    assert parse_range("bytes=2-50", 10) == (2, 9)
    assert parse_range("bytes=-0", 10) is False
    assert parse_range("bytes=10-", 10) is False


def test_origin_token_prefers_the_file_and_fails_closed_on_an_empty_one(tmp_path):
    token_file = tmp_path / "token"
    token_file.write_text("from-file\n", encoding="utf-8")
    environ = {
        "TRANSIT_LIVE_ORIGIN_TOKEN_FILE": str(token_file),
        "TRANSIT_LIVE_ORIGIN_TOKEN": "from-env",
    }
    assert load_token(environ) == "from-file"
    assert load_token({"TRANSIT_LIVE_ORIGIN_TOKEN": "from-env"}) == "from-env"
    assert load_token({}) is None
    token_file.write_text("  ", encoding="utf-8")
    with pytest.raises(ValueError):
        load_token(environ)
    with pytest.raises(OSError):
        load_token({"TRANSIT_LIVE_ORIGIN_TOKEN_FILE": str(tmp_path / "missing")})


def test_linux_units_share_the_public_directory_without_a_dynamic_publisher():
    ops = Path(__file__).resolve().parents[1] / "ops" / "linux"
    live = (ops / "transit-live@.service").read_text(encoding="utf-8")
    origin_unit = (ops / "transit-live-origin.service").read_text(encoding="utf-8")
    script = (ops / "update-live.sh").read_text(encoding="utf-8")
    assert "DynamicUser=yes" not in live
    assert "User=transit-live" in live and "Group=transit-live" in live
    assert "ReadWritePaths=/var/lib/transit-live/public" in live
    assert "--local-dest /var/lib/transit-live/public" in live
    assert "--r2-fallback-seconds ${TRANSIT_LIVE_R2_FALLBACK_SECONDS}" in live
    assert "ReadOnlyPaths=/var/lib/transit-live/public" in origin_unit
    assert "--host 127.0.0.1 --port 8082 --require-token" in origin_unit
    assert "transit-engine" not in origin_unit
    assert "getent -s files group transit-live" in script
    assert "getent -s files passwd transit-live" in script
    assert "useradd --system" in script
    assert "install -d -m 0755 -o transit-live -g transit-live" in script
    assert "EnvironmentFile=-/etc/transit-live/live-publisher.env" in script
    assert "ReadOnlyPaths=-/var/lib/transit-capture/spool" in script
    assert script.index("switch_attempted=true") < script.rindex(
        "systemctl restart transit-live-origin.service"
    ) < script.rindex("switch_attempted=false")


def _raw_exchange(server: LiveOriginServer, payload: bytes) -> bytes:
    host, port = server.server_address[:2]
    with socket.create_connection((host, port), timeout=5) as sock:
        sock.sendall(payload)
        chunks: list[bytes] = []
        while True:
            data = sock.recv(4096)
            if not data:
                break
            chunks.append(data)
        return b"".join(chunks)


def test_origin_closes_connection_on_request_bodies_and_rejects_expect_100(origin):
    server, _ = origin
    smuggled = b"GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n"
    raw = (
        f"POST /live/v2/stm.json HTTP/1.1\r\n"
        f"Host: x\r\n"
        f"Content-Length: {len(smuggled)}\r\n"
        f"\r\n"
    ).encode("ascii") + smuggled
    response = _raw_exchange(server, raw)
    assert response.startswith(b"HTTP/1.1 405 ")
    assert b"Connection: close\r\n" in response
    assert response.count(b"HTTP/1.1 ") == 1

    unauth = (
        f"GET /live/v2/stm.json HTTP/1.1\r\n"
        f"Host: x\r\n"
        f"Content-Length: {len(smuggled)}\r\n"
        f"\r\n"
    ).encode("ascii") + smuggled
    unauth_response = _raw_exchange(server, unauth)
    assert unauth_response.startswith(b"HTTP/1.1 401 ")
    assert b"Connection: close\r\n" in unauth_response
    assert unauth_response.count(b"HTTP/1.1 ") == 1

    expect = (
        b"GET /live/v2/stm.json HTTP/1.1\r\n"
        b"Host: x\r\n"
        b"Authorization: Bearer s3cret\r\n"
        b"Expect: 100-continue\r\n"
        b"\r\n"
    )
    expect_response = _raw_exchange(server, expect)
    assert expect_response.startswith(b"HTTP/1.1 417 ")
    assert b"Connection: close\r\n" in expect_response
    assert b"100 Continue" not in expect_response


def test_quiet_window_refreshes_local_heartbeat_without_r2_timestamp_inversion(
    tmp_path, monkeypatch
):
    clock = {"tick": 0}
    writes: list[tuple[int, str, str]] = []
    local = PublicLiveDirectory("live-origin", tmp_path / "public")
    remote = LocalBronzeStorage("r2", tmp_path / "r2")

    def tracked(destination, key, body, mime="application/json"):
        where = "local" if destination is local else "r2"
        writes.append((clock["tick"], where, key))
        return _publish(destination, key, body, mime)

    def advance(_seconds):
        clock["tick"] += 1
        if clock["tick"] >= 17:
            raise _Stop

    # Snapshot changes once at tick 1 (t=20s), then remains unchanged through tick 16 (t=320s).
    publisher = LivePublisher(
        declaration_for("stm"),
        LocalBronzeStorage("raw", tmp_path / "raw"),
        clock=lambda: NOW + timedelta(seconds=20 * clock["tick"]),
        sleep=advance,
        publish=tracked,
    )
    monkeypatch.setattr(
        publisher, "poll", lambda _now: _snapshot(0 if clock["tick"] == 0 else 1)
    )
    monkeypatch.setattr(
        "transit_ops.live.playback._scheduled_snapshot",
        lambda snap, *args, **kwargs: replace(snap, schedule=None),
    )
    with pytest.raises(_Stop):
        publisher.run(remote, "", once=False, local=local, r2_fallback_seconds=300)

    local_snap = json.loads(local.read_bytes("live/v2/stm.json"))
    r2_snap = json.loads(remote.read_bytes("live/v2/stm.json"))
    expected_change = (NOW + timedelta(seconds=20)).isoformat()
    assert local_snap["published_at"] == expected_change
    assert r2_snap["published_at"] == expected_change
    assert r2_snap["published_at_utc"] == expected_change
    assert local_snap["published_at_utc"] > r2_snap["published_at_utc"]
    local_age = (
        NOW + timedelta(seconds=20 * 16) - datetime.fromisoformat(local_snap["published_at_utc"])
    ).total_seconds()
    assert local_age < LOCAL_HEARTBEAT_SECONDS

    local_index = json.loads(local.read_bytes("live/v2/stm/trips.json"))
    r2_index = json.loads(remote.read_bytes("live/v2/stm/trips.json"))
    assert r2_index["published_at_utc"] == expected_change
    assert local_index["published_at_utc"] > r2_index["published_at_utc"]
    # Local heartbeat never rewrites the unchanged .bin bundle after tick 1.
    local_bundle_ticks = [
        tick for tick, where, key in writes if where == "local" and "/bundles/" in key
    ]
    assert local_bundle_ticks == [0, 1]


def test_unchanged_r2_bundle_refreshes_after_six_hours_without_rewriting_index(
    tmp_path, monkeypatch
):
    times = [
        NOW,
        NOW + timedelta(seconds=300),
        NOW + timedelta(seconds=BUNDLE_REFRESH_SECONDS + 300),
    ]
    step = {"i": 0}
    writes: list[tuple[int, str, str]] = []
    local = PublicLiveDirectory("live-origin", tmp_path / "public")
    remote = LocalBronzeStorage("r2", tmp_path / "r2")

    def tracked(destination, key, body, mime="application/json"):
        where = "local" if destination is local else "r2"
        writes.append((step["i"], where, key))
        return _publish(destination, key, body, mime)

    def advance(_seconds):
        step["i"] += 1
        if step["i"] >= len(times):
            raise _Stop

    publisher = LivePublisher(
        declaration_for("stm"),
        LocalBronzeStorage("raw", tmp_path / "raw"),
        clock=lambda: times[step["i"]],
        sleep=advance,
        publish=tracked,
    )
    monkeypatch.setattr(publisher, "poll", lambda _now: _snapshot(0))
    monkeypatch.setattr(
        "transit_ops.live.playback._scheduled_snapshot",
        lambda snap, *args, **kwargs: replace(snap, schedule=None),
    )
    with pytest.raises(_Stop):
        publisher.run(remote, "", once=False, local=local, r2_fallback_seconds=300)

    r2_step2 = [key for idx, where, key in writes if where == "r2" and idx == 2]
    assert len(r2_step2) == 1
    assert "/bundles/stm/trips." in r2_step2[0]


def test_delete_overwritable_rejects_protected_storage_paths(tmp_path):
    local = LocalBronzeStorage("clean", tmp_path)
    deleted: list[str] = []

    class _FakeS3:
        def delete_object(self, *, Bucket, Key):  # noqa: N803
            deleted.append(f"{Bucket}/{Key}")

    s3 = S3BronzeStorage(
        storage_backend="s3",
        bucket="transit-clean",
        endpoint_url="https://r2.invalid",
        client=_FakeS3(),
    )
    for protected in (
        "v13/stm/2026-11-23/manifest.json",
        "live/v2/stm.json",
        "live/v2/stm/trips.bin",
        "live/v2/stm/trips.json",
        "live/v2/bundles/stm/../stm.json",
        "live/v2/bundles/stm/trips.nothex123456.bin",
        "live/v2/bundles\\stm\\trips.0123456789ab.bin",
    ):
        with pytest.raises(ValueError):
            local.delete_overwritable(protected)
        with pytest.raises(ValueError):
            s3.delete_overwritable(protected)
    assert deleted == []

    allowed = "live/v2/bundles/stm/trips.0123456789ab.bin"
    s3.delete_overwritable(allowed)
    assert deleted == [f"transit-clean/{allowed}"]
