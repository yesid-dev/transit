"""Resolve feed delays against dated scheduled calls without using coordinates."""

from __future__ import annotations

from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import date, datetime
from zoneinfo import ZoneInfo

from transit_ops.gtfs.vehicle_instance_rule import SANITY_DELAY_SECONDS
from transit_ops.live.models import LiveStopUpdate, LiveTripUpdate, LiveVehiclePosition
from transit_ops.live.silent_trips import TripSpan
from transit_ops.live.trip_instances import REMOVED_TRIPS, LiveTripInstances
from transit_ops.live.trip_schedule import DaySchedule, Stop

type Identity = tuple[date, str]


@dataclass(frozen=True, slots=True)
class _MatchedReport:
    matched: tuple[LiveStopUpdate, ...]
    delay: int | None
    skipped: tuple[int | None, ...]


def _with_scheduled_calls(
    stops: Sequence[LiveStopUpdate],
    calls: list[Stop],
    anchor: int,
    feed_delay: int | None,
    expiry: float | None,
) -> tuple[tuple[LiveStopUpdate, ...], tuple[LiveStopUpdate, ...]]:
    """Keep timetable calls for skipped and no-data stops while suppressing their delay."""
    by_sequence = {call[0]: call for call in calls}
    by_stop: dict[str, Stop | None] = {}
    for entry in calls:
        call_stop_id = entry[1]
        by_stop[call_stop_id] = None if call_stop_id in by_stop else entry
    projected: list[LiveStopUpdate] = []
    matched: list[LiveStopUpdate] = []
    for stop in stops:
        seq, stop_id = stop.sequence, stop.stop_id
        call = (
            by_sequence.get(seq)
            if seq is not None
            else (by_stop.get(stop_id) if stop_id is not None else None)
        )
        if call is None or (stop_id is not None and stop_id != call[1]):
            projected.append(_without_scheduled_call(stop))
            continue

        arrival, departure = call[2:]
        scheduled_arrival = None if arrival is None else anchor + arrival
        scheduled_departure = None if departure is None else anchor + departure
        if expiry is None or stop.relationship in (1, 2):
            updated = replace(
                stop,
                stop_id=call[1],
                sequence=call[0],
                arrival_delay=None,
                departure_delay=None,
                scheduled_arrival=scheduled_arrival,
                scheduled_departure=scheduled_departure,
                expired_at=None,
            )
        else:
            updated = _with_stop_delays(
                replace(
                    stop,
                    stop_id=call[1],
                    sequence=call[0],
                    scheduled_arrival=scheduled_arrival,
                    scheduled_departure=scheduled_departure,
                ),
                feed_delay,
                expiry,
            )
            matched.append(updated)
        projected.append(updated)
    return tuple(projected), tuple(matched)


def _without_scheduled_call(stop: LiveStopUpdate) -> LiveStopUpdate:
    return replace(
        stop,
        arrival_delay=None,
        departure_delay=None,
        scheduled_arrival=None,
        scheduled_departure=None,
        expired_at=None,
    )


def _with_stop_delays(
    stop: LiveStopUpdate, feed_delay: int | None, expiry: float
) -> LiveStopUpdate:
    if _expired(stop, expiry):
        # Delay-only stops lose their predicted instant when delays are cleared; keep it
        # off-wire so expiry checks and public trimming match timestamped stops.
        expired_at = (
            stop.last_prediction_time()
            if stop.arrival is None and stop.departure is None
            else None
        )
        return replace(stop, arrival_delay=None, departure_delay=None, expired_at=expired_at)
    arrival_delay = stop.arrival_delay
    if arrival_delay is None and stop.arrival is not None and stop.scheduled_arrival is not None:
        arrival_delay = (
            feed_delay if feed_delay is not None else stop.arrival - stop.scheduled_arrival
        )
    departure_delay = stop.departure_delay
    if (
        departure_delay is None
        and stop.departure is not None
        and stop.scheduled_departure is not None
    ):
        departure_delay = (
            feed_delay if feed_delay is not None else stop.departure - stop.scheduled_departure
        )
    return replace(
        stop,
        arrival_delay=_bounded_delay(arrival_delay),
        departure_delay=_bounded_delay(departure_delay),
        expired_at=None,
    )


def _first_prediction(stops: Sequence[LiveStopUpdate], now: float) -> LiveStopUpdate | None:
    candidates: list[tuple[int, int, LiveStopUpdate]] = []
    for stop in stops:
        instant = stop.predicted_arrival()
        if instant is None:
            instant = stop.predicted_departure()
        if instant is not None and stop.sequence is not None and _upcoming(stop, now):
            candidates.append((instant, stop.sequence, stop))
    return min(candidates, key=lambda item: item[:2])[2] if candidates else None


def _upcoming(stop: LiveStopUpdate, now: float) -> bool:
    # A vehicle can still be dwelling at a stop whose arrival just passed.
    stamp = stop.last_prediction_time()
    return stamp is not None and stamp >= now


def last_prediction_time(stop: LiveStopUpdate) -> int | None:
    return stop.last_prediction_time()


def _expired(stop: LiveStopUpdate, expiry: float) -> bool:
    stamp = stop.last_prediction_time()
    return stamp is not None and stamp < expiry


def _bounded_delay(delay: int | None) -> int | None:
    return delay if delay is not None and abs(delay) <= SANITY_DELAY_SECONDS else None


def _stop_delay(stop: LiveStopUpdate, feed_delay: int | None) -> int | None:
    for delay in (stop.arrival_delay, stop.departure_delay, feed_delay):
        if delay is not None:
            return delay
    return None


def _resolve_call(
    calls: Sequence[Stop], sequence: int | None, stop_id: str | None
) -> tuple[Stop | None, str]:
    """The one scheduled call a vehicle's stop reference names, or why there is none.

    Some feeds take a vehicle's stop_sequence and stop_id from different numberings: an
    internal stop ID beside the timetable's sequence, or an ordinal position beside the
    timetable's stop ID. When no call matches both, a reference that names exactly one
    call by one field and no call by the other still names that call. When the two
    fields name different calls of the trip, nothing is guessed.
    """
    found = [
        call
        for call in calls
        if (sequence is None or call[0] == sequence) and (stop_id is None or call[1] == stop_id)
    ]
    if not found and sequence is not None and stop_id is not None:
        by_sequence = [call for call in calls if call[0] == sequence]
        by_stop = [call for call in calls if call[1] == stop_id]
        if by_sequence and by_stop:
            return None, "ambiguous"
        found = by_sequence or by_stop
    if len(found) == 1:
        return found[0], "call"
    return None, "ambiguous" if found else "no_schedule"


def _with_trip_schedule(
    vehicle: LiveVehiclePosition, span: TripSpan, calls: Sequence[Stop] | None
) -> LiveVehiclePosition:
    """Complete a vehicle of one dated trip from its timetable.

    A direction the feed omits, or gives outside GTFS's 0 and 1, comes from the trip.
    A stop reference that names one call takes that call's stop_id and stop_sequence,
    so both fields share the timetable's numbering. A vehicle without a stop reference,
    including one whose feed keeps stops unpublished, gains none.
    """
    direction = vehicle.direction_id
    if direction not in (0, 1) and span.direction_id in (0, 1):
        direction = span.direction_id
    sequence, stop_id = vehicle.stop_sequence, vehicle.stop_id
    if calls and (sequence is not None or stop_id is not None):
        call, _ = _resolve_call(calls, sequence, stop_id)
        if call is not None:
            sequence, stop_id = call[0], call[1]
    return replace(vehicle, direction_id=direction, stop_sequence=sequence, stop_id=stop_id)


def _vehicle_delay(
    vehicle: LiveVehiclePosition,
    report: _MatchedReport,
    calls: list[Stop],
    now: float,
    expiry: float,
) -> tuple[int | None, str]:
    stops, feed_delay = report.matched, report.delay
    sequence, stop_id = vehicle.stop_sequence, vehicle.stop_id
    if sequence is None and stop_id is None:
        selected = _first_prediction(stops, now)
        delay = None if selected is None else _stop_delay(selected, feed_delay)
    else:
        reported, reason = _resolve_call(calls, sequence, stop_id)
        if reported is None:
            return None, reason
        sequence = reported[0]
        exact = [stop for stop in stops if stop.sequence == sequence]
        if len(exact) > 1:
            return None, "ambiguous"
        if (
            exact
            and not _expired(exact[0], expiry)
            and (delay := _stop_delay(exact[0], feed_delay)) is not None
        ):
            return delay, "delay"
        following = [
            (stop.sequence, delay)
            for stop in stops
            if stop.sequence is not None
            and stop.sequence > sequence
            and _upcoming(stop, now)
            and (delay := _stop_delay(stop, feed_delay)) is not None
        ]
        first = min((seq for seq, _ in following), default=None)
        next_values = [value for seq, value in following if seq == first]
        if len(next_values) > 1:
            return None, "ambiguous"
        delay = next_values[0] if next_values else None
    if delay is not None:
        return delay, "delay"
    if any(
        (sequence is None or (stop.sequence is not None and stop.sequence >= sequence))
        and _expired(stop, expiry)
        for stop in stops
    ):
        return None, "expired"
    skipped = any(
        sequence is None or stop is None or stop >= sequence for stop in report.skipped
    )
    return None, "skipped" if skipped else "no_usable_prediction"


def reconcile_delays(
    vehicles: Sequence[LiveVehiclePosition] | None,
    updates: Sequence[LiveTripUpdate] | None,
    days: Mapping[date, DaySchedule],
    zone: ZoneInfo,
    now: datetime,
    *,
    update_window: int,
    coverage: Counter[str] | None = None,
    instances: LiveTripInstances | None = None,
    positions_captured: datetime | None = None,
) -> tuple[tuple[LiveVehiclePosition, ...] | None, tuple[LiveTripUpdate, ...] | None]:
    """Attach dated timetable evidence and use fresh scheduled updates for delays."""
    instant = now.timestamp()
    expiry = instant - update_window
    instances = instances or LiveTripInstances(
        {day: item.trips for day, item in days.items()}, zone
    )
    anchors = {day: int(anchor.timestamp()) for day, anchor in instances.anchors.items()}

    identities: list[Identity | None] = []
    for row in updates or ():
        instance = (
            instances.resolve(row, now)[0]
            if row.relationship == 0 or row.relationship in REMOVED_TRIPS
            else None
        )
        identities.append((instance.service_date, instance.trip_id) if instance else None)
    occurrences = Counter(key for key in identities if key is not None)
    vehicle_keys: list[tuple[Identity | None, bool]] = []
    for vehicle in vehicles or ():
        instance, ambiguous = instances.resolve(vehicle, positions_captured or now)
        vehicle_keys.append(
            ((instance.service_date, instance.trip_id) if instance else None, ambiguous)
        )
    requested: dict[date, set[str]] = defaultdict(set)
    for (day, trip), count in occurrences.items():
        if count == 1:
            requested[day].add(trip)
    # A vehicle's stop reference is completed from its own trip's calls.
    for vehicle, (key, _) in zip(vehicles or (), vehicle_keys, strict=True):
        if key is not None and (vehicle.stop_sequence is not None or vehicle.stop_id is not None):
            requested[key[0]].add(key[1])
    calls = {day: days[day].stops(trips) for day, trips in requested.items()}
    matched: dict[Identity, _MatchedReport] = {}
    projected: list[LiveTripUpdate] = []
    for row, key in zip(updates or (), identities, strict=True):
        usable: tuple[LiveStopUpdate, ...] = ()
        raw_stops = row.stops
        headsign = None
        start: int | None = None
        origin: str | None = None
        if key is not None and row.direction_id not in (0, 1):
            # A direction the feed omits or misstates comes from the dated trip.
            direction = days[key[0]].trips[key[1]].direction_id
            if direction in (0, 1):
                row = replace(row, direction_id=direction)
        # Reject duplicate updates for the same dated trip, not the whole feed.
        if key is not None and occurrences[key] == 1:
            day, trip = key
            span = days[day].trips[trip]
            headsign = span.headsign
            # The timetable's first departure, which feeds without a trip start time lack.
            start = anchors[day] + span.first
            first_call = min(calls[day][trip], default=None)
            origin = None if first_call is None else first_call[1]
            delay_is_eligible = bool(update_window) and row.relationship == 0
            stops, usable = _with_scheduled_calls(
                raw_stops,
                calls[day][trip],
                anchors[day],
                row.delay,
                expiry if delay_is_eligible else None,
            )
            if delay_is_eligible:
                matched[key] = _MatchedReport(
                    matched=usable,
                    delay=_bounded_delay(row.delay),
                    skipped=tuple(stop.sequence for stop in raw_stops if stop.relationship == 1),
                )
        else:
            stops = tuple(_without_scheduled_call(stop) for stop in raw_stops)
        selected = _first_prediction(usable, instant)
        delay = None
        if selected is not None:
            delay = _bounded_delay(row.delay)
            if delay is None:
                delay = selected.arrival_delay
                if delay is None:
                    delay = selected.departure_delay
        projected.append(
            replace(
                row,
                stops=stops,
                delay=delay,
                published_at=None,
                trip_headsign=headsign,
                scheduled_start=start,
                scheduled_origin=origin,
            )
        )

    positions: list[LiveVehiclePosition] = []
    for vehicle, (key, ambiguous) in zip(vehicles or (), vehicle_keys, strict=True):
        if key is not None:
            vehicle = _with_trip_schedule(
                vehicle, days[key[0]].trips[key[1]], calls.get(key[0], {}).get(key[1])
            )
        delay = None
        if ambiguous or (update_window and key is not None and occurrences[key] > 1):
            reason = "ambiguous"
        elif key is None:
            reason = "no_schedule"
        elif (report := matched.get(key)) is None:
            reason = "no_update"
        else:
            day, trip = key
            delay, reason = _vehicle_delay(vehicle, report, calls[day][trip], instant, expiry)
        if coverage is not None and vehicle.trip_id:
            coverage[reason] += 1
        positions.append(replace(vehicle, delay=delay))
    return (
        None if vehicles is None else tuple(positions),
        None if updates is None else tuple(projected),
    )
