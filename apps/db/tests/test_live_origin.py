import http.client
import json
import logging
import os
import re
import socket
import stat
import sys
import threading
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from pathlib import Path

import pytest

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
from transit_ops.live.publication import (
    BUNDLE_GENERATIONS,
    BUNDLE_REFRESH_SECONDS,
    LOCAL_HEARTBEAT_SECONDS,
    R2_FALLBACK_SECONDS,
    LivePublication,
    LocalOriginTarget,
    MemoryPublicationTarget,
    PublicLiveDirectory,
    TargetSpec,
    dual_target_specs,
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


def _dual_publication(
    local,
    remote,
    *,
    fallback: int = 300,
) -> LivePublication:
    return LivePublication(dual_target_specs(local, remote, fallback_seconds=fallback))


def _run_ticks(ticks, *, fallback=300, fail_put=None, fail_delete=False):
    """Run dual publication into in-memory targets for ``ticks`` 20-second ticks."""
    tick_ref = {"tick": 0}
    writes: list[tuple[int, str, str]] = []
    local = MemoryPublicationTarget(scan_bundles=True)
    remote = MemoryPublicationTarget()

    def wrap_put(target: MemoryPublicationTarget, where: str) -> None:
        real_put = target.put

        def tracked(key: str, body: bytes, *, content_type: str = "application/json") -> str:
            writes.append((tick_ref["tick"], where, key))
            if fail_put is not None and fail_put(tick_ref["tick"], where, key):
                raise OSError("temporary failure")
            return real_put(key, body, content_type=content_type)

        target.put = tracked  # type: ignore[method-assign]

    wrap_put(local, "local")
    wrap_put(remote, "r2")
    if fail_delete:

        def refuse_delete(key: str) -> None:
            del key
            raise OSError("delete refused")

        remote.delete = refuse_delete  # type: ignore[method-assign]

    publication = _dual_publication(local, remote, fallback=fallback)
    for tick in range(ticks):
        tick_ref["tick"] = tick
        publication.publish(_snapshot(tick), NOW + timedelta(seconds=20 * tick))
    return local, remote, writes


def test_dual_publication_writes_content_addressed_bundles_and_falls_back_every_five_minutes(
    tmp_path,
):
    local_dir = PublicLiveDirectory("live-origin", tmp_path / "public")
    local_target = LocalOriginTarget(local_dir)
    remote = MemoryPublicationTarget()
    writes: list[tuple[int, str, str]] = []
    tick_ref = {"tick": 0}

    class _TrackedLocal:
        def put(self, key: str, body: bytes, *, content_type: str = "application/json") -> str:
            writes.append((tick_ref["tick"], "local", key))
            return local_target.put(key, body, content_type=content_type)

        def delete(self, key: str) -> None:
            local_target.delete(key)

        def bundle_present(self, key: str) -> bool:
            return local_target.bundle_present(key)

        def prunable_bundles(self, bundle_dir: str, *, generations, keep: int) -> list[str]:
            return local_target.prunable_bundles(bundle_dir, generations=generations, keep=keep)

        def describe(self, key: str) -> str:
            return local_target.describe(key)

    publication = _dual_publication(_TrackedLocal(), remote, fallback=300)
    for tick in range(17):
        tick_ref["tick"] = tick
        before = len(remote.writes)
        assert publication.publish(_snapshot(tick), NOW + timedelta(seconds=20 * tick)).ok
        for write in remote.writes[before:]:
            writes.append((tick, "r2", write.key))

    local_ticks = sorted({tick for tick, where, _ in writes if where == "local"})
    remote_ticks = sorted({tick for tick, where, _ in writes if where == "r2"})
    assert local_ticks == list(range(17))
    # First publication, then once 300 s (15 ticks of 20 s) later.
    assert remote_ticks == [0, 15]
    remote_writes = [key for tick, where, key in writes if where == "r2" and tick == 15]
    bundle_key = next(key for key in remote_writes if "/bundles/" in key)
    # Snapshot, bundle, then the index naming the bundle: no legacy trips.bin double-write.
    assert remote_writes == [
        "live/v2/stm.json",
        bundle_key,
        "live/v2/stm/trips.json",
    ]
    assert not any(key.endswith("/trips.bin") for _, _, key in writes)

    for read_bytes, exists in (
        (local_dir.read_bytes, local_dir.exists),
        (lambda k: remote.objects[k].body, lambda k: k in remote.objects),
    ):
        index = json.loads(read_bytes("live/v2/stm/trips.json"))
        snapshot = json.loads(read_bytes("live/v2/stm.json"))
        assert BUNDLE_FIELD.fullmatch(index["bundle"])
        body = read_bytes(f"live/v2/bundles/stm/{index['bundle']}")
        assert index["bundle"] == f"trips.{sha256(body).hexdigest()[:12]}.bin"
        assert datetime.fromisoformat(index["published_at_utc"]).utcoffset() == timedelta(0)
        assert snapshot["published_at_utc"] == snapshot["published_at"]
        assert not exists("live/v2/stm/trips.bin")
        assert index["etag"] is None
        start, length = index["ranges"]["trip:trip-1"]
        assert json.loads(body[start : start + length])["trip_id"] == "trip-1"
    local_index = json.loads(local_dir.read_bytes("live/v2/stm/trips.json"))
    remote_index = json.loads(remote.objects["live/v2/stm/trips.json"].body)
    assert local_index["published_at_utc"] > remote_index["published_at_utc"]

    bundles = sorted(path.name for path in (tmp_path / "public/live/v2/bundles/stm").iterdir())
    assert len(bundles) == BUNDLE_GENERATIONS
    assert local_index["bundle"] in bundles
    if sys.platform != "win32":
        for path in (tmp_path / "public").rglob("*"):
            mode = stat.S_IMODE(path.stat().st_mode)
            assert mode & 0o055 == 0o055 if path.is_dir() else mode == 0o644


def test_fallback_retries_the_next_tick_after_a_failed_r2_publication():
    _, remote, writes = _run_ticks(
        3,
        fail_put=lambda tick, where, key: where == "r2" and tick == 0 and key.endswith(".json"),
    )
    assert sorted({tick for tick, where, _ in writes if where == "r2"}) == [0, 1]
    assert "live/v2/stm/trips.json" in remote.objects


def test_zero_fallback_publishes_r2_every_tick_and_deletes_replaced_r2_bundles():
    _, remote, writes = _run_ticks(5, fallback=0)
    assert sorted({tick for tick, where, _ in writes if where == "r2"}) == [0, 1, 2, 3, 4]
    index = json.loads(remote.objects["live/v2/stm/trips.json"].body)
    on_r2 = {
        key.rsplit("/", 1)[-1]
        for key in remote.objects
        if key.startswith("live/v2/bundles/stm/")
    }
    assert len(on_r2) == BUNDLE_GENERATIONS
    assert index["bundle"] in on_r2


def test_a_failed_r2_bundle_delete_never_withholds_the_publication():
    _, remote, writes = _run_ticks(5, fallback=0, fail_delete=True)
    assert sorted({tick for tick, where, _ in writes if where == "r2"}) == [0, 1, 2, 3, 4]
    on_r2 = {
        key.rsplit("/", 1)[-1]
        for key in remote.objects
        if key.startswith("live/v2/bundles/stm/")
    }
    assert len(on_r2) == 5


def test_fallback_specs_write_three_objects_and_never_the_legacy_bundle():
    local = MemoryPublicationTarget()
    remote = MemoryPublicationTarget()
    local_spec, remote_spec = dual_target_specs(local, remote, fallback_seconds=900)
    assert (local_spec.legacy_bundle, remote_spec.legacy_bundle) == (False, False)
    assert remote_spec.every_seconds == 900 and remote_spec.content_addressed_bundles
    assert LivePublication([local_spec, remote_spec]).publish(_snapshot(0), NOW).ok
    assert sorted(write.key for write in remote.writes) == sorted(
        [
            "live/v2/stm.json",
            "live/v2/stm/trips.json",
            next(key for key in remote.objects if "/bundles/" in key),
        ]
    )


def test_the_fallback_default_is_one_hour_and_the_unit_default_stays_every_tick():
    assert R2_FALLBACK_SECONDS == 3600
    unit = Path(__file__).resolve().parents[1] / "ops" / "linux" / "transit-live@.service"
    text = unit.read_text(encoding="utf-8")
    assert "Environment=TRANSIT_LIVE_R2_FALLBACK_SECONDS=0\n" in text
    assert "TRANSIT_LIVE_R2_FALLBACK_SECONDS=3600 in /etc/transit-live/live-publisher.env" in text
    assert "TRANSIT_LIVE_R2_FALLBACK_SECONDS=900" not in text
    assert "TRANSIT_LIVE_R2_FALLBACK_SECONDS=300" not in text


def test_destination_only_publication_keeps_the_legacy_trip_contract():
    dest = MemoryPublicationTarget()
    assert LivePublication([TargetSpec(dest)]).publish(_snapshot(0), NOW).ok
    index = json.loads(dest.objects["live/v2/stm/trips.json"].body)
    assert "bundle" not in index and "published_at_utc" not in index
    assert index["etag"] and "live/v2/stm/trips.bin" in dest.objects
    assert not any(key.startswith("live/v2/bundles/") for key in dest.objects)


def test_pruning_keeps_three_generations_and_rewrites_a_returning_bundle():
    target = MemoryPublicationTarget(scan_bundles=True)
    publication = LivePublication(
        [
            TargetSpec(
                target,
                heartbeat_seconds=LOCAL_HEARTBEAT_SECONDS,
                content_addressed_bundles=True,
                legacy_bundle=False,
            )
        ]
    )
    names = []
    for step, delay in enumerate((0, 10, 20, 30, 0)):
        at = NOW + timedelta(seconds=step)
        snap = LiveSnapshot(
            city="stm",
            stable_vehicle_ids=None,
            feeds={
                "vehicle_positions": _feed("vehicle_positions", at),
                "trip_updates": _feed("trip_updates", at),
            },
            vehicle_positions=(),
            trip_updates=_updates(delay),
            alerts=None,
        )
        assert publication.publish(snap, at).ok
        index = json.loads(target.objects["live/v2/stm/trips.json"].body)
        names.append(index["bundle"])
        kept = {
            key.rsplit("/", 1)[-1]
            for key in target.objects
            if key.startswith("live/v2/bundles/stm/")
        }
        assert index["bundle"] in kept
        assert len(kept) == min(step + 1, BUNDLE_GENERATIONS)
    # The first bundle was pruned after the fourth publication and written again on return.
    assert names[0] == names[4]
    kept = {
        key.rsplit("/", 1)[-1]
        for key in target.objects
        if key.startswith("live/v2/bundles/stm/")
    }
    assert kept == {names[2], names[3], names[4]}


def test_pruning_after_restart_keeps_the_newest_earlier_bundles(tmp_path):
    folder = tmp_path / "live/v2/bundles/stm"
    folder.mkdir(parents=True)
    for offset, name in enumerate(["trips.aaaaaaaaaaaa.bin", "trips.bbbbbbbbbbbb.bin"]):
        (folder / name).write_bytes(b"x")
        os.utime(folder / name, ns=(offset * 10**9, offset * 10**9))
    (folder / ".trips.cccccccccccc.bin.tmp").write_bytes(b"partial")
    (folder / "notes.txt").write_bytes(b"kept")

    directory = PublicLiveDirectory("live-origin", tmp_path)
    publication = LivePublication(
        [
            TargetSpec(
                LocalOriginTarget(directory),
                heartbeat_seconds=LOCAL_HEARTBEAT_SECONDS,
                content_addressed_bundles=True,
                legacy_bundle=False,
            )
        ]
    )
    written: list[str] = []
    for step in (0, 1):
        at = NOW + timedelta(seconds=20 * step)
        assert publication.publish(_snapshot(step), at).ok
        index = json.loads(directory.read_bytes("live/v2/stm/trips.json"))
        written.append(index["bundle"])

    assert sorted(path.name for path in folder.iterdir()) == sorted(
        [
            ".trips.cccccccccccc.bin.tmp",
            "notes.txt",
            "trips.bbbbbbbbbbbb.bin",
            *written,
        ]
    )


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


def test_quiet_window_refreshes_local_heartbeat_without_r2_timestamp_inversion():
    local = MemoryPublicationTarget(scan_bundles=True)
    remote = MemoryPublicationTarget()
    publication = _dual_publication(local, remote, fallback=300)
    writes: list[tuple[int, str, str]] = []

    # Snapshot changes once at tick 1 (t=20s), then remains unchanged through tick 16 (t=320s).
    for tick in range(17):
        lw, rw = len(local.writes), len(remote.writes)
        assert publication.publish(
            _snapshot(0 if tick == 0 else 1), NOW + timedelta(seconds=20 * tick)
        ).ok
        for write in local.writes[lw:]:
            writes.append((tick, "local", write.key))
        for write in remote.writes[rw:]:
            writes.append((tick, "r2", write.key))

    local_snap = json.loads(local.objects["live/v2/stm.json"].body)
    r2_snap = json.loads(remote.objects["live/v2/stm.json"].body)
    expected_change = (NOW + timedelta(seconds=20)).isoformat()
    assert local_snap["published_at"] == expected_change
    assert r2_snap["published_at"] == expected_change
    assert r2_snap["published_at_utc"] == expected_change
    assert local_snap["published_at_utc"] > r2_snap["published_at_utc"]
    local_age = (
        NOW + timedelta(seconds=20 * 16) - datetime.fromisoformat(local_snap["published_at_utc"])
    ).total_seconds()
    assert local_age < LOCAL_HEARTBEAT_SECONDS

    local_index = json.loads(local.objects["live/v2/stm/trips.json"].body)
    r2_index = json.loads(remote.objects["live/v2/stm/trips.json"].body)
    assert r2_index["published_at_utc"] == expected_change
    assert local_index["published_at_utc"] > r2_index["published_at_utc"]
    # Local heartbeat never rewrites the unchanged .bin bundle after tick 1.
    local_bundle_ticks = [
        tick for tick, where, key in writes if where == "local" and "/bundles/" in key
    ]
    assert local_bundle_ticks == [0, 1]


def test_unchanged_r2_bundle_refreshes_after_six_hours_without_rewriting_index():
    times = [
        NOW,
        NOW + timedelta(seconds=300),
        NOW + timedelta(seconds=BUNDLE_REFRESH_SECONDS + 300),
    ]
    local = MemoryPublicationTarget(scan_bundles=True)
    remote = MemoryPublicationTarget()
    publication = _dual_publication(local, remote, fallback=300)
    writes: list[tuple[int, str, str]] = []
    snap = _snapshot(0)

    for idx, at in enumerate(times):
        rw = len(remote.writes)
        assert publication.publish(snap, at).ok
        for write in remote.writes[rw:]:
            writes.append((idx, "r2", write.key))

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


def test_origin_silences_2xx_3xx_info_logs_and_keeps_client_and_server_errors_visible(
    origin, caplog
):
    server, _ = origin
    logger_name = "transit_ops.live.origin_server"
    bundle = "/live/v2/bundles/stm/trips.0123456789ab.bin"

    with caplog.at_level(logging.INFO, logger=logger_name):
        caplog.clear()
        status_health, _, _ = _request(server, "/healthz", token=None)
        status_ok, headers_ok, _ = _request(server, "/live/v2/stm.json")
        status_partial, _, _ = _request(server, bundle, headers={"Range": "bytes=0-9"})
        status_not_mod, _, _ = _request(
            server, "/live/v2/stm.json", headers={"If-None-Match": headers_ok["ETag"]}
        )
        assert (status_health, status_ok, status_partial, status_not_mod) == (200, 200, 206, 304)
        assert caplog.records == []

        # 4xx requests (including malformed HTTP via send_error) stay at WARNING, not ERROR.
        assert _request(server, "/live/v2/missing.json")[0] == 404
        assert any(
            record.levelno == logging.WARNING and "404" in record.getMessage()
            for record in caplog.records
        )
        caplog.clear()
        bad_request_response = _raw_exchange(server, b"BADREQUEST\r\n\r\n")
        assert b"400" in bad_request_response
        assert any(record.levelno == logging.WARNING for record in caplog.records)
        assert not any(record.levelno >= logging.ERROR for record in caplog.records)

        # Unknown-method scanner probes (501, e.g. PROPFIND) also stay at WARNING, not ERROR.
        caplog.clear()
        propfind_response = _raw_exchange(server, b"PROPFIND / HTTP/1.1\r\nHost: x\r\n\r\n")
        assert b"501" in propfind_response
        assert any(
            record.levelno == logging.WARNING and "501" in record.getMessage()
            for record in caplog.records
        )
        assert not any(record.levelno >= logging.ERROR for record in caplog.records)

        # 5xx / protocol errors remain visible at ERROR.
        caplog.clear()
        bad_version_response = _raw_exchange(server, b"GET /healthz HTTP/2.0\r\nHost: x\r\n\r\n")
        assert b"505" in bad_version_response
        assert any(
            record.levelno == logging.ERROR and "505" in record.getMessage()
            for record in caplog.records
        )

    # Normal 2xx requests still emit at DEBUG when debug logging is enabled.
    with caplog.at_level(logging.DEBUG, logger=logger_name):
        caplog.clear()
        assert _request(server, "/live/v2/stm.json")[0] == 200
        assert [record.levelno for record in caplog.records] == [logging.DEBUG]
