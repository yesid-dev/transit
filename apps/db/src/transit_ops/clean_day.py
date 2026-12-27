"""Derive one service day's event rows from pinned schedule and capture evidence."""

from bisect import bisect_left, bisect_right
from collections import Counter
from collections.abc import Callable, Collection, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime, timedelta
from functools import cache
from math import cos, inf, radians
from pathlib import Path
from struct import Struct
from tempfile import TemporaryDirectory
from typing import BinaryIO, Literal, NamedTuple
from zoneinfo import ZoneInfo

from google.transit.gtfs_realtime_pb2 import (
    FeedHeader,
    FeedMessage,
    TripDescriptor,
    TripUpdate,
    VehiclePosition,
)

from transit_ops.capture_coverage.rules import (
    USABLE_SPACING_MAX_SECONDS,
    CoveredInterval,
    Feed,
    PollFacts,
    covered_intervals,
    intersect_intervals,
    union_intervals,
    usable_polls,
)
from transit_ops.clean_day_alerts import AlertVersion
from transit_ops.clean_day_realtime import (
    DayCapture,
    FeedPoll,
    VehicleStateInterval,
    distance_metres,
    read_capture,
    vehicle_reading,
)
from transit_ops.core.models import SourceFormat
from transit_ops.gtfs.rt_identity import RouteIdentity, resolve_trip_ids
from transit_ops.gtfs.rt_scope import RealtimeScope
from transit_ops.gtfs.trip_identity import reported_service_date, resolve_trip_instance
from transit_ops.gtfs.types import validate_wgs84_position
from transit_ops.gtfs.vehicle_instance_rule import (
    SANITY_DELAY_SECONDS,
    TripInstance,
    VehicleDescriptor,
)
from transit_ops.providers.formats import decode_gtfs_rt
from transit_ops.providers.schedule import ScheduledStop
from transit_ops.providers.schedule_archive import ArchiveScheduleContext
from transit_ops.providers.schedule_ids import PrefixSummary
from transit_ops.realtime_decode import (
    RecordTripUpdate,
    RecordVehicle,
    StopCallIndex,
    StopMatchKind,
    StopNumbering,
    decode_stop_forecast,
    decode_stop_sample,
    decode_trip_direction,
    iter_record_trip_updates,
    iter_record_vehicles,
    source_second,
    unique_vehicle_labels,
    valid_direction_id,
)
from transit_ops.realtime_decode import (
    position_coords as position_coords,
)

# Allow normal GPS and platform-coordinate error on these urban networks while
# requiring proximity on the scale of a stop, rather than a route segment.
STOPPED_AT_RADIUS_METRES = 50
# A feed reports its vehicles stopped at stops when at least this share of its vehicle
# readings say STOPPED_AT; GPS near a stop then adds no evidence. On 2026-12-16, feeds
# reporting at stops measured 7% to 39%, while feeds reporting it only now and then
# measured below 0.3%, so one stray report no longer stands for a whole day's feed.
STOPPED_FEED_MIN_SHARE = 0.01
# A forecast whose estimated time already passed by more than this when published is
# a retroactive estimate rather than a pre-arrival forecast.
FORECAST_PAST_TOLERANCE_SECONDS = 30
# Allow two p90 fix intervals at the measured slower feed cadence.
GPS_ENTRY_MAX_GAP_SECONDS = 160
# Require several opportunities to see early reporting around departure, even
# for short trips, at normal 20 to 60 second feed cadences.
ABSENCE_LEAD_SECONDS = 300
CLEANING_VERSION = "14"
MAX_SEGMENT_RUN_MULTIPLE = 5
PREDICTION_HORIZONS_MINUTES = (1, 3, 5, 10, 15, 20, 30)
_PREDICTION_HORIZONS_SECONDS = tuple(minutes * 60 for minutes in PREDICTION_HORIZONS_MINUTES)
_PREDICTION_LIMIT_SECONDS = 40 * 60
_CAPTURE_FRAME = Struct(">qQ")  # capture second and payload length
_UTC_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
_LAST_TIMESTAMP_SECOND = (datetime.max.replace(tzinfo=UTC) - _UTC_EPOCH) // timedelta(seconds=1)
REALTIME_FEEDS: tuple[Feed, ...] = ("trip_updates", "vehicle_positions")
_REMOVED = {TripDescriptor.CANCELED, TripDescriptor.DELETED}
_EXTRA = {
    TripDescriptor.ADDED,
    TripDescriptor.NEW,
    TripDescriptor.UNSCHEDULED,
    TripDescriptor.SCHEDULED,
}
_SKIPPED_OR_NO_DATA = {TripUpdate.StopTimeUpdate.SKIPPED, TripUpdate.StopTimeUpdate.NO_DATA}

type State = Literal["ran", "cancelled", "missing", "unconfirmed", "not_measured", "added"]
type StateReason = Literal["route_without_live_data", "capture_gap"]
type Basis = Literal[
    "vehicle_stopped", "vehicle_nearby", "trip_update_reported", "trip_update_passed"
]
type Event = Literal["arrival", "departure"]
type Row = tuple[object, ...]
_BASIS_RANK: dict[Basis, int] = {
    "vehicle_stopped": 0,
    "vehicle_nearby": 1,
    "trip_update_reported": 2,
    "trip_update_passed": 3,
}


class Reading(NamedTuple):
    second: int
    vehicle_id: str | None
    basis: Basis
    event: Event


type Prediction = tuple[int, int, str | None, Event]  # publication, estimate, vehicle, event


@dataclass(slots=True)
class Stop:
    stop_id: str
    arrival: int | None = None
    departure: int | None = None
    observed: Reading | None = None
    prediction: Prediction | None = None
    prediction_samples: list[tuple[int, int] | None] | None = None
    wheelchair_boarding: int | None = None

    def observe(self, reading: Reading) -> None:
        prior = self.observed
        if prior is None or (_BASIS_RANK[reading.basis], reading.second) < (
            _BASIS_RANK[prior.basis],
            prior.second,
        ):
            self.observed = reading


@dataclass(slots=True)
class Trip:
    route_id: str | None
    direction_id: int | None
    start: int | None
    stops: dict[int, Stop]
    end: int | None = None
    added: bool = False
    stop_index: StopCallIndex[tuple[int, Stop]] | None = None
    # How the feed numbers the stops. None on a timetable numbered 0, 1, 2, ... until a
    # trip update tells.
    numbering: StopNumbering | None = "timetable"
    first_capture: datetime | None = None
    last_capture: datetime | None = None
    # Source publication time and relationship from the latest trip update.
    relationship: tuple[int, int] | None = None
    cancellation_notice: datetime | None = None
    progress: dict[str, tuple[int, int]] = field(default_factory=dict)
    last_source: dict[str, int] = field(default_factory=dict)
    wheelchair_accessible: int | None = None
    block_id: str | None = None
    endpoints: tuple[int, int] | None = None
    origin_layovers: dict[str, Reading] = field(default_factory=dict)
    terminus: tuple[int, str] | None = None
    stop_geo: "StopGeometry | None" = None

    def locate_detailed(
        self,
        sequence: int | None,
        stop_id: str | None,
        *,
        allow_gapped_seq_fallback: bool = False,
    ) -> tuple[tuple[int, Stop] | None, StopMatchKind]:
        sid = stop_id or None
        if self.added:
            if sequence is None:
                return None, "no_schedule"
            stop = self.stops.get(sequence)
            if stop is None and sid is not None:
                stop = self.stops.setdefault(sequence, Stop(sid))
            if stop is not None and (sid is None or stop.stop_id == sid):
                return (sequence, stop), ("exact" if sid is not None else "single_field")
            return None, "no_schedule"
        if (
            self.numbering != "from_one"
            and sequence is not None
            and (stop := self.stops.get(sequence)) is not None
        ):
            if sid is None:
                return (sequence, stop), "single_field"
            if sid == stop.stop_id:
                return (sequence, stop), "exact"
        return self._index().resolve_detailed(
            sequence, sid, allow_gapped_seq_fallback=allow_gapped_seq_fallback
        )

    def _index(self) -> StopCallIndex[tuple[int, Stop]]:
        if self.stop_index is None:
            self.stop_index = StopCallIndex.from_calls(
                self.stops.items(), lambda item: item[0], lambda item: item[1].stop_id
            )
        return self.stop_index

    def learn_numbering(self, items: Iterable[TripUpdate.StopTimeUpdate]) -> None:
        """Learn from one trip update how the feed numbers this trip's stops.

        The timetable's numbers and an unclear numbering are final. An update that
        contradicts a count from 1 makes it unclear: the trip loses its later stops rather
        than read them wrong.
        """
        if self.numbering in ("timetable", "unclear"):
            return
        index = self._index()
        learned = index.numbering(
            (item.stop_sequence if item.HasField("stop_sequence") else None, item.stop_id)
            for item in items
        )
        if learned is None or learned == self.numbering:
            return
        counted_from_one = "from_one" in (self.numbering, learned)
        self.numbering = learned if self.numbering is None else "unclear"
        # A trip unclear from its first update may count like the timetable, so the stops
        # its feed names are matched as on any trip.
        if counted_from_one:
            self.stop_index = replace(index, feed_numbering=self.numbering)

    def locate(self, sequence: int | None, stop_id: str | None) -> tuple[int, Stop] | None:
        return self.locate_detailed(sequence, stop_id)[0]

    def discard_reversed_readings(self) -> None:
        candidates = [
            (seq, stop.observed) for seq, stop in self.stops.items() if stop.observed is not None
        ]
        sequences: list[int] = []
        seconds: list[int] = []
        for seq, reading in sorted(
            candidates, key=lambda pair: (_BASIS_RANK[pair[1].basis], pair[0])
        ):
            index = bisect_left(sequences, seq)
            if (index > 0 and seconds[index - 1] > reading.second) or (
                index < len(seconds) and seconds[index] < reading.second
            ):
                self.stops[seq].observed = None
            else:
                sequences.insert(index, seq)
                seconds.insert(index, reading.second)


class GPSFix(NamedTuple):
    trip_id: str
    service_date: date | None
    second: int
    latitude: float
    longitude: float


class NearbyStop(NamedTuple):
    sequence: int
    distance: float
    latitude: float
    longitude: float

    def entry_second(self, previous: GPSFix | None, second: int) -> int | None:
        if previous is None or not 0 < second - previous.second <= GPS_ENTRY_MAX_GAP_SECONDS:
            return None
        before = distance_metres(
            previous.latitude, previous.longitude, self.latitude, self.longitude
        )
        if before <= STOPPED_AT_RADIUS_METRES:
            return None
        fraction = (before - STOPPED_AT_RADIUS_METRES) / (before - self.distance)
        return round(previous.second + fraction * (second - previous.second))


@dataclass(slots=True)
class NearbyVisits:
    # Keep only forward visits by a single vehicle within this trip instance.
    sequence: int = -1
    second: int = -1
    readings: dict[int, int] = field(default_factory=dict)

    def record(self, stop: NearbyStop, second: int, previous: GPSFix | None, origin: int) -> None:
        if stop.sequence < self.sequence or second <= self.second:
            return
        if stop.sequence == origin:
            self.readings[origin] = second
        elif stop.sequence > self.sequence:
            entry = stop.entry_second(previous, second)
            if entry is not None:
                self.readings[stop.sequence] = entry
        self.sequence, self.second = stop.sequence, second

    def apply(self, trip: Trip, vehicle: str) -> None:
        assert trip.endpoints is not None
        origin = trip.endpoints[0]
        for seq, second in self.readings.items():
            if seq == origin and self.sequence == origin:
                continue
            event: Event = "departure" if seq == origin else "arrival"
            trip.stops[seq].observe(Reading(second, vehicle, "vehicle_nearby", event))


@dataclass(slots=True)
class NearbyFeed:
    visits: dict[tuple[str, str], NearbyVisits] = field(default_factory=dict)
    fixes: dict[str, GPSFix] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class StopGeometry:
    # Valid stop coordinates in sequence order, the same ordered by latitude for
    # radius lookups, and each scheduled stop's immediately preceding sequence.
    points: tuple[tuple[int, float, float], ...]
    by_latitude: tuple[tuple[float, int, float], ...]
    latitudes: tuple[float, ...]
    previous: dict[int, int | None]
    cos_lat_sq: float


def _stop_geometry(trip: Trip, schedule: ArchiveScheduleContext, day: date) -> StopGeometry:
    if trip.stop_geo is not None:
        return trip.stop_geo
    points: list[tuple[int, float, float]] = []
    previous: dict[int, int | None] = {}
    prev_seq: int | None = None
    for seq, stop in sorted(trip.stops.items()):
        previous[seq] = prev_seq
        prev_seq = seq
        scheduled = schedule.stop(day, stop.stop_id)
        if (
            scheduled is not None
            and scheduled.lat is not None
            and scheduled.lon is not None
            and validate_wgs84_position(scheduled.lat, scheduled.lon) == "valid_wgs84"
        ):
            points.append((seq, scheduled.lat, scheduled.lon))
    by_latitude = tuple(sorted((lat, seq, lon) for seq, lat, lon in points))
    cos_lat = cos(radians(points[0][1])) if points else 1.0
    trip.stop_geo = StopGeometry(
        tuple(points),
        by_latitude,
        tuple(lat for lat, _, _ in by_latitude),
        previous,
        cos_lat * cos_lat,
    )
    return trip.stop_geo


def _nearby_visit(
    trip: Trip,
    vehicle: RecordVehicle,
    schedule: ArchiveScheduleContext,
    day: date,
) -> NearbyStop | None:
    if (coords := vehicle.coords) is None:
        return None
    lat, lon = coords
    geo = _stop_geometry(trip, schedule, day)
    # More than 50 m of latitude alone cannot fit the stop radius.
    low = bisect_left(geo.latitudes, lat - 0.00046)
    high = bisect_right(geo.latitudes, lat + 0.00046)
    matches = []
    for point_lat, seq, point_lon in geo.by_latitude[low:high]:
        distance = distance_metres(lat, lon, point_lat, point_lon)
        if distance <= STOPPED_AT_RADIUS_METRES:
            matches.append(NearbyStop(seq, distance, point_lat, point_lon))
    if len(matches) == 1:
        return matches[0]
    # Within reach of several stops, only the stop the feed names settles which one.
    if matches and (located := trip.locate(vehicle.stop_sequence, vehicle.stop_id)) is not None:
        return next((match for match in matches if match.sequence == located[0]), None)
    return None


def _timestamp(value: int | None) -> datetime | None:
    return datetime.fromtimestamp(value, UTC) if value is not None else None


def _scheduled(schedule: ArchiveScheduleContext, day: date, trip_id: str, anchor: int) -> Trip:
    trip = schedule.trip(day, trip_id)
    assert trip is not None
    stops = {}
    previous = None
    for item in schedule.stop_times(day, trip_id):
        arrival, departure = item.arrival_s, item.departure_s
        for stamp in (arrival, departure):
            if stamp is not None:
                if previous is not None and stamp < previous:
                    raise ValueError(f"Stop times go backwards for scheduled trip {trip_id}")
                previous = stamp
        if item.stop_sequence < 0:
            raise ValueError(f"Negative stop sequence for scheduled trip {trip_id}")
        scheduled_stop = schedule.stop(day, item.stop_id)
        stops[item.stop_sequence] = Stop(
            item.stop_id,
            None if arrival is None else anchor + arrival,
            None if departure is None else anchor + departure,
            wheelchair_boarding=(
                scheduled_stop.wheelchair_boarding if scheduled_stop is not None else None
            ),
        )
    counts_from_zero = bool(stops) and (min(stops), max(stops)) == (0, len(stops) - 1)
    return Trip(
        trip.route_id,
        valid_direction_id(trip.direction_id),
        anchor + trip.first_departure_s,
        stops,
        numbering=None if counts_from_zero else "timetable",
        end=anchor + trip.last_arrival_s,
        wheelchair_accessible=trip.wheelchair_accessible,
        block_id=trip.block_id,
        endpoints=(min(stops), max(stops)) if stops else None,
    )


def _near_stop(coords: tuple[float, float] | None, stop: ScheduledStop | None) -> bool:
    if coords is None or stop is None or stop.lat is None or stop.lon is None:
        return False
    lat, lon = coords
    if validate_wgs84_position(stop.lat, stop.lon) != "valid_wgs84":
        return False
    return distance_metres(lat, lon, stop.lat, stop.lon) <= STOPPED_AT_RADIUS_METRES


def _fallback_progress_ok(
    trip: Trip,
    seq: int,
    coords: tuple[float, float] | None,
    schedule: ArchiveScheduleContext,
    day: date,
) -> bool:
    """Accept one-field fallback progress when nearest trip stop is matched or immediately prior.

    Falls back to the 50 m gate around the matched stop otherwise (for example, on a loop tie
    within 50 m). Always returns False when GPS coordinates or valid trip stop coordinates are
    unavailable.
    """
    if coords is None:
        return False
    geo = _stop_geometry(trip, schedule, day)
    points_tuple, cos_lat_sq = geo.points, geo.cos_lat_sq
    if not points_tuple:
        return False
    lat, lon = coords
    allowed_prev = geo.previous.get(seq)
    best_d2 = inf
    nearest_seq = -1
    tied_outside = False
    seq_coords: tuple[float, float] | None = None
    seq_d2 = inf
    prev_coords: tuple[float, float] | None = None
    for s_seq, s_lat, s_lon in points_tuple:
        dlat = lat - s_lat
        dlon = lon - s_lon
        d2 = dlat * dlat + dlon * dlon * cos_lat_sq
        if s_seq == seq:
            seq_coords = (s_lat, s_lon)
            seq_d2 = d2
        elif allowed_prev is not None and s_seq == allowed_prev:
            prev_coords = (s_lat, s_lon)
        if d2 < best_d2:
            best_d2 = d2
            nearest_seq = s_seq
            tied_outside = False
        elif d2 == best_d2 and s_seq != seq and s_seq != allowed_prev:
            tied_outside = True
    if not tied_outside:
        if nearest_seq == seq:
            return True
        if (
            allowed_prev is not None
            and nearest_seq == allowed_prev
            and seq_coords is not None
            and prev_coords is not None
        ):
            # Accept the immediately preceding stop only once the vehicle is already past it
            # toward the matched stop: distance(vehicle, matched) < distance(previous, matched).
            gap_dlat = prev_coords[0] - seq_coords[0]
            gap_dlon = prev_coords[1] - seq_coords[1]
            if seq_d2 < gap_dlat * gap_dlat + gap_dlon * gap_dlon * cos_lat_sq:
                return True
    return _near_stop(coords, schedule.stop(day, trip.stops[seq].stop_id))


def _skips_stops(
    trip: Trip,
    seq: int,
    old_seq: int,
    position: RecordVehicle,
    schedule: ArchiveScheduleContext,
    day: date,
) -> bool:
    """Whether a stop field with a position passes over scheduled stops since last progress.

    A first reading is measured from the origin, so a vehicle starting its trip may name
    the stop after the origin. Without a position or stop positions to compare, the stop
    field stands alone.
    """
    if trip.added or trip.endpoints is None or position.coords is None:
        return False
    geo = _stop_geometry(trip, schedule, day)
    previous = geo.previous.get(seq)
    return bool(geo.points) and previous is not None and previous > max(old_seq, trip.endpoints[0])


def _vehicle(
    trip: Trip,
    position: RecordVehicle,
    stamp: int,
    schedule: ArchiveScheduleContext,
    day: date,
    nearby: NearbyFeed | None,
    previous_fix: GPSFix | None,
) -> None:
    sequence = position.stop_sequence
    vehicle = position.vehicle_id
    gps_only = sequence is None and position.stop_id is None
    match = None
    match_kind: StopMatchKind = "no_schedule"
    if gps_only:
        if not vehicle or trip.added or position.coords is None:
            return
        match = _nearby_visit(trip, position, schedule, day)
        located = (match.sequence, trip.stops[match.sequence]) if match is not None else None
    else:
        located, match_kind = trip.locate_detailed(
            sequence, position.stop_id, allow_gapped_seq_fallback=True
        )
    if nearby is not None and vehicle and trip.endpoints is not None:
        if not gps_only:
            match = _nearby_visit(trip, position, schedule, day)
        if match is not None:
            key = position.trip_id or "", vehicle
            if (visits := nearby.visits.get(key)) is None:
                nearby.visits[key] = visits = NearbyVisits()
            visits.record(match, stamp, previous_fix, trip.endpoints[0])
    if located is None:
        return
    seq, stop = located
    stopped = not gps_only and position.raw_current_status == VehiclePosition.STOPPED_AT
    one_field_fallback = match_kind in ("fallback_seq", "fallback_stop_id")
    origin, terminus = trip.endpoints or (-1, -1)
    old_seq, old_stamp = trip.progress.get(vehicle or "", (-1, -1))
    near = (stopped or seq == terminus) and (
        gps_only or _near_stop(position.coords, schedule.stop(day, stop.stop_id))
    )
    if seq == terminus and near and vehicle and stamp >= old_stamp:
        if trip.terminus is None or stamp < trip.terminus[0]:
            trip.terminus = (stamp, vehicle)
    if stopped:
        if not near:
            return
        if seq == origin:
            last = trip.origin_layovers.get(vehicle or "")
            if old_seq <= origin and (last is None or stamp > last.second):
                trip.origin_layovers[vehicle or ""] = Reading(
                    stamp, vehicle, "vehicle_stopped", "departure"
                )
        else:
            stop.observe(Reading(stamp, vehicle, "vehicle_stopped", "arrival"))
    # Until the feed's numbering is clear, a sequence without a stop counts only where the
    # vehicle stands at the stop it names.
    if not near and not gps_only and not position.stop_id and trip.numbering in (None, "unclear"):
        return
    # Retain only the first passage of a sequence per vehicle and ignore regressions.
    if seq <= old_seq or stamp < old_stamp or (gps_only and stamp == old_stamp):
        return
    # A stop field implies the vehicle passed every earlier stop, yet some feeds name the
    # next timepoint minutes before the vehicle passes the stops ahead of it. When a
    # one-field fallback overrides a conflicting stop field, or the field skips scheduled
    # stops since the vehicle's last progress, accept progress only when its position
    # agrees: the nearest stop on the trip is the matched stop or the one before it, or
    # the vehicle is within 50 m of the matched stop.
    if (
        not near
        and not gps_only
        and (one_field_fallback or _skips_stops(trip, seq, old_seq, position, schedule, day))
        and not _fallback_progress_ok(trip, seq, position.coords, schedule, day)
    ):
        return
    trip.progress[vehicle or ""] = (seq, stamp)
    if seq > origin >= old_seq and (layover := trip.origin_layovers.pop(vehicle or "", None)):
        if layover.second <= stamp:
            trip.stops[origin].observe(layover)
    # Start GPS-only progress at the first fix. A subsequent fix for the same
    # vehicle at a unique later stop can corroborate forecasts between them.
    if gps_only and old_seq < 0:
        return
    for number, prior in trip.stops.items():
        if not old_seq <= number < seq or prior.prediction is None:
            continue
        published, second, prediction_vehicle, event = prior.prediction
        if (
            published <= stamp
            and second <= stamp
            and (not prediction_vehicle or not vehicle or prediction_vehicle == vehicle)
        ):
            prior.observe(
                Reading(second, prediction_vehicle or vehicle, "trip_update_passed", event)
            )


def _update(trip: Trip, update: RecordTripUpdate, stamp: int, captured: datetime) -> None:
    relationship = update.schedule_relationship
    previous = trip.relationship
    # On equal timestamps, a removal wins over predictions from a conflicting entity.
    if previous is None or (stamp, relationship in _REMOVED) > (
        previous[0],
        previous[1] in _REMOVED,
    ):
        trip.relationship = (stamp, relationship)
    if relationship in _REMOVED:
        trip.cancellation_notice = trip.cancellation_notice or captured
        return
    raw = update.raw
    vehicle = raw.vehicle.id or None
    # Vehicle progression is shared by all stop updates in this entity.
    if vehicle:
        passed = max(trip.progress.get(vehicle, (-1, -1))[0], trip.progress.get("", (-1, -1))[0])
    else:
        passed = max((seq for seq, _ in trip.progress.values()), default=-1)
    trip.learn_numbering(raw.stop_time_update)
    trip_stops = trip.stops
    timetable_numbers = not trip.added and trip.numbering != "from_one"
    for item in raw.stop_time_update:
        seq = item.stop_sequence
        sid = item.stop_id
        stop = trip_stops.get(seq) if timetable_numbers and seq else None
        if stop is None or (sid and sid != stop.stop_id):
            located = trip.locate(
                seq if seq or item.HasField("stop_sequence") else None, sid or None
            )
            if located is None:
                continue
            seq, stop = located
        prior = stop.prediction
        if item.schedule_relationship in _SKIPPED_OR_NO_DATA:
            if prior is None or prior[0] <= stamp:
                stop.prediction = None
            continue
        # At the first vehicle passage, use the last prediction received before
        # passage, provided its publication and estimated time are no later than
        # the passing reading. Never promote a later forecast simply as it ages.
        may_forecast = seq >= passed and (prior is None or stamp > prior[0])
        prediction = decode_stop_forecast(item, stop.arrival, stop.departure, stamp, may_forecast)
        if prediction is None:
            continue
        second, event, reported = prediction
        if reported:
            stop.observe(Reading(second, vehicle, "trip_update_reported", event))
        elif stamp - second <= FORECAST_PAST_TOLERANCE_SECONDS:
            stop.prediction = (stamp, second, vehicle, event)


def _covered_span(intervals: list[CoveredInterval], start: datetime, end: datetime) -> bool:
    index = bisect_right(intervals, start, key=lambda interval: interval.start_utc) - 1
    return index >= 0 and intervals[index].end_utc >= end


def _segment_run(
    identity: Row,
    previous: tuple[int, Stop, int | None, datetime | None],
    current: tuple[int, Stop, int | None, datetime | None],
    trip_exclusion: str | None,
) -> Row:
    from_sequence, start, scheduled_from, observed_from = previous
    to_sequence, end, scheduled_to, observed_to = current
    from_basis = start.observed.basis if start.observed else "not_observed"
    to_basis = end.observed.basis if end.observed else "not_observed"
    scheduled = (
        scheduled_to - scheduled_from
        if scheduled_from is not None and scheduled_to is not None
        else None
    )
    observed = (
        (observed_to - observed_from) // timedelta(seconds=1)
        if observed_from is not None and observed_to is not None
        else None
    )
    exclusion = trip_exclusion
    if exclusion is None:
        if observed is None:
            exclusion = "missing_observation"
        elif from_basis != to_basis:
            exclusion = "incomparable_basis"
        elif scheduled is None or scheduled <= 0:
            exclusion = "invalid_scheduled_run"
        elif observed < 0:
            exclusion = "negative_observed_run"
        elif observed > MAX_SEGMENT_RUN_MULTIPLE * scheduled:
            exclusion = "excessive_observed_run"
    return (
        *identity,
        start.stop_id,
        end.stop_id,
        from_sequence,
        to_sequence,
        observed_from,
        observed_to,
        observed,
        scheduled,
        from_basis,
        to_basis,
        _timestamp(start.departure if start.departure is not None else start.arrival),
        exclusion,
    )


@dataclass
class CleanDay:
    provider: str
    date: date
    edition_sha256: str
    trips: dict[str, Trip]
    live_routes: set[str]
    schedule_anchor: int
    timezone: ZoneInfo
    coverage: dict[Feed, list[CoveredInterval]] = field(default_factory=dict)
    vehicle_positions: list[VehicleStateInterval] = field(default_factory=list)
    feed_polls: list[FeedPoll] = field(default_factory=list)
    alerts: dict[tuple[str, str, SourceFormat], AlertVersion] | None = None
    route_types: Mapping[str, int] = field(default_factory=dict)
    scorecard_declaration: dict[str, object] | None = None
    schedule_id_prefix: PrefixSummary | None = None
    # Per endpoint serving only some modes, the capture window outside their service.
    endpoint_idle: dict[str, list[tuple[datetime, datetime]]] = field(default_factory=dict)
    source_date: str | None = None
    vehicle_labels: dict[str, str] = field(default_factory=dict)

    def _covered(self, trip: Trip) -> bool:
        assert trip.start is not None and trip.end is not None
        start = datetime.fromtimestamp(trip.start - ABSENCE_LEAD_SECONDS, UTC)
        end = datetime.fromtimestamp(trip.end, UTC)
        # A continuous interval from each declared feed must bracket the span.
        # covered_intervals uses the provider's declared maximum between usable polls
        # (120 seconds unless the declaration sets max_gap_seconds).
        return bool(self.coverage) and all(
            _covered_span(intervals, start, end) for intervals in self.coverage.values()
        )

    def _trip_state(
        self, trip: Trip, route_live: bool, observed: bool
    ) -> tuple[State, StateReason | None]:
        if trip.added:
            return "added", None
        if trip.relationship and trip.relationship[1] in _REMOVED:
            return "cancelled", None
        if observed:
            return "ran", None
        if trip.first_capture is not None:
            return "unconfirmed", None
        if not route_live:
            return "not_measured", "route_without_live_data"
        if self._covered(trip):
            return "missing", None
        return "not_measured", "capture_gap"

    def trip_rows(self) -> Iterator[Row]:
        for trip_id, trip in sorted(self.trips.items()):
            observed = [s.observed for s in trip.stops.values() if s.observed is not None]
            vehicles = [r for r in observed if r.vehicle_id is not None]
            vehicle = min(vehicles).vehicle_id if vehicles else None
            route_live = trip.route_id in self.live_routes
            state, reason = self._trip_state(trip, route_live, bool(observed))
            yield (
                *self._identity(trip_id, trip),
                _timestamp(trip.start),
                state,
                reason,
                vehicle,
                route_live,
                trip.first_capture,
                trip.last_capture,
                trip.cancellation_notice,
                self.route_types.get(trip.route_id) if trip.route_id is not None else None,
                trip.wheelchair_accessible,
                _timestamp(trip.terminus[0]) if trip.terminus else None,
                trip.terminus[1] if trip.terminus else None,
                trip.block_id,
            )

    def stop_rows(self, *, write_segment: Callable[[Row], object] | None = None) -> Iterator[Row]:
        weekday = self.date.isoweekday()
        for trip_id, trip in sorted(self.trips.items()):
            route_live = trip.route_id in self.live_routes
            state, reason = self._trip_state(
                trip, route_live, any(stop.observed is not None for stop in trip.stops.values())
            )
            exclusion: str | None
            if trip.start is None:
                exclusion = "added"
            elif state == "cancelled":
                exclusion = "cancelled"
            elif not route_live:
                exclusion = "route_without_live_data"
            else:
                exclusion = reason
            # Match the corridor guard order, which differs from stop eligibility.
            if not route_live:
                segment_exclusion = "route_without_live_data"
            elif state == "cancelled":
                segment_exclusion = "cancelled"
            elif state != "ran":
                segment_exclusion = reason or "missing_observation"
            else:
                segment_exclusion = None
            previous = None
            start_seconds = None if trip.start is None else trip.start - self.schedule_anchor
            for seq, stop in sorted(trip.stops.items()):
                reading = stop.observed
                scheduled = (
                    stop.departure
                    if reading and reading.event == "departure"
                    else (stop.arrival if stop.arrival is not None else stop.departure)
                )
                bucket_time = stop.departure if stop.departure is not None else stop.arrival
                stop_exclusion = exclusion
                if (
                    stop_exclusion is None
                    and reading is None
                    and (scheduled_time := _timestamp(scheduled)) is not None
                    and any(
                        not _covered_span(intervals, scheduled_time, scheduled_time)
                        for intervals in self.coverage.values()
                    )
                ):
                    stop_exclusion = "capture_gap"
                observed_at = _timestamp(reading.second) if reading else None
                if write_segment is not None and not trip.added and trip.route_id is not None:
                    current = (seq, stop, scheduled if reading else None, observed_at)
                    if previous is not None:
                        write_segment(
                            _segment_run(
                                self._identity(trip_id, trip), previous, current, segment_exclusion
                            )
                        )
                    previous = current
                yield (
                    *self._scheduled_fields(trip_id, trip, seq, stop),
                    observed_at,
                    reading.second - scheduled if reading and scheduled is not None else None,
                    reading.basis if reading else "not_observed",
                    reading.event if reading else None,
                    reading.vehicle_id if reading else None,
                    stop_exclusion,
                    route_live,
                    start_seconds,
                    datetime.fromtimestamp(bucket_time, self.timezone).hour
                    if bucket_time is not None
                    else None,
                    weekday,
                )

    def scheduled_stop_rows(self) -> Iterator[Row]:
        for trip_id, trip in sorted(self.trips.items()):
            if not trip.added:
                for seq, stop in sorted(trip.stops.items()):
                    yield (
                        *self._scheduled_fields(trip_id, trip, seq, stop),
                        None if stop.arrival is None else stop.arrival - self.schedule_anchor,
                        None if stop.departure is None else stop.departure - self.schedule_anchor,
                        self.edition_sha256,
                        stop.wheelchair_boarding,
                    )

    def prediction_rows(self) -> Iterator[Row]:
        for trip_id, trip in sorted(self.trips.items()):
            for seq, stop in sorted(trip.stops.items()):
                reading = stop.observed
                if reading is None or stop.prediction_samples is None:
                    continue
                for horizon, sample in zip(
                    PREDICTION_HORIZONS_MINUTES, stop.prediction_samples, strict=True
                ):
                    if sample is not None:
                        published, predicted = sample
                        yield (
                            *self._identity(trip_id, trip),
                            stop.stop_id,
                            seq,
                            reading.basis,
                            reading.event,
                            horizon,
                            _timestamp(published),
                            _UTC_EPOCH + timedelta(seconds=predicted),
                            predicted - reading.second,
                            reading.second - published,
                        )

    def vehicle_rows(self) -> Iterator[Row]:
        for interval in self.vehicle_positions:
            reading = interval.first
            yield (
                self.provider,
                CLEANING_VERSION,
                reading.vehicle_id,
                reading.captured_at_utc,
                interval.last_seen_at_utc,
                interval.readings,
                reading.feed_timestamp_utc,
                reading.observed_at_utc,
                *reading.state,
                *(reading.coords or (None, None)),
            )

    def poll_rows(self) -> Iterator[Row]:
        for poll in self.feed_polls:
            yield (
                self.provider,
                self.date,
                CLEANING_VERSION,
                poll.feed,
                poll.captured_at_utc,
                poll.attempt_id,
                poll.result,
                poll.feed_timestamp_utc,
                poll.payload_bytes,
                poll.entity_count,
            )

    def _scheduled_fields(self, trip_id: str, trip: Trip, seq: int, stop: Stop) -> Row:
        return (
            *self._identity(trip_id, trip),
            stop.stop_id,
            seq,
            _timestamp(stop.arrival),
            _timestamp(stop.departure),
        )

    def _identity(self, trip_id: str, trip: Trip) -> Row:
        return (
            self.provider,
            self.date,
            trip_id,
            trip.route_id,
            trip.direction_id,
            CLEANING_VERSION,
        )


def capture_window_end(anchor: datetime, last_arrival_s: int = 0) -> datetime:
    return anchor + timedelta(seconds=max(86_400, last_arrival_s) + SANITY_DELAY_SECONDS)


def capture_window(schedule: ArchiveScheduleContext, day: date) -> tuple[datetime, datetime]:
    anchor = schedule.service_day_start(day)
    end = max(
        (
            trip.last_arrival_s
            for ident in schedule.days[day].trip_ids
            if (trip := schedule.trip(day, ident)) is not None
        ),
        default=0,
    )
    margin = timedelta(seconds=SANITY_DELAY_SECONDS)
    return anchor - margin, capture_window_end(anchor, end)


def build_clean_day(
    provider: str,
    day: date,
    schedules: Mapping[date, ArchiveScheduleContext],
    captures: Iterable[DayCapture | FeedPoll],
    *,
    required_feeds: tuple[Feed, ...] = REALTIME_FEEDS,
    source_lag_seconds: int = 0,
    routes_without_live_data: Collection[str] = (),
    max_gap_seconds: int = USABLE_SPACING_MAX_SECONDS,
    feed_endpoints: Mapping[str, Feed] | None = None,
    endpoint_route_types: Mapping[str, frozenset[int]] | None = None,
    vehicle_label_source: Literal["label"] | None = None,
    realtime_scope: RealtimeScope = "all",
) -> CleanDay:
    """Build one clean day.

    ``feed_endpoints`` maps each declared realtime endpoint to its family. A
    family is covered only where every one of its endpoints is, including an
    endpoint that produced no usable poll; without it, the endpoints seen in
    the captures are used. ``endpoint_route_types`` names the base route types
    of an endpoint serving only some modes: outside their scheduled service, that
    endpoint does not constrain its family's coverage. With ``realtime_scope``
    "static", vehicles and trip updates that name no trip of the loaded schedules
    are dropped before they reach the day, as for a feed shared by several cities.
    """
    # Observed times are final only after both feeds and the chronology pass.
    # Replay valid trip-update payloads from disk without rereading the archive
    # or retaining an unbounded history of predictions in memory.
    with (
        TemporaryDirectory(prefix="clean-predictions-") as scratch,
        (Path(scratch) / "trip-updates").open("w+b") as history,
    ):
        return _build_clean_day(
            provider,
            day,
            schedules,
            captures,
            required_feeds,
            source_lag_seconds,
            routes_without_live_data,
            history,
            max_gap_seconds,
            feed_endpoints,
            endpoint_route_types,
            vehicle_label_source,
            realtime_scope,
        )


def _build_clean_day(
    provider: str,
    day: date,
    schedules: Mapping[date, ArchiveScheduleContext],
    captures: Iterable[DayCapture | FeedPoll],
    required_feeds: tuple[Feed, ...],
    source_lag_seconds: int,
    routes_without_live_data: Collection[str],
    history: BinaryIO,
    max_gap_seconds: int = USABLE_SPACING_MAX_SECONDS,
    feed_endpoints: Mapping[str, Feed] | None = None,
    endpoint_route_types: Mapping[str, frozenset[int]] | None = None,
    vehicle_label_source: Literal["label"] | None = None,
    realtime_scope: RealtimeScope = "all",
) -> CleanDay:
    schedule = schedules[day]
    anchor = int(schedule.service_day_start(day).timestamp())
    trips = {
        ident: _scheduled(schedule, day, ident, anchor) for ident in schedule.days[day].trip_ids
    }
    result = CleanDay(
        provider,
        day,
        schedule.days[day].edition_sha256,
        trips,
        set(),
        anchor,
        schedule.timezone,
        route_types=schedule.route_types,
    )
    anchors = {d: context.service_day_start(d) for d, context in schedules.items()}

    @cache
    def candidates_for(ident: str) -> tuple[TripInstance, ...]:
        return tuple(
            TripInstance(
                ident,
                d,
                anchors[d] + timedelta(seconds=trip.first_departure_s),
                anchors[d] + timedelta(seconds=trip.last_arrival_s),
                trip.first_departure_s,
            )
            for d, context in schedules.items()
            if (trip := context.trip(d, ident)) is not None
        )

    def known_trip(ident: str) -> bool:
        return bool(candidates_for(ident))

    # One identity per service day: route IDs may be versioned per edition.
    identities = {
        d: RouteIdentity.from_routes(
            ((route["id"], route["short"] or None) for route in context.search_routes),
            route_prefix=context.route_id_prefix,
        )
        for d, context in schedules.items()
    }

    def trip_date(
        trip_id: str | None,
        start_date: str | None,
        start_time: str | None,
        relationship: int,
        stamp: int,
        is_update: bool,
    ) -> date | None:
        reported = reported_service_date(start_date) if start_date else None
        candidates = candidates_for(trip_id) if trip_id else ()
        published = datetime.fromtimestamp(stamp, UTC)
        if candidates:
            accepted, _ = resolve_trip_instance(
                published,
                candidates,
                VehicleDescriptor(reported, start_time or ""),
                advance_notice=is_update,
                removed=relationship in _REMOVED,
                timezone=schedule.timezone,
            )
            return None if accepted is None else accepted.service_date
        # Unknown IDs cannot override a dated schedule instance. Some feeds mark
        # true additions as SCHEDULED, so also require a matching local date.
        if relationship != TripDescriptor.SCHEDULED:
            return reported
        return reported if reported == published.astimezone(schedule.timezone).date() else None

    seen: dict[tuple[str, bytes], FeedPoll] = {}
    last_vehicle: dict[str, VehicleStateInterval] = {}
    # Vehicle readings and STOPPED_AT readings per realtime endpoint.
    feed_readings: Counter[str] = Counter()
    stopped_readings: Counter[str] = Counter()
    nearby: dict[str, NearbyFeed] = {}
    polls: list[PollFacts] = []
    label_observations: set[tuple[str, str]] = set()
    prior_capture: datetime | None = None
    for capture in captures:
        if isinstance(capture, FeedPoll):
            result.feed_polls.append(capture)
            continue
        is_update = capture.family == "trip_updates"
        feed: Feed = "trip_updates" if is_update else "vehicle_positions"
        if capture.family != feed or feed not in required_feeds:
            continue
        captured = capture.captured_at_utc
        if captured.utcoffset() is None or (prior_capture is not None and captured < prior_capture):
            raise ValueError("Captures must arrive in UTC time order")
        prior_capture = captured
        poll, message = read_capture(capture, seen)
        result.feed_polls.append(poll)
        if message is None:
            continue
        header = poll.feed_timestamp_utc
        capture_second = int(captured.timestamp())
        if is_update:
            resolve_trip_ids(message.entity, known_trip)
        if is_update and message.entity:
            history.write(_CAPTURE_FRAME.pack(capture_second, len(capture.payload)))
            history.write(capture.payload)
        if message.header.incrementality == FeedHeader.FULL_DATASET:
            header_timestamp = header
            if header_timestamp is not None and header_timestamp > captured:
                header_timestamp = None
            polls.append(
                PollFacts(
                    feed,
                    captured,
                    "stored",
                    None,
                    header_timestamp,
                    "header" if header_timestamp is not None else None,
                    len(message.entity),
                    True,
                    capture.feed,
                )
            )
        header_stamp = int(header.timestamp()) if header is not None else message.header.timestamp
        feed_second = source_second(header_stamp, capture_second, capture_second)
        captured_local_date = captured.astimezone(schedule.timezone).date()
        decoded_entities: Iterator[RecordTripUpdate] | Iterator[RecordVehicle] = (
            iter_record_trip_updates(message, capture_second, feed_second)
            if is_update
            else iter_record_vehicles(
                message,
                capture_second,
                feed_second,
                vehicle_label_source=vehicle_label_source,
            )
        )
        for live in decoded_entities:
            if realtime_scope == "static" and not (live.trip_id and known_trip(live.trip_id)):
                # Another city's vehicle or trip in a shared feed, including its
                # additions and its idle vehicles without a trip.
                continue
            if isinstance(live, RecordVehicle):
                feed_readings[capture.feed] += 1
                if live.raw_current_status == VehiclePosition.STOPPED_AT:
                    stopped_readings[capture.feed] += 1
            has_trip = live.has_trip
            stamp = (
                live.published_second
                if isinstance(live, RecordTripUpdate)
                else live.source_second
            )
            dated = (
                trip_date(
                    live.trip_id,
                    live.start_date,
                    live.start_time,
                    live.schedule_relationship,
                    stamp,
                    is_update,
                )
                if has_trip
                else None
            )
            # Resolve a route short name against the routes of the trip's own day.
            route_id = (
                identities.get(dated or day, identities[day]).resolve(live.route_id)
                if has_trip and live.route_id
                else None
            )
            nearby_feed = None
            previous_fix = None
            if isinstance(live, RecordVehicle) and live.vehicle_id and live.coords is not None:
                candidates = nearby.get(capture.feed)
                if candidates is None:
                    nearby[capture.feed] = candidates = NearbyFeed()
                previous = candidates.fixes.get(live.vehicle_id)
                if previous is None or stamp > previous.second:
                    nearby_feed = candidates
                    trip_id = (
                        (live.trip_id or "")
                        if live.schedule_relationship not in _REMOVED
                        else ""
                    )
                    candidates.fixes[live.vehicle_id] = GPSFix(trip_id, dated, stamp, *live.coords)
                    if previous is not None and (previous.trip_id, previous.service_date) == (
                        trip_id,
                        dated,
                    ):
                        previous_fix = previous
            if (
                dated is None
                and has_trip
                and not live.start_date
                and route_id
                and route_id not in routes_without_live_data
                and not (live.trip_id and candidates_for(live.trip_id))
                and datetime.fromtimestamp(stamp, UTC).astimezone(schedule.timezone).date() == day
            ):
                result.live_routes.add(route_id)
            if (
                isinstance(live, RecordVehicle)
                and live.vehicle_id
                and (dated == day or (dated is None and captured_local_date == day))
            ):
                matched = trips.get(live.trip_id) if dated == day and live.trip_id else None
                if live.vehicle_label is not None:
                    label_observations.add((live.vehicle_id, live.vehicle_label))
                reading = vehicle_reading(
                    live,
                    captured,
                    header,
                    datetime.fromtimestamp(stamp, UTC),
                    dated,
                    route_id or (matched.route_id if matched else None),
                )
                last = last_vehicle.get(reading.vehicle_id)
                if last is None or last.last_seen_at_utc != captured:
                    if last is not None and last.can_extend(reading):
                        last.last_seen_at_utc = captured
                        last.readings += 1
                    else:
                        interval = VehicleStateInterval(reading, captured)
                        result.vehicle_positions.append(interval)
                        last_vehicle[reading.vehicle_id] = interval
            if not has_trip or dated != day:
                continue
            trip = trips.get(live.trip_id) if live.trip_id else None
            if (trip.route_id if trip is not None else route_id) in routes_without_live_data:
                continue
            if trip is None:
                if route_id:
                    result.live_routes.add(route_id)
                if not live.trip_id or live.schedule_relationship not in _EXTRA:
                    continue
                trip = trips.setdefault(
                    live.trip_id,
                    Trip(
                        route_id,
                        decode_trip_direction(live.raw.trip),
                        None,
                        {},
                        added=True,
                    ),
                )
            if route_id and trip.route_id and route_id != trip.route_id:
                continue
            if trip.added and trip.route_id is None:
                trip.route_id = route_id
            if trip.route_id:
                result.live_routes.add(trip.route_id)
            trip.first_capture = trip.first_capture or captured
            if stamp > trip.last_source.get(capture.family, -1):
                trip.last_capture = captured
                trip.last_source[capture.family] = stamp
            if isinstance(live, RecordTripUpdate):
                _update(trip, live, stamp, captured)
            elif live.schedule_relationship not in _REMOVED:
                _vehicle(trip, live, stamp, schedule, day, nearby_feed, previous_fix)
    for endpoint, nearby_feed in nearby.items():
        # A feed that reports its vehicles stopped at stops is measured by those reports.
        if stopped_readings[endpoint] >= STOPPED_FEED_MIN_SHARE * feed_readings[endpoint]:
            continue
        for (trip_id, vehicle), visits in nearby_feed.visits.items():
            visits.apply(trips[trip_id], vehicle)
    for trip in trips.values():
        trip.discard_reversed_readings()
    if label_observations:
        result.vehicle_labels = unique_vehicle_labels(
            label_observations, seen_vehicle_ids=last_vehicle
        )
    window = capture_window(schedule, day)
    sources = {poll.source for poll in polls}
    if feed_endpoints is not None:
        sources |= {(family, endpoint) for endpoint, family in feed_endpoints.items()}
    # An endpoint serving only some modes is held to those modes' scheduled service;
    # outside it the endpoint may fall quiet without uncovering its family.
    active = {
        source: _mode_service(trips, schedule.route_types, endpoint_route_types[source[1]])
        for source in sources
        if endpoint_route_types and source[1] in endpoint_route_types
    }
    result.endpoint_idle = {
        source[1]: _outside(spans, window) for source, spans in sorted(active.items())
    }
    usable = usable_polls(
        polls,
        read_source="worker_facts",
        consumed_captures=None,
        service_spans=(window,),
        source_lag_seconds=source_lag_seconds,
        endpoint_spans=active,
    )
    result.coverage = {
        feed: intersect_intervals(
            [
                union_intervals(
                    covered_intervals(
                        [poll for poll in usable if poll.source == source],
                        max_gap_seconds=max_gap_seconds,
                    )
                    + [
                        CoveredInterval(start, end, 0)
                        for start, end in result.endpoint_idle.get(source[1], ())
                    ],
                    max_gap_seconds=max_gap_seconds,
                )
                for source in sorted(sources)
                if source[0] == feed
            ]
        )
        for feed in required_feeds
    }

    def resolve(message: FeedMessage) -> None:
        # Sampled trips are this day's observed trips.
        resolve_trip_ids(message.entity, known_trip)

    _sample_predictions(
        result, history, trip_date, routes_without_live_data, resolve, identities[day]
    )
    return result


def _mode_service(
    trips: Mapping[str, Trip], route_types: Mapping[str, int], kinds: Collection[int]
) -> list[tuple[datetime, datetime]]:
    """Joined spans of scheduled trips of the given route types, with their absence lead."""
    spans = sorted(
        (trip.start - ABSENCE_LEAD_SECONDS, trip.end)
        for trip in trips.values()
        if not trip.added
        and trip.start is not None
        and trip.end is not None
        and trip.route_id is not None
        and route_types.get(trip.route_id) in kinds
    )
    joined: list[tuple[int, int]] = []
    for start, end in spans:
        if joined and start <= joined[-1][1]:
            joined[-1] = (joined[-1][0], max(joined[-1][1], end))
        else:
            joined.append((start, end))
    return [(_utc_second(start), _utc_second(end)) for start, end in joined]


def _utc_second(second: int) -> datetime:
    return datetime.fromtimestamp(second, UTC)


def _outside(
    spans: Sequence[tuple[datetime, datetime]], window: tuple[datetime, datetime]
) -> list[tuple[datetime, datetime]]:
    """The parts of ``window`` that no span covers."""
    gaps: list[tuple[datetime, datetime]] = []
    cursor, end = window
    for start, stop in spans:
        if start > cursor:
            gaps.append((cursor, min(start, end)))
        cursor = max(cursor, stop)
        if cursor >= end:
            break
    if cursor < end:
        gaps.append((cursor, end))
    return [(start, stop) for start, stop in gaps if start < stop]


def _sample_predictions(
    day: CleanDay,
    history: BinaryIO,
    trip_date: Callable[[str | None, str | None, str | None, int, int, bool], date | None],
    routes_without_live_data: Collection[str],
    resolve: Callable[[FeedMessage], None] = lambda message: None,
    route_identity: RouteIdentity | None = None,
) -> None:
    identity = route_identity or RouteIdentity()
    observed_trips = {
        trip_id: trip
        for trip_id, trip in day.trips.items()
        if any(stop.observed is not None for stop in trip.stops.values())
    }
    coverage = day.coverage.get("trip_updates", [])
    if not observed_trips or not coverage:
        return
    history.seek(0)
    while frame := history.read(_CAPTURE_FRAME.size):
        captured, size = _CAPTURE_FRAME.unpack(frame)
        payload = history.read(size)
        if len(payload) != size:
            raise ValueError("Incomplete trip-update replay")
        message = decode_gtfs_rt(payload)
        resolve(message)
        feed_second = source_second(message.header.timestamp, captured, captured)
        for update in iter_record_trip_updates(
            message, captured, feed_second, trip_filter=observed_trips.__contains__
        ):
            assert update.trip_id is not None
            trip = observed_trips[update.trip_id]
            route_id = identity.resolve(update.route_id) if update.route_id else None
            if (
                update.schedule_relationship in _REMOVED
                or (route_id and trip.route_id and route_id != trip.route_id)
                or trip.route_id in routes_without_live_data
            ):
                continue
            stamp = update.published_second
            if (
                trip_date(
                    update.trip_id,
                    update.start_date,
                    update.start_time,
                    update.schedule_relationship,
                    stamp,
                    True,
                )
                != day.date
            ):
                continue
            trip_stops = trip.stops
            timetable_numbers = not trip.added and trip.numbering != "from_one"
            for item in update.raw.stop_time_update:
                seq = item.stop_sequence
                sid = item.stop_id
                stop = trip_stops.get(seq) if timetable_numbers and seq else None
                if stop is None or (sid and sid != stop.stop_id):
                    located = trip.locate(
                        seq if seq or item.HasField("stop_sequence") else None, sid or None
                    )
                    if located is None:
                        continue
                    _, stop = located
                if stop.observed is None or item.schedule_relationship in _SKIPPED_OR_NO_DATA:
                    continue
                if captured <= stop.observed.second:
                    _sample_stop(stop, stop.observed, item, stamp, coverage)


def _sample_stop(
    stop: Stop,
    observed: Reading,
    item: TripUpdate.StopTimeUpdate,
    stamp: int,
    coverage: list[CoveredInterval],
) -> None:
    lead = observed.second - stamp
    index = bisect_right(_PREDICTION_HORIZONS_SECONDS, lead) - 1
    if index < 0 or lead >= _PREDICTION_LIMIT_SECONDS:
        return
    if not _covered_span(
        coverage, datetime.fromtimestamp(stamp, UTC), datetime.fromtimestamp(observed.second, UTC)
    ):
        return
    # Compare forecasts and observations of the same stop event.
    scheduled = stop.arrival if observed.event == "arrival" else stop.departure
    predicted = decode_stop_sample(item, observed.event, scheduled, stamp)
    if predicted is None or not 0 < predicted <= _LAST_TIMESTAMP_SECOND:
        return
    samples = stop.prediction_samples
    if samples is None:
        samples = [None] * len(_PREDICTION_HORIZONS_SECONDS)
        stop.prediction_samples = samples
    candidate = (stamp, predicted)
    previous = samples[index]
    if previous is None or stamp > previous[0]:
        samples[index] = candidate
