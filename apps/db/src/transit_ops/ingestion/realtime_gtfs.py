from __future__ import annotations

import logging
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path

from google.protobuf.message import DecodeError
from google.transit import gtfs_realtime_pb2

from transit_ops.core.models import ProviderManifest
from transit_ops.ingestion.common import (
    build_bronze_object_storage_path,
    build_request_details,
)
from transit_ops.settings import Settings

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class RealtimeIngestionConfig:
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
class RealtimeMessageMetadata:
    provider_id: str
    endpoint_key: str
    feed_kind: str
    # Missing feed timestamps fall back to capture time.
    feed_timestamp_utc: datetime | None
    entity_count: int

    def display_dict(self) -> dict[str, object]:
        payload = asdict(self)
        payload["feed_timestamp_utc"] = (
            self.feed_timestamp_utc.isoformat()
            if self.feed_timestamp_utc is not None
            else None
        )
        return payload


def build_realtime_ingestion_config(
    manifest: ProviderManifest,
    settings: Settings,
    endpoint_key: str,
) -> RealtimeIngestionConfig:
    realtime_feed = manifest.realtime_feed(endpoint_key)
    source_url = realtime_feed.resolved_source_url(settings)
    if not source_url:
        raise ValueError(
            "Realtime feed for provider "
            f"'{manifest.provider.provider_id}' and endpoint '{endpoint_key}' "
            "does not have a resolved URL."
        )
    request_details = build_request_details(
        source_url=source_url,
        auth=realtime_feed.auth,
        settings=settings,
    )
    request_headers = dict(request_details.request_headers)
    request_headers.setdefault("Accept", "application/x-protobuf")
    request_headers.setdefault("User-Agent", "transit-ops/0.1.0")
    return RealtimeIngestionConfig(
        provider_id=manifest.provider.provider_id,
        endpoint_key=realtime_feed.endpoint_key,
        feed_kind=realtime_feed.feed_kind.value,
        source_format=realtime_feed.source_format.value,
        source_url=source_url,
        request_url=request_details.request_url,
        request_headers=request_headers,
        storage_backend=settings.BRONZE_STORAGE_BACKEND,
        bronze_root=Path(settings.BRONZE_LOCAL_ROOT),
        refresh_interval_seconds=realtime_feed.refresh_interval_seconds,
    )


def build_realtime_object_storage_path(
    provider_id: str,
    endpoint_key: str,
    captured_at_utc: datetime,
    checksum_sha256: str,
) -> str:
    return build_bronze_object_storage_path(
        provider_id=provider_id,
        endpoint_key=endpoint_key,
        partition_label="captured_at_utc",
        observed_at_utc=captured_at_utc,
        object_name=f"{endpoint_key}.pb",
        checksum_sha256=checksum_sha256,
    )


def extract_realtime_metadata(
    payload_bytes: bytes,
    *,
    provider_id: str,
    endpoint_key: str,
) -> RealtimeMessageMetadata:
    message = gtfs_realtime_pb2.FeedMessage()
    try:
        message.ParseFromString(payload_bytes)
    except DecodeError as exc:
        raise ValueError(f"Failed to parse GTFS-RT protobuf payload: {exc}") from exc

    # Invalid or absent feed timestamps must not abort capture.
    header_timestamp = int(message.header.timestamp or 0)
    feed_timestamp_utc: datetime | None = None
    if header_timestamp > 0:
        try:
            feed_timestamp_utc = datetime.fromtimestamp(header_timestamp, tz=UTC)
        except (OverflowError, OSError, ValueError):
            logger.warning(
                "GTFS-RT feed header timestamp %r for %s/%s is out of range; "
                "falling back to capture time.",
                header_timestamp,
                provider_id,
                endpoint_key,
            )
    else:
        logger.info(
            "GTFS-RT feed for %s/%s omits its header timestamp; "
            "falling back to capture time.",
            provider_id,
            endpoint_key,
        )

    return RealtimeMessageMetadata(
        provider_id=provider_id,
        endpoint_key=endpoint_key,
        feed_kind=endpoint_key,
        feed_timestamp_utc=feed_timestamp_utc,
        entity_count=len(message.entity),
    )
