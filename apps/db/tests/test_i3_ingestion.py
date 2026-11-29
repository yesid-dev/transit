from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path

from transit_ops.ingestion.i3 import (
    build_i3_ingestion_config,
    build_i3_object_storage_path,
    extract_i3_metadata,
)
from transit_ops.providers.registry import ProviderRegistry
from transit_ops.settings import Settings


def test_i3_manifest_config_uses_json_accept_header_and_url_override() -> None:
    settings = Settings(
        _env_file=None,
        STM_API_KEY="demo-key",
        STM_I3_ALERTS_URL="https://override.example.com/i3/messages",
        BRONZE_STORAGE_BACKEND="local",
        BRONZE_LOCAL_ROOT="./bronze",
    )
    registry = ProviderRegistry.from_project_root(
        project_root=Path(__file__).resolve().parents[1],
        settings=settings,
    )

    config = build_i3_ingestion_config(registry.get_provider("stm"), settings)

    assert config.provider_id == "stm"
    assert config.endpoint_key == "i3_alerts"
    assert config.source_format == "api_i3_json"
    assert config.source_url == "https://override.example.com/i3/messages"
    assert config.request_headers == {
        "apiKey": "demo-key",
        "Accept": "application/json",
        "User-Agent": "transit-ops/0.1.0",
    }


def test_i3_storage_path_uses_json_name() -> None:
    captured_at_utc = datetime(2026, 5, 25, 4, 5, 6, 123456, tzinfo=UTC)

    assert build_i3_object_storage_path(
        provider_id="stm",
        captured_at_utc=captured_at_utc,
        checksum_sha256="f" * 64,
    ) == (
        "stm/i3_alerts/captured_at_utc=2026-05-25/"
        "20260525T040506123456Z__ffffffffffff__i3_alerts.json"
    )


def test_extract_i3_metadata_accepts_alerts_or_messages_payloads() -> None:
    payload = {
        "apiVersion": "2",
        "alerts": [{"id": "a1"}, {"id": "a2"}],
    }

    metadata = extract_i3_metadata(
        json.dumps(payload).encode("utf-8"),
        provider_id="stm",
    )

    assert metadata.provider_id == "stm"
    assert metadata.endpoint_key == "i3_alerts"
    assert metadata.api_version == "2"
    assert metadata.alert_count == 2
    assert metadata.raw_payload_json == payload
