"""Tests for idempotent vehicle_labels/v1 backfill from raw captures."""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest
from google.transit.gtfs_realtime_pb2 import FeedMessage
from typer.testing import CliRunner

from transit_ops import clean_day_inputs
from transit_ops.clean_day import CLEANING_VERSION
from transit_ops.clean_day_output import version_key
from transit_ops.cli import app
from transit_ops.core.models import (
    AuthConfig,
    ProviderConfig,
    ProviderManifest,
    ProviderPublicConfig,
    ProviderRealtimeConfig,
    StaticFeedConfig,
    VehiclePositionsFeedConfig,
)
from transit_ops.vehicle_labels_backfill import backfill_vehicle_labels

DAY = date(2026, 11, 20)
ZONE = ZoneInfo("America/Toronto")


def _manifest(*, labelled: bool = True, stable: bool | None = None) -> ProviderManifest:
    return ProviderManifest(
        provider=ProviderConfig(
            provider_id="demo",
            display_name="Demo Transit",
            timezone="America/Toronto",
        ),
        realtime=ProviderRealtimeConfig(vehicle_label_source="label" if labelled else None),
        public=ProviderPublicConfig(stable_vehicle_ids=stable),
        feeds={
            "static_schedule": StaticFeedConfig(
                endpoint_key="static_schedule",
                feed_kind="static_schedule",
                source_format="gtfs_schedule_zip",
                enabled=True,
                source_url="https://example.invalid/gtfs.zip",
                auth=AuthConfig(auth_type="none"),
                refresh_interval_seconds=86400,
            ),
            "vehicle_positions": VehiclePositionsFeedConfig(
                endpoint_key="vehicle_positions",
                feed_kind="vehicle_positions",
                source_format="gtfs_rt_vehicle_positions",
                enabled=True,
                source_url="https://example.invalid/vp.pb",
                auth=AuthConfig(auth_type="none"),
                refresh_interval_seconds=20,
            ),
        },
    )


def _write_loose_vp(
    raw_root: Path, captured: datetime, vehicles: list[tuple[str, str | None]]
) -> None:
    feed = FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    feed.header.timestamp = int(captured.timestamp())
    for index, (vid, label) in enumerate(vehicles):
        vp = feed.entity.add(id=f"e{index}").vehicle
        vp.vehicle.id = vid
        if label is not None:
            vp.vehicle.label = label
        vp.position.latitude, vp.position.longitude = 45.5, -73.6
    payload = feed.SerializeToString()
    checksum = hashlib.sha256(payload).hexdigest()[:12]
    stamp = captured.astimezone(UTC)
    key = (
        f"demo/vehicle_positions/captured_at_utc={stamp:%Y-%m-%d}/"
        f"{stamp:%Y%m%dT%H%M%S}000000Z__{checksum}__0001.pb"
    )
    target = raw_root / key
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(payload)


def _write_built_manifest(clean_root: Path, day: date, *, status: str = "measured") -> Path:
    manifest = clean_root / version_key("demo", day) / "manifest.json"
    manifest.parent.mkdir(parents=True, exist_ok=True)
    manifest.write_text(json.dumps({"provider": "demo", "status": status}), encoding="utf-8")
    parquet = manifest.parent / "vehicle_positions.parquet"
    parquet.write_bytes(b"parquet-untouched")
    return manifest


def test_backfill_vehicle_labels_is_idempotent_and_preserves_parquet_and_manifests(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    raw_root = tmp_path / "raw"
    clean_root = tmp_path / "clean"
    t12 = datetime.combine(DAY, time(12, 0), ZONE).astimezone(UTC)
    _write_loose_vp(
        raw_root,
        t12,
        [
            ("uuid-1", "2204"),
            ("uuid-2", "2602"),
            ("40141", "40175"),
            ("40175", None),
        ],
    )
    manifest_built = _write_built_manifest(clean_root, DAY)
    _write_built_manifest(clean_root, DAY + timedelta(days=1), status="unmeasured")
    # DAY + 2 has no manifest at all (not_built).
    manifest_bytes_before = manifest_built.read_bytes()
    parquet_bytes_before = (manifest_built.parent / "vehicle_positions.parquet").read_bytes()

    monkeypatch.setattr(
        "transit_ops.vehicle_labels_backfill.declaration_for",
        lambda provider_id: _manifest(labelled=(provider_id == "demo")),
    )
    monkeypatch.setattr(clean_day_inputs, "declaration_for", lambda _: _manifest())

    # Dry run reports what would be written without touching storage.
    dry = backfill_vehicle_labels(
        str(raw_root),
        str(clean_root),
        first=DAY.isoformat(),
        last=(DAY + timedelta(days=2)).isoformat(),
        providers=["demo", "plain"],
        dry_run=True,
    )
    assert dry.dry_run is True
    assert dry.published == {"demo": {DAY.isoformat(): 2}}
    assert dry.unmeasured == {"demo": [(DAY + timedelta(days=1)).isoformat()]}
    assert dry.not_built == {"demo": [(DAY + timedelta(days=2)).isoformat()]}
    assert dry.skipped_unlabelled == ["plain"]
    side_file = (
        clean_root
        / "vehicle_labels"
        / "v1"
        / "demo"
        / DAY.isoformat()
        / f"v{CLEANING_VERSION}.json"
    )
    assert not side_file.exists()

    # First real run writes the side file and leaves Parquet and manifest untouched.
    first = backfill_vehicle_labels(
        str(raw_root),
        str(clean_root),
        first=DAY.isoformat(),
        last=(DAY + timedelta(days=2)).isoformat(),
        providers=["demo"],
    )
    assert first.published == {"demo": {DAY.isoformat(): 2}}
    assert first.failed == {}
    assert json.loads(side_file.read_text(encoding="utf-8")) == {
        "uuid-1": "2204",
        "uuid-2": "2602",
    }
    assert manifest_built.read_bytes() == manifest_bytes_before
    assert (
        manifest_built.parent / "vehicle_positions.parquet"
    ).read_bytes() == parquet_bytes_before

    # Second run is a pure no-op (idempotent).
    second = backfill_vehicle_labels(
        str(raw_root),
        str(clean_root),
        first=DAY.isoformat(),
        last=(DAY + timedelta(days=2)).isoformat(),
        providers=["demo"],
    )
    assert second.published == {}
    assert second.already_present == {"demo": [DAY.isoformat()]}

    # CLI entrypoint invokes the same workflow.
    runner = CliRunner()
    result = runner.invoke(
        app,
        [
            "backfill-vehicle-labels",
            "--source",
            str(raw_root),
            "--dest",
            str(clean_root),
            "--provider",
            "demo",
            "--from",
            DAY.isoformat(),
            "--to",
            DAY.isoformat(),
        ],
    )
    assert result.exit_code == 0, result.output
    payload = json.loads(result.output)
    assert payload["already_present"] == {"demo": [DAY.isoformat()]}


def test_backfill_vehicle_labels_reports_missing_raw_as_no_raw_and_exits_zero(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    raw_root = tmp_path / "raw"
    raw_root.mkdir()
    clean_root = tmp_path / "clean"
    day_no_raw = DAY
    day_no_labels = DAY + timedelta(days=1)
    _write_built_manifest(clean_root, day_no_raw)
    _write_built_manifest(clean_root, day_no_labels)
    _write_loose_vp(
        raw_root,
        datetime.combine(day_no_labels, time(12, 0), ZONE).astimezone(UTC),
        [("uuid-1", None)],
    )

    monkeypatch.setattr(
        "transit_ops.vehicle_labels_backfill.declaration_for",
        lambda _provider_id: _manifest(labelled=True),
    )
    monkeypatch.setattr(clean_day_inputs, "declaration_for", lambda _: _manifest())

    summary = backfill_vehicle_labels(
        str(raw_root),
        str(clean_root),
        first=day_no_raw.isoformat(),
        last=day_no_labels.isoformat(),
        providers=["demo"],
    )
    assert summary.no_raw == {"demo": [day_no_raw.isoformat()]}
    assert summary.no_labels == {"demo": [day_no_labels.isoformat()]}
    assert summary.failed == {}

    runner = CliRunner()
    result = runner.invoke(
        app,
        [
            "backfill-vehicle-labels",
            "--source",
            str(raw_root),
            "--dest",
            str(clean_root),
            "--provider",
            "demo",
            "--from",
            day_no_raw.isoformat(),
            "--to",
            day_no_labels.isoformat(),
        ],
    )
    assert result.exit_code == 0, result.output
    payload = json.loads(result.output)
    assert payload["no_raw"] == {"demo": [day_no_raw.isoformat()]}
    assert payload["no_labels"] == {"demo": [day_no_labels.isoformat()]}
    assert payload["failed"] == {}
