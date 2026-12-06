"""Shared, immutable schedule records, stub-trip guard, and service-day anchor."""

import logging
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

# Maximum share of declared trips allowed to lack stop_times rows before the
# schedule edition is rejected as truncated. One isolated stub trip in a
# multi-trip schedule is tolerated so tiny schedules and minimal fixtures do
# not trip the ratio guard; total loss (zero valid trips) is always rejected.
MAX_STUB_TRIP_RATIO = 0.05


@dataclass(frozen=True, slots=True)
class ScheduledStopTime:
    stop_sequence: int
    stop_id: str
    arrival_s: int | None
    departure_s: int | None
    timepoint: int | None
    shape_dist_traveled: float | None


@dataclass(frozen=True, slots=True)
class ScheduledStop:
    stop_id: str
    lat: float | None
    lon: float | None
    wheelchair_boarding: int | None
    parent_station: str | None


@dataclass(frozen=True, slots=True)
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


@dataclass(frozen=True, slots=True)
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


def check_unstopped_trips(
    *,
    skipped: int,
    total: int,
    logger: logging.Logger,
    error_factory: Callable[[], Exception],
) -> None:
    """Warn when trips lack stop_times and fail closed when too many are missing."""
    if skipped <= 0 or total <= 0:
        return
    share = skipped / total
    logger.warning(
        "Skipped %d of %d scheduled trips with no stop_times rows (%.2f%%)",
        skipped,
        total,
        share * 100.0,
    )
    if skipped >= total or (skipped > 1 and share > MAX_STUB_TRIP_RATIO):
        raise error_factory()


def service_day_start(service_date: date, timezone: ZoneInfo) -> datetime:
    """Anchor service seconds at local noon minus twelve elapsed hours in UTC."""
    noon = datetime.combine(service_date, time(12), timezone)
    return noon.astimezone(UTC) - timedelta(hours=12)
