import hashlib
import json
from datetime import UTC, datetime, timedelta

import yaml
from capture_fixtures import CONFIG

from transit_ops.capture_freshness import check_capture_freshness
from transit_ops.ingestion.common import (
    build_bronze_object_storage_path,
    build_realtime_object_storage_path,
)
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.providers.registry import ProviderRegistry
from transit_ops.raw_spool import RawSpool


def test_capture_freshness_lists_only_opted_in_cities_and_enabled_feeds(tmp_path):
    providers = tmp_path / "providers"
    providers.mkdir()
    template = yaml.safe_load((CONFIG / "sto.yaml").read_text(encoding="utf-8"))
    for city in ("fixture_capture", "fixture_legacy"):
        decl = yaml.safe_load(yaml.safe_dump(template))
        decl["id"] = city
        decl["stage"] = "candidate"
        decl["capture_enabled"] = city == "fixture_capture"
        decl["feeds"] = [f for f in decl["feeds"] if f["family"] != "alerts"]
        (providers / f"{city}.yaml").write_text(yaml.safe_dump(decl), encoding="utf-8")

    storage = LocalBronzeStorage("local", tmp_path / "objects")
    storage.root.mkdir()
    now = datetime(2026, 11, 25, 0, 0, 10, tzinfo=UTC)
    for feed, age, partition in (
        ("static_schedule", 86_400, "ingested_at_utc"),
        ("trip_updates", 700, "captured_at_utc"),
        ("trip_updates", 10 * 60, "captured_at_utc"),
        ("trip_updates", -60, "captured_at_utc"),
        ("trip_updates", 5 * 86_400, "captured_at_utc"),
        ("vehicle_positions", 16 * 60, "captured_at_utc"),
    ):
        key = build_bronze_object_storage_path(
            provider_id="fixture_capture",
            endpoint_key=feed,
            partition_label=partition,
            observed_at_utc=now - timedelta(seconds=age),
            object_name="sample",
            checksum_sha256="0" * 64,
        )
        blob = tmp_path / "sample"
        blob.write_bytes(b"raw feed")
        storage.put_if_absent(blob, key)

    readings = check_capture_freshness(ProviderRegistry(providers), storage, now=now)

    assert {
        (reading.city, reading.feed): (reading.status, reading.age_seconds, reading.limit_seconds)
        for reading in readings
    } == {
        ("fixture_capture", "static_schedule"): ("fresh", 86_400, 36 * 3600),
        ("fixture_capture", "trip_updates"): ("fresh", 10 * 60, 15 * 60),
        ("fixture_capture", "vehicle_positions"): ("late", 16 * 60, 15 * 60),
    }

    storage = LocalBronzeStorage("local", tmp_path / "empty")
    missing = check_capture_freshness(ProviderRegistry(providers), storage, now=now)
    assert len(missing) == 3
    assert all(reading.status == "missing" for reading in missing)


def test_realtime_freshness_narrows_to_hour_prefix_and_falls_back_when_late(tmp_path):
    class SpyStorage(LocalBronzeStorage):
        def __init__(self, root):
            super().__init__("local", root)
            object.__setattr__(self, "prefix_calls", [])
            object.__setattr__(self, "key_calls", [])

        def list_prefixes(self, prefix: str):
            self.prefix_calls.append(prefix)  # type: ignore[attr-defined]
            return super().list_prefixes(prefix)

        def list_keys(self, prefix: str):
            self.key_calls.append(prefix)  # type: ignore[attr-defined]
            return super().list_keys(prefix)

    providers = tmp_path / "providers"
    providers.mkdir()
    decl = yaml.safe_load((CONFIG / "sto.yaml").read_text(encoding="utf-8"))
    decl["id"] = "demo"
    decl["stage"] = "candidate"
    decl["capture_enabled"] = True
    decl["feeds"] = [f for f in decl["feeds"] if f["family"] != "alerts"]
    (providers / "demo.yaml").write_text(yaml.safe_dump(decl), encoding="utf-8")

    storage = SpyStorage(tmp_path / "objects")
    storage.root.mkdir()
    now = datetime(2026, 11, 25, 14, 15, 0, tzinfo=UTC)
    fresh_key = build_bronze_object_storage_path(
        provider_id="demo",
        endpoint_key="trip_updates",
        partition_label="captured_at_utc",
        observed_at_utc=now - timedelta(seconds=30),
        object_name="sample",
        checksum_sha256="0" * 64,
    )
    stale_key = build_bronze_object_storage_path(
        provider_id="demo",
        endpoint_key="vehicle_positions",
        partition_label="captured_at_utc",
        observed_at_utc=now - timedelta(hours=3),
        object_name="sample",
        checksum_sha256="1" * 64,
    )
    storage.put_bytes_if_absent(b"fresh", fresh_key)
    storage.put_bytes_if_absent(b"stale", stale_key)

    readings = {
        r.feed: r for r in check_capture_freshness(ProviderRegistry(providers), storage, now=now)
    }
    assert readings["trip_updates"].status == "fresh"
    assert readings["vehicle_positions"].status == "late"
    # Fresh realtime feed resolved in the current UTC hour without calling list_prefixes.
    assert not any("trip_updates" in p for p in storage.prefix_calls)  # type: ignore[attr-defined]
    assert "demo/trip_updates/captured_at_utc=2026-11-25/20261125T14" in storage.key_calls  # type: ignore[attr-defined]
    # 3-hour-old feed fell back to list_prefixes after probing current and previous hours.
    assert any("vehicle_positions" in p for p in storage.prefix_calls)  # type: ignore[attr-defined]


def _demo_city(tmp_path):
    providers = tmp_path / "providers"
    providers.mkdir()
    decl = yaml.safe_load((CONFIG / "sto.yaml").read_text(encoding="utf-8"))
    decl.update(id="demo", stage="candidate", capture_enabled=True)
    decl["feeds"] = [f for f in decl["feeds"] if f["family"] in ("trip_updates", "schedule")]
    (providers / "demo.yaml").write_text(yaml.safe_dump(decl), encoding="utf-8")
    storage = LocalBronzeStorage("local", tmp_path / "objects")
    storage.root.mkdir()
    return ProviderRegistry(providers), storage


def _heartbeat(storage, now, updated_age, feed):
    storage.put_overwrite(
        "heartbeats/v1/demo.json",
        json.dumps(
            {
                "provider": "demo",
                "updated_at_utc": (now - timedelta(seconds=updated_age)).isoformat(),
                "heartbeat_seconds": 900,
                "feeds": {"trip_updates": feed},
            }
        ).encode(),
    )


def test_heartbeat_quiet_hours_and_hour_packs_count_as_capture_evidence(tmp_path):
    registry, storage = _demo_city(tmp_path)
    now = datetime(2026, 11, 25, 6, 40, tzinfo=UTC)

    def reading():
        return {r.feed: r for r in check_capture_freshness(registry, storage, now=now)}[
            "trip_updates"
        ]

    assert reading().status == "missing"
    # Inside declared quiet hours the worker reports not_scheduled: fresh, not late.
    _heartbeat(storage, now, 300, {"status": "not_scheduled", "last_capture_at_utc": None})
    assert (reading().status, reading().age_seconds) == ("fresh", 300)
    # A stopped worker's old heartbeat is not believed.
    _heartbeat(storage, now, 7200, {"status": "not_scheduled", "last_capture_at_utc": None})
    assert reading().status == "missing"
    # A capture the heartbeat reports may be one heartbeat interval older than the limit.
    last = (now - timedelta(seconds=1500)).isoformat()
    _heartbeat(storage, now, 600, {"status": "active", "last_capture_at_utc": last})
    assert (reading().status, reading().limit_seconds) == ("fresh", 1800)
    last = (now - timedelta(seconds=2000)).isoformat()
    _heartbeat(storage, now, 600, {"status": "error", "last_capture_at_utc": last})
    assert reading().status == "late"

    # An hour pack shipped by the spool is evidence on its own.
    storage.root.joinpath("heartbeats/v1/demo.json").unlink()
    spool = RawSpool(tmp_path / "spool", "demo", max_bytes=1 << 30)
    captured = now.replace(minute=0) - timedelta(minutes=2)
    payload = b"trip updates"
    key = build_realtime_object_storage_path(
        "demo", "trip_updates", captured, hashlib.sha256(payload).hexdigest()
    )
    spool.write_capture(key, payload)
    spool.flush(storage, {"trip_updates": "trip_updates"}, before=now)
    assert (reading().status, reading().age_seconds, reading().limit_seconds) == (
        "fresh",
        42 * 60,
        900 + 3600,
    )
    # Legacy per-poll objects still count, and the newest evidence wins.
    newer = now - timedelta(seconds=40)
    storage.put_bytes_if_absent(
        b"x", build_realtime_object_storage_path("demo", "trip_updates", newer, "a" * 64)
    )
    assert reading().age_seconds == 40
