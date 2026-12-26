"""Typed internal live-snapshot models and wire-format encoders."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta

from transit_ops.realtime_decode import bounded_predicted_second


@dataclass(frozen=True, slots=True)
class FeedPause:
    """A planned quiet-hours pause window with server-computed local offsets."""

    from_at: str
    until: str

    def to_wire(self) -> dict[str, str]:
        return {"from": self.from_at, "until": self.until}


@dataclass(frozen=True, slots=True)
class FeedStatus:
    family: str
    captured_at: str | None
    source_at: str | None
    fresh_for_seconds: int
    source_lag_seconds: int
    read_failed: bool
    expected_every_seconds: int | None = None
    bytes: int | None = None
    # When the capture worker last asked the source, and, when that attempt failed
    # on the source's side, "source_unreadable" (it answered with a file that is
    # not a readable feed) or "source_unreachable" (it did not deliver a complete
    # file). Both are None when unknown or when the gap is on this side.
    attempted_at: str | None = None
    attempt_failure: str | None = None
    idle: bool = False
    # Present only during a declared quiet_hours pause (no interval_seconds), carrying
    # ISO timestamps with the provider's server-computed local UTC offset.
    paused: FeedPause | None = None

    def to_wire(self) -> dict[str, object]:
        wire: dict[str, object] = {
            "family": self.family,
            "captured_at": self.captured_at,
            "source_at": self.source_at,
            "fresh_for_seconds": self.fresh_for_seconds,
            "source_lag_seconds": self.source_lag_seconds,
            "read_failed": self.read_failed,
            "expected_every_seconds": self.expected_every_seconds,
            "bytes": self.bytes,
        }
        # Optional and left out when unknown, so answers without them stay as they were.
        if self.attempted_at is not None:
            wire["attempted_at"] = self.attempted_at
        if self.attempt_failure is not None:
            wire["attempt_failure"] = self.attempt_failure
        if self.idle:
            wire["idle"] = True
        if self.paused is not None:
            wire["paused"] = self.paused.to_wire()
        return wire


def _utc_key(value: str | None) -> datetime:
    assert value is not None
    return datetime.fromisoformat(value)


def _stale(feed: FeedStatus, now: datetime) -> bool:
    if feed.captured_at is None:
        return True
    if (now - _utc_key(feed.captured_at)).total_seconds() >= feed.fresh_for_seconds:
        return True
    source = feed.source_at or feed.captured_at
    return (now - _utc_key(source)).total_seconds() >= (
        feed.fresh_for_seconds + feed.source_lag_seconds
    )


def _capture_order(feed: FeedStatus) -> tuple[bool, datetime]:
    if feed.captured_at is None:
        return (False, datetime.min.replace(tzinfo=UTC))
    return (True, _utc_key(feed.captured_at))


def _family_failure(members: list[FeedStatus], now: datetime | None) -> str | None:
    """The source's failure for a family, only when no stale endpoint lacks one.

    With ``now``, every stale endpoint must have a source failure and at least one
    endpoint must have a source failure; the reason is taken from the member with
    the oldest capture among those with a source failure. Without ``now``, every
    endpoint must have failed on the source's side.
    """
    if now is None:
        if any(feed.attempt_failure is None for feed in members):
            return None
        return min(members, key=_capture_order).attempt_failure
    if any(_stale(feed, now) and feed.attempt_failure is None for feed in members):
        return None
    failed = [feed for feed in members if feed.attempt_failure is not None]
    if not failed:
        return None
    return min(failed, key=_capture_order).attempt_failure


def combined_feed(
    feeds: Mapping[str, FeedStatus], family: str, now: datetime | None = None
) -> FeedStatus | None:
    """One status for every endpoint of a family: as fresh as its stalest endpoint.

    A family published from several endpoints is complete only when each one is,
    so the combined capture and source times are the oldest, and a read failure
    of any endpoint is a failure of the family. When endpoints poll at different
    cadences, ``fresh_for_seconds`` tracks the earliest member expiry relative
    to the oldest capture/source timestamp. The family's last attempt is its
    oldest endpoint's, and it names the source's failure when no endpoint that is
    stale at ``now`` lacks one and at least one endpoint failed on the source's
    side.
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
    attempts = [feed.attempted_at for feed in members]
    pauses = [feed.paused for feed in members]
    combined_pause: FeedPause | None = None
    if all(pause is not None for pause in pauses):
        non_none = [pause for pause in pauses if pause is not None]
        start = max(non_none, key=lambda item: _utc_key(item.from_at)).from_at
        end = min(non_none, key=lambda item: _utc_key(item.until)).until
        if _utc_key(start) < _utc_key(end):
            combined_pause = FeedPause(from_at=start, until=end)
    return replace(
        members[0],
        captured_at=oldest_captured,
        source_at=oldest_source,
        fresh_for_seconds=fresh_for,
        read_failed=any(feed.read_failed for feed in members),
        expected_every_seconds=max(
            feed.expected_every_seconds or 0 for feed in members
        )
        or None,
        bytes=None
        if any(feed.bytes is None for feed in members)
        else sum(feed.bytes or 0 for feed in members),
        attempted_at=None if None in attempts else min(attempts, key=_utc_key),
        attempt_failure=_family_failure(members, now),
        paused=combined_pause,
    )


@dataclass(frozen=True, slots=True)
class LiveStopUpdate:
    stop_id: str | None = None
    sequence: int | None = None
    arrival: int | None = None
    departure: int | None = None
    arrival_delay: int | None = None
    departure_delay: int | None = None
    relationship: int = 0
    scheduled_arrival: int | None = None
    scheduled_departure: int | None = None
    expired_at: int | None = None

    def predicted_arrival(self) -> int | None:
        """The feed's arrival time, or its timetable time plus a delay-only prediction."""
        return bounded_predicted_second(self.arrival, self.arrival_delay, self.scheduled_arrival)

    def predicted_departure(self) -> int | None:
        """The feed's departure time, or its timetable time plus a delay-only prediction."""
        return bounded_predicted_second(
            self.departure, self.departure_delay, self.scheduled_departure
        )

    def last_prediction_time(self) -> int | None:
        arrival, departure = self.predicted_arrival(), self.predicted_departure()
        if arrival is None:
            return self.expired_at if departure is None else departure
        return arrival if departure is None else max(arrival, departure)

    def to_wire(self) -> dict[str, object]:
        return {
            "stop_id": self.stop_id,
            "sequence": self.sequence,
            "arrival": self.arrival,
            "departure": self.departure,
            "arrival_delay": self.arrival_delay,
            "departure_delay": self.departure_delay,
            "relationship": self.relationship,
            "scheduled_arrival": self.scheduled_arrival,
            "scheduled_departure": self.scheduled_departure,
        }


@dataclass(frozen=True, slots=True)
class LiveTripUpdate:
    trip_id: str
    route_id: str | None = None
    direction_id: int | None = None
    start_date: str | None = None
    start_time: str | None = None
    relationship: int = 0
    delay: int | None = None
    stops: tuple[LiveStopUpdate, ...] = ()
    published_at: int | None = None
    trip_headsign: str | None = None
    scheduled_start: int | None = None
    scheduled_origin: str | None = None

    def to_wire(self) -> dict[str, object]:
        return {
            "trip_id": self.trip_id,
            "route_id": self.route_id,
            "direction_id": self.direction_id,
            "start_date": self.start_date,
            "start_time": self.start_time,
            "relationship": self.relationship,
            "delay": self.delay,
            "stops": [stop.to_wire() for stop in self.stops],
            "trip_headsign": self.trip_headsign,
            "scheduled_start": self.scheduled_start,
            "scheduled_origin": self.scheduled_origin,
        }


@dataclass(frozen=True, slots=True)
class LiveVehiclePosition:
    id: str = ""
    vehicle_id: str | None = None
    trip_id: str | None = None
    start_date: str | None = None
    start_time: str | None = None
    route_id: str | None = None
    direction_id: int | None = None
    latitude: float = 0.0
    longitude: float = 0.0
    bearing: float | None = None
    speed_mps: float | None = None
    stop_id: str | None = None
    stop_sequence: int | None = None
    status: int | None = None
    occupancy: int | None = None
    occupancy_percentage: int | None = None
    observed_at: str | None = None
    delay: int | None = None
    route_type: int | None = None
    label: str | None = None

    def to_wire(self) -> dict[str, object]:
        wire: dict[str, object] = {
            "id": self.id,
            "vehicle_id": self.vehicle_id,
            "trip_id": self.trip_id,
            "start_date": self.start_date,
            "start_time": self.start_time,
            "route_id": self.route_id,
            "direction_id": self.direction_id,
            "latitude": self.latitude,
            "longitude": self.longitude,
            "bearing": self.bearing,
            "speed_mps": self.speed_mps,
            "stop_id": self.stop_id,
            "stop_sequence": self.stop_sequence,
            "status": self.status,
            "occupancy": self.occupancy,
            "occupancy_percentage": self.occupancy_percentage,
            "observed_at": self.observed_at,
            "delay": self.delay,
            "route_type": self.route_type,
        }
        if self.label is not None:
            wire["label"] = self.label
        return wire


@dataclass(frozen=True, slots=True)
class ScheduleEvidence:
    captured_at: str | None
    effective_date: str
    bytes: int
    routes_total: int | None = None

    def to_wire(self) -> dict[str, object]:
        wire: dict[str, object] = {
            "captured_at": self.captured_at,
            "effective_date": self.effective_date,
            "bytes": self.bytes,
        }
        if self.routes_total is not None:
            wire["routes_total"] = self.routes_total
        return wire


@dataclass(frozen=True, slots=True)
class SilentTripSummary:
    scheduled_now: int | None = None
    non_responding: int | None = None
    cancelled_now: int | None = None
    non_responding_by_route: tuple[dict[str, object], ...] | None = None
    silent_trips: tuple[dict[str, object], ...] | None = None
    by_route_type: Mapping[str, Mapping[str, int]] | None = None

    def to_wire(self) -> dict[str, object]:
        return {
            "scheduled_now": self.scheduled_now,
            "non_responding": self.non_responding,
            "cancelled_now": self.cancelled_now,
            "non_responding_by_route": (
                list(self.non_responding_by_route)
                if self.non_responding_by_route is not None
                else None
            ),
            "silent_trips": (
                list(self.silent_trips) if self.silent_trips is not None else None
            ),
            "by_route_type": (
                {key: dict(counts) for key, counts in self.by_route_type.items()}
                if self.by_route_type is not None
                else None
            ),
        }


UNMEASURED = SilentTripSummary()


@dataclass(frozen=True, slots=True)
class LiveSnapshot:
    city: str
    stable_vehicle_ids: bool | None
    feeds: Mapping[str, FeedStatus]
    vehicle_positions: tuple[LiveVehiclePosition, ...] | None
    trip_updates: tuple[LiveTripUpdate, ...] | None
    alerts: tuple[dict[str, object], ...] | None
    silent: SilentTripSummary = UNMEASURED
    schedule: ScheduleEvidence | None = None

    def to_public_wire(self) -> dict[str, object]:
        return {
            "version": 2,
            "city": self.city,
            "stable_vehicle_ids": self.stable_vehicle_ids,
            "feeds": {key: status.to_wire() for key, status in self.feeds.items()},
            "vehicle_positions": (
                [vehicle.to_wire() for vehicle in self.vehicle_positions]
                if self.vehicle_positions is not None
                else None
            ),
            "alerts": list(self.alerts) if self.alerts is not None else None,
            **self.silent.to_wire(),
            "schedule": self.schedule.to_wire() if self.schedule is not None else None,
        }
