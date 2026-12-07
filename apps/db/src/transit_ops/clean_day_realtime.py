"""Capture attempts and changes in reported vehicle state for a clean service day."""

from dataclasses import dataclass, replace
from datetime import UTC, date, datetime, timedelta
from hashlib import sha256
from math import asin, cos, radians, sin, sqrt
from typing import Literal, NamedTuple

from google.protobuf.message import DecodeError  # type: ignore[import-untyped]
from google.transit.gtfs_realtime_pb2 import FeedMessage

from transit_ops.providers.formats import decode_gtfs_rt
from transit_ops.realtime_decode import (
    SOURCE_CLOCK_LIMIT_SECONDS as SOURCE_CLOCK_LIMIT_SECONDS,
)
from transit_ops.realtime_decode import (
    DecodedVehicle,
    RecordVehicle,
    decode_vehicle_occupancy,
)
from transit_ops.realtime_decode import (
    plausible_source_second as plausible_source_second,
)
from transit_ops.realtime_decode import (
    source_second as source_second,
)

# Suppress small GPS fluctuations, measured from the last retained position.
VEHICLE_MOVEMENT_METRES = 15
# Poll vehicle positions every 20 to 30 seconds. Allow two missed polls.
REPORTING_GAP_SECONDS = 60
_REPORTING_GAP = timedelta(seconds=REPORTING_GAP_SECONDS)
_EARTH_RADIUS_METRES = 6_371_008.8

type PollResult = Literal["ok", "empty", "duplicate", "error"]


@dataclass(frozen=True, slots=True)
class DayCapture:
    family: str
    feed: str
    captured_at_utc: datetime
    attempt_id: str
    payload: bytes


@dataclass(frozen=True, slots=True)
class FeedPoll:
    feed: str
    captured_at_utc: datetime
    attempt_id: str
    result: PollResult
    feed_timestamp_utc: datetime | None
    payload_bytes: int | None
    entity_count: int | None


def read_capture(
    capture: DayCapture, seen: dict[tuple[str, bytes], FeedPoll]
) -> tuple[FeedPoll, FeedMessage | None]:
    key = (capture.feed, sha256(capture.payload).digest())
    if (previous := seen.get(key)) is not None:
        return replace(
            previous,
            captured_at_utc=capture.captured_at_utc,
            attempt_id=capture.attempt_id,
            result="error" if previous.result == "error" else "duplicate",
        ), None

    message: FeedMessage | None
    header, entities = None, None
    try:
        message = decode_gtfs_rt(capture.payload)
        if not message.IsInitialized():
            raise DecodeError("Incomplete GTFS-Realtime capture")
        if message.header.timestamp:
            header = datetime.fromtimestamp(message.header.timestamp, UTC)
        entities = len(message.entity)
        status: PollResult = "ok" if entities else "empty"
    except (DecodeError, OverflowError, OSError, ValueError):
        status = "error"
        message = None
    poll = FeedPoll(
        capture.feed,
        capture.captured_at_utc,
        capture.attempt_id,
        status,
        header,
        len(capture.payload),
        entities,
    )
    seen[key] = poll
    return poll, message


def distance_metres(lat: float, lon: float, other_lat: float, other_lon: float) -> float:
    arc = sin(radians(lat - other_lat) / 2) ** 2 + (
        cos(radians(lat)) * cos(radians(other_lat)) * sin(radians(lon - other_lon) / 2) ** 2
    )
    return 2 * _EARTH_RADIUS_METRES * asin(sqrt(min(1.0, arc)))


class VehicleState(NamedTuple):
    service_date: date | None
    trip_id: str | None
    route_id: str | None
    stop_id: str | None
    stop_sequence: int | None
    current_status: int | None
    occupancy_status: int | None
    occupancy_percentage: int | None


@dataclass(frozen=True, slots=True)
class VehicleReading:
    vehicle_id: str
    captured_at_utc: datetime
    feed_timestamp_utc: datetime | None
    observed_at_utc: datetime
    state: VehicleState
    coords: tuple[float, float] | None

    def changed_since(self, last: "VehicleReading") -> bool:
        if self.state != last.state:
            return True
        if self.coords is None or last.coords is None:
            return self.coords != last.coords
        return distance_metres(*self.coords, *last.coords) > VEHICLE_MOVEMENT_METRES


@dataclass(slots=True)
class VehicleStateInterval:
    first: VehicleReading
    last_seen_at_utc: datetime
    readings: int = 1

    def can_extend(self, reading: VehicleReading) -> bool:
        return (
            reading.captured_at_utc - self.last_seen_at_utc <= _REPORTING_GAP
            and not reading.changed_since(self.first)
        )


def vehicle_reading(
    live: DecodedVehicle | RecordVehicle,
    captured: datetime,
    header: datetime | None,
    observed: datetime,
    dated: date | None,
    route_id: str | None,
) -> VehicleReading:
    if isinstance(live, RecordVehicle):
        occupancy_status, occupancy_percentage = decode_vehicle_occupancy(live.raw)
    else:
        occupancy_status, occupancy_percentage = live.occupancy_status, live.occupancy_percentage
    return VehicleReading(
        live.vehicle_id or "",
        captured,
        header,
        observed,
        VehicleState(
            dated,
            live.trip_id,
            route_id,
            live.stop_id,
            live.stop_sequence,
            live.raw_current_status,
            occupancy_status,
            occupancy_percentage,
        ),
        live.coords,
    )
