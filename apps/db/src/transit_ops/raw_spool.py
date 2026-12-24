"""Keep raw realtime captures on local disk and ship each completed UTC hour as one pack.

Layout under the spool root, per provider and archive feed:

- ``{city}/{feed}/captured_at_utc={day}/{name}``: one payload per capture, under
  the same relative key a legacy per-poll object uses, so a local reader can treat
  the spool as a raw bucket.
- ``{city}/{feed}/polls/{day}T{HH}.jsonl``: one line per poll attempt in that hour.
- ``{city}/{feed}/packed/{day}T{HH}.json``: written only after raw storage holds
  exactly the hour's pack and manifest bytes, proven by the upload's SHA-256 checksum
  or by reading back an object that already existed.

Only hours with a packed marker whose objects are still present in raw storage
are ever pruned. The current and previous hours always stay on disk.
``SpoolRetention`` holds the per-city limits: a byte quota and a number of UTC
hours after which verified hours leave the disk.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import logging
import os
import re
from collections.abc import Callable, Iterator, Mapping
from contextlib import closing
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from typing import Any, cast
from uuid import uuid4

from transit_ops.history.manifest import (
    HourCapture,
    HourManifest,
    HourPoll,
    ManifestInvalid,
    build_hour_manifest,
    decode_hour_manifest,
    encode_hour_manifest,
    hour_keys,
)
from transit_ops.history.pack import write_pack
from transit_ops.ingestion.storage import BronzeStorage, ObjectAlreadyExists

LOGGER = logging.getLogger(__name__)
CAPTURE_NAME = re.compile(r"(\d{8}T\d{2})(\d{10}Z)__([0-9a-f]{12})__[A-Za-z0-9._-]+")
_HOUR_FILE = re.compile(r"(\d{4}-\d{2}-\d{2})T(\d{2})\.(jsonl|json)")
_DAY_DIR = re.compile(r"captured_at_utc=(\d{4}-\d{2}-\d{2})")
DEFAULT_SPOOL_MAX_MIB = 1024
DEFAULT_SPOOL_MAX_HOURS = 6
# The current and previous UTC hours always stay, so a shorter age limit is a mistake.
MIN_SPOOL_MAX_HOURS = 2
SPOOL_MAX_MIB_ENV = "TRANSIT_CAPTURE_SPOOL_MAX_MIB"
SPOOL_MAX_HOURS_ENV = "TRANSIT_CAPTURE_SPOOL_MAX_HOURS"
SEALED_BY = "transit-ops raw_spool v2"


class SpoolError(Exception):
    """A spool hour that cannot be packed or shipped safely."""


@dataclass(frozen=True)
class SpoolHour:
    feed: str
    day: date
    hour: int

    @property
    def start(self) -> datetime:
        return datetime.combine(self.day, time(self.hour), UTC)

    @property
    def stem(self) -> str:
        return f"{self.day}T{self.hour:02d}"

    @property
    def oldest_first(self) -> tuple[date, int, str]:
        """Sort key: chronological across feeds, then by feed name."""
        return (self.day, self.hour, self.feed)


@dataclass(frozen=True)
class SpoolRetention:
    """How much of one city's spool may stay on disk once raw storage holds it.

    ``max_mib`` caps the spool size; ``max_hours`` keeps that many UTC hours,
    the current one included, and 0 turns the age limit off.
    """

    max_mib: int = DEFAULT_SPOOL_MAX_MIB
    max_hours: int = DEFAULT_SPOOL_MAX_HOURS

    def __post_init__(self) -> None:
        if self.max_mib <= 0:
            raise ValueError(f"{SPOOL_MAX_MIB_ENV} must be a positive number of MiB")
        if self.max_hours < 0 or 0 < self.max_hours < MIN_SPOOL_MAX_HOURS:
            raise ValueError(
                f"{SPOOL_MAX_HOURS_ENV} must be 0 (no age limit) or at least "
                f"{MIN_SPOOL_MAX_HOURS}: the current and previous UTC hours always stay"
            )

    @property
    def max_bytes(self) -> int:
        return self.max_mib * 1024 * 1024

    @property
    def max_packed_hours(self) -> int | None:
        return self.max_hours or None

    def open(self, root: Path, city: str) -> RawSpool:
        return RawSpool(
            root, city, max_bytes=self.max_bytes, max_packed_hours=self.max_packed_hours
        )


def _whole_number(env: str) -> Callable[[str], int]:
    def parse(text: str) -> int:
        if not re.fullmatch(r"[0-9]+", text.strip()):
            raise argparse.ArgumentTypeError(
                f"{text!r} is not a whole number (also read from {env})"
            )
        return int(text)

    return parse


def add_retention_arguments(parser: argparse.ArgumentParser) -> None:
    """Add the spool limits, defaulting to the environment and then the built-in values."""
    for flag, env, default, unit in (
        ("--spool-max-mib", SPOOL_MAX_MIB_ENV, DEFAULT_SPOOL_MAX_MIB, "MiB per city"),
        (
            "--spool-max-hours",
            SPOOL_MAX_HOURS_ENV,
            DEFAULT_SPOOL_MAX_HOURS,
            "UTC hours, 0 for none",
        ),
    ):
        # argparse passes a string default through ``type``, so a bad environment
        # value stops the parse, --check-config included.
        parser.add_argument(
            flag,
            type=_whole_number(env),
            default=os.environ.get(env) or str(default),
            help=f"Spool limit in {unit} (default: {env}, else {default})",
        )


def retention_from_args(
    parser: argparse.ArgumentParser, args: argparse.Namespace
) -> SpoolRetention:
    try:
        return SpoolRetention(max_mib=args.spool_max_mib, max_hours=args.spool_max_hours)
    except ValueError as error:
        parser.error(str(error))


def hour_of(moment: datetime) -> datetime:
    moment = moment.astimezone(UTC)
    return moment.replace(minute=0, second=0, microsecond=0)


def _fsync_directory(path: Path) -> None:
    if os.name == "nt":
        return
    descriptor = os.open(path, os.O_RDONLY | cast(Any, os).O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _ensure_directory(path: Path) -> None:
    path.mkdir(mode=0o755, parents=True, exist_ok=True)


def write_atomic(path: Path, data: bytes) -> None:
    """Write a complete, world-readable file or leave no file at ``path``."""
    _ensure_directory(path.parent)
    pending = path.with_name(f".{path.name}.{uuid4().hex}.tmp")
    try:
        with pending.open("xb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        if os.name != "nt":
            os.chmod(pending, 0o644)
        os.replace(pending, path)
    except BaseException:
        pending.unlink(missing_ok=True)
        raise
    _fsync_directory(path.parent)


def _stamp(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _parse_stamp(value: object) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed.astimezone(UTC) if parsed.utcoffset() is not None else None


def capture_time(name: str) -> datetime | None:
    match = CAPTURE_NAME.fullmatch(name)
    if match is None:
        return None
    try:
        return datetime.strptime(match[1] + match[2], "%Y%m%dT%H%M%S%fZ").replace(tzinfo=UTC)
    except ValueError:
        return None


class RawSpool:
    def __init__(
        self, root: Path, city: str, *, max_bytes: int, max_packed_hours: int | None = None
    ) -> None:
        if max_bytes <= 0:
            raise ValueError("The spool quota must be positive")
        if max_packed_hours is not None and max_packed_hours < MIN_SPOOL_MAX_HOURS:
            raise ValueError(f"The spool keeps at least {MIN_SPOOL_MAX_HOURS} hours")
        self.root = root
        self.city = city
        self.max_bytes = max_bytes
        self.max_packed_hours = max_packed_hours

    def feed_dir(self, feed: str) -> Path:
        return self.root / self.city / feed

    def write_capture(self, key: str, data: bytes) -> Path:
        """Store one payload under its legacy relative key."""
        parts = key.split("/")
        if (
            len(parts) != 4
            or parts[0] != self.city
            or not _DAY_DIR.fullmatch(parts[2])
            or capture_time(parts[3]) is None
        ):
            raise SpoolError("Capture key does not fit the spool layout")
        path = self.root.joinpath(*parts)
        write_atomic(path, data)
        return path

    def record_poll(
        self,
        feed: str,
        at: datetime,
        status: str,
        *,
        http_status_code: int | None = None,
        error: str | None = None,
        name: str | None = None,
        entity_count: int | None = None,
    ) -> None:
        if status not in ("stored", "failed", "not_scheduled"):
            raise ValueError("Unknown spool poll status")
        hour = hour_of(at)
        path = self.feed_dir(feed) / "polls" / f"{hour:%Y-%m-%dT%H}.jsonl"
        _ensure_directory(path.parent)
        line = json.dumps(
            {
                "time_utc": _stamp(at),
                "status": status,
                "http_status_code": http_status_code,
                "error": error,
                "name": name,
                "entity_count": entity_count,
            },
            sort_keys=True,
            separators=(",", ":"),
        )
        created = not path.exists()
        with path.open("a", encoding="utf-8", newline="\n") as handle:
            handle.write(line + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        if created:
            if os.name != "nt":
                os.chmod(path, 0o644)
            _fsync_directory(path.parent)

    def feeds(self) -> list[str]:
        base = self.root / self.city
        if not base.is_dir():
            return []
        return sorted(child.name for child in base.iterdir() if child.is_dir())

    def _capture_files(self, feed: str, hour: SpoolHour | None = None) -> Iterator[Path]:
        base = self.feed_dir(feed)
        days = (
            [base / f"captured_at_utc={hour.day}"]
            if hour is not None
            else sorted(p for p in base.glob("captured_at_utc=*") if p.is_dir())
        )
        prefix = f"{hour.start:%Y%m%dT%H}" if hour is not None else ""
        for day in days:
            if not day.is_dir():
                continue
            for path in sorted(day.iterdir()):
                if path.is_file() and path.name.startswith(prefix) and capture_time(path.name):
                    yield path

    def hours(self, feed: str) -> set[SpoolHour]:
        found: set[SpoolHour] = set()
        for path in self._capture_files(feed):
            captured = capture_time(path.name)
            assert captured is not None
            found.add(SpoolHour(feed, captured.date(), captured.hour))
        for kind in ("polls", "packed"):
            folder = self.feed_dir(feed) / kind
            if folder.is_dir():
                for path in folder.iterdir():
                    if match := _HOUR_FILE.fullmatch(path.name):
                        found.add(SpoolHour(feed, date.fromisoformat(match[1]), int(match[2])))
        return found

    def marker_path(self, hour: SpoolHour) -> Path:
        return self.feed_dir(hour.feed) / "packed" / f"{hour.stem}.json"

    def pending_hours(self, before: datetime) -> list[SpoolHour]:
        """Unpacked hours that ended at or before ``before``, oldest first."""
        limit = hour_of(before)
        return sorted(
            (
                hour
                for feed in self.feeds()
                for hour in self.hours(feed)
                if hour.start < limit and not self.marker_path(hour).exists()
            ),
            key=lambda hour: hour.oldest_first,
        )

    def _polls(self, hour: SpoolHour) -> list[dict[str, Any]]:
        path = self.feed_dir(hour.feed) / "polls" / f"{hour.stem}.jsonl"
        if not path.exists():
            return []
        polls = []
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            try:
                record = json.loads(line)
            except ValueError:
                LOGGER.warning("Skipping unreadable poll line %d in %s", number, path.name)
                continue
            at = _parse_stamp(record.get("time_utc")) if isinstance(record, dict) else None
            if at is None or hour_of(at) != hour.start:
                LOGGER.warning("Skipping invalid poll line %d in %s", number, path.name)
                continue
            polls.append({**record, "time_utc": at})
        return polls

    def build_hour(
        self, hour: SpoolHour, feed_kind: str
    ) -> tuple[HourManifest, bytes | None, bytes]:
        """Pack one spool hour and return its manifest, pack bytes and manifest bytes."""
        files = list(self._capture_files(hour.feed, hour))
        files.sort(key=lambda path: (capture_time(path.name), path.name))
        names = [path.name for path in files]
        sizes = [path.stat().st_size for path in files]

        def payloads() -> Iterator[bytes]:
            for path, size in zip(files, sizes, strict=True):
                data = path.read_bytes()
                match = CAPTURE_NAME.fullmatch(path.name)
                assert match is not None
                if len(data) != size or hashlib.sha256(data).hexdigest()[:12] != match[3]:
                    raise SpoolError(f"Spool capture differs from its name: {path.name}")
                yield data

        pack = None
        pack_bytes = None
        if files:
            out = io.BytesIO()
            pack = write_pack(payloads(), out, source_bytes=sum(sizes))
            pack_bytes = out.getvalue()
        captures = tuple(
            HourCapture(
                ordinal=index,
                captured_at_utc=cast(datetime, capture_time(name)),
                name=name,
                offset=entry.offset,
                byte_size=entry.byte_size,
                sha256=entry.sha256,
            )
            for index, (name, entry) in enumerate(
                zip(names, pack.captures if pack else (), strict=True), 1
            )
        )
        ordinal_of = {capture.name: capture.ordinal for capture in captures}
        rows: list[tuple[datetime, str, str, int | None, str | None, int | None]] = []
        claimed: set[str] = set()
        for record in self._polls(hour):
            status = record.get("status")
            name = record.get("name")
            http = record.get("http_status_code")
            error = record.get("error")
            count = record.get("entity_count")
            http = http if type(http) is int else None
            error = error if isinstance(error, str) else None
            count = count if type(count) is int else None
            if status == "stored":
                if not isinstance(name, str) or name not in ordinal_of or name in claimed:
                    status, name, error = "failed", None, "Capture missing from spool"
                else:
                    claimed.add(name)
            elif status in ("failed", "not_scheduled"):
                name = None
            else:
                continue
            rows.append((record["time_utc"], status, name or "", http, error, count))
        # A capture written just before a stop may lack its poll line.
        for capture in captures:
            if capture.name not in claimed:
                rows.append((capture.captured_at_utc, "stored", capture.name, None, None, None))
        rows.sort(key=lambda row: (row[0], row[1], row[2], row[3] or 0, row[4] or ""))
        polls = tuple(
            HourPoll(
                ordinal=index,
                time_utc=at,
                status=status,
                http_status_code=http,
                error=error,
                capture_ordinal=ordinal_of[name] if status == "stored" else None,
                entity_count=count,
            )
            for index, (at, status, name, http, error, count) in enumerate(rows, 1)
        )
        manifest = build_hour_manifest(
            provider_id=self.city,
            endpoint_key=hour.feed,
            feed_kind=feed_kind,
            utc_date=hour.day,
            utc_hour=hour.hour,
            polls=polls,
            captures=captures,
            pack=pack,
            sealed_by=SEALED_BY,
        )
        return manifest, pack_bytes, encode_hour_manifest(manifest)

    def ship_hour(
        self, storage: BronzeStorage, prefix: str, hour: SpoolHour, feed_kind: str
    ) -> HourManifest:
        """Store one hour's pack and manifest exactly, then mark the hour packed.

        Each create-only upload carries its SHA-256, which raw storage checks before it
        accepts the object, and an object already present is read back and compared. So
        no further read or existence check is needed before the marker is written.
        """
        manifest, pack_bytes, manifest_bytes = self.build_hour(hour, feed_kind)
        if decode_hour_manifest(manifest_bytes).content_sha256 != manifest.content_sha256:
            raise SpoolError("Encoded hour manifest differs from the spool")
        pack_key, manifest_key = hour_keys(self.city, hour.feed, hour.day, hour.hour)
        if pack_bytes is not None:
            _put_same(storage, prefix + pack_key, pack_bytes)
        _put_same(storage, prefix + manifest_key, manifest_bytes)
        write_atomic(
            self.marker_path(hour),
            json.dumps(
                {
                    "pack_key": pack_key if pack_bytes is not None else None,
                    "manifest_key": manifest_key,
                    "content_sha256": manifest.content_sha256,
                    "captures": [capture.name for capture in manifest.captures],
                },
                sort_keys=True,
            ).encode(),
        )
        return manifest

    def flush(
        self,
        storage: BronzeStorage,
        feed_kinds: Mapping[str, str],
        *,
        before: datetime,
        prefix: str = "",
    ) -> tuple[list[HourManifest], list[SpoolHour]]:
        """Ship every completed, unpacked hour; return shipped manifests and failed hours."""
        shipped: list[HourManifest] = []
        failed: list[SpoolHour] = []
        for hour in self.pending_hours(before):
            kind = feed_kinds.get(hour.feed)
            if kind is None:
                LOGGER.warning("Spool holds an undeclared feed %s; leaving it", hour.feed)
                continue
            try:
                shipped.append(self.ship_hour(storage, prefix, hour, kind))
            except Exception as error:
                failed.append(hour)
                # Storage exceptions can include request URLs or credentials.
                LOGGER.warning(
                    "Could not pack spool hour %s/%s %s (%s)",
                    self.city,
                    hour.feed,
                    hour.stem,
                    str(error)
                    if isinstance(error, SpoolError | ManifestInvalid)
                    else type(error).__name__,
                )
        return shipped, failed

    def used_bytes(self) -> int:
        base = self.root / self.city
        if not base.is_dir():
            return 0
        return sum(path.stat().st_size for path in base.rglob("*") if path.is_file())

    def _hour_files(self, hour: SpoolHour) -> list[Path]:
        files = list(self._capture_files(hour.feed, hour))
        polls = self.feed_dir(hour.feed) / "polls" / f"{hour.stem}.jsonl"
        return [*files, *([polls] if polls.exists() else [])]

    def prune(self, storage: BronzeStorage, *, now: datetime, prefix: str = "") -> tuple[int, int]:
        """Remove hours verified in raw storage, oldest first, while too old or over quota.

        An hour is too old when it starts before the newest ``max_packed_hours``
        UTC hours. Returns (bytes freed, bytes still above the quota). Unpacked
        hours, the current hour and the previous hour are never removed.
        """
        used = self.used_bytes()
        current = hour_of(now)
        age_cutoff = (
            current - timedelta(hours=self.max_packed_hours - 1)
            if self.max_packed_hours is not None
            else None
        )
        if used <= self.max_bytes and age_cutoff is None:
            return 0, 0
        keep_from = current - timedelta(hours=1)
        freed = 0
        candidates = sorted(
            (
                hour
                for feed in self.feeds()
                for hour in self.hours(feed)
                if hour.start < keep_from and self.marker_path(hour).exists()
            ),
            key=lambda hour: hour.oldest_first,
        )
        for hour in candidates:
            too_old = age_cutoff is not None and hour.start < age_cutoff
            # Oldest first: once an hour is young enough, every later one is too.
            if not too_old and used - freed <= self.max_bytes:
                break
            try:
                marker = json.loads(self.marker_path(hour).read_text(encoding="utf-8"))
                names = sorted(path.name for path in self._capture_files(hour.feed, hour))
                if not isinstance(marker, dict) or sorted(marker.get("captures", [])) != names:
                    LOGGER.warning("Spool hour %s %s changed after packing", hour.feed, hour.stem)
                    continue
                pack_key, manifest_key = marker.get("pack_key"), marker.get("manifest_key")
                if (
                    not isinstance(manifest_key, str)
                    or not storage.exists(prefix + manifest_key)
                    or (
                        names
                        and (not isinstance(pack_key, str) or not storage.exists(prefix + pack_key))
                    )
                ):
                    LOGGER.warning("Spool hour %s %s is not in raw storage", hour.feed, hour.stem)
                    continue
            except Exception as error:
                LOGGER.warning(
                    "Could not verify spool hour %s %s (%s)",
                    hour.feed,
                    hour.stem,
                    type(error).__name__,
                )
                continue
            for path in self._hour_files(hour):
                size = path.stat().st_size
                path.unlink(missing_ok=True)
                freed += size
            marker_path = self.marker_path(hour)
            freed += marker_path.stat().st_size
            marker_path.unlink(missing_ok=True)
            day_dir = self.feed_dir(hour.feed) / f"captured_at_utc={hour.day}"
            if day_dir.is_dir() and not any(day_dir.iterdir()):
                day_dir.rmdir()
        over = max(0, used - freed - self.max_bytes)
        if over:
            LOGGER.error(
                "Raw spool for %s is %d bytes over its quota; only unpacked or recent hours remain",
                self.city,
                over,
            )
        return freed, over


def _put_same(storage: BronzeStorage, key: str, data: bytes) -> None:
    """Create ``key`` once; an existing object must hold exactly these bytes.

    Returning means raw storage holds exactly ``data`` at ``key``: a new object was
    accepted against its SHA-256 checksum, or the existing one was read and matched.
    """
    digest = hashlib.sha256(data).hexdigest()
    try:
        storage.put_bytes_if_absent(data, key, sha256_hex=digest)
    except ObjectAlreadyExists:
        if hashlib.sha256(storage.read_bytes(key)).hexdigest() != digest:
            raise SpoolError(f"A different object already exists at {key}") from None


def feed_kinds(manifest: Any) -> dict[str, str]:
    """Archive feed name to feed kind for every enabled spooled feed."""
    from transit_ops.raw_capture import STATIC, archive_feed

    return {
        archive_feed(feed): feed.feed_kind.value
        for feed in manifest.feeds.values()
        if feed.is_enabled and feed.feed_kind not in STATIC
    }


def main(argv: list[str] | None = None) -> int:
    from transit_ops.clean_day_inputs import declaration_for
    from transit_ops.ingestion.common import project_root
    from transit_ops.ingestion.storage import BronzeStorageScope
    from transit_ops.settings import Settings

    parser = argparse.ArgumentParser(
        prog="pack-raw-spool", description="Pack completed spool hours into raw storage."
    )
    parser.add_argument("city")
    parser.add_argument("--spool-dir", type=Path, required=True)
    parser.add_argument("--provider-dir", type=Path)
    add_retention_arguments(parser)
    parser.add_argument(
        "--include-current-hour",
        action="store_true",
        help=(
            "Also pack the hour in progress. Only with the capture worker stopped, and do "
            "not restart it in the same UTC hour: captures added to a packed hour are not shipped"
        ),
    )
    args = parser.parse_args(argv)
    retention = retention_from_args(parser, args)
    logging.basicConfig(level=logging.INFO)
    try:
        manifest = declaration_for(args.city, directory=args.provider_dir)
        spool = retention.open(args.spool_dir, args.city)
        settings = Settings(_env_file=None)  # type: ignore[call-arg]
        now = datetime.now(UTC)
        before = hour_of(now) + timedelta(hours=1) if args.include_current_hour else now
        with closing(BronzeStorageScope(settings, project_root=project_root())) as scope:
            storage = scope.resolve(settings.BRONZE_STORAGE_BACKEND)
            shipped, failed = spool.flush(storage, feed_kinds(manifest), before=before)
            spool.prune(storage, now=now)
    except Exception as error:
        LOGGER.error("Spool packing stopped (%s)", type(error).__name__)
        return 1
    LOGGER.info("Packed %d spool hours; %d failed", len(shipped), len(failed))
    return int(bool(failed))


if __name__ == "__main__":
    raise SystemExit(main())
