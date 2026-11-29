from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path

from transit_ops.core.models import ProviderManifest
from transit_ops.ingestion.common import (
    build_bronze_object_storage_path,
    build_request_details,
)
from transit_ops.ingestion.service_alerts import convert_gtfs_rt_alerts_to_i3_payload
from transit_ops.settings import Settings

I3_ENDPOINT_KEY = "i3_alerts"
SERVICE_ALERTS_ENDPOINT_KEY = "service_alerts"


@dataclass(frozen=True)
class I3IngestionConfig:
    provider_id: str
    endpoint_key: str
    feed_kind: str
    source_format: str
    source_url: str
    request_url: str
    request_headers: dict[str, str]
    storage_backend: str
    bronze_root: Path
    refresh_interval_seconds: int


@dataclass(frozen=True)
class I3Metadata:
    provider_id: str
    endpoint_key: str
    api_version: str | None
    alert_count: int
    raw_payload_json: object

    def display_dict(self) -> dict[str, object]:
        return asdict(self)


def build_i3_ingestion_config(
    manifest: ProviderManifest,
    settings: Settings,
) -> I3IngestionConfig:
    i3_feed = manifest.i3_alerts_feed()
    source_url = i3_feed.resolved_source_url(settings)
    if not source_url:
        raise ValueError(
            f"i3 alert feed for provider '{manifest.provider.provider_id}' "
            "does not have a resolved URL."
        )
    request_details = build_request_details(
        source_url=source_url,
        auth=i3_feed.auth,
        settings=settings,
    )
    request_headers = dict(request_details.request_headers)
    request_headers.setdefault("Accept", "application/json")
    request_headers.setdefault("User-Agent", "transit-ops/0.1.0")
    return I3IngestionConfig(
        provider_id=manifest.provider.provider_id,
        endpoint_key=i3_feed.endpoint_key,
        feed_kind=i3_feed.feed_kind.value,
        source_format=i3_feed.source_format.value,
        source_url=source_url,
        request_url=request_details.request_url,
        request_headers=request_headers,
        storage_backend=settings.BRONZE_STORAGE_BACKEND,
        bronze_root=Path(settings.BRONZE_LOCAL_ROOT),
        refresh_interval_seconds=i3_feed.refresh_interval_seconds,
    )


def build_i3_object_storage_path(
    *,
    provider_id: str,
    captured_at_utc: datetime,
    checksum_sha256: str,
) -> str:
    return build_bronze_object_storage_path(
        provider_id=provider_id,
        endpoint_key=I3_ENDPOINT_KEY,
        partition_label="captured_at_utc",
        observed_at_utc=captured_at_utc,
        object_name="i3_alerts.json",
        checksum_sha256=checksum_sha256,
    )


def build_service_alerts_ingestion_config(
    manifest: ProviderManifest,
    settings: Settings,
) -> I3IngestionConfig:
    feed = manifest.service_alerts_feed()
    if feed is None:
        raise ValueError(
            f"Service alerts feed for provider '{manifest.provider.provider_id}' "
            "is not configured."
        )
    source_url = feed.resolved_source_url(settings)
    if not source_url:
        raise ValueError(
            f"Service alerts feed for provider '{manifest.provider.provider_id}' "
            "does not have a resolved URL."
        )
    request_details = build_request_details(
        source_url=source_url,
        auth=feed.auth,
        settings=settings,
    )
    request_headers = dict(request_details.request_headers)
    request_headers.setdefault("Accept", "application/x-protobuf")
    request_headers.setdefault("User-Agent", "transit-ops/0.1.0")
    return I3IngestionConfig(
        provider_id=manifest.provider.provider_id,
        endpoint_key=feed.endpoint_key,
        feed_kind=feed.feed_kind.value,
        source_format=feed.source_format.value,
        source_url=source_url,
        request_url=request_details.request_url,
        request_headers=request_headers,
        storage_backend=settings.BRONZE_STORAGE_BACKEND,
        bronze_root=Path(settings.BRONZE_LOCAL_ROOT),
        refresh_interval_seconds=feed.refresh_interval_seconds,
    )


def build_service_alerts_object_storage_path(
    *,
    provider_id: str,
    captured_at_utc: datetime,
    checksum_sha256: str,
) -> str:
    return build_bronze_object_storage_path(
        provider_id=provider_id,
        endpoint_key=SERVICE_ALERTS_ENDPOINT_KEY,
        partition_label="captured_at_utc",
        observed_at_utc=captured_at_utc,
        object_name="service_alerts.pb",
        checksum_sha256=checksum_sha256,
    )


def extract_service_alerts_metadata(
    payload_bytes: bytes, *, provider_id: str
) -> I3Metadata:
    payload = convert_gtfs_rt_alerts_to_i3_payload(payload_bytes)
    version = payload.get("gtfsRealtimeVersion")
    alerts = payload.get("alerts")
    return I3Metadata(
        provider_id=provider_id,
        endpoint_key=SERVICE_ALERTS_ENDPOINT_KEY,
        api_version=str(version) if version is not None else None,
        alert_count=len(alerts) if isinstance(alerts, list) else 0,
        raw_payload_json=payload,
    )


def _alert_items(payload: object) -> list[object]:
    if isinstance(payload, list):
        return payload
    if not isinstance(payload, dict):
        raise ValueError("i3 JSON payload must be an object or an array.")
    for key in ("alerts", "messages", "data", "items", "results"):
        value = payload.get(key)
        if isinstance(value, list):
            return value
    return []


def extract_i3_metadata(payload_bytes: bytes, *, provider_id: str) -> I3Metadata:
    try:
        payload = json.loads(payload_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"Failed to parse i3 JSON payload: {exc}") from exc

    api_version = None
    if isinstance(payload, dict):
        raw_version = (
            payload.get("apiVersion")
            or payload.get("api_version")
            or payload.get("version")
        )
        api_version = str(raw_version) if raw_version is not None else None

    return I3Metadata(
        provider_id=provider_id,
        endpoint_key=I3_ENDPOINT_KEY,
        api_version=api_version,
        alert_count=len(_alert_items(payload)),
        raw_payload_json=payload,
    )
