"""Tests for deliberate clean-day delete-and-rebuild path."""

from __future__ import annotations

import json
from datetime import date
from pathlib import Path

import pytest
from typer.testing import CliRunner

from transit_ops import clean_days_rebuild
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
)
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.rollups import rollup_key
from transit_ops.stretch_day import stretch_key_prefix

DAY1 = date(2026, 11, 20)
DAY2 = date(2026, 11, 21)
DAY3 = date(2026, 11, 22)


def _manifest(provider_id: str = "demo") -> ProviderManifest:
    return ProviderManifest(
        provider=ProviderConfig(
            provider_id=provider_id,
            display_name="Demo Transit",
            timezone="America/Toronto",
        ),
        realtime=ProviderRealtimeConfig(),
        public=ProviderPublicConfig(),
        feeds={
            "static_schedule": StaticFeedConfig(
                endpoint_key="static_schedule",
                feed_kind="static_schedule",
                source_format="gtfs_schedule_zip",
                enabled=True,
                source_url="https://example.invalid/gtfs.zip",
                auth=AuthConfig(auth_type="none"),
                refresh_interval_seconds=86400,
            )
        },
    )


def _seed_clean_day(
    clean_root: Path, provider: str, day: date, *, with_stretch: bool = True
) -> None:
    day_dir = clean_root / version_key(provider, day)
    day_dir.mkdir(parents=True, exist_ok=True)
    (day_dir / "manifest.json").write_text('{"status":"measured"}', encoding="utf-8")
    (day_dir / "stop_events.parquet").write_bytes(b"old-stops")
    (day_dir / "trip_days.parquet").write_bytes(b"old-trips")

    rollup = clean_root / rollup_key(provider, day, cleaning_version=CLEANING_VERSION)
    rollup.parent.mkdir(parents=True, exist_ok=True)
    rollup.write_text('{"day":"old"}', encoding="utf-8")

    if with_stretch:
        s_dir = clean_root / stretch_key_prefix(provider, day)
        s_dir.mkdir(parents=True, exist_ok=True)
        (s_dir / "manifest.json").write_text('{"stretch":"old"}', encoding="utf-8")
        (s_dir / "passes.parquet").write_bytes(b"old-passes")


def test_storage_delete_clean_day_object_refuses_protected_paths(tmp_path: Path) -> None:
    storage = LocalBronzeStorage(storage_backend="local", root=tmp_path)
    for forbidden in (
        "archive/v1/captures/demo/vp/2026/11/2026-11-20.c1.pack.xz",
        "demo/vehicle_positions/captured_at_utc=2026-11-20/file.pb",
        "search/v1/demo/2026-11-20/v13.json",
        "live/v2/demo/snapshot.json",
        "demo/2026-11-20/v13/../v12/manifest.json",
        "demo/2026-11-20/v13/sub/file.parquet",
    ):
        with pytest.raises(ValueError, match="Refusing to delete"):
            storage.delete_clean_day_object(forbidden)


def test_rebuild_clean_days_dry_run_and_scoped_delete_then_rebuild(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    raw_root = tmp_path / "raw"
    clean_root = tmp_path / "clean"
    raw_file = raw_root / "demo" / "vehicle_positions" / "captured.pb"
    raw_file.parent.mkdir(parents=True, exist_ok=True)
    raw_file.write_bytes(b"raw-capture-untouched")

    _seed_clean_day(clean_root, "demo", DAY1)
    _seed_clean_day(clean_root, "demo", DAY2, with_stretch=False)
    _seed_clean_day(clean_root, "demo", DAY3)  # outside range -> must stay
    _seed_clean_day(clean_root, "other", DAY1)  # other city -> must stay
    search_file = (
        clean_root / "search" / "v1" / "demo" / DAY1.isoformat() / f"v{CLEANING_VERSION}.json"
    )
    search_file.parent.mkdir(parents=True, exist_ok=True)
    search_file.write_text("{}", encoding="utf-8")

    monkeypatch.setattr(clean_days_rebuild, "declaration_for", _manifest)

    # Reject same source and dest.
    with pytest.raises(ValueError, match="different storage locations"):
        clean_days_rebuild.rebuild_clean_days(
            "demo", str(clean_root), str(clean_root), first=DAY1.isoformat(), last=DAY2.isoformat()
        )

    # Dry run lists exact keys and counts without deleting or calling run_clean_days.
    rebuild_calls: list[tuple[str, tuple[str, str]]] = []
    monkeypatch.setattr(
        clean_days_rebuild,
        "run_clean_days",
        lambda provider, source, dest, *, selection, **kwargs: rebuild_calls.append(
            (provider, selection)
        ),
    )
    runner = CliRunner()
    dry_res = runner.invoke(
        app,
        [
            "rebuild-clean-days",
            "--provider",
            "demo",
            "--source",
            str(raw_root),
            "--dest",
            str(clean_root),
            "--from",
            DAY1.isoformat(),
            "--to",
            DAY2.isoformat(),
            "--dry-run",
        ],
    )
    assert dry_res.exit_code == 0, dry_res.output
    dry = json.loads(dry_res.output)
    assert dry["dry_run"] is True
    assert dry["rebuilt"] is False
    assert (
        dry["delete_count"] == 10
    )  # DAY1: 3 clean + 1 rollup + 2 stretch; DAY2: 3 clean + 1 rollup
    assert dry["deleted_count"] == 0
    assert dry["keys_by_day"][DAY1.isoformat()][0].endswith("/manifest.json")
    assert rebuild_calls == []
    assert (clean_root / version_key("demo", DAY1) / "manifest.json").exists()

    # Real run deletes ONLY demo DAY1..DAY2 clean objects and triggers run_clean_days.
    real_res = runner.invoke(
        app,
        [
            "rebuild-clean-days",
            "--provider",
            "demo",
            "--source",
            str(raw_root),
            "--dest",
            str(clean_root),
            "--from",
            DAY1.isoformat(),
            "--to",
            DAY2.isoformat(),
        ],
    )
    assert real_res.exit_code == 0, real_res.output
    real = json.loads(real_res.output)
    assert real["dry_run"] is False
    assert real["deleted_count"] == 10
    assert real["rebuilt"] is True
    assert rebuild_calls == [("demo", (DAY1.isoformat(), DAY2.isoformat()))]

    # Target days deleted; other day, other city, search index, and raw capture untouched.
    assert not (clean_root / version_key("demo", DAY1) / "manifest.json").exists()
    assert not (clean_root / version_key("demo", DAY2) / "stop_events.parquet").exists()
    assert not (clean_root / rollup_key("demo", DAY1, cleaning_version=CLEANING_VERSION)).exists()
    assert not (clean_root / stretch_key_prefix("demo", DAY1) / "passes.parquet").exists()
    assert (clean_root / version_key("demo", DAY3) / "manifest.json").exists()
    assert (clean_root / version_key("other", DAY1) / "manifest.json").exists()
    assert search_file.exists()
    assert raw_file.read_bytes() == b"raw-capture-untouched"
