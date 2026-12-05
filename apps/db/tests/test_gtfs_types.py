from __future__ import annotations

from datetime import date

import pytest

from transit_ops.gtfs.types import (
    ProviderBounds,
    normalize_route_type,
    parse_gtfs_binary,
    parse_gtfs_date,
    parse_gtfs_service_time,
    validate_wgs84_position,
)


def test_parse_gtfs_date_keeps_schedule_dates_as_service_dates() -> None:
    assert parse_gtfs_date("20260524", field_name="calendar_dates.date") == date(
        2026,
        5,
        24,
    )


def test_parse_gtfs_date_rejects_non_reference_shape() -> None:
    with pytest.raises(ValueError, match="YYYYMMDD"):
        parse_gtfs_date("2026-05-24", field_name="calendar_dates.date")


def test_parse_gtfs_service_time_allows_times_after_midnight() -> None:
    parsed = parse_gtfs_service_time("25:35:00", field_name="stop_times.arrival_time")

    assert parsed.total_seconds == 92_100
    assert parsed.day_offset == 1
    assert parsed.clock_time == "01:35:00"


def test_parse_gtfs_binary_accepts_only_zero_or_one() -> None:
    assert parse_gtfs_binary("1", field_name="calendar.monday") is True
    assert parse_gtfs_binary("0", field_name="calendar.sunday") is False

    with pytest.raises(ValueError, match="must be 0 or 1"):
        parse_gtfs_binary("2", field_name="calendar.monday")


def test_validate_wgs84_position_returns_provider_bbox_quality() -> None:
    bounds = ProviderBounds(
        min_latitude=45.25,
        max_latitude=45.75,
        min_longitude=-74.1,
        max_longitude=-73.2,
    )

    assert validate_wgs84_position(45.501, -73.567, bounds=bounds) == "valid_provider_bbox"
    assert validate_wgs84_position(43.653, -79.383, bounds=bounds) == "outside_provider_bbox"
    assert validate_wgs84_position(None, -73.567, bounds=bounds) == "missing_position"
    assert validate_wgs84_position(100.0, -73.567, bounds=bounds) == "invalid_wgs84"


@pytest.mark.parametrize(
    ("route_type", "expected"),
    [(0, 0), (1, 1), (2, 2), (3, 3), (4, 4), (1000, 4), (1200, 4), (1501, 1501)],
)
def test_normalize_route_type_keeps_ferries_and_communal_taxis_distinct(
    route_type: int, expected: int
) -> None:
    # Water transport folds into ferry; taxi services have no base type and keep their own code.
    assert normalize_route_type(route_type) == expected
