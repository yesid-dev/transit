import hashlib
import json
from datetime import date
from fnmatch import fnmatchcase
from pathlib import Path
from typing import BinaryIO

import pytest

from transit_engine.sync_clean import R2, REMOTE, sync, sync_stretches

DAY = "stm/2026-11-21/v3"
MANIFEST = f"{DAY}/manifest.json"
SEARCH = "search/v1/stm/2026-11-21/v3.json"
MAP = "maps/v1/stm/2026-11-21/v3.json"
CORRIDORS = "corridors/v1/stm/2026-11-21/v3.json"


class CleanBucket(R2):
    def __init__(self, root: Path):
        self.root = root
        self.reads: list[str] = []
        self.listings: list[tuple[str, ...]] = []
        tables = {"stop_events.parquet": b"stop events", "trip_days.parquet": b"trip days"}
        receipt = {
            "provider": "stm",
            "service_date": "2026-11-21",
            "cleaning_version": "3",
            "built_at_utc": "2026-11-23T07:00:00Z",
            "schedule_sha256": "a" * 64,
            "files": {
                name: {
                    "sha256": hashlib.sha256(data).hexdigest(),
                    "byte_size": len(data),
                    "rows": 1,
                }
                for name, data in tables.items()
            },
            "row_counts_by_basis": {"stopped": 1},
            "row_counts_by_state": {"observed": 1},
        }
        self.objects = {
            **{f"{DAY}/{name}": data for name, data in tables.items()},
            MANIFEST: json.dumps(receipt).encode(),
            SEARCH: b"{}",
            MAP: b"{}",
            "stm/2026-11-22/v3/stop_events.parquet": b"unpublished",
        }

    def run(self, *args: str, output: BinaryIO | int = -1) -> bytes:
        if args[0] == "lsjson":
            self.listings.append(args)
            target = args[1]
            assert target.startswith(f"{REMOTE}/"), f"bucket-root listing forbidden: {target}"
            prefix = target.removeprefix(f"{REMOTE}/").strip("/")
            includes = [args[index + 1] for index, arg in enumerate(args) if arg == "--include"]
            rows = []
            for key, data in self.objects.items():
                if not key.startswith(f"{prefix}/"):
                    continue
                relative = key.removeprefix(f"{prefix}/")
                if includes and not any(fnmatchcase(f"/{relative}", pat) for pat in includes):
                    continue
                rows.append({"Path": relative, "Size": len(data)})
            return json.dumps(rows).encode()
        assert args == ("cat", f"{REMOTE}/{MANIFEST}")
        self.reads.append(MANIFEST)
        return self.objects[MANIFEST]

    def download(self, key: str, stream: BinaryIO) -> None:
        if key.startswith(f"{DAY}/"):
            assert not (self.root / MANIFEST).exists()
        self.reads.append(key)
        stream.write(self.objects[key])


def test_sync_checks_space_before_writing(tmp_path: Path) -> None:
    remote = CleanBucket(tmp_path)
    with pytest.raises(RuntimeError, match="Insufficient space"):
        sync(remote, tmp_path, 3, 2**60)
    assert remote.reads == []
    assert list(tmp_path.iterdir()) == []


def test_sync_publishes_only_verified_days_and_skips_them_on_next_run(tmp_path: Path) -> None:
    remote = CleanBucket(tmp_path)
    key = f"{DAY}/trip_days.parquet"
    original = remote.objects[key]
    remote.objects[key] = b"?" * len(original)
    with pytest.raises(RuntimeError, match="Digest mismatch"):
        sync(remote, tmp_path, 3, 0)
    assert not (tmp_path / MANIFEST).exists()
    assert not (tmp_path / ".record-v3").exists()
    assert not list(tmp_path.rglob("*.part"))

    remote.objects[key] = original
    sync(remote, tmp_path, 3, 0)
    assert (tmp_path / MANIFEST).read_bytes() == remote.objects[MANIFEST]
    assert (tmp_path / key).read_bytes() == original
    assert (tmp_path / SEARCH).read_bytes() == b"{}"
    assert (tmp_path / MAP).read_bytes() == b"{}"
    assert not (tmp_path / "stm/2026-11-22").exists()

    stamp = (tmp_path / ".record-v3").stat().st_mtime_ns
    remote.reads.clear()
    sync(remote, tmp_path, 3, 0)
    assert remote.reads == []
    assert (tmp_path / ".record-v3").stat().st_mtime_ns == stamp


def test_sync_copies_corridors_published_after_the_day(tmp_path: Path) -> None:
    remote = CleanBucket(tmp_path)
    sync(remote, tmp_path, 3, 0)
    remote.objects[CORRIDORS] = b'{"date":"2026-11-21","paths":[]}'
    remote.reads.clear()

    sync(remote, tmp_path, 3, 0, check=True)
    assert remote.reads == [] and not (tmp_path / CORRIDORS).exists()

    sync(remote, tmp_path, 3, 0)
    assert remote.reads == [CORRIDORS]
    assert (tmp_path / CORRIDORS).read_bytes() == remote.objects[CORRIDORS]

    remote.reads.clear()
    sync(remote, tmp_path, 3, 0)
    assert remote.reads == []


TODAY = date(2026, 11, 28)


def _stretch_day(day: str, marker: bytes = b"") -> dict[str, bytes]:
    folder = f"stretch/v13/stm/{day}"
    files, tables, objects = {}, {}, {}
    for table in ("stretches", "stretch_passes", "stretch_summary"):
        data = f"{table} {day}".encode() + marker
        digest = hashlib.sha256(data).hexdigest()
        name = f"{table}-{digest[:16]}.parquet"
        files[name] = {"sha256": digest, "byte_size": len(data), "rows": 1}
        tables[table] = name
        objects[f"{folder}/{name}"] = data
    receipt = {
        "provider": "stm", "service_date": day, "cleaning_version": "13",
        "tables": tables, "files": files,
    }  # fmt: skip
    objects[f"{folder}/manifest.json"] = json.dumps(receipt).encode()
    return objects


class StretchBucket(R2):
    def __init__(self, root: Path, *days: str):
        self.root = root
        self.objects: dict[str, bytes] = {}
        for day in days:
            self.objects.update(_stretch_day(day))
        self.reads: list[str] = []

    def listing(self, prefix: str, *extra: str) -> dict[str, int]:
        assert prefix == "stretch/v13"
        assert extra == ()
        return {key: len(value) for key, value in self.objects.items()}

    def run(self, *args: str, output: BinaryIO | int = -1) -> bytes:
        assert args[0] == "cat" and args[1].startswith(f"{REMOTE}/")
        key = args[1].removeprefix(f"{REMOTE}/")
        self.reads.append(key)
        return self.objects[key]

    def download(self, key: str, stream: BinaryIO) -> None:
        assert not (self.root / key.rsplit("/", 1)[0] / "manifest.json").exists()
        self.reads.append(key)
        stream.write(self.objects[key])


def _local_days(root: Path) -> list[str]:
    return sorted(path.parent.name for path in root.glob("stretch/v13/*/*/manifest.json"))


def test_stretch_mirror_keeps_the_latest_thirty_days(tmp_path: Path) -> None:
    remote = StretchBucket(tmp_path, "2026-10-29", "2026-10-30", "2026-11-27")
    with pytest.raises(RuntimeError, match="Insufficient space"):
        sync_stretches(remote, tmp_path, 2**60, TODAY)
    assert remote.reads == [] and not list(tmp_path.iterdir())
    sync_stretches(remote, tmp_path, 0, TODAY, check=True)
    assert not list(tmp_path.iterdir())
    sync_stretches(remote, tmp_path, 0, TODAY)
    # 2026-10-30 is the 30th day back from 2026-11-28; 2026-10-29 stays in R2 only.
    assert _local_days(tmp_path) == ["2026-10-30", "2026-11-27"]
    for key, data in remote.objects.items():
        if "2026-10-29" not in key:
            assert (tmp_path / key).read_bytes() == data
    remote.reads.clear()
    sync_stretches(remote, tmp_path, 0, TODAY)
    assert remote.reads == []


def test_a_tampered_stretch_file_is_not_published(tmp_path: Path) -> None:
    remote = StretchBucket(tmp_path, "2026-11-27")
    key = next(key for key in remote.objects if "stretch_passes" in key)
    original = remote.objects[key]
    remote.objects[key] = b"?" * len(original)
    with pytest.raises(RuntimeError, match="Digest mismatch"):
        sync_stretches(remote, tmp_path, 0, TODAY)
    assert _local_days(tmp_path) == [] and not list(tmp_path.rglob("*.part"))
    remote.objects[key] = original
    sync_stretches(remote, tmp_path, 0, TODAY)
    assert _local_days(tmp_path) == ["2026-11-27"]


def test_old_local_days_leave_only_when_r2_holds_them(tmp_path: Path) -> None:
    remote = StretchBucket(tmp_path, "2026-10-01", "2026-10-02", "2026-10-03", "2026-11-27")
    sync_stretches(remote, tmp_path, 0, date(2026, 10, 5))
    assert _local_days(tmp_path) == ["2026-10-01", "2026-10-02", "2026-10-03", "2026-11-27"]
    # R2 holds 10-01 as published. 10-02 now has another receipt in R2, and 10-03's
    # summary is missing there: both stay on this host.
    remote.objects.update(
        {
            key: value
            for key, value in _stretch_day("2026-10-02", b"!").items()
            if key.endswith("manifest.json")
        }
    )
    del remote.objects[next(key for key in remote.objects if "2026-10-03/stretch_summary" in key)]
    sync_stretches(remote, tmp_path, 0, TODAY)
    assert _local_days(tmp_path) == ["2026-10-02", "2026-10-03", "2026-11-27"]
    assert not (tmp_path / "stretch/v13/stm/2026-10-01").exists()
    assert all(key in remote.objects for key in _stretch_day("2026-10-01"))
    # A local file that differs from its receipt is not taken as verified either.
    local = next((tmp_path / "stretch/v13/stm/2026-11-27").glob("stretch_passes-*"))
    local.write_bytes(b"!" * local.stat().st_size)
    sync_stretches(remote, tmp_path, 0, date(2026, 12, 30))
    assert "2026-11-27" in _local_days(tmp_path)


def test_r2_listing_and_inventory_scope_rclone_to_prefixes(tmp_path: Path) -> None:
    calls: list[tuple[str, ...]] = []

    class RecordingR2(R2):
        def __init__(self) -> None:
            pass

        def run(self, *args: str, output: BinaryIO | int = -1) -> bytes:
            calls.append(args)
            if args[1] == f"{REMOTE}/stretch/v13":
                return json.dumps([{"Path": "stm/2026-11-27/manifest.json", "Size": 42}]).encode()
            if args[1] == f"{REMOTE}/stm":
                return json.dumps([{"Path": "2026-11-21/v12/manifest.json", "Size": 99}]).encode()
            if args[1] == f"{REMOTE}/search/v1":
                return json.dumps([{"Path": "stm/2026-11-21/v12.json", "Size": 12}]).encode()
            return b"[]"

    remote = RecordingR2()
    stretch_items = remote.listing("stretch/v13")
    assert stretch_items == {"stretch/v13/stm/2026-11-27/manifest.json": 42}
    base_flags = ("--recursive", "--files-only", "--no-modtime", "--no-mimetype")
    assert calls == [
        ("lsjson", f"{REMOTE}/stretch/v13", *base_flags),
    ]

    calls.clear()
    inventory = remote.inventory(12, cities=("stm", "octranspo"))
    assert inventory == {
        "stm/2026-11-21/v12/manifest.json": 99,
        "search/v1/stm/2026-11-21/v12.json": 12,
    }
    assert calls == [
        ("lsjson", f"{REMOTE}/stm", *base_flags, "--include", "/*/v12/**"),
        ("lsjson", f"{REMOTE}/octranspo", *base_flags, "--include", "/*/v12/**"),
        ("lsjson", f"{REMOTE}/search/v1", *base_flags),
        ("lsjson", f"{REMOTE}/maps/v1", *base_flags),
        ("lsjson", f"{REMOTE}/corridors/v1", *base_flags),
    ]
    assert all(call[1] != REMOTE for call in calls)


def test_r2_inventory_fails_clearly_when_provider_directory_is_empty(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("ENGINE_PROVIDER_DECLARATIONS", str(tmp_path))

    class StubR2(R2):
        def __init__(self) -> None:
            pass

    with pytest.raises(RuntimeError, match="No provider declarations found"):
        StubR2().inventory(13)


def test_linux_sync_service_sets_provider_declarations() -> None:
    unit = (
        Path(__file__).resolve().parents[1] / "ops/linux/transit-engine-sync.service"
    ).read_text(encoding="utf-8")
    assert (
        "Environment=ENGINE_PROVIDER_DECLARATIONS=/opt/transit-engine/current/apps/db/config/providers"
        in unit
    )
