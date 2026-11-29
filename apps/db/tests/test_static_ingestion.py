from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path

from transit_ops.ingestion.static_gtfs import (
    build_static_ingestion_config,
    build_static_object_storage_path,
    compute_sha256_hex,
)
from transit_ops.providers.registry import ProviderRegistry
from transit_ops.settings import Settings


def test_build_static_object_storage_path() -> None:
    started_at_utc = datetime(2026, 3, 24, 11, 2, 3, 456789, tzinfo=UTC)

    storage_path = build_static_object_storage_path(
        provider_id="stm",
        endpoint_key="static_schedule",
        started_at_utc=started_at_utc,
        source_url="https://example.com/files/gtfs_stm.zip",
        checksum_sha256="a" * 64,
    )

    assert storage_path == (
        "stm/static_schedule/ingested_at_utc=2026-03-24/"
        "20260324T110203456789Z__aaaaaaaaaaaa__gtfs_stm.zip"
    )


def test_compute_sha256_hex(tmp_path: Path) -> None:
    file_path = tmp_path / "feed.zip"
    file_path.write_bytes(b"stm-static-feed")

    assert compute_sha256_hex(file_path) == (
        "1521aad99aa1294034da3b95d3159a73b475a28969162840d1e41ada2c92bb35"
    )


def test_manifest_driven_static_ingestion_config_uses_url_override() -> None:
    settings = Settings(
        _env_file=None,
        STM_STATIC_GTFS_URL="https://override.example.com/stm.zip",
        BRONZE_LOCAL_ROOT="./custom-bronze",
        BRONZE_STORAGE_BACKEND="local",
    )
    registry = ProviderRegistry.from_project_root(
        project_root=Path(__file__).resolve().parents[1],
        settings=settings,
    )

    config = build_static_ingestion_config(registry.get_provider("stm"), settings)

    assert config.provider_id == "stm"
    assert config.endpoint_key == "static_schedule"
    assert config.source_url == "https://override.example.com/stm.zip"
    assert config.bronze_root == Path("./custom-bronze")
    assert config.storage_backend == "local"


def test_manifest_driven_static_ingestion_config_supports_s3_backend() -> None:
    settings = Settings(
        _env_file=None,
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

    config = build_static_ingestion_config(registry.get_provider("stm"), settings)

    assert config.storage_backend == "s3"
    assert config.bronze_root == Path("./data/bronze")
