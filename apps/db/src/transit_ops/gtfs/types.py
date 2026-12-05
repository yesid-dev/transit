from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, datetime

_STRICT_SERVICE_TIME = re.compile(r"[0-9]+:[0-5][0-9]:[0-5][0-9]")


@dataclass(frozen=True)
class GtfsServiceTime:
    total_seconds: int
    day_offset: int

    @property
    def clock_time(self) -> str:
        seconds = self.total_seconds % 86_400
        hours, remainder = divmod(seconds, 3_600)
        minutes, secs = divmod(remainder, 60)
        return f"{hours:02d}:{minutes:02d}:{secs:02d}"


@dataclass(frozen=True)
class ProviderBounds:
    min_latitude: float
    max_latitude: float
    min_longitude: float
    max_longitude: float


def parse_gtfs_date(value: str, *, field_name: str) -> date:
    normalized = value.strip()
    try:
        return datetime.strptime(normalized, "%Y%m%d").date()
    except ValueError as exc:
        raise ValueError(f"{field_name} must be in YYYYMMDD format.") from exc


def parse_gtfs_binary(value: str, *, field_name: str) -> bool:
    normalized = value.strip()
    if normalized not in {"0", "1"}:
        raise ValueError(f"{field_name} must be 0 or 1.")
    return normalized == "1"


def parse_gtfs_service_time(
    value: str, *, field_name: str, strict: bool = False
) -> GtfsServiceTime:
    if strict:
        if _STRICT_SERVICE_TIME.fullmatch(value) is None:
            raise ValueError(f"{field_name} must be in HH:MM:SS format.")
        normalized = value
    else:
        normalized = value.strip()
    parts = normalized.split(":")
    if len(parts) != 3:
        raise ValueError(f"{field_name} must be in HH:MM:SS format.")

    try:
        hours = int(parts[0])
        minutes = int(parts[1])
        seconds = int(parts[2])
    except ValueError as exc:
        raise ValueError(f"{field_name} must contain numeric HH:MM:SS components.") from exc

    if hours < 0 or minutes not in range(60) or seconds not in range(60):
        raise ValueError(f"{field_name} has an invalid HH:MM:SS value.")

    total_seconds = hours * 3_600 + minutes * 60 + seconds
    return GtfsServiceTime(
        total_seconds=total_seconds,
        day_offset=total_seconds // 86_400,
    )


# Extended GTFS route types (hundreds) folded into the base types every consumer
# reads: 0 tram, 1 metro, 2 rail, 3 bus, 4 ferry, 6 aerial lift, 7 funicular,
# 11 trolleybus. Base types and unlisted extended types pass through unchanged.
_EXTENDED_ROUTE_TYPES: tuple[tuple[range, int], ...] = (
    (range(100, 200), 2),
    (range(200, 300), 3),
    (range(300, 400), 2),
    (range(400, 500), 1),
    (range(500, 700), 1),
    (range(700, 800), 3),
    (range(800, 900), 11),
    (range(900, 1000), 0),
    (range(1000, 1100), 4),
    (range(1200, 1300), 4),
    (range(1300, 1400), 6),
    (range(1400, 1500), 7),
)


def normalize_route_type(route_type: int) -> int:
    """The base GTFS route type of a base or extended route_type value."""
    if route_type < 0:
        raise ValueError("route_type must not be negative")
    for values, base in _EXTENDED_ROUTE_TYPES:
        if route_type in values:
            return base
    return route_type


def validate_wgs84_position(
    latitude: float | None,
    longitude: float | None,
    *,
    bounds: ProviderBounds | None = None,
) -> str:
    if latitude is None or longitude is None:
        return "missing_position"
    if not (-90.0 <= latitude <= 90.0 and -180.0 <= longitude <= 180.0):
        return "invalid_wgs84"
    if bounds is None:
        return "valid_wgs84"
    if (
        bounds.min_latitude <= latitude <= bounds.max_latitude
        and bounds.min_longitude <= longitude <= bounds.max_longitude
    ):
        return "valid_provider_bbox"
    return "outside_provider_bbox"
