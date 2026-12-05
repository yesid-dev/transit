"""Project recent, durable captures into the public Transit1 live contract."""

from __future__ import annotations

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
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime, timedelta
from hashlib import md5, sha256
from math import isfinite
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any
from uuid import uuid4
from zoneinfo import ZoneInfo

from botocore.exceptions import BotoCoreError, ClientError
from google.transit.gtfs_realtime_pb2 import FeedHeader, FeedMessage, VehiclePosition

from transit_ops.clean_day_alerts import alert_sources, read_alert_capture
from transit_ops.clean_day_inputs import (
    LooseCapture,
    capture_feeds,
    read_loose_captures,
)
from transit_ops.clean_day_realtime import (
    DayCapture,
    plausible_source_second,
    read_capture,
    source_second,
    vehicle_reading,
)
from transit_ops.core.models import ProviderManifest
from transit_ops.gtfs.rt_identity import RouteIdentity, resolve_trip_ids
from transit_ops.gtfs.types import normalize_route_type
from transit_ops.ingestion.storage import BronzeStorage, LocalBronzeStorage, storage_for_location
from transit_ops.live.models import (
    UNMEASURED,
    FeedStatus,
    LiveSnapshot,
    LiveStopUpdate,
    LiveTripUpdate,
    LiveVehiclePosition,
)
from transit_ops.live.silent_trips import (
    TripReporting,
    count_silent_trips,
    feed_is_fresh,
)
from transit_ops.live.trip_delays import last_prediction_time, reconcile_delays
from transit_ops.live.trip_instances import LiveTripInstances
from transit_ops.live.trip_partitions import encode, trip_partitions
from transit_ops.live.trip_schedule import (
    DAY_OFFSETS,
    MAX_SERVICE_SECONDS,
    DaySchedule,
    LiveTripSchedule,
)
from transit_ops.providers.alert_record import AlertRecord
from transit_ops.providers.schedule import service_day_start

LOGGER = logging.getLogger(__name__)
NAME = re.compile(r"(\d{8}T\d{12}Z)__([a-f0-9]{12})__[^/]+\.(?:pb|json)")
_SHA256 = re.compile(r"[0-9a-f]{64}")
_CAPTURE_STATE_FUTURE_SKEW = timedelta(seconds=5)
MOTION_POLL_SECONDS = 20
# Captures tried, newest first, when a payload cannot be decoded.
READ_FALLBACKS = 4
ALERT_POLL_SECONDS = 60
MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024
MAX_TRIP_BUNDLE_BYTES = 64 * 1024 * 1024
# A content-addressed bundle stays on disk for two publications after it is replaced,
# so a reader holding the previous index never meets a missing generation.
BUNDLE_GENERATIONS = 3
BUNDLE_NAME = re.compile(r"trips\.[a-f0-9]{12}\.bin")
# Rewrite an unchanged bundle before a one-day storage expiry rule can remove it.
BUNDLE_REFRESH_SECONDS = 6 * 3600
# Refresh local origin published_at_utc before the proxy's 90 s stale check triggers R2 reads.
LOCAL_HEARTBEAT_SECONDS = 60
R2_FALLBACK_SECONDS = 300
# A mode's endpoint counts as running from this long before its first departure,
# matching the lead a missing trip needs before it is judged.
IDLE_LEAD_SECONDS = 300

type PublishFn = Callable[[BronzeStorage, str, bytes, str], str]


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


def _direction(value: int | None) -> int | None:
    """A GTFS direction_id, 0 or 1; any other value a feed sends says nothing."""
    return value if value in (0, 1) else None


def _vehicles(
    message: FeedMessage,
    captured: datetime,
    header: datetime | None,
    manifest: ProviderManifest,
    route_types: Mapping[str, int] | None = None,
    trip_routes: Mapping[str, str] | None = None,
    excluded_trips: Collection[str] = (),
) -> tuple[LiveVehiclePosition, ...]:
    rows: list[LiveVehiclePosition] = []
    hidden = set(manifest.realtime.unpublished_vehicle_fields)
    gap_routes = manifest.realtime.excluded_route_ids(route_types or {})
    capture_second = int(captured.timestamp())
    if header is not None and not plausible_source_second(int(header.timestamp()), capture_second):
        header = None
    for entity in message.entity:
        if entity.is_deleted or not entity.HasField("vehicle"):
            continue
        live = entity.vehicle
        reading = vehicle_reading(live, captured, header, captured, None, None)
        state = reading.state
        trip_id = state.trip_id if "trip" not in hidden else None
        raw_route_id = state.route_id if "route" not in hidden else None
        # Some feeds (for example Calgary) omit route_id in raw vehicle positions while
        # publishing trip_id; resolve route_id from the loaded schedule so live lines,
        # gap exclusions, and mode slicing work while raw VP "route" stays unpublished.
        route_id = raw_route_id or (
            trip_routes.get(trip_id) if trip_routes and trip_id is not None else None
        )
        # Gap exclusion reads the raw descriptor, so hiding a field never lets a
        # vehicle on a line without live data through.
        in_gap = (
            state.route_id in gap_routes
            or route_id in gap_routes
            or (state.trip_id is not None and state.trip_id in excluded_trips)
        )
        if reading.coords is None or in_gap or "position" in hidden:
            continue
        lat, lon = reading.coords
        bounds = manifest.provider.bounds
        if bounds and not (
            bounds.min_latitude <= lat <= bounds.max_latitude
            and bounds.min_longitude <= lon <= bounds.max_longitude
        ):
            continue
        # A vehicle clock far from the capture is broken; the feed clock stands in for it.
        observed = (
            datetime.fromtimestamp(live.timestamp, UTC)
            if plausible_source_second(live.timestamp, capture_second)
            else header
        )
        stop_id = state.stop_id if "stop" not in hidden else None
        stop_sequence = state.stop_sequence if "stop" not in hidden else None
        status = state.current_status if "current_status" not in hidden else None
        if (
            status is None
            and "current_status" not in hidden
            and (stop_id is not None or stop_sequence is not None)
        ):
            # The field's declared default: on the wire, IN_TRANSIT_TO is an omitted field.
            status = VehiclePosition.IN_TRANSIT_TO
        position = live.position
        bearing = position.bearing
        speed = position.speed
        rows.append(
            LiveVehiclePosition(
                id=entity.id,
                vehicle_id=live.vehicle.id or None
                if manifest.public.stable_vehicle_ids is not False
                else None,
                trip_id=trip_id,
                start_date=(live.trip.start_date or None) if "trip" not in hidden else None,
                start_time=(live.trip.start_time or None) if "trip" not in hidden else None,
                route_id=route_id,
                direction_id=_direction(live.trip.direction_id)
                if "trip" not in hidden and live.trip.HasField("direction_id")
                else None,
                latitude=lat,
                longitude=lon,
                bearing=bearing if position.HasField("bearing") and 0 <= bearing < 360 else None,
                speed_mps=speed
                if position.HasField("speed") and isfinite(speed) and speed >= 0
                else None,
                stop_id=stop_id,
                stop_sequence=stop_sequence,
                status=status,
                occupancy=state.occupancy_status if "occupancy" not in hidden else None,
                occupancy_percentage=state.occupancy_percentage
                if "occupancy" not in hidden
                else None,
                observed_at=_iso(observed),
                delay=None,
                route_type=route_types.get(route_id)
                if route_types and route_id is not None
                else None,
            )
        )
    return tuple(rows)


def _trip_updates(
    message: FeedMessage, captured: datetime, header: datetime | None
) -> tuple[LiveTripUpdate, ...]:
    rows: list[LiveTripUpdate] = []
    capture_second = int(captured.timestamp())
    feed_second = (
        source_second(int(header.timestamp()), capture_second, capture_second)
        if header
        else capture_second
    )
    for entity in message.entity:
        if entity.is_deleted or not entity.HasField("trip_update"):
            continue
        update = entity.trip_update
        trip = update.trip
        if not trip.trip_id:
            continue
        stops = tuple(
            # Delay-only and skipped updates need their schedule edition to resolve the stop.
            LiveStopUpdate(
                stop_id=stop.stop_id or None,
                sequence=stop.stop_sequence if stop.HasField("stop_sequence") else None,
                arrival=stop.arrival.time or None,
                departure=stop.departure.time or None,
                arrival_delay=stop.arrival.delay if stop.arrival.HasField("delay") else None,
                departure_delay=stop.departure.delay if stop.departure.HasField("delay") else None,
                relationship=stop.schedule_relationship,
            )
            for stop in update.stop_time_update
        )
        rows.append(
            LiveTripUpdate(
                trip_id=trip.trip_id,
                route_id=trip.route_id or None,
                direction_id=_direction(trip.direction_id)
                if trip.HasField("direction_id")
                else None,
                start_date=trip.start_date or None,
                start_time=trip.start_time or None,
                relationship=trip.schedule_relationship,
                published_at=source_second(update.timestamp, feed_second, capture_second),
                delay=update.delay if update.HasField("delay") else None,
                stops=stops,
            )
        )
    return tuple(rows)


def combined_feed(feeds: Mapping[str, FeedStatus], family: str) -> FeedStatus | None:
    """One status for every endpoint of a family: as fresh as its stalest endpoint.

    A family published from several endpoints is complete only when each one is,
    so the combined capture and source times are the oldest, and a read failure
    of any endpoint is a failure of the family. When endpoints poll at different
    cadences, ``fresh_for_seconds`` tracks the earliest member expiry relative
    to the oldest capture/source timestamp.
    """
    members = [feed for feed in feeds.values() if feed.family == family]
    if len(members) <= 1:
        return members[0] if members else None
    captured = [feed.captured_at for feed in members]
    sources = [feed.source_at or feed.captured_at for feed in members]
    oldest_captured = None if None in captured else min(captured, key=_utc_key)
    oldest_source = None if None in sources else min(sources, key=_utc_key)
    if oldest_captured is not None and oldest_source is not None:
        cap_expiry = min(
            _utc_key(feed.captured_at) + timedelta(seconds=feed.fresh_for_seconds)
            for feed in members
        )
        src_expiry = min(
            _utc_key(feed.source_at or feed.captured_at) + timedelta(seconds=feed.fresh_for_seconds)
            for feed in members
        )
        fresh_for = max(
            0,
            min(
                int((cap_expiry - _utc_key(oldest_captured)).total_seconds()),
                int((src_expiry - _utc_key(oldest_source)).total_seconds()),
            ),
        )
    else:
        fresh_for = min(feed.fresh_for_seconds for feed in members)
    return replace(
        members[0],
        captured_at=oldest_captured,
        source_at=oldest_source,
        fresh_for_seconds=fresh_for,
        read_failed=any(feed.read_failed for feed in members),
        expected_every_seconds=max(
            feed.expected_every_seconds or 0 for feed in members
        ) or None,
        bytes=None
        if any(feed.bytes is None for feed in members)
        else sum(feed.bytes or 0 for feed in members),
    )


def _active_trip_feed(feeds: Mapping[str, FeedStatus], idle: set[str]) -> FeedStatus | None:
    """Combined trip_updates status over non-idle endpoints, falling back if all are idle."""
    active = {key: feed for key, feed in feeds.items() if key not in idle}
    return combined_feed(active, "trip_updates") or combined_feed(feeds, "trip_updates")


def _utc_key(value: str | None) -> datetime:
    assert value is not None
    return datetime.fromisoformat(value)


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


def _public_trip_updates(
    updates: Sequence[LiveTripUpdate], feed: FeedStatus
) -> tuple[LiveTripUpdate, ...]:
    # Keep the complete capture through delay matching so expiry can be
    # distinguished from a missing prediction. Trim the packed answer only.
    assert feed.captured_at is not None
    captured = datetime.fromisoformat(feed.captured_at)
    tolerance = max(120, feed.fresh_for_seconds + feed.source_lag_seconds)
    cutoff = captured.timestamp() - tolerance
    return tuple(
        replace(
            row,
            published_at=None,
            stops=tuple(
                stop
                for stop in row.stops
                if (stamp := last_prediction_time(stop)) is None or stamp >= cutoff
            ),
        )
        for row in updates
    )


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
) -> LooseCapture | None:
    if state is None:
        return None
    updated_at, feeds = state
    if updated_at > now + _CAPTURE_STATE_FUTURE_SKEW:
        return None
    max_age = max(2 * cadence, fresh_for)
    if (now - updated_at).total_seconds() > max_age:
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
        or (now - captured).total_seconds() > max_age
    ):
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


def _latest(
    raw: BronzeStorage,
    prefix: str,
    city: str,
    endpoint: str,
    family: str,
    now: datetime,
) -> LooseCapture | None:
    recent = _recent(raw, prefix, city, endpoint, family, now)
    return recent[0] if recent else None


def _recent(
    raw: BronzeStorage,
    prefix: str,
    city: str,
    endpoint: str,
    family: str,
    now: datetime,
    limit: int = READ_FALLBACKS,
) -> list[LooseCapture]:
    """Up to ``limit`` captures from this or the previous UTC hour, newest first."""
    found: list[LooseCapture] = []
    for hour in (now, now - timedelta(hours=1)):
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


def _publish(
    destination: BronzeStorage,
    key: str,
    body: bytes,
    mime: str = "application/json",
) -> str:
    return destination.put_overwrite(key, body, content_type=mime)


def _publish_if_changed(
    destination: BronzeStorage,
    key: str,
    body: bytes,
    published: dict[str, tuple[str, str]] | None,
    *,
    mime: str = "application/json",
    content_digest: str | None = None,
    publish: PublishFn = _publish,
) -> tuple[str, bool]:
    digest = content_digest if content_digest is not None else sha256(body).hexdigest()
    if published is not None:
        cached = published.get(key)
        if cached is not None and cached[0] == digest:
            return cached[1], False
    etag = publish(destination, key, body, mime)
    if published is not None:
        published[key] = (digest, etag)
    return etag, True


@dataclass(frozen=True)
class PublicLiveDirectory(LocalBronzeStorage):
    """The local live/v2 tree the live origin serves read-only.

    Each file appears whole through a same-directory rename, readable by the origin's
    separate account (files 0644, directories 0755 under the service umask).
    """

    def put_overwrite(
        self, storage_path: str, body: bytes, *, content_type: str = "application/json"
    ) -> str:
        del content_type
        self.root.mkdir(mode=0o755, parents=True, exist_ok=True)
        target, _ = self._validated_destination(storage_path)
        target.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
        # A leading dot keeps partial files out of the origin and out of bundle pruning.
        temporary = target.with_name(f".{target.name}.{uuid4().hex}.tmp")
        try:
            with temporary.open("xb") as stream:
                stream.write(body)
                stream.flush()
                os.fsync(stream.fileno())
            os.chmod(temporary, 0o644)
            os.replace(temporary, target)
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise
        return f'"{md5(body, usedforsecurity=False).hexdigest()}"'


@dataclass
class BundleState:
    """Content-addressed trip bundles one destination holds, oldest generation first."""

    written: dict[str, datetime] = field(default_factory=dict)
    generations: list[str] = field(default_factory=list)
    active: str | None = None

    def use(self, name: str) -> None:
        self.active = name
        if name in self.generations:
            self.generations.remove(name)
        self.generations.append(name)


def _bundle_key(prefix: str, city: str, name: str) -> str:
    return f"{prefix}live/v2/bundles/{city}/{name}"


def _prune_bundles(
    storage: BronzeStorage,
    prefix: str,
    city: str,
    state: BundleState,
    keep: int = BUNDLE_GENERATIONS,
) -> list[str]:
    """Delete bundles older than the newest ``keep`` generations; return removed names.

    The served directory is scanned, so bundles an earlier process left are pruned too.
    Elsewhere only generations this process replaced are deleted, without listing; the
    storage expiry rule on ``live/v2/bundles/`` removes anything a restart leaves behind.
    """
    kept = set(state.generations[-keep:])
    if isinstance(storage, PublicLiveDirectory):
        folder = storage.root / _bundle_key(prefix, city, "")
        others: list[tuple[int, str]] = []
        if folder.is_dir():
            for path in folder.iterdir():
                if path.name in kept or BUNDLE_NAME.fullmatch(path.name) is None:
                    continue
                try:
                    stat = path.lstat()
                except FileNotFoundError:
                    continue
                others.append((stat.st_mtime_ns, path.name))
        # Bundles from an earlier process fill any free slots, newest first.
        others.sort(reverse=True)
        removed = [name for _, name in others[max(0, keep - len(kept)) :]]
    else:
        removed = [name for name in state.generations[:-keep] if name not in kept]
    for name in removed:
        key = _bundle_key(prefix, city, name)
        state.written.pop(key, None)
        storage.delete_overwritable(key)
    del state.generations[:-keep]
    return removed


def _bundle_refresh_due(target: PublishTarget, city: str, now: datetime) -> bool:
    if target.bundles is None or target.bundles.active is None:
        return False
    key = _bundle_key(target.prefix, city, target.bundles.active)
    written = target.bundles.written.get(key)
    if written is None or (now - written).total_seconds() >= BUNDLE_REFRESH_SECONDS:
        return True
    return not target.storage.is_remote and not target.storage.exists(key)


@dataclass
class PublishTarget:
    """One place the live contract is written, with its own change tracking."""

    storage: BronzeStorage
    prefix: str
    every_seconds: int | None = None
    heartbeat_seconds: int | None = None
    bundles: BundleState | None = None
    legacy_bundle: bool = True
    published: dict[str, tuple[str, str]] = field(default_factory=dict)
    previous_trips: tuple[tuple[LiveTripUpdate, ...], FeedStatus] | None = None
    last_published: datetime | None = None
    snapshot_published_at: datetime | None = None
    trips_published_at: datetime | None = None

    def due(self, now: datetime) -> bool:
        return (
            not self.every_seconds
            or self.last_published is None
            or (now - self.last_published).total_seconds() >= self.every_seconds
        )

    def heartbeat_due(self, last: datetime | None, now: datetime) -> bool:
        return self.heartbeat_seconds is not None and (
            last is None or (now - last).total_seconds() >= self.heartbeat_seconds
        )


class LivePublisher:
    def __init__(
        self,
        manifest: ProviderManifest,
        raw: BronzeStorage,
        prefix: str = "",
        *,
        capture_state: Path | None = None,
        clock: Callable[[], datetime] | None = None,
        sleep: Callable[[float], None] | None = None,
        publish: PublishFn | None = None,
        raw_spool: Path | None = None,
    ):
        self.manifest = manifest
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
        self._publish: PublishFn = publish if publish is not None else _publish
        self.feeds = capture_feeds(manifest)
        self.alerts = alert_sources(manifest)
        self.captures: dict[str, Observation] = {}
        self.checked: dict[str, datetime] = {}
        self.failures: set[str] = set()
        self._route_types: Mapping[str, int] = {}
        # Scheduled trips and routes of the loaded service days, to complete
        # realtime descriptors that omit a trip_id or carry a route short name.
        self._scheduled_trips: frozenset[str] = frozenset()
        self._trip_routes: Mapping[str, str] = {}
        # Trips of lines without live data, so trip-only gap vehicles stay out.
        self._excluded_trips: frozenset[str] = frozenset()
        self._route_identity = RouteIdentity()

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
            if (
                new_trips != self._scheduled_trips
                or new_trip_routes != self._trip_routes
                or new_excluded != self._excluded_trips
            ):
                self._scheduled_trips = new_trips
                self._trip_routes = new_trip_routes
                self._excluded_trips = new_excluded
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
            return Observation(
                capture.captured_at_utc,
                poll.feed_timestamp_utc,
                self._route_identity.resolve_alerts(records),
                len(capture.payload),
            )
        poll, message = read_capture(capture, {})
        if message is None or message.header.incrementality == FeedHeader.DIFFERENTIAL:
            raise ValueError("Expected a full realtime capture")
        resolve_trip_ids(message.entity, self._scheduled_trips.__contains__)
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
            )
            if capture.family == "vehicle_positions"
            else _trip_updates(message, capture.captured_at_utc, poll.feed_timestamp_utc)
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
                    "Unreadable capture %s skipped (%s)",
                    capture.key.rsplit("/", 1)[-1],
                    type(exc).__name__,
                )
        # A newer capture that cannot be read leaves the last good one in use; only
        # a feed with no good capture, or a run of unreadable ones, is a failure.
        if error is not None and (observed is None or len(tried) >= READ_FALLBACKS):
            raise error
        return None

    def _spool_recent(
        self, city: str, endpoint: str, family: str, now: datetime, max_age: float
    ) -> tuple[BronzeStorage, list[LooseCapture]] | None:
        if self.raw_spool is None or not (self.raw_spool / city / endpoint).is_dir():
            return None
        spool = LocalBronzeStorage(storage_backend="local", root=self.raw_spool)
        try:
            recent = _recent(spool, "", city, endpoint, family, now)
        except OSError:
            return None
        fresh = [item for item in recent if (now - item.captured).total_seconds() <= max_age]
        return (spool, fresh) if fresh else None

    def poll(self, now: datetime) -> LiveSnapshot:
        city = self.manifest.provider.provider_id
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
            interval = self.manifest.feeds[endpoint].refresh_interval_seconds
            fresh_for = max(60, 3 * interval)
            observed = self.captures.get(endpoint)
            if (
                endpoint not in self.checked
                or (now - self.checked[endpoint]).total_seconds() >= cadence
            ):
                self.checked[endpoint] = now
                local = self._spool_recent(
                    city, endpoint, family, now, max(2 * cadence, fresh_for)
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
                            "Live spool read failed for %s/%s (%s); reading raw storage",
                            city,
                            endpoint,
                            type(error).__name__,
                        )
                        local = None
                if local is None:
                    if not capture_state_loaded:
                        capture_state_doc = _read_capture_state(self.capture_state, city)
                        capture_state_loaded = True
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
                        ) -> Iterator[LooseCapture]:
                            # The worker's pointer saves a listing until it is unreadable.
                            if pointed is not None:
                                yield pointed
                            yield from _recent(self.raw, self.prefix, city, endpoint, family, now)

                        newer = self._read_recent(self.raw, candidates(), observed)
                        if newer is not None:
                            observed = newer
                            self.captures[endpoint] = observed
                        self.failures.discard(endpoint)
                    except (OSError, ValueError, OverflowError) as error:
                        self.failures.add(endpoint)
                        LOGGER.warning(
                            "Live capture read failed for %s/%s (%s)",
                            city,
                            endpoint,
                            type(error).__name__,
                        )
            feeds[endpoint] = FeedStatus(
                family=family,
                captured_at=_iso(observed.captured) if observed else None,
                source_at=_iso(observed.source_time) if observed else None,
                fresh_for_seconds=fresh_for,
                source_lag_seconds=self.manifest.provider.live_source_lag_seconds,
                read_failed=endpoint in self.failures,
                expected_every_seconds=interval,
                bytes=observed.payload_bytes if observed else None,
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
        return LiveSnapshot(
            city=city,
            stable_vehicle_ids=self.manifest.public.stable_vehicle_ids,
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
        reporting = TripReporting(self.manifest.provider.live_source_lag_seconds)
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
            trip_feed = _active_trip_feed(result.feeds, idle)
            updates = result.trip_updates
            positions = result.vehicle_positions
            publication = None
            if updates is not None and trip_feed is not None and trip_feed.captured_at:
                publication = _inspect_trip_publication(
                    schedule.workspace,
                    self.manifest.provider.provider_id,
                    trip_feed,
                    updates,
                    positions,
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
        if not self.manifest.public.enabled or not self.manifest.provider.is_active:
            raise ValueError("Live publication requires an active public city")
        if r2_fallback_seconds < 0:
            raise ValueError("The fallback interval cannot be negative")
        targets = (
            [PublishTarget(destination, prefix)]
            if local is None
            else [
                PublishTarget(
                    local,
                    "",
                    heartbeat_seconds=LOCAL_HEARTBEAT_SECONDS,
                    bundles=BundleState(),
                    legacy_bundle=False,
                ),
                # Readers deployed before bundles still range trips.bin with the index ETag.
                PublishTarget(
                    destination,
                    prefix,
                    every_seconds=r2_fallback_seconds,
                    bundles=BundleState(),
                ),
            ]
        )
        with self._schedule_workspace() as schedule:
            self._run(targets, schedule, once=once, require_captures=require_captures)

    def _run(
        self,
        targets: Sequence[PublishTarget],
        schedule: LiveTripSchedule,
        *,
        once: bool,
        require_captures: bool,
    ) -> None:
        city = self.manifest.provider.provider_id
        reporting = TripReporting(self.manifest.provider.live_source_lag_seconds)
        last_snapshot_digest: str | None = None
        snapshot_changed_at: datetime | None = None
        last_trips_signature: tuple[tuple[LiveTripUpdate, ...], FeedStatus] | None = None
        trips_changed_at: datetime | None = None
        while True:
            failed = False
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
                    if not movement or any(
                        not feed.captured_at or feed.read_failed for feed in movement
                    ):
                        raise ValueError("No complete movement capture for dry check")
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
                trip_feed = _active_trip_feed(snapshot.feeds, idle)
                updates = snapshot.trip_updates
                if updates is not None and trip_feed is not None and trip_feed.captured_at:
                    updates = _public_trip_updates(updates, trip_feed)
                encoded = encode(snapshot.to_public_wire())
                content_digest = sha256(encoded).hexdigest()
                if content_digest != last_snapshot_digest or snapshot_changed_at is None:
                    last_snapshot_digest = content_digest
                    snapshot_changed_at = now
                trips_signature = (
                    (updates, trip_feed)
                    if updates is not None and trip_feed is not None
                    else None
                )
                if trips_signature != last_trips_signature or trips_changed_at is None:
                    last_trips_signature = trips_signature
                    trips_changed_at = now
                for target in targets:
                    if not target.due(now):
                        continue
                    try:
                        self._publish_target(
                            target,
                            city,
                            now,
                            encoded,
                            content_digest,
                            snapshot_changed_at,
                            trip_feed,
                            updates,
                            trips_changed_at,
                            snapshot,
                        )
                    except (OSError, BotoCoreError, ClientError, ValueError) as error:
                        failed = True
                        LOGGER.error(
                            "Live publication failed for %s (%s)", city, type(error).__name__
                        )
                    else:
                        target.last_published = now
            except (OSError, BotoCoreError, ClientError, ValueError) as error:
                failed = True
                LOGGER.error("Live publication failed for %s (%s)", city, type(error).__name__)
            if once:
                if failed:
                    raise SystemExit(1) from None
                return
            self._sleep(MOTION_POLL_SECONDS)

    def _publish_target(
        self,
        target: PublishTarget,
        city: str,
        now: datetime,
        encoded: bytes,
        content_digest: str,
        snapshot_changed_at: datetime,
        trip_feed: FeedStatus | None,
        updates: tuple[LiveTripUpdate, ...] | None,
        trips_changed_at: datetime,
        snapshot: LiveSnapshot,
    ) -> None:
        snapshot_key = f"{target.prefix}live/v2/{city}.json"
        cached = target.published.get(snapshot_key)
        changed = cached is None or cached[0] != content_digest
        heartbeat = target.heartbeat_due(target.snapshot_published_at, now)
        if changed or heartbeat:
            data_stamp = encode(_iso(snapshot_changed_at))
            fresh_stamp = encode(_iso(now)) if target.heartbeat_seconds is not None else data_stamp
            body = (
                encoded[:-1]
                + b',"published_at":'
                + data_stamp
                + b',"published_at_utc":'
                + fresh_stamp
                + b"}"
            )
            if len(body) > MAX_SNAPSHOT_BYTES:
                raise ValueError("Live snapshot exceeds the publication size limit")
            if changed:
                _, wrote = _publish_if_changed(
                    target.storage,
                    snapshot_key,
                    body,
                    target.published,
                    content_digest=content_digest,
                    publish=self._publish,
                )
                if wrote:
                    LOGGER.info("Published %s live snapshot (%s bytes)", city, len(body))
            else:
                etag = self._publish(target.storage, snapshot_key, body, "application/json")
                target.published[snapshot_key] = (content_digest, etag)
            target.snapshot_published_at = now
        if updates is None or trip_feed is None:
            return
        signature = (updates, trip_feed)
        trips_changed = signature != target.previous_trips
        trips_heartbeat = target.heartbeat_due(target.trips_published_at, now)
        bundle_due = _bundle_refresh_due(target, city, now)
        if not trips_changed and not trips_heartbeat and not bundle_due:
            return
        index_stamp = now if target.heartbeat_seconds is not None else trips_changed_at
        _publish_trip_scopes(
            target.storage,
            target.prefix,
            city,
            trip_feed,
            updates,
            snapshot.vehicle_positions,
            published=target.published,
            publish=self._publish,
            now=now,
            published_at_utc=index_stamp,
            bundles=target.bundles,
            legacy=target.legacy_bundle,
        )
        target.previous_trips = signature
        target.trips_published_at = now
        if not trips_changed or target.bundles is None:
            return
        # The new index is already in place, so older generations can go. A failed delete
        # is retried with the next publication and never withholds this one.
        try:
            _prune_bundles(target.storage, target.prefix, city, target.bundles)
        except (OSError, BotoCoreError, ClientError, ValueError) as error:
            LOGGER.warning("Live bundle pruning failed for %s (%s)", city, type(error).__name__)


def _scheduled_snapshot(
    snapshot: LiveSnapshot,
    schedule: LiveTripSchedule,
    reporting: TripReporting,
    now: datetime,
    *,
    manifest: ProviderManifest | None = None,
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
        excluded = manifest.realtime.excluded_route_ids(days[today].route_types)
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
        LOGGER.warning("Live scheduled calls unavailable (%s)", type(error).__name__)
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
    return replace(
        snapshot,
        silent=counts,
        schedule=days[today].evidence if today in days else None,
        vehicle_positions=projected_vehicles,
        trip_updates=projected_updates,
    )


def idle_endpoints(
    manifest: ProviderManifest,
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
        for key, feed in manifest.feeds.items()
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


def _publish_trip_scopes(
    destination: BronzeStorage,
    prefix: str,
    city: str,
    feed: FeedStatus,
    updates: Sequence[LiveTripUpdate],
    vehicles: Sequence[LiveVehiclePosition] | None,
    *,
    published: dict[str, tuple[str, str]] | None = None,
    publish: PublishFn = _publish,
    now: datetime | None = None,
    published_at_utc: datetime | None = None,
    bundles: BundleState | None = None,
    legacy: bool = True,
) -> tuple[int, int]:
    """Write the ranged trip bundle, then the index that points to it.

    With ``bundles``, the bundle is immutable at ``live/v2/bundles/{city}/trips.<sha12>.bin``
    and the index names it; with ``legacy``, ``trips.bin`` and its ETag are kept as well.
    """
    scoped = trip_partitions(updates, vehicles)
    if len(scoped.body) > MAX_TRIP_BUNDLE_BYTES:
        raise ValueError("Live trips exceed the publication size limit")
    trip_prefix = f"{prefix}live/v2/{city}/trips"
    etag = None
    bundle = None
    if bundles is not None:
        if scoped.body:
            bundle = f"trips.{sha256(scoped.body).hexdigest()[:12]}.bin"
            key = _bundle_key(prefix, city, bundle)
            stamp = now if now is not None else datetime.now(UTC)
            written = bundles.written.get(key)
            if (
                written is None
                or (stamp - written).total_seconds() >= BUNDLE_REFRESH_SECONDS
                or (not destination.is_remote and not destination.exists(key))
            ):
                publish(destination, key, scoped.body, "application/octet-stream")
                bundles.written[key] = stamp
            bundles.use(bundle)
        else:
            bundles.active = None
    if scoped.body and legacy:
        etag, _ = _publish_if_changed(
            destination,
            f"{trip_prefix}.bin",
            scoped.body,
            published,
            mime="application/octet-stream",
            publish=publish,
        )
    document: dict[str, object] = {
        "version": 2,
        "city": city,
        "feed": feed.to_wire(),
        "etag": etag,
    }
    if bundles is not None:
        document["bundle"] = bundle
    document["ranges"] = scoped.ranges
    index_stamp = published_at_utc if published_at_utc is not None else now
    if bundles is not None and index_stamp is not None:
        document["published_at_utc"] = _iso(index_stamp)
    index = encode(document)
    if len(index) > MAX_SNAPSHOT_BYTES:
        raise ValueError("Live trip index exceeds the publication size limit")
    _publish_if_changed(destination, f"{trip_prefix}.json", index, published, publish=publish)
    return len(scoped.body), len(index)


def _inspect_trip_publication(
    workspace: Path,
    city: str,
    feed: FeedStatus,
    updates: Sequence[LiveTripUpdate],
    vehicles: Sequence[LiveVehiclePosition] | None,
) -> dict[str, object]:
    started = time.perf_counter()
    updates = _public_trip_updates(updates, feed)
    dest = LocalBronzeStorage("inspect", workspace / "publication")
    bundle, index = _publish_trip_scopes(dest, "", city, feed, updates, vehicles)
    seconds = round(time.perf_counter() - started, 3)
    stops = 0
    scheduled = 0
    samples: dict[str, dict[str, object]] = {}
    for trip in updates:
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
        "trips": len(updates),
        "stops": stops,
        "stops_with_schedule": scheduled,
        "trips_with_headsign": sum(trip.trip_headsign is not None for trip in updates),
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
    parser.add_argument("--require-captures", action="store_true")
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
        and raw.is_remote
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
