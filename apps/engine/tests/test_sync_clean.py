import hashlib
import json
import shutil
from collections.abc import Sequence
from datetime import date
from fnmatch import fnmatchcase
from pathlib import Path
from typing import BinaryIO

import pytest

from transit_engine.store import COLD_MARKER, parse_cold_marker
from transit_engine.sync_clean import (
    R2,
    REMOTE,
    SCHEDULE_FILE_PREFIXES,
    public_cities,
    select_hot_days,
    sync,
    sync_stretches,
)
from transit_engine.sync_clean import main as sync_main

DAY = "stm/2026-11-21/v3"
MANIFEST = f"{DAY}/manifest.json"
SEARCH = "search/v1/stm/2026-11-21/v3.json"
MAP = "maps/v1/stm/2026-11-21/v3.json"
CORRIDORS = "corridors/v1/stm/2026-11-21/v3.json"
ROLLUP = "rollups/v1/stm/2026-11-21/v3.json"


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
                row: dict[str, object] = {"Path": relative, "Size": len(data)}
                if "--hash" in args:
                    row["Hashes"] = {"md5": hashlib.md5(data, usedforsecurity=False).hexdigest()}
                rows.append(row)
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

    def listing_hashes(self, prefix: str, *extra: str) -> dict[str, tuple[int, str | None]]:
        assert prefix == "stretch/v13"
        assert extra == ()
        return {
            key: (len(value), hashlib.md5(value, usedforsecurity=False).hexdigest())
            for key, value in self.objects.items()
        }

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
    base_flags = ("--recursive", "--fast-list", "--files-only", "--no-modtime", "--no-mimetype")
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
        ("lsjson", f"{REMOTE}/rollups/v1", *base_flags),
        ("lsjson", f"{REMOTE}/vehicle_labels/v1", *base_flags),
    ]
    assert all(call[1] != REMOTE for call in calls)


def test_every_recursive_r2_listing_uses_the_flat_listing_flag() -> None:
    calls: list[tuple[str, ...]] = []

    class RecordingR2(R2):
        def __init__(self) -> None:
            pass

        def run(self, *args: str, output: BinaryIO | int = -1) -> bytes:
            calls.append(args)
            return b"[]"

    remote = RecordingR2()
    remote.listing("stm", "--include", "/*/v12/**")
    remote.listing_hashes("stm", "--include", "/*/v12/**")
    remote.listing_hashes("stretch/v13")
    remote.checksums("validation/v1")
    remote.inventory_hashes(12, cities=("stm",))

    assert len(calls) == 4 + 1 + len(SCHEDULE_FILE_PREFIXES)
    for call in calls:
        assert call[0] == "lsjson" and "--recursive" in call and "--fast-list" in call
    # Hashes still come from the listing itself: no per-object request is made.
    assert sum("--hash" in call for call in calls) == len(calls) - 1


def test_r2_inventory_fails_clearly_when_provider_directory_is_empty(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("ENGINE_PROVIDER_DECLARATIONS", str(tmp_path))

    class StubR2(R2):
        def __init__(self) -> None:
            pass

    with pytest.raises(RuntimeError, match="No provider declarations found"):
        StubR2().inventory(13)


def test_r2_inventory_lists_only_public_cities_by_default(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for city, stage in (("alpha", "public"), ("beta", "capturing"), ("gamma", "public")):
        (tmp_path / f"{city}.yaml").write_text(f"id: {city}\nstage: {stage}\n", encoding="utf-8")
    (tmp_path / "delta.yaml").write_text("id: delta\n", encoding="utf-8")
    monkeypatch.setenv("ENGINE_PROVIDER_DECLARATIONS", str(tmp_path))
    calls: list[tuple[str, ...]] = []

    class RecordingR2(R2):
        def __init__(self) -> None:
            pass

        def run(self, *args: str, output: BinaryIO | int = -1) -> bytes:
            calls.append(args)
            return b"[]"

    assert public_cities() == ("alpha", "gamma")
    remote = RecordingR2()
    remote.inventory(12)
    remote.inventory_hashes(12)
    listed = [call[1] for call in calls if "--include" in call]
    # A capturing city, or one with no stage, is never listed: the engine refuses it.
    assert listed == [f"{REMOTE}/alpha", f"{REMOTE}/gamma"] * 2
    # An explicit city list is still honoured as given.
    calls.clear()
    remote.inventory(12, cities=("beta",))
    assert [call[1] for call in calls if "--include" in call] == [f"{REMOTE}/beta"]


def test_r2_inventory_fails_clearly_without_a_public_city(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "beta.yaml").write_text("id: beta\nstage: capturing\n", encoding="utf-8")
    monkeypatch.setenv("ENGINE_PROVIDER_DECLARATIONS", str(tmp_path))

    class StubR2(R2):
        def __init__(self) -> None:
            pass

    with pytest.raises(RuntimeError, match="No public provider declarations"):
        StubR2().inventory(13)


def test_linux_sync_service_sets_provider_declarations() -> None:
    ops_dir = Path(__file__).resolve().parents[1] / "ops/linux"
    unit = (ops_dir / "transit-engine-sync.service").read_text(encoding="utf-8")
    unit_lines = unit.splitlines()
    assert (
        "Environment=ENGINE_PROVIDER_DECLARATIONS=/opt/transit-engine/current/apps/db/config/providers"
        in unit_lines
    )
    assert (
        "Environment=ENGINE_HOT_DAYS_MAX=180 ENGINE_HOT_CITY_MAX_MIB=12288 "
        "ENGINE_HOT_TOTAL_MAX_MIB=65536"
    ) in unit_lines
    assert "PrivateTmp=yes" in unit_lines

    warm_build = (ops_dir / "build-warm-runner.sh").read_text(encoding="utf-8")
    assert 'build=$(mktemp -d "${TMPDIR:-/tmp}/transit-warm-build.XXXXXX")' in warm_build
    assert "trap 'rm -rf -- \"$build\"' EXIT" in warm_build
    assert "trap 'exit 130' INT" in warm_build
    assert "trap 'exit 143' TERM" in warm_build
    assert "trap 'exit 129' HUP" in warm_build


def _clean_day_objects(
    city: str, day: str, version: int = 3, *, payload_size: int = 16, marker: bytes = b""
) -> dict[str, bytes]:
    folder = f"{city}/{day}/v{version}"
    stop_bytes = (f"stops-{city}-{day}-".encode() + marker).ljust(payload_size, b"s")
    trip_bytes = (f"trips-{city}-{day}-".encode() + marker).ljust(payload_size, b"t")
    tables = {"stop_events.parquet": stop_bytes, "trip_days.parquet": trip_bytes}
    receipt = {
        "provider": city,
        "service_date": day,
        "cleaning_version": str(version),
        "built_at_utc": f"{day}T07:00:00Z",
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
    return {
        **{f"{folder}/{name}": data for name, data in tables.items()},
        f"{folder}/manifest.json": json.dumps(receipt).encode(),
    }


class MultiDayCleanBucket(R2):
    def __init__(self, objects: dict[str, bytes]):
        self.objects = dict(objects)
        self.cat_reads: list[str] = []
        self.downloads: list[str] = []

    def inventory(self, version: int, cities: Sequence[str] | None = None) -> dict[str, int]:
        return {key: len(data) for key, data in self.objects.items()}

    def inventory_hashes(
        self, version: int, cities: Sequence[str] | None = None
    ) -> dict[str, tuple[int, str | None]]:
        return {
            key: (len(data), hashlib.md5(data, usedforsecurity=False).hexdigest())
            for key, data in self.objects.items()
        }

    def run(self, *args: str, output: BinaryIO | int = -1) -> bytes:
        assert args[0] == "cat" and args[1].startswith(f"{REMOTE}/")
        key = args[1].removeprefix(f"{REMOTE}/")
        if key not in self.objects:
            raise RuntimeError(f"Missing remote object: {key}")
        self.cat_reads.append(key)
        return self.objects[key]

    def download(self, key: str, stream: BinaryIO) -> None:
        self.downloads.append(key)
        stream.write(self.objects[key])


def test_select_hot_days_enforces_per_city_day_and_byte_caps_and_keeps_newest_day() -> None:
    days = {
        "stm/2026-11-01/v3/manifest.json": ("stm", "2026-11-01"),
        "stm/2026-11-02/v3/manifest.json": ("stm", "2026-11-02"),
        "stm/2026-11-03/v3/manifest.json": ("stm", "2026-11-03"),
        "octranspo/2026-11-01/v3/manifest.json": ("octranspo", "2026-11-01"),
        "octranspo/2026-11-02/v3/manifest.json": ("octranspo", "2026-11-02"),
    }
    sizes = {
        "stm/2026-11-01/v3/manifest.json": 60,
        "stm/2026-11-02/v3/manifest.json": 60,
        "stm/2026-11-03/v3/manifest.json": 60,
        "octranspo/2026-11-01/v3/manifest.json": 20,
        "octranspo/2026-11-02/v3/manifest.json": 20,
    }
    # Byte cap is per-city: stm fits 2 days (120 <= 130), octranspo fits both days (40 <= 130).
    assert select_hot_days(days, sizes, hot_days_max=10, hot_city_max_bytes=130) == {
        "stm/2026-11-03/v3/manifest.json",
        "stm/2026-11-02/v3/manifest.json",
        "octranspo/2026-11-02/v3/manifest.json",
        "octranspo/2026-11-01/v3/manifest.json",
    }
    # Day cap applies independently when stricter than the byte cap.
    assert select_hot_days(days, sizes, hot_days_max=1, hot_city_max_bytes=0) == {
        "stm/2026-11-03/v3/manifest.json",
        "octranspo/2026-11-02/v3/manifest.json",
    }
    # Zero disables both caps.
    assert select_hot_days(days, sizes, hot_days_max=0, hot_city_max_bytes=0) == set(days)
    # Single newest day exceeding the byte cap is still kept hot; older days become cold.
    oversized = {**sizes, "stm/2026-11-03/v3/manifest.json": 500}
    assert select_hot_days(days, oversized, hot_days_max=10, hot_city_max_bytes=100) == {
        "stm/2026-11-03/v3/manifest.json",
        "octranspo/2026-11-02/v3/manifest.json",
        "octranspo/2026-11-01/v3/manifest.json",
    }
    with pytest.raises(ValueError, match="hot_total_max_bytes must be at least 0"):
        select_hot_days(days, sizes, hot_days_max=0, hot_city_max_bytes=0, hot_total_max_bytes=-1)


def test_select_hot_days_enforces_global_cap_across_cities_and_pins_newest_per_city() -> None:
    days = {
        "stm/2026-11-01/v3/manifest.json": ("stm", "2026-11-01"),
        "stm/2026-11-02/v3/manifest.json": ("stm", "2026-11-02"),
        "stm/2026-11-03/v3/manifest.json": ("stm", "2026-11-03"),
        "octranspo/2026-11-01/v3/manifest.json": ("octranspo", "2026-11-01"),
        "octranspo/2026-11-02/v3/manifest.json": ("octranspo", "2026-11-02"),
        "octranspo/2026-11-03/v3/manifest.json": ("octranspo", "2026-11-03"),
        "ttc/2026-11-02/v3/manifest.json": ("ttc", "2026-11-02"),
        "ttc/2026-11-03/v3/manifest.json": ("ttc", "2026-11-03"),
    }
    sizes = {
        "stm/2026-11-01/v3/manifest.json": 50,
        "stm/2026-11-02/v3/manifest.json": 50,
        "stm/2026-11-03/v3/manifest.json": 50,
        "octranspo/2026-11-01/v3/manifest.json": 30,
        "octranspo/2026-11-02/v3/manifest.json": 30,
        "octranspo/2026-11-03/v3/manifest.json": 30,
        "ttc/2026-11-02/v3/manifest.json": 70,
        "ttc/2026-11-03/v3/manifest.json": 70,
    }
    # Pinned newest days total 50 + 30 + 70 = 150.
    # Even when budget (100) is below the pinned total, every city keeps its newest day hot.
    assert select_hot_days(
        days, sizes, hot_days_max=0, hot_city_max_bytes=0, hot_total_max_bytes=100
    ) == {
        "stm/2026-11-03/v3/manifest.json",
        "octranspo/2026-11-03/v3/manifest.json",
        "ttc/2026-11-03/v3/manifest.json",
    }
    # With budget 240 (90 remaining after pinned 150), 2026-11-02 is checked in city order:
    # octranspo (30 -> 180) and stm (50 -> 230) fit; ttc (70 -> 300) does not.
    # On 2026-11-01, octranspo (30 -> 260) and stm (50 -> 280) do not fit.
    assert select_hot_days(
        days, sizes, hot_days_max=0, hot_city_max_bytes=0, hot_total_max_bytes=240
    ) == {
        "stm/2026-11-03/v3/manifest.json",
        "stm/2026-11-02/v3/manifest.json",
        "octranspo/2026-11-03/v3/manifest.json",
        "octranspo/2026-11-02/v3/manifest.json",
        "ttc/2026-11-03/v3/manifest.json",
    }
    # Stage 1 per-city cap runs first: capping stm at 90 bytes drops stm/2026-11-02 (100 > 90),
    # leaving global budget for octranspo/2026-11-01 (total 150 + 30 + 30 = 210 <= 250).
    assert select_hot_days(
        days, sizes, hot_days_max=0, hot_city_max_bytes=90, hot_total_max_bytes=250
    ) == {
        "stm/2026-11-03/v3/manifest.json",
        "octranspo/2026-11-03/v3/manifest.json",
        "octranspo/2026-11-02/v3/manifest.json",
        "octranspo/2026-11-01/v3/manifest.json",
        "ttc/2026-11-03/v3/manifest.json",
    }


def test_select_hot_days_contiguity_guard_prevents_cold_holes_while_keeping_small_cities_hot() -> (
    None
):
    days = {
        "big/2026-11-10/v3/manifest.json": ("big", "2026-11-10"),
        "big/2026-11-09/v3/manifest.json": ("big", "2026-11-09"),
        "big/2026-11-08/v3/manifest.json": ("big", "2026-11-08"),
        "big/2026-11-07/v3/manifest.json": ("big", "2026-11-07"),
        "small/2026-11-10/v3/manifest.json": ("small", "2026-11-10"),
        "small/2026-11-09/v3/manifest.json": ("small", "2026-11-09"),
        "small/2026-11-08/v3/manifest.json": ("small", "2026-11-08"),
        "small/2026-11-07/v3/manifest.json": ("small", "2026-11-07"),
    }
    # big alternates large weekdays (100) and tiny weekend days (15); small is 20 per day.
    sizes = {
        "big/2026-11-10/v3/manifest.json": 100,
        "big/2026-11-09/v3/manifest.json": 100,
        "big/2026-11-08/v3/manifest.json": 15,
        "big/2026-11-07/v3/manifest.json": 15,
        "small/2026-11-10/v3/manifest.json": 20,
        "small/2026-11-09/v3/manifest.json": 20,
        "small/2026-11-08/v3/manifest.json": 20,
        "small/2026-11-07/v3/manifest.json": 20,
    }
    # Pinned 11-10 totals 120; remaining budget is 50 (total cap 170).
    # 11-09: big (100) fails and stops big; small (20 -> 140) is admitted.
    # 11-08: big (15) would fit in remaining 30, but big is stopped so no cold hole opens;
    # small (20 -> 160) is still admitted.
    # 11-07: big (15) stays stopped; small (20 -> 180) fails and stops small.
    hot = select_hot_days(
        days, sizes, hot_days_max=0, hot_city_max_bytes=0, hot_total_max_bytes=170
    )
    assert hot == {
        "big/2026-11-10/v3/manifest.json",
        "small/2026-11-10/v3/manifest.json",
        "small/2026-11-09/v3/manifest.json",
        "small/2026-11-08/v3/manifest.json",
    }


def test_sync_global_hot_cap_prunes_oldest_preserves_rollups_and_frees_space_for_new_days(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    objects: dict[str, bytes] = {}
    for city in ("stm", "octranspo"):
        for day in ("2026-11-01", "2026-11-02"):
            objects.update(_clean_day_objects(city, day, payload_size=5_000))
            objects[f"rollups/v1/{city}/{day}/v3.json"] = (
                json.dumps({"schema_version": 1, "city": city, "day": day}).encode() + b"\n"
            )
    remote = MultiDayCleanBucket(objects)
    # Start with all 4 days hot on disk (~40_000 Parquet bytes + manifests + rollups).
    sync(remote, tmp_path, 3, reserve=0, hot_total_max_bytes=0)
    for city in ("stm", "octranspo"):
        for day in ("2026-11-01", "2026-11-02"):
            assert (tmp_path / city / day / "v3" / "stop_events.parquet").is_file()

    # Publish a new day while disk free space is below reserve + needed before pruning.
    remote.objects.update(_clean_day_objects("stm", "2026-11-03", payload_size=5_000))
    remote.objects["rollups/v1/stm/2026-11-03/v3.json"] = (
        b'{"schema_version": 1, "city": "stm", "day": "2026-11-03"}\n'
    )
    reserve = 10_000
    capacity = 58_000

    def fake_disk_usage(_path: Path) -> shutil._ntuple_diskusage:
        used = sum(p.stat().st_size for p in tmp_path.rglob("*") if p.is_file())
        free = max(0, capacity - used)
        return shutil._ntuple_diskusage(capacity, used, free)

    monkeypatch.setattr(shutil, "disk_usage", fake_disk_usage)
    # Before pruning, used is ~42_000 so free (~16_000) < reserve (10_000) + needed (~10_500).
    # Global cap of 32_000 bytes keeps 3 newest days (stm/11-03, stm/11-02, octranspo/11-02 =
    # 30_000) and prunes both 2026-11-01 days (~20_000 bytes freed), letting stm/2026-11-03 sync.
    sync(remote, tmp_path, 3, reserve=reserve, hot_total_max_bytes=32_000)

    for city in ("stm", "octranspo"):
        cold_dir = tmp_path / city / "2026-11-01" / "v3"
        manifest_bytes = (cold_dir / "manifest.json").read_bytes()
        assert manifest_bytes == remote.objects[f"{city}/2026-11-01/v3/manifest.json"]
        assert parse_cold_marker(
            (cold_dir / COLD_MARKER).read_bytes(), hashlib.sha256(manifest_bytes).hexdigest()
        )
        assert list(cold_dir.glob("*.parquet")) == []
        assert (tmp_path / f"rollups/v1/{city}/2026-11-01/v3.json").read_bytes() == remote.objects[
            f"rollups/v1/{city}/2026-11-01/v3.json"
        ]

    for city, day in (("stm", "2026-11-03"), ("stm", "2026-11-02"), ("octranspo", "2026-11-02")):
        hot_dir = tmp_path / city / day / "v3"
        assert (hot_dir / "stop_events.parquet").is_file()
        assert (hot_dir / "trip_days.parquet").is_file()
        assert not (hot_dir / COLD_MARKER).exists()
        assert (tmp_path / f"rollups/v1/{city}/{day}/v3.json").read_bytes() == remote.objects[
            f"rollups/v1/{city}/{day}/v3.json"
        ]


def test_initial_sync_of_cold_days_skips_parquet_and_counts_only_hot_bytes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    objects: dict[str, bytes] = {}
    # Cold days carry 40 KiB of Parquet each; newest day carries 100 bytes of Parquet.
    objects.update(_clean_day_objects("stm", "2026-11-01", payload_size=20_000))
    objects.update(_clean_day_objects("stm", "2026-11-02", payload_size=20_000))
    objects.update(_clean_day_objects("stm", "2026-11-03", payload_size=50))
    remote = MultiDayCleanBucket(objects)

    # Free space allows hot Parquet + all manifests, while rejecting cold Parquet if counted.
    fake_free = 10_000
    monkeypatch.setattr(
        shutil, "disk_usage", lambda _path: shutil._ntuple_diskusage(100_000, 90_000, fake_free)
    )
    sync(remote, tmp_path, 3, reserve=5_000, hot_days_max=1, check=True)
    assert remote.cat_reads == [] and remote.downloads == []

    sync(remote, tmp_path, 3, reserve=5_000, hot_days_max=1)
    # Only the newest day's Parquet files were downloaded.
    assert set(remote.downloads) == {
        "stm/2026-11-03/v3/stop_events.parquet",
        "stm/2026-11-03/v3/trip_days.parquet",
    }
    # Every day keeps its local manifest.json; cold days carry .cold-r2 and no Parquet.
    for cold_day in ("2026-11-01", "2026-11-02"):
        day_dir = tmp_path / "stm" / cold_day / "v3"
        manifest_bytes = (day_dir / "manifest.json").read_bytes()
        assert manifest_bytes == objects[f"stm/{cold_day}/v3/manifest.json"]
        cold_raw = (day_dir / COLD_MARKER).read_bytes()
        assert parse_cold_marker(cold_raw, hashlib.sha256(manifest_bytes).hexdigest())
        assert list(day_dir.glob("*.parquet")) == []

    hot_dir = tmp_path / "stm" / "2026-11-03" / "v3"
    assert (hot_dir / "manifest.json").is_file()
    assert not (hot_dir / COLD_MARKER).exists()
    assert sorted(p.name for p in hot_dir.glob("*.parquet")) == [
        "stop_events.parquet",
        "trip_days.parquet",
    ]

    # Repeat sync does zero R2 reads or downloads and leaves mirror stamp untouched.
    stamp_before = (tmp_path / ".record-v3").stat().st_mtime_ns
    remote.cat_reads.clear()
    remote.downloads.clear()
    sync(remote, tmp_path, 3, reserve=0, hot_days_max=1)
    assert remote.cat_reads == [] and remote.downloads == []
    assert (tmp_path / ".record-v3").stat().st_mtime_ns == stamp_before


def test_pruning_aged_hot_days_verifies_r2_writes_cold_marker_before_unlink_and_rehydrates(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    objects: dict[str, bytes] = {}
    for day in ("2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04"):
        objects.update(_clean_day_objects("stm", day, payload_size=64))
    remote = MultiDayCleanBucket(objects)

    # Start with all 4 days hot on disk.
    sync(remote, tmp_path, 3, reserve=0, hot_days_max=4)
    for day in ("2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04"):
        day_dir = tmp_path / "stm" / day / "v3"
        assert (day_dir / "stop_events.parquet").is_file()
        assert not (day_dir / COLD_MARKER).exists()

    # Break R2 parity for 11-01 (missing remote manifest) and 11-02 (missing remote Parquet),
    # and corrupt local Parquet on 11-03; only a clean day (11-01 once restored) may prune.
    orig_m1 = remote.objects.pop("stm/2026-11-01/v3/manifest.json")
    saved_stop_2 = remote.objects.pop("stm/2026-11-02/v3/stop_events.parquet")
    local_trip_3 = tmp_path / "stm" / "2026-11-03" / "v3" / "trip_days.parquet"
    orig_local_trip_3 = local_trip_3.read_bytes()
    local_trip_3.write_bytes(b"!" * len(orig_local_trip_3))

    sync(remote, tmp_path, 3, reserve=0, hot_days_max=1)
    # All three unverified older days keep their local Parquet files and get no .cold-r2 marker.
    for day in ("2026-11-01", "2026-11-02", "2026-11-03"):
        day_dir = tmp_path / "stm" / day / "v3"
        assert (day_dir / "stop_events.parquet").is_file()
        assert (day_dir / "trip_days.parquet").is_file()
        assert not (day_dir / COLD_MARKER).exists()

    # Restore parity for 11-01..11-03 and verify .cold-r2 exists BEFORE any .parquet unlink.
    remote.objects["stm/2026-11-01/v3/manifest.json"] = orig_m1
    remote.objects["stm/2026-11-02/v3/stop_events.parquet"] = saved_stop_2
    local_trip_3.write_bytes(orig_local_trip_3)

    unlinked_parquet: list[Path] = []
    original_unlink = Path.unlink

    def spy_unlink(self: Path, missing_ok: bool = False) -> None:
        if self.suffix == ".parquet":
            assert (self.parent / COLD_MARKER).is_file()
            assert (self.parent / "manifest.json").is_file()
            unlinked_parquet.append(self)
        original_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", spy_unlink)
    stamp = tmp_path / ".record-v3"
    stamp.unlink()

    # Byte cap of 150 bytes keeps 11-04 (128 bytes) hot and prunes 11-01..11-03 to cold.
    sync(remote, tmp_path, 3, reserve=0, hot_days_max=10, hot_city_max_bytes=150)
    assert len(unlinked_parquet) == 6
    assert stamp.is_file()
    for day in ("2026-11-01", "2026-11-02", "2026-11-03"):
        day_dir = tmp_path / "stm" / day / "v3"
        assert (day_dir / "manifest.json").is_file()
        assert (day_dir / COLD_MARKER).is_file()
        assert list(day_dir.glob("*.parquet")) == []
    assert (tmp_path / "stm" / "2026-11-04" / "v3" / "stop_events.parquet").is_file()

    # Increase budget to 300 bytes (fits 11-04 + 11-03 = 256 bytes): 11-03 re-hydrates cleanly.
    remote.downloads.clear()
    stamp.unlink()
    sync(remote, tmp_path, 3, reserve=0, hot_days_max=10, hot_city_max_bytes=300)
    assert stamp.is_file()
    assert set(remote.downloads) == {
        "stm/2026-11-03/v3/stop_events.parquet",
        "stm/2026-11-03/v3/trip_days.parquet",
    }
    hydrated_dir = tmp_path / "stm" / "2026-11-03" / "v3"
    assert not (hydrated_dir / COLD_MARKER).exists()
    assert (hydrated_dir / "stop_events.parquet").read_bytes() == objects[
        "stm/2026-11-03/v3/stop_events.parquet"
    ]
    assert (hydrated_dir / "trip_days.parquet").read_bytes() == objects[
        "stm/2026-11-03/v3/trip_days.parquet"
    ]
    assert (tmp_path / "stm" / "2026-11-02" / "v3" / COLD_MARKER).is_file()


def test_sync_main_reads_hot_tier_limits_from_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    captured: dict[str, int] = {}
    monkeypatch.setattr("transit_engine.sync_clean.sys.platform", "linux")
    monkeypatch.setattr("transit_engine.sync_clean.sys.argv", ["sync_clean", "--check"])
    monkeypatch.setattr("transit_engine.sync_clean.R2", lambda: object())
    monkeypatch.setenv("ENGINE_CLEAN_ROOT", str(tmp_path))
    monkeypatch.delenv("ENGINE_HOT_DAYS_MAX", raising=False)
    monkeypatch.delenv("ENGINE_HOT_CITY_MAX_MIB", raising=False)
    monkeypatch.delenv("ENGINE_HOT_TOTAL_MAX_MIB", raising=False)

    def fake_sync(
        _remote: object,
        _root: Path,
        _version: int,
        _reserve: int,
        *,
        hot_days_max: int,
        hot_city_max_bytes: int,
        hot_total_max_bytes: int,
        check: bool,
    ) -> None:
        captured["hot_days_max"] = hot_days_max
        captured["hot_city_max_bytes"] = hot_city_max_bytes
        captured["hot_total_max_bytes"] = hot_total_max_bytes
        captured["check"] = int(check)

    monkeypatch.setattr("transit_engine.sync_clean.sync", fake_sync)
    monkeypatch.setattr("transit_engine.sync_clean.sync_stretches", lambda *_a, **_kw: None)
    monkeypatch.setattr("transit_engine.sync_clean.sync_validation", lambda *_a, **_kw: None)
    # Unset env vars default to 0/0/0 (pruning opt-in so a code-only deploy never drops hot days).
    sync_main()
    assert captured == {
        "hot_days_max": 0,
        "hot_city_max_bytes": 0,
        "hot_total_max_bytes": 0,
        "check": 1,
    }

    monkeypatch.setenv("ENGINE_HOT_DAYS_MAX", "0")
    monkeypatch.setenv("ENGINE_HOT_CITY_MAX_MIB", "64")
    monkeypatch.setenv("ENGINE_HOT_TOTAL_MAX_MIB", "65536")
    sync_main()
    assert captured == {
        "hot_days_max": 0,
        "hot_city_max_bytes": 64 * 1024**2,
        "hot_total_max_bytes": 65536 * 1024**2,
        "check": 1,
    }

    monkeypatch.setenv("ENGINE_HOT_DAYS_MAX", "-1")
    with pytest.raises(SystemExit, match="ENGINE_HOT_DAYS_MAX must be at least 0"):
        sync_main()

    monkeypatch.setenv("ENGINE_HOT_DAYS_MAX", "0")
    monkeypatch.setenv("ENGINE_HOT_TOTAL_MAX_MIB", "-1")
    with pytest.raises(SystemExit, match="ENGINE_HOT_TOTAL_MAX_MIB must be at least 0"):
        sync_main()


def test_sync_prunes_aged_hot_days_before_checking_space_for_new_days(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    objects: dict[str, bytes] = {}
    objects.update(_clean_day_objects("stm", "2026-11-01", payload_size=5_000))
    objects.update(_clean_day_objects("stm", "2026-11-02", payload_size=5_000))
    remote = MultiDayCleanBucket(objects)
    sync(remote, tmp_path, 3, reserve=0, hot_days_max=2)

    # Publish a third day while the disk is nearly full (below reserve + needed before pruning).
    remote.objects.update(_clean_day_objects("stm", "2026-11-03", payload_size=5_000))
    reserve = 10_000
    capacity = 35_000

    def fake_disk_usage(_path: Path) -> shutil._ntuple_diskusage:
        used = sum(p.stat().st_size for p in tmp_path.rglob("*") if p.is_file())
        free = max(0, capacity - used)
        return shutil._ntuple_diskusage(capacity, used, free)

    monkeypatch.setattr(shutil, "disk_usage", fake_disk_usage)
    # Before pruning, used is ~20_500 -> free is ~14_500 < reserve (10_000) + needed (~10_200).
    # Pruning 2026-11-01 and 2026-11-02 frees ~20_000 bytes first, allowing 2026-11-03 to sync.
    sync(remote, tmp_path, 3, reserve=reserve, hot_days_max=1)
    assert (tmp_path / "stm/2026-11-01/v3" / COLD_MARKER).is_file()
    assert (tmp_path / "stm/2026-11-02/v3" / COLD_MARKER).is_file()
    assert (tmp_path / "stm/2026-11-03/v3/stop_events.parquet").is_file()
    assert not (tmp_path / "stm/2026-11-03/v3" / COLD_MARKER).exists()


def test_sync_never_writes_cold_marker_for_unmeasured_status_only_day(tmp_path: Path) -> None:
    unmeasured_receipt = {
        "provider": "stm",
        "service_date": "2026-11-01",
        "cleaning_version": "3",
        "built_at_utc": "2026-11-02T07:00:00Z",
        "status": "no_schedule_edition",
    }
    objects: dict[str, bytes] = {
        "stm/2026-11-01/v3/manifest.json": json.dumps(unmeasured_receipt).encode(),
        **_clean_day_objects("stm", "2026-11-02", payload_size=32),
    }
    remote = MultiDayCleanBucket(objects)
    sync(remote, tmp_path, 3, reserve=0, hot_days_max=1)
    unmeasured_dir = tmp_path / "stm/2026-11-01/v3"
    assert (unmeasured_dir / "manifest.json").is_file()
    assert not (unmeasured_dir / COLD_MARKER).exists()
    # Repeat sync also keeps the unmeasured day free of .cold-r2 and does not count it unverified.
    sync(remote, tmp_path, 3, reserve=0, hot_days_max=1)
    assert not (unmeasured_dir / COLD_MARKER).exists()


def test_sync_mirrors_rollups_v1_and_keeps_them_local_for_cold_days(tmp_path: Path) -> None:
    objects: dict[str, bytes] = {}
    objects.update(_clean_day_objects("stm", "2026-11-01", payload_size=64))
    objects.update(_clean_day_objects("stm", "2026-11-02", payload_size=64))
    objects["rollups/v1/stm/2026-11-01/v3.json"] = b'{"schema_version":1,"day":"2026-11-01"}\n'
    objects["rollups/v1/stm/2026-11-02/v3.json"] = b'{"schema_version":1,"day":"2026-11-02"}\n'
    remote = MultiDayCleanBucket(objects)

    sync(remote, tmp_path, 3, reserve=0, hot_days_max=1)
    # 2026-11-01 is cold (.cold-r2, no Parquet), yet its rollup JSON is mirrored onto NVMe.
    cold_dir = tmp_path / "stm/2026-11-01/v3"
    assert (cold_dir / COLD_MARKER).is_file()
    assert list(cold_dir.glob("*.parquet")) == []
    assert (
        (tmp_path / "rollups/v1/stm/2026-11-01/v3.json").read_bytes()
        == objects["rollups/v1/stm/2026-11-01/v3.json"]
    )
    assert (
        (tmp_path / "rollups/v1/stm/2026-11-02/v3.json").read_bytes()
        == objects["rollups/v1/stm/2026-11-02/v3.json"]
    )


def test_sync_replaces_rebuilt_hot_day_and_rollup_atomically_even_at_same_size(
    tmp_path: Path,
) -> None:
    from transit_engine.rollups import load_validated_rollup
    from transit_engine.store import Store

    old_day = _clean_day_objects("stm", "2026-11-21", payload_size=64, marker=b"old1")
    old_manifest = old_day[MANIFEST]
    old_sha = hashlib.sha256(old_manifest).hexdigest()
    old_rollup = json.dumps(
        {
            "schema_version": 1,
            "provider": "stm",
            "service_date": "2026-11-21",
            "cleaning_version": "3",
            "manifest_sha256": old_sha,
            "tag": "old1",
        }
    ).encode()

    objects = {**old_day, ROLLUP: old_rollup}
    remote = MultiDayCleanBucket(objects)
    sync(remote, tmp_path, 3, reserve=0, hot_days_max=10)
    store = Store(str(tmp_path), 3)
    local_sha = hashlib.sha256((tmp_path / MANIFEST).read_bytes()).hexdigest()
    loaded = load_validated_rollup(store, None, "stm", "3", date(2026, 11, 21), local_sha)
    assert loaded is not None and loaded["tag"] == "old1"

    # Rebuild with identical byte sizes for Parquet, manifest, and rollup (only hashes differ).
    new_day = _clean_day_objects("stm", "2026-11-21", payload_size=64, marker=b"new2")
    new_manifest = new_day[MANIFEST]
    assert len(new_manifest) == len(old_manifest)
    new_sha = hashlib.sha256(new_manifest).hexdigest()
    new_rollup = json.dumps(
        {
            "schema_version": 1,
            "provider": "stm",
            "service_date": "2026-11-21",
            "cleaning_version": "3",
            "manifest_sha256": new_sha,
            "tag": "new2",
        }
    ).encode()
    assert len(new_rollup) == len(old_rollup)

    # Corrupt one new Parquet file: sync must fail and leave the old day + old rollup untouched.
    corrupt_key = f"{DAY}/trip_days.parquet"
    remote.objects.update({**new_day, ROLLUP: new_rollup, corrupt_key: b"?" * 64})
    with pytest.raises(RuntimeError, match="Digest mismatch"):
        sync(remote, tmp_path, 3, reserve=0, hot_days_max=10)
    assert (tmp_path / MANIFEST).read_bytes() == old_manifest
    assert (tmp_path / f"{DAY}/stop_events.parquet").read_bytes() == old_day[
        f"{DAY}/stop_events.parquet"
    ]
    assert (tmp_path / ROLLUP).read_bytes() == old_rollup
    local_sha_after_err = hashlib.sha256((tmp_path / MANIFEST).read_bytes()).hexdigest()
    assert (
        load_validated_rollup(store, None, "stm", "3", date(2026, 11, 21), local_sha_after_err)
        is not None
    )

    # Restore valid new Parquet and assert the live directory still holds the complete old day
    # throughout every download (never half-replaced).
    remote.objects[corrupt_key] = new_day[corrupt_key]
    observed_during_download: list[tuple[bytes, bytes, bytes]] = []
    orig_download = remote.download

    def checking_download(key: str, stream: BinaryIO) -> None:
        if key.startswith(f"{DAY}/"):
            observed_during_download.append(
                (
                    (tmp_path / MANIFEST).read_bytes(),
                    (tmp_path / f"{DAY}/stop_events.parquet").read_bytes(),
                    (tmp_path / ROLLUP).read_bytes(),
                )
            )
        orig_download(key, stream)

    remote.download = checking_download  # type: ignore[method-assign]
    remote.cat_reads.clear()
    remote.downloads.clear()
    sync(remote, tmp_path, 3, reserve=0, hot_days_max=10)

    assert len(observed_during_download) == 2
    assert all(
        m == old_manifest and s == old_day[f"{DAY}/stop_events.parquet"] and r == old_rollup
        for m, s, r in observed_during_download
    )
    assert (tmp_path / MANIFEST).read_bytes() == new_manifest
    assert (tmp_path / f"{DAY}/stop_events.parquet").read_bytes() == new_day[
        f"{DAY}/stop_events.parquet"
    ]
    assert (tmp_path / f"{DAY}/trip_days.parquet").read_bytes() == new_day[
        f"{DAY}/trip_days.parquet"
    ]
    assert (tmp_path / ROLLUP).read_bytes() == new_rollup
    local_sha_new = hashlib.sha256((tmp_path / MANIFEST).read_bytes()).hexdigest()
    loaded_new = load_validated_rollup(store, None, "stm", "3", date(2026, 11, 21), local_sha_new)
    assert loaded_new is not None and loaded_new["tag"] == "new2"
    assert not (tmp_path / ".sync-tmp").exists()

    # Repeat sync is a pure no-op.
    remote.cat_reads.clear()
    remote.downloads.clear()
    sync(remote, tmp_path, 3, reserve=0, hot_days_max=10)
    assert remote.cat_reads == [] and remote.downloads == []


def test_sync_replaces_rebuilt_cold_day_manifest_and_cold_marker(tmp_path: Path) -> None:
    objects: dict[str, bytes] = {}
    objects.update(_clean_day_objects("stm", "2026-11-01", payload_size=64, marker=b"old1"))
    objects.update(_clean_day_objects("stm", "2026-11-02", payload_size=64))
    remote = MultiDayCleanBucket(objects)
    sync(remote, tmp_path, 3, reserve=0, hot_days_max=1)

    cold_dir = tmp_path / "stm/2026-11-01/v3"
    assert (cold_dir / COLD_MARKER).is_file()
    assert list(cold_dir.glob("*.parquet")) == []

    rebuilt = _clean_day_objects("stm", "2026-11-01", payload_size=64, marker=b"new2")
    remote.objects.update(rebuilt)
    remote.downloads.clear()
    sync(remote, tmp_path, 3, reserve=0, hot_days_max=1)

    new_manifest = rebuilt["stm/2026-11-01/v3/manifest.json"]
    assert (cold_dir / "manifest.json").read_bytes() == new_manifest
    assert parse_cold_marker(
        (cold_dir / COLD_MARKER).read_bytes(), hashlib.sha256(new_manifest).hexdigest()
    )
    assert list(cold_dir.glob("*.parquet")) == []
    assert remote.downloads == []


def test_sync_stretches_replaces_rebuilt_stretch_day_atomically(tmp_path: Path) -> None:
    remote = StretchBucket(tmp_path, "2026-11-27")
    sync_stretches(remote, tmp_path, 0, TODAY)
    folder = tmp_path / "stretch/v13/stm/2026-11-27"
    old_manifest = (folder / "manifest.json").read_bytes()
    old_files = sorted(p.name for p in folder.glob("*.parquet"))

    # Replace the stretch day in R2 with rebuilt hashed Parquet files.
    rebuilt = _stretch_day("2026-11-27", marker=b"rebuilt")
    remote.objects = dict(rebuilt)
    observed_during_download: list[tuple[bytes, list[str]]] = []

    def checking_download(key: str, stream: BinaryIO) -> None:
        observed_during_download.append(
            (
                (folder / "manifest.json").read_bytes(),
                sorted(p.name for p in folder.glob("*.parquet")),
            )
        )
        remote.reads.append(key)
        stream.write(remote.objects[key])

    remote.download = checking_download  # type: ignore[method-assign]
    remote.reads.clear()
    sync_stretches(remote, tmp_path, 0, TODAY)

    assert len(observed_during_download) == 3
    assert all(m == old_manifest and f == old_files for m, f in observed_during_download)
    new_manifest = rebuilt["stretch/v13/stm/2026-11-27/manifest.json"]
    assert (folder / "manifest.json").read_bytes() == new_manifest
    new_files = sorted(p.name for p in folder.glob("*.parquet"))
    assert len(new_files) == 3 and new_files != old_files
    assert not (tmp_path / ".sync-tmp").exists()

    # Repeat sync is a no-op.
    remote.reads.clear()
    sync_stretches(remote, tmp_path, 0, TODAY)
    assert remote.reads == []


def test_sync_replaces_rebuilt_day_outside_hot_window_holding_local_parquet(
    tmp_path: Path,
) -> None:
    from transit_engine.rollups import load_validated_rollup
    from transit_engine.store import Store

    old_day = _clean_day_objects("stm", "2026-11-01", payload_size=64, marker=b"old1")
    old_rollup = json.dumps(
        {
            "schema_version": 1,
            "provider": "stm",
            "service_date": "2026-11-01",
            "cleaning_version": "3",
            "manifest_sha256": hashlib.sha256(
                old_day["stm/2026-11-01/v3/manifest.json"]
            ).hexdigest(),
            "tag": "old1",
        }
    ).encode()
    day2 = _clean_day_objects("stm", "2026-11-02", payload_size=64)
    rollup_key = "rollups/v1/stm/2026-11-01/v3.json"
    remote = MultiDayCleanBucket({**old_day, **day2, rollup_key: old_rollup})

    # Start with both days hot on disk (2026-11-01 holds local Parquet).
    sync(remote, tmp_path, 3, reserve=0, hot_days_max=2)
    day1_dir = tmp_path / "stm/2026-11-01/v3"
    assert (day1_dir / "stop_events.parquet").is_file()
    assert not (day1_dir / COLD_MARKER).exists()

    # Rebuild 2026-11-01 in R2 while shrinking the hot window so 2026-11-01 falls outside it.
    new_day = _clean_day_objects("stm", "2026-11-01", payload_size=64, marker=b"new2")
    new_manifest = new_day["stm/2026-11-01/v3/manifest.json"]
    new_sha = hashlib.sha256(new_manifest).hexdigest()
    new_rollup = json.dumps(
        {
            "schema_version": 1,
            "provider": "stm",
            "service_date": "2026-11-01",
            "cleaning_version": "3",
            "manifest_sha256": new_sha,
            "tag": "new2",
        }
    ).encode()
    remote.objects.update({**new_day, rollup_key: new_rollup})
    remote.downloads.clear()

    sync(remote, tmp_path, 3, reserve=0, hot_days_max=1)
    # 2026-11-01 is atomically replaced with the new manifest + cold marker and no stale Parquet.
    assert (day1_dir / "manifest.json").read_bytes() == new_manifest
    assert parse_cold_marker((day1_dir / COLD_MARKER).read_bytes(), new_sha)
    assert list(day1_dir.glob("*.parquet")) == []
    assert remote.downloads == [rollup_key]
    store = Store(str(tmp_path), 3)
    loaded = load_validated_rollup(store, None, "stm", "3", date(2026, 11, 1), new_sha)
    assert loaded is not None and loaded["tag"] == "new2"

    # Next run is a pure no-op (not "kept unverified").
    remote.cat_reads.clear()
    remote.downloads.clear()
    sync(remote, tmp_path, 3, reserve=0, hot_days_max=1)
    assert remote.cat_reads == [] and remote.downloads == []


def test_sync_and_sync_stretches_sweep_stale_sync_tmp_from_killed_run(tmp_path: Path) -> None:
    remote = CleanBucket(tmp_path)
    sync(remote, tmp_path, 3, 0)

    # Simulate a kill between renameat2 swap and rmtree leaving an old day in .sync-tmp.
    stale_dir = tmp_path / ".sync-tmp" / "clean-deadbeef"
    stale_dir.mkdir(parents=True)
    (stale_dir / "stop_events.parquet").write_bytes(b"stale-day-bytes")
    (stale_dir / "manifest.json").write_bytes(b"{}")

    # --check stays read-only and does not touch .sync-tmp.
    sync(remote, tmp_path, 3, 0, check=True)
    assert stale_dir.is_dir()

    # A real sync sweeps stale .sync-tmp entries even when no new days are pending.
    sync(remote, tmp_path, 3, 0)
    assert not (tmp_path / ".sync-tmp").exists()

    # Same sweep runs at the start of sync_stretches.
    s_remote = StretchBucket(tmp_path, "2026-11-27")
    sync_stretches(s_remote, tmp_path, 0, TODAY)
    stale_stretch = tmp_path / ".sync-tmp" / "stretch-deadbeef"
    stale_stretch.mkdir(parents=True)
    (stale_stretch / "passes.parquet").write_bytes(b"stale-stretch")
    sync_stretches(s_remote, tmp_path, 0, TODAY)
    assert not (tmp_path / ".sync-tmp").exists()


def test_sweep_leaves_a_symlinked_staging_root_and_its_target_alone(tmp_path: Path) -> None:
    clean = tmp_path / "clean"
    clean.mkdir()
    elsewhere = tmp_path / "elsewhere"
    (elsewhere / "keep").mkdir(parents=True)
    (elsewhere / "keep" / "file.txt").write_bytes(b"keep")
    try:
        (clean / ".sync-tmp").symlink_to(elsewhere, target_is_directory=True)
    except OSError:
        pytest.skip("this host cannot create directory symlinks")
    from transit_engine.sync_clean import _sweep_staging

    _sweep_staging(clean)

    assert (elsewhere / "keep" / "file.txt").read_bytes() == b"keep"
