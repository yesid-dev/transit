"""Tests for deliberate clean-day delete-and-rebuild path."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from zipfile import ZipFile
from zoneinfo import ZoneInfo

import pytest
import typer
from google.transit.gtfs_realtime_pb2 import FeedMessage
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
    VehiclePositionsFeedConfig,
)
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.rollups import rollup_key
from transit_ops.stretch_day import SOURCE_FILES, stretch_key_prefix

DAY1 = date(2026, 11, 20)
DAY2 = date(2026, 11, 21)
DAY3 = date(2026, 11, 22)


def _manifest(
    provider_id: str = "demo",
    *,
    clean_days_from: date | None = None,
    with_realtime: bool = False,
) -> ProviderManifest:
    feeds: dict[str, StaticFeedConfig | VehiclePositionsFeedConfig] = {
        "static_schedule": StaticFeedConfig(
            endpoint_key="static_schedule",
            feed_kind="static_schedule",
            source_format="gtfs_schedule_zip",
            enabled=True,
            source_url="https://example.invalid/gtfs.zip",
            auth=AuthConfig(auth_type="none"),
            refresh_interval_seconds=86400,
        )
    }
    if with_realtime:
        feeds["vehicle_positions"] = VehiclePositionsFeedConfig(
            endpoint_key="vehicle_positions",
            feed_kind="vehicle_positions",
            source_format="gtfs_rt_vehicle_positions",
            enabled=True,
            source_url="https://example.invalid/vp.pb",
            auth=AuthConfig(auth_type="none"),
            refresh_interval_seconds=20,
        )
    return ProviderManifest(
        provider=ProviderConfig(
            provider_id=provider_id,
            display_name="Demo Transit",
            timezone="America/Toronto",
        ),
        realtime=ProviderRealtimeConfig(),
        public=ProviderPublicConfig(),
        clean_days_from=clean_days_from,
        feeds=feeds,
    )


def _measured_manifest_bytes(provider: str, day: date) -> bytes:
    return json.dumps(
        {
            "provider": provider,
            "service_date": day.isoformat(),
            "cleaning_version": CLEANING_VERSION,
            "schedule_sha256": "a" * 64,
            "files": {name: {"sha256": "b" * 64, "byte_size": 10} for name in SOURCE_FILES},
        }
    ).encode("utf-8")


def _write_schedule_archive(raw_root: Path, provider: str, day: date) -> None:
    schedule_dir = raw_root / "archive" / "v1" / "schedules" / provider
    schedule_dir.mkdir(parents=True, exist_ok=True)
    tmp_zip = schedule_dir / "tmp.zip"
    with ZipFile(tmp_zip, "w") as zf:
        zf.writestr("routes.txt", "route_id,route_type\nr1,3\n")
        zf.writestr("trips.txt", "route_id,service_id,trip_id,direction_id\nr1,s,t1,0\n")
        zf.writestr("stops.txt", "stop_id,stop_name,stop_lat,stop_lon\ns1,S1,45.5,-73.6\n")
        zf.writestr(
            "stop_times.txt",
            "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
            "t1,1,s1,12:00:00,12:00:00\n",
        )
        zf.writestr(
            "calendar_dates.txt",
            "service_id,date,exception_type\n"
            + "".join(f"s,{day + timedelta(days=offset):%Y%m%d},1\n" for offset in range(-2, 5)),
        )
    digest = hashlib.sha256(tmp_zip.read_bytes()).hexdigest()
    tmp_zip.rename(schedule_dir / f"{digest}.zip")
    (schedule_dir / "editions.json").write_text(
        json.dumps(
            {
                "provider": provider,
                "editions": [
                    {
                        "effective_date": (day - timedelta(days=1)).isoformat(),
                        "path": f"{digest}.zip",
                        "sha256": digest,
                    }
                ],
            }
        ),
        encoding="utf-8",
    )


def _write_loose_vp(raw_root: Path, provider: str, day: date) -> None:
    zone = ZoneInfo("America/Toronto")
    captured = datetime.combine(day, time(12, 0), zone).astimezone(UTC)
    feed = FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    feed.header.timestamp = int(captured.timestamp())
    vp = feed.entity.add(id="e1").vehicle
    vp.vehicle.id = "v1"
    vp.position.latitude, vp.position.longitude = 45.5, -73.6
    payload = feed.SerializeToString()
    checksum = hashlib.sha256(payload).hexdigest()[:12]
    target = (
        raw_root
        / provider
        / "vehicle_positions"
        / f"captured_at_utc={captured:%Y-%m-%d}"
        / f"{captured:%Y%m%dT%H%M%S}000000Z__{checksum}__0001.pb"
    )
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(payload)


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
    monkeypatch.setattr(clean_days_rebuild, "_preflight_rebuild_days", lambda *_a, **_kw: [])

    # Reject same source and dest.
    with pytest.raises(ValueError, match="different storage locations"):
        clean_days_rebuild.rebuild_clean_days(
            "demo", str(clean_root), str(clean_root), first=DAY1.isoformat(), last=DAY2.isoformat()
        )

    # Dry run lists exact keys and counts without deleting or calling run_clean_days.
    rebuild_calls: list[tuple[str, tuple[str, str], bool]] = []

    def fake_run_clean_days(
        provider: str,
        source: str,
        dest: str,
        *,
        selection: tuple[str, str],
        stretch_tables: bool = True,
        lease_held: bool = False,
        **kwargs: object,
    ) -> None:
        rebuild_calls.append((provider, selection, stretch_tables))
        assert lease_held
        rebuilt_day = date.fromisoformat(selection[0])
        assert selection == (rebuilt_day.isoformat(), rebuilt_day.isoformat())
        # This day's old targets are gone before its rebuild starts; later days are untouched.
        assert not (clean_root / version_key("demo", rebuilt_day) / "manifest.json").exists()
        assert not (clean_root / version_key("demo", rebuilt_day) / "stop_events.parquet").exists()
        assert not (
            clean_root / rollup_key("demo", rebuilt_day, cleaning_version=CLEANING_VERSION)
        ).exists()
        assert not (
            clean_root / stretch_key_prefix("demo", rebuilt_day) / "passes.parquet"
        ).exists()
        if rebuilt_day == DAY1:
            assert (clean_root / version_key("demo", DAY2) / "stop_events.parquet").exists()
        day_dir = clean_root / version_key(provider, rebuilt_day)
        day_dir.mkdir(parents=True, exist_ok=True)
        (day_dir / "manifest.json").write_bytes(_measured_manifest_bytes(provider, rebuilt_day))
        if stretch_tables:
            s_dir = clean_root / stretch_key_prefix(provider, rebuilt_day)
            s_dir.mkdir(parents=True, exist_ok=True)
            (s_dir / "manifest.json").write_text('{"stretch":"new"}', encoding="utf-8")

    monkeypatch.setattr(clean_days_rebuild, "run_clean_days", fake_run_clean_days)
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

    # Real run deletes ONLY demo DAY1..DAY2 clean objects and triggers run_clean_days with stretch.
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
    assert real["missing_after_rebuild"] == []
    assert real["missing_stretch_after_rebuild"] == []
    assert rebuild_calls == [
        ("demo", (DAY1.isoformat(), DAY1.isoformat()), True),
        ("demo", (DAY2.isoformat(), DAY2.isoformat()), True),
    ]

    # Rebuilt manifests are back; other day, other city, search index, and raw capture untouched.
    assert (clean_root / version_key("demo", DAY1) / "manifest.json").exists()
    assert (clean_root / stretch_key_prefix("demo", DAY1) / "manifest.json").exists()
    assert (clean_root / version_key("demo", DAY3) / "manifest.json").exists()
    assert (clean_root / version_key("other", DAY1) / "manifest.json").exists()
    assert search_file.exists()
    assert raw_file.read_bytes() == b"raw-capture-untouched"


def test_rebuild_clean_days_preflight_refuses_before_any_delete_and_prints_plan(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    raw_root = tmp_path / "raw"
    raw_root.mkdir()
    clean_root = tmp_path / "clean"
    _seed_clean_day(clean_root, "demo", DAY1)
    runner = CliRunner()

    # 1. Day before clean_days_from: refused before any delete, plan printed to stdout.
    monkeypatch.setattr(
        clean_days_rebuild,
        "declaration_for",
        lambda pid="demo": _manifest(pid, clean_days_from=DAY2, with_realtime=True),
    )
    res_before = runner.invoke(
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
            DAY1.isoformat(),
        ],
    )
    assert res_before.exit_code == 1
    payload_before = json.loads(res_before.stdout)
    assert payload_before["deleted_count"] == 0
    assert payload_before["delete_count"] == 6
    assert payload_before["rebuilt"] is False
    assert any("before clean_days_from" in msg for msg in payload_before["preflight_errors"])
    assert (clean_root / version_key("demo", DAY1) / "manifest.json").exists()

    # 2. Empty raw source (no schedule archive): refused before any delete, plan printed.
    monkeypatch.setattr(
        clean_days_rebuild,
        "declaration_for",
        lambda pid="demo": _manifest(pid, clean_days_from=DAY1, with_realtime=True),
    )
    res_empty = runner.invoke(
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
            DAY1.isoformat(),
        ],
    )
    assert res_empty.exit_code == 1
    payload_empty = json.loads(res_empty.stdout)
    assert payload_empty["deleted_count"] == 0
    assert payload_empty["preflight_errors"]
    assert (clean_root / version_key("demo", DAY1) / "manifest.json").exists()

    # 3. Schedule loads, but no raw realtime captures in the service-day window: refused.
    _write_schedule_archive(raw_root, "demo", DAY1)
    res_no_rt = runner.invoke(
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
            DAY1.isoformat(),
        ],
    )
    assert res_no_rt.exit_code == 1
    payload_no_rt = json.loads(res_no_rt.stdout)
    assert payload_no_rt["deleted_count"] == 0
    assert any("no raw realtime captures" in msg for msg in payload_no_rt["preflight_errors"])
    assert (clean_root / version_key("demo", DAY1) / "manifest.json").exists()

    # 4. Adding a raw realtime capture lets dry-run preflight succeed with exit 0.
    _write_loose_vp(raw_root, "demo", DAY1)
    res_ok = runner.invoke(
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
            DAY1.isoformat(),
            "--dry-run",
        ],
    )
    assert res_ok.exit_code == 0, res_ok.output
    assert json.loads(res_ok.stdout)["preflight_errors"] == []


def test_rebuild_clean_days_fails_and_prints_plan_when_manifest_or_stretch_is_missing_after_rebuild(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    raw_root = tmp_path / "raw"
    raw_root.mkdir()
    clean_root = tmp_path / "clean"
    _seed_clean_day(clean_root, "demo", DAY1)
    _seed_clean_day(clean_root, "demo", DAY2)
    monkeypatch.setattr(clean_days_rebuild, "declaration_for", _manifest)
    monkeypatch.setattr(clean_days_rebuild, "_preflight_rebuild_days", lambda *_a, **_kw: [])
    runner = CliRunner()

    # Case A: run_clean_days exits 0 but fails to recreate DAY2's manifest (e.g. locked/deferred).
    def partial_rebuild(
        provider: str, _source: str, _dest: str, *, selection: tuple[str, str], **kwargs: object
    ) -> None:
        day_dir = clean_root / version_key(provider, DAY1)
        day_dir.mkdir(parents=True, exist_ok=True)
        (day_dir / "manifest.json").write_bytes(_measured_manifest_bytes(provider, DAY1))
        s_dir = clean_root / stretch_key_prefix(provider, DAY1)
        s_dir.mkdir(parents=True, exist_ok=True)
        (s_dir / "manifest.json").write_text('{"stretch":"new"}', encoding="utf-8")

    monkeypatch.setattr(clean_days_rebuild, "run_clean_days", partial_rebuild)
    res_missing = runner.invoke(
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
    assert res_missing.exit_code == 1
    payload_missing = json.loads(res_missing.stdout)
    assert payload_missing["rebuilt"] is False
    assert payload_missing["missing_after_rebuild"] == [DAY2.isoformat()]
    assert DAY2.isoformat() in res_missing.output

    # Case B: run_clean_days raises typer.Exit(1) -> CLI still prints JSON plan, not just "Exit: 1".
    _seed_clean_day(clean_root, "demo", DAY1)

    def exiting_rebuild(*_args: object, **_kwargs: object) -> None:
        raise typer.Exit(1)

    monkeypatch.setattr(clean_days_rebuild, "run_clean_days", exiting_rebuild)
    res_exit = runner.invoke(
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
            DAY1.isoformat(),
        ],
    )
    assert res_exit.exit_code == 1
    payload_exit = json.loads(res_exit.stdout)
    assert payload_exit["rebuilt"] is False
    assert payload_exit["deleted_by_day"][DAY1.isoformat()]
    assert payload_exit["missing_after_rebuild"] == [DAY1.isoformat()]

    # Case C: v13 measured manifest returns, but deleted stretch manifest does not -> fails.
    _seed_clean_day(clean_root, "demo", DAY1)

    def v13_only_rebuild(
        provider: str, _source: str, _dest: str, *, selection: tuple[str, str], **kwargs: object
    ) -> None:
        day_dir = clean_root / version_key(provider, DAY1)
        day_dir.mkdir(parents=True, exist_ok=True)
        (day_dir / "manifest.json").write_bytes(_measured_manifest_bytes(provider, DAY1))

    monkeypatch.setattr(clean_days_rebuild, "run_clean_days", v13_only_rebuild)
    res_stretch = runner.invoke(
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
            DAY1.isoformat(),
        ],
    )
    assert res_stretch.exit_code == 1
    payload_stretch = json.loads(res_stretch.stdout)
    assert payload_stretch["rebuilt"] is False
    assert payload_stretch["missing_after_rebuild"] == []
    assert payload_stretch["missing_stretch_after_rebuild"] == [DAY1.isoformat()]


def test_rebuild_holds_each_day_lease_from_delete_to_build_and_stops_at_a_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    raw_root = tmp_path / "raw"
    raw_root.mkdir()
    clean_root = tmp_path / "clean"
    for day in (DAY1, DAY2, DAY3):
        _seed_clean_day(clean_root, "demo", day)
    monkeypatch.setattr(clean_days_rebuild, "declaration_for", _manifest)
    monkeypatch.setattr(clean_days_rebuild, "_preflight_rebuild_days", lambda *_a, **_kw: [])
    events: list[tuple[str, str]] = []
    busy = {f"demo/{DAY2.isoformat()}"}

    stretch_keys = {stretch_key_prefix("demo", day) for day in (DAY1, DAY2, DAY3)}

    @contextmanager
    def recording_claim(_storage: object, provider_day: str) -> Iterator[bool]:
        tail = provider_day.rsplit("/", 1)[-1]
        name = f"stretch:{tail}" if provider_day in stretch_keys else tail
        if provider_day.endswith(tuple(busy)):
            events.append(("busy", name))
            yield False
            return
        events.append(("claim", name))
        yield True
        events.append(("release", name))

    def build(provider: str, _s: str, _d: str, *, selection: tuple[str, str], **kw: object) -> None:
        day = date.fromisoformat(selection[0])
        manifest = clean_root / version_key(provider, day) / "manifest.json"
        events.append(("build" if not manifest.exists() else "build-undeleted", selection[0]))
        if day == DAY3:
            raise typer.Exit(1)
        manifest.parent.mkdir(parents=True, exist_ok=True)
        manifest.write_bytes(_measured_manifest_bytes(provider, day))
        stretch = clean_root / stretch_key_prefix(provider, day) / "manifest.json"
        stretch.parent.mkdir(parents=True, exist_ok=True)
        stretch.write_text("{}", encoding="utf-8")

    monkeypatch.setattr(clean_days_rebuild, "claim_clean_day", recording_claim)
    monkeypatch.setattr(clean_days_rebuild, "run_clean_days", build)

    with pytest.raises(clean_days_rebuild.RebuildFailed) as failed:
        clean_days_rebuild.rebuild_clean_days(
            "demo", str(raw_root), str(clean_root), first=DAY1.isoformat(), last=DAY3.isoformat()
        )

    d1, d2, d3 = DAY1.isoformat(), DAY2.isoformat(), DAY3.isoformat()
    # Each day's clean-day and stretch leases are held from delete through build; a busy day is
    # left alone and the next day still goes.
    assert events == [
        ("claim", d1),
        ("claim", f"stretch:{d1}"),
        ("build", d1),
        ("release", f"stretch:{d1}"),
        ("release", d1),
        ("busy", d2),
        ("claim", d3),
        ("claim", f"stretch:{d3}"),
        ("build", d3),
        ("release", f"stretch:{d3}"),
        ("release", d3),
    ]
    plan = failed.value.plan
    assert plan.busy_days == [d2]
    assert sorted(plan.deleted_by_day) == [d1, d3]
    assert plan.missing_after_rebuild == [d3]
    assert (clean_root / version_key("demo", DAY2) / "stop_events.parquet").exists()
    assert f"{d3}: run_clean_days exited with code 1" in str(failed.value)


def test_rebuild_skips_day_without_deleting_when_stretch_lease_is_busy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    raw_root = tmp_path / "raw"
    raw_root.mkdir()
    clean_root = tmp_path / "clean"
    _seed_clean_day(clean_root, "demo", DAY1)
    monkeypatch.setattr(clean_days_rebuild, "declaration_for", _manifest)
    monkeypatch.setattr(clean_days_rebuild, "_preflight_rebuild_days", lambda *_a, **_kw: [])
    stretch_prefix = stretch_key_prefix("demo", DAY1)

    @contextmanager
    def stretch_busy(_storage: object, provider_day: str) -> Iterator[bool]:
        yield not provider_day.endswith(stretch_prefix)

    monkeypatch.setattr(clean_days_rebuild, "claim_clean_day", stretch_busy)

    with pytest.raises(clean_days_rebuild.RebuildFailed) as failed:
        clean_days_rebuild.rebuild_clean_days(
            "demo", str(raw_root), str(clean_root), first=DAY1.isoformat(), last=DAY1.isoformat()
        )

    assert failed.value.plan.busy_days == [DAY1.isoformat()]
    assert failed.value.plan.deleted_by_day == {}
    assert (clean_root / version_key("demo", DAY1) / "manifest.json").exists()
    assert (clean_root / stretch_prefix / "manifest.json").exists()


def test_rebuild_stops_before_deleting_later_days_after_a_failed_day(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    raw_root = tmp_path / "raw"
    raw_root.mkdir()
    clean_root = tmp_path / "clean"
    for day in (DAY1, DAY2, DAY3):
        _seed_clean_day(clean_root, "demo", day)
    monkeypatch.setattr(clean_days_rebuild, "declaration_for", _manifest)
    monkeypatch.setattr(clean_days_rebuild, "_preflight_rebuild_days", lambda *_a, **_kw: [])

    def failing(*_args: object, **_kwargs: object) -> None:
        raise OSError("storage down")

    monkeypatch.setattr(clean_days_rebuild, "run_clean_days", failing)

    with pytest.raises(clean_days_rebuild.RebuildFailed) as failed:
        clean_days_rebuild.rebuild_clean_days(
            "demo", str(raw_root), str(clean_root), first=DAY1.isoformat(), last=DAY3.isoformat()
        )

    plan = failed.value.plan
    assert sorted(plan.deleted_by_day) == [DAY1.isoformat()]
    assert plan.not_reached_days == [DAY2.isoformat(), DAY3.isoformat()]
    assert plan.as_dict()["not_reached_days"] == plan.not_reached_days
    for day in (DAY2, DAY3):
        assert (clean_root / version_key("demo", day) / "manifest.json").exists()
    assert "stopped before deleting" in str(failed.value)


def test_run_clean_days_builds_under_a_lease_its_caller_holds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from transit_ops import clean_days

    @contextmanager
    def always_busy(_storage: object, _provider_day: str) -> Iterator[bool]:
        yield False

    built: list[date] = []

    def fake_build(_declaration: object, day: date, *_args: object, **_kwargs: object) -> tuple:
        built.append(day)
        return "no_raw_captures", []

    monkeypatch.setattr(clean_days, "declaration_for", _manifest)
    monkeypatch.setattr(clean_days, "claim_clean_day", always_busy)
    monkeypatch.setattr(clean_days, "discover_editions", lambda *_a: {DAY1: ()})
    monkeypatch.setattr(clean_days, "_build_day", fake_build)
    monkeypatch.setattr(clean_days, "publish_unmeasured_day", lambda *_a, **_kw: None)
    (tmp_path / "raw").mkdir()
    selection = (DAY1.isoformat(), DAY1.isoformat())

    clean_days.run_clean_days(
        "demo",
        str(tmp_path / "raw"),
        str(tmp_path / "clean"),
        selection=selection,
        stretch_tables=False,
    )
    assert built == []  # the usual lease is busy, so the day is deferred

    clean_days.run_clean_days(
        "demo",
        str(tmp_path / "raw"),
        str(tmp_path / "clean"),
        selection=selection,
        stretch_tables=False,
        lease_held=True,
    )
    assert built == [DAY1]
