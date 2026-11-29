from __future__ import annotations

import hashlib
from datetime import UTC, datetime
from pathlib import Path

from google.transit import gtfs_realtime_pb2

from transit_ops.ingestion.common import compute_sha256_hex
from transit_ops.ingestion.realtime_gtfs import (
    build_realtime_ingestion_config,
    build_realtime_object_storage_path,
    extract_realtime_metadata,
)
from transit_ops.providers.registry import ProviderRegistry
from transit_ops.settings import Settings


def _build_feed_message_bytes(
    *,
    timestamp: int,
    entity_count: int,
    endpoint_key: str,
) -> bytes:
    message = gtfs_realtime_pb2.FeedMessage()
    message.header.gtfs_realtime_version = "2.0"
    message.header.timestamp = timestamp

    for entity_index in range(entity_count):
        entity = message.entity.add()
        entity.id = f"{endpoint_key}-{entity_index}"
        if endpoint_key == "trip_updates":
            entity.trip_update.trip.trip_id = f"trip-{entity_index}"
        else:
            entity.vehicle.trip.trip_id = f"trip-{entity_index}"

    return message.SerializeToString()


def test_build_realtime_object_storage_path() -> None:
    captured_at_utc = datetime(2026, 3, 24, 12, 15, 16, 987654, tzinfo=UTC)

    storage_path = build_realtime_object_storage_path(
        provider_id="stm",
        endpoint_key="trip_updates",
        captured_at_utc=captured_at_utc,
        checksum_sha256="b" * 64,
    )

    assert storage_path == (
        "stm/trip_updates/captured_at_utc=2026-03-24/"
        "20260324T121516987654Z__bbbbbbbbbbbb__trip_updates.pb"
    )


def test_manifest_driven_realtime_config_uses_api_key_header_and_override() -> None:
    settings = Settings(
        _env_file=None,
        STM_API_KEY="demo-key",
        STM_RT_TRIP_UPDATES_URL="https://override.example.com/tripUpdates",
        BRONZE_LOCAL_ROOT="./custom-bronze",
        BRONZE_STORAGE_BACKEND="local",
    )
    registry = ProviderRegistry.from_project_root(
        project_root=Path(__file__).resolve().parents[1],
        settings=settings,
    )

    config = build_realtime_ingestion_config(
        registry.get_provider("stm"),
        settings,
        "trip_updates",
    )

    assert config.provider_id == "stm"
    assert config.endpoint_key == "trip_updates"
    assert config.source_url == "https://override.example.com/tripUpdates"
    assert config.request_url == "https://override.example.com/tripUpdates"
    assert config.request_headers == {
        "apiKey": "demo-key",
        "Accept": "application/x-protobuf",
        "User-Agent": "transit-ops/0.1.0",
    }
    assert config.bronze_root == Path("./custom-bronze")
    assert config.storage_backend == "local"


def test_manifest_driven_realtime_config_supports_s3_backend() -> None:
    settings = Settings(
        _env_file=None,
        STM_API_KEY="demo-key",
        BRONZE_STORAGE_BACKEND="s3",
        BRONZE_S3_ENDPOINT="https://example.r2.cloudflarestorage.com",
        BRONZE_S3_BUCKET="bronze-bucket",
        BRONZE_S3_ACCESS_KEY="access",
        BRONZE_S3_SECRET_KEY="secret",
        BRONZE_S3_REGION="auto",
    )
    registry = ProviderRegistry.from_project_root(
        project_root=Path(__file__).resolve().parents[1],
        settings=settings,
    )

    config = build_realtime_ingestion_config(
        registry.get_provider("stm"),
        settings,
        "vehicle_positions",
    )

    assert config.storage_backend == "s3"
    assert config.bronze_root == Path("./data/bronze")


def test_realtime_checksum_uses_sha256(tmp_path: Path) -> None:
    file_path = tmp_path / "trip_updates.pb"
    payload = b"gtfs-rt-snapshot"
    file_path.write_bytes(payload)

    assert compute_sha256_hex(file_path) == hashlib.sha256(payload).hexdigest()


def test_extract_realtime_metadata_from_protobuf_bytes() -> None:
    payload_bytes = _build_feed_message_bytes(
        timestamp=1_774_750_400,
        entity_count=2,
        endpoint_key="trip_updates",
    )

    metadata = extract_realtime_metadata(
        payload_bytes,
        provider_id="stm",
        endpoint_key="trip_updates",
    )

    assert metadata.provider_id == "stm"
    assert metadata.endpoint_key == "trip_updates"
    assert metadata.feed_kind == "trip_updates"
    assert metadata.entity_count == 2
    assert metadata.feed_timestamp_utc == datetime.fromtimestamp(1_774_750_400, tz=UTC)


def test_extract_realtime_metadata_tolerates_missing_header_timestamp() -> None:
    message = gtfs_realtime_pb2.FeedMessage()
    message.header.gtfs_realtime_version = "2.0"
    message.entity.add().id = "missing-ts"

    metadata = extract_realtime_metadata(
        message.SerializeToString(),
        provider_id="stm",
        endpoint_key="vehicle_positions",
    )

    assert metadata.feed_timestamp_utc is None
    assert metadata.entity_count == 1
