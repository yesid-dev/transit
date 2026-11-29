from __future__ import annotations

import csv
import hashlib
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass
from datetime import date
from io import BufferedIOBase, TextIOWrapper
from pathlib import Path
from zipfile import ZipExtFile, ZipFile

from transit_ops.gtfs.types import (
    parse_gtfs_binary,
    parse_gtfs_date,
    parse_gtfs_service_time,
)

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
    # Single-agency feeds may omit agency_id; synthesize the provider key.
    "agency.txt": {
        "agency_name",
        "agency_url",
        "agency_timezone",
    },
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
    "directions.txt": {
        "route_direction_id",
        "route_id",
        "direction_id",
        "direction",
        "direction_legacy",
    },
    "feed_info.txt": {
        "feed_publisher_name",
        "feed_publisher_url",
        "feed_lang",
    },
    "route_patterns.txt": {
        "route_pattern_id",
        "route_id",
        "direction_id",
        "route_pattern_typicality",
    },
    "shapes.txt": {
        "shape_id",
        "shape_pt_lat",
        "shape_pt_lon",
        "shape_pt_sequence",
    },
    "translations.txt": {
        "table_name",
        "field_name",
        "language",
        "record_id",
        "translation",
    },
}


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


def _synthesized_agency_id(provider_id: str) -> str:
    return provider_id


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


def _parse_optional_gtfs_date(
    value: str | None, member_name: str, column_name: str
) -> date | None:
    normalized = _blank_to_none(value)
    if normalized is None:
        return None
    return _parse_gtfs_date(normalized, member_name, column_name)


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


def _build_agency_record(
    row: Mapping[str, str],
    *,
    provider_id: str,
    dataset_version_id: int | None,
) -> dict[str, object]:
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "agency_id": _blank_to_none(row.get("agency_id"))
        or _synthesized_agency_id(provider_id),
        "agency_name": _require_value(row, "agency_name", "agency.txt"),
        "agency_url": _require_value(row, "agency_url", "agency.txt"),
        "agency_timezone": _require_value(row, "agency_timezone", "agency.txt"),
        "agency_lang": _blank_to_none(row.get("agency_lang")),
        "agency_phone": _blank_to_none(row.get("agency_phone")),
        "agency_fare_url": _blank_to_none(row.get("agency_fare_url")),
    }


def _build_feed_info_record(
    row: Mapping[str, str],
    *,
    provider_id: str,
    dataset_version_id: int | None,
) -> dict[str, object]:
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "feed_publisher_name": _require_value(
            row,
            "feed_publisher_name",
            "feed_info.txt",
        ),
        "feed_publisher_url": _require_value(
            row,
            "feed_publisher_url",
            "feed_info.txt",
        ),
        "feed_lang": _require_value(row, "feed_lang", "feed_info.txt"),
        "feed_start_date": _parse_optional_gtfs_date(
            row.get("feed_start_date"), "feed_info.txt", "feed_start_date"
        ),
        "feed_end_date": _parse_optional_gtfs_date(
            row.get("feed_end_date"), "feed_info.txt", "feed_end_date"
        ),
        "feed_version": _blank_to_none(row.get("feed_version")),
    }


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


def discover_gtfs_members(archive_path: Path) -> dict[str, str]:
    with ZipFile(archive_path) as zip_file:
        return _discover_gtfs_members_from_zip(zip_file)


def validate_required_static_members(
    member_map: Mapping[str, str],
    *,
    strict_gtfs: bool = True,
    conformance: list[dict[str, str]] | None = None,
) -> None:
    missing_members = sorted(REQUIRED_STATIC_MEMBERS - set(member_map))
    if missing_members:
        missing_display = ", ".join(missing_members)
        raise ValueError(f"Missing required GTFS members: {missing_display}")
    if not (OPTIONAL_SERVICE_MEMBERS & set(member_map)):
        if strict_gtfs:
            raise ValueError(
                "At least one of calendar.txt or calendar_dates.txt must be present."
            )
        if conformance is not None:
            conformance.append(
                {
                    "member": "calendar.txt",
                    "kind": "missing_service_calendar",
                    "detail": "no calendar.txt or calendar_dates.txt present",
                }
            )


@dataclass(frozen=True)
class _MemberMetadata:
    columns: list[str]
    row_count: int
    checksum_sha256: str


class _HashingReader(BufferedIOBase):
    """Hash the unchanged member bytes delivered to the text decoder."""

    def __init__(self, source: ZipExtFile, update: Callable[[bytes], None]) -> None:
        self.source = source
        self.update = update

    @property
    def name(self) -> str:
        return self.source.name

    def readable(self) -> bool:
        return True

    def read1(self, size: int = -1) -> bytes:
        data = self.source.read1(size)
        self.update(data)
        return data

    def read(self, size: int = -1) -> bytes:
        data = self.source.read(size)
        self.update(data)
        return data


def _iter_gtfs_rows(
    zip_file: ZipFile,
    *,
    member_name: str,
    required_columns: set[str],
    member_metadata: dict[str, _MemberMetadata] | None = None,
) -> Iterator[dict[str, str]]:
    digest = hashlib.sha256()
    with (
        zip_file.open(member_name, "r") as raw_handle,
        TextIOWrapper(
            _HashingReader(raw_handle, digest.update)
            if member_metadata is not None
            else raw_handle,
            encoding="utf-8-sig",
            newline="",
        ) as text_handle,
    ):
        reader = csv.DictReader(text_handle)
        columns = list(reader.fieldnames or [])
        fieldnames = set(columns)
        if not fieldnames:
            raise ValueError(f"{member_name} is missing a header row.")

        missing_columns = sorted(required_columns - fieldnames)
        if missing_columns:
            missing_display = ", ".join(missing_columns)
            raise ValueError(f"{member_name} is missing required columns: {missing_display}")

        row_count = 0
        for row in reader:
            row_count += 1
            yield _normalize_row(row)
        # Publish a complete receipt only after EOF.
        if member_metadata is not None:
            member_metadata[member_name] = _MemberMetadata(columns, row_count, digest.hexdigest())


def _build_route_record(
    row: Mapping[str, str],
    *,
    provider_id: str,
    dataset_version_id: int | None,
) -> dict[str, object]:
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "route_id": _require_value(row, "route_id", "routes.txt"),
        "agency_id": _blank_to_none(row.get("agency_id")),
        "route_short_name": _blank_to_none(row.get("route_short_name")),
        "route_long_name": _blank_to_none(row.get("route_long_name")),
        "route_desc": _blank_to_none(row.get("route_desc")),
        "route_type": _parse_required_int(row, "route_type", "routes.txt"),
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
) -> dict[str, object]:
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "trip_id": _require_value(row, "trip_id", "trips.txt"),
        "route_id": _require_value(row, "route_id", "trips.txt"),
        "service_id": _require_value(row, "service_id", "trips.txt"),
        "trip_headsign": _blank_to_none(row.get("trip_headsign")),
        "trip_short_name": _blank_to_none(row.get("trip_short_name")),
        "direction_id": _parse_optional_int(row.get("direction_id")),
        "block_id": _blank_to_none(row.get("block_id")),
        "shape_id": _blank_to_none(row.get("shape_id")),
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
        "stop_id": _require_value(row, "stop_id", "stops.txt"),
        "stop_code": _blank_to_none(row.get("stop_code")),
        "stop_name": stop_name,
        "stop_desc": _blank_to_none(row.get("stop_desc")),
        "stop_lat": _parse_optional_float(row.get("stop_lat")),
        "stop_lon": _parse_optional_float(row.get("stop_lon")),
        "zone_id": _blank_to_none(row.get("zone_id")),
        "stop_url": _blank_to_none(row.get("stop_url")),
        "location_type": location_type,
        "parent_station": _blank_to_none(row.get("parent_station")),
        "stop_timezone": _blank_to_none(row.get("stop_timezone")),
        "wheelchair_boarding": _parse_optional_int(row.get("wheelchair_boarding")),
        "platform_code": _blank_to_none(row.get("platform_code")),
    }


def _build_stop_time_record(
    row: Mapping[str, str],
    *,
    provider_id: str,
    dataset_version_id: int | None,
) -> dict[str, object]:
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "trip_id": _require_value(row, "trip_id", "stop_times.txt"),
        "stop_sequence": _parse_required_int(row, "stop_sequence", "stop_times.txt"),
        "stop_id": _require_value(row, "stop_id", "stop_times.txt"),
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
) -> dict[str, object]:
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "service_id": _require_value(row, "service_id", "calendar.txt"),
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
) -> dict[str, object]:
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "service_id": _require_value(row, "service_id", "calendar_dates.txt"),
        "service_date": _parse_gtfs_date(
            _require_value(row, "date", "calendar_dates.txt"),
            "calendar_dates.txt",
            "date",
        ),
        "exception_type": _parse_required_int(row, "exception_type", "calendar_dates.txt"),
    }


def _build_direction_record(
    row: Mapping[str, str],
    *,
    provider_id: str,
    dataset_version_id: int | None,
) -> dict[str, object]:
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "route_direction_id": _require_value(row, "route_direction_id", "directions.txt"),
        "route_id": _require_value(row, "route_id", "directions.txt"),
        "direction_id": _parse_required_int(row, "direction_id", "directions.txt"),
        "direction": _require_value(row, "direction", "directions.txt"),
        "direction_legacy": _require_value(row, "direction_legacy", "directions.txt"),
    }


def _build_route_pattern_record(
    row: Mapping[str, str],
    *,
    provider_id: str,
    dataset_version_id: int | None,
) -> dict[str, object]:
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "route_pattern_id": _require_value(
            row,
            "route_pattern_id",
            "route_patterns.txt",
        ),
        "route_id": _require_value(row, "route_id", "route_patterns.txt"),
        "direction_id": _parse_required_int(row, "direction_id", "route_patterns.txt"),
        "route_pattern_typicality": _parse_required_int(
            row,
            "route_pattern_typicality",
            "route_patterns.txt",
        ),
    }


def _build_shape_record(
    row: Mapping[str, str],
    *,
    provider_id: str,
    dataset_version_id: int | None,
) -> dict[str, object]:
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "shape_id": _require_value(row, "shape_id", "shapes.txt"),
        "shape_pt_sequence": _parse_required_int(
            row,
            "shape_pt_sequence",
            "shapes.txt",
        ),
        "shape_pt_lat": _parse_optional_float(row.get("shape_pt_lat")),
        "shape_pt_lon": _parse_optional_float(row.get("shape_pt_lon")),
        "route_pattern_id": _blank_to_none(row.get("route_pattern_id")),
    }


def _build_translation_record(
    row: Mapping[str, str],
    *,
    provider_id: str,
    dataset_version_id: int | None,
    translation_row_number: int,
) -> dict[str, object]:
    return {
        "dataset_version_id": dataset_version_id,
        "provider_id": provider_id,
        "translation_row_number": translation_row_number,
        "table_name": _require_value(row, "table_name", "translations.txt"),
        "field_name": _require_value(row, "field_name", "translations.txt"),
        "language": _require_value(row, "language", "translations.txt"),
        "record_id": _require_value(row, "record_id", "translations.txt"),
        "translation": _require_value(row, "translation", "translations.txt"),
    }
