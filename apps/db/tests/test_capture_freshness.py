from datetime import UTC, datetime, timedelta

import yaml
from capture_fixtures import CONFIG

from transit_ops.capture_freshness import check_capture_freshness
from transit_ops.ingestion.common import build_bronze_object_storage_path
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.providers.registry import ProviderRegistry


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
        r.feed: r
        for r in check_capture_freshness(ProviderRegistry(providers), storage, now=now)
    }
    assert readings["trip_updates"].status == "fresh"
    assert readings["vehicle_positions"].status == "late"
    # Fresh realtime feed resolved in the current UTC hour without calling list_prefixes.
    assert not any("trip_updates" in p for p in storage.prefix_calls)  # type: ignore[attr-defined]
    assert "demo/trip_updates/captured_at_utc=2026-11-25/20261125T14" in storage.key_calls  # type: ignore[attr-defined]
    # 3-hour-old feed fell back to list_prefixes after probing current and previous hours.
    assert any("vehicle_positions" in p for p in storage.prefix_calls)  # type: ignore[attr-defined]
