from __future__ import annotations

import csv
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass
from datetime import date
from io import TextIOWrapper
from pathlib import Path
from zipfile import ZipFile

from transit_ops.gtfs.types import (
    normalize_route_type,
    parse_gtfs_binary,
    parse_gtfs_date,
    parse_gtfs_service_time,
)
from transit_ops.providers.schedule_ids import ScheduleIdPrefixError

FREQUENCIES_MEMBER = "frequencies.txt"
REQUIRED_STATIC_MEMBERS = {
    "routes.txt",
    "trips.txt",
    "stops.txt",
    "stop_times.txt",
}
OPTIONAL_SERVICE_MEMBERS = {
    "calendar.txt",
    "calendar_dates.txt",
}
REQUIRED_COLUMNS_BY_MEMBER: dict[str, set[str]] = {
    "agency.txt": set(),
    "routes.txt": {"route_id", "route_type"},
    "trips.txt": {"route_id", "service_id", "trip_id"},
    # Validate conditional stop_name requirements per row, not at the header gate.
    "stops.txt": {"stop_id"},
    "stop_times.txt": {"trip_id", "stop_id", "stop_sequence"},
    "calendar.txt": {
        "service_id",
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday",
        "sunday",
        "start_date",
        "end_date",
    },
    "calendar_dates.txt": {"service_id", "date", "exception_type"},
    "shapes.txt": {
        "shape_id",
        "shape_pt_lat",
        "shape_pt_lon",
        "shape_pt_sequence",
    },
    FREQUENCIES_MEMBER: {"trip_id", "start_time", "end_time", "headway_secs"},
}


@dataclass(frozen=True)
class RowRejection:
    row_number: int
    reason: str


def _normalize_row(row: dict[str, str | None]) -> dict[str, str]:
    normalized: dict[str, str] = {}
    for key, value in row.items():
        if key is None:
            continue
        normalized[key] = value.strip() if isinstance(value, str) else ""
    return normalized


def _blank_to_none(value: str | None) -> str | None:
    if value is None:
        return None
    stripped = value.strip()
    return stripped or None


def _require_value(row: Mapping[str, str], column_name: str, member_name: str) -> str:
    value = _blank_to_none(row.get(column_name))
    if value is None:
        raise ValueError(f"{member_name} requires non-empty column '{column_name}'.")
    return value


def _parse_optional_int(value: str | None) -> int | None:
    normalized = _blank_to_none(value)
    return int(normalized) if normalized is not None else None


def _parse_required_int(row: Mapping[str, str], column_name: str, member_name: str) -> int:
    return int(_require_value(row, column_name, member_name))


def _parse_optional_float(value: str | None) -> float | None:
    normalized = _blank_to_none(value)
    return float(normalized) if normalized is not None else None


def _parse_gtfs_date(value: str, member_name: str, column_name: str) -> date:
    return parse_gtfs_date(value, field_name=f"{member_name}.{column_name}")


def _parse_gtfs_bool(row: Mapping[str, str], column_name: str, member_name: str) -> bool:
    return parse_gtfs_binary(
        _require_value(row, column_name, member_name),
        field_name=f"{member_name}.{column_name}",
    )


def _validate_gtfs_service_time(value: str | None, column_name: str) -> str | None:
    normalized = _blank_to_none(value)
    if normalized is None:
        return None
    parse_gtfs_service_time(normalized, field_name=f"stop_times.{column_name}")
    return normalized


def _discover_gtfs_members_from_zip(zip_file: ZipFile) -> dict[str, str]:
    member_map: dict[str, str] = {}
    for member_name in zip_file.namelist():
        if member_name.endswith("/"):
            continue
        member_key = Path(member_name).name.lower()
        if not member_key:
            continue
        if member_key in member_map:
            raise ValueError(
                f"Duplicate GTFS member basename '{member_key}' found in archive."
            )
        member_map[member_key] = member_name
    return member_map


def validate_required_static_members(
    member_map: Mapping[str, str],
    *,
    strict_gtfs: bool = True,
) -> None:
    missing_members = sorted(REQUIRED_STATIC_MEMBERS - set(member_map))
    if missing_members:
        missing_display = ", ".join(missing_members)
        raise ValueError(f"Missing required GTFS members: {missing_display}")
    if strict_gtfs and not (OPTIONAL_SERVICE_MEMBERS & set(member_map)):
        raise ValueError("At least one of calendar.txt or calendar_dates.txt must be present.")


def _iter_gtfs_rows(
    zip_file: ZipFile,
    *,
    member_name: str,
    required_columns: set[str],
) -> Iterator[dict[str, str]]:
    with (
        zip_file.open(member_name, "r") as raw_handle,
        TextIOWrapper(raw_handle, encoding="utf-8-sig", newline="") as text_handle,
    ):
        reader = csv.DictReader(text_handle)
        fieldnames = set(reader.fieldnames or [])
        if not fieldnames:
            raise ValueError(f"{member_name} is missing a header row.")

        missing_columns = sorted(required_columns - fieldnames)
        if missing_columns:
            missing_display = ", ".join(missing_columns)
            raise ValueError(f"{member_name} is missing required columns: {missing_display}")

        for row in reader:
            yield _normalize_row(row)


def _normalize_id(value: str, id_normalizer: Callable[[str], str] | None) -> str:
    return id_normalizer(value) if id_normalizer is not None else value


def _normalize_optional_id(
    value: str | None, id_normalizer: Callable[[str], str] | None
) -> str | None:
    if value is None or id_normalizer is None:
        return value
    return id_normalizer(value)


def _build_agency_record(
    row: Mapping[str, str],
    *,
    provider_id: str,
    dataset_version_id: int | None,
    id_normalizer: Callable[[str], str] | None = None,
) -> dict[str, object]:
    del id_normalizer
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "agency_id": _blank_to_none(row.get("agency_id")),
        "agency_name": _blank_to_none(row.get("agency_name")),
    }


def _build_route_record(
    row: Mapping[str, str],
    *,
    provider_id: str,
    dataset_version_id: int | None,
    id_normalizer: Callable[[str], str] | None = None,
) -> dict[str, object]:
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "route_id": _normalize_id(_require_value(row, "route_id", "routes.txt"), id_normalizer),
        "agency_id": _blank_to_none(row.get("agency_id")),
        "route_short_name": _blank_to_none(row.get("route_short_name")),
        "route_long_name": _blank_to_none(row.get("route_long_name")),
        "route_desc": _blank_to_none(row.get("route_desc")),
        "route_type": normalize_route_type(_parse_required_int(row, "route_type", "routes.txt")),
        "route_url": _blank_to_none(row.get("route_url")),
        "route_color": _blank_to_none(row.get("route_color")),
        "route_text_color": _blank_to_none(row.get("route_text_color")),
        "route_desc_detail": _blank_to_none(row.get("route_desc_detail")),
        "route_sort_order": _parse_optional_int(row.get("route_sort_order")),
        "continuous_pickup": _parse_optional_int(row.get("continuous_pickup")),
        "continuous_drop_off": _parse_optional_int(row.get("continuous_drop_off")),
        "network_id": _blank_to_none(row.get("network_id")),
    }


def _build_trip_record(
    row: Mapping[str, str],
    *,
    provider_id: str,
    dataset_version_id: int | None,
    id_normalizer: Callable[[str], str] | None = None,
) -> dict[str, object]:
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "trip_id": _normalize_id(_require_value(row, "trip_id", "trips.txt"), id_normalizer),
        "route_id": _normalize_id(_require_value(row, "route_id", "trips.txt"), id_normalizer),
        "service_id": _normalize_id(_require_value(row, "service_id", "trips.txt"), id_normalizer),
        "trip_headsign": _blank_to_none(row.get("trip_headsign")),
        "trip_short_name": _blank_to_none(row.get("trip_short_name")),
        "direction_id": _parse_optional_int(row.get("direction_id")),
        "block_id": _blank_to_none(row.get("block_id")),
        "shape_id": _normalize_optional_id(_blank_to_none(row.get("shape_id")), id_normalizer),
        "route_pattern_id": _blank_to_none(row.get("route_pattern_id")),
        "note_fr": _blank_to_none(row.get("note_fr")),
        "note_en": _blank_to_none(row.get("note_en")),
        "wheelchair_accessible": _parse_optional_int(row.get("wheelchair_accessible")),
        "bikes_allowed": _parse_optional_int(row.get("bikes_allowed")),
    }


def _build_stop_record(
    row: Mapping[str, str],
    *,
    provider_id: str,
    dataset_version_id: int | None,
    id_normalizer: Callable[[str], str] | None = None,
) -> dict[str, object]:
    # GTFS requires stop_name for location types 0/1/2; types 3/4 may omit it.
    location_type = _parse_optional_int(row.get("location_type"))
    stop_name = _blank_to_none(row.get("stop_name"))
    if stop_name is None and location_type not in (3, 4):
        raise ValueError(
            "stops.txt requires non-empty column 'stop_name' for location_type "
            "0/1/2 (stop/station/entrance)."
        )
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "stop_id": _normalize_id(_require_value(row, "stop_id", "stops.txt"), id_normalizer),
        "stop_code": _blank_to_none(row.get("stop_code")),
        "stop_name": stop_name,
        "stop_desc": _blank_to_none(row.get("stop_desc")),
        "stop_lat": _parse_optional_float(row.get("stop_lat")),
        "stop_lon": _parse_optional_float(row.get("stop_lon")),
        "zone_id": _blank_to_none(row.get("zone_id")),
        "stop_url": _blank_to_none(row.get("stop_url")),
        "location_type": location_type,
        "parent_station": _normalize_optional_id(
            _blank_to_none(row.get("parent_station")), id_normalizer
        ),
        "stop_timezone": _blank_to_none(row.get("stop_timezone")),
        "wheelchair_boarding": _parse_optional_int(row.get("wheelchair_boarding")),
        "platform_code": _blank_to_none(row.get("platform_code")),
    }


def _build_stop_time_record(
    row: Mapping[str, str],
    *,
    provider_id: str,
    dataset_version_id: int | None,
    id_normalizer: Callable[[str], str] | None = None,
) -> dict[str, object]:
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "trip_id": _normalize_id(_require_value(row, "trip_id", "stop_times.txt"), id_normalizer),
        "stop_sequence": _parse_required_int(row, "stop_sequence", "stop_times.txt"),
        "stop_id": _normalize_id(_require_value(row, "stop_id", "stop_times.txt"), id_normalizer),
        "arrival_time": _validate_gtfs_service_time(row.get("arrival_time"), "arrival_time"),
        "departure_time": _validate_gtfs_service_time(
            row.get("departure_time"),
            "departure_time",
        ),
        "stop_headsign": _blank_to_none(row.get("stop_headsign")),
        "pickup_type": _parse_optional_int(row.get("pickup_type")),
        "drop_off_type": _parse_optional_int(row.get("drop_off_type")),
        "continuous_pickup": _parse_optional_int(row.get("continuous_pickup")),
        "continuous_drop_off": _parse_optional_int(row.get("continuous_drop_off")),
        "shape_dist_traveled": _parse_optional_float(row.get("shape_dist_traveled")),
        "timepoint": _parse_optional_int(row.get("timepoint")),
    }


def _build_calendar_record(
    row: Mapping[str, str],
    *,
    provider_id: str,
    dataset_version_id: int | None,
    id_normalizer: Callable[[str], str] | None = None,
) -> dict[str, object]:
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "service_id": _normalize_id(
            _require_value(row, "service_id", "calendar.txt"), id_normalizer
        ),
        "monday": _parse_gtfs_bool(row, "monday", "calendar.txt"),
        "tuesday": _parse_gtfs_bool(row, "tuesday", "calendar.txt"),
        "wednesday": _parse_gtfs_bool(row, "wednesday", "calendar.txt"),
        "thursday": _parse_gtfs_bool(row, "thursday", "calendar.txt"),
        "friday": _parse_gtfs_bool(row, "friday", "calendar.txt"),
        "saturday": _parse_gtfs_bool(row, "saturday", "calendar.txt"),
        "sunday": _parse_gtfs_bool(row, "sunday", "calendar.txt"),
        "start_date": _parse_gtfs_date(
            _require_value(row, "start_date", "calendar.txt"),
            "calendar.txt",
            "start_date",
        ),
        "end_date": _parse_gtfs_date(
            _require_value(row, "end_date", "calendar.txt"),
            "calendar.txt",
            "end_date",
        ),
    }


def _build_calendar_date_record(
    row: Mapping[str, str],
    *,
    provider_id: str,
    dataset_version_id: int | None,
    id_normalizer: Callable[[str], str] | None = None,
) -> dict[str, object]:
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "service_id": _normalize_id(
            _require_value(row, "service_id", "calendar_dates.txt"), id_normalizer
        ),
        "service_date": _parse_gtfs_date(
            _require_value(row, "date", "calendar_dates.txt"),
            "calendar_dates.txt",
            "date",
        ),
        "exception_type": _parse_required_int(row, "exception_type", "calendar_dates.txt"),
    }


def _build_shape_record(
    row: Mapping[str, str],
    *,
    provider_id: str,
    dataset_version_id: int | None,
    id_normalizer: Callable[[str], str] | None = None,
) -> dict[str, object]:
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "shape_id": _normalize_id(_require_value(row, "shape_id", "shapes.txt"), id_normalizer),
        "shape_pt_sequence": _parse_required_int(
            row,
            "shape_pt_sequence",
            "shapes.txt",
        ),
        "shape_pt_lat": _parse_optional_float(row.get("shape_pt_lat")),
        "shape_pt_lon": _parse_optional_float(row.get("shape_pt_lon")),
        "route_pattern_id": _blank_to_none(row.get("route_pattern_id")),
    }


def _build_frequency_record(
    row: Mapping[str, str],
    *,
    provider_id: str,
    dataset_version_id: int | None,
    id_normalizer: Callable[[str], str] | None = None,
) -> dict[str, object]:
    trip_id = _normalize_id(_require_value(row, "trip_id", FREQUENCIES_MEMBER), id_normalizer)
    start = _require_value(row, "start_time", FREQUENCIES_MEMBER)
    end = _require_value(row, "end_time", FREQUENCIES_MEMBER)
    start_s = parse_gtfs_service_time(start, field_name="frequencies.start_time").total_seconds
    end_s = parse_gtfs_service_time(end, field_name="frequencies.end_time").total_seconds
    if end_s <= start_s:
        raise ValueError("frequencies.end_time must be after start_time.")
    headway = int(_require_value(row, "headway_secs", FREQUENCIES_MEMBER))
    if headway <= 0:
        raise ValueError("frequencies.headway_secs must be positive.")
    exact_text = _blank_to_none(row.get("exact_times"))
    if exact_text is not None and exact_text not in {"0", "1"}:
        raise ValueError("frequencies.exact_times must be 0 or 1.")
    exact = int(exact_text) if exact_text is not None else None
    return {
        "provider_id": provider_id,
        "dataset_version_id": dataset_version_id,
        "trip_id": trip_id,
        "start_time": start,
        "end_time": end,
        "headway_secs": headway,
        "exact_times": exact,
    }


_BUILDERS: dict[str, Callable[..., dict[str, object]]] = {
    FREQUENCIES_MEMBER: _build_frequency_record,
    "agency.txt": _build_agency_record,
    "routes.txt": _build_route_record,
    "trips.txt": _build_trip_record,
    "stops.txt": _build_stop_record,
    "stop_times.txt": _build_stop_time_record,
    "calendar.txt": _build_calendar_record,
    "calendar_dates.txt": _build_calendar_date_record,
    "shapes.txt": _build_shape_record,
}


def iter_member_rows(
    archive: ZipFile,
    member: str,
    *,
    provider_id: str,
    dataset_version_id: int | None = None,
    id_normalizer: Callable[[str], str] | None = None,
) -> Iterator[dict[str, object] | RowRejection]:
    if member not in _BUILDERS:
        raise ValueError(
            f"Unknown GTFS member '{member}'; known keys: {', '.join(sorted(_BUILDERS))}"
        )
    member_name = _discover_gtfs_members_from_zip(archive).get(member)
    if member_name is None:
        return
    rows = _iter_gtfs_rows(
        archive,
        member_name=member_name,
        required_columns=REQUIRED_COLUMNS_BY_MEMBER[member],
    )
    builder = _BUILDERS[member]
    for row_number, row in enumerate(rows, start=1):
        try:
            yield builder(
                row,
                provider_id=provider_id,
                dataset_version_id=dataset_version_id,
                id_normalizer=id_normalizer,
            )
        except ScheduleIdPrefixError:
            raise
        except ValueError as exc:
            yield RowRejection(row_number, str(exc))


def required_members(archive: ZipFile, *, strict_gtfs: bool = True) -> None:
    validate_required_static_members(
        _discover_gtfs_members_from_zip(archive), strict_gtfs=strict_gtfs
    )
