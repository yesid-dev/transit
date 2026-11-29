from __future__ import annotations

from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path
from urllib.parse import urlparse

from transit_ops.core.errors import OptionalSourceUnavailable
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
    return safe_filename(Path(urlparse(source_url).path).name, default_filename="stm_sig.zip")


def compute_sha256_hex(file_path: Path) -> str:
    return _compute_sha256_hex(file_path)


def build_gis_object_storage_path(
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
class GisIngestionConfig:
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


def build_gis_ingestion_config(
    manifest: ProviderManifest,
    settings: Settings,
) -> GisIngestionConfig:
    gis_feed = manifest.gis_feed()
    if gis_feed is None:
        raise OptionalSourceUnavailable(
            f"Provider '{manifest.provider.provider_id}' has no gis_static feed "
            "configured; route geometry comes from the GTFS shapes.txt instead."
        )
    source_url = gis_feed.resolved_source_url(settings)
    if not source_url:
        raise ValueError(
            "GIS feed for provider "
            f"'{manifest.provider.provider_id}' does not have a resolved URL."
        )
    return GisIngestionConfig(
        provider_id=manifest.provider.provider_id,
        endpoint_key=gis_feed.endpoint_key,
        feed_kind=gis_feed.feed_kind.value,
        source_format=gis_feed.source_format.value,
        source_url=source_url,
        storage_backend=settings.BRONZE_STORAGE_BACKEND,
        bronze_root=Path(settings.BRONZE_LOCAL_ROOT),
        refresh_interval_seconds=gis_feed.refresh_interval_seconds,
    )
