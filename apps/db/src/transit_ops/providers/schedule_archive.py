"""Dated GTFS schedule reader over one caller-identified archive, without storage reads."""

import csv
import zlib
from collections import Counter, defaultdict
from collections.abc import Collection, Mapping
from dataclasses import dataclass
from datetime import date, datetime
from functools import cached_property
from hashlib import sha256
from io import BytesIO, TextIOWrapper
from pathlib import PurePosixPath, PureWindowsPath
from types import MappingProxyType
from typing import Any
from zipfile import BadZipFile, ZipFile
from zoneinfo import ZoneInfo

from transit_ops.gtfs.static_gtfs import (
    FREQUENCIES_MEMBER,
    RowRejection,
    iter_member_rows,
    required_members,
)
from transit_ops.gtfs.types import parse_gtfs_service_time
from transit_ops.providers.corridor_paths import (
    Coordinate,
    CorridorPath,
    Pattern,
    cut_corridor_paths,
)
from transit_ops.providers.schedule import (
    InvalidScheduleEdition,
    ScheduleDay,
    ScheduledStop,
    ScheduledStopTime,
    ScheduledTrip,
    ScheduleMembersUnknown,
    service_day_start,
)

_SCHEDULE_MEMBERS: Mapping[str, str] = {
    "routes": "routes.txt",
    "trips": "trips.txt",
    "stops": "stops.txt",
    "stop_times": "stop_times.txt",
    "calendar": "calendar.txt",
    "calendar_dates": "calendar_dates.txt",
    "frequencies": FREQUENCIES_MEMBER,
}
_WEEKDAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")


@dataclass(frozen=True, init=False)
class ArchiveScheduleContext:
    timezone: ZoneInfo
    edition_sha256: str
    days: Mapping[date, ScheduleDay]
    _trips: Mapping[str, ScheduledTrip]
    _times: Mapping[str, tuple[ScheduledStopTime, ...]]
    _stops: Mapping[str, ScheduledStop]
    _calendar: tuple[dict[str, Any], ...]
    _calendar_dates: tuple[dict[str, Any], ...]
    route_types: Mapping[str, int]
    search_routes: tuple[dict[str, Any], ...]
    search_stops: tuple[dict[str, Any], ...]
    route_directions: Mapping[str, list[dict[str, Any]]]
    route_shapes: Mapping[str, list[dict[str, Any]]]
    _corridor_patterns: tuple[Pattern, ...]
    _shape_paths: Mapping[str, list[Coordinate]]

    def __init__(
        self,
        *,
        provider_id: str,
        dataset_version_id: int,
        edition_sha256: str,
        archive_bytes: bytes | None,
        service_dates: Collection[date],
        timezone: ZoneInfo,
    ) -> None:
        dates = frozenset(service_dates)
        if archive_bytes is None:
            raise ScheduleMembersUnknown("schedule_members_unknown")
        try:
            archive = ZipFile(BytesIO(archive_bytes))
            names = [
                PurePosixPath(n).name.lower() for n in archive.namelist() if not n.endswith("/")
            ]
        except (BadZipFile, OSError, ValueError) as exc:
            raise ScheduleMembersUnknown("schedule_members_unknown") from exc
        with archive:
            if sha256(archive_bytes).hexdigest() != edition_sha256:
                raise InvalidScheduleEdition(dataset_version_id, "checksum_mismatch")
            rows, times, trips_columns, stops_columns = _read_members(
                archive, names, provider_id, dataset_version_id
            )
            trips = _trips(
                rows,
                times,
                dataset_version_id,
                wheelchair_accessible_present="wheelchair_accessible" in trips_columns,
            )
            boarding = {
                r["stop_id"]: _declared_value(
                    r["wheelchair_boarding"], present="wheelchair_boarding" in stops_columns
                )
                for r in rows["stops"]
            }
            parents = {r["stop_id"]: r["parent_station"] for r in rows["stops"]}
            resolved_boarding = _inherit_wheelchair_boarding(boarding, parents)
            stops = {
                r["stop_id"]: ScheduledStop(
                    r["stop_id"],
                    r["stop_lat"],
                    r["stop_lon"],
                    resolved_boarding[r["stop_id"]],
                    r["parent_station"],
                )
                for r in rows["stops"]
            }
            if len(stops) != len(rows["stops"]):
                raise InvalidScheduleEdition(dataset_version_id, "duplicate_stop_ids")
            branches: dict[tuple[str, int, str], Counter[tuple[str, ...]]] = defaultdict(Counter)
            shapes_by_branch: dict[
                tuple[str, int, str, tuple[str, ...]], Counter[str]
            ] = defaultdict(Counter)
            for row in rows["trips"]:
                trip_id = row["trip_id"]
                if trip_id in trips:
                    direction = row["direction_id"] or 0
                    headsign = row["trip_headsign"] or ""
                    pattern = tuple(time.stop_id for time in times[trip_id])
                    branches[row["route_id"], direction, headsign][pattern] += 1
                    if shape_id := trips[trip_id].shape_id:
                        shapes_by_branch[row["route_id"], direction, headsign, pattern][
                            shape_id
                        ] += 1
            directions: dict[str, list[dict[str, Any]]] = defaultdict(list)
            branches_with_shape = []
            for (route, direction, headsign), patterns in sorted(branches.items()):
                pattern, _ = min(patterns.items(), key=lambda item: (-item[1], item[0]))
                branch = {
                    "dir": direction,
                    "headsign": headsign,
                    "stops": [{"id": stop, "seq": index} for index, stop in enumerate(pattern, 1)],
                }
                directions[route].append(branch)
                candidates = shapes_by_branch[route, direction, headsign, pattern]
                if candidates:
                    shape = min(candidates, key=lambda name: (-candidates[name], name))
                    branches_with_shape.append((route, branch, shape))
            ranked_patterns = sorted(
                (-count, route, direction, pattern, shape)
                for (route, direction, _, pattern), candidates in shapes_by_branch.items()
                for shape, count in candidates.items()
            )
            selected_shapes = {shape for _, _, _, _, shape in ranked_patterns}
            shapes = _read_shapes_and_verify_remaining(
                archive, provider_id, dataset_version_id, selected_shapes
            )
        calendar = tuple(rows["calendar"])
        calendar_dates = tuple(rows["calendar_dates"])
        days = _days(calendar, calendar_dates, trips, dates, edition_sha256)
        route_shapes: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for route, branch, shape_id in branches_with_shape:
            if len(coords := shapes.get(shape_id, [])) > 1:
                route_shapes[route].append(
                    {
                        **branch,
                        "shape": {"type": "LineString", "coordinates": coords},
                    }
                )
        object.__setattr__(self, "route_directions", MappingProxyType(directions))
        object.__setattr__(self, "route_shapes", MappingProxyType(route_shapes))
        object.__setattr__(
            self, "_corridor_patterns", tuple(entry[1:] for entry in ranked_patterns)
        )
        object.__setattr__(self, "_shape_paths", MappingProxyType(shapes))
        object.__setattr__(self, "timezone", timezone)
        object.__setattr__(self, "edition_sha256", edition_sha256)
        object.__setattr__(self, "days", MappingProxyType(days))
        object.__setattr__(self, "_trips", MappingProxyType(trips))
        object.__setattr__(self, "_times", MappingProxyType(times))
        object.__setattr__(self, "_stops", MappingProxyType(stops))
        object.__setattr__(self, "_calendar", calendar)
        object.__setattr__(self, "_calendar_dates", calendar_dates)
        object.__setattr__(
            self,
            "route_types",
            MappingProxyType({r["route_id"]: r["route_type"] for r in rows["routes"]}),
        )
        object.__setattr__(
            self,
            "search_routes",
            tuple(
                {
                    "id": row["route_id"],
                    "short": row["route_short_name"] or "",
                    "long": row["route_long_name"],
                    "type": row["route_type"],
                    "color": row["route_color"],
                }
                for row in sorted(rows["routes"], key=lambda row: row["route_id"])
            ),
        )
        object.__setattr__(
            self,
            "search_stops",
            tuple(
                {
                    "id": row["stop_id"],
                    "code": row["stop_code"],
                    "name": row["stop_name"],
                    "lat": row["stop_lat"],
                    "lon": row["stop_lon"],
                    **(
                        {"wheelchair_boarding": "yes" if boarding_value == 1 else "no"}
                        if (boarding_value := resolved_boarding[row["stop_id"]]) in (1, 2)
                        else {}
                    ),
                }
                for row in sorted(rows["stops"], key=lambda row: row["stop_id"])
                if row["stop_name"]
                and row["stop_lat"] is not None
                and row["stop_lon"] is not None
                and row["location_type"] in (0, None)
            ),
        )

    def for_dates(self, service_dates: Collection[date]) -> "ArchiveScheduleContext":
        """Return a view of this parsed edition scoped to ``service_dates`` without re-reading."""
        requested = frozenset(service_dates)
        if requested == frozenset(self.days):
            return self
        copy = object.__new__(type(self))
        for name in (
            "timezone",
            "edition_sha256",
            "_trips",
            "_times",
            "_stops",
            "_calendar",
            "_calendar_dates",
            "route_types",
            "search_routes",
            "search_stops",
            "route_directions",
            "route_shapes",
            "_corridor_patterns",
            "_shape_paths",
        ):
            object.__setattr__(copy, name, getattr(self, name))
        if "corridor_paths" in self.__dict__:
            object.__setattr__(copy, "corridor_paths", self.__dict__["corridor_paths"])
        days = _days(
            self._calendar, self._calendar_dates, self._trips, requested, self.edition_sha256
        )
        object.__setattr__(copy, "days", MappingProxyType(days))
        return copy

    @cached_property
    def service_span(self) -> tuple[date, date] | None:
        """First and last dates the calendar can run service, or None without a calendar."""
        starts = [row["start_date"] for row in self._calendar]
        ends = [row["end_date"] for row in self._calendar]
        added = [row["service_date"] for row in self._calendar_dates if row["exception_type"] == 1]
        if not starts and not added:
            return None
        return min(starts + added), max(ends + added)

    def serves(self, service_date: date) -> bool:
        """Whether ``service_date`` lies within this edition's calendar."""
        span = self.service_span
        return span is not None and span[0] <= service_date <= span[1]

    def service_starts_after(self, service_date: date) -> bool:
        """Whether this edition was published ahead of service starting after the date."""
        span = self.service_span
        return span is not None and span[0] > service_date

    @cached_property
    def corridor_paths(self) -> tuple[CorridorPath, ...]:
        return cut_corridor_paths(self._corridor_patterns, self._shape_paths, self._stops)

    def search_index(self, day: date) -> dict[str, Any]:
        # Include the full edition so a weekend index still lists weekday-only service.
        routes_by_stop: dict[str, set[str]] = defaultdict(set)
        for trip_id, trip in self._trips.items():
            for time in self._times[trip_id]:
                routes_by_stop[time.stop_id].add(trip.route_id)
        stops = []
        modes = {0: "tram", 1: "metro", 2: "rail", 3: "bus", 4: "ferry"}
        for row in self.search_stops:
            routes = sorted(routes_by_stop[row["id"]])
            if not routes:
                continue
            kinds = {
                modes.get(self.route_types[route]) for route in routes if route in self.route_types
            }
            stops.append(
                {**row, "routes": routes, "mode": next(iter(kinds)) if len(kinds) == 1 else None}
            )
        return {
            "date": day.isoformat(),
            "routes": self.search_routes,
            "stops": stops,
            "route_directions": dict(self.route_directions),
        }

    def trip(self, service_date: date, trip_id: str) -> ScheduledTrip | None:
        return self._trips[trip_id] if trip_id in self.days[service_date].trip_ids else None

    def stop_times(self, service_date: date, trip_id: str) -> tuple[ScheduledStopTime, ...]:
        return self._times[trip_id] if trip_id in self.days[service_date].trip_ids else ()

    def stop(self, service_date: date, stop_id: str) -> ScheduledStop | None:
        self.days[service_date]
        return self._stops.get(stop_id)

    def service_day_start(self, service_date: date) -> datetime:
        self.days[service_date]
        return service_day_start(service_date, self.timezone)


def archive_service_span(archive_bytes: bytes) -> tuple[date, date] | None:
    """First and last dates an archive's calendar can run service, read cheaply.

    Regular calendar ranges and added dates (exception_type 1) count; a removal
    never extends the span. None when the archive has no calendar rows.
    """
    starts: list[date] = []
    ends: list[date] = []
    with ZipFile(BytesIO(archive_bytes)) as archive:
        for member in ("calendar.txt", "calendar_dates.txt"):
            for row in iter_member_rows(archive, member, provider_id="", dataset_version_id=0):
                if isinstance(row, RowRejection):
                    raise ValueError(f"Unreadable {member} row {row.row_number}")
                if member == "calendar.txt":
                    starts.append(row["start_date"])  # type: ignore[arg-type]
                    ends.append(row["end_date"])  # type: ignore[arg-type]
                elif row["exception_type"] == 1:
                    starts.append(row["service_date"])  # type: ignore[arg-type]
                    ends.append(row["service_date"])  # type: ignore[arg-type]
    return (min(starts), max(ends)) if starts else None


def _seconds(value: str | None) -> int | None:
    return (
        None if value is None else parse_gtfs_service_time(value, field_name="time").total_seconds
    )


def shape_coordinates(
    archive: ZipFile,
    provider: str,
    edition: int,
    selected: set[str],
) -> dict[str, list[tuple[float, float]]]:
    if not selected:
        return {}
    points: dict[str, dict[int, tuple[float, float]]] = defaultdict(dict)
    for row in iter_member_rows(
        archive,
        "shapes.txt",
        provider_id=provider,
        dataset_version_id=edition,
    ):
        if isinstance(row, RowRejection) or row["shape_id"] not in selected:
            continue
        lon, lat = row["shape_pt_lon"], row["shape_pt_lat"]
        if not isinstance(lon, float) or not isinstance(lat, float):
            continue
        seq = row["shape_pt_sequence"]
        if not isinstance(seq, int):
            continue
        points[str(row["shape_id"])][seq] = (round(lon, 5), round(lat, 5))
    return {shape: [rows[key] for key in sorted(rows)] for shape, rows in points.items()}


def _member_columns(archive: ZipFile, member_name: str) -> set[str]:
    """Column names present in a GTFS member header."""
    with (
        archive.open(member_name, "r") as raw,
        TextIOWrapper(raw, encoding="utf-8-sig", newline="") as text,
    ):
        reader = csv.reader(text)
        try:
            header = next(reader)
        except StopIteration:
            return set()
        return {cell.strip() for cell in header}


def _declared_value(raw: int | None, *, present: bool) -> int | None:
    """GTFS 0/1/2 for a present column, None when the edition omits the column."""
    if not present:
        return None
    return raw if raw in (1, 2) else 0


def _inherit_wheelchair_boarding(
    boarding: Mapping[str, int | None], parents: Mapping[str, str | None]
) -> dict[str, int | None]:
    """Resolve 0 (no information) through each stop's parent station, per the GTFS reference."""
    resolved: dict[str, int | None] = {}
    resolving: set[str] = set()

    def resolve(stop_id: str) -> int | None:
        if stop_id in resolved:
            return resolved[stop_id]
        value = boarding.get(stop_id)
        if value is None or value in (1, 2):
            resolved[stop_id] = value
            return value
        parent = parents.get(stop_id)
        if parent is None or parent not in boarding or stop_id in resolving:
            resolved[stop_id] = 0
            return 0
        resolving.add(stop_id)
        inherited = resolve(parent)
        resolving.discard(stop_id)
        resolved[stop_id] = inherited if inherited in (1, 2) else 0
        return resolved[stop_id]

    for stop_id in boarding:
        resolve(stop_id)
    return resolved


def _trips(
    rows: dict[str, list[dict[str, Any]]],
    times: dict[str, tuple[ScheduledStopTime, ...]],
    edition: int,
    *,
    wheelchair_accessible_present: bool,
) -> dict[str, ScheduledTrip]:
    trip_ids = [r["trip_id"] for r in rows["trips"]]
    if len(set(trip_ids)) != len(trip_ids):
        raise InvalidScheduleEdition(edition, "duplicate_trip_ids")
    frequency_ids = {r["trip_id"] for r in rows["frequencies"]}
    if frequency_ids - set(trip_ids):
        raise InvalidScheduleEdition(edition, "unknown_frequency_trip")
    trips = {}
    for r in rows["trips"]:
        stops = times.get(r["trip_id"], ())
        if not stops:
            if r["trip_id"] in frequency_ids:
                raise InvalidScheduleEdition(edition, "missing_trip_endpoints")
            continue
        if stops[0].departure_s is None or stops[-1].arrival_s is None:
            raise InvalidScheduleEdition(edition, "missing_trip_endpoints")
        trips[r["trip_id"]] = ScheduledTrip(
            r["trip_id"],
            r["route_id"],
            r["direction_id"],
            r["service_id"],
            stops[0].stop_sequence,
            stops[0].departure_s,
            stops[-1].arrival_s,
            len(stops),
            r["trip_id"] in frequency_ids,
            r["block_id"],
            r["shape_id"],
            _declared_value(r["wheelchair_accessible"], present=wheelchair_accessible_present),
        )
    if rows["trips"] and not trips:
        raise InvalidScheduleEdition(edition, "missing_trip_endpoints")
    return trips


def _days(
    calendar: Collection[Mapping[str, Any]],
    calendar_dates: Collection[Mapping[str, Any]],
    trips: Mapping[str, ScheduledTrip],
    dates: frozenset[date],
    checksum: str,
) -> dict[date, ScheduleDay]:
    days = {}
    for day in dates:
        active = {
            r["service_id"]
            for r in calendar
            if r["start_date"] <= day <= r["end_date"] and r[_WEEKDAYS[day.weekday()]]
        }
        exceptions = [r for r in calendar_dates if r["service_date"] == day]
        active -= {r["service_id"] for r in exceptions if r["exception_type"] == 2}
        active |= {r["service_id"] for r in exceptions if r["exception_type"] == 1}
        selected = [t for t in trips.values() if t.service_id in active]
        trip_ids = frozenset(t.trip_id for t in selected)
        route_ids = frozenset(t.route_id for t in selected)
        days[day] = ScheduleDay(day, checksum, trip_ids, route_ids)
    return days


def _read_members(
    archive: ZipFile, names: list[str], provider: str, edition: int
) -> tuple[
    dict[str, list[dict[str, Any]]],
    dict[str, tuple[ScheduledStopTime, ...]],
    set[str],
    set[str],
]:
    # Refuse spellings that shared discovery could interpret differently by host.
    for info in archive.infolist():
        raw = info.orig_filename
        win = PureWindowsPath(raw)
        if "\\" in raw or win.drive or win.anchor or win.name != PurePosixPath(raw).name:
            raise InvalidScheduleEdition(edition, "invalid_member_path")
    if len(names) != len(set(names)):
        raise InvalidScheduleEdition(edition, "duplicate_member_basename")
    rows: dict[str, list[dict[str, Any]]] = {}
    times: dict[str, dict[int, ScheduledStopTime]] = {}
    try:
        required_members(archive)
        for table, member in _SCHEDULE_MEMBERS.items():
            records = rows.setdefault(table, [])
            for row in iter_member_rows(
                archive, member, provider_id=provider, dataset_version_id=edition
            ):
                if isinstance(row, RowRejection):
                    raise InvalidScheduleEdition(edition, "invalid_member_row")
                if table != "stop_times":
                    records.append(row)
                    continue
                # Store each parsed stop once. Real schedule ZIPs can contain
                # millions of stop times across their service calendar.
                trip_times = times.setdefault(str(row["trip_id"]), {})
                sequence = row["stop_sequence"]
                assert isinstance(sequence, int)
                if sequence in trip_times:
                    raise InvalidScheduleEdition(edition, "duplicate_stop_sequence")
                arrival = row["arrival_time"]
                departure = row["departure_time"]
                trip_times[sequence] = ScheduledStopTime(
                    sequence,
                    str(row["stop_id"]),
                    _seconds(arrival if isinstance(arrival, str) else None),
                    _seconds(departure if isinstance(departure, str) else None),
                    row["timepoint"] if isinstance(row["timepoint"], int) else None,
                    row["shape_dist_traveled"]
                    if isinstance(row["shape_dist_traveled"], float)
                    else None,
                )
    except InvalidScheduleEdition:
        raise
    except (
        ValueError,
        OSError,
        BadZipFile,
        RuntimeError,
        csv.Error,
        zlib.error,
        EOFError,
    ) as exc:
        raise InvalidScheduleEdition(edition, "invalid_member") from exc
    member_names = {
        PurePosixPath(name).name.lower(): name
        for name in archive.namelist()
        if not name.endswith("/")
    }
    trips_columns = _member_columns(archive, member_names[_SCHEDULE_MEMBERS["trips"]])
    stops_columns = _member_columns(archive, member_names[_SCHEDULE_MEMBERS["stops"]])
    ordered = {trip: tuple(stops[seq] for seq in sorted(stops)) for trip, stops in times.items()}
    return rows, ordered, trips_columns, stops_columns


def _read_shapes_and_verify_remaining(
    archive: ZipFile, provider: str, edition: int, selected: set[str]
) -> dict[str, list[tuple[float, float]]]:
    checked = set(_SCHEDULE_MEMBERS.values())
    try:
        shapes = shape_coordinates(archive, provider, edition, selected)
        if selected:
            checked.add("shapes.txt")
        for info in archive.infolist():
            if not info.is_dir() and PurePosixPath(info.filename).name.lower() not in checked:
                with archive.open(info) as handle:
                    while handle.read(65536):
                        pass
    except InvalidScheduleEdition:
        raise
    except (
        ValueError,
        OSError,
        BadZipFile,
        RuntimeError,
        csv.Error,
        zlib.error,
        EOFError,
    ) as exc:
        raise InvalidScheduleEdition(edition, "invalid_member") from exc
    return shapes
