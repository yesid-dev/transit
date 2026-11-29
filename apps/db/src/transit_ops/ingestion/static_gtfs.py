from __future__ import annotations

from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path

from transit_ops.core.models import ProviderManifest
from transit_ops.ingestion.common import (
    build_bronze_object_storage_path,
    safe_filename,
)
from transit_ops.ingestion.common import (
    compute_sha256_hex as _compute_sha256_hex,
)
from transit_ops.settings import Settings


def _safe_filename(source_url: str) -> str:
    return safe_filename(source_url, default_filename="download.zip")


def compute_sha256_hex(file_path: Path) -> str:
    return _compute_sha256_hex(file_path)


def build_static_object_storage_path(
    provider_id: str,
    endpoint_key: str,
    started_at_utc: datetime,
    source_url: str,
    checksum_sha256: str,
) -> str:
    return build_bronze_object_storage_path(
        provider_id=provider_id,
        endpoint_key=endpoint_key,
        partition_label="ingested_at_utc",
        observed_at_utc=started_at_utc,
        object_name=_safe_filename(source_url),
        checksum_sha256=checksum_sha256,
    )


@dataclass(frozen=True)
class StaticIngestionConfig:
    provider_id: str
    endpoint_key: str
    feed_kind: str
    source_format: str
    source_url: str
    storage_backend: str
    bronze_root: Path
    refresh_interval_seconds: int

    def as_dict(self) -> dict[str, object]:
        payload = asdict(self)
        payload["bronze_root"] = str(self.bronze_root)
        return payload


def build_static_ingestion_config(
    manifest: ProviderManifest,
    settings: Settings,
) -> StaticIngestionConfig:
    static_feed = manifest.static_feed()
    source_url = static_feed.resolved_source_url(settings)
    if not source_url:
        raise ValueError(
            "Static feed for provider "
            f"'{manifest.provider.provider_id}' does not have a resolved URL."
        )
    return StaticIngestionConfig(
        provider_id=manifest.provider.provider_id,
        endpoint_key=static_feed.endpoint_key,
        feed_kind=static_feed.feed_kind.value,
        source_format=static_feed.source_format.value,
        source_url=source_url,
        storage_backend=settings.BRONZE_STORAGE_BACKEND,
        bronze_root=Path(settings.BRONZE_LOCAL_ROOT),
        refresh_interval_seconds=static_feed.refresh_interval_seconds,
    )
