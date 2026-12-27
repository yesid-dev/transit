"""Shared GTFS-Realtime decoding and validation rules for live and Record paths."""

from __future__ import annotations

from collections.abc import Callable, Collection, Iterable, Iterator, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from math import isfinite
from typing import Literal, NamedTuple

from google.transit.gtfs_realtime_pb2 import (
    FeedMessage,
    TripDescriptor,
    TripUpdate,
    VehiclePosition,
)

from transit_ops.gtfs.types import validate_wgs84_position
from transit_ops.gtfs.vehicle_instance_rule import SANITY_DELAY_SECONDS
from transit_ops.providers.declaration import Bounds, Declaration

# A source timestamp further than this from its capture is a broken clock, not a late
# or early report, for example a vehicle clock counting from 1970.
SOURCE_CLOCK_LIMIT_SECONDS = 86_400

type StopMatchReason = Literal["call", "ambiguous", "no_schedule"]
type StopMatchKind = Literal[
    "exact", "single_field", "fallback_seq", "fallback_stop_id", "ambiguous", "no_schedule"
]
type StopEventKind = Literal["arrival", "departure"]
type StopNumbering = Literal["timetable", "from_one", "unclear"]


def plausible_source_second(stamp: int, captured_second: int) -> bool:
    """Whether a feed or entity timestamp is set and within a day of its capture."""
    return stamp > 0 and abs(stamp - captured_second) <= SOURCE_CLOCK_LIMIT_SECONDS


def source_second(stamp: int, fallback: int, captured_second: int) -> int:
    """A plausible source timestamp, never after its capture; else the fallback."""
    return (
        min(stamp, captured_second) if plausible_source_second(stamp, captured_second) else fallback
    )


def valid_direction_id(value: int | None) -> int | None:
    """A GTFS direction_id, 0 or 1; any other value a feed sends says nothing."""
    return value if value in (0, 1) else None


def bounded_delay(delay: int | None) -> int | None:
    """A schedule delay within the sanity bound; anything wider says nothing."""
    return delay if delay is not None and abs(delay) <= SANITY_DELAY_SECONDS else None


def bounded_predicted_second(
    time: int | None, delay: int | None, scheduled: int | None
) -> int | None:
    """Resolve a forecast instant from time or delay, rejecting readings outside the sanity bound.

    An explicit absolute timestamp takes precedence over a delay field. When a scheduled
    instant is known, both absolute timestamps and delay-only forecasts must fall within
    ``SANITY_DELAY_SECONDS`` of the scheduled time. Without a scheduled instant (for example
    an added trip), an explicit positive timestamp passes through while a delay-only
    prediction yields ``None``.
    """
    if time is not None and time > 0:
        if scheduled is None:
            return time
        return time if abs(time - scheduled) <= SANITY_DELAY_SECONDS else None
    if scheduled is not None and delay is not None:
        return scheduled + delay if abs(delay) <= SANITY_DELAY_SECONDS else None
    return None


def position_coords(position: VehiclePosition) -> tuple[float, float] | None:
    """Validated WGS-84 coordinates from a VehiclePosition, or None."""
    if not position.HasField("position") or not position.position.IsInitialized():
        return None
    lat, lon = position.position.latitude, position.position.longitude
    return (lat, lon) if validate_wgs84_position(lat, lon) == "valid_wgs84" else None


@dataclass(frozen=True, slots=True)
class StopCallIndex[T]:
    """O(1) stop call matcher implementing the shared one-field fallback rule.

    Exact ``(stop_sequence, stop_id)`` matches win. When a feed pairs a timetable sequence
    with an internal stop ID, or an ordinal sequence with a timetable stop ID, a reference
    that names one scheduled call by one field and zero calls by the other resolves to that
    call. When both fields name different calls of the same trip, resolution fails closed
    as ``ambiguous``.

    ``feed_numbering`` says how the feed numbers these calls. Counted "from_one", a sequence
    is read one lower. When it is "unclear", a sequence counts only beside its own stop.
    """

    _by_sequence: Mapping[int, tuple[str, T]]
    _by_stop_id: Mapping[str, T | None]
    has_sequence_gaps: bool = False
    feed_numbering: StopNumbering = "timetable"

    @classmethod
    def from_calls(
        cls,
        calls: Iterable[T],
        sequence_of: Callable[[T], int],
        stop_id_of: Callable[[T], str],
    ) -> StopCallIndex[T]:
        by_sequence: dict[int, tuple[str, T]] = {}
        by_stop_id: dict[str, T | None] = {}
        for call in calls:
            seq = sequence_of(call)
            sid = stop_id_of(call)
            by_sequence[seq] = (sid, call)
            by_stop_id[sid] = None if sid in by_stop_id else call
        has_gaps = bool(by_sequence) and (max(by_sequence) - min(by_sequence) + 1) != len(
            by_sequence
        )
        return cls(by_sequence, by_stop_id, has_gaps)

    def numbering(
        self, references: Iterable[tuple[int | None, str | None]]
    ) -> StopNumbering | None:
        """How one trip update's ``(stop_sequence, stop_id)`` pairs number these calls.

        On a timetable numbered 0, 1, 2, ... a feed counts "from_one" when every stop comes
        with the sequence after its own. A sequence that is 0, or left out as the field's
        default, or a stop at its own sequence, means the "timetable" numbers. Stops one
        ahead beside any other stop leave it "unclear", and None means no pair tells. On
        any other timetable the same offset means a stop added or removed during the trip,
        so its numbers always stand.
        """
        if self.has_sequence_gaps or 0 not in self._by_sequence:
            return "timetable"
        ahead = own = other = False
        for sequence, stop_id in references:
            if not sequence:
                return "timetable"
            if not stop_id:
                continue
            if self._stop_at(sequence) == stop_id:
                own = True
            elif self._stop_at(sequence - 1) == stop_id:
                ahead = True
            else:
                other = True
        if ahead:
            return "unclear" if own or other else "from_one"
        return "timetable" if own else None

    def _stop_at(self, sequence: int) -> str | None:
        entry = self._by_sequence.get(sequence)
        return None if entry is None else entry[0]

    def resolve_detailed(
        self,
        sequence: int | None,
        stop_id: str | None,
        *,
        allow_gapped_seq_fallback: bool = False,
    ) -> tuple[T | None, StopMatchKind]:
        """Resolve one realtime stop reference and classify how it matched."""
        sid = stop_id or None
        if (
            sequence is not None
            and self.feed_numbering != "timetable"
            and (sid is None or self._stop_at(sequence) != sid)
        ):
            if self.feed_numbering == "from_one":
                sequence -= 1
            elif sid not in self._by_stop_id:
                return None, "ambiguous"
        if sequence is not None and sid is not None:
            seq_entry = self._by_sequence.get(sequence)
            if seq_entry is not None and seq_entry[0] == sid:
                return seq_entry[1], "exact"
            has_stop = sid in self._by_stop_id
            if seq_entry is not None and has_stop:
                return None, "ambiguous"
            if seq_entry is not None:
                if (
                    self.has_sequence_gaps
                    and not allow_gapped_seq_fallback
                    and sequence <= len(self._by_sequence)
                ):
                    return None, "no_schedule"
                return seq_entry[1], "fallback_seq"
            if has_stop:
                matched = self._by_stop_id[sid]
                return (
                    (matched, "fallback_stop_id") if matched is not None else (None, "ambiguous")
                )
            return None, "no_schedule"
        if sequence is not None:
            entry = self._by_sequence.get(sequence)
            return (entry[1], "single_field") if entry is not None else (None, "no_schedule")
        if sid is not None:
            if sid not in self._by_stop_id:
                return None, "no_schedule"
            matched = self._by_stop_id[sid]
            return (matched, "single_field") if matched is not None else (None, "ambiguous")
        return None, "no_schedule"

    def resolve(
        self,
        sequence: int | None,
        stop_id: str | None,
        *,
        allow_gapped_seq_fallback: bool = False,
    ) -> tuple[T | None, StopMatchReason]:
        """Resolve one realtime stop reference against the indexed scheduled calls."""
        matched, kind = self.resolve_detailed(
            sequence, stop_id, allow_gapped_seq_fallback=allow_gapped_seq_fallback
        )
        if matched is not None:
            return matched, "call"
        return None, "ambiguous" if kind == "ambiguous" else "no_schedule"


def resolve_stop_call[T](
    calls: Iterable[T],
    sequence: int | None,
    stop_id: str | None,
    *,
    sequence_of: Callable[[T], int],
    stop_id_of: Callable[[T], str],
    allow_gapped_seq_fallback: bool = False,
) -> tuple[T | None, StopMatchReason]:
    """One-shot wrapper around :class:`StopCallIndex`."""
    return StopCallIndex.from_calls(calls, sequence_of, stop_id_of).resolve(
        sequence, stop_id, allow_gapped_seq_fallback=allow_gapped_seq_fallback
    )


@dataclass(frozen=True, slots=True)
class DecodePolicy:
    """Caller-selected policy knobs for decoding realtime vehicle positions."""

    unpublished_vehicle_fields: frozenset[str] = frozenset()
    bounds: Bounds | None = None
    stable_vehicle_ids: bool | None = None
    vehicle_label_source: Literal["label"] | None = None
    mask_unpublished: bool = False
    filter_bounds: bool = False
    require_coords: bool = False
    default_in_transit_status: bool = False
    respect_stable_vehicle_ids: bool = False

    @classmethod
    def for_live(cls, manifest: Declaration) -> DecodePolicy:
        return cls(
            unpublished_vehicle_fields=frozenset(manifest.unpublished_vehicle_fields),
            bounds=manifest.bounds,
            stable_vehicle_ids=manifest.stable_vehicle_ids,
            vehicle_label_source=manifest.vehicle_label_source,
            mask_unpublished=True,
            filter_bounds=True,
            require_coords=True,
            default_in_transit_status=True,
            respect_stable_vehicle_ids=True,
        )

    @classmethod
    def for_record(cls, *, vehicle_label_source: Literal["label"] | None = None) -> DecodePolicy:
        return cls(vehicle_label_source=vehicle_label_source)


RECORD_POLICY = DecodePolicy.for_record()


def unique_vehicle_labels(
    pairs: Iterable[tuple[str | None, str | None]],
    *,
    seen_vehicle_ids: Collection[str] | None = None,
) -> dict[str, str]:
    """Return 1-to-1 vehicle_id -> label map, dropping empty, ambiguous, or id-colliding labels."""
    all_ids: set[str] = (
        {vid.strip() for vid in seen_vehicle_ids if vid and vid.strip()}
        if seen_vehicle_ids is not None
        else set()
    )
    labels_by_id: dict[str, set[str]] = {}
    ids_by_label: dict[str, set[str]] = {}
    for vehicle_id, label in pairs:
        if not vehicle_id:
            continue
        vid = vehicle_id.strip()
        if not vid:
            continue
        all_ids.add(vid)
        if not label:
            continue
        cleaned = label.strip()
        if not cleaned or cleaned == vid:
            continue
        labels_by_id.setdefault(vid, set()).add(cleaned)
        ids_by_label.setdefault(cleaned, set()).add(vid)
    resolved: dict[str, str] = {}
    for vehicle_id in sorted(labels_by_id):
        labels = labels_by_id[vehicle_id]
        if len(labels) != 1:
            continue
        label = next(iter(labels))
        if len(ids_by_label[label]) == 1 and label not in all_ids:
            resolved[vehicle_id] = label
    return resolved


@dataclass(frozen=True, slots=True)
class DecodedVehicle:
    """One decoded VehiclePosition entity with shared validation applied."""

    entity_id: str
    vehicle_id: str | None
    has_trip: bool
    trip_id: str | None
    raw_trip_id: str | None
    route_id: str | None
    raw_route_id: str | None
    direction_id: int | None
    start_date: str | None
    start_time: str | None
    schedule_relationship: int
    stop_id: str | None
    stop_sequence: int | None
    current_status: int | None
    raw_current_status: int | None
    occupancy_status: int | None
    occupancy_percentage: int | None
    coords: tuple[float, float] | None
    bearing: float | None
    speed_mps: float | None
    source_second: int
    observed_at_utc: datetime | None
    vehicle_label: str | None = None


@dataclass(frozen=True, slots=True)
class DecodedStopTimeUpdate:
    """One decoded StopTimeUpdate entry."""

    stop_id: str | None
    stop_sequence: int | None
    arrival_time: int | None
    arrival_delay: int | None
    arrival_exact: bool
    departure_time: int | None
    departure_delay: int | None
    departure_exact: bool
    schedule_relationship: int


@dataclass(frozen=True, slots=True)
class DecodedTripUpdate:
    """One decoded TripUpdate entity with shared validation applied."""

    entity_id: str
    vehicle_id: str | None
    has_trip: bool
    trip_id: str | None
    route_id: str | None
    direction_id: int | None
    start_date: str | None
    start_time: str | None
    schedule_relationship: int
    published_second: int
    delay: int | None
    stops: tuple[DecodedStopTimeUpdate, ...]


def decode_vehicle_positions(
    message: FeedMessage,
    captured: datetime,
    header: datetime | None,
    policy: DecodePolicy = RECORD_POLICY,
) -> tuple[DecodedVehicle, ...]:
    """Decode vehicle position entities under the shared rules and caller policy."""
    capture_second = int(captured.timestamp())
    header_stamp = int(header.timestamp()) if header is not None else message.header.timestamp
    feed_second = source_second(header_stamp, capture_second, capture_second)
    plausible_header = (
        header
        if header is not None and plausible_source_second(int(header.timestamp()), capture_second)
        else None
    )
    hidden = policy.unpublished_vehicle_fields if policy.mask_unpublished else frozenset()
    bounds = policy.bounds if policy.filter_bounds else None
    rows: list[DecodedVehicle] = []
    for entity in message.entity:
        if entity.is_deleted or not entity.HasField("vehicle"):
            continue
        live = entity.vehicle
        coords = position_coords(live)
        if policy.require_coords and (coords is None or "position" in hidden):
            continue
        if bounds is not None and coords is not None:
            lat, lon = coords
            west, south, east, north = bounds
            if not (south <= lat <= north and west <= lon <= east):
                continue
        has_trip = live.HasField("trip")
        raw_trip_id = (live.trip.trip_id or None) if has_trip else None
        raw_route_id = (live.trip.route_id or None) if has_trip else None
        trip_hidden = "trip" in hidden
        trip_id = None if trip_hidden else raw_trip_id
        route_id = None if "route" in hidden else raw_route_id
        direction_id = (
            valid_direction_id(live.trip.direction_id)
            if has_trip and not trip_hidden and live.trip.HasField("direction_id")
            else None
        )
        start_date = (live.trip.start_date or None) if has_trip and not trip_hidden else None
        start_time = (live.trip.start_time or None) if has_trip and not trip_hidden else None
        schedule_relationship = live.trip.schedule_relationship if has_trip else 0
        stop_hidden = "stop" in hidden
        stop_id = None if stop_hidden else (live.stop_id or None)
        stop_sequence = (
            None
            if stop_hidden
            else (live.current_stop_sequence if live.HasField("current_stop_sequence") else None)
        )
        raw_status = live.current_status if live.HasField("current_status") else None
        status_hidden = "current_status" in hidden
        status = None if status_hidden else raw_status
        if (
            policy.default_in_transit_status
            and status is None
            and not status_hidden
            and (stop_id is not None or stop_sequence is not None)
        ):
            # The field's declared default: on the wire, IN_TRANSIT_TO is an omitted field.
            status = VehiclePosition.IN_TRANSIT_TO
        occ_hidden = "occupancy" in hidden
        occupancy_status = (
            None
            if occ_hidden
            else (live.occupancy_status if live.HasField("occupancy_status") else None)
        )
        occupancy_percentage = (
            None
            if occ_hidden
            else (live.occupancy_percentage if live.HasField("occupancy_percentage") else None)
        )
        raw_vehicle_id = live.vehicle.id or None
        vehicle_id = (
            None
            if policy.respect_stable_vehicle_ids and policy.stable_vehicle_ids is False
            else raw_vehicle_id
        )
        raw_label = live.vehicle.label.strip() or None
        vehicle_label = (
            raw_label
            if policy.vehicle_label_source == "label"
            and vehicle_id is not None
            and raw_label is not None
            and raw_label != vehicle_id
            else None
        )
        position = live.position
        bearing = position.bearing
        speed = position.speed
        eff_second = source_second(live.timestamp, feed_second, capture_second)
        observed_at = (
            datetime.fromtimestamp(live.timestamp, UTC)
            if plausible_source_second(live.timestamp, capture_second)
            else plausible_header
        )
        rows.append(
            DecodedVehicle(
                entity_id=entity.id,
                vehicle_id=vehicle_id,
                has_trip=has_trip,
                trip_id=trip_id,
                raw_trip_id=raw_trip_id,
                route_id=route_id,
                raw_route_id=raw_route_id,
                direction_id=direction_id,
                start_date=start_date,
                start_time=start_time,
                schedule_relationship=schedule_relationship,
                stop_id=stop_id,
                stop_sequence=stop_sequence,
                current_status=status,
                raw_current_status=raw_status,
                occupancy_status=occupancy_status,
                occupancy_percentage=occupancy_percentage,
                coords=coords,
                bearing=bearing if position.HasField("bearing") and 0 <= bearing < 360 else None,
                speed_mps=(
                    speed if position.HasField("speed") and isfinite(speed) and speed >= 0 else None
                ),
                source_second=eff_second,
                observed_at_utc=observed_at,
                vehicle_label=vehicle_label,
            )
        )
    return tuple(rows)


def decode_trip_updates(
    message: FeedMessage,
    captured: datetime,
    header: datetime | None,
    *,
    require_trip_id: bool = False,
    trip_filter: Callable[[str], bool] | None = None,
) -> tuple[DecodedTripUpdate, ...]:
    """Decode trip update entities under the shared rules."""
    capture_second = int(captured.timestamp())
    header_stamp = int(header.timestamp()) if header is not None else message.header.timestamp
    feed_second = source_second(header_stamp, capture_second, capture_second)
    rows: list[DecodedTripUpdate] = []
    for entity in message.entity:
        if entity.is_deleted or not entity.HasField("trip_update"):
            continue
        update = entity.trip_update
        has_trip = update.HasField("trip")
        trip = update.trip
        trip_id = (trip.trip_id or None) if has_trip else None
        if require_trip_id and not trip_id:
            continue
        if trip_filter is not None and (trip_id is None or not trip_filter(trip_id)):
            continue
        stops = tuple(
            DecodedStopTimeUpdate(
                stop_id=stu.stop_id or None,
                stop_sequence=stu.stop_sequence if stu.HasField("stop_sequence") else None,
                arrival_time=stu.arrival.time if stu.arrival.time > 0 else None,
                arrival_delay=stu.arrival.delay if stu.arrival.HasField("delay") else None,
                arrival_exact=(
                    stu.arrival.HasField("uncertainty") and stu.arrival.uncertainty == 0
                ),
                departure_time=stu.departure.time if stu.departure.time > 0 else None,
                departure_delay=stu.departure.delay if stu.departure.HasField("delay") else None,
                departure_exact=(
                    stu.departure.HasField("uncertainty") and stu.departure.uncertainty == 0
                ),
                schedule_relationship=stu.schedule_relationship,
            )
            for stu in update.stop_time_update
        )
        rows.append(
            DecodedTripUpdate(
                entity_id=entity.id,
                vehicle_id=update.vehicle.id or None,
                has_trip=has_trip,
                trip_id=trip_id,
                route_id=(trip.route_id or None) if has_trip else None,
                direction_id=(
                    valid_direction_id(trip.direction_id)
                    if has_trip and trip.HasField("direction_id")
                    else None
                ),
                start_date=(trip.start_date or None) if has_trip else None,
                start_time=(trip.start_time or None) if has_trip else None,
                schedule_relationship=trip.schedule_relationship if has_trip else 0,
                published_second=source_second(update.timestamp, feed_second, capture_second),
                delay=update.delay if update.HasField("delay") else None,
                stops=stops,
            )
        )
    return tuple(rows)


class RecordVehicle(NamedTuple):
    """Lightweight VehiclePosition view for Record builds without unused kinematics."""

    vehicle_id: str | None
    has_trip: bool
    trip_id: str | None
    route_id: str | None
    start_date: str | None
    start_time: str | None
    schedule_relationship: int
    stop_id: str | None
    stop_sequence: int | None
    raw_current_status: int | None
    coords: tuple[float, float] | None
    source_second: int
    raw: VehiclePosition
    vehicle_label: str | None = None


class RecordTripUpdate(NamedTuple):
    """Lightweight TripUpdate view with lazy stop-update decoding for Record builds."""

    has_trip: bool
    trip_id: str | None
    route_id: str | None
    start_date: str | None
    start_time: str | None
    schedule_relationship: int
    published_second: int
    raw: TripUpdate


def decode_trip_direction(trip: TripDescriptor) -> int | None:
    """Validated direction_id from a TripDescriptor."""
    return valid_direction_id(trip.direction_id) if trip.HasField("direction_id") else None


def decode_vehicle_occupancy(live: VehiclePosition) -> tuple[int | None, int | None]:
    """Optional occupancy status and percentage from a VehiclePosition."""
    return (
        live.occupancy_status if live.HasField("occupancy_status") else None,
        live.occupancy_percentage if live.HasField("occupancy_percentage") else None,
    )


def iter_record_vehicles(
    message: FeedMessage,
    capture_second: int,
    feed_second: int,
    *,
    vehicle_label_source: Literal["label"] | None = None,
) -> Iterator[RecordVehicle]:
    """Yield Record vehicle positions under the shared rules without live-only fields."""
    read_label = vehicle_label_source == "label"
    for entity in message.entity:
        if entity.is_deleted or not entity.HasField("vehicle"):
            continue
        live = entity.vehicle
        has_trip = live.HasField("trip")
        if has_trip:
            trip = live.trip
            trip_id = trip.trip_id or None
            route_id = trip.route_id or None
            start_date = trip.start_date or None
            start_time = trip.start_time or None
            relationship = trip.schedule_relationship
        else:
            trip_id = None
            route_id = None
            start_date = None
            start_time = None
            relationship = 0
        seq = live.current_stop_sequence
        stop_sequence = seq if seq or live.HasField("current_stop_sequence") else None
        raw_status = live.current_status if live.HasField("current_status") else None
        vehicle_id = live.vehicle.id or None
        vehicle_label: str | None = None
        if read_label:
            raw_label = live.vehicle.label.strip()
            if raw_label and raw_label != vehicle_id:
                vehicle_label = raw_label
        yield RecordVehicle(
            vehicle_id=vehicle_id,
            has_trip=has_trip,
            trip_id=trip_id,
            route_id=route_id,
            start_date=start_date,
            start_time=start_time,
            schedule_relationship=relationship,
            stop_id=live.stop_id or None,
            stop_sequence=stop_sequence,
            raw_current_status=raw_status,
            coords=position_coords(live),
            source_second=source_second(live.timestamp, feed_second, capture_second),
            raw=live,
            vehicle_label=vehicle_label,
        )


def iter_record_trip_updates(
    message: FeedMessage,
    capture_second: int,
    feed_second: int,
    *,
    trip_filter: Callable[[str], bool] | None = None,
) -> Iterator[RecordTripUpdate]:
    """Yield Record trip-update headers lazily; stops are decoded only after trip/day filtering."""
    for entity in message.entity:
        if entity.is_deleted or not entity.HasField("trip_update"):
            continue
        update = entity.trip_update
        has_trip = update.HasField("trip")
        if has_trip:
            trip = update.trip
            trip_id = trip.trip_id or None
            if trip_filter is not None and (trip_id is None or not trip_filter(trip_id)):
                continue
            route_id = trip.route_id or None
            start_date = trip.start_date or None
            start_time = trip.start_time or None
            relationship = trip.schedule_relationship
        else:
            if trip_filter is not None:
                continue
            trip_id = None
            route_id = None
            start_date = None
            start_time = None
            relationship = 0
        yield RecordTripUpdate(
            has_trip=has_trip,
            trip_id=trip_id,
            route_id=route_id,
            start_date=start_date,
            start_time=start_time,
            schedule_relationship=relationship,
            published_second=source_second(update.timestamp, feed_second, capture_second),
            raw=update,
        )


def decode_stop_forecast(
    item: TripUpdate.StopTimeUpdate,
    scheduled_arrival: int | None,
    scheduled_departure: int | None,
    stamp: int,
    may_forecast: bool,
) -> tuple[int, StopEventKind, bool] | None:
    """Decode one StopTimeUpdate lazily under the shared exact-report and sanity-bound rules."""
    arrival = item.arrival
    arrival_time = arrival.time
    # A past absolute timestamp explicitly marked exact is the feed's
    # report of a stop time. Absent uncertainty does not mean zero.
    if (
        0 < arrival_time <= stamp
        and arrival.HasField("uncertainty")
        and arrival.uncertainty == 0
    ):
        return arrival_time, "arrival", True
    departure = item.departure
    departure_time = departure.time
    if (
        0 < departure_time <= stamp
        and departure.HasField("uncertainty")
        and departure.uncertainty == 0
    ):
        return departure_time, "departure", True
    if not may_forecast:
        return None
    if arrival_time > 0:
        if (
            scheduled_arrival is None
            or abs(arrival_time - scheduled_arrival) <= SANITY_DELAY_SECONDS
        ):
            return arrival_time, "arrival", False
    elif scheduled_arrival is not None and arrival.HasField("delay"):
        delay = arrival.delay
        if abs(delay) <= SANITY_DELAY_SECONDS:
            return scheduled_arrival + delay, "arrival", False
    if departure_time > 0:
        if (
            scheduled_departure is None
            or abs(departure_time - scheduled_departure) <= SANITY_DELAY_SECONDS
        ):
            return departure_time, "departure", False
    elif scheduled_departure is not None and departure.HasField("delay"):
        delay = departure.delay
        if abs(delay) <= SANITY_DELAY_SECONDS:
            return scheduled_departure + delay, "departure", False
    return None


def decode_stop_sample(
    item: TripUpdate.StopTimeUpdate,
    event: StopEventKind,
    scheduled: int | None,
    stamp: int,
) -> int | None:
    """Decode one StopTimeUpdate forecast for prediction sampling under the shared sanity bound."""
    event_pb = item.arrival if event == "arrival" else item.departure
    time_val = event_pb.time
    if 0 < time_val <= stamp and event_pb.HasField("uncertainty") and event_pb.uncertainty == 0:
        return None
    if time_val > 0:
        if scheduled is None or abs(time_val - scheduled) <= SANITY_DELAY_SECONDS:
            return time_val
        return None
    if scheduled is not None and event_pb.HasField("delay"):
        delay = event_pb.delay
        if abs(delay) <= SANITY_DELAY_SECONDS:
            return scheduled + delay
    return None
