"""Dated GTFS schedule reader over one caller-identified archive, without storage reads."""

import csv
import logging
import math
import zlib
from array import array
from collections import Counter, defaultdict
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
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
    check_unstopped_trips,
    service_day_start,
)
from transit_ops.providers.schedule_ids import (
    CalendarException,
    CalendarRule,
    PrefixMatchTracker,
    PrefixSummary,
    ScheduleIdNormalizer,
    ScheduleIdPrefixError,
    check_active_overlaps,
    nearest_period_prefixes,
    normalize_routes_by_prefix,
    normalize_stops_by_prefix,
    strip_route_ids,
)

LOGGER = logging.getLogger(__name__)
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
_STOP_TIMES_REQUIRED_COLUMNS = frozenset({"trip_id", "stop_id", "stop_sequence"})
_STOP_TIMES_EXTRA_INT_COLUMNS = (
    "pickup_type",
    "drop_off_type",
    "continuous_pickup",
    "continuous_drop_off",
)
_INT32_MIN = -(1 << 31)
_INT32_MAX = (1 << 31) - 1
_UINT16_MAX = (1 << 16) - 1
_UINT32_MAX = (1 << 32) - 1
_NONE_TIME = -1
_NONE_TIMEPOINT_I8 = -128
_NONE_TIMEPOINT_I64 = -(1 << 62)


class _CompactStopTimes:
    """Edition-wide columnar storage for GTFS stop_times rows.

    Stores one flat typed array per column and maps each trip_id to its
    contiguous [start, end) slice sorted by stop_sequence. Stop IDs are held
    once in ``_stop_ids``; ``ScheduledStopTime`` instances are materialised
    only when a caller asks for a trip's stop times.
    """

    __slots__ = (
        "_trip_index",
        "_offsets",
        "_stop_ids",
        "_sequences",
        "_stop_indices",
        "_arrivals",
        "_departures",
        "_timepoints",
        "_timepoint_none",
        "_shape_dists",
    )

    def __init__(
        self,
        *,
        trip_index: Mapping[str, int],
        offsets: array[int],
        stop_ids: tuple[str, ...],
        sequences: array[int],
        stop_indices: array[int],
        arrivals: array[int],
        departures: array[int],
        timepoints: array[int] | None,
        timepoint_none: int,
        shape_dists: array[float] | None,
    ) -> None:
        self._trip_index = trip_index
        self._offsets = offsets
        self._stop_ids = stop_ids
        self._sequences = sequences
        self._stop_indices = stop_indices
        self._arrivals = arrivals
        self._departures = departures
        self._timepoints = timepoints
        self._timepoint_none = timepoint_none
        self._shape_dists = shape_dists

    def trip_endpoints(self, trip_id: str) -> tuple[int, int | None, int | None, int] | None:
        """Return (first_sequence, first_departure_s, last_arrival_s, count) or None."""
        ordinal = self._trip_index.get(trip_id)
        if ordinal is None:
            return None
        start = self._offsets[ordinal]
        end = self._offsets[ordinal + 1]
        if start == end:
            return None
        raw_dep = self._departures[start]
        raw_arr = self._arrivals[end - 1]
        return (
            self._sequences[start],
            None if raw_dep == _NONE_TIME else raw_dep,
            None if raw_arr == _NONE_TIME else raw_arr,
            end - start,
        )

    def stop_ids_of(self, trip_id: str) -> tuple[str, ...]:
        ordinal = self._trip_index.get(trip_id)
        if ordinal is None:
            return ()
        start = self._offsets[ordinal]
        end = self._offsets[ordinal + 1]
        stop_ids = self._stop_ids
        indices = self._stop_indices
        return tuple(stop_ids[indices[i]] for i in range(start, end))

    def iter_stop_ids(self, trip_id: str) -> Iterator[str]:
        ordinal = self._trip_index.get(trip_id)
        if ordinal is None:
            return
        start = self._offsets[ordinal]
        end = self._offsets[ordinal + 1]
        stop_ids = self._stop_ids
        indices = self._stop_indices
        for i in range(start, end):
            yield stop_ids[indices[i]]

    def for_trip(self, trip_id: str) -> tuple[ScheduledStopTime, ...]:
        ordinal = self._trip_index.get(trip_id)
        if ordinal is None:
            return ()
        start = self._offsets[ordinal]
        end = self._offsets[ordinal + 1]
        stop_ids = self._stop_ids
        sequences = self._sequences
        indices = self._stop_indices
        arrivals = self._arrivals
        departures = self._departures
        timepoints = self._timepoints
        tp_none = self._timepoint_none
        shape_dists = self._shape_dists
        return tuple(
            ScheduledStopTime(
                sequences[i],
                stop_ids[indices[i]],
                None if (arr := arrivals[i]) == _NONE_TIME else arr,
                None if (dep := departures[i]) == _NONE_TIME else dep,
                None if timepoints is None or (tp := timepoints[i]) == tp_none else tp,
                None if shape_dists is None or math.isnan(dist := shape_dists[i]) else dist,
            )
            for i in range(start, end)
        )


@dataclass(frozen=True, init=False)
class ArchiveScheduleContext:
    timezone: ZoneInfo
    edition_sha256: str
    days: Mapping[date, ScheduleDay]
    _day_raw_trips: Mapping[date, Mapping[str, str]]
    _day_prefixes: Mapping[date, tuple[str, ...]]
    _trips: Mapping[str, ScheduledTrip]
    _trip_raw_service: Mapping[str, str]
    _times: _CompactStopTimes
    _stops: Mapping[str, ScheduledStop]
    _stops_by_prefix: Mapping[str, Mapping[str, ScheduledStop]]
    _calendar: tuple[dict[str, Any], ...]
    _calendar_dates: tuple[dict[str, Any], ...]
    route_types: Mapping[str, int]
    search_routes: tuple[dict[str, Any], ...]
    search_stops: tuple[dict[str, Any], ...]
    _search_routes_by_prefix: Mapping[str, Mapping[str, dict[str, Any]]]
    _search_stops_by_prefix: Mapping[str, Mapping[str, dict[str, Any]]]
    route_directions: Mapping[str, list[dict[str, Any]]]
    _route_directions_by_prefix: Mapping[str, Mapping[str, list[dict[str, Any]]]]
    route_shapes: Mapping[str, list[dict[str, Any]]]
    _route_shapes_by_prefix: Mapping[str, Mapping[str, list[dict[str, Any]]]]
    _corridor_patterns: tuple[Pattern, ...]
    _corridor_patterns_by_prefix: Mapping[str, tuple[Pattern, ...]]
    _corridor_paths_cache: dict[str, tuple[CorridorPath, ...]]
    _shape_paths: Mapping[str, list[Coordinate]]
    schedule_id_prefix: PrefixSummary | None
    _schedule_id_normalizer: ScheduleIdNormalizer | None
    route_id_prefix: ScheduleIdNormalizer | None

    def __init__(
        self,
        *,
        provider_id: str,
        dataset_version_id: int,
        edition_sha256: str,
        archive_bytes: bytes | None,
        service_dates: Collection[date],
        timezone: ZoneInfo,
        schedule_id_prefix_pattern: str | None = None,
        route_id_prefix_pattern: str | None = None,
    ) -> None:
        dates = frozenset(service_dates)
        if archive_bytes is None:
            raise ScheduleMembersUnknown("schedule_members_unknown")
        normalizer = ScheduleIdNormalizer.from_pattern(schedule_id_prefix_pattern)
        tracker = normalizer.tracker() if normalizer is not None else None
        route_prefix = ScheduleIdNormalizer.from_pattern(route_id_prefix_pattern)
        route_tracker = route_prefix.route_tracker() if route_prefix is not None else None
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
            (
                rows,
                times,
                trips_columns,
                stops_columns,
                trip_plain_ids,
                routes_by_prefix,
                stops_by_prefix_rows,
                route_agencies,
            ) = _read_members(
                archive,
                names,
                provider_id,
                dataset_version_id,
                tracker=tracker,
            )
            if route_tracker is not None:
                try:
                    rows["routes"] = strip_route_ids(rows["routes"], rows["trips"], route_tracker)
                except ScheduleIdPrefixError as error:
                    raise InvalidScheduleEdition(dataset_version_id, error.reason) from error
                route_tracker.finish(LOGGER, provider_id=provider_id)
            trips, trip_raw_service = _trips(
                rows,
                times,
                dataset_version_id,
                wheelchair_accessible_present="wheelchair_accessible" in trips_columns,
                trip_plain_ids=trip_plain_ids,
            )
            stops_wheelchair_present = "wheelchair_boarding" in stops_columns
            stops, search_stops = _build_stops(
                rows["stops"],
                wheelchair_present=stops_wheelchair_present,
                edition=dataset_version_id,
            )
            multi_prefix = (
                normalizer is not None
                and (len(routes_by_prefix) > 1 or len(stops_by_prefix_rows) > 1)
            )
            stops_by_prefix: dict[str, Mapping[str, ScheduledStop]] = {}
            search_stops_by_prefix: dict[str, Mapping[str, dict[str, Any]]] = {}
            search_routes_by_prefix: dict[str, Mapping[str, dict[str, Any]]] = {}
            if multi_prefix:
                for prefix, period_stops in stops_by_prefix_rows.items():
                    p_stops, p_search_stops = _build_stops(
                        period_stops,
                        wheelchair_present=stops_wheelchair_present,
                        edition=dataset_version_id,
                    )
                    stops_by_prefix[prefix] = MappingProxyType(p_stops)
                    search_stops_by_prefix[prefix] = MappingProxyType(
                        {item["id"]: item for item in p_search_stops}
                    )
                for prefix, period_routes in routes_by_prefix.items():
                    search_routes_by_prefix[prefix] = MappingProxyType(
                        {
                            row["route_id"]: _search_route_dict(row, route_agencies)
                            for row in period_routes
                        }
                    )
            branches: dict[tuple[str, int, str], Counter[tuple[str, ...]]] = defaultdict(Counter)
            branches_by_prefix: dict[
                str, dict[tuple[str, int, str], Counter[tuple[str, ...]]]
            ] = defaultdict(lambda: defaultdict(Counter))
            shapes_by_branch: dict[
                tuple[str, int, str, tuple[str, ...]], Counter[str]
            ] = defaultdict(Counter)
            shapes_by_branch_by_prefix: dict[
                str, dict[tuple[str, int, str, tuple[str, ...]], Counter[str]]
            ] = defaultdict(lambda: defaultdict(Counter))
            for row in rows["trips"]:
                raw_trip_id = row["trip_id"]
                if raw_trip_id in trips:
                    direction = row["direction_id"] or 0
                    headsign = row["trip_headsign"] or ""
                    pattern = times.stop_ids_of(raw_trip_id)
                    branches[row["route_id"], direction, headsign][pattern] += 1
                    period = (
                        normalizer.prefix_of(row["service_id"])
                        if multi_prefix and normalizer is not None
                        else None
                    )
                    if period is not None:
                        branches_by_prefix[period][row["route_id"], direction, headsign][
                            pattern
                        ] += 1
                    if raw_shape_id := row["shape_id"]:
                        shapes_by_branch[row["route_id"], direction, headsign, pattern][
                            raw_shape_id
                        ] += 1
                        if period is not None:
                            shapes_by_branch_by_prefix[period][
                                row["route_id"], direction, headsign, pattern
                            ][raw_shape_id] += 1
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
            route_directions_by_prefix: dict[str, Mapping[str, list[dict[str, Any]]]] = {}
            branches_with_shape_by_prefix: dict[str, list[tuple[str, dict[str, Any], str]]] = {}
            corridor_patterns_by_prefix: dict[str, tuple[Pattern, ...]] = {}
            if multi_prefix:
                for period, period_branches in branches_by_prefix.items():
                    p_dirs: dict[str, list[dict[str, Any]]] = defaultdict(list)
                    p_with_shape: list[tuple[str, dict[str, Any], str]] = []
                    p_shapes = shapes_by_branch_by_prefix[period]
                    for (route, direction, headsign), patterns in sorted(period_branches.items()):
                        pattern, _ = min(patterns.items(), key=lambda item: (-item[1], item[0]))
                        branch = {
                            "dir": direction,
                            "headsign": headsign,
                            "stops": [
                                {"id": stop, "seq": index}
                                for index, stop in enumerate(pattern, 1)
                            ],
                        }
                        p_dirs[route].append(branch)
                        candidates = p_shapes[route, direction, headsign, pattern]
                        if candidates:
                            shape = min(candidates, key=lambda name: (-candidates[name], name))
                            p_with_shape.append((route, branch, shape))
                    route_directions_by_prefix[period] = MappingProxyType(p_dirs)
                    branches_with_shape_by_prefix[period] = p_with_shape
                    p_ranked = sorted(
                        (-count, route, direction, pattern, shape)
                        for (route, direction, _, pattern), candidates in p_shapes.items()
                        for shape, count in candidates.items()
                    )
                    corridor_patterns_by_prefix[period] = tuple(entry[1:] for entry in p_ranked)
            ranked_patterns = sorted(
                (-count, route, direction, pattern, shape)
                for (route, direction, _, pattern), candidates in shapes_by_branch.items()
                for shape, count in candidates.items()
            )
            selected_shapes = {shape for _, _, _, _, shape in ranked_patterns}
            shape_validator: Callable[[str], str] | None = (
                (lambda raw: (tracker.strip(raw), raw)[1]) if tracker is not None else None
            )
            shapes = _read_shapes_and_verify_remaining(
                archive,
                provider_id,
                dataset_version_id,
                selected_shapes,
                id_normalizer=shape_validator,
            )
        prefix_summary: PrefixSummary | None = None
        if tracker is not None:
            try:
                prefix_summary = tracker.finish(LOGGER, provider_id=provider_id)
            except ScheduleIdPrefixError as error:
                raise InvalidScheduleEdition(dataset_version_id, error.reason) from error
        calendar = tuple(rows["calendar"])
        calendar_dates = tuple(rows["calendar_dates"])
        days, day_raw_trips, day_prefixes = _days(
            calendar,
            calendar_dates,
            trips,
            trip_raw_service,
            dates,
            edition_sha256,
            normalizer=normalizer if multi_prefix else None,
        )
        route_shapes: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for route, branch, shape_id in branches_with_shape:
            if len(coords := shapes.get(shape_id, [])) > 1:
                route_shapes[route].append(
                    {
                        **branch,
                        "shape": {"type": "LineString", "coordinates": coords},
                    }
                )
        route_shapes_by_prefix: dict[str, Mapping[str, list[dict[str, Any]]]] = {}
        for period, p_with_shape in branches_with_shape_by_prefix.items():
            p_route_shapes: dict[str, list[dict[str, Any]]] = defaultdict(list)
            for route, branch, shape_id in p_with_shape:
                if len(coords := shapes.get(shape_id, [])) > 1:
                    p_route_shapes[route].append(
                        {
                            **branch,
                            "shape": {"type": "LineString", "coordinates": coords},
                        }
                    )
            route_shapes_by_prefix[period] = MappingProxyType(p_route_shapes)
        object.__setattr__(self, "route_directions", MappingProxyType(directions))
        object.__setattr__(
            self, "_route_directions_by_prefix", MappingProxyType(route_directions_by_prefix)
        )
        object.__setattr__(self, "route_shapes", MappingProxyType(route_shapes))
        object.__setattr__(
            self, "_route_shapes_by_prefix", MappingProxyType(route_shapes_by_prefix)
        )
        object.__setattr__(
            self, "_corridor_patterns", tuple(entry[1:] for entry in ranked_patterns)
        )
        object.__setattr__(
            self, "_corridor_patterns_by_prefix", MappingProxyType(corridor_patterns_by_prefix)
        )
        object.__setattr__(self, "_corridor_paths_cache", {})
        object.__setattr__(self, "_shape_paths", MappingProxyType(shapes))
        object.__setattr__(self, "schedule_id_prefix", prefix_summary)
        object.__setattr__(
            self, "_schedule_id_normalizer", normalizer if multi_prefix else None
        )
        object.__setattr__(self, "route_id_prefix", route_prefix)
        object.__setattr__(self, "timezone", timezone)
        object.__setattr__(self, "edition_sha256", edition_sha256)
        object.__setattr__(self, "days", MappingProxyType(days))
        object.__setattr__(self, "_day_raw_trips", MappingProxyType(day_raw_trips))
        object.__setattr__(self, "_day_prefixes", MappingProxyType(day_prefixes))
        object.__setattr__(self, "_trips", MappingProxyType(trips))
        object.__setattr__(self, "_trip_raw_service", MappingProxyType(trip_raw_service))
        object.__setattr__(self, "_times", times)
        object.__setattr__(self, "_stops", MappingProxyType(stops))
        object.__setattr__(self, "_stops_by_prefix", MappingProxyType(stops_by_prefix))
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
                _search_route_dict(row, route_agencies)
                for row in sorted(rows["routes"], key=lambda row: row["route_id"])
            ),
        )
        object.__setattr__(
            self, "_search_routes_by_prefix", MappingProxyType(search_routes_by_prefix)
        )
        object.__setattr__(self, "search_stops", search_stops)
        object.__setattr__(
            self, "_search_stops_by_prefix", MappingProxyType(search_stops_by_prefix)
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
            "_trip_raw_service",
            "_times",
            "_stops",
            "_stops_by_prefix",
            "_calendar",
            "_calendar_dates",
            "route_types",
            "search_routes",
            "search_stops",
            "_search_routes_by_prefix",
            "_search_stops_by_prefix",
            "route_directions",
            "_route_directions_by_prefix",
            "route_shapes",
            "_route_shapes_by_prefix",
            "_corridor_patterns",
            "_corridor_patterns_by_prefix",
            "_corridor_paths_cache",
            "_shape_paths",
            "schedule_id_prefix",
            "_schedule_id_normalizer",
            "route_id_prefix",
        ):
            object.__setattr__(copy, name, getattr(self, name))
        for cached_name in ("corridor_paths", "service_span", "_service_spans"):
            if cached_name in self.__dict__:
                object.__setattr__(copy, cached_name, self.__dict__[cached_name])
        days, day_raw_trips, day_prefixes = _days(
            self._calendar,
            self._calendar_dates,
            self._trips,
            self._trip_raw_service,
            requested,
            self.edition_sha256,
            normalizer=self._schedule_id_normalizer,
        )
        object.__setattr__(copy, "days", MappingProxyType(days))
        object.__setattr__(copy, "_day_raw_trips", MappingProxyType(day_raw_trips))
        object.__setattr__(copy, "_day_prefixes", MappingProxyType(day_prefixes))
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

    @cached_property
    def _service_spans(self) -> Mapping[str, tuple[date, date]]:
        """Each service_id's [earliest, latest] active calendar span."""
        starts: dict[str, date] = {}
        ends: dict[str, date] = {}
        for row in self._calendar:
            if not any(row[weekday] for weekday in _WEEKDAYS):
                continue
            sid = row["service_id"]
            start = row["start_date"]
            end = row["end_date"]
            if sid not in starts or start < starts[sid]:
                starts[sid] = start
            if sid not in ends or end > ends[sid]:
                ends[sid] = end
        for row in self._calendar_dates:
            if row["exception_type"] != 1:
                continue
            sid = row["service_id"]
            service_date = row["service_date"]
            if sid not in starts or service_date < starts[sid]:
                starts[sid] = service_date
            if sid not in ends or service_date > ends[sid]:
                ends[sid] = service_date
        return MappingProxyType({sid: (starts[sid], ends[sid]) for sid in starts})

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

    def _services_in_force(self, day: date) -> set[str]:
        return {
            sid
            for sid, (start, end) in self._service_spans.items()
            if start <= day <= end
        }

    def _prefixes_for_day(self, day: date, services: Collection[str]) -> tuple[str, ...]:
        normalizer = self._schedule_id_normalizer
        if normalizer is None:
            return ()
        found = sorted({p for sid in services if (p := normalizer.prefix_of(sid)) is not None})
        if found:
            return tuple(found)
        return nearest_period_prefixes(day, self._service_spans, normalizer)

    def route_shapes_for(self, day: date) -> Mapping[str, list[dict[str, Any]]]:
        """Published route geometries for the booking period in force on ``day``."""
        if not self._route_shapes_by_prefix:
            return self.route_shapes
        prefixes = self._prefixes_for_day(day, self._services_in_force(day))
        if len(prefixes) == 1 and prefixes[0] in self._route_shapes_by_prefix:
            return self._route_shapes_by_prefix[prefixes[0]]
        return self.route_shapes

    def corridor_paths_for(self, day: date) -> tuple[CorridorPath, ...]:
        """Cut stop-to-stop corridor paths for the booking period in force on ``day``."""
        if not self._corridor_patterns_by_prefix:
            return self.corridor_paths
        prefixes = self._prefixes_for_day(day, self._services_in_force(day))
        if len(prefixes) == 1 and prefixes[0] in self._corridor_patterns_by_prefix:
            period = prefixes[0]
            if period not in self._corridor_paths_cache:
                period_stops = self._stops_by_prefix.get(period, self._stops)
                self._corridor_paths_cache[period] = cut_corridor_paths(
                    self._corridor_patterns_by_prefix[period],
                    self._shape_paths,
                    period_stops,
                )
            return self._corridor_paths_cache[period]
        return self.corridor_paths

    def search_index(self, day: date) -> dict[str, Any]:
        # Include routes whose service calendar span covers ``day`` so a weekend
        # index still lists weekday-only service while excluding future or expired
        # bookings carried in the same edition.
        services_in_force = self._services_in_force(day)
        active_prefixes = self._prefixes_for_day(day, services_in_force)
        if not services_in_force:
            # A day between two bookings, or outside every calendar, has no service in
            # force. Pick the nearest period by date when multi-booking, else the edition.
            if active_prefixes and self._schedule_id_normalizer is not None:
                services_in_force = {
                    sid
                    for sid in self._trip_raw_service.values()
                    if self._schedule_id_normalizer.prefix_of(sid) in active_prefixes
                }
            if not services_in_force:
                services_in_force = set(self._trip_raw_service.values())
        routes_in_force: set[str] = set()
        routes_by_stop: dict[str, set[str]] = defaultdict(set)
        for raw_trip_id, trip in self._trips.items():
            if self._trip_raw_service[raw_trip_id] not in services_in_force:
                continue
            routes_in_force.add(trip.route_id)
            for stop_id in self._times.iter_stop_ids(raw_trip_id):
                routes_by_stop[stop_id].add(trip.route_id)

        def pick_stop(default_row: dict[str, Any]) -> dict[str, Any]:
            sid = default_row["id"]
            for prefix in active_prefixes:
                if (found := self._search_stops_by_prefix.get(prefix, {}).get(sid)) is not None:
                    return found
            return default_row

        def pick_route(default_row: dict[str, Any]) -> dict[str, Any]:
            rid = default_row["id"]
            for prefix in active_prefixes:
                if (found := self._search_routes_by_prefix.get(prefix, {}).get(rid)) is not None:
                    return found
            return default_row

        stops = []
        modes = {0: "tram", 1: "metro", 2: "rail", 3: "bus", 4: "ferry"}
        for base_row in self.search_stops:
            routes = sorted(routes_by_stop[base_row["id"]])
            if not routes:
                continue
            row = pick_stop(base_row) if active_prefixes else base_row
            kinds = {
                modes.get(self.route_types[route]) for route in routes if route in self.route_types
            }
            stops.append(
                {**row, "routes": routes, "mode": next(iter(kinds)) if len(kinds) == 1 else None}
            )
        route_rows = tuple(
            pick_route(row) if active_prefixes else row
            for row in self.search_routes
            if row["id"] in routes_in_force
        )
        direction_source = (
            self._route_directions_by_prefix[active_prefixes[0]]
            if len(active_prefixes) == 1 and active_prefixes[0] in self._route_directions_by_prefix
            else self.route_directions
        )
        return {
            "date": day.isoformat(),
            "routes": route_rows,
            "stops": stops,
            "route_directions": {
                route_id: branches
                for route_id, branches in direction_source.items()
                if route_id in routes_in_force
            },
        }

    def trip(self, service_date: date, trip_id: str) -> ScheduledTrip | None:
        raw_id = self._day_raw_trips[service_date].get(trip_id)
        return self._trips[raw_id] if raw_id is not None else None

    def stop_times(self, service_date: date, trip_id: str) -> tuple[ScheduledStopTime, ...]:
        raw_id = self._day_raw_trips[service_date].get(trip_id)
        return self._times.for_trip(raw_id) if raw_id is not None else ()

    def stop(self, service_date: date, stop_id: str) -> ScheduledStop | None:
        self.days[service_date]
        if self._stops_by_prefix:
            prefixes = self._day_prefixes.get(service_date) or self._prefixes_for_day(
                service_date, ()
            )
            for prefix in prefixes:
                if (found := self._stops_by_prefix.get(prefix, {}).get(stop_id)) is not None:
                    return found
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


def _parse_service_seconds(raw: str) -> int:
    """Parse GTFS HH:MM:SS into elapsed service seconds, matching parse_gtfs_service_time."""
    parts = raw.split(":")
    if len(parts) != 3:
        raise ValueError("stop_times time must be in HH:MM:SS format.")
    hours = int(parts[0])
    minutes = int(parts[1])
    seconds = int(parts[2])
    if hours < 0 or minutes < 0 or minutes >= 60 or seconds < 0 or seconds >= 60:
        raise ValueError("stop_times time has an invalid HH:MM:SS value.")
    return hours * 3600 + minutes * 60 + seconds


def shape_coordinates(
    archive: ZipFile,
    provider: str,
    edition: int,
    selected: set[str],
    *,
    id_normalizer: Callable[[str], str] | None = None,
) -> dict[str, list[tuple[float, float]]]:
    if not selected:
        return {}
    points: dict[str, dict[int, tuple[float, float]]] = defaultdict(dict)
    for row in iter_member_rows(
        archive,
        "shapes.txt",
        provider_id=provider,
        dataset_version_id=edition,
        id_normalizer=id_normalizer,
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


def _search_route_dict(
    row: Mapping[str, Any], agencies: Mapping[str, str] | None = None
) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "id": row["route_id"],
        "short": row["route_short_name"] or "",
        "long": row["route_long_name"],
        "type": row["route_type"],
        "color": row["route_color"],
    }
    agency_id = row.get("agency_id")
    if agencies and isinstance(agency_id, str) and (name := agencies.get(agency_id)):
        entry["agency"] = name
    return entry


def _read_agency_names(archive: ZipFile, provider: str, edition: int) -> dict[str, str]:
    """Map agency_id to agency_name when agency.txt names more than one agency."""
    by_id: dict[str, str] = {}
    distinct_names: set[str] = set()
    try:
        for row in iter_member_rows(
            archive,
            "agency.txt",
            provider_id=provider,
            dataset_version_id=edition,
        ):
            if isinstance(row, RowRejection):
                continue
            name = row.get("agency_name")
            if not isinstance(name, str) or not name:
                continue
            distinct_names.add(name)
            agency_id = row.get("agency_id")
            if isinstance(agency_id, str) and agency_id:
                by_id.setdefault(agency_id, name)
    except (ValueError, csv.Error):
        return {}
    return by_id if len(distinct_names) > 1 else {}


def _build_stops(
    stop_rows: Sequence[Mapping[str, Any]],
    *,
    wheelchair_present: bool,
    edition: int,
) -> tuple[dict[str, ScheduledStop], tuple[dict[str, Any], ...]]:
    boarding = {
        r["stop_id"]: _declared_value(r["wheelchair_boarding"], present=wheelchair_present)
        for r in stop_rows
    }
    parents = {r["stop_id"]: r["parent_station"] for r in stop_rows}
    resolved_boarding = _inherit_wheelchair_boarding(boarding, parents)
    stops = {
        r["stop_id"]: ScheduledStop(
            r["stop_id"],
            r["stop_lat"],
            r["stop_lon"],
            resolved_boarding[r["stop_id"]],
            r["parent_station"],
        )
        for r in stop_rows
    }
    if len(stops) != len(stop_rows):
        raise InvalidScheduleEdition(edition, "duplicate_stop_ids")
    search_stops = tuple(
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
        for row in sorted(stop_rows, key=lambda row: row["stop_id"])
        if row["stop_name"]
        and row["stop_lat"] is not None
        and row["stop_lon"] is not None
        and row["location_type"] in (0, None)
    )
    return stops, search_stops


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
    times: _CompactStopTimes,
    edition: int,
    *,
    wheelchair_accessible_present: bool,
    trip_plain_ids: Mapping[str, tuple[str, str, str | None]] | None = None,
) -> tuple[dict[str, ScheduledTrip], dict[str, str]]:
    trip_ids = [r["trip_id"] for r in rows["trips"]]
    if len(set(trip_ids)) != len(trip_ids):
        raise InvalidScheduleEdition(edition, "duplicate_trip_ids")
    frequency_ids = {r["trip_id"] for r in rows["frequencies"]}
    if frequency_ids - set(trip_ids):
        raise InvalidScheduleEdition(edition, "unknown_frequency_trip")
    strings: dict[str, str] = {}

    def pool(value: str | None) -> str | None:
        if value is None:
            return None
        return strings.setdefault(value, value)

    trips: dict[str, ScheduledTrip] = {}
    trip_raw_service: dict[str, str] = {}
    skipped_unstopped = 0
    for r in rows["trips"]:
        raw_trip_id = r["trip_id"]
        endpoints = times.trip_endpoints(raw_trip_id)
        if endpoints is None:
            if raw_trip_id in frequency_ids:
                raise InvalidScheduleEdition(edition, "missing_trip_endpoints")
            skipped_unstopped += 1
            continue
        first_seq, first_dep, last_arr, stop_count = endpoints
        if first_dep is None or last_arr is None:
            raise InvalidScheduleEdition(edition, "missing_trip_endpoints")
        route_id = strings.setdefault(r["route_id"], r["route_id"])
        raw_service_id = strings.setdefault(r["service_id"], r["service_id"])
        if trip_plain_ids is not None:
            plain_trip_id, plain_service_id, plain_shape_id = trip_plain_ids[raw_trip_id]
            service_id = strings.setdefault(plain_service_id, plain_service_id)
            shape_id = pool(plain_shape_id)
        else:
            plain_trip_id = raw_trip_id
            service_id = raw_service_id
            shape_id = pool(r["shape_id"])
        trips[raw_trip_id] = ScheduledTrip(
            plain_trip_id,
            route_id,
            r["direction_id"],
            service_id,
            first_seq,
            first_dep,
            last_arr,
            stop_count,
            raw_trip_id in frequency_ids,
            pool(r["block_id"]),
            shape_id,
            _declared_value(r["wheelchair_accessible"], present=wheelchair_accessible_present),
        )
        trip_raw_service[raw_trip_id] = raw_service_id
    check_unstopped_trips(
        skipped=skipped_unstopped,
        total=len(rows["trips"]),
        logger=LOGGER,
        error_factory=lambda: InvalidScheduleEdition(edition, "missing_trip_endpoints"),
    )
    return trips, trip_raw_service


def _days(
    calendar: Collection[Mapping[str, Any]],
    calendar_dates: Collection[Mapping[str, Any]],
    trips: Mapping[str, ScheduledTrip],
    trip_raw_service: Mapping[str, str],
    dates: frozenset[date],
    checksum: str,
    *,
    normalizer: ScheduleIdNormalizer | None = None,
) -> tuple[
    dict[date, ScheduleDay],
    dict[date, Mapping[str, str]],
    dict[date, tuple[str, ...]],
]:
    days: dict[date, ScheduleDay] = {}
    day_raw_trips: dict[date, Mapping[str, str]] = {}
    day_prefixes: dict[date, tuple[str, ...]] = {}
    for day in dates:
        active = {
            r["service_id"]
            for r in calendar
            if r["start_date"] <= day <= r["end_date"] and r[_WEEKDAYS[day.weekday()]]
        }
        exceptions = [r for r in calendar_dates if r["service_date"] == day]
        active -= {r["service_id"] for r in exceptions if r["exception_type"] == 2}
        active |= {r["service_id"] for r in exceptions if r["exception_type"] == 1}
        selected = [
            (raw_id, trip)
            for raw_id, trip in trips.items()
            if trip_raw_service[raw_id] in active
        ]
        raw_by_plain = {trip.trip_id: raw_id for raw_id, trip in selected}
        trip_ids = frozenset(raw_by_plain)
        route_ids = frozenset(trip.route_id for _, trip in selected)
        days[day] = ScheduleDay(day, checksum, trip_ids, route_ids)
        day_raw_trips[day] = MappingProxyType(raw_by_plain)
        if normalizer is not None:
            day_prefixes[day] = tuple(
                sorted({p for sid in active if (p := normalizer.prefix_of(sid)) is not None})
            )
    return days, day_raw_trips, day_prefixes


def _sort_and_validate_slice(
    start: int,
    end: int,
    edition: int,
    sequences: array[int],
    stop_indices: array[int],
    arrivals: array[int],
    departures: array[int],
    timepoints: array[int] | None,
    shape_dists: array[float] | None,
) -> None:
    order = sorted(range(start, end), key=sequences.__getitem__)
    sorted_seqs = [sequences[i] for i in order]
    for idx in range(len(sorted_seqs) - 1):
        if sorted_seqs[idx] == sorted_seqs[idx + 1]:
            raise InvalidScheduleEdition(edition, "duplicate_stop_sequence")
    sequences[start:end] = array(sequences.typecode, sorted_seqs)
    stop_indices[start:end] = array(stop_indices.typecode, (stop_indices[i] for i in order))
    arrivals[start:end] = array(arrivals.typecode, (arrivals[i] for i in order))
    departures[start:end] = array(departures.typecode, (departures[i] for i in order))
    if timepoints is not None:
        timepoints[start:end] = array(timepoints.typecode, (timepoints[i] for i in order))
    if shape_dists is not None:
        shape_dists[start:end] = array("d", (shape_dists[i] for i in order))


def _read_compact_stop_times(
    archive: ZipFile,
    member_name: str,
    edition: int,
    known_trips: Mapping[str, str],
    known_stops: Mapping[str, str],
    *,
    trip_id_validator: Callable[[str], str] | None = None,
    stop_id_normalizer: Callable[[str], str] | None = None,
) -> _CompactStopTimes:
    """Stream stop_times.txt directly into compact flat arrays without per-row objects."""
    sequences: array[int] = array("i")
    stop_indices: array[int] = array("H")
    arrivals: array[int] = array("i")
    departures: array[int] = array("i")
    timepoints: array[int] | None = None
    tp_none = _NONE_TIMEPOINT_I8
    shape_dists: array[float] | None = None

    stop_ids: list[str] = []
    stop_to_idx: dict[str, int] = {}
    trip_index: dict[str, int] = {}
    counts: array[int] = array("I")
    starts: array[int] = array("I")
    contiguous = True
    raw_trip_ords: array[int] | None = None
    prev_trip_ord = -1
    prev_seq = 0
    unsorted_trips: set[int] = set()
    row_count = 0

    with (
        archive.open(member_name, "r") as raw_handle,
        TextIOWrapper(raw_handle, encoding="utf-8-sig", newline="") as text_handle,
    ):
        reader = csv.reader(text_handle)
        header = next(reader, None)
        if not header:
            raise ValueError(f"{member_name} is missing a header row.")
        col_idx = {name: i for i, name in enumerate(header)}
        missing_columns = sorted(_STOP_TIMES_REQUIRED_COLUMNS - col_idx.keys())
        if missing_columns:
            missing_display = ", ".join(missing_columns)
            raise ValueError(f"{member_name} is missing required columns: {missing_display}")

        i_trip = col_idx["trip_id"]
        i_seq = col_idx["stop_sequence"]
        i_stop = col_idx["stop_id"]
        i_arr = col_idx.get("arrival_time")
        i_dep = col_idx.get("departure_time")
        i_tp = col_idx.get("timepoint")
        i_dist = col_idx.get("shape_dist_traveled")
        extra_int_cols = tuple(
            col_idx[col] for col in _STOP_TIMES_EXTRA_INT_COLUMNS if col in col_idx
        )

        for raw_row in reader:
            row_len = len(raw_row)
            try:
                trip_id = raw_row[i_trip].strip() if i_trip < row_len else ""
                if not trip_id:
                    raise ValueError("stop_times.txt requires non-empty column 'trip_id'.")
                if trip_id_validator is not None:
                    trip_id_validator(trip_id)
                seq_raw = raw_row[i_seq].strip() if i_seq < row_len else ""
                if not seq_raw:
                    raise ValueError("stop_times.txt requires non-empty column 'stop_sequence'.")
                seq = int(seq_raw)
                stop_id = raw_row[i_stop].strip() if i_stop < row_len else ""
                if not stop_id:
                    raise ValueError("stop_times.txt requires non-empty column 'stop_id'.")
                if stop_id_normalizer is not None:
                    stop_id = stop_id_normalizer(stop_id)
                arr_raw = raw_row[i_arr].strip() if i_arr is not None and i_arr < row_len else ""
                arr_s = _parse_service_seconds(arr_raw) if arr_raw else _NONE_TIME
                dep_raw = raw_row[i_dep].strip() if i_dep is not None and i_dep < row_len else ""
                dep_s = _parse_service_seconds(dep_raw) if dep_raw else _NONE_TIME
                tp_raw = raw_row[i_tp].strip() if i_tp is not None and i_tp < row_len else ""
                tp_val = int(tp_raw) if tp_raw else None
                dist_raw = (
                    raw_row[i_dist].strip() if i_dist is not None and i_dist < row_len else ""
                )
                dist_val = float(dist_raw) if dist_raw else None
                for col_i in extra_int_cols:
                    if col_i < row_len:
                        extra_raw = raw_row[col_i].strip()
                        if extra_raw:
                            int(extra_raw)
            except ScheduleIdPrefixError as error:
                raise InvalidScheduleEdition(edition, error.reason) from error
            except ValueError as exc:
                raise InvalidScheduleEdition(edition, "invalid_member_row") from exc

            stop_idx = stop_to_idx.get(stop_id)
            if stop_idx is None:
                stop_id = known_stops.get(stop_id, stop_id)
                stop_idx = len(stop_ids)
                stop_ids.append(stop_id)
                stop_to_idx[stop_id] = stop_idx
                if stop_idx > _UINT16_MAX and stop_indices.typecode == "H":
                    stop_indices = array("I", stop_indices)

            trip_ord = trip_index.get(trip_id)
            if trip_ord is None:
                trip_id = known_trips.get(trip_id, trip_id)
                trip_ord = len(counts)
                trip_index[trip_id] = trip_ord
                counts.append(1)
                if contiguous:
                    if row_count > _UINT32_MAX and starts.typecode == "I":
                        starts = array("Q", starts)
                    starts.append(row_count)
                    prev_trip_ord = trip_ord
                    prev_seq = seq
                else:
                    assert raw_trip_ords is not None
                    raw_trip_ords.append(trip_ord)
            else:
                counts[trip_ord] += 1
                if contiguous:
                    if trip_ord == prev_trip_ord:
                        if seq <= prev_seq:
                            unsorted_trips.add(trip_ord)
                        prev_seq = seq
                    else:
                        contiguous = False
                        raw_trip_ords = array("I")
                        for t_ord, cnt in enumerate(counts):
                            prior = cnt - 1 if t_ord == trip_ord else cnt
                            if prior:
                                raw_trip_ords.extend(array("I", [t_ord]) * prior)
                        raw_trip_ords.append(trip_ord)
                else:
                    assert raw_trip_ords is not None
                    raw_trip_ords.append(trip_ord)

            if sequences.typecode == "i" and not (_INT32_MIN <= seq <= _INT32_MAX):
                sequences = array("q", sequences)
            sequences.append(seq)
            stop_indices.append(stop_idx)
            if arrivals.typecode == "i" and arr_s > _INT32_MAX:
                arrivals = array("q", arrivals)
            arrivals.append(arr_s)
            if departures.typecode == "i" and dep_s > _INT32_MAX:
                departures = array("q", departures)
            departures.append(dep_s)

            if tp_val is not None:
                if timepoints is None:
                    if -127 <= tp_val <= 127:
                        timepoints = array("b", [_NONE_TIMEPOINT_I8]) * row_count
                        tp_none = _NONE_TIMEPOINT_I8
                    else:
                        timepoints = array("q", [_NONE_TIMEPOINT_I64]) * row_count
                        tp_none = _NONE_TIMEPOINT_I64
                elif timepoints.typecode == "b" and not (-127 <= tp_val <= 127):
                    timepoints = array(
                        "q",
                        (_NONE_TIMEPOINT_I64 if v == _NONE_TIMEPOINT_I8 else v for v in timepoints),
                    )
                    tp_none = _NONE_TIMEPOINT_I64
                timepoints.append(tp_val)
            elif timepoints is not None:
                timepoints.append(tp_none)

            if dist_val is not None:
                if shape_dists is None:
                    shape_dists = array("d", [math.nan]) * row_count
                shape_dists.append(dist_val)
            elif shape_dists is not None:
                shape_dists.append(math.nan)

            row_count += 1

    if contiguous:
        offsets = starts
        if row_count > _UINT32_MAX and offsets.typecode == "I":
            offsets = array("Q", offsets)
        offsets.append(row_count)
        for t_ord in unsorted_trips:
            _sort_and_validate_slice(
                offsets[t_ord],
                offsets[t_ord + 1],
                edition,
                sequences,
                stop_indices,
                arrivals,
                departures,
                timepoints,
                shape_dists,
            )
    else:
        assert raw_trip_ords is not None
        offset_code = "I" if row_count <= _UINT32_MAX else "Q"
        offsets = array(offset_code, [0]) * (len(counts) + 1)
        running = 0
        for t_ord, cnt in enumerate(counts):
            offsets[t_ord] = running
            running += cnt
        offsets[len(counts)] = running

        write_pos = array(offset_code, offsets[:-1])
        grouped_seq = array(sequences.typecode, [0]) * row_count
        grouped_stop = array(stop_indices.typecode, [0]) * row_count
        grouped_arr = array(arrivals.typecode, [0]) * row_count
        grouped_dep = array(departures.typecode, [0]) * row_count
        grouped_tp = (
            array(timepoints.typecode, [tp_none]) * row_count if timepoints is not None else None
        )
        grouped_dist = (
            array("d", [math.nan]) * row_count if shape_dists is not None else None
        )
        for idx, t_ord in enumerate(raw_trip_ords):
            pos = write_pos[t_ord]
            write_pos[t_ord] = pos + 1
            grouped_seq[pos] = sequences[idx]
            grouped_stop[pos] = stop_indices[idx]
            grouped_arr[pos] = arrivals[idx]
            grouped_dep[pos] = departures[idx]
            if grouped_tp is not None and timepoints is not None:
                grouped_tp[pos] = timepoints[idx]
            if grouped_dist is not None and shape_dists is not None:
                grouped_dist[pos] = shape_dists[idx]
        sequences = grouped_seq
        stop_indices = grouped_stop
        arrivals = grouped_arr
        departures = grouped_dep
        timepoints = grouped_tp
        shape_dists = grouped_dist
        del raw_trip_ords, write_pos

        for t_ord in range(len(counts)):
            start = offsets[t_ord]
            end = offsets[t_ord + 1]
            if end - start <= 1:
                continue
            in_order = True
            for i in range(start + 1, end):
                if sequences[i] <= sequences[i - 1]:
                    in_order = False
                    break
            if not in_order:
                _sort_and_validate_slice(
                    start,
                    end,
                    edition,
                    sequences,
                    stop_indices,
                    arrivals,
                    departures,
                    timepoints,
                    shape_dists,
                )

    return _CompactStopTimes(
        trip_index=MappingProxyType(trip_index),
        offsets=offsets,
        stop_ids=tuple(stop_ids),
        sequences=sequences,
        stop_indices=stop_indices,
        arrivals=arrivals,
        departures=departures,
        timepoints=timepoints,
        timepoint_none=tp_none,
        shape_dists=shape_dists,
    )


def _read_members(
    archive: ZipFile,
    names: list[str],
    provider: str,
    edition: int,
    *,
    tracker: PrefixMatchTracker | None = None,
) -> tuple[
    dict[str, list[dict[str, Any]]],
    _CompactStopTimes,
    set[str],
    set[str],
    dict[str, tuple[str, str, str | None]] | None,
    dict[str, list[dict[str, Any]]],
    dict[str, list[dict[str, Any]]],
    dict[str, str],
]:
    # Refuse spellings that shared discovery could interpret differently by host.
    for info in archive.infolist():
        raw = info.orig_filename
        win = PureWindowsPath(raw)
        if "\\" in raw or win.drive or win.anchor or win.name != PurePosixPath(raw).name:
            raise InvalidScheduleEdition(edition, "invalid_member_path")
    if len(names) != len(set(names)):
        raise InvalidScheduleEdition(edition, "duplicate_member_basename")
    member_names = {
        PurePosixPath(name).name.lower(): name
        for name in archive.namelist()
        if not name.endswith("/")
    }
    rows: dict[str, list[dict[str, Any]]] = {}
    times: _CompactStopTimes | None = None
    trip_plain_ids: dict[str, tuple[str, str, str | None]] | None = None
    routes_by_prefix: dict[str, list[dict[str, Any]]] = {}
    stops_by_prefix: dict[str, list[dict[str, Any]]] = {}
    route_agencies: dict[str, str] = {}
    try:
        required_members(archive)
        route_agencies = _read_agency_names(archive, provider, edition)
        for table, member in _SCHEDULE_MEMBERS.items():
            if table == "stop_times":
                if tracker is not None:
                    rows["routes"], routes_by_prefix = normalize_routes_by_prefix(
                        rows["routes"], tracker
                    )
                    rows["stops"], stops_by_prefix = normalize_stops_by_prefix(
                        rows["stops"], tracker
                    )
                known_trips = {str(r["trip_id"]): str(r["trip_id"]) for r in rows["trips"]}
                known_stops = {str(r["stop_id"]): str(r["stop_id"]) for r in rows["stops"]}
                times = _read_compact_stop_times(
                    archive,
                    member_names[member],
                    edition,
                    known_trips,
                    known_stops,
                    trip_id_validator=tracker.strip if tracker is not None else None,
                    stop_id_normalizer=tracker.strip if tracker is not None else None,
                )
                continue
            records = rows.setdefault(table, [])
            for row in iter_member_rows(
                archive,
                member,
                provider_id=provider,
                dataset_version_id=edition,
            ):
                if isinstance(row, RowRejection):
                    raise InvalidScheduleEdition(edition, "invalid_member_row")
                records.append(row)
        if tracker is not None:
            regular_rules: list[CalendarRule] = []
            for row in rows["calendar"]:
                raw_sid = row["service_id"]
                tracker.strip(raw_sid)
                wds = tuple(bool(row[day]) for day in _WEEKDAYS)
                assert len(wds) == 7
                regular_rules.append(
                    CalendarRule(raw_sid, row["start_date"], row["end_date"], wds)
                )
            exception_rules: list[CalendarException] = []
            for row in rows["calendar_dates"]:
                raw_sid = row["service_id"]
                tracker.strip(raw_sid)
                exc_type = row["exception_type"]
                if exc_type in (1, 2):
                    exception_rules.append(
                        CalendarException(raw_sid, row["service_date"], exc_type == 1)
                    )
            trip_plain_ids = {}
            trip_entries: list[tuple[str, str, str]] = []
            for row in rows["trips"]:
                raw_trip = row["trip_id"]
                plain_trip = tracker.strip(raw_trip)
                row["route_id"] = tracker.strip(row["route_id"])
                raw_service = row["service_id"]
                plain_service = tracker.strip(raw_service)
                raw_shape = row["shape_id"]
                plain_shape = tracker.strip_optional(raw_shape)
                trip_plain_ids[raw_trip] = (plain_trip, plain_service, plain_shape)
                trip_entries.append((raw_trip, plain_trip, raw_service))
            for row in rows["frequencies"]:
                tracker.strip(row["trip_id"])
            check_active_overlaps(
                regular_rules, exception_rules, trip_entries, tracker.normalizer
            )
    except InvalidScheduleEdition:
        raise
    except ScheduleIdPrefixError as error:
        raise InvalidScheduleEdition(edition, error.reason) from error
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
    assert times is not None
    trips_columns = _member_columns(archive, member_names[_SCHEDULE_MEMBERS["trips"]])
    stops_columns = _member_columns(archive, member_names[_SCHEDULE_MEMBERS["stops"]])
    return (
        rows,
        times,
        trips_columns,
        stops_columns,
        trip_plain_ids,
        routes_by_prefix,
        stops_by_prefix,
        route_agencies,
    )


def _read_shapes_and_verify_remaining(
    archive: ZipFile,
    provider: str,
    edition: int,
    selected: set[str],
    *,
    id_normalizer: Callable[[str], str] | None = None,
) -> dict[str, list[tuple[float, float]]]:
    checked = set(_SCHEDULE_MEMBERS.values())
    try:
        shapes = shape_coordinates(
            archive, provider, edition, selected, id_normalizer=id_normalizer
        )
        if selected:
            checked.add("shapes.txt")
        for info in archive.infolist():
            if not info.is_dir() and PurePosixPath(info.filename).name.lower() not in checked:
                with archive.open(info) as handle:
                    while handle.read(65536):
                        pass
    except InvalidScheduleEdition:
        raise
    except ScheduleIdPrefixError as error:
        raise InvalidScheduleEdition(edition, error.reason) from error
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
