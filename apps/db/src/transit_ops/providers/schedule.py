"""Shared, immutable schedule records and service-day anchor calculation."""

from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo


@dataclass(frozen=True)
class ScheduledStopTime:
    stop_sequence: int
    stop_id: str
    arrival_s: int | None
    departure_s: int | None
    timepoint: int | None
    shape_dist_traveled: float | None


@dataclass(frozen=True)
class ScheduledStop:
    stop_id: str
    lat: float | None
    lon: float | None
    wheelchair_boarding: int | None
    parent_station: str | None


@dataclass(frozen=True)
class ScheduledTrip:
    trip_id: str
    route_id: str
    direction_id: int | None
    service_id: str
    first_stop_sequence: int
    first_departure_s: int
    last_arrival_s: int
    stop_time_count: int
    frequency_based: bool
    block_id: str | None
    shape_id: str | None
    wheelchair_accessible: int | None


@dataclass(frozen=True)
class ScheduleDay:
    service_date: date
    edition_sha256: str
    trip_ids: frozenset[str]
    route_ids: frozenset[str]


class ScheduleMembersUnknown(ValueError):
    """The archive inventory is unknown; no frequency flag can be established."""

    reason = "schedule_members_unknown"


class InvalidScheduleEdition(ValueError):
    def __init__(self, dataset_version_id: int, reason: str) -> None:
        self.dataset_version_id = dataset_version_id
        self.reason = reason
        super().__init__(f"{reason}: edition {dataset_version_id}")


def service_day_start(service_date: date, timezone: ZoneInfo) -> datetime:
    """Anchor service seconds at local noon minus twelve elapsed hours in UTC."""
    noon = datetime.combine(service_date, time(12), timezone)
    return noon.astimezone(UTC) - timedelta(hours=12)
