"""Capture one declared city's raw feeds without a database."""

from __future__ import annotations

import argparse
import json
import logging
import math
import os
import re
import signal
import ssl
import time
import zlib
from collections import deque
from collections.abc import Callable
from contextlib import closing
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from email.utils import parsedate_to_datetime
from hashlib import sha256
from http.client import HTTPException
from io import BytesIO
from pathlib import Path
from threading import Event
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from zipfile import BadZipFile, ZipFile
from zoneinfo import ZoneInfo

from google.protobuf.message import DecodeError  # type: ignore[import-untyped]
from google.transit.gtfs_realtime_pb2 import FeedMessage

from transit_ops.clean_day_inputs import declaration_for
from transit_ops.core.models import CaptureDownloadLimit, FeedKind
from transit_ops.ingestion.common import (
    build_gis_object_storage_path,
    build_i3_object_storage_path,
    build_realtime_object_storage_path,
    build_request_details,
    build_service_alerts_object_storage_path,
    build_static_object_storage_path,
    project_root,
)
from transit_ops.ingestion.storage import BronzeStorage, BronzeStorageScope, ObjectAlreadyExists
from transit_ops.providers.declaration import Declaration, FeedDeclaration, QuietHours
from transit_ops.raw_spool import (
    RawSpool,
    add_retention_arguments,
    hour_of,
    retention_from_args,
)
from transit_ops.settings import Settings

LOGGER = logging.getLogger(__name__)
STATIC = {FeedKind.STATIC_SCHEDULE, FeedKind.GIS_STATIC}
# One declared schedule export reached 69 MB; the live schedule reader accepts 128 MB.
MAX_STATIC_BYTES = 128 * 1024 * 1024
MAX_REALTIME_BYTES = 8 * 1024 * 1024
# A daemon keeps every download short so realtime polls are not held up; a
# one-time schedule check may wait for a large archive.
DOWNLOAD_SECONDS = 20
PATIENT_DOWNLOAD_SECONDS = 180
_DAY_PARTITION = re.compile(r"\d{4}-\d{2}-\d{2}/")
# One 429 never pauses a feed group for a provider's whole quota window: a daily
# budget would otherwise black out capture for a day. Retry-After is honoured
# inside [DEFAULT_429_BACKOFF_SECONDS, max_429_backoff_seconds].
DEFAULT_429_BACKOFF_SECONDS = 60
MAX_429_BACKOFF_SECONDS = 300
# A failing live source is asked again at least this often, so capture resumes within
# minutes of the source coming back. Schedules keep their hourly ceiling.
# Keep aligned with SOURCE_RETRY_MS (330_000 ms) in apps/data-proxy/scripts/probe-v2.mjs,
# SOURCE_RETRY_S (330 s) in apps/web/src/lib/live/feedHealth.ts, and the heartbeat age
# limit (LIVE_BACKOFF_SECONDS + 120 s) in apps/db/src/transit_ops/live/playback.py.
# Arithmetic: 150 s ceiling + up to 120 s of serial timeouts across a city's realtime
# feeds (DOWNLOAD_SECONDS = 20 s, 5 s socket timeout: up to five realtime feeds plus the
# retry before the heartbeat is written, or four slow-drip feeds at 25 s) + 20 s publisher
# re-check + 5 s edge cache = 295 to 300 s, leaving >= 30 s margin under 330 s.
LIVE_BACKOFF_SECONDS = 150
REMOTE_HEARTBEAT_SECONDS = 900
FLUSH_RETRY_SECONDS = 60
HEARTBEAT_ROOT = "heartbeats/v1"
# Whose side a failed poll is on, as the local heartbeat records it. The source
# answered in full but the file is not a readable feed; the source did not
# deliver a complete file; or the failure is on this side.
SOURCE_UNREADABLE = "source_unreadable"
SOURCE_UNREACHABLE = "source_unreachable"
CAPTURE_FAILED = "capture"


class Environment:
    @staticmethod
    def env_value(name: str | None) -> str | None:
        return os.environ.get(name) if name else None


class CaptureError(Exception):
    """A failure described without any request data."""


class SourceUnreadable(CaptureError):
    """The source answered in full, but the file is not a readable feed."""


class SourceUnreachable(CaptureError):
    """The source did not deliver a complete file: a 5xx/408 response, timeout or lost socket."""


class CaptureHTTPError(CaptureError):
    def __init__(self, status: int, retry_after: float | None = None) -> None:
        super().__init__(f"HTTP {status}")
        self.status = status
        self.retry_after = retry_after


def parse_retry_after(value: str | None, now: datetime) -> float | None:
    """Seconds named by a Retry-After header: delta-seconds or an HTTP-date."""
    if value is None:
        return None
    value = value.strip()
    if not value or len(value) > 64 or not value.isascii():
        return None
    if value.isdecimal():
        return float(int(value)) if len(value) <= 10 else None
    try:
        moment = parsedate_to_datetime(value)
    except (TypeError, ValueError, IndexError, OverflowError):
        return None
    if moment.utcoffset() is None:
        moment = moment.replace(tzinfo=UTC)
    return max(0.0, float((moment - now).total_seconds()))


def backoff_after_429(
    retry_after: float | None,
    consecutive: int,
    *,
    default: float = DEFAULT_429_BACKOFF_SECONDS,
    cap: float = MAX_429_BACKOFF_SECONDS,
) -> float:
    """Clamp a server's Retry-After, or back off exponentially without one."""
    cap = max(default, cap)
    if retry_after is not None:
        return min(cap, max(default, retry_after))
    return min(cap, default * 2.0 ** max(0, consecutive - 1))


def failure_kind(error: BaseException) -> str:
    """Whose side a failed poll is on: the source's file, the source's server, or this side."""
    if isinstance(error, SourceUnreadable):
        return SOURCE_UNREADABLE
    if isinstance(error, CaptureHTTPError):
        return (
            SOURCE_UNREACHABLE
            if error.status == 408 or 500 <= error.status < 600
            else CAPTURE_FAILED
        )
    if isinstance(error, SourceUnreachable):
        return SOURCE_UNREACHABLE
    return CAPTURE_FAILED


def archive_feed(feed: FeedDeclaration) -> str:
    """The raw storage folder a feed's captures are written under: its endpoint key."""
    return feed.endpoint_key


FAMILY_KINDS: dict[str, frozenset[FeedKind]] = {
    "schedule": frozenset({FeedKind.STATIC_SCHEDULE}),
    "geometry": frozenset({FeedKind.GIS_STATIC}),
    "trip_updates": frozenset({FeedKind.TRIP_UPDATES}),
    "vehicle_positions": frozenset({FeedKind.VEHICLE_POSITIONS}),
    "alerts": frozenset({FeedKind.I3_ALERTS, FeedKind.SERVICE_ALERTS}),
}


def family_endpoints(manifest: Declaration, family: str) -> frozenset[str]:
    """Every endpoint of one declared family."""
    found = frozenset(
        key
        for key, feed in manifest.endpoints.items()
        if feed.feed_kind in FAMILY_KINDS[family]
    )
    if not found:
        raise CaptureError("No enabled capture feed in this family")
    return found


def parse_hour_window(value: str) -> tuple[int, int]:
    """START..END local hours, each 0 to 23, both included."""
    match = re.fullmatch(r"(\d{1,2})\.\.(\d{1,2})", value)
    if match is None or not all(0 <= int(part) <= 23 for part in match.groups()):
        raise argparse.ArgumentTypeError("use START..END hours from 00 to 23, such as 00..04")
    return int(match[1]), int(match[2])


def in_local_hour_window(window: tuple[int, int], zone: ZoneInfo, at: datetime) -> bool:
    """Whether the local hour at ``at`` lies in the inclusive window, which may wrap."""
    start, end = window
    hour = at.astimezone(zone).hour
    return start <= hour <= end if start <= end else hour >= start or hour <= end


def _utc_now() -> datetime:
    return datetime.now(UTC)


def in_quiet_hours(quiet: QuietHours, zone: ZoneInfo, at: datetime) -> bool:
    """Whether ``at`` falls in the daily local window, which may wrap past midnight."""
    local = at.astimezone(zone).time().replace(tzinfo=None)
    start, end = quiet.start_time, quiet.end_time
    if start < end:
        return start <= local < end
    return local >= start or local < end


def quiet_hours_start(quiet: QuietHours, zone: ZoneInfo, at: datetime) -> datetime:
    """The latest UTC instant at or before ``at`` at which local time reached the window start."""
    local = at.astimezone(zone)
    moment = at.astimezone(UTC)
    candidates = [
        datetime.combine(local.date() + timedelta(days=offset), quiet.start_time, tzinfo=zone)
        .replace(fold=fold)
        .astimezone(UTC)
        for offset in (-2, -1, 0, 1)
        for fold in (0, 1)
    ]
    return max(candidate for candidate in candidates if candidate <= moment)


def quiet_hours_end(quiet: QuietHours, zone: ZoneInfo, at: datetime) -> datetime:
    """The next UTC instant after ``at`` at which local time reaches the window end."""
    local = at.astimezone(zone)
    moment = at.astimezone(UTC)
    # On a fall-back night the end time occurs twice (fold 0 then fold 1); on a
    # spring-forward night it may not exist and maps past the gap. The earliest
    # occurrence after ``at`` is the end of the current window.
    candidates = [
        datetime.combine(local.date() + timedelta(days=offset), quiet.end_time, tzinfo=zone)
        .replace(fold=fold)
        .astimezone(UTC)
        for offset in (-1, 0, 1, 2)
        for fold in (0, 1)
    ]
    return min(candidate for candidate in candidates if candidate > moment)


def quiet_hours_window(
    quiet: QuietHours, zone: ZoneInfo, at: datetime, *, grace_seconds: float = 0
) -> tuple[datetime, datetime] | None:
    """The quiet-hours window ``(start_utc, end_utc)`` active at ``at``.

    Includes up to ``grace_seconds`` past the window end so feeds waiting on
    their first post-pause capture stay marked paused rather than late.
    """
    if in_quiet_hours(quiet, zone, at):
        return quiet_hours_start(quiet, zone, at), quiet_hours_end(quiet, zone, at)
    if grace_seconds <= 0:
        return None
    local = at.astimezone(zone)
    moment = at.astimezone(UTC)
    candidates = [
        datetime.combine(local.date() + timedelta(days=offset), quiet.end_time, tzinfo=zone)
        .replace(fold=fold)
        .astimezone(UTC)
        for offset in (-2, -1, 0, 1)
        for fold in (0, 1)
    ]
    end = max(candidate for candidate in candidates if candidate <= moment)
    if (moment - end).total_seconds() >= grace_seconds:
        return None
    return quiet_hours_start(quiet, zone, end - timedelta(seconds=1)), end


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args: object, **kwargs: object) -> None:
        return None


def _write_json(
    path: Path, document: object, *, durable: bool = False, mode: int | None = None
) -> None:
    pending = path.with_suffix(".tmp")
    with pending.open("w", encoding="utf-8") as handle:
        json.dump(document, handle, allow_nan=False)
        if durable:
            handle.flush()
            os.fsync(handle.fileno())
    if mode is not None and os.name != "nt":
        os.chmod(pending, mode)
    pending.replace(path)


def _source(feed: FeedDeclaration) -> str:
    source = Environment.env_value(feed.url_env) or (str(feed.url) if feed.url else "")
    url = urlsplit(source)
    loopback = url.scheme == "http" and url.hostname in {"127.0.0.1", "::1", "localhost"}
    declared_http = url.scheme == "http" and feed.allow_http
    if (
        not url.hostname
        or url.username is not None
        or not (url.scheme == "https" or loopback or declared_http)
    ):
        raise CaptureError("Feed URL must use HTTPS, local loopback HTTP, or declared HTTP")
    return source


class DownloadBudget:
    """Reserve a rolling-window slot before every HTTP attempt, across worker restarts."""

    def __init__(self, limit: CaptureDownloadLimit | None, path: Path | None, now: float) -> None:
        self.limit = limit
        self.path = path
        self.attempts: deque[float] = deque()
        if path is not None and limit is not None:
            try:
                saved = json.loads(path.read_text(encoding="utf-8"))
            except FileNotFoundError:
                return
            if (
                not isinstance(saved, list)
                or any(
                    not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0
                    for value in saved
                )
                or saved != sorted(saved)
            ):
                raise CaptureError("Invalid capture rate state")
            # A reboot can reset the monotonic clock. Retain every prior
            # reservation for a full window when the clock moved backwards.
            self.attempts.extend([now] * len(saved) if saved and saved[-1] > now else saved)

    def wait(self, now: float) -> float:
        if self.limit is None:
            return 0
        while self.attempts and now - self.attempts[0] >= self.limit.window_seconds:
            self.attempts.popleft()
        if len(self.attempts) < self.limit.requests:
            return 0
        return self.attempts[-self.limit.requests] + self.limit.window_seconds - now

    def reserve(self, now: float) -> None:
        if self.limit is None:
            return
        self.attempts.append(now)
        if self.path is not None:
            _write_json(self.path, list(self.attempts), durable=True)


@dataclass
class FeedPoll:
    feed: FeedDeclaration
    due: float
    failures: int = 0
    backoff_streak: int = 0
    rate_limited: int = 0
    status: str = "active"
    attempted_at: str | None = None
    captured_at: str | None = None
    key: str | None = None
    sha256: str | None = None
    content_sha256: str | None = None
    error: str | None = None
    failure: str | None = None
    etag: str | None = None
    last_modified: str | None = None


@dataclass(frozen=True, slots=True)
class _FetchResult:
    data: bytes | None
    etag: str | None = None
    last_modified: str | None = None


def _request(
    feed: FeedDeclaration,
    source: str,
    now: datetime,
    stop: Event,
    clock: Callable[[], float],
    *,
    limited: bool,
    patient: bool = False,
    etag: str | None = None,
    last_modified: str | None = None,
) -> _FetchResult:
    details = build_request_details(
        source_url=source, auth=feed.auth, settings=Environment(), now=now
    )
    headers = {"User-Agent": "transit-ops", **details.request_headers}
    if feed.feed_kind in STATIC:
        if etag:
            headers["If-None-Match"] = etag
        if last_modified:
            headers["If-Modified-Since"] = last_modified
    else:
        headers["Accept"] = (
            "application/json"
            if feed.feed_kind == FeedKind.I3_ALERTS
            else "application/x-protobuf, application/octet-stream;q=0.9, */*;q=0.1"
        )
    request = Request(details.request_url, headers=headers)
    # Keyed requests never forward credentials to a redirect destination.
    allow_redirect = feed.auth is None and not limited
    opener = build_opener() if allow_redirect else build_opener(NoRedirect())
    max_size = MAX_STATIC_BYTES if feed.feed_kind in STATIC else MAX_REALTIME_BYTES
    end = clock() + (PATIENT_DOWNLOAD_SECONDS if patient else DOWNLOAD_SECONDS)
    data = BytesIO()
    try:
        with opener.open(request, timeout=30 if patient else 5) as response:
            response_etag = response.headers.get("ETag")
            response_modified = response.headers.get("Last-Modified")
            while block := response.read1(128 * 1024):
                if stop.is_set():
                    # This worker was told to stop: not the source's failure.
                    raise CaptureError("Download interrupted or timed out")
                if clock() >= end:
                    raise SourceUnreachable("Download interrupted or timed out")
                if data.tell() + len(block) > max_size:
                    raise SourceUnreachable("Download exceeds size limit")
                data.write(block)
    except HTTPError as error:
        with error:
            if error.code == 304 and feed.feed_kind in STATIC:
                return _FetchResult(
                    None,
                    error.headers.get("ETag") or etag,
                    error.headers.get("Last-Modified") or last_modified,
                )
            raise CaptureHTTPError(
                error.code, parse_retry_after(error.headers.get("Retry-After"), now)
            ) from None
    except (URLError, HTTPException, TimeoutError, ConnectionError, ssl.SSLError) as error:
        # Only the class name: the message can carry the request URL.
        raise SourceUnreachable(type(error).__name__) from None
    if not data.tell():
        raise SourceUnreachable("Empty download")
    return _FetchResult(data.getvalue(), response_etag, response_modified)


def capture_fresh_for_seconds(feed: FeedDeclaration) -> int:
    interval = feed.interval_seconds
    return interval * 3 // 2 if feed.feed_kind in STATIC else max(60, interval * 3)


def selected_feeds(
    manifest: Declaration, endpoints: frozenset[str] | None
) -> list[FeedDeclaration]:
    """The declared feeds this run will poll."""
    return [
        feed
        for key, feed in manifest.endpoints.items()
        if endpoints is None or key in endpoints
    ]


def rate_state_path(path: Path | None, group: str) -> Path | None:
    """The provider-wide budget keeps ``path``; a named group gets a sibling file."""
    if path is None or not group:
        return path
    return path.with_name(f"{path.stem}.{group}{path.suffix}")


def uses_download_budget(manifest: Declaration, feeds: list[FeedDeclaration]) -> bool:
    """Whether these feeds draw on an authenticated download budget.

    A public static archive needs no key, so a schedule-only check neither requires
    a rate-state file nor reserves an API download slot that the capture daemon
    owns. Any authenticated feed, or a live feed, keeps the strict budget.
    """
    return any(
        manifest.download_limit_for(feed) is not None
        and (feed.auth is not None or feed.feed_kind not in STATIC)
        for feed in feeds
    )


def count_json_alerts(data: bytes) -> int:
    try:
        payload = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise SourceUnreadable("Invalid JSON alerts payload") from error
    if isinstance(payload, list):
        return len(payload)
    if isinstance(payload, dict):
        for field in ("alerts", "messages", "data", "items", "results"):
            value = payload.get(field)
            if isinstance(value, list):
                return len(value)
        return 0
    raise SourceUnreadable("JSON alerts payload must be an object or array")


def _artifact(
    city: str, feed: FeedDeclaration, source: str, now: datetime, data: bytes
) -> tuple[str, str, int]:
    digest = sha256(data).hexdigest()
    endpoint = feed.endpoint_key
    if feed.feed_kind in STATIC:
        with ZipFile(BytesIO(data)) as archive:
            members = len(archive.infolist())
        build_key = (
            build_static_object_storage_path
            if feed.feed_kind == FeedKind.STATIC_SCHEDULE
            else build_gis_object_storage_path
        )
        # Remove query credentials before deriving the legacy filename.
        return (
            build_key(city, endpoint, now, urlsplit(source).path or "download.zip", digest),
            digest,
            members,
        )
    if feed.feed_kind == FeedKind.I3_ALERTS:
        count = count_json_alerts(data)
        return (
            build_i3_object_storage_path(
                provider_id=city,
                captured_at_utc=now,
                checksum_sha256=digest,
                endpoint_key=endpoint,
            ),
            digest,
            count,
        )
    try:
        message = FeedMessage.FromString(data)
    except DecodeError:
        raise SourceUnreadable("DecodeError") from None
    if not message.IsInitialized():
        raise SourceUnreadable("Incomplete GTFS-Realtime message")
    if feed.feed_kind == FeedKind.SERVICE_ALERTS:
        key = build_service_alerts_object_storage_path(
            provider_id=city, captured_at_utc=now, checksum_sha256=digest, endpoint_key=endpoint
        )
    else:
        key = build_realtime_object_storage_path(city, endpoint, now, digest)
    return key, digest, len(message.entity)


def _static_content_digest(data: bytes) -> str:
    """A digest of a static archive's member names and uncompressed bytes.

    Some publishers rebuild the same archive on every request: the CSV files are
    identical, but each entry carries a new timestamp, so the raw bytes differ.
    This digest ignores entry timestamps, ordering, compression and other ZIP
    metadata. Bytes that are not a readable ZIP fall back to their raw digest, so
    a real change is never hidden.
    """
    entries = []
    try:
        with ZipFile(BytesIO(data)) as archive:
            for info in archive.infolist():
                if info.is_dir():
                    continue
                member = sha256()
                with archive.open(info) as stream:
                    while chunk := stream.read(1 << 20):
                        member.update(chunk)
                entries.append((info.filename, member.hexdigest()))
    except (
        BadZipFile,
        OSError,
        EOFError,
        RuntimeError,
        ValueError,
        NotImplementedError,
        zlib.error,
    ):
        return sha256(data).hexdigest()
    content = sha256(b"static-zip-content/1\n")
    for name, digest in sorted(entries):
        content.update(f"{name}\0{digest}\n".encode())
    return content.hexdigest()


def _already_stored(
    storage: BronzeStorage, key: str, digest_hex: str, content_hex: str | None = None
) -> bool:
    """Whether the newest stored capture of this static feed has the same content.

    The newest key names its raw digest. When that differs and ``content_hex`` is
    given, the newest capture is read once and compared by its content digest.
    """
    prefix, separator, _ = key.partition("ingested_at_utc=")
    if not separator:
        return False
    base = prefix + separator
    days: list[tuple[date, str]] = []
    for child in storage.list_prefixes(base):
        suffix = child.removeprefix(base)
        if _DAY_PARTITION.fullmatch(suffix):
            try:
                days.append((date.fromisoformat(suffix[:-1]), child))
            except ValueError:
                continue
    digest = digest_hex[:12]
    for _, child in sorted(days, reverse=True):
        newest = max(storage.list_keys(child), default=None)
        if newest is not None:
            if f"__{digest}__" in newest.rsplit("/", 1)[-1]:
                return True
            if content_hex is None:
                return False
            try:
                stored = storage.read_bytes(newest)
            except Exception as error:
                # Storing a duplicate is safer than missing a new edition.
                LOGGER.warning(
                    "Could not read the newest stored capture to compare content (%s)",
                    type(error).__name__,
                )
                return False
            return _static_content_digest(stored) == content_hex
    return False


def _load_static_state(path: Path | None) -> dict[str, dict[str, str]]:
    if path is None:
        return {}
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(document, dict):
        return {}
    feeds = document.get("feeds")
    if not isinstance(feeds, dict):
        return {}
    result: dict[str, dict[str, str]] = {}
    for endpoint, entry in feeds.items():
        if isinstance(endpoint, str) and isinstance(entry, dict):
            result[endpoint] = {
                k: v for k, v in entry.items() if isinstance(k, str) and isinstance(v, str)
            }
    return result


class CaptureRunner:
    def __init__(
        self,
        manifest: Declaration,
        storage: BronzeStorage | None,
        *,
        rate_state: Path | None = None,
        heartbeat: Path | None = None,
        static_state: Path | None = None,
        clock: Callable[[], float] = time.monotonic,
        wall: Callable[[], datetime] = lambda: datetime.now(UTC),
        endpoints: frozenset[str] | None = None,
        once: bool = False,
        metered: bool = True,
        spool: RawSpool | None = None,
        dual_write: bool = False,
        remote_heartbeat_seconds: int = REMOTE_HEARTBEAT_SECONDS,
        max_429_backoff_seconds: float = MAX_429_BACKOFF_SECONDS,
    ) -> None:
        """Poll the enabled feeds, or only ``endpoints``.

        ``once`` checks each feed one time and returns, for a timer. A static
        feed whose content matches its newest stored capture is never stored
        again, by a timer or the daemon, so each published edition stays one
        object and repeated downloads cannot push editions in force out of the
        schedule lookback.

        ``metered`` reserves provider download slots. Keyless static checks turn
        it off so a timer does not need the daemon's rate-state file.

        ``spool`` keeps realtime captures on local disk and ships each completed
        UTC hour as one pack; ``dual_write`` also keeps the per-poll objects while
        the two layouts are compared. Static files are always stored directly.
        """
        self.city = manifest.id
        self.storage = storage
        self.once = once
        self.clock = clock
        self.wall = wall
        self.heartbeat = heartbeat
        self.static_state = static_state
        self.stop = Event()
        self.paused_until: dict[str, float] = {}
        self.spool = spool if storage is not None and not once else None
        self.dual_write = dual_write
        self.remote_heartbeat_seconds = remote_heartbeat_seconds
        self.max_429_backoff_seconds = max_429_backoff_seconds
        self.quiet = manifest.quiet_hours
        self.zone = ZoneInfo(manifest.timezone)
        self._flushed_hour: datetime | None = None
        self._next_flush = -math.inf
        self._next_remote_heartbeat = -math.inf
        now = clock()
        wall_seconds = wall().timestamp()
        enabled = set(manifest.endpoints)
        if endpoints is not None and not endpoints <= enabled:
            raise CaptureError("Unknown or disabled capture feed")
        saved_static = _load_static_state(static_state) if storage is not None else {}
        # Entries of feeds this run does not check are written back unchanged.
        self._saved_static = saved_static
        self.polls = []
        for key, feed in manifest.endpoints.items():
            if key not in enabled or (endpoints is not None and key not in endpoints):
                continue
            cached = saved_static.get(key, {}) if feed.feed_kind in STATIC else {}
            self.polls.append(
                FeedPoll(
                    feed,
                    now
                    + (
                        (feed.phase_seconds - wall_seconds) % feed.interval_seconds
                        if storage is not None
                        and feed.phase_seconds is not None
                        and not once
                        else 0
                    ),
                    key=cached.get("key"),
                    sha256=cached.get("sha256"),
                    content_sha256=cached.get("content_sha256"),
                    etag=cached.get("etag"),
                    last_modified=cached.get("last_modified"),
                )
            )
        if not self.polls:
            raise CaptureError("No enabled capture feeds")
        self.feed_kinds = {
            archive_feed(poll.feed): poll.feed.feed_kind.value
            for poll in self.polls
            if poll.feed.feed_kind not in STATIC
        }
        groups = {poll.feed.rate_limit_group or "" for poll in self.polls}
        self.budgets = {
            group: DownloadBudget(
                (
                    manifest.rate_limit_groups[group]
                    if group
                    else manifest.capture_download_limit
                )
                if metered
                else None,
                rate_state_path(rate_state, group),
                now,
            )
            for group in sorted(groups)
        }

    @property
    def budget(self) -> DownloadBudget:
        """The provider-wide budget (feeds without a named group)."""
        return self.budgets.get("") or DownloadBudget(None, None, self.clock())

    def _save_static_state(self) -> None:
        if self.static_state is None:
            return
        checked = {item.feed.endpoint_key for item in self.polls}
        feeds: dict[str, dict[str, str]] = {
            key: entry for key, entry in self._saved_static.items() if key not in checked
        }
        for item in self.polls:
            if item.feed.feed_kind not in STATIC:
                continue
            entry: dict[str, str] = {}
            if item.etag:
                entry["etag"] = item.etag
            if item.last_modified:
                entry["last_modified"] = item.last_modified
            if item.sha256:
                entry["sha256"] = item.sha256
            if item.content_sha256:
                entry["content_sha256"] = item.content_sha256
            if item.key:
                entry["key"] = item.key
            if entry:
                feeds[item.feed.endpoint_key] = entry
        _write_json(self.static_state, {"provider": self.city, "feeds": feeds}, durable=True)

    def _ready_at(self, poll: FeedPoll, current: float) -> float:
        group = poll.feed.rate_limit_group or ""
        return max(
            poll.due,
            self.paused_until.get(group, 0.0),
            current + self.budgets[group].wait(current),
        )

    def _spooled(self, feed: FeedDeclaration) -> RawSpool | None:
        return self.spool if feed.feed_kind not in STATIC else None

    def _record(self, feed: FeedDeclaration, at: datetime, status: str, **details: Any) -> None:
        spool = self._spooled(feed)
        if spool is None:
            return
        try:
            spool.record_poll(archive_feed(feed), at, status, **details)
        except OSError as error:
            LOGGER.warning(
                "Could not record %s/%s poll (%s)",
                self.city,
                feed.endpoint_key,
                type(error).__name__,
            )

    def maintain(self, *, final: bool = False) -> None:
        """Ship completed spool hours, prune the spool, and refresh the remote heartbeat."""
        if self.spool is None or self.storage is None:
            return
        current = self.clock()
        now = self.wall()
        hour = hour_of(now)
        if final or (
            current >= self._next_flush
            and (self._flushed_hour is None or hour > self._flushed_hour)
        ):
            _, failed = self.spool.flush(self.storage, self.feed_kinds, before=now)
            if failed:
                self._next_flush = current + FLUSH_RETRY_SECONDS
            else:
                self._flushed_hour = hour
            try:
                self.spool.prune(self.storage, now=now)
            except OSError as error:
                LOGGER.warning("Could not prune the raw spool (%s)", type(error).__name__)
        if final or current >= self._next_remote_heartbeat:
            self._next_remote_heartbeat = current + self.remote_heartbeat_seconds
            try:
                self.storage.put_overwrite(
                    f"{HEARTBEAT_ROOT}/{self.city}.json",
                    json.dumps(self.remote_heartbeat(now), sort_keys=True).encode(),
                )
            except Exception as error:
                LOGGER.warning("Could not store the capture heartbeat (%s)", type(error).__name__)

    def remote_heartbeat(self, now: datetime) -> dict[str, object]:
        def utc(value: str | None) -> str | None:
            if value is None:
                return None
            return datetime.fromisoformat(value).astimezone(UTC).isoformat()

        def spool_hour(value: str | None) -> str | None:
            if value is None:
                return None
            return hour_of(datetime.fromisoformat(value)).isoformat()

        return {
            "provider": self.city,
            "updated_at_utc": now.astimezone(UTC).isoformat(),
            "heartbeat_seconds": self.remote_heartbeat_seconds,
            "spool_hour_utc": hour_of(now).isoformat(),
            "feeds": {
                item.feed.endpoint_key: {
                    "archive_feed": archive_feed(item.feed),
                    "last_poll_at_utc": utc(item.attempted_at),
                    "last_capture_at_utc": utc(item.captured_at),
                    "status": item.status,
                    # Whose side the last failure was on, and its request-free message.
                    "failure": item.failure,
                    "error": item.error,
                    "spool_hour_utc": spool_hour(item.captured_at)
                    if self._spooled(item.feed) is not None
                    else None,
                    "fresh_for_seconds": capture_fresh_for_seconds(item.feed),
                }
                for item in self.polls
            },
        }

    def _write_heartbeat(self) -> None:
        if self.heartbeat is None:
            return
        _write_json(
            self.heartbeat,
            {
                "provider": self.city,
                "updated_at": self.wall().isoformat(),
                "feeds": {
                    item.feed.endpoint_key: {
                        "attempted_at": item.attempted_at,
                        "captured_at": item.captured_at,
                        "key": item.key,
                        "sha256": item.sha256,
                        "error": item.error,
                        "failure": item.failure,
                        "status": item.status,
                        "fresh_for_seconds": capture_fresh_for_seconds(item.feed),
                    }
                    for item in self.polls
                },
            },
            mode=0o644,
        )

    def _skip_quiet(self, poll: FeedPoll, current: float, now: datetime) -> None:
        """Record a deliberate pause and wake at the window end or the next UTC hour."""
        assert self.quiet is not None
        feed = poll.feed
        poll.attempted_at = now.isoformat()
        poll.status = "not_scheduled"
        poll.error = poll.failure = None
        poll.failures = poll.backoff_streak = poll.rate_limited = 0
        self._record(feed, now, "not_scheduled")
        end = quiet_hours_end(self.quiet, self.zone, now)
        wake = min(end, hour_of(now) + timedelta(hours=1))
        if wake == end and feed.phase_seconds is not None:
            # Resume on the declared phase once the window is over.
            interval = feed.interval_seconds
            wake += timedelta(seconds=(feed.phase_seconds - wake.timestamp()) % interval)
        poll.due = current + max(1.0, (wake - now).total_seconds())
        self._write_heartbeat()

    def step(self) -> float:
        """Process the next due feed, or return the time until it may be fetched."""
        self.maintain()
        pending = [
            poll
            for poll in self.polls
            if (self.storage is not None and not self.once) or not poll.attempted_at
        ]
        if not pending:
            return math.inf
        current = self.clock()
        poll = min(pending, key=lambda item: self._ready_at(item, current))
        wait = self._ready_at(poll, current) - current
        if wait > 0 or self.stop.is_set():
            if self.spool is not None and self._next_remote_heartbeat > current:
                # A long quiet-hour pause still refreshes the remote heartbeat.
                wait = min(wait, self._next_remote_heartbeat - current)
            return wait
        feed = poll.feed
        group = feed.rate_limit_group or ""
        budget = self.budgets[group]
        now = self.wall()
        quiet = self.quiet is not None and feed.feed_kind not in STATIC and (
            in_quiet_hours(self.quiet, self.zone, now)
        )
        if quiet and self.quiet is not None and self.quiet.interval_seconds is None:
            self._skip_quiet(poll, current, now)
            return 0
        attempt = now.isoformat()
        pause = None
        try:
            source = _source(feed)
            budget.reserve(current)
            use_conditional = self.storage is not None and feed.feed_kind in STATIC
            fetched = _request(
                feed,
                source,
                now,
                self.stop,
                self.clock,
                limited=budget.limit is not None,
                patient=self.once,
                etag=poll.etag if use_conditional else None,
                last_modified=poll.last_modified if use_conditional else None,
            )
            if fetched.data is None:
                LOGGER.info(
                    "Unchanged %s/%s (HTTP 304); nothing stored", self.city, feed.endpoint_key
                )
                poll.etag = fetched.etag
                poll.last_modified = fetched.last_modified
                if not self.stop.is_set():
                    poll.attempted_at = poll.captured_at = attempt
                    poll.error = poll.failure = None
                    poll.failures = poll.backoff_streak = poll.rate_limited = 0
                    poll.status = "active"
                    self._save_static_state()
            else:
                data = fetched.data
                key, digest, count = _artifact(self.city, feed, source, now, data)
                content = (
                    _static_content_digest(data)
                    if self.storage is not None and feed.feed_kind in STATIC
                    else None
                )
                stored_key: str | None = None
                spool = self._spooled(feed)
                if self.storage is None:
                    print(
                        json.dumps(
                            {
                                "feed": feed.endpoint_key,
                                "bytes": len(data),
                                "count": count,
                                "key": key,
                            }
                        )
                    )
                elif feed.feed_kind in STATIC and (
                    poll.sha256 == digest
                    or (content is not None and poll.content_sha256 == content)
                    or _already_stored(self.storage, key, digest, content)
                ):
                    LOGGER.info("Unchanged %s/%s; nothing stored", self.city, feed.endpoint_key)
                    poll.sha256 = digest
                    poll.content_sha256 = content
                elif not self.stop.is_set():
                    if spool is not None:
                        spool.write_capture(key, data)
                        self._record(
                            feed,
                            now,
                            "stored",
                            http_status_code=200,
                            name=key.rsplit("/", 1)[-1],
                            entity_count=count,
                        )
                    if spool is None:
                        try:
                            self.storage.put_bytes_if_absent(data, key, sha256_hex=digest)
                        except ObjectAlreadyExists as error:
                            if error.http_status == 409:
                                raise CaptureError("Concurrent object write") from None
                    elif self.dual_write:
                        # The spool copy is the record; a missed parity copy is only logged.
                        try:
                            self.storage.put_bytes_if_absent(data, key, sha256_hex=digest)
                        except ObjectAlreadyExists:
                            pass
                        except Exception as error:
                            LOGGER.warning(
                                "Dual-write copy failed for %s/%s (%s)",
                                self.city,
                                feed.endpoint_key,
                                type(error).__name__,
                            )
                    stored_key = key
                if not self.stop.is_set():
                    poll.attempted_at = poll.captured_at = attempt
                    if stored_key is not None:
                        poll.key = stored_key
                        poll.sha256 = digest
                        poll.content_sha256 = content
                    if feed.feed_kind in STATIC:
                        poll.etag = fetched.etag
                        poll.last_modified = fetched.last_modified
                        self._save_static_state()
                    poll.error = poll.failure = None
                    poll.failures = poll.backoff_streak = poll.rate_limited = 0
                    poll.status = "active"
        except Exception as error:
            poll.attempted_at = attempt
            poll.failure = failure_kind(error)
            # A live source that answered with an unreadable file is not struggling:
            # its next upload is independent, so the feed keeps its normal pace and
            # the backoff streak resets while failures stays set for one-shot exit.
            unreadable = poll.failure == SOURCE_UNREADABLE and feed.feed_kind not in STATIC
            poll.failures = 1
            poll.backoff_streak = 0 if unreadable else min(poll.backoff_streak + 1, 8)
            poll.status = "error"
            # Third-party exceptions can embed a signed URL or credentials.
            poll.error = str(error) if isinstance(error, CaptureError) else type(error).__name__
            LOGGER.warning(
                "Capture failed for %s/%s (%s)", self.city, feed.endpoint_key, poll.error
            )
            http = error.status if isinstance(error, CaptureHTTPError) else None
            self._record(feed, now, "failed", http_status_code=http, error=poll.error)
            if isinstance(error, CaptureHTTPError) and error.status == 429:
                poll.rate_limited = min(poll.rate_limited + 1, 8)
                pause = backoff_after_429(
                    error.retry_after, poll.rate_limited, cap=self.max_429_backoff_seconds
                )
                self.paused_until[group] = self.clock() + pause
        finished = self.clock()
        interval = (
            self.quiet.interval_seconds
            if quiet and self.quiet is not None and self.quiet.interval_seconds
            else feed.interval_seconds
        )
        # Never replay missed polls in a burst.
        poll.due += (1 + max(0, int((finished - poll.due) // interval))) * interval
        if feed.phase_seconds is None or quiet:
            poll.due = max(poll.due, current + interval)
        if pause is not None:
            poll.due = max(finished + pause, current + interval)
        elif poll.backoff_streak:
            static = feed.feed_kind in STATIC
            base = 300 if static else interval
            ceiling = 3600 if static else max(interval, LIVE_BACKOFF_SECONDS)
            poll.due = finished + min(ceiling, base * 2 ** (poll.backoff_streak - 1))
        if not self.stop.is_set():
            self._write_heartbeat()
        return 0

    def run(self) -> int:
        try:
            while not self.stop.is_set():
                wait = self.step()
                if math.isinf(wait):
                    return int(any(poll.failures for poll in self.polls))
                self.stop.wait(wait)
            return 0
        finally:
            # Completed hours are shipped on a clean stop; the hour in progress
            # stays in the spool and is packed by the next worker after it ends.
            try:
                self.maintain(final=True)
            except Exception as error:
                LOGGER.warning("Final spool flush failed (%s)", type(error).__name__)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("city")
    parser.add_argument("--provider-dir", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true")
    mode.add_argument("--check-config", action="store_true")
    parser.add_argument("--rate-state", type=Path)
    parser.add_argument("--heartbeat", type=Path)
    parser.add_argument("--static-state", type=Path)
    parser.add_argument(
        "--feed", action="append", help="Capture only this endpoint key; may be repeated"
    )
    parser.add_argument(
        "--feed-family",
        action="append",
        choices=sorted(FAMILY_KINDS),
        help="Capture every enabled endpoint of this declared family; may be repeated",
    )
    parser.add_argument(
        "--local-hour-window",
        type=parse_hour_window,
        metavar="START..END",
        help="Exit without any request unless the provider's local hour is in this "
        "inclusive range, such as 00..04; START after END wraps past midnight",
    )
    parser.add_argument(
        "--once",
        action="store_true",
        help="Check each feed one time and exit; unchanged static files are not stored again",
    )
    parser.add_argument(
        "--spool-dir",
        type=Path,
        default=os.environ.get("TRANSIT_CAPTURE_SPOOL_DIR") or None,
        help="Keep realtime captures on local disk and ship one pack per UTC hour",
    )
    add_retention_arguments(parser)
    parser.add_argument(
        "--dual-write-r2",
        action="store_true",
        default=os.environ.get("TRANSIT_CAPTURE_DUAL_WRITE", "").lower() in ("1", "true", "yes"),
        help="With --spool-dir, also store the per-poll objects while proving parity",
    )
    parser.add_argument(
        "--heartbeat-seconds",
        type=int,
        default=REMOTE_HEARTBEAT_SECONDS,
        help="With --spool-dir, seconds between remote capture heartbeats",
    )
    parser.add_argument(
        "--max-429-backoff-seconds",
        type=int,
        default=MAX_429_BACKOFF_SECONDS,
        help="Longest pause after HTTP 429, whatever Retry-After asks",
    )
    args = parser.parse_args()
    if args.dry_run and (args.rate_state or args.heartbeat or args.static_state):
        parser.error("--dry-run does not write rate state, static state, or a heartbeat")
    retention = retention_from_args(parser, args)
    if args.heartbeat_seconds <= 0:
        parser.error("--heartbeat-seconds must be positive")
    if args.max_429_backoff_seconds < DEFAULT_429_BACKOFF_SECONDS:
        parser.error(f"--max-429-backoff-seconds must be at least {DEFAULT_429_BACKOFF_SECONDS}")
    if args.dual_write_r2 and args.spool_dir is None:
        parser.error("--dual-write-r2 requires --spool-dir")
    logging.basicConfig(level=logging.INFO)
    try:
        manifest = declaration_for(args.city, directory=args.provider_dir)
        zone = ZoneInfo(manifest.timezone)
        if args.local_hour_window is not None and not in_local_hour_window(
            args.local_hour_window, zone, _utc_now()
        ):
            LOGGER.info("Outside the local hour window for %s; nothing checked", args.city)
            return 0
        endpoints = (
            frozenset(args.feed or ()).union(
                *(family_endpoints(manifest, family) for family in args.feed_family or ())
            )
            if args.feed or args.feed_family
            else None
        )
        selected = selected_feeds(manifest, endpoints)
        metered = uses_download_budget(manifest, selected)
        if metered and not (args.dry_run or args.check_config) and args.rate_state is None:
            parser.error("--rate-state is required for a provider with a download limit")
        if args.dry_run:
            return _run(CaptureRunner(manifest, None, endpoints=endpoints, metered=metered))
        settings = Settings(_env_file=None)  # type: ignore[call-arg]
        with closing(BronzeStorageScope(settings, project_root=project_root())) as scope:
            storage = scope.resolve(settings.BRONZE_STORAGE_BACKEND)
            if args.check_config:
                for feed in selected:
                    build_request_details(
                        source_url=_source(feed), auth=feed.auth, settings=Environment()
                    )
                LOGGER.info("Capture configuration validated for %s", args.city)
                return 0
            return _run(
                CaptureRunner(
                    manifest,
                    storage,
                    rate_state=args.rate_state,
                    heartbeat=args.heartbeat,
                    static_state=args.static_state,
                    endpoints=endpoints,
                    once=args.once,
                    metered=metered,
                    spool=retention.open(args.spool_dir, args.city)
                    if args.spool_dir is not None and not args.once
                    else None,
                    dual_write=args.dual_write_r2,
                    remote_heartbeat_seconds=args.heartbeat_seconds,
                    max_429_backoff_seconds=args.max_429_backoff_seconds,
                )
            )
    except Exception as error:
        LOGGER.error("Capture runner stopped (%s)", type(error).__name__)
        return 1


def _run(runner: CaptureRunner) -> int:
    for signum in (signal.SIGINT, signal.SIGTERM):
        signal.signal(signum, lambda *_: runner.stop.set())
    return runner.run()


if __name__ == "__main__":
    raise SystemExit(main())
