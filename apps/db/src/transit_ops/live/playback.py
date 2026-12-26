"""Project recent, durable captures into the public Transit1 live contract."""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import sqlite3
import sys
import time
from collections import Counter
from collections.abc import Callable, Collection, Iterable, Iterator, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, replace
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any
from zoneinfo import ZoneInfo

from botocore.exceptions import BotoCoreError, ClientError
from google.transit.gtfs_realtime_pb2 import FeedHeader, FeedMessage

from transit_ops.clean_day_alerts import alert_sources, read_alert_capture
from transit_ops.clean_day_inputs import (
    LooseCapture,
    capture_feeds,
    read_loose_captures,
)
from transit_ops.clean_day_realtime import (
    DayCapture,
    read_capture,
)
from transit_ops.gtfs.rt_identity import RouteIdentity, resolve_trip_ids
from transit_ops.gtfs.rt_scope import alert_in_scope
from transit_ops.gtfs.types import normalize_route_type
from transit_ops.history.manifest import (
    ManifestInvalid,
    decode_hour_manifest,
    hour_keys,
    hour_layout,
)
from transit_ops.history.pack import read_pack
from transit_ops.ingestion.storage import (
    BronzeStorage,
    ByteStream,
    LocalBronzeStorage,
    is_remote_location,
    storage_for_location,
)
from transit_ops.live.models import (
    UNMEASURED,
    FeedPause,
    FeedStatus,
    LiveSnapshot,
    LiveStopUpdate,
    LiveTripUpdate,
    LiveVehiclePosition,
    combined_feed,
)
from transit_ops.live.publication import (
    R2_FALLBACK_SECONDS,
    LivePublication,
    LocalOriginTarget,
    MemoryPublicationTarget,
    ObjectStorageTarget,
    PublicLiveDirectory,
    TargetSpec,
    dual_target_specs,
)
from transit_ops.live.publication import (
    public_trip_updates as _public_trip_updates,
)
from transit_ops.live.silent_trips import (
    TripReporting,
    count_silent_trips,
    feed_is_fresh,
)
from transit_ops.live.trip_delays import reconcile_delays
from transit_ops.live.trip_instances import LiveTripInstances
from transit_ops.live.trip_partitions import encode
from transit_ops.live.trip_schedule import (
    DAY_OFFSETS,
    MAX_SERVICE_SECONDS,
    DaySchedule,
    LiveTripSchedule,
)
from transit_ops.providers.alert_record import AlertRecord
from transit_ops.providers.declaration import Declaration
from transit_ops.providers.schedule import service_day_start
from transit_ops.providers.schedule_ids import ScheduleIdNormalizer
from transit_ops.raw_capture import (
    LIVE_BACKOFF_SECONDS,
    SOURCE_UNREACHABLE,
    SOURCE_UNREADABLE,
    quiet_hours_window,
)
from transit_ops.realtime_decode import (
    DecodedVehicle,
    DecodePolicy,
    decode_trip_updates,
    decode_vehicle_positions,
    unique_vehicle_labels,
)
from transit_ops.s3 import format_storage_error

LOGGER = logging.getLogger(__name__)
NAME = re.compile(r"(\d{8}T\d{12}Z)__([a-f0-9]{12})__[^/]+\.(?:pb|json)")
_SHA256 = re.compile(r"[0-9a-f]{64}")
_CAPTURE_STATE_FUTURE_SKEW = timedelta(seconds=5)
MOTION_POLL_SECONDS = 20
# Captures tried, newest first, when a payload cannot be decoded.
READ_FALLBACKS = 4
ALERT_POLL_SECONDS = 60
# A mode's endpoint counts as running from this long before its first departure,
# matching the lead a missing trip needs before it is judged.
IDLE_LEAD_SECONDS = 300
# Exit status for --once --require-captures when a movement feed has no capture at
# all: nothing was collected from the agency lately, which says nothing about this
# code. A capture that exists and cannot be read keeps the general failure, because
# it cannot be told apart from a reader that broke. Matches sysexits.h EX_TEMPFAIL
# and stays clear of general failures (1), CLI usage errors (2), timeout/shell
# codes (124-127), signals (128+) and systemd internal exit codes (200-242).
NO_CAPTURES_EXIT_CODE = 75
# In quiet hours the capture worker records one paused poll in its spool each UTC hour,
# so a paused poll this recent still shows that it spools the feed.
SPOOL_QUIET_POLL_SECONDS = 3600 + 300
# After quiet hours end, keep the pause active until a feed's first post-pause capture,
# up to one poll interval plus this margin.
PAUSE_RESUME_GRACE_SECONDS = 60


def _default_capture_state(city: str) -> Path:
    return Path(f"/run/transit-capture-{city}/heartbeat.json")


def _parse_utc(value: object) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        stamp = datetime.fromisoformat(value)
    except ValueError:
        return None
    if stamp.utcoffset() is None:
        return None
    return stamp.astimezone(UTC)


def _iso(stamp: datetime | None) -> str | None:
    return stamp.isoformat() if stamp is not None else None


def _vehicles(
    message: FeedMessage,
    captured: datetime,
    header: datetime | None,
    manifest: Declaration,
    route_types: Mapping[str, int] | None = None,
    trip_routes: Mapping[str, str] | None = None,
    excluded_trips: Collection[str] = (),
    scope_trips: Collection[str] | None = None,
) -> tuple[LiveVehiclePosition, ...]:
    """Decoded live vehicles; with ``scope_trips``, only those naming one of these trips."""
    kept: list[tuple[DecodedVehicle, str | None]] = []
    gap_routes = manifest.excluded_route_ids(route_types or {})
    for decoded in decode_vehicle_positions(
        message, captured, header, DecodePolicy.for_live(manifest)
    ):
        assert decoded.coords is not None
        if scope_trips is not None and (
            decoded.raw_trip_id is None or decoded.raw_trip_id not in scope_trips
        ):
            # Another city's vehicle in a shared feed, or one without a trip.
            continue
        # Some feeds omit route_id in raw vehicle positions while publishing trip_id;
        # resolve route_id from the loaded schedule so live lines, gap exclusions, and
        # mode slicing work while raw VP "route" stays unpublished.
        route_id = decoded.route_id or (
            trip_routes.get(decoded.trip_id)
            if trip_routes and decoded.trip_id is not None
            else None
        )
        # Gap exclusion reads the raw descriptor, so hiding a field never lets a
        # vehicle on a line without live data through.
        in_gap = (
            decoded.raw_route_id in gap_routes
            or route_id in gap_routes
            or (decoded.raw_trip_id is not None and decoded.raw_trip_id in excluded_trips)
        )
        if in_gap:
            continue
        kept.append((decoded, route_id))
    labels = (
        unique_vehicle_labels((d.vehicle_id, d.vehicle_label) for d, _ in kept)
        if manifest.vehicle_label_source == "label"
        else {}
    )
    rows: list[LiveVehiclePosition] = []
    for decoded, route_id in kept:
        assert decoded.coords is not None
        lat, lon = decoded.coords
        rows.append(
            LiveVehiclePosition(
                id=decoded.entity_id,
                vehicle_id=decoded.vehicle_id,
                trip_id=decoded.trip_id,
                start_date=decoded.start_date,
                start_time=decoded.start_time,
                route_id=route_id,
                direction_id=decoded.direction_id,
                latitude=lat,
                longitude=lon,
                bearing=decoded.bearing,
                speed_mps=decoded.speed_mps,
                stop_id=decoded.stop_id,
                stop_sequence=decoded.stop_sequence,
                status=decoded.current_status,
                occupancy=decoded.occupancy_status,
                occupancy_percentage=decoded.occupancy_percentage,
                observed_at=_iso(decoded.observed_at_utc),
                delay=None,
                route_type=route_types.get(route_id)
                if route_types and route_id is not None
                else None,
                label=labels.get(decoded.vehicle_id) if decoded.vehicle_id is not None else None,
            )
        )
    return tuple(rows)


def _trip_updates(
    message: FeedMessage,
    captured: datetime,
    header: datetime | None,
    scope_trips: Collection[str] | None = None,
) -> tuple[LiveTripUpdate, ...]:
    """Decoded trip updates; with ``scope_trips``, only those naming one of these trips."""
    rows: list[LiveTripUpdate] = []
    for decoded in decode_trip_updates(message, captured, header, require_trip_id=True):
        assert decoded.trip_id is not None
        if scope_trips is not None and decoded.trip_id not in scope_trips:
            continue
        stops = tuple(
            # Delay-only and skipped updates need their schedule edition to resolve the stop.
            LiveStopUpdate(
                stop_id=stop.stop_id,
                sequence=stop.stop_sequence,
                arrival=stop.arrival_time,
                departure=stop.departure_time,
                arrival_delay=stop.arrival_delay,
                departure_delay=stop.departure_delay,
                relationship=stop.schedule_relationship,
            )
            for stop in decoded.stops
        )
        rows.append(
            LiveTripUpdate(
                trip_id=decoded.trip_id,
                route_id=decoded.route_id,
                direction_id=decoded.direction_id,
                start_date=decoded.start_date,
                start_time=decoded.start_time,
                relationship=decoded.schedule_relationship,
                published_at=decoded.published_second,
                delay=decoded.delay,
                stops=stops,
            )
        )
    return tuple(rows)


def _active_trip_feed(
    feeds: Mapping[str, FeedStatus], idle: set[str], now: datetime
) -> FeedStatus | None:
    """Combined trip_updates status over non-idle endpoints, falling back if all are idle."""
    active = {key: feed for key, feed in feeds.items() if key not in idle}
    return combined_feed(active, "trip_updates", now) or combined_feed(
        feeds, "trip_updates", now
    )


def _captured_by_feed(feeds: Mapping[str, FeedStatus]) -> dict[str, str | None]:
    """Capture times by family, or by endpoint where a family has several."""
    movement = {
        endpoint: feed
        for endpoint, feed in feeds.items()
        if feed.family in ("vehicle_positions", "trip_updates")
    }
    counts = Counter(feed.family for feed in movement.values())
    return {
        (feed.family if counts[feed.family] == 1 else endpoint): feed.captured_at
        for endpoint, feed in movement.items()
    }


def _alerts(records: tuple[AlertRecord, ...], now: datetime) -> tuple[dict[str, object], ...]:
    rows: dict[str, dict[str, object]] = {}
    for record in records:
        periods = record.active_periods
        if periods and not any(
            (start is None or start <= now) and (end is None or now < end) for start, end in periods
        ):
            continue
        identity = record.id or record.identity.content_hash()
        rows[identity] = {
            "id": identity,
            "header": record.header,
            "description": record.description,
            "url": record.url,
            "cause": record.cause,
            "effect": record.effect,
            "severity": record.severity_level,
            "routes": sorted({item.route_id for item in record.informed_entities if item.route_id}),
            "stops": sorted({item.stop_id for item in record.informed_entities if item.stop_id}),
            "periods": [[_iso(start), _iso(end)] for start, end in periods],
        }
    return tuple(rows.values())


@dataclass(frozen=True)
class Observation:
    captured: datetime
    source_time: datetime | None
    rows: (
        tuple[LiveVehiclePosition, ...]
        | tuple[LiveTripUpdate, ...]
        | tuple[AlertRecord, ...]
    )
    payload_bytes: int


def _read_capture_state(path: Path | None, city: str) -> tuple[datetime, dict[str, Any]] | None:
    if path is None:
        return None
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(document, dict) or document.get("provider") != city:
        return None
    updated_at = _parse_utc(document.get("updated_at"))
    feeds = document.get("feeds")
    if updated_at is None or not isinstance(feeds, dict):
        return None
    return updated_at, feeds


def _attempt_from_capture_state(
    state: tuple[datetime, dict[str, Any]] | None,
    endpoint: str,
    now: datetime,
    *,
    max_age: float,
    shown: datetime | None,
) -> tuple[str | None, str | None]:
    """When the capture worker last asked the source, and the source's failure if it failed.

    A failure is the source's only when the worker holds no capture newer than the
    one ``shown``: a newer capture that the answer does not show is a gap on this
    side. A missing or old heartbeat says nothing.
    """
    if state is None:
        return None, None
    updated_at, feeds = state
    if (
        updated_at > now + _CAPTURE_STATE_FUTURE_SKEW
        or (now - updated_at).total_seconds() > max_age
    ):
        return None, None
    entry = feeds.get(endpoint)
    if not isinstance(entry, dict):
        return None, None
    attempted = _parse_utc(entry.get("attempted_at"))
    if attempted is None or attempted > now + _CAPTURE_STATE_FUTURE_SKEW:
        return None, None
    if (now - attempted).total_seconds() > max_age:
        return _iso(attempted), None
    failure = entry.get("failure")
    if entry.get("status") != "error" or failure not in (SOURCE_UNREADABLE, SOURCE_UNREACHABLE):
        return _iso(attempted), None
    raw_captured = entry.get("captured_at")
    if raw_captured is not None:
        captured = _parse_utc(raw_captured)
        if captured is None or shown is None or captured > shown:
            return _iso(attempted), None
    return _iso(attempted), failure


def _latest_from_capture_state(
    state: tuple[datetime, dict[str, Any]] | None,
    prefix: str,
    city: str,
    endpoint: str,
    family: str,
    now: datetime,
    *,
    cadence: int,
    fresh_for: int,
    allow_before_pause: datetime | None = None,
) -> LooseCapture | None:
    if state is None:
        return None
    updated_at, feeds = state
    if updated_at > now + _CAPTURE_STATE_FUTURE_SKEW:
        return None
    max_age = max(2 * cadence, fresh_for)
    updated_limit = max(max_age, SPOOL_QUIET_POLL_SECONDS) if allow_before_pause else max_age
    if (now - updated_at).total_seconds() > updated_limit:
        return None
    entry = feeds.get(endpoint)
    if not isinstance(entry, dict):
        return None
    raw_key = entry.get("key")
    raw_sha256 = entry.get("sha256")
    captured = _parse_utc(entry.get("captured_at"))
    if (
        not isinstance(raw_key, str)
        or not raw_key
        or not isinstance(raw_sha256, str)
        or _SHA256.fullmatch(raw_sha256) is None
        or captured is None
        or captured > now
    ):
        return None
    stale_ok = (
        allow_before_pause is not None
        and captured >= allow_before_pause - timedelta(hours=1)
    )
    if not stale_ok and (now - captured).total_seconds() > max_age:
        return None
    full_key = f"{prefix}{raw_key}"
    partition = f"{prefix}{city}/{endpoint}/captured_at_utc={captured:%Y-%m-%d}/"
    if not full_key.startswith(partition):
        return None
    match = NAME.fullmatch(full_key.removeprefix(partition))
    if match is None or match[2] != raw_sha256[:12]:
        return None
    key_captured = datetime.strptime(match[1], "%Y%m%dT%H%M%S%fZ").replace(tzinfo=UTC)
    if key_captured != captured:
        return None
    return LooseCapture(captured, endpoint, family, full_key, match[2])


def _search_hours(now: datetime, pause_start: datetime | None = None) -> tuple[datetime, ...]:
    """Distinct UTC hour timestamps to search, newest first, including the hour before a pause."""
    candidates = [now, now - timedelta(hours=1)]
    if pause_start is not None:
        candidates.extend((pause_start, pause_start - timedelta(hours=1)))
    seen: set[tuple[date, int]] = set()
    ordered: list[datetime] = []
    for moment in candidates:
        utc_moment = moment.astimezone(UTC)
        if utc_moment > now:
            continue
        bucket = (utc_moment.date(), utc_moment.hour)
        if bucket in seen:
            continue
        seen.add(bucket)
        ordered.append(utc_moment)
    ordered.sort(reverse=True)
    return tuple(ordered)


def _recent(
    raw: BronzeStorage,
    prefix: str,
    city: str,
    endpoint: str,
    family: str,
    now: datetime,
    limit: int = READ_FALLBACKS,
    *,
    hours: Sequence[datetime] | None = None,
) -> list[LooseCapture]:
    """Up to ``limit`` captures from the searched UTC hours, newest first."""
    found: list[LooseCapture] = []
    for hour in hours if hours is not None else (now, now - timedelta(hours=1)):
        partition = f"{prefix}{city}/{endpoint}/captured_at_utc={hour:%Y-%m-%d}/"
        for key in raw.list_keys(partition + hour.strftime("%Y%m%dT%H")):
            match = NAME.fullmatch(key.removeprefix(partition))
            if match is None:
                continue
            captured = datetime.strptime(match[1], "%Y%m%dT%H%M%S%fZ").replace(tzinfo=UTC)
            if captured <= now:
                found.append(LooseCapture(captured, endpoint, family, key, match[2]))
        if len(found) >= limit:
            break
    return sorted(found, reverse=True)[:limit]


class _HashedStream:
    def __init__(self, stream: ByteStream) -> None:
        self.stream = stream
        self.digest = hashlib.sha256()
        self.size = 0

    def read(self, size: int = -1) -> bytes:
        data = self.stream.read(size)
        self.digest.update(data)
        self.size += len(data)
        return data


def _last_spool_poll(feed_dir: Path, now: datetime) -> tuple[datetime, str] | None:
    """The newest poll the worker recorded for this feed in this or the previous UTC hour."""
    for hour in (now, now - timedelta(hours=1)):
        path = feed_dir / "polls" / f"{hour:%Y-%m-%dT%H}.jsonl"
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except OSError:
            continue
        for line in reversed(lines):
            try:
                record = json.loads(line)
                stamp = datetime.fromisoformat(record["time_utc"])
                status = record["status"]
            except (ValueError, KeyError, TypeError):
                continue
            if stamp.utcoffset() is None or not isinstance(status, str):
                continue
            return stamp.astimezone(UTC), status
    return None


def _spool_records_polls(feed_dir: Path, now: datetime, *, active_seconds: float) -> bool:
    """Whether the capture worker is recording this feed's polls in the spool right now.

    Every attempt, a paused one in quiet hours included, is recorded there before raw
    storage sees anything. A worker that stopped spooling, or a spool that was turned
    off, records nothing new, and raw storage is read again.
    """
    last = _last_spool_poll(feed_dir, now)
    if last is None:
        return False
    stamp, status = last
    age = (now - stamp).total_seconds()
    if age < -_CAPTURE_STATE_FUTURE_SKEW.total_seconds():
        return False
    limit = SPOOL_QUIET_POLL_SECONDS if status == "not_scheduled" else active_seconds
    return age <= limit


class LivePublisher:
    def __init__(
        self,
        manifest: Declaration,
        raw: BronzeStorage,
        prefix: str = "",
        *,
        capture_state: Path | None = None,
        clock: Callable[[], datetime] | None = None,
        sleep: Callable[[float], None] | None = None,
        raw_spool: Path | None = None,
    ):
        self.manifest = manifest
        self._zone = ZoneInfo(manifest.timezone)
        self.raw = raw
        self.prefix = prefix
        self.capture_state = capture_state
        # The capture worker's local spool: when it holds a fresh capture for a
        # feed, read it there and make no raw storage request for that feed.
        self.raw_spool = raw_spool
        self._clock: Callable[[], datetime] = (
            clock if clock is not None else lambda: datetime.now(UTC)
        )
        self._sleep: Callable[[float], None] = (
            sleep if sleep is not None else lambda seconds: time.sleep(seconds)
        )
        self.feeds = capture_feeds(manifest)
        self.alerts = alert_sources(manifest)
        self.captures: dict[str, Observation] = {}
        self.checked: dict[str, datetime] = {}
        self.failures: set[str] = set()
        # Endpoints already checked against raw storage during the current quiet-hours pause
        # so a restart with no prior capture does not re-list storage on every 20 s tick.
        self._pause_backfill_tried: set[tuple[str, str]] = set()
        # The capture worker's last attempt per feed, refreshed with each check so
        # the answer changes no more often than its captures do.
        self.attempts: dict[str, tuple[str | None, str | None]] = {}
        self._route_types: Mapping[str, int] = {}
        # Scheduled trips and routes of the loaded service days, to complete
        # realtime descriptors that omit a trip_id or carry a route short name.
        self._scheduled_trips: frozenset[str] = frozenset()
        self._trip_routes: Mapping[str, str] = {}
        # Trips of lines without live data, so trip-only gap vehicles stay out.
        self._excluded_trips: frozenset[str] = frozenset()
        self._route_identity = RouteIdentity(
            route_prefix=ScheduleIdNormalizer.from_pattern(manifest.route_id_prefix_pattern)
        )
        # With realtime_scope "static", the loaded editions' routes and stops that
        # alerts must name; vehicles and trip updates must name a scheduled trip.
        self._static_scope = manifest.realtime_scope == "static"
        self._scheduled_routes: frozenset[str] = frozenset()
        self._scheduled_stops: frozenset[str] = frozenset()

    def use_schedule(self, days: Mapping[date, DaySchedule | None], today: date) -> None:
        """Adopt the loaded service days' trips and routes for reading captures."""
        loaded = [day for day in days.values() if day is not None]
        today_schedule = days.get(today)
        changed = False
        if loaded:
            new_trips = frozenset(trip for day in loaded for trip in day.trips)
            new_trip_routes: dict[str, str] = {}
            for _day_date, day in sorted(days.items()):
                if day is None or day is today_schedule:
                    continue
                for trip_id, span in day.trips.items():
                    if span.route_id:
                        new_trip_routes[trip_id] = span.route_id
            if today_schedule is not None:
                for trip_id, span in today_schedule.trips.items():
                    if span.route_id:
                        new_trip_routes[trip_id] = span.route_id
            new_excluded = frozenset(trip for day in loaded for trip in day.excluded_trips)
            scoped = self._static_scope
            new_routes = frozenset(
                route for day in loaded for route in day.route_types if scoped
            )
            new_stops = frozenset(stop for day in loaded for stop in day.stop_ids if scoped)
            if (
                new_trips != self._scheduled_trips
                or new_trip_routes != self._trip_routes
                or new_excluded != self._excluded_trips
                or new_routes != self._scheduled_routes
                or new_stops != self._scheduled_stops
            ):
                self._scheduled_trips = new_trips
                self._trip_routes = new_trip_routes
                self._excluded_trips = new_excluded
                self._scheduled_routes = new_routes
                self._scheduled_stops = new_stops
                changed = True
        if today_schedule is not None and today_schedule.route_types:
            if (
                today_schedule.route_types != self._route_types
                or today_schedule.route_identity != self._route_identity
            ):
                self._route_types = today_schedule.route_types
                self._route_identity = today_schedule.route_identity
                changed = True
        if changed:
            # Re-read the latest captures once under the updated schedule so
            # route short names and omitted trip ids resolve immediately.
            self.captures.clear()
            self.checked.clear()

    def _read(self, capture: DayCapture) -> Observation:
        if source := self.alerts.get(capture.feed):
            poll, records = read_alert_capture(capture, source[0], {})
            if poll.result == "error":
                raise ValueError("Unreadable alert capture")
            records = self._route_identity.resolve_alerts(records)
            if self._static_scope:
                records = tuple(
                    record
                    for record in records
                    if alert_in_scope(
                        record,
                        trip=self._scheduled_trips.__contains__,
                        route=self._scheduled_routes.__contains__,
                        stop=self._scheduled_stops.__contains__,
                    )
                )
            return Observation(
                capture.captured_at_utc, poll.feed_timestamp_utc, records, len(capture.payload)
            )
        poll, message = read_capture(capture, {})
        if message is None or message.header.incrementality == FeedHeader.DIFFERENTIAL:
            raise ValueError("Expected a full realtime capture")
        resolve_trip_ids(message.entity, self._scheduled_trips.__contains__)
        # Until a schedule is loaded a static-scoped city shows no realtime entity:
        # nothing yet tells its own trips from another city's.
        scope_trips = self._scheduled_trips if self._static_scope else None
        for entity in message.entity:
            if entity.HasField("trip_update"):
                self._route_identity.resolve_descriptor(entity.trip_update.trip)
            elif entity.HasField("vehicle") and entity.vehicle.HasField("trip"):
                self._route_identity.resolve_descriptor(entity.vehicle.trip)
        rows: tuple[LiveVehiclePosition, ...] | tuple[LiveTripUpdate, ...] = (
            _vehicles(
                message,
                capture.captured_at_utc,
                poll.feed_timestamp_utc,
                self.manifest,
                self._route_types,
                self._trip_routes,
                self._excluded_trips,
                scope_trips,
            )
            if capture.family == "vehicle_positions"
            else _trip_updates(
                message, capture.captured_at_utc, poll.feed_timestamp_utc, scope_trips
            )
        )
        return Observation(
            capture.captured_at_utc, poll.feed_timestamp_utc, rows, len(capture.payload)
        )

    def _read_recent(
        self,
        storage: BronzeStorage,
        candidates: Iterable[LooseCapture],
        observed: Observation | None,
    ) -> Observation | None:
        """The newest readable capture newer than ``observed``; None when none is newer.

        A payload that cannot be decoded, such as one cut short while it was being
        replaced, gives way to the capture before it. A single newer unreadable
        capture falls back quietly to ``observed``; the error is raised only when
        no prior good capture exists or ``READ_FALLBACKS`` consecutive newer
        captures fail.
        """
        error: Exception | None = None
        tried: set[str] = set()
        for capture in candidates:
            if capture.key in tried:
                continue
            if observed is not None and capture.captured <= observed.captured:
                break
            if len(tried) >= READ_FALLBACKS:
                break
            tried.add(capture.key)
            try:
                return self._read(next(read_loose_captures(storage, [capture])))
            except (OSError, ValueError, OverflowError) as exc:
                error = exc
                LOGGER.warning(
                    "Unreadable capture skipped during read capture at %s (%s)",
                    storage.describe_location(capture.key),
                    format_storage_error(exc),
                )
        # A newer capture that cannot be read leaves the last good one in use; only
        # a feed with no good capture, or a run of unreadable ones, is a failure.
        if error is not None and (observed is None or len(tried) >= READ_FALLBACKS):
            raise error
        return None

    def _read_packed_recent(
        self,
        city: str,
        endpoint: str,
        family: str,
        now: datetime,
        hours: Sequence[datetime],
    ) -> Observation | None:
        """Newest readable capture from shipped hourly packs in raw storage, newest hour first."""
        error: Exception | None = None
        tried = 0
        for hour in hours:
            _, manifest_key = hour_keys(city, endpoint, hour.date(), hour.hour)
            full_manifest = f"{self.prefix}{manifest_key}"
            if not self.raw.exists(full_manifest):
                continue
            try:
                manifest = decode_hour_manifest(self.raw.read_bytes(full_manifest))
            except (ManifestInvalid, OSError, ValueError) as exc:
                error = exc
                LOGGER.warning(
                    "Unreadable packed hour manifest skipped at %s (%s)",
                    self.raw.describe_location(full_manifest),
                    format_storage_error(exc),
                )
                continue
            if manifest.pack is None or not manifest.captures:
                continue
            eligible = [c for c in manifest.captures if c.captured_at_utc <= now]
            if not eligible:
                continue
            streams, packed = hour_layout(manifest)
            pack_key = f"{self.prefix}{manifest.pack.path}"
            try:
                decoded_entries: list[DayCapture] = []
                with self.raw.open_stream(pack_key) as source:
                    stream = _HashedStream(source)
                    for entry, payload in zip(
                        manifest.captures,
                        read_pack(stream, streams, packed, codec="zstd"),
                        strict=True,
                    ):
                        if entry.captured_at_utc <= now:
                            decoded_entries.append(
                                DayCapture(
                                    family,
                                    endpoint,
                                    entry.captured_at_utc,
                                    entry.name,
                                    payload,
                                )
                            )
                    if (
                        stream.read(1)
                        or stream.size != manifest.pack.byte_size
                        or stream.digest.hexdigest() != manifest.pack.sha256
                    ):
                        raise ValueError(
                            f"Capture pack checksum or size differs from manifest: {pack_key}"
                        )
            except (OSError, ValueError) as exc:
                error = exc
                LOGGER.warning(
                    "Unreadable packed hour skipped at %s (%s)",
                    self.raw.describe_location(pack_key),
                    format_storage_error(exc),
                )
                continue
            for capture in reversed(decoded_entries):
                if tried >= READ_FALLBACKS:
                    break
                tried += 1
                try:
                    return self._read(capture)
                except (OSError, ValueError, OverflowError) as exc:
                    error = exc
                    LOGGER.warning(
                        "Unreadable packed capture skipped at %s (%s)",
                        self.raw.describe_location(pack_key),
                        format_storage_error(exc),
                    )
            if tried >= READ_FALLBACKS:
                break
        if error is not None:
            raise error
        return None

    def _spool_recent(
        self,
        city: str,
        endpoint: str,
        family: str,
        now: datetime,
        max_age: float,
        *,
        pause_start: datetime | None = None,
        allow_stale_for_pause: bool = False,
        allow_storage_backfill: bool = False,
    ) -> tuple[BronzeStorage, list[LooseCapture]] | None:
        """Fresh spool captures, newest first, or None when raw storage must be read.

        An empty list means the worker spools this feed and simply holds nothing fresh,
        as in quiet hours or while its source fails. Raw storage then cannot hold a newer
        capture either, so no listing is made there. On a cold start inside a pause,
        pre-pause spool captures are returned before falling back once to raw storage.
        """
        if self.raw_spool is None or not (self.raw_spool / city / endpoint).is_dir():
            return None
        spool = LocalBronzeStorage(storage_backend="local", root=self.raw_spool)
        hours = _search_hours(now, pause_start if allow_stale_for_pause else None)
        try:
            recent = _recent(spool, "", city, endpoint, family, now, hours=hours)
        except OSError:
            return None
        fresh = [item for item in recent if (now - item.captured).total_seconds() <= max_age]
        if fresh:
            return spool, fresh
        if allow_stale_for_pause and recent:
            return spool, recent
        if allow_storage_backfill:
            return None
        if _spool_records_polls(
            self.raw_spool / city / endpoint,
            now,
            active_seconds=max(max_age, LIVE_BACKOFF_SECONDS + 120),
        ):
            return spool, []
        return None

    def _active_pause(
        self, now: datetime, *, grace_seconds: float = 0
    ) -> tuple[FeedPause, datetime, datetime] | None:
        quiet = self.manifest.quiet_hours
        if quiet is None or quiet.interval_seconds is not None:
            return None
        window = quiet_hours_window(quiet, self._zone, now, grace_seconds=grace_seconds)
        if window is None:
            return None
        start_utc, end_utc = window
        start = start_utc.astimezone(self._zone)
        end = end_utc.astimezone(self._zone)
        return FeedPause(from_at=start.isoformat(), until=end.isoformat()), start_utc, end_utc

    def poll(self, now: datetime) -> LiveSnapshot:
        city = self.manifest.id
        max_grace = max(
            (
                self.manifest.endpoints[ep].interval_seconds + PAUSE_RESUME_GRACE_SECONDS
                for ep in self.feeds
            ),
            default=0,
        )
        longest_pause = self._active_pause(now, grace_seconds=max_grace)
        if longest_pause is None:
            self._pause_backfill_tried.clear()
        else:
            from_at = longest_pause[0].from_at
            self._pause_backfill_tried = {
                entry for entry in self._pause_backfill_tried if entry[1] == from_at
            }
        vehicles: list[LiveVehiclePosition] | None = None
        updates: list[LiveTripUpdate] | None = None
        alerts: list[dict[str, object]] | None = None
        feeds: dict[str, FeedStatus] = {}
        capture_state_loaded = False
        capture_state_doc: tuple[datetime, dict[str, Any]] | None = None
        for endpoint, kind in self.feeds.items():
            is_alert = endpoint in self.alerts
            family = "alerts" if is_alert else kind
            cadence = ALERT_POLL_SECONDS if is_alert else MOTION_POLL_SECONDS
            interval = self.manifest.endpoints[endpoint].interval_seconds
            fresh_for = max(60, 3 * interval)
            observed = self.captures.get(endpoint)
            active_pause = self._active_pause(
                now, grace_seconds=interval + PAUSE_RESUME_GRACE_SECONDS
            )
            window_pause = active_pause[0] if active_pause is not None else None
            pause_start = active_pause[1] if active_pause is not None else None
            pause_end = active_pause[2] if active_pause is not None else None
            in_quiet_window = pause_end is not None and now < pause_end
            if (
                endpoint not in self.checked
                or (now - self.checked[endpoint]).total_seconds() >= cadence
            ):
                self.checked[endpoint] = now
                backfill_key = (
                    (endpoint, window_pause.from_at)
                    if window_pause is not None and observed is None
                    else None
                )
                pause_backfill = (
                    backfill_key is not None
                    and backfill_key not in self._pause_backfill_tried
                )
                local = self._spool_recent(
                    city,
                    endpoint,
                    family,
                    now,
                    max(2 * cadence, fresh_for),
                    pause_start=pause_start,
                    allow_stale_for_pause=pause_backfill,
                    allow_storage_backfill=pause_backfill,
                )
                if local is not None:
                    spool, recent_local = local
                    try:
                        newer = self._read_recent(spool, recent_local, observed)
                        if newer is not None:
                            observed = newer
                            self.captures[endpoint] = observed
                        self.failures.discard(endpoint)
                    except (OSError, ValueError, OverflowError) as error:
                        LOGGER.warning(
                            "Live spool read failed for %s/%s at %s (%s); reading raw storage",
                            city,
                            endpoint,
                            spool.describe_location(f"{city}/{endpoint}"),
                            format_storage_error(error),
                        )
                        local = None
                if local is None and not (
                    in_quiet_window
                    and backfill_key is not None
                    and backfill_key in self._pause_backfill_tried
                ):
                    if not capture_state_loaded:
                        capture_state_doc = _read_capture_state(self.capture_state, city)
                        capture_state_loaded = True
                    search_hours = _search_hours(
                        now, pause_start if pause_backfill else None
                    )
                    try:
                        pointed = _latest_from_capture_state(
                            capture_state_doc,
                            self.prefix,
                            city,
                            endpoint,
                            family,
                            now,
                            cadence=cadence,
                            fresh_for=fresh_for,
                            allow_before_pause=pause_start if pause_backfill else None,
                        )
                        if (
                            pointed is not None
                            and observed is not None
                            and pointed.captured < observed.captured
                        ):
                            pointed = None

                        def candidates(
                            pointed: LooseCapture | None = pointed,
                            endpoint: str = endpoint,
                            family: str = family,
                            search_hours: tuple[datetime, ...] = search_hours,
                        ) -> Iterator[LooseCapture]:
                            # The worker's pointer saves a listing until it is unreadable.
                            if pointed is not None:
                                yield pointed
                            yield from _recent(
                                self.raw,
                                self.prefix,
                                city,
                                endpoint,
                                family,
                                now,
                                hours=search_hours,
                            )

                        newer = self._read_recent(self.raw, candidates(), observed)
                        if newer is None and pause_backfill:
                            newer = self._read_packed_recent(
                                city, endpoint, family, now, search_hours
                            )
                        if newer is not None:
                            observed = newer
                            self.captures[endpoint] = observed
                        if backfill_key is not None:
                            self._pause_backfill_tried.add(backfill_key)
                        self.failures.discard(endpoint)
                    except (OSError, ValueError, OverflowError) as error:
                        self.failures.add(endpoint)
                        LOGGER.warning(
                            "Live capture read failed for %s/%s at %s (%s)",
                            city,
                            endpoint,
                            self.raw.describe_location(f"{self.prefix}{city}/{endpoint}"),
                            format_storage_error(error),
                        )
                if not capture_state_loaded:
                    capture_state_doc = _read_capture_state(self.capture_state, city)
                    capture_state_loaded = True
                self.attempts[endpoint] = _attempt_from_capture_state(
                    capture_state_doc,
                    endpoint,
                    now,
                    # While every feed of a city backs off, the worker writes its
                    # heartbeat only when a poll finishes; +120 s covers serial timeouts.
                    max_age=max(2 * cadence, fresh_for, LIVE_BACKOFF_SECONDS + 120),
                    shown=observed.captured if observed else None,
                )
            attempted_at, attempt_failure = self.attempts.get(endpoint, (None, None))
            feed_pause = (
                window_pause
                if window_pause is not None
                and pause_end is not None
                and (now < pause_end or observed is None or observed.captured < pause_end)
                else None
            )
            feeds[endpoint] = FeedStatus(
                family=family,
                captured_at=_iso(observed.captured) if observed else None,
                source_at=_iso(observed.source_time) if observed else None,
                fresh_for_seconds=fresh_for,
                source_lag_seconds=self.manifest.live_source_lag_seconds,
                read_failed=endpoint in self.failures,
                expected_every_seconds=interval,
                bytes=observed.payload_bytes if observed else None,
                attempted_at=attempted_at,
                attempt_failure=attempt_failure,
                paused=feed_pause,
            )
            if observed:
                if is_alert:
                    alert_rows = tuple(
                        item for item in observed.rows if isinstance(item, AlertRecord)
                    )
                    alerts = [*(alerts or ()), *_alerts(alert_rows, now)]
                elif family == "vehicle_positions":
                    vehicle_rows = tuple(
                        item for item in observed.rows if isinstance(item, LiveVehiclePosition)
                    )
                    vehicles = [*(vehicles or ()), *vehicle_rows]
                else:
                    update_rows = tuple(
                        item for item in observed.rows if isinstance(item, LiveTripUpdate)
                    )
                    updates = [*(updates or ()), *update_rows]
        if vehicles is not None and self.manifest.vehicle_label_source == "label":
            vp_endpoints = sum(1 for kind in self.feeds.values() if kind == "vehicle_positions")
            if vp_endpoints > 1:
                unique = unique_vehicle_labels((v.vehicle_id, v.label) for v in vehicles)
                vehicles = [
                    replace(
                        v,
                        label=unique.get(v.vehicle_id) if v.vehicle_id is not None else None,
                    )
                    if v.label != (unique.get(v.vehicle_id) if v.vehicle_id is not None else None)
                    else v
                    for v in vehicles
                ]
        return LiveSnapshot(
            city=city,
            stable_vehicle_ids=self.manifest.stable_vehicle_ids,
            feeds=feeds,
            vehicle_positions=None if vehicles is None else tuple(vehicles),
            trip_updates=None if updates is None else tuple(updates),
            alerts=None if alerts is None else tuple(alerts),
        )

    @contextmanager
    def _schedule_workspace(self) -> Iterator[LiveTripSchedule]:
        with (
            TemporaryDirectory(prefix="transit-live-schedule-") as workspace,
            ThreadPoolExecutor(max_workers=1) as executor,
        ):
            schedule = LiveTripSchedule(
                self.manifest, self.raw, self.prefix, executor, Path(workspace)
            )
            try:
                yield schedule
            finally:
                schedule.close()

    def inspect_delays(self, now: datetime) -> dict[str, object]:
        started = time.perf_counter()
        coverage: Counter[str] = Counter()
        reporting = TripReporting(self.manifest.live_source_lag_seconds)
        with self._schedule_workspace() as schedule:
            # Read captures with the schedule's trips and routes already known.
            self.use_schedule(schedule.at(now, wait=True), now.astimezone(schedule.zone).date())
            snapshot = self.poll(now)
            idle: set[str] = set()
            result = _scheduled_snapshot(
                snapshot,
                schedule,
                reporting,
                now,
                manifest=self.manifest,
                wait=True,
                coverage=coverage,
                idle_out=idle,
            )
            trip_feed = _active_trip_feed(result.feeds, idle, now)
            updates = result.trip_updates
            positions = result.vehicle_positions
            publication = None
            if updates is not None and trip_feed is not None and trip_feed.captured_at:
                publication = _inspect_trip_publication(
                    self.manifest.id,
                    trip_feed,
                    updates,
                    positions,
                    now,
                )
        peak_rss_kib = None
        if sys.platform == "linux":
            import resource

            peak_rss_kib = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        identified = coverage.total()
        with_delay = coverage.pop("delay", 0)
        positions = positions or ()
        return {
            "city": result.city,
            "sampled_at": _iso(now),
            "captured_at": _captured_by_feed(result.feeds),
            "vehicles": len(positions),
            "vehicles_with_trip": identified,
            "vehicles_with_delay": with_delay,
            "share_with_delay": with_delay / identified if identified else None,
            "without_delay": dict(sorted(coverage.items())),
            "scheduled_now": result.silent.scheduled_now,
            "non_responding": result.silent.non_responding,
            "cancelled_now": result.silent.cancelled_now,
            "max_abs_delay_seconds": max(
                (abs(row.delay) for row in positions if row.delay is not None), default=None
            ),
            "trip_publication": publication,
            "process_peak_rss_kib": peak_rss_kib,
            "inspect_seconds": round(time.perf_counter() - started, 3),
        }

    def run(
        self,
        destination: BronzeStorage,
        prefix: str,
        *,
        once: bool,
        require_captures: bool = False,
        local: PublicLiveDirectory | None = None,
        r2_fallback_seconds: int = R2_FALLBACK_SECONDS,
    ) -> None:
        """Publish to ``destination``, or every tick to ``local`` with ``destination`` as fallback.

        With ``local``, trip bundles are content-addressed in both places and ``destination``
        receives the current publication only every ``r2_fallback_seconds`` (0 is every tick).
        """
        if not self.manifest.is_public or not self.manifest.is_active:
            raise ValueError("Live publication requires an active public city")
        if r2_fallback_seconds < 0:
            raise ValueError("The fallback interval cannot be negative")
        publication = LivePublication(
            [TargetSpec(ObjectStorageTarget(destination, prefix))]
            if local is None
            else dual_target_specs(
                LocalOriginTarget(local),
                ObjectStorageTarget(destination, prefix),
                fallback_seconds=r2_fallback_seconds,
            )
        )
        with self._schedule_workspace() as schedule:
            self._run(publication, schedule, once=once, require_captures=require_captures)

    def _run(
        self,
        publication: LivePublication,
        schedule: LiveTripSchedule,
        *,
        once: bool,
        require_captures: bool,
    ) -> None:
        city = self.manifest.id
        reporting = TripReporting(self.manifest.live_source_lag_seconds)
        while True:
            exit_code = 0
            try:
                now = self._clock()
                if not require_captures:
                    # Captures are read with the loaded days' trips and routes.
                    self.use_schedule(
                        schedule.at(now, wait=once), now.astimezone(schedule.zone).date()
                    )
                snapshot = self.poll(now)
                if require_captures:
                    movement = [
                        feed
                        for feed in snapshot.feeds.values()
                        if feed.family in ("vehicle_positions", "trip_updates")
                    ]
                    if not movement:
                        raise ValueError("No movement feeds configured for dry check")
                    if any(feed.read_failed for feed in movement):
                        raise ValueError("A movement capture could not be read for dry check")
                    if any(not feed.captured_at for feed in movement):
                        exit_code = NO_CAPTURES_EXIT_CODE
                        LOGGER.warning(
                            "Live dry check for %s found no movement capture to publish",
                            city,
                        )
                if exit_code == 0:
                    idle: set[str] = set()
                    snapshot = (
                        replace(snapshot, silent=UNMEASURED, schedule=None)
                        if require_captures
                        else _scheduled_snapshot(
                            snapshot,
                            schedule,
                            reporting,
                            now,
                            manifest=self.manifest,
                            wait=once,
                            idle_out=idle,
                        )
                    )
                    trip_feed = _active_trip_feed(snapshot.feeds, idle, now)
                    if not publication.publish(snapshot, now, trip_feed=trip_feed).ok:
                        exit_code = 1
            except (OSError, BotoCoreError, ClientError, ValueError) as error:
                exit_code = 1
                LOGGER.error(
                    "Live publication failed for %s during poll/schedule (%s)",
                    city,
                    format_storage_error(error),
                )
            if once:
                if exit_code:
                    raise SystemExit(exit_code) from None
                return
            self._sleep(MOTION_POLL_SECONDS)


def _scheduled_snapshot(
    snapshot: LiveSnapshot,
    schedule: LiveTripSchedule,
    reporting: TripReporting,
    now: datetime,
    *,
    manifest: Declaration | None = None,
    wait: bool,
    coverage: Counter[str] | None = None,
    idle_out: set[str] | None = None,
) -> LiveSnapshot:
    vehicles = snapshot.vehicle_positions
    updates = snapshot.trip_updates
    if vehicles is None and updates is None:
        return replace(snapshot, silent=UNMEASURED, schedule=None)
    loaded = schedule.at(now, wait=wait)
    today = now.astimezone(schedule.zone).date()
    candidate_days = [today + timedelta(days=offset) for offset in DAY_OFFSETS]
    active_days = [
        day
        for day in candidate_days
        if 0 <= (now - service_day_start(day, schedule.zone)).total_seconds() < MAX_SERVICE_SECONDS
    ]
    days = {
        day: item
        for day, item in loaded.items()
        if item is not None
        and (
            day == today
            or -3600
            <= (now - service_day_start(day, schedule.zone)).total_seconds()
            < MAX_SERVICE_SECONDS + 3600
        )
    }
    if today not in days:
        days = {}
    if vehicles is not None and manifest is not None and today in days:
        excluded = manifest.excluded_route_ids(days[today].route_types)
        excluded_trips = days[today].excluded_trips
        if excluded or excluded_trips:
            vehicles = tuple(
                v
                for v in vehicles
                if v.route_id not in excluded and v.trip_id not in excluded_trips
            )
    # An endpoint whose declared modes have no trip under way now is quiet by design;
    # its status never holds back the endpoints of modes that are running. Require all
    # active service days to be loaded before declaring any endpoint idle.
    idle = (
        idle_endpoints(manifest, days, schedule.zone, now)
        if manifest is not None and all(day in days for day in active_days)
        else set()
    )
    if idle_out is not None:
        idle_out.update(idle)
    feeds = {key: feed for key, feed in snapshot.feeds.items() if key not in idle}
    positions_captured = min(
        (
            datetime.fromisoformat(feed.captured_at)
            for feed in feeds.values()
            if feed.family == "vehicle_positions" and feed.captured_at
        ),
        default=now,
    )
    trip_members = [feed for feed in feeds.values() if feed.family == "trip_updates"]
    freshness = (
        max(feed.fresh_for_seconds + feed.source_lag_seconds for feed in trip_members)
        if trip_members and all(feed_is_fresh(feed, now) for feed in trip_members)
        else 0
    )
    instances = LiveTripInstances({day: item.trips for day, item in days.items()}, schedule.zone)
    try:
        projected_vehicles, projected_updates = reconcile_delays(
            vehicles,
            updates,
            days,
            schedule.zone,
            now,
            update_window=freshness,
            coverage=coverage,
            instances=instances,
            positions_captured=positions_captured,
        )
    except (OSError, sqlite3.Error) as error:
        LOGGER.warning("Live scheduled calls unavailable (%s)", format_storage_error(error))
        days = {}
        instances = LiveTripInstances({}, schedule.zone)
        projected_vehicles, projected_updates = reconcile_delays(
            vehicles, updates, days, schedule.zone, now, update_window=0, coverage=coverage
        )
    counts = UNMEASURED
    filtered_snapshot = replace(snapshot, vehicle_positions=vehicles, feeds=feeds)
    evidence = reporting.observe(filtered_snapshot, now, instances)
    if evidence is not None and all(day in days for day in active_days):
        reports, cancellations = evidence
        counts = count_silent_trips(
            now,
            schedule.zone,
            {day: tuple(days[day].trips.values()) for day in active_days},
            reports=reports,
            cancellations=cancellations,
            history=reporting.last_positions,
            route_types=days[today].route_types,
        )
    annotated_feeds = (
        {
            key: (replace(feed, idle=True) if key in idle else feed)
            for key, feed in snapshot.feeds.items()
        }
        if idle
        else snapshot.feeds
    )
    return replace(
        snapshot,
        feeds=annotated_feeds,
        silent=counts,
        schedule=days[today].evidence if today in days else None,
        vehicle_positions=projected_vehicles,
        trip_updates=projected_updates,
    )


def idle_endpoints(
    manifest: Declaration,
    days: Mapping[date, DaySchedule],
    zone: ZoneInfo,
    now: datetime,
) -> set[str]:
    """Endpoints declaring route types of which no scheduled trip is under way now.

    A trip counts from IDLE_LEAD_SECONDS before its first departure to its last
    arrival. Endpoints without declared route types are never idle.
    """
    declared = {
        key: frozenset(normalize_route_type(kind) for kind in feed.route_types)
        for key, feed in manifest.endpoints.items()
        if feed.route_types
    }
    if not declared or not days:
        return set()
    running: set[int] = set()
    for day, item in days.items():
        start = service_day_start(day, zone)
        elapsed = (now - start).total_seconds()
        for trip in item.trips.values():
            if trip.first - IDLE_LEAD_SECONDS <= elapsed <= trip.last:
                kind = item.route_types.get(trip.route_id)
                if kind is not None:
                    running.add(kind)
    return {key for key, kinds in declared.items() if not kinds & running}


def _inspect_trip_publication(
    city: str,
    feed: FeedStatus,
    updates: Sequence[LiveTripUpdate],
    vehicles: Sequence[LiveVehiclePosition] | None,
    now: datetime,
) -> dict[str, object]:
    started = time.perf_counter()
    trimmed = _public_trip_updates(updates, feed)
    memory = MemoryPublicationTarget()
    publication = LivePublication([TargetSpec(memory)])
    probe = LiveSnapshot(
        city=city,
        stable_vehicle_ids=None,
        feeds={"trip_updates": feed},
        vehicle_positions=None if vehicles is None else tuple(vehicles),
        trip_updates=trimmed,
        alerts=None,
    )
    outcome = publication.publish(probe, now, trip_feed=feed)
    if not outcome.ok:
        raise ValueError(outcome.failures[0].detail)
    bundle_obj = memory.objects.get(f"live/v2/{city}/trips.bin")
    index_obj = memory.objects[f"live/v2/{city}/trips.json"]
    bundle = len(bundle_obj.body) if bundle_obj is not None else 0
    index = len(index_obj.body)
    seconds = round(time.perf_counter() - started, 3)
    stops = 0
    scheduled = 0
    samples: dict[str, dict[str, object]] = {}
    for trip in trimmed:
        for stop in trip.stops:
            stops += 1
            scheduled += int(
                stop.scheduled_arrival is not None or stop.scheduled_departure is not None
            )
            trip_id = trip.trip_id
            if len(samples) == 5 or trip_id in samples:
                continue
            for event, predicted, delay, planned in (
                ("arrival", stop.arrival, stop.arrival_delay, stop.scheduled_arrival),
                ("departure", stop.departure, stop.departure_delay, stop.scheduled_departure),
            ):
                if planned is not None and predicted is not None and predicted - planned == delay:
                    samples[trip_id] = {
                        "trip_id": trip_id,
                        "stop_id": stop.stop_id,
                        "sequence": stop.sequence,
                        "event": event,
                        "predicted": predicted,
                        "scheduled": planned,
                        "delay": delay,
                    }
                    break
    return {
        "trips": len(trimmed),
        "stops": stops,
        "stops_with_schedule": scheduled,
        "trips_with_headsign": sum(trip.trip_headsign is not None for trip in trimmed),
        "bundle_bytes": bundle,
        "index_bytes": index,
        "publication_seconds": seconds,
        "samples": list(samples.values()),
    }


def main() -> None:
    import argparse

    from transit_ops.clean_day_inputs import declaration_for

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("city")
    parser.add_argument("--source", required=True)
    output = parser.add_mutually_exclusive_group(required=True)
    output.add_argument("--dest")
    output.add_argument(
        "--inspect", action="store_true", help="Read only, including private cities"
    )
    output.add_argument(
        "--inspect-delays",
        action="store_true",
        help="Read-only delay coverage from one capture pair",
    )
    parser.add_argument("--provider-dir", type=Path)
    parser.add_argument("--capture-state", type=Path)
    parser.add_argument(
        "--raw-spool",
        type=Path,
        default=os.environ.get("TRANSIT_LIVE_RAW_SPOOL") or None,
        help="Capture worker spool directory; read fresh captures there before raw storage",
    )
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--at", help="Capture cutoff as an ISO timestamp for --inspect-delays")
    parser.add_argument(
        "--require-captures",
        action="store_true",
        help=(
            f"Require a capture for every movement feed; exits {NO_CAPTURES_EXIT_CODE} when a "
            "feed has none at all and 1 on any other failure, an unreadable capture included"
        ),
    )
    parser.add_argument(
        "--local-dest",
        type=Path,
        help="Directory the live origin serves; publish here every tick and to --dest as fallback",
    )
    parser.add_argument(
        "--r2-fallback-seconds",
        type=int,
        default=R2_FALLBACK_SECONDS,
        help="With --local-dest, seconds between --dest publications (0 is every tick)",
    )
    args = parser.parse_args()
    if args.local_dest is not None and not args.dest:
        parser.error("--local-dest requires --dest")
    if args.r2_fallback_seconds < 0:
        parser.error("--r2-fallback-seconds cannot be negative")
    if args.at and not args.inspect_delays:
        parser.error("--at requires --inspect-delays")
    at = None
    if args.at:
        try:
            at = datetime.fromisoformat(args.at)
        except ValueError:
            parser.error("--at requires an ISO timestamp with an offset")
        if at.utcoffset() is None:
            parser.error("--at requires an ISO timestamp with an offset")
        at = at.astimezone(UTC)
    if args.require_captures and (not args.once or not args.dest):
        parser.error("--require-captures requires publication with --once")
    logging.basicConfig(level=logging.INFO)
    if args.dest and os.environ.get("TRANSIT1_LIVE_ENABLED", "1") != "1":
        LOGGER.info("Transit1 live publisher disabled")
        if args.require_captures:
            raise SystemExit(1)
        return
    raw, source_prefix = storage_for_location(args.source, "SOURCE")
    capture_state = args.capture_state
    if (
        capture_state is None
        and sys.platform == "linux"
        and is_remote_location(args.source)
        and not args.at
    ):
        capture_state = _default_capture_state(args.city)
    publisher = LivePublisher(
        declaration_for(args.city, directory=args.provider_dir),
        raw,
        source_prefix,
        capture_state=capture_state,
        raw_spool=args.raw_spool if not args.at else None,
    )
    if args.inspect:
        result = publisher.poll(datetime.now(UTC))
        print(
            encode(
                {
                    "city": args.city,
                    "feeds": {key: feed.to_wire() for key, feed in result.feeds.items()},
                }
            ).decode()
        )
        return
    if args.inspect_delays:
        print(encode(publisher.inspect_delays(at or datetime.now(UTC))).decode())
        return
    clean, dest_prefix = storage_for_location(args.dest, "DEST")
    publisher.run(
        clean,
        dest_prefix,
        once=args.once,
        require_captures=args.require_captures,
        local=(
            PublicLiveDirectory("live-origin", args.local_dest)
            if args.local_dest is not None
            else None
        ),
        r2_fallback_seconds=args.r2_fallback_seconds,
    )


if __name__ == "__main__":
    main()
