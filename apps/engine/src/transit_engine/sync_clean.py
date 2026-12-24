"""Mirror completed, immutable clean days from R2 on a Linux engine host."""

import argparse
import ctypes
import json
import os
import re
import shutil
import subprocess
import sys
from collections.abc import Sequence
from datetime import UTC, date, datetime, timedelta
from hashlib import file_digest, md5, sha256
from pathlib import Path
from typing import BinaryIO
from uuid import uuid4

from transit_engine.clean_manifest import STRETCH_VERSION, file_identities
from transit_engine.declarations import provider_declaration, provider_directory
from transit_engine.store import (
    CITY,
    COLD_MARKER,
    DEFAULT_CLEANING_VERSION,
    Store,
    cold_marker_payload,
    env_int,
    parse_cold_marker,
)
from transit_engine.stretches import receipt_tables

REMOTE = "clean:transit-clean"
DATE = r"[0-9]{4}-[0-9]{2}-[0-9]{2}"
MIB = 1024**2
# Pruning is opt-in in code so a code-only deploy never removes local days before
# the engine unit enables ENGINE_COLD_R2_ROOT. The systemd sync unit sets 180d / 12 GiB / 64 GiB.
DEFAULT_HOT_DAYS_MAX = 0
DEFAULT_HOT_CITY_MAX_MIB = 0
DEFAULT_HOT_TOTAL_MAX_MIB = 0
SCHEDULE_FILE_PREFIXES = (
    "search/v1",
    "maps/v1",
    "corridors/v1",
    "rollups/v1",
    "vehicle_labels/v1",
)
SCHEDULE_FILE_PATTERN = re.compile(
    rf"(?:{'|'.join(map(re.escape, SCHEDULE_FILE_PREFIXES))})/{CITY.pattern}/{DATE}/v[0-9]+\.json"
)
# Stretch timing is kept whole in R2. The engine host keeps the latest 30 days.
STRETCH_LOCAL_DAYS = 30
STRETCH_PREFIX = f"stretch/v{STRETCH_VERSION}"
# Feed audits are replaced in place when a city is audited again, unlike clean days.
VALIDATION_PREFIX = "validation/v1"
VALIDATION_FILE_PATTERN = re.compile(
    rf"{VALIDATION_PREFIX}/{CITY.pattern}/(?:{DATE}|latest)\.json"
)
RCLONE_DIRECTORY_NOT_FOUND = 3
_STAGING_DIR = ".sync-tmp"
_LINUX_AT_FDCWD = -100
_LINUX_RENAME_EXCHANGE = 2


# Every recursive listing asks for rclone's flat listing (ListR): one non-delimited
# 1,000-key page per request under the target. Without it, a listing narrowed by
# --include is walked one delimited request per directory (two per city and day).
# Each call is scoped to one city or one small prefix, so the listing stays small.
_RECURSIVE_LISTING = ("--recursive", "--fast-list", "--files-only", "--no-modtime", "--no-mimetype")


def public_cities() -> tuple[str, ...]:
    """Cities whose declaration is ``stage: public``: the only ones the engine serves.

    A capturing city also publishes clean days, but the engine refuses it, so its days
    are neither listed nor mirrored here.
    """
    declared = sorted(
        path.stem for path in provider_directory().glob("*.yaml") if CITY.fullmatch(path.stem)
    )
    if not declared:
        raise RuntimeError(f"No provider declarations found in {provider_directory()}")
    public = tuple(city for city in declared if provider_declaration(city).get("stage") == "public")
    if not public:
        raise RuntimeError(f"No public provider declarations found in {provider_directory()}")
    return public


class RcloneFailed(RuntimeError):
    def __init__(self, action: str, code: int) -> None:
        super().__init__(f"R2 {action} failed (rclone exit {code})")
        self.code = code


class R2:
    def __init__(self) -> None:
        endpoint = os.environ.get("TRANSIT1_R2_ENDPOINT", "").removeprefix("https://").rstrip("/")
        if not re.fullmatch(r"[a-z0-9-]+\.r2\.cloudflarestorage\.com", endpoint):
            raise ValueError("Expected a Cloudflare R2 S3 endpoint")
        access_key = os.environ["TRANSIT1_R2_READ_ACCESS_KEY_ID"]
        secret_key = os.environ["TRANSIT1_R2_READ_SECRET_ACCESS_KEY"]
        self.env = {
            "RCLONE_CONFIG_CLEAN_TYPE": "s3",
            "RCLONE_CONFIG_CLEAN_PROVIDER": "Cloudflare",
            "RCLONE_CONFIG_CLEAN_ENDPOINT": f"https://{endpoint}",
            "RCLONE_CONFIG_CLEAN_ACCESS_KEY_ID": access_key,
            "RCLONE_CONFIG_CLEAN_SECRET_ACCESS_KEY": secret_key,
        }
        if not all(self.env.values()):
            raise ValueError("Missing R2 read credentials")

    def run(self, *args: str, output: BinaryIO | int = subprocess.PIPE) -> bytes:
        result = subprocess.run(
            ["/usr/local/bin/rclone", "--config", "/dev/null", *args],
            env=self.env,
            stdout=output,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        if result.returncode:
            raise RcloneFailed(args[0], result.returncode)
        return result.stdout or b""

    def listing(self, prefix: str, *extra: str) -> dict[str, int]:
        cleaned = prefix.strip("/")
        target = f"{REMOTE}/{cleaned}" if cleaned else REMOTE
        result = self.run(
            "lsjson",
            target,
            *_RECURSIVE_LISTING,
            *extra,
        )
        head = f"{cleaned}/" if cleaned else ""
        return {f"{head}{entry['Path']}": entry["Size"] for entry in json.loads(result)}

    def listing_hashes(self, prefix: str, *extra: str) -> dict[str, tuple[int, str | None]]:
        if type(self).listing is not R2.listing and type(self).listing_hashes is R2.listing_hashes:
            return {key: (size, None) for key, size in self.listing(prefix, *extra).items()}
        cleaned = prefix.strip("/")
        target = f"{REMOTE}/{cleaned}" if cleaned else REMOTE
        result = self.run(
            "lsjson",
            target,
            *_RECURSIVE_LISTING,
            "--hash",
            *extra,
        )
        head = f"{cleaned}/" if cleaned else ""
        return {
            f"{head}{entry['Path']}": (entry["Size"], (entry.get("Hashes") or {}).get("md5"))
            for entry in json.loads(result)
        }

    def inventory(self, version: int, cities: Sequence[str] | None = None) -> dict[str, int]:
        targets = tuple(cities) if cities is not None else public_cities()
        items: dict[str, int] = {}
        for city in targets:
            items.update(self.listing(city, "--include", f"/*/v{version}/**"))
        for prefix in SCHEDULE_FILE_PREFIXES:
            try:
                items.update(self.listing(prefix))
            except RcloneFailed as error:
                if error.code != RCLONE_DIRECTORY_NOT_FOUND:
                    raise
        return items

    def inventory_hashes(
        self, version: int, cities: Sequence[str] | None = None
    ) -> dict[str, tuple[int, str | None]]:
        if (
            type(self).inventory is not R2.inventory
            and type(self).inventory_hashes is R2.inventory_hashes
        ):
            return {key: (size, None) for key, size in self.inventory(version, cities).items()}
        targets = tuple(cities) if cities is not None else public_cities()
        items: dict[str, tuple[int, str | None]] = {}
        for city in targets:
            items.update(self.listing_hashes(city, "--include", f"/*/v{version}/**"))
        for prefix in SCHEDULE_FILE_PREFIXES:
            try:
                items.update(self.listing_hashes(prefix))
            except RcloneFailed as error:
                if error.code != RCLONE_DIRECTORY_NOT_FOUND:
                    raise
        return items

    def checksums(self, prefix: str) -> dict[str, tuple[int, str | None]]:
        """Size and MD5 of each object under a prefix; empty before its first object."""
        try:
            result = self.run(
                "lsjson",
                f"{REMOTE}/{prefix}",
                *_RECURSIVE_LISTING,
                "--hash",
            )
        except RcloneFailed as error:
            if error.code != RCLONE_DIRECTORY_NOT_FOUND:
                raise
            return {}
        return {
            f"{prefix}/{entry['Path']}": (entry["Size"], (entry.get("Hashes") or {}).get("md5"))
            for entry in json.loads(result)
        }

    def download(self, key: str, stream: BinaryIO) -> None:
        self.run("cat", f"{REMOTE}/{key}", "--bwlimit", "24M", output=stream)


def file_matches(path: Path, size: int) -> bool:
    return path.is_file() and path.stat().st_size == size


def _local_matches_remote(path: Path, size: int, remote_md5: str | None) -> bool:
    if not file_matches(path, size):
        return False
    if remote_md5 is not None:
        with path.open("rb") as stream:
            return file_digest(stream, lambda: md5(usedforsecurity=False)).hexdigest() == remote_md5
    return True


def _fsync_dir(directory: Path) -> None:
    if sys.platform != "linux":
        return
    directory_fd = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(directory_fd)
    finally:
        os.close(directory_fd)


def _write_file_fsync(path: Path, payload: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as stream:
        stream.write(payload)
        stream.flush()
        os.fsync(stream.fileno())


def _linux_exchange_directories(staged: Path, target: Path) -> None:
    libc = ctypes.CDLL(None, use_errno=True)
    renameat2 = getattr(libc, "renameat2", None)
    if renameat2 is None:
        raise OSError("renameat2 is required for atomic directory replacement on Linux")
    renameat2.argtypes = [
        ctypes.c_int,
        ctypes.c_char_p,
        ctypes.c_int,
        ctypes.c_char_p,
        ctypes.c_uint,
    ]
    renameat2.restype = ctypes.c_int
    rc = renameat2(
        _LINUX_AT_FDCWD,
        os.fsencode(staged),
        _LINUX_AT_FDCWD,
        os.fsencode(target),
        _LINUX_RENAME_EXCHANGE,
    )
    if rc != 0:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err), str(staged), None, str(target))


def _replace_directory(staged: Path, target: Path) -> None:
    """Publish a staged day directory into ``target``, swapping atomically if it exists."""
    target.parent.mkdir(parents=True, exist_ok=True)
    _fsync_dir(staged)
    if not target.exists():
        _fsync_dir(target.parent)
        staged.rename(target)
        _fsync_dir(target.parent)
        return
    if sys.platform == "linux":
        _linux_exchange_directories(staged, target)
        _fsync_dir(target.parent)
        shutil.rmtree(staged)
        return
    # Portable fallback for non-Linux test hosts; Linux uses renameat2(RENAME_EXCHANGE) above.
    backup = staged.parent / f"old-{uuid4().hex}"
    target.rename(backup)
    try:
        staged.rename(target)
    except BaseException:
        backup.rename(target)
        raise
    shutil.rmtree(backup)


def _cleanup_empty_staging(root: Path) -> None:
    staging_root = root / _STAGING_DIR
    if staging_root.is_dir():
        try:
            staging_root.rmdir()
        except OSError:
            pass


def _sweep_staging(root: Path) -> None:
    """Remove leftover staged directories from an interrupted sync run."""
    staging_root = root / _STAGING_DIR
    # A symlinked staging root would point the sweep at someone else's files.
    if staging_root.is_symlink() or not staging_root.is_dir():
        return
    for entry in list(staging_root.iterdir()):
        if entry.is_dir() and not entry.is_symlink():
            shutil.rmtree(entry)
        else:
            entry.unlink(missing_ok=True)
    _cleanup_empty_staging(root)


def require_space(root: Path, reserve: int, needed: int) -> None:
    free = shutil.disk_usage(root).free
    if free < reserve + needed:
        raise RuntimeError(
            f"Insufficient space: {free} bytes free, {needed} needed plus {reserve} reserved"
        )


def publish_manifest(partial: Path, marker: Path) -> None:
    if sys.platform != "linux":
        # Keep the file publication logic testable in the portable engine suite.
        partial.replace(marker)
        return
    directory_fd = os.open(marker.parent, os.O_RDONLY)
    try:
        os.fsync(directory_fd)
        partial.replace(marker)
        os.fsync(directory_fd)
    finally:
        os.close(directory_fd)


def _copy_to_path(
    remote: R2,
    key: str,
    target: Path,
    root: Path,
    size: int,
    reserve: int,
    digest: str | None = None,
) -> None:
    require_space(root, reserve, size)
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_suffix(target.suffix + ".part")
    try:
        with partial.open("wb+") as stream:
            remote.download(key, stream)
            stream.flush()
            if os.fstat(stream.fileno()).st_size != size:
                raise RuntimeError(f"Size mismatch for {key}")
            if digest is not None:
                stream.seek(0)
                if file_digest(stream, "sha256").hexdigest() != digest:
                    raise RuntimeError(f"Digest mismatch for {key}")
            os.fsync(stream.fileno())
        partial.replace(target)
    finally:
        partial.unlink(missing_ok=True)


def copy_object(
    remote: R2, key: str, root: Path, size: int, reserve: int, digest: str | None = None
) -> None:
    _copy_to_path(remote, key, root / key, root, size, reserve, digest)


def _write_cold_marker(day_dir: Path, manifest_sha256: str) -> None:
    day_dir.mkdir(parents=True, exist_ok=True)
    marker = day_dir / COLD_MARKER
    partial = day_dir / f"{COLD_MARKER}.part"
    payload = cold_marker_payload(manifest_sha256)
    try:
        with partial.open("wb") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        publish_manifest(partial, marker)
    finally:
        partial.unlink(missing_ok=True)


def select_hot_days(
    days: dict[str, tuple[str, str]],
    day_parquet_bytes: dict[str, int],
    *,
    hot_days_max: int,
    hot_city_max_bytes: int,
    hot_total_max_bytes: int = 0,
) -> set[str]:
    if hot_days_max < 0:
        raise ValueError("hot_days_max must be at least 0")
    if hot_city_max_bytes < 0:
        raise ValueError("hot_city_max_bytes must be at least 0")
    if hot_total_max_bytes < 0:
        raise ValueError("hot_total_max_bytes must be at least 0")
    by_city: dict[str, list[tuple[str, str]]] = {}
    for key, (city, day) in days.items():
        by_city.setdefault(city, []).append((day, key))
    hot: set[str] = set()
    total_used = 0
    candidates: list[tuple[str, str, str, int]] = []
    for city, city_days in by_city.items():
        city_days.sort(key=lambda item: item[0], reverse=True)
        used_bytes = 0
        for index, (day, key) in enumerate(city_days):
            size = day_parquet_bytes.get(key, 0)
            if index == 0:
                hot.add(key)
                used_bytes += size
                total_used += size
                continue
            if hot_days_max > 0 and index >= hot_days_max:
                break
            if hot_city_max_bytes > 0 and used_bytes + size > hot_city_max_bytes:
                break
            used_bytes += size
            if hot_total_max_bytes > 0:
                candidates.append((day, city, key, size))
            else:
                hot.add(key)
    if hot_total_max_bytes > 0:
        candidates.sort(key=lambda item: item[1])
        candidates.sort(key=lambda item: item[0], reverse=True)
        # Once a city fails the remaining global budget, stop admitting older days for it so
        # smaller weekend days cannot sneak in behind an evicted weekday and open a cold hole.
        stopped_cities: set[str] = set()
        for _day, city, key, size in candidates:
            if city in stopped_cities:
                continue
            if total_used + size > hot_total_max_bytes:
                stopped_cities.add(city)
                continue
            hot.add(key)
            total_used += size
    return hot


def sync(
    remote: R2,
    root: Path,
    version: int,
    reserve: int,
    *,
    hot_days_max: int = DEFAULT_HOT_DAYS_MAX,
    hot_city_max_bytes: int = DEFAULT_HOT_CITY_MAX_MIB * MIB,
    hot_total_max_bytes: int = DEFAULT_HOT_TOTAL_MAX_MIB * MIB,
    check: bool = False,
) -> None:
    entries = remote.inventory_hashes(version)
    inventory = {key: size for key, (size, _) in entries.items()}
    hashes = {key: digest for key, (_, digest) in entries.items()}
    manifest_pattern = re.compile(rf"({CITY.pattern})/({DATE})/v{version}/manifest\.json")
    days: dict[str, tuple[str, str]] = {}
    for key in sorted(inventory):
        if match := manifest_pattern.fullmatch(key):
            city, day_text = match.groups()
            try:
                if date.fromisoformat(day_text).isoformat() != day_text:
                    continue
            except ValueError:
                continue
            days[key] = (city, day_text)
    if not days:
        raise RuntimeError(f"No clean manifests in R2 for v{version}")

    dir_parquet_bytes: dict[str, int] = {}
    dir_total_bytes: dict[str, int] = {}
    for obj_key, size in inventory.items():
        parent, sep, name = obj_key.rpartition("/")
        if sep:
            dir_total_bytes[parent] = dir_total_bytes.get(parent, 0) + size
            if name.endswith(".parquet"):
                dir_parquet_bytes[parent] = dir_parquet_bytes.get(parent, 0) + size

    day_parquet_bytes: dict[str, int] = {}
    for key, (city, day) in days.items():
        directory = key.rsplit("/", 1)[0]
        local_manifest = root / key
        if _local_matches_remote(local_manifest, inventory[key], hashes[key]):
            local_files = file_identities(local_manifest.read_bytes(), city, day, str(version))
            if local_files is not None:
                day_parquet_bytes[key] = sum(size for _, size in local_files.values())
                continue
        day_parquet_bytes[key] = dir_parquet_bytes.get(directory, 0)

    hot_keys = select_hot_days(
        days,
        day_parquet_bytes,
        hot_days_max=hot_days_max,
        hot_city_max_bytes=hot_city_max_bytes,
        hot_total_max_bytes=hot_total_max_bytes,
    )

    schedule_files = [key for key in sorted(inventory) if SCHEDULE_FILE_PATTERN.fullmatch(key)]
    pending = {
        key: identity
        for key, identity in days.items()
        if not _local_matches_remote(root / key, inventory[key], hashes[key])
    }
    missing_schedules = [
        key
        for key in schedule_files
        if not _local_matches_remote(root / key, inventory[key], hashes[key])
    ]
    other_schedules = [key for key in missing_schedules if not key.startswith("rollups/v1/")]
    rollup_schedules = [key for key in missing_schedules if key.startswith("rollups/v1/")]
    hydrating: dict[str, tuple[str, str, dict[str, tuple[str, int]]]] = {}
    for key in sorted(hot_keys):
        if key in pending:
            continue
        marker = root / key
        if not marker.is_file() or not (marker.parent / COLD_MARKER).exists():
            continue
        city, day = days[key]
        files = file_identities(marker.read_bytes(), city, day, str(version))
        if files is None:
            raise RuntimeError(f"Invalid manifest: {key}")
        hydrating[key] = (city, day, files)

    pending_hot_dirs = {key.rsplit("/", 1)[0] for key in pending if key in hot_keys}
    hydrating_bytes = sum(
        size
        for key, (_city, _day, files) in hydrating.items()
        for name, (_digest, size) in files.items()
        if not file_matches(root / key.rsplit("/", 1)[0] / name, size)
    )
    needed = (
        sum(inventory[key] for key in missing_schedules)
        + sum(dir_total_bytes.get(directory, 0) for directory in pending_hot_dirs)
        + sum(inventory[key] for key in pending if key not in hot_keys)
        + hydrating_bytes
    )
    total = sum(inventory[key] for key in schedule_files) + sum(
        size for key, size in inventory.items() if key.rsplit("/", 1)[0] + "/manifest.json" in days
    )
    print(
        f"v{version}: {len(days)} published days ({len(hot_keys)} hot, "
        f"{len(days) - len(hot_keys)} cold), {len(pending)} to copy, "
        f"{len(hydrating)} to hydrate, {len(schedule_files)} schedule files, "
        f"{total} bytes total, up to {needed} bytes to copy, "
        f"{shutil.disk_usage(root).free} bytes free, {reserve} bytes reserved",
        flush=True,
    )
    if check:
        require_space(root, reserve, needed)
        return

    _sweep_staging(root)
    stamp = Store(str(root), version).mirror_stamp()
    # Prune aged hot days first so a nearly full mirror frees space before downloading
    # new days or hydrating re-admitted days.
    pruned = kept = 0
    for marker in sorted(root.glob(f"*/*/v{version}/manifest.json")):
        city, day_text = marker.parts[-4], marker.parts[-3]
        if not CITY.fullmatch(city):
            continue
        try:
            if date.fromisoformat(day_text).isoformat() != day_text:
                continue
        except ValueError:
            continue
        key = marker.relative_to(root).as_posix()
        if key in hot_keys or key in pending:
            continue
        day_dir = marker.parent
        local = marker.read_bytes()
        files = file_identities(local, city, day_text, str(version))
        if files is None:
            kept += 1
            continue
        if not files:
            # Unmeasured status-only receipts carry no Parquet tables to move cold.
            continue
        manifest_sha = sha256(local).hexdigest()
        cold_file = day_dir / COLD_MARKER
        has_valid_cold = False
        if cold_file.is_file():
            try:
                has_valid_cold = parse_cold_marker(cold_file.read_bytes(), manifest_sha)
            except OSError:
                has_valid_cold = False
        has_local_parquet = any((day_dir / name).exists() for name in files)
        if has_valid_cold and not has_local_parquet:
            continue
        directory = key.rsplit("/", 1)[0]
        try:
            remote_manifest = (
                remote.run("cat", f"{REMOTE}/{key}") if inventory.get(key) == len(local) else None
            )
        except RuntimeError:
            remote_manifest = None
        if remote_manifest != local:
            kept += 1
            continue
        verified = True
        for name, (digest, size) in files.items():
            local_file = day_dir / name
            if inventory.get(f"{directory}/{name}") != size:
                verified = False
            elif local_file.is_file():
                if local_file.stat().st_size != size:
                    verified = False
                else:
                    with local_file.open("rb") as stream:
                        verified &= file_digest(stream, "sha256").hexdigest() == digest
        if not verified:
            kept += 1
            continue
        _write_cold_marker(day_dir, manifest_sha)
        for name in files:
            (day_dir / name).unlink(missing_ok=True)
        pruned += 1
        stamp.touch()

    require_space(root, reserve, needed)
    for key in other_schedules:
        copy_object(remote, key, root, inventory[key], reserve)
    try:
        for key, (city, day) in pending.items():
            directory = key.rsplit("/", 1)[0]
            payload = remote.run("cat", f"{REMOTE}/{key}")
            files = file_identities(payload, city, day, str(version))
            if files is None or len(payload) != inventory[key]:
                raise RuntimeError(f"Invalid manifest: {key}")
            staged = root / _STAGING_DIR / f"clean-{uuid4().hex}"
            try:
                staged.mkdir(parents=True, exist_ok=True)
                for name, (digest, size) in files.items():
                    path = f"{directory}/{name}"
                    if path not in inventory:
                        # Publication may have completed between listing pages. Re-list next run.
                        raise RuntimeError(f"Published file missing from inventory: {path}")
                    if key in hot_keys:
                        _copy_to_path(remote, path, staged / name, root, size, reserve, digest)
                    elif inventory[path] != size:
                        raise RuntimeError(f"Size mismatch for {path}")
                if key not in hot_keys and files:
                    _write_file_fsync(
                        staged / COLD_MARKER, cold_marker_payload(sha256(payload).hexdigest())
                    )
                require_space(root, reserve, len(payload))
                _write_file_fsync(staged / "manifest.json", payload)
                _replace_directory(staged, root / directory)
            finally:
                shutil.rmtree(staged, ignore_errors=True)
            stamp.touch()
    finally:
        _cleanup_empty_staging(root)

    # Publish rollups after their day directory has swapped so manifest_sha256 stays consistent.
    for key in rollup_schedules:
        copy_object(remote, key, root, inventory[key], reserve)
        stamp.touch()

    for key, (_city, _day, files) in hydrating.items():
        directory = key.rsplit("/", 1)[0]
        day_dir = root / directory
        for name, (digest, size) in files.items():
            local_file = day_dir / name
            if file_matches(local_file, size):
                with local_file.open("rb") as stream:
                    if file_digest(stream, "sha256").hexdigest() == digest:
                        continue
            path = f"{directory}/{name}"
            if path not in inventory:
                raise RuntimeError(f"Published file missing from inventory: {path}")
            copy_object(remote, path, root, size, reserve, digest)
        (day_dir / COLD_MARKER).unlink(missing_ok=True)
        stamp.touch()

    print(
        f"Published {len(pending)} clean days ({len(hydrating)} hydrated, {pruned} pruned to cold, "
        f"{kept} kept unverified) and {len(missing_schedules)} schedule files",
        flush=True,
    )


def _digests(payload: bytes) -> dict[str, str]:
    files = json.loads(payload)["files"]
    return {name: entry["sha256"] for name, entry in files.items()}


def sync_stretches(
    remote: R2,
    root: Path,
    reserve: int,
    today: date,
    *,
    keep_days: int = STRETCH_LOCAL_DAYS,
    check: bool = False,
) -> None:
    """Copy the latest stretch timing days, and drop older local copies R2 still holds."""
    entries = remote.listing_hashes(STRETCH_PREFIX)
    inventory = {key: size for key, (size, _) in entries.items()}
    hashes = {key: digest for key, (_, digest) in entries.items()}
    pattern = re.compile(rf"{STRETCH_PREFIX}/({CITY.pattern})/({DATE})/manifest\.json")
    oldest = today - timedelta(days=keep_days - 1)
    published = {
        key: (match[1], date.fromisoformat(match[2]))
        for key in sorted(inventory)
        if (match := pattern.fullmatch(key))
    }
    wanted = {key: day for key, day in published.items() if day[1] >= oldest}
    pending = {
        key: day
        for key, day in wanted.items()
        if not _local_matches_remote(root / key, inventory[key], hashes[key])
    }
    folders = {key.rsplit("/", 1)[0] for key in pending}
    needed = sum(size for key, size in inventory.items() if key.rsplit("/", 1)[0] in folders)
    print(
        f"stretch v{STRETCH_VERSION}: {len(published)} published days, {len(wanted)} in the "
        f"last {keep_days} days, {len(pending)} to copy, up to {needed} bytes to copy",
        flush=True,
    )
    require_space(root, reserve, needed)
    if check:
        return
    _sweep_staging(root)
    try:
        for key, (city, day) in pending.items():
            payload = remote.run("cat", f"{REMOTE}/{key}")
            tables = receipt_tables(payload, city, day)
            if tables is None or len(payload) != inventory[key]:
                raise RuntimeError(f"Invalid stretch receipt: {key}")
            digests = _digests(payload)
            folder = key.rsplit("/", 1)[0]
            staged = root / _STAGING_DIR / f"stretch-{uuid4().hex}"
            try:
                staged.mkdir(parents=True, exist_ok=True)
                for name, size in tables.values():
                    path = f"{folder}/{name}"
                    if inventory.get(path) != size:
                        raise RuntimeError(f"Stretch file missing from inventory: {path}")
                    _copy_to_path(remote, path, staged / name, root, size, reserve, digests[name])
                require_space(root, reserve, len(payload))
                _write_file_fsync(staged / "manifest.json", payload)
                _replace_directory(staged, root / folder)
            finally:
                shutil.rmtree(staged, ignore_errors=True)
    finally:
        _cleanup_empty_staging(root)
    removed = kept = 0
    for marker in sorted(root.glob(f"{STRETCH_PREFIX}/*/*/manifest.json")):
        city, day_text = marker.parts[-3], marker.parts[-2]
        try:
            day = date.fromisoformat(day_text)
        except ValueError:
            continue
        if day >= oldest:
            continue
        key = marker.relative_to(root).as_posix()
        local = marker.read_bytes()
        tables = receipt_tables(local, city, day)
        # Only a day R2 holds byte for byte leaves this host.
        if (
            tables is None
            or inventory.get(key) != len(local)
            or remote.run("cat", f"{REMOTE}/{key}") != local
        ):
            kept += 1
            continue
        digests = _digests(local)
        local_folder = marker.parent
        verified = True
        for name, size in tables.values():
            local_file = local_folder / name
            if inventory.get(f"{key.rsplit('/', 1)[0]}/{name}") != size:
                verified = False
            elif local_file.is_file():
                with local_file.open("rb") as stream:
                    verified &= file_digest(stream, "sha256").hexdigest() == digests[name]
        if not verified:
            kept += 1
            continue
        for name, _ in tables.values():
            (local_folder / name).unlink(missing_ok=True)
        marker.unlink()
        local_folder.rmdir()
        removed += 1
    print(
        f"Published {len(pending)} stretch days; removed {removed} local days older than "
        f"{keep_days} days, kept {kept} not yet verified in R2",
        flush=True,
    )


def sync_validation(remote: R2, root: Path, reserve: int, *, check: bool = False) -> None:
    """Copy feed audits, and copy one again whenever R2 holds different bytes.

    A local copy is current only while its size and MD5 match R2; a listing without
    an MD5 copies the file again. A file that changes while it is copied waits for
    the next run, so an audit in progress never fails the mirror.
    """
    published = {
        key: identity
        for key, identity in sorted(remote.checksums(VALIDATION_PREFIX).items())
        if VALIDATION_FILE_PATTERN.fullmatch(key)
    }
    changed = {
        key: size
        for key, (size, checksum) in published.items()
        if not file_matches(root / key, size)
        or checksum is None
        or md5((root / key).read_bytes(), usedforsecurity=False).hexdigest() != checksum
    }
    needed = sum(changed.values())
    print(
        f"validation: {len(published)} published audits, {len(changed)} to copy, "
        f"{needed} bytes to copy",
        flush=True,
    )
    require_space(root, reserve, needed)
    if check:
        return
    deferred = 0
    for key, size in changed.items():
        try:
            copy_object(remote, key, root, size, reserve)
        except RuntimeError:
            deferred += 1
    print(
        f"Published {len(changed) - deferred} feed audits, {deferred} left for the next run",
        flush=True,
    )


def main() -> None:
    if sys.platform != "linux":
        raise SystemExit("The clean mirror requires Linux and rclone")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Inventory and check disk space only")
    args = parser.parse_args()
    try:
        remote, root = R2(), Path(os.environ["ENGINE_CLEAN_ROOT"])
        reserve = env_int("ENGINE_DISK_RESERVE_MIB", 32768) * MIB
        version = env_int("ENGINE_CLEANING_VERSION", DEFAULT_CLEANING_VERSION)
        hot_days_max = env_int("ENGINE_HOT_DAYS_MAX", DEFAULT_HOT_DAYS_MAX, minimum=0)
        hot_city_max_bytes = (
            env_int("ENGINE_HOT_CITY_MAX_MIB", DEFAULT_HOT_CITY_MAX_MIB, minimum=0) * MIB
        )
        hot_total_max_bytes = (
            env_int("ENGINE_HOT_TOTAL_MAX_MIB", DEFAULT_HOT_TOTAL_MAX_MIB, minimum=0) * MIB
        )
        sync(
            remote,
            root,
            version,
            reserve,
            hot_days_max=hot_days_max,
            hot_city_max_bytes=hot_city_max_bytes,
            hot_total_max_bytes=hot_total_max_bytes,
            check=args.check,
        )
        sync_stretches(remote, root, reserve, datetime.now(UTC).date(), check=args.check)
        sync_validation(remote, root, reserve, check=args.check)
    except (OSError, RuntimeError, ValueError, KeyError) as error:
        raise SystemExit(str(error)) from None


if __name__ == "__main__":
    main()
