"""Copy every closed UTC day of raw captures out of R2 before R2 expires it.

``transit-raw`` deletes captures 90 days after they land. A run compares what R2
holds with what the archive holds, then copies each closed day the archive lacks,
oldest first, as one bundle per city and UTC day. A day counts as archived only
once the store's own checksums of the uploaded file equal the bundle written
here. What is missing is always derived from both listings, never from local
state. Nothing here deletes or replaces anything, in R2 or in the archive.

``restore_day`` puts a verified bundle back under its original keys with
create-only writes, so ``transit-ops clean-day`` rebuilds the day unchanged.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import shutil
import time
from collections import deque
from collections.abc import Callable, Iterator, Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from datetime import time as clock_time
from pathlib import Path
from typing import Any
from uuid import uuid4

from botocore.exceptions import BotoCoreError, ClientError

from transit_ops.ingestion.storage import BronzeStorage, ObjectAlreadyExists
from transit_ops.raw_archive.bundle import (
    BundleInvalid,
    Inventory,
    WrittenBundle,
    bundle_members,
    listing_digest,
    verify_bundle,
    write_bundle,
)
from transit_ops.raw_archive.store import ArchiveStore, StoredBundle, StoreError
from transit_ops.raw_spool import write_atomic
from transit_ops.s3 import ObjectStorageError, format_storage_error

LOGGER = logging.getLogger(__name__)
PACK_ROOT = "packs/v2/"
# Per-poll objects from before hourly packs (slice 8.3). Nothing writes them any
# more and each prefix has a 90-day delete rule in transit-raw, so this list is closed.
LEGACY_LOOSE_FEEDS = (
    "octranspo/trip_updates",
    "octranspo/vehicle_positions",
    "stm/i3_alerts",
    "stm/trip_updates",
    "stm/vehicle_positions",
    "sto/service_alerts",
    "sto/trip_updates",
    "sto/vehicle_positions",
)
# A UTC day is closed this long after it ends, so late spool hours have landed.
CLOSE_GRACE = timedelta(hours=3)
# Until then late objects may still land in a verified day.
SETTLE_AFTER = timedelta(days=7)
# A verified day is listed again only in the runs this close to settling: a daily run
# there sees every object that landed earlier, without a listing per partition every run.
# Two days leave room for one missed daily run.
RECHECK_BEFORE_SETTLED = timedelta(days=2)
# The VM's batch rule: keep 32 GiB free, plus room for one bundle being built.
MIN_FREE_BYTES = (32 + 4) * 1024**3
READ_WORKERS = 4
STATUS_LIST_LIMIT = 20
_CITY = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
_PACK_PARTITION = re.compile(r"utc_date=(\d{4}-\d{2}-\d{2})/")
_LOOSE_PARTITION = re.compile(r"captured_at_utc=(\d{4}-\d{2}-\d{2})/")
_HEX32 = re.compile(r"[0-9a-f]{32}")
_HEX64 = re.compile(r"[0-9a-f]{64}")


class ArchiveError(RuntimeError):
    """A day that could not be archived, verified or restored; ``reason`` is a short code."""

    def __init__(self, reason: str, detail: str = "") -> None:
        super().__init__(f"{reason}: {detail}" if detail else reason)
        self.reason = reason


class RestoreRefused(ArchiveError):
    """Restoring would replace an object whose bytes differ from the archived ones."""


@dataclass(frozen=True, order=True)
class DayKey:
    utc_date: date
    city: str

    @property
    def end(self) -> datetime:
        return datetime.combine(self.utc_date + timedelta(days=1), clock_time(), UTC)

    def as_dict(self) -> dict[str, str]:
        return {"city": self.city, "utc_date": self.utc_date.isoformat()}


def bundle_name(day: DayKey, *, compressed: bool) -> str:
    return f"{day.city}_{day.utc_date.isoformat()}.tar{'.zst' if compressed else ''}"


@dataclass(frozen=True)
class _Recorded:
    """What a bundle's properties say it should be, written before its upload."""

    day: DayKey
    members: int
    listing_sha256: str
    inventory_sha256: str
    size: int
    md5: str
    sha256: str


def _recorded(bundle: StoredBundle) -> _Recorded | None:
    p = bundle.properties
    try:
        day = DayKey(date.fromisoformat(p["utc_date"]), p["city"])
        recorded = _Recorded(
            day,
            int(p["members"]),
            p["listing_sha256"],
            p["inventory_sha256"],
            int(p["bundle_size"]),
            p["bundle_md5"],
            p["bundle_sha256"],
        )
    except (KeyError, ValueError):
        return None
    names = (bundle_name(day, compressed=False), bundle_name(day, compressed=True))
    if (
        not _CITY.fullmatch(day.city)
        or bundle.name not in names
        or not _HEX32.fullmatch(recorded.md5)
        or not all(
            _HEX64.fullmatch(v)
            for v in (recorded.listing_sha256, recorded.inventory_sha256, recorded.sha256)
        )
    ):
        return None
    return recorded


def verified_day(bundle: StoredBundle) -> DayKey | None:
    """The day a stored bundle holds, if the store's checksums match the recorded ones."""
    recorded = _recorded(bundle)
    if (
        recorded is None
        or bundle.size != recorded.size
        or bundle.md5 != recorded.md5
        or bundle.sha256 not in (None, recorded.sha256)
    ):
        return None
    return recorded.day


def bundle_properties(written: WrittenBundle) -> dict[str, str]:
    inventory = written.inventory
    return {
        "city": inventory.city,
        "utc_date": inventory.utc_date.isoformat(),
        "members": str(len(inventory.members)),
        "source_bytes": str(inventory.source_bytes),
        "listing_sha256": inventory.listing_sha256,
        "inventory_sha256": written.inventory_sha256,
        "bundle_size": str(written.size),
        "bundle_md5": written.md5,
        "bundle_sha256": written.sha256,
    }


def raw_partitions(raw: BronzeStorage, prefix: str = "") -> dict[DayKey, list[str]]:
    """Every UTC day R2 holds captures for, with the partitions that hold them."""
    days: dict[DayKey, list[str]] = {}

    def add(city: str, feed_prefix: str, pattern: re.Pattern[str]) -> None:
        for partition in raw.list_prefixes(feed_prefix):
            if match := pattern.fullmatch(partition.removeprefix(feed_prefix)):
                day = DayKey(date.fromisoformat(match[1]), city)
                days.setdefault(day, []).append(partition)

    root = prefix + PACK_ROOT
    for city_prefix in raw.list_prefixes(root):
        city = city_prefix.removeprefix(root).removesuffix("/")
        if not _CITY.fullmatch(city):
            raise ValueError(f"Unexpected city in raw packs: {city_prefix}")
        for feed_prefix in raw.list_prefixes(city_prefix):
            add(city, feed_prefix, _PACK_PARTITION)
    for feed in LEGACY_LOOSE_FEEDS:
        add(feed.split("/")[0], f"{prefix}{feed}/", _LOOSE_PARTITION)
    return days


def day_keys(raw: BronzeStorage, prefix: str, partitions: Sequence[str]) -> list[str]:
    """The day's raw keys, relative to the bucket root, in key order."""
    return sorted(
        key.removeprefix(prefix) for partition in partitions for key in raw.list_keys(partition)
    )


@dataclass
class Survey:
    checked_at: datetime
    first_day: date | None
    bundles: int
    archived: list[DayKey] = field(default_factory=list)
    missing: list[DayKey] = field(default_factory=list)
    before_first_day: list[DayKey] = field(default_factory=list)
    conflicts: list[tuple[DayKey, str]] = field(default_factory=list)
    unverified_copies: int = 0
    partitions: dict[DayKey, list[str]] = field(default_factory=dict)


def survey(
    raw: BronzeStorage,
    prefix: str,
    store: ArchiveStore,
    *,
    now: datetime,
    first_day: date | None = None,
) -> Survey:
    """Compare R2 with the archive for every closed day; days before ``first_day`` wait."""
    partitions = raw_partitions(raw, prefix)
    verified: dict[DayKey, list[StoredBundle]] = {}
    unverified = 0
    for bundle in store.list_bundles():
        if (day := verified_day(bundle)) is None:
            unverified += 1
        else:
            verified.setdefault(day, []).append(bundle)
    result = Survey(
        now,
        first_day,
        sum(map(len, verified.values())),
        unverified_copies=unverified,
        partitions=partitions,
    )
    for day in sorted(partitions):
        if now < day.end + CLOSE_GRACE:
            continue
        copies = verified.get(day, [])
        if len(copies) > 1:
            result.conflicts.append((day, "duplicate_bundles"))
        elif copies:
            recorded = _recorded(copies[0])
            assert recorded is not None
            settles_at = day.end + SETTLE_AFTER
            if settles_at - RECHECK_BEFORE_SETTLED <= now < settles_at and (
                listing_digest(day_keys(raw, prefix, partitions[day])) != recorded.listing_sha256
            ):
                # R2 gained or lost objects after the copy: never replaced silently.
                result.conflicts.append((day, "changed_after_archive"))
            else:
                result.archived.append(day)
        elif first_day is not None and day.utc_date < first_day:
            result.before_first_day.append(day)
        else:
            result.missing.append(day)
    return result


def _payloads(
    raw: BronzeStorage, prefix: str, keys: Sequence[str], workers: int
) -> Iterator[tuple[str, bytes]]:
    def read(key: str) -> tuple[str, bytes]:
        return key, raw.read_bytes(prefix + key)

    if workers <= 1 or not raw.supports_concurrent_reads:
        yield from map(read, keys)
        return
    # A bounded window in flight: never a whole day of payloads in memory.
    window: deque[Future[tuple[str, bytes]]] = deque()
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for key in keys:
            window.append(pool.submit(read, key))
            if len(window) >= workers * 4:
                yield window.popleft().result()
        while window:
            yield window.popleft().result()


def archive_day(
    raw: BronzeStorage,
    prefix: str,
    store: ArchiveStore,
    day: DayKey,
    partitions: Sequence[str],
    work_dir: Path,
    *,
    min_free_bytes: int = MIN_FREE_BYTES,
    workers: int = READ_WORKERS,
) -> StoredBundle:
    """Bundle one day from R2, upload it and return it once its checksums are verified."""
    keys = day_keys(raw, prefix, partitions)
    if not keys:
        raise ArchiveError("empty_day", f"{day.city} {day.utc_date}")
    compressed = any(not key.startswith(PACK_ROOT) for key in keys)
    name = bundle_name(day, compressed=compressed)
    work_dir.mkdir(parents=True, exist_ok=True)
    if shutil.disk_usage(work_dir).free < min_free_bytes:
        raise ArchiveError("disk_reserve")
    path = work_dir / f"{name}.{uuid4().hex}.partial"
    try:
        written = write_bundle(
            path,
            day.city,
            day.utc_date,
            _payloads(raw, prefix, keys, workers),
            compress=compressed,
        )
        stored = store.upload(path, city=day.city, name=name, properties=bundle_properties(written))
    finally:
        path.unlink(missing_ok=True)
    if (
        verified_day(stored) != day
        or stored.size != written.size
        or stored.md5 != written.md5
        or stored.sha256 not in (None, written.sha256)
    ):
        raise ArchiveError("upload_unverified", f"{day.city} {day.utc_date}")
    return stored


def failure_reason(error: BaseException) -> str:
    """A short code for the status file: no message, path or secret."""
    if isinstance(error, ArchiveError):
        return error.reason
    if isinstance(error, StoreError):
        return f"store_{error.code}"
    if isinstance(error, BundleInvalid):
        return "bundle_invalid"
    if isinstance(error, (ObjectStorageError, BotoCoreError, ClientError)):
        return "raw_storage"
    return type(error).__name__


@dataclass
class RunResult:
    survey: Survey
    archived: list[DayKey] = field(default_factory=list)
    failures: list[tuple[DayKey, str]] = field(default_factory=list)
    uploaded_bytes: int = 0
    stopped_early: bool = False

    @property
    def still_missing(self) -> list[DayKey]:
        done = set(self.archived)
        return [day for day in self.survey.missing if day not in done]


def run(
    raw: BronzeStorage,
    prefix: str,
    store: ArchiveStore,
    *,
    now: datetime,
    work_dir: Path,
    first_day: date | None = None,
    deadline: float | None = None,
    clock: Callable[[], float] = time.monotonic,
    min_free_bytes: int = MIN_FREE_BYTES,
    workers: int = READ_WORKERS,
) -> RunResult:
    """Archive the missing closed days, oldest first, until done or ``deadline``."""
    result = RunResult(survey(raw, prefix, store, now=now, first_day=first_day))
    for day in result.survey.missing:
        if deadline is not None and clock() >= deadline:
            result.stopped_early = True
            break
        try:
            stored = archive_day(
                raw,
                prefix,
                store,
                day,
                result.survey.partitions[day],
                work_dir,
                min_free_bytes=min_free_bytes,
                workers=workers,
            )
        except (ArchiveError, StoreError, BundleInvalid, ObjectStorageError) as error:
            reason = failure_reason(error)
            LOGGER.warning("Could not archive %s %s: %s", day.city, day.utc_date, reason)
            result.failures.append((day, reason))
            if reason == "disk_reserve":
                break
        except (BotoCoreError, ClientError, OSError) as error:
            LOGGER.warning(
                "Could not archive %s %s: %s", day.city, day.utc_date, format_storage_error(error)
            )
            result.failures.append((day, failure_reason(error)))
        else:
            LOGGER.info("Archived %s %s (%d bytes)", day.city, day.utc_date, stored.size)
            result.archived.append(day)
            result.uploaded_bytes += stored.size
    return result


def _days(items: Sequence[DayKey]) -> list[dict[str, str]]:
    return [day.as_dict() for day in items[:STATUS_LIST_LIMIT]]


def status_document(result: RunResult) -> dict[str, Any]:
    """The run's outcome for the host-health snapshot: counts, days and reason codes."""
    found = result.survey
    missing = result.still_missing
    return {
        "checked_at_utc": found.checked_at.astimezone(UTC).isoformat(),
        "first_day": found.first_day.isoformat() if found.first_day else None,
        "bundles": found.bundles + len(result.archived),
        "days_archived": len(found.archived) + len(result.archived),
        "days_missing": len(missing),
        "oldest_missing": missing[0].as_dict() if missing else None,
        "days_before_first_day": len(found.before_first_day),
        "oldest_before_first_day": (
            found.before_first_day[0].as_dict() if found.before_first_day else None
        ),
        "conflict_count": len(found.conflicts),
        "conflicts": [{**day.as_dict(), "reason": reason} for day, reason in found.conflicts][
            :STATUS_LIST_LIMIT
        ],
        "unverified_copies": found.unverified_copies,
        "failed_day_count": len(result.failures),
        "failed_days": [{**day.as_dict(), "reason": reason} for day, reason in result.failures][
            :STATUS_LIST_LIMIT
        ],
        "archived_this_run": len(result.archived),
        "archived_days_this_run": _days(result.archived),
        "bytes_uploaded": result.uploaded_bytes,
        "stopped_early": result.stopped_early,
    }


def write_status(path: Path, document: dict[str, Any]) -> None:
    write_atomic(path, json.dumps(document, sort_keys=True, indent=1).encode())


def _verified_bundle(store: ArchiveStore, day: DayKey) -> StoredBundle:
    copies = [bundle for bundle in store.list_bundles() if verified_day(bundle) == day]
    if not copies:
        raise ArchiveError("not_archived", f"{day.city} {day.utc_date}")
    if len(copies) > 1:
        raise ArchiveError("duplicate_bundles", f"{day.city} {day.utc_date}")
    return copies[0]


def _file_digests(path: Path) -> tuple[int, str, str]:
    sha256 = hashlib.sha256()
    md5 = hashlib.md5(usedforsecurity=False)
    size = 0
    with path.open("rb") as handle:
        while chunk := handle.read(1 << 20):
            sha256.update(chunk)
            md5.update(chunk)
            size += len(chunk)
    return size, md5.hexdigest(), sha256.hexdigest()


@contextmanager
def fetched_bundle(
    store: ArchiveStore, bundle: StoredBundle, work_dir: Path
) -> Iterator[tuple[Path, Inventory]]:
    """Download a verified bundle and check every byte of it before anyone reads it."""
    recorded = _recorded(bundle)
    if recorded is None or verified_day(bundle) is None:
        raise ArchiveError("not_verified", bundle.name)
    day = recorded.day
    work_dir.mkdir(parents=True, exist_ok=True)
    path = work_dir / f"{bundle.name}.{uuid4().hex}.download"
    try:
        store.download(bundle, path)
        if _file_digests(path) != (recorded.size, recorded.md5, recorded.sha256):
            raise ArchiveError("download_checksum", bundle.name)
        inventory = verify_bundle(path)
        if (
            (inventory.city, inventory.utc_date) != (day.city, day.utc_date)
            or hashlib.sha256(inventory.encode()).hexdigest() != recorded.inventory_sha256
            or inventory.listing_sha256 != recorded.listing_sha256
        ):
            raise ArchiveError("inventory_mismatch", bundle.name)
        yield path, inventory
    finally:
        path.unlink(missing_ok=True)


@dataclass(frozen=True)
class VerifyReport:
    day: DayKey
    members: int
    raw_members: int
    not_in_archive: tuple[str, ...]

    @property
    def ok(self) -> bool:
        return not self.not_in_archive


def verify_day(
    raw: BronzeStorage,
    prefix: str,
    store: ArchiveStore,
    bundle: StoredBundle,
    partitions: Sequence[str],
    work_dir: Path,
) -> VerifyReport:
    """Check a bundle byte for byte, and that it holds every key R2 still has that day.

    ``partitions`` are the day's R2 partitions from ``raw_partitions``, empty once
    R2 has expired the day.
    """
    with fetched_bundle(store, bundle, work_dir) as (_, inventory):
        archived = {member.key for member in inventory.members}
        keys = day_keys(raw, prefix, partitions)
        return VerifyReport(
            DayKey(inventory.utc_date, inventory.city),
            len(archived),
            len(keys),
            tuple(key for key in keys if key not in archived),
        )


@dataclass(frozen=True)
class RestoreReport:
    day: DayKey
    written: int
    already_present: int


def _sha256_of(storage: BronzeStorage, key: str) -> str:
    return hashlib.sha256(storage.read_bytes(key)).hexdigest()


def restore_day(
    store: ArchiveStore,
    day: DayKey,
    dest: BronzeStorage,
    dest_prefix: str,
    work_dir: Path,
) -> RestoreReport:
    """Write a verified bundle's members under their original keys, create-only.

    Every member that already exists must be byte-identical, and that is checked
    before anything is written.
    """
    with fetched_bundle(store, _verified_bundle(store, day), work_dir) as (path, inventory):
        dest.ensure_ready()
        present = set()
        for member in inventory.members:
            key = dest_prefix + member.key
            if dest.exists(key):
                if _sha256_of(dest, key) != member.sha256:
                    raise RestoreRefused("differing_object", dest.describe_location(key))
                present.add(member.key)
        written = 0
        for member, payload in bundle_members(path, inventory):
            if member.key in present:
                continue
            key = dest_prefix + member.key
            try:
                dest.put_bytes_if_absent(payload, key, sha256_hex=member.sha256)
            except ObjectAlreadyExists:
                # Written by someone else since the check: equal bytes are fine.
                if _sha256_of(dest, key) != member.sha256:
                    raise RestoreRefused("differing_object", dest.describe_location(key)) from None
                present.add(member.key)
            else:
                written += 1
        return RestoreReport(day, written, len(present))
