import json
import os
import stat
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from transit_ops import host_health
from transit_ops.ingestion.common import build_realtime_object_storage_path
from transit_ops.raw_spool import RawSpool, SpoolHour

NOW = datetime(2026, 12, 9, 12, 30, tzinfo=UTC)
OPS = Path(__file__).resolve().parents[1] / "ops" / "linux"


def _capture(spool: RawSpool, feed: str, at: datetime) -> None:
    payload = f"{feed}{at.isoformat()}".encode()
    spool.write_capture(build_realtime_object_storage_path(spool.city, feed, at, "a" * 64), payload)


def _no_failed_units() -> str:
    return ""


def test_unpacked_hours_count_from_the_hour_end_not_its_start(tmp_path: Path) -> None:
    root = tmp_path / "spool"
    stm = RawSpool(root, "stm", max_bytes=1 << 30)
    # Started 2 h 30 min ago but ended only 90 minutes ago: not late.
    _capture(stm, "trip_updates", datetime(2026, 12, 9, 10, 5, tzinfo=UTC))
    # Ended 61 minutes ago: not late either.
    _capture(stm, "vehicle_positions", datetime(2026, 12, 9, 11, 29, tzinfo=UTC))
    # The current hour is never pending.
    _capture(stm, "trip_updates", datetime(2026, 12, 9, 12, 10, tzinfo=UTC))
    assert host_health.unpacked_spool_hours(root, NOW) == {
        "count": 0,
        "oldest_completed_age_seconds": None,
        "cities": [],
    }

    # Ended 2 h 30 min ago and still unpacked: late.
    _capture(stm, "trip_updates", datetime(2026, 12, 9, 9, 59, tzinfo=UTC))
    octranspo = RawSpool(root, "octranspo", max_bytes=1 << 30)
    _capture(octranspo, "vehicle_positions", datetime(2026, 12, 9, 7, 0, tzinfo=UTC))
    # A packed hour is done, however old.
    _capture(octranspo, "trip_updates", datetime(2026, 12, 9, 6, 0, tzinfo=UTC))
    marker = octranspo.marker_path(SpoolHour("trip_updates", NOW.date(), 6))
    marker.parent.mkdir(parents=True)
    marker.write_text("{}", encoding="utf-8")

    assert host_health.unpacked_spool_hours(root, NOW) == {
        "count": 2,
        "oldest_completed_age_seconds": int(timedelta(hours=4, minutes=30).total_seconds()),
        "cities": ["octranspo", "stm"],
    }


def test_snapshot_reads_disk_spool_and_failed_units(tmp_path: Path) -> None:
    root = tmp_path / "spool"
    stm = RawSpool(root, "stm", max_bytes=1 << 30)
    _capture(stm, "trip_updates", datetime(2026, 12, 9, 8, 0, tzinfo=UTC))
    listing = (
        "transit-capture@stm.service loaded failed failed Transit raw capture for stm\n"
        "● transit-clean-days.service loaded failed failed Clean days\n"
        "transit-capture@stm.service loaded failed failed duplicate\n"
        "sshd.service loaded failed failed not ours\n"
        "transit-$(id).service loaded failed failed malformed\n"
        "transit-live.timer.bak loaded failed failed wrong suffix\n"
    )

    snapshot = host_health.host_snapshot(
        disk_path=tmp_path, spool_root=root, now=NOW, list_failed_units=lambda: listing
    )

    assert snapshot["generated_at_utc"] == "2026-12-09T12:30:00+00:00"
    assert snapshot["disk_total_bytes"] >= snapshot["disk_free_bytes"] > 0
    assert snapshot["disk_used_bytes"] > 0
    assert snapshot["spool_bytes"] == sum(p.stat().st_size for p in root.rglob("*") if p.is_file())
    assert snapshot["spool_unpacked_over_2h"]["count"] == 1
    assert snapshot["failed_units"] == ["transit-capture@stm.service", "transit-clean-days.service"]
    assert not any(key.endswith("_error") for key in snapshot)


def test_snapshot_reports_reason_codes_without_messages(tmp_path: Path) -> None:
    def broken_systemctl() -> str:
        raise subprocess.TimeoutExpired(["systemctl", "secret-argument"], 30)

    snapshot = host_health.host_snapshot(
        disk_path=tmp_path / "missing-disk",
        spool_root=tmp_path / "no-spool",
        now=NOW,
        list_failed_units=broken_systemctl,
    )

    assert snapshot["disk_free_bytes"] is None and snapshot["disk_error"] == "unreadable"
    assert snapshot["spool_bytes"] == 0
    assert snapshot["spool_unpacked_over_2h"]["count"] == 0
    assert snapshot["failed_units"] is None
    assert snapshot["failed_units_error"] == "unavailable"
    assert "secret" not in json.dumps(snapshot)


def test_cli_writes_a_world_readable_snapshot_atomically(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(host_health, "systemctl_failed_units", _no_failed_units)
    output = tmp_path / "run" / "status.json"
    output.parent.mkdir()
    output.write_text("old", encoding="utf-8")

    assert (
        host_health.main(
            ["--output", str(output), "--disk-path", str(tmp_path), "--spool-root", str(tmp_path)]
        )
        == 0
    )

    snapshot = json.loads(output.read_text(encoding="utf-8"))
    assert snapshot["failed_units"] == []
    assert [path.name for path in output.parent.iterdir()] == ["status.json"]
    if os.name != "nt":
        assert stat.S_IMODE(output.stat().st_mode) == 0o644


def test_units_sandbox_the_snapshot_and_share_it_with_the_engine() -> None:
    service = (OPS / "transit-host-health.service").read_text(encoding="utf-8")
    for line in (
        "Type=oneshot",
        "User=transit-live",
        "Group=transit-live",
        "RuntimeDirectory=transit-host-health",
        "RuntimeDirectoryMode=0755",
        "RuntimeDirectoryPreserve=yes",
        "ReadOnlyPaths=-/var/lib/transit-capture/spool",
        "MemoryMax=128M",
        "NoNewPrivileges=yes",
        "ProtectSystem=strict",
        "ProtectHome=yes",
        "PrivateTmp=yes",
    ):
        assert line in service.splitlines(), line
    assert "DynamicUser=yes" not in service.splitlines()
    assert "--output /run/transit-host-health/status.json" in service
    timer = (OPS / "transit-host-health.timer").read_text(encoding="utf-8").splitlines()
    assert {"OnBootSec=1min", "OnUnitActiveSec=5min", "AccuracySec=30s"} <= set(timer)

    engine_ops = OPS.parents[2] / "engine" / "ops" / "linux"
    engine_unit = (engine_ops / "transit-engine.service").read_text(encoding="utf-8")
    assert "ReadOnlyPaths=-/run/transit-host-health" in engine_unit.splitlines()
    engine_env = (engine_ops / "engine.env").read_text(encoding="utf-8").splitlines()
    assert "ENGINE_HOST_HEALTH_FILE=/run/transit-host-health/status.json" in engine_env

    script = (OPS / "update-live.sh").read_text(encoding="utf-8")
    assert "host_units=(transit-host-health.service transit-host-health.timer)" in script
    assert "systemctl enable --quiet --now transit-host-health.timer" in script
    # Installed after the live release switch, so a failure cannot roll the release back.
    assert script.index("switch_attempted=false") < script.index("host_units=(")


def test_spool_bytes_ignores_files_renamed_or_pruned_mid_walk(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "spool"
    kept = root / "stm" / "kept.pb"
    vanished = root / "stm" / "vanished.tmp"
    kept.parent.mkdir(parents=True)
    kept.write_bytes(b"12345")
    vanished.write_bytes(b"transient")

    real_stat = Path.stat

    def flaky_stat(self: Path, *, follow_symlinks: bool = True) -> os.stat_result:
        if self == vanished:
            raise FileNotFoundError(self)
        return real_stat(self, follow_symlinks=follow_symlinks)

    monkeypatch.setattr(Path, "stat", flaky_stat)
    assert host_health._spool_bytes(root) == 5


def test_zram_cushion_is_two_gib_of_zstd_with_low_swappiness() -> None:
    zram = (OPS / "zram-transit.conf").read_text(encoding="utf-8").splitlines()
    assert {
        "[zram0]",
        "zram-size = 2048",
        "compression-algorithm = zstd",
        "swap-priority = 100",
    } <= set(zram)
    sysctl = (OPS / "sysctl-transit-zram.conf").read_text(encoding="utf-8").splitlines()
    assert "vm.swappiness = 10" in sysctl
