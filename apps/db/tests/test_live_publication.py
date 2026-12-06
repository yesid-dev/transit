"""Regression and contract tests crossing the LivePublication interface."""

from __future__ import annotations

import json
import logging
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from hashlib import md5, sha256
from pathlib import Path

import pytest
from botocore.exceptions import ClientError, EndpointConnectionError

from transit_ops.ingestion.storage import LocalBronzeStorage, S3BronzeStorage
from transit_ops.live.models import (
    FeedStatus,
    LiveSnapshot,
    LiveStopUpdate,
    LiveTripUpdate,
    LiveVehiclePosition,
)
from transit_ops.live.publication import (
    BUNDLE_GENERATIONS,
    BUNDLE_REFRESH_SECONDS,
    LOCAL_HEARTBEAT_SECONDS,
    LivePublication,
    LocalOriginTarget,
    MemoryPublicationTarget,
    ObjectStorageTarget,
    PublicLiveDirectory,
    TargetSpec,
)
from transit_ops.s3 import ObjectStorageError

NOW = datetime(2026, 11, 23, 12, 0, 0, tzinfo=UTC)


def _feed(family: str, at: datetime) -> FeedStatus:
    return FeedStatus(
        family=family,
        captured_at=at.isoformat(),
        source_at=at.isoformat(),
        fresh_for_seconds=90,
        source_lag_seconds=0,
        read_failed=False,
        expected_every_seconds=20,
        bytes=256,
    )


def _snapshot(
    captured_at: datetime,
    delay: int | None,
    *,
    alerts: tuple[dict[str, object], ...] | None = None,
) -> LiveSnapshot:
    base_ts = int(NOW.timestamp())
    vehicles = (
        LiveVehiclePosition(
            id="e1",
            vehicle_id="v1",
            trip_id="trip-1",
            route_id="24",
            latitude=45.5,
            longitude=-73.6,
            observed_at=captured_at.isoformat(),
            delay=delay,
            route_type=3,
        ),
    )
    if delay is None:
        updates: tuple[LiveTripUpdate, ...] = ()
    else:
        updates = (
            LiveTripUpdate(
                trip_id="trip-1",
                route_id="24",
                direction_id=0,
                start_date="20261123",
                start_time="12:00:00",
                relationship=0,
                delay=delay,
                published_at=int(captured_at.timestamp()),
                stops=(
                    LiveStopUpdate(
                        stop_id="expired-stop",
                        sequence=1,
                        arrival=base_ts - 600,
                        departure=base_ts - 600,
                        relationship=0,
                    ),
                    LiveStopUpdate(
                        stop_id="stop-1",
                        sequence=2,
                        arrival=None,
                        departure=base_ts + 600,
                        arrival_delay=None,
                        departure_delay=delay,
                        relationship=0,
                    ),
                ),
            ),
        )
    return LiveSnapshot(
        city="demo",
        stable_vehicle_ids=True,
        feeds={
            "vehicle_positions": _feed("vehicle_positions", captured_at),
            "trip_updates": _feed("trip_updates", captured_at),
        },
        vehicle_positions=vehicles,
        trip_updates=updates,
        alerts=alerts,
    )


def _dual_sequence() -> list[tuple[datetime, LiveSnapshot]]:
    s0 = _snapshot(NOW, 10, alerts=({"id": "a1", "header": "Notice"},))
    s3 = _snapshot(NOW + timedelta(seconds=80), 20)
    s4 = _snapshot(NOW + timedelta(seconds=100), 30)
    s5 = _snapshot(NOW + timedelta(seconds=120), 40)
    s6 = _snapshot(NOW + timedelta(seconds=140), 10)
    s9 = _snapshot(NOW + timedelta(seconds=BUNDLE_REFRESH_SECONDS + 320), None)
    return [
        (NOW, s0),
        (NOW + timedelta(seconds=20), s0),
        (NOW + timedelta(seconds=60), s0),
        (NOW + timedelta(seconds=80), s3),
        (NOW + timedelta(seconds=100), s4),
        (NOW + timedelta(seconds=120), s5),
        (NOW + timedelta(seconds=140), s6),
        (NOW + timedelta(seconds=300), s6),
        (NOW + timedelta(seconds=BUNDLE_REFRESH_SECONDS + 300), s6),
        (NOW + timedelta(seconds=BUNDLE_REFRESH_SECONDS + 320), s9),
    ]


def _single_sequence() -> list[tuple[datetime, LiveSnapshot]]:
    s0 = _snapshot(NOW, 10)
    t2 = NOW + timedelta(seconds=40)
    s2 = replace(
        s0,
        feeds={
            "vehicle_positions": _feed("vehicle_positions", t2),
            "trip_updates": _feed("trip_updates", t2),
        },
    )
    s3 = _snapshot(NOW + timedelta(seconds=60), 90)
    return [
        (NOW, s0),
        (NOW + timedelta(seconds=20), s0),
        (t2, s2),
        (NOW + timedelta(seconds=60), s3),
    ]


# Oracle trace recorded from the pre-refactor playback publisher on the exact sequences above.
# Each tuple is (step, target, op, key, content_type, body_sha256).
DUAL_ORACLE_EVENTS = [
    (
        0,
        "local",
        "put",
        "live/v2/demo.json",
        "application/json",
        "9172a6ee4d66afcd5aea5c0684a3c640cd2ca3053c15d670807c2a112da12cdc",
    ),
    (
        0,
        "local",
        "put",
        "live/v2/bundles/demo/trips.12f685f7f928.bin",
        "application/octet-stream",
        "12f685f7f928914c240a61849a6b69850834561fead86f59ab5faf8ab671d351",
    ),
    (
        0,
        "local",
        "put",
        "live/v2/demo/trips.json",
        "application/json",
        "3c1027d33e33e84732ce8a080cb1dd37e991a6552535eafa9c314e348e389ce8",
    ),
    (
        0,
        "r2",
        "put",
        "clean/live/v2/demo.json",
        "application/json",
        "9172a6ee4d66afcd5aea5c0684a3c640cd2ca3053c15d670807c2a112da12cdc",
    ),
    (
        0,
        "r2",
        "put",
        "clean/live/v2/bundles/demo/trips.12f685f7f928.bin",
        "application/octet-stream",
        "12f685f7f928914c240a61849a6b69850834561fead86f59ab5faf8ab671d351",
    ),
    (
        0,
        "r2",
        "put",
        "clean/live/v2/demo/trips.bin",
        "application/octet-stream",
        "12f685f7f928914c240a61849a6b69850834561fead86f59ab5faf8ab671d351",
    ),
    (
        0,
        "r2",
        "put",
        "clean/live/v2/demo/trips.json",
        "application/json",
        "393c820a10c5f6f024d6cf9fe43b71866da8164b86d89f2489d612ca89ce1dc6",
    ),
    (
        2,
        "local",
        "put",
        "live/v2/demo.json",
        "application/json",
        "89605c669210b547569a6fc5bb0723e2515d904ae81d6a4bbac79ffe1479164e",
    ),
    (
        2,
        "local",
        "put",
        "live/v2/demo/trips.json",
        "application/json",
        "91532fd772a5be868747c57e285378c643c47e36868a57923efdd9f55cf0cea2",
    ),
    (
        3,
        "local",
        "put",
        "live/v2/demo.json",
        "application/json",
        "7e6f8bcfbea0c54aff586260c0f0e26a23bdce5138d1179916843c5b115dc925",
    ),
    (
        3,
        "local",
        "put",
        "live/v2/bundles/demo/trips.3a4e28436840.bin",
        "application/octet-stream",
        "3a4e284368403d81c03895049fdb0b9a0f1a2a047f58eb7ccae5a56715f8230d",
    ),
    (
        3,
        "local",
        "put",
        "live/v2/demo/trips.json",
        "application/json",
        "4ccbd0af6c66840e083e18e6f7ca951861ee4242a62e63e83cb57cfc316860c4",
    ),
    (
        4,
        "local",
        "put",
        "live/v2/demo.json",
        "application/json",
        "11b511abd4dd382abdc804cac690924ae700fd164c38b42dc68592407f8aad93",
    ),
    (
        4,
        "local",
        "put",
        "live/v2/bundles/demo/trips.ab9690aae889.bin",
        "application/octet-stream",
        "ab9690aae889b73d16d69b9a87b199ab8fe609fba334767b7af95127cd76636c",
    ),
    (
        4,
        "local",
        "put",
        "live/v2/demo/trips.json",
        "application/json",
        "7af56d426ecc07676d1ae09aaf16927c2b5e40d2106ebb3c382d0b87ae80ae81",
    ),
    (
        5,
        "local",
        "put",
        "live/v2/demo.json",
        "application/json",
        "0777f30746a9f6a160f557aa5125ce8bac0bac21d83ada336ae99a15857ec895",
    ),
    (
        5,
        "local",
        "put",
        "live/v2/bundles/demo/trips.0a4ab0b588d7.bin",
        "application/octet-stream",
        "0a4ab0b588d74ecdaaadbda06768c36baebd0068a2ec1f9d179e9c46a3633a17",
    ),
    (
        5,
        "local",
        "put",
        "live/v2/demo/trips.json",
        "application/json",
        "2f37fe767fce41bcc80ce0f8b10c69c71bcd9faaa2be3bf9d4d5f760c1671625",
    ),
    (
        5,
        "local",
        "delete",
        "live/v2/bundles/demo/trips.12f685f7f928.bin",
        "",
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    ),
    (
        6,
        "local",
        "put",
        "live/v2/demo.json",
        "application/json",
        "b36a1b33701ab2d46489f18593364a499caeb259a774a942627c972b8422c930",
    ),
    (
        6,
        "local",
        "put",
        "live/v2/bundles/demo/trips.12f685f7f928.bin",
        "application/octet-stream",
        "12f685f7f928914c240a61849a6b69850834561fead86f59ab5faf8ab671d351",
    ),
    (
        6,
        "local",
        "put",
        "live/v2/demo/trips.json",
        "application/json",
        "c02dcc1e1ba4e35aa536e61a90fb9f66c3f354b860118be5009606413a8bf630",
    ),
    (
        6,
        "local",
        "delete",
        "live/v2/bundles/demo/trips.3a4e28436840.bin",
        "",
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    ),
    (
        7,
        "local",
        "put",
        "live/v2/demo.json",
        "application/json",
        "f4ce89d51e2a55550a0f928a69da89e1583b83d0bf6aed987dbf70d8bc59f282",
    ),
    (
        7,
        "local",
        "put",
        "live/v2/demo/trips.json",
        "application/json",
        "db94eefd9cf71c1b8335ba3061ac1f7fb1aea287f90278f62e3aca689477a940",
    ),
    (
        7,
        "r2",
        "put",
        "clean/live/v2/demo.json",
        "application/json",
        "b36a1b33701ab2d46489f18593364a499caeb259a774a942627c972b8422c930",
    ),
    (
        7,
        "r2",
        "put",
        "clean/live/v2/demo/trips.json",
        "application/json",
        "0e71e00518f8c07bfec0c64edbf1abd8ff291c9990b8f331af1fcadcfe3f2d75",
    ),
    (
        8,
        "local",
        "put",
        "live/v2/demo.json",
        "application/json",
        "c72af00f20a893c86eede244b2fefdfb113f6ddd461a4475e546258f465c7201",
    ),
    (
        8,
        "local",
        "put",
        "live/v2/bundles/demo/trips.12f685f7f928.bin",
        "application/octet-stream",
        "12f685f7f928914c240a61849a6b69850834561fead86f59ab5faf8ab671d351",
    ),
    (
        8,
        "local",
        "put",
        "live/v2/demo/trips.json",
        "application/json",
        "bba2d9f2a59ad24c69d9d0ce459026669db1ea388d43d3bdd062467676cbd975",
    ),
    (
        8,
        "r2",
        "put",
        "clean/live/v2/bundles/demo/trips.12f685f7f928.bin",
        "application/octet-stream",
        "12f685f7f928914c240a61849a6b69850834561fead86f59ab5faf8ab671d351",
    ),
    (
        9,
        "local",
        "put",
        "live/v2/demo.json",
        "application/json",
        "ea9fdd98796686e963e679e566af243cf6b3cb1578e51bc9e402398f2767460a",
    ),
    (
        9,
        "local",
        "put",
        "live/v2/demo/trips.json",
        "application/json",
        "6ad79291def833e01c634187e071a55f9ff64d183fc8596b8e6d87d010a883c1",
    ),
]

DUAL_ORACLE_LOCAL_FINAL = {
    "live/v2/bundles/demo/trips.0a4ab0b588d7.bin": (
        "0a4ab0b588d74ecdaaadbda06768c36baebd0068a2ec1f9d179e9c46a3633a17"
    ),
    "live/v2/bundles/demo/trips.12f685f7f928.bin": (
        "12f685f7f928914c240a61849a6b69850834561fead86f59ab5faf8ab671d351"
    ),
    "live/v2/bundles/demo/trips.ab9690aae889.bin": (
        "ab9690aae889b73d16d69b9a87b199ab8fe609fba334767b7af95127cd76636c"
    ),
    "live/v2/demo/trips.json": (
        "6ad79291def833e01c634187e071a55f9ff64d183fc8596b8e6d87d010a883c1"
    ),
    "live/v2/demo.json": (
        "ea9fdd98796686e963e679e566af243cf6b3cb1578e51bc9e402398f2767460a"
    ),
}

DUAL_ORACLE_R2_FINAL = {
    "clean/live/v2/bundles/demo/trips.12f685f7f928.bin": (
        "12f685f7f928914c240a61849a6b69850834561fead86f59ab5faf8ab671d351"
    ),
    "clean/live/v2/demo/trips.bin": (
        "12f685f7f928914c240a61849a6b69850834561fead86f59ab5faf8ab671d351"
    ),
    "clean/live/v2/demo/trips.json": (
        "0e71e00518f8c07bfec0c64edbf1abd8ff291c9990b8f331af1fcadcfe3f2d75"
    ),
    "clean/live/v2/demo.json": (
        "b36a1b33701ab2d46489f18593364a499caeb259a774a942627c972b8422c930"
    ),
}

SINGLE_ORACLE_EVENTS = [
    (
        0,
        "clean/live/v2/demo.json",
        "application/json",
        "7eac25f387478f24a290091ee2ae14ff5bb2bea8eddf56a9cb29abf89b99454f",
    ),
    (
        0,
        "clean/live/v2/demo/trips.bin",
        "application/octet-stream",
        "12f685f7f928914c240a61849a6b69850834561fead86f59ab5faf8ab671d351",
    ),
    (
        0,
        "clean/live/v2/demo/trips.json",
        "application/json",
        "5dc67fb9f1c82e57aafb192bc48534dbfdc8a49f7c18f0a8d0c59275afc1fb75",
    ),
    (
        2,
        "clean/live/v2/demo.json",
        "application/json",
        "fcb62eb8164eb68dee0e8b4fd49aad346214c92e544fbd79c6f31acd7480574b",
    ),
    (
        2,
        "clean/live/v2/demo/trips.json",
        "application/json",
        "572c929218d53c05c0ae6040626d7561dfa7140b493b707645e7099c9d817c90",
    ),
    (
        3,
        "clean/live/v2/demo.json",
        "application/json",
        "b94c202e40821474f7676db7833dbe51016f6b4f75c5b563aa022679b0d1b285",
    ),
    (
        3,
        "clean/live/v2/demo/trips.bin",
        "application/octet-stream",
        "09b79c266c6135869b19d66ea94f081b0228aeaee2ad8ecb896cd961c649d0f9",
    ),
    (
        3,
        "clean/live/v2/demo/trips.json",
        "application/json",
        "f6b9452e4be381abf9090a6a603e3405f7aa757710014f22b7da0e60f85f7cce",
    ),
]

SINGLE_ORACLE_FINAL = {
    "clean/live/v2/demo/trips.bin": (
        "09b79c266c6135869b19d66ea94f081b0228aeaee2ad8ecb896cd961c649d0f9"
    ),
    "clean/live/v2/demo/trips.json": (
        "f6b9452e4be381abf9090a6a603e3405f7aa757710014f22b7da0e60f85f7cce"
    ),
    "clean/live/v2/demo.json": (
        "b94c202e40821474f7676db7833dbe51016f6b4f75c5b563aa022679b0d1b285"
    ),
}


def test_dual_publication_matches_oracle_in_memory():
    local = MemoryPublicationTarget(scan_bundles=True)
    remote = MemoryPublicationTarget(prefix="clean/")
    publication = LivePublication(
        [
            TargetSpec(
                local,
                heartbeat_seconds=LOCAL_HEARTBEAT_SECONDS,
                content_addressed_bundles=True,
                legacy_bundle=False,
            ),
            TargetSpec(
                remote,
                every_seconds=300,
                content_addressed_bundles=True,
            ),
        ]
    )

    events: list[tuple[int, str, str, str, str, str]] = []
    for step, (now, snapshot) in enumerate(_dual_sequence()):
        lw, ld = len(local.writes), len(local.deletes)
        rw, rd = len(remote.writes), len(remote.deletes)
        outcome = publication.publish(snapshot, now)
        assert outcome.ok
        for write in local.writes[lw:]:
            digest = sha256(write.body).hexdigest()
            events.append((step, "local", "put", write.key, write.content_type, digest))
        for deleted in local.deletes[ld:]:
            events.append((step, "local", "delete", deleted, "", sha256(b"").hexdigest()))
        for write in remote.writes[rw:]:
            events.append(
                (step, "r2", "put", write.key, write.content_type, sha256(write.body).hexdigest())
            )
        for deleted in remote.deletes[rd:]:
            events.append((step, "r2", "delete", deleted, "", sha256(b"").hexdigest()))

    assert events == DUAL_ORACLE_EVENTS
    assert {k: sha256(v.body).hexdigest() for k, v in sorted(local.objects.items())} == (
        DUAL_ORACLE_LOCAL_FINAL
    )
    assert {k: sha256(v.body).hexdigest() for k, v in sorted(remote.objects.items())} == (
        DUAL_ORACLE_R2_FINAL
    )
    # Expired stop prediction was trimmed before packing.
    final_local_index = json.loads(local.objects["live/v2/demo/trips.json"].body)
    assert final_local_index["bundle"] is None
    assert final_local_index["etag"] is None
    assert final_local_index["ranges"] == {}


def test_dual_publication_matches_oracle_across_disk_and_object_adapters(tmp_path: Path):
    local_dir = PublicLiveDirectory("live-origin", tmp_path / "public")
    remote_store = LocalBronzeStorage("r2", tmp_path / "r2")
    publication = LivePublication(
        [
            TargetSpec(
                LocalOriginTarget(local_dir),
                heartbeat_seconds=LOCAL_HEARTBEAT_SECONDS,
                content_addressed_bundles=True,
                legacy_bundle=False,
            ),
            TargetSpec(
                ObjectStorageTarget(remote_store, "clean/"),
                every_seconds=300,
                content_addressed_bundles=True,
            ),
        ]
    )

    for now, snapshot in _dual_sequence():
        assert publication.publish(snapshot, now).ok

    local_final = {
        path.relative_to(local_dir.root).as_posix(): sha256(path.read_bytes()).hexdigest()
        for path in sorted(local_dir.root.rglob("*"))
        if path.is_file()
    }
    remote_final = {
        path.relative_to(remote_store.root).as_posix(): sha256(path.read_bytes()).hexdigest()
        for path in sorted(remote_store.root.rglob("*"))
        if path.is_file()
    }
    assert local_final == DUAL_ORACLE_LOCAL_FINAL
    assert remote_final == DUAL_ORACLE_R2_FINAL


def test_single_target_legacy_publication_matches_oracle():
    target = MemoryPublicationTarget(prefix="clean/")
    publication = LivePublication([TargetSpec(target)])

    events: list[tuple[int, str, str, str]] = []
    for step, (now, snapshot) in enumerate(_single_sequence()):
        previous = len(target.writes)
        assert publication.publish(snapshot, now).ok
        for write in target.writes[previous:]:
            events.append((step, write.key, write.content_type, sha256(write.body).hexdigest()))

    assert events == SINGLE_ORACLE_EVENTS
    assert {k: sha256(v.body).hexdigest() for k, v in sorted(target.objects.items())} == (
        SINGLE_ORACLE_FINAL
    )


def test_object_storage_target_uses_s3_put_and_delete_without_head_or_list():
    calls: list[tuple[str, str, str]] = []
    objects: dict[str, bytes] = {}

    class _FakeS3:
        def put_object(
            self, *, Bucket: str, Key: str, Body: bytes, ContentType: str  # noqa: N803
        ) -> dict[str, str]:
            calls.append(("put", Key, ContentType))
            objects[Key] = Body
            return {"ETag": f'"{md5(Body, usedforsecurity=False).hexdigest()}"'}

        def delete_object(self, *, Bucket: str, Key: str) -> None:  # noqa: N803
            calls.append(("delete", Key, ""))
            objects.pop(Key, None)

        def head_object(self, **kwargs: object) -> None:
            pytest.fail("ObjectStorageTarget must not issue remote HEAD requests")

        def list_objects_v2(self, **kwargs: object) -> None:
            pytest.fail("ObjectStorageTarget must not issue remote LIST requests")

    s3 = S3BronzeStorage("s3", "transit-clean", "https://r2.example.invalid", _FakeS3())
    target = ObjectStorageTarget(s3, prefix="pub/")
    publication = LivePublication(
        [TargetSpec(target, every_seconds=0, content_addressed_bundles=True)]
    )

    for step in range(BUNDLE_GENERATIONS + 1):
        at = NOW + timedelta(seconds=20 * step)
        assert publication.publish(_snapshot(at, step), at).ok

    # An unchanged tick issues zero S3 calls (no HEAD, no LIST, no PUT).
    calls_before = len(calls)
    last_at = NOW + timedelta(seconds=20 * BUNDLE_GENERATIONS)
    assert publication.publish(_snapshot(last_at, BUNDLE_GENERATIONS), last_at).ok
    assert len(calls) == calls_before

    # Exactly one pruned bundle was deleted, and all puts carried expected content types.
    deletes = [key for op, key, _ in calls if op == "delete"]
    assert len(deletes) == 1
    assert deletes[0].startswith("pub/live/v2/bundles/demo/trips.")
    put_types = {key.rsplit(".", 1)[-1]: mime for op, key, mime in calls if op == "put"}
    assert put_types == {"json": "application/json", "bin": "application/octet-stream"}


def test_local_origin_target_rewrites_bundle_deleted_outside_publisher(tmp_path: Path):
    directory = PublicLiveDirectory("live-origin", tmp_path / "public")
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
    snap = _snapshot(NOW, 10)
    assert publication.publish(snap, NOW).ok
    index = json.loads(directory.read_bytes("live/v2/demo/trips.json"))
    bundle_path = tmp_path / "public/live/v2/bundles/demo" / index["bundle"]
    assert bundle_path.exists()

    # Remove the bundle externally; the next tick detects it on disk and rewrites it.
    bundle_path.unlink()
    assert not bundle_path.exists()
    assert publication.publish(snap, NOW + timedelta(seconds=20)).ok
    assert bundle_path.exists()


def test_failed_publication_logs_operation_target_path_and_safe_storage_error(
    caplog: pytest.LogCaptureFixture,
):
    class _FailingS3:
        def put_object(
            self, *, Bucket: str, Key: str, Body: bytes, ContentType: str  # noqa: N803
        ) -> dict[str, str]:
            del Bucket, Body, ContentType
            if Key.endswith("demo.json"):
                raise ClientError(
                    {
                        "Error": {
                            "Code": "AccessDenied",
                            "Message": "secret-body-never-logged",
                        }
                    },
                    "PutObject",
                )
            return {"ETag": '"ok"'}

    s3 = S3BronzeStorage("s3", "transit-clean", "https://r2.example.invalid", _FailingS3())
    healthy = MemoryPublicationTarget()
    publication = LivePublication(
        [TargetSpec(ObjectStorageTarget(s3)), TargetSpec(healthy)]
    )

    with caplog.at_level(logging.ERROR, logger="transit_ops.live.publication"):
        outcome = publication.publish(_snapshot(NOW, 10), NOW)

    assert not outcome.ok
    assert len(outcome.failures) == 1
    assert outcome.failures[0].operation == "write snapshot"
    assert outcome.failures[0].location == "s3://transit-clean/live/v2/demo.json"
    assert outcome.failures[0].detail == "S3 PutObject failed (AccessDenied)"
    # Sibling target still received the publication.
    assert "live/v2/demo.json" in healthy.objects

    messages = [record.getMessage() for record in caplog.records]
    assert len(messages) == 1
    assert "write snapshot" in messages[0]
    assert "s3://transit-clean/live/v2/demo.json" in messages[0]
    assert "S3 PutObject failed (AccessDenied)" in messages[0]
    assert "secret-body-never-logged" not in messages[0]


def test_failed_trip_bundle_and_prune_log_detail_without_secrets(
    caplog: pytest.LogCaptureFixture,
):
    fail_delete = True

    class _PartialS3:
        def __init__(self) -> None:
            self.fail_bundle = True

        def put_object(
            self, *, Bucket: str, Key: str, Body: bytes, ContentType: str  # noqa: N803
        ) -> dict[str, str]:
            del Bucket, ContentType
            if self.fail_bundle and "/bundles/" in Key:
                self.fail_bundle = False
                raise EndpointConnectionError(
                    endpoint_url="https://user:super-secret@r2.example.invalid/?token=topsecret"
                )
            return {"ETag": f'"{md5(Body, usedforsecurity=False).hexdigest()}"'}

        def delete_object(self, *, Bucket: str, Key: str) -> None:  # noqa: N803
            del Bucket, Key
            if fail_delete:
                err = ObjectStorageError(
                    "Delete failed at https://u:p@r2.example.invalid/k?X-Amz-Signature=deadbeef"
                )
                err.__cause__ = ClientError({"Error": {"Code": "SlowDown"}}, "DeleteObject")
                raise err

    s3 = S3BronzeStorage("s3", "transit-clean", "https://r2.example.invalid", _PartialS3())
    publication = LivePublication(
        [TargetSpec(ObjectStorageTarget(s3), every_seconds=0, content_addressed_bundles=True)]
    )

    with caplog.at_level(logging.WARNING, logger="transit_ops.live.publication"):
        first = publication.publish(_snapshot(NOW, 0), NOW)
        assert not first.ok
        assert first.failures[0].operation == "write trip bundle"
        assert "S3 request failed (EndpointConnectionError)" in first.failures[0].detail
        assert "super-secret" not in caplog.text
        assert "topsecret" not in caplog.text

        # Subsequent ticks succeed; once pruning triggers, the delete failure warns without failing.
        caplog.clear()
        for step in range(1, BUNDLE_GENERATIONS + 2):
            at = NOW + timedelta(seconds=20 * step)
            assert publication.publish(_snapshot(at, step), at).ok

    warnings = [
        record.getMessage() for record in caplog.records if record.levelno == logging.WARNING
    ]
    assert any(
        "prune trip bundle" in msg
        and "s3://transit-clean/live/v2/bundles/demo/trips." in msg
        and "S3 DeleteObject failed (SlowDown)" in msg
        for msg in warnings
    )
    assert "deadbeef" not in caplog.text


def test_local_object_storage_rewrites_bundle_deleted_outside_publisher(tmp_path: Path):
    store = LocalBronzeStorage("fallback", tmp_path / "fallback")
    publication = LivePublication(
        [TargetSpec(ObjectStorageTarget(store, "clean/"), content_addressed_bundles=True)]
    )
    snap = _snapshot(NOW, 10)
    assert publication.publish(snap, NOW).ok
    index = json.loads(store.read_bytes("clean/live/v2/demo/trips.json"))
    bundle_path = tmp_path / "fallback/clean/live/v2/bundles/demo" / index["bundle"]
    assert bundle_path.exists()

    # A backend on this machine is checked, so a bundle removed outside comes back.
    bundle_path.unlink()
    assert publication.publish(snap, NOW + timedelta(seconds=20)).ok
    assert bundle_path.exists()


def test_failure_while_packing_trips_fails_each_target_alone(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
):
    def refuse(*_args: object, **_kwargs: object) -> None:
        raise ValueError("trips cannot be packed")

    monkeypatch.setattr("transit_ops.live.publication.trip_partitions", refuse)
    first = MemoryPublicationTarget()
    second = MemoryPublicationTarget(prefix="clean/")
    publication = LivePublication([TargetSpec(first), TargetSpec(second)])

    with caplog.at_level(logging.ERROR):
        outcome = publication.publish(_snapshot(NOW, 10), NOW)

    # The first target's failure does not withhold the second target's snapshot.
    assert [failure.operation for failure in outcome.failures] == ["prepare publication"] * 2
    assert "live/v2/demo.json" in first.objects
    assert "clean/live/v2/demo.json" in second.objects
    assert caplog.text.count("ValueError: trips cannot be packed") == 2


def test_size_limit_leaves_main_snapshot_published():
    target = MemoryPublicationTarget()
    publication = LivePublication([TargetSpec(target)], max_trip_bundle_bytes=1)

    outcome = publication.publish(_snapshot(NOW, 10), NOW)
    assert not outcome.ok
    assert outcome.failures[0].operation == "encode trip bundle"
    assert "live/v2/demo.json" in target.objects
    assert "live/v2/demo/trips.json" not in target.objects
