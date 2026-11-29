from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path

from transit_ops.ingestion.gis import (
    build_gis_ingestion_config,
    build_gis_object_storage_path,
)
from transit_ops.providers.registry import ProviderRegistry
from transit_ops.settings import Settings


def test_build_gis_object_storage_path() -> None:
    started_at_utc = datetime(2026, 5, 25, 11, 2, 3, 456789, tzinfo=UTC)

    storage_path = build_gis_object_storage_path(
        provider_id="stm",
        endpoint_key="gis_static",
        started_at_utc=started_at_utc,
        source_url="https://example.com/files/stm_sig.zip",
        checksum_sha256="b" * 64,
    )

    assert storage_path == (
        "stm/gis_static/ingested_at_utc=2026-05-25/"
        "20260525T110203456789Z__bbbbbbbbbbbb__stm_sig.zip"
    )


def test_build_gis_object_storage_path_uses_default_stm_sig_filename() -> None:
    started_at_utc = datetime(2026, 5, 25, 11, 2, 3, 456789, tzinfo=UTC)

    storage_path = build_gis_object_storage_path(
        provider_id="stm",
        endpoint_key="gis_static",
        started_at_utc=started_at_utc,
        source_url="https://example.com/",
        checksum_sha256="b" * 64,
    )

    assert storage_path == (
        "stm/gis_static/ingested_at_utc=2026-05-25/"
        "20260525T110203456789Z__bbbbbbbbbbbb__stm_sig.zip"
    )


def test_build_gis_ingestion_config_uses_url_override() -> None:
    settings = Settings(
        _env_file=None,
        STM_GIS_URL="https://override.example.com/custom-gis.zip",
        BRONZE_LOCAL_ROOT="./custom-bronze",
        BRONZE_STORAGE_BACKEND="local",
    )
    registry = ProviderRegistry.from_project_root(
        project_root=Path(__file__).resolve().parents[1],
        settings=settings,
    )

    config = build_gis_ingestion_config(registry.get_provider("stm"), settings)

    assert config.provider_id == "stm"
    assert config.endpoint_key == "gis_static"
    assert config.feed_kind == "gis_static"
    assert config.source_format == "stm_gis_zip"
    assert config.source_url == "https://override.example.com/custom-gis.zip"
    assert config.bronze_root == Path("./custom-bronze")
    assert config.storage_backend == "local"
