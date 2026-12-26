"""Declared booking-code prefix normalization for static GTFS identifiers."""

from __future__ import annotations

import csv
import logging
import math
import re
import shutil
from collections import defaultdict
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date, timedelta
from io import TextIOWrapper
from pathlib import Path, PurePosixPath
from typing import Any, ClassVar
from zipfile import ZIP_DEFLATED, ZipFile

from transit_ops.gtfs.types import normalize_route_type, parse_gtfs_date

# GTFS static tables and their identifier columns that carry a booking prefix.
SCHEDULE_ID_COLUMNS: Mapping[str, tuple[str, ...]] = {
    "routes.txt": ("route_id",),
    "trips.txt": ("trip_id", "route_id", "service_id", "shape_id"),
    "stops.txt": ("stop_id", "parent_station"),
    "stop_times.txt": ("trip_id", "stop_id"),
    "calendar.txt": ("service_id",),
    "calendar_dates.txt": ("service_id",),
    "shapes.txt": ("shape_id",),
    "frequencies.txt": ("trip_id",),
    "transfers.txt": (
        "from_stop_id",
        "to_stop_id",
        "from_route_id",
        "to_route_id",
        "from_trip_id",
        "to_trip_id",
    ),
    "pathways.txt": ("from_stop_id", "to_stop_id"),
    "fare_rules.txt": ("route_id",),
    "stop_areas.txt": ("stop_id",),
    "attributions.txt": ("route_id", "trip_id"),
}

_TRIP_REF_COLUMNS = frozenset({"trip_id", "from_trip_id", "to_trip_id"})
_WEEKDAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
_EARTH_RADIUS_METRES = 6_371_000.0
# Stop coordinate changes larger than this between booking periods are logged for
# visibility; each service date reads its active period's own stop coordinates.
STOP_MOVE_LOG_METRES = 100.0
_MAX_TRACKED_PREFIXES = 64

type PrefixSummary = dict[str, int | str | list[str] | None]


def _distance_metres(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    arc = math.sin(math.radians(lat1 - lat2) / 2) ** 2 + (
        math.cos(math.radians(lat1))
        * math.cos(math.radians(lat2))
        * math.sin(math.radians(lon1 - lon2) / 2) ** 2
    )
    return 2 * _EARTH_RADIUS_METRES * math.asin(math.sqrt(min(1.0, arc)))


class ScheduleIdPrefixError(ValueError):
    """A declared static schedule ID prefix failed consistency or collision checks."""

    def __init__(self, reason: str, message: str) -> None:
        self.reason = reason
        super().__init__(message)


def validate_prefix_pattern(pattern: str) -> re.Pattern[str]:
    """Validate an anchored, non-empty-matching static schedule ID prefix regex."""
    if not pattern.startswith("^"):
        raise ValueError("must be anchored at the start with '^'")
    try:
        compiled = re.compile(pattern)
    except re.error:
        raise ValueError("must be a valid regular expression") from None
    if compiled.match("") is not None:
        raise ValueError("must not match an empty string")
    return compiled


@dataclass(frozen=True, slots=True)
class CalendarRule:
    """One regular calendar.txt service rule keyed by raw service_id."""

    service_id: str
    start_date: date
    end_date: date
    weekdays: tuple[bool, bool, bool, bool, bool, bool, bool]


@dataclass(frozen=True, slots=True)
class CalendarException:
    """One calendar_dates.txt service exception keyed by raw service_id."""

    service_id: str
    service_date: date
    added: bool


def active_services_on(
    day: date,
    regular: Sequence[CalendarRule],
    exceptions: Sequence[CalendarException],
) -> set[str]:
    """Return raw service_ids active on ``day``."""
    weekday = day.weekday()
    active = {
        rule.service_id
        for rule in regular
        if rule.start_date <= day <= rule.end_date and rule.weekdays[weekday]
    }
    day_exceptions = [exc for exc in exceptions if exc.service_date == day]
    active -= {exc.service_id for exc in day_exceptions if not exc.added}
    active |= {exc.service_id for exc in day_exceptions if exc.added}
    return active


def _first_overlap_date(
    service_a: str,
    service_b: str,
    regular_by_service: Mapping[str, list[CalendarRule]],
    added_by_service: Mapping[str, set[date]],
    removed_by_service: Mapping[str, set[date]],
) -> date | None:
    """Return the earliest date on which both raw services are active, or None."""
    reg_a = regular_by_service.get(service_a, ())
    reg_b = regular_by_service.get(service_b, ())
    add_a = added_by_service.get(service_a, set())
    add_b = added_by_service.get(service_b, set())
    rem_a = removed_by_service.get(service_a, set())
    rem_b = removed_by_service.get(service_b, set())

    def is_active(
        day: date,
        reg: Sequence[CalendarRule],
        added: set[date],
        removed: set[date],
    ) -> bool:
        if day in added:
            return True
        if day in removed:
            return False
        wd = day.weekday()
        return any(rule.start_date <= day <= rule.end_date and rule.weekdays[wd] for rule in reg)

    best: date | None = None
    for day in add_a | add_b:
        if (best is None or day < best) and (
            is_active(day, reg_a, add_a, rem_a) and is_active(day, reg_b, add_b, rem_b)
        ):
            best = day

    both_removed = rem_a | rem_b
    for rule_a in reg_a:
        for rule_b in reg_b:
            lo = max(rule_a.start_date, rule_b.start_date)
            hi = min(rule_a.end_date, rule_b.end_date)
            if best is not None:
                hi = min(hi, best - timedelta(days=1))
            if lo > hi:
                continue
            for wd in range(7):
                if not (rule_a.weekdays[wd] and rule_b.weekdays[wd]):
                    continue
                offset = (wd - lo.weekday()) % 7
                day = lo + timedelta(days=offset)
                while day <= hi:
                    if day not in both_removed:
                        best = day
                        hi = day - timedelta(days=1)
                        break
                    day += timedelta(days=7)
    return best


def nearest_period_prefixes(
    day: date,
    service_spans: Mapping[str, tuple[date, date]],
    normalizer: ScheduleIdNormalizer,
) -> tuple[str, ...]:
    """Return the booking prefix(es) covering ``day``, else the single nearest by date."""
    in_span = sorted(
        {
            p
            for sid, (start, end) in service_spans.items()
            if start <= day <= end and (p := normalizer.prefix_of(sid)) is not None
        }
    )
    if in_span:
        return tuple(in_span)
    prefix_spans: dict[str, tuple[date, date]] = {}
    for sid, (start, end) in service_spans.items():
        if (p := normalizer.prefix_of(sid)) is None:
            continue
        prev = prefix_spans.get(p)
        prefix_spans[p] = (
            (start, end) if prev is None else (min(prev[0], start), max(prev[1], end))
        )
    if not prefix_spans:
        return ()

    def _distance(item: tuple[str, tuple[date, date]]) -> tuple[int, date, str]:
        prefix, (p_start, p_end) = item
        if day < p_start:
            gap = (p_start - day).days
        elif day > p_end:
            gap = (day - p_end).days
        else:
            gap = 0
        return (gap, p_start, prefix)

    return (min(prefix_spans.items(), key=_distance)[0],)


def check_active_overlaps(
    regular: Sequence[CalendarRule],
    exceptions: Sequence[CalendarException],
    trips: Iterable[tuple[str, str, str]],
    normalizer: ScheduleIdNormalizer,
) -> None:
    """Refuse plain trip_id or service_id collisions that run on the same service date.

    ``trips`` yields ``(raw_trip_id, plain_trip_id, raw_service_id)`` tuples.
    """
    regular_by_service: dict[str, list[CalendarRule]] = defaultdict(list)
    for rule in regular:
        regular_by_service[rule.service_id].append(rule)
    added_by_service: dict[str, set[date]] = defaultdict(set)
    removed_by_service: dict[str, set[date]] = defaultdict(set)
    for exc in exceptions:
        if exc.added:
            added_by_service[exc.service_id].add(exc.service_date)
        else:
            removed_by_service[exc.service_id].add(exc.service_date)

    overlap_cache: dict[tuple[str, str], date | None] = {}

    def overlap(svc_a: str, svc_b: str) -> date | None:
        key = (svc_a, svc_b) if svc_a <= svc_b else (svc_b, svc_a)
        if key not in overlap_cache:
            overlap_cache[key] = _first_overlap_date(
                svc_a,
                svc_b,
                regular_by_service,
                added_by_service,
                removed_by_service,
            )
        return overlap_cache[key]

    trips_by_plain: dict[str, list[tuple[str, str]]] = defaultdict(list)
    for raw_trip, plain_trip, raw_service in trips:
        trips_by_plain[plain_trip].append((raw_trip, raw_service))

    for plain_trip, entries in trips_by_plain.items():
        if len(entries) < 2:
            continue
        for idx, (raw_a, svc_a) in enumerate(entries):
            for raw_b, svc_b in entries[idx + 1 :]:
                if raw_a == raw_b:
                    raise ScheduleIdPrefixError(
                        "duplicate_trip_ids",
                        f"Duplicate static trip ID {raw_a!r}",
                    )
                conflict_day = overlap(svc_a, svc_b)
                if conflict_day is not None:
                    raise ScheduleIdPrefixError(
                        "trip_id_prefix_conflict",
                        f"Trip IDs {raw_a!r} and {raw_b!r} both normalize to {plain_trip!r} "
                        f"and both run on {conflict_day.isoformat()}",
                    )

    services_by_plain: dict[str, list[str]] = defaultdict(list)
    for raw_service in sorted(set(regular_by_service) | set(added_by_service)):
        services_by_plain[normalizer.strip(raw_service)].append(raw_service)

    for plain_service, raw_services in services_by_plain.items():
        if len(raw_services) < 2:
            continue
        for idx, svc_a in enumerate(raw_services):
            for svc_b in raw_services[idx + 1 :]:
                conflict_day = overlap(svc_a, svc_b)
                if conflict_day is not None:
                    raise ScheduleIdPrefixError(
                        "service_id_prefix_conflict",
                        f"Service IDs {svc_a!r} and {svc_b!r} both normalize to "
                        f"{plain_service!r} and both run on {conflict_day.isoformat()}",
                    )


@dataclass
class _PrefixTracker:
    """Shared prefix-stripping and route-identity deduplication across one edition.

    Both ``route_id_prefix_pattern`` (GO Transit, routes only, unprefixed allowed) and
    ``schedule_id_prefix_pattern`` (STL, all static IDs, partial matches refused) share
    prefix stripping, empty-remainder rejection, multi-prefix tracking, and route
    conflict checking through this base tracker.
    """

    normalizer: ScheduleIdNormalizer
    seen: int = 0
    matched: int = 0
    prefixes: set[str] = field(default_factory=set)
    _routes: dict[str, tuple[str, object, str | None]] = field(default_factory=dict)
    _seen_raw_routes: set[str] = field(default_factory=set)

    _empty_reason: ClassVar[str]
    _field_name: ClassVar[str]
    _id_label: ClassVar[str]
    _check_route_short_name: ClassVar[bool] = False
    _refuse_duplicate_raw_route: ClassVar[bool] = False

    def strip(self, value: str) -> str:
        self.seen += 1
        match = self.normalizer.pattern.match(value)
        if match is None:
            return value
        end = match.end()
        if end >= len(value):
            raise ScheduleIdPrefixError(
                self._empty_reason,
                f"Declared {self._field_name} {self.normalizer.source!r} leaves "
                f"nothing of {self._id_label} {value!r}",
            )
        self.matched += 1
        if len(self.prefixes) < _MAX_TRACKED_PREFIXES:
            self.prefixes.add(value[:end])
        return value[end:]

    def strip_optional(self, value: str | None) -> str | None:
        return None if value is None else self.strip(value)

    def keep_route(
        self,
        raw_route_id: str,
        route_id: str,
        route_type: object,
        route_short_name: str | None = None,
    ) -> bool:
        """Register one routes.txt row by its stripped ID. False for a repeat of a kept route."""
        if self._refuse_duplicate_raw_route:
            if raw_route_id in self._seen_raw_routes:
                raise ScheduleIdPrefixError(
                    "duplicate_route_ids",
                    f"Duplicate static route ID {raw_route_id!r}",
                )
            self._seen_raw_routes.add(raw_route_id)
        kept = self._routes.get(route_id)
        if kept is None:
            self._routes[route_id] = (raw_route_id, route_type, route_short_name)
            return True
        first, first_type, first_short = kept
        if first_type != route_type:
            raise ScheduleIdPrefixError(
                "route_id_prefix_conflict",
                f"Route IDs {first!r} and {raw_route_id!r} both normalize to {route_id!r} "
                f"but disagree on route_type ({first_type!r} and {route_type!r})",
            )
        if self._check_route_short_name and first_short != route_short_name:
            raise ScheduleIdPrefixError(
                "route_id_prefix_conflict",
                f"Route IDs {first!r} and {raw_route_id!r} both normalize to {route_id!r} "
                f"but disagree on route_short_name ({first_short!r} and {route_short_name!r})",
            )
        return False


@dataclass
class PrefixMatchTracker(_PrefixTracker):
    """Apply a declared booking-code prefix across one schedule edition.

    Accepts editions carrying one or several booking periods (such as an active
    booking alongside the upcoming booking or holiday sub-prefixes):
    1. Every normalized ID cell must either all match or all not match (no partial match).
    2. Repeated routes across periods must agree on route_type and route_short_name;
       duplicate raw route_ids within one period stay refused.
    3. Repeated stops across periods must agree on location_type; duplicate raw stop_ids
       within one period stay refused; coordinate moves larger than
       ``STOP_MOVE_LOG_METRES`` are logged rather than refused because each service date
       reads its active period's stop row.
    4. Trips and services stay keyed by raw ID across periods; same-date collisions on
       plain trip_id are refused by :func:`check_active_overlaps`.
    """

    _stops: dict[str, tuple[str, int, float | None, float | None]] = field(default_factory=dict)
    _seen_raw_stops: set[str] = field(default_factory=set)
    moved_stops: list[tuple[str, str, str, float]] = field(default_factory=list)

    _empty_reason: ClassVar[str] = "id_prefix_empty"
    _field_name: ClassVar[str] = "schedule_id_prefix_pattern"
    _id_label: ClassVar[str] = "static schedule ID"
    _check_route_short_name: ClassVar[bool] = True
    _refuse_duplicate_raw_route: ClassVar[bool] = True

    def keep_stop(
        self,
        raw_stop_id: str,
        stop_id: str,
        *,
        location_type: int | None = None,
        lat: float | None = None,
        lon: float | None = None,
    ) -> bool:
        """Register one stops.txt row by its stripped ID. False for a repeat of a kept stop."""
        if raw_stop_id in self._seen_raw_stops:
            raise ScheduleIdPrefixError(
                "duplicate_stop_ids",
                f"Duplicate static stop ID {raw_stop_id!r}",
            )
        self._seen_raw_stops.add(raw_stop_id)
        norm_loc = 0 if location_type is None else location_type
        kept = self._stops.get(stop_id)
        if kept is None:
            self._stops[stop_id] = (raw_stop_id, norm_loc, lat, lon)
            return True
        first_raw, first_loc, first_lat, first_lon = kept
        if first_loc != norm_loc:
            raise ScheduleIdPrefixError(
                "stop_id_prefix_conflict",
                f"Stop IDs {first_raw!r} and {raw_stop_id!r} both normalize to {stop_id!r} "
                f"but disagree on location_type ({first_loc!r} and {norm_loc!r})",
            )
        if first_lat is not None and first_lon is not None and lat is not None and lon is not None:
            drift = _distance_metres(first_lat, first_lon, lat, lon)
            if drift > STOP_MOVE_LOG_METRES:
                self.moved_stops.append((stop_id, first_raw, raw_stop_id, drift))
        return False

    def finish(self, logger: logging.Logger | None, *, provider_id: str) -> PrefixSummary:
        """Validate edition-wide prefix consistency, log a summary, and return manifest metadata."""
        if self.seen == 0:
            return {"prefix": None, "matched_ids": 0}
        if self.matched == 0:
            if logger is not None:
                logger.warning(
                    "Declared schedule_id_prefix_pattern %r matched 0 of %d static schedule IDs "
                    "for %s; booking prefix format may have changed or been removed",
                    self.normalizer.source,
                    self.seen,
                    provider_id,
                )
            return {"prefix": None, "matched_ids": 0}
        if self.matched < self.seen:
            raise ScheduleIdPrefixError(
                "id_prefix_partial_match",
                f"Declared schedule_id_prefix_pattern {self.normalizer.source!r} matched only "
                f"{self.matched} of {self.seen} static schedule IDs for {provider_id}",
            )
        if self.moved_stops and logger is not None:
            largest = sorted(self.moved_stops, key=lambda item: (-item[3], item[0]))[:5]
            sample = ", ".join(f"{sid} ({dist:.1f} m)" for sid, _, _, dist in largest)
            logger.info(
                "Static schedule for %s moved %d stop(s) by more than %.0f m between "
                "booking periods: %s",
                provider_id,
                len(self.moved_stops),
                STOP_MOVE_LOG_METRES,
                sample,
            )
        if len(self.prefixes) == 1:
            prefix = next(iter(self.prefixes))
            if logger is not None:
                logger.info(
                    "Normalized %d static schedule IDs for %s with booking prefix %r",
                    self.matched,
                    provider_id,
                    prefix,
                )
            return {"prefix": prefix, "matched_ids": self.matched}
        found = sorted(self.prefixes)
        if logger is not None:
            logger.info(
                "Normalized %d static schedule IDs for %s with booking prefixes %s",
                self.matched,
                provider_id,
                ", ".join(found),
            )
        return {"prefixes": found, "matched_ids": self.matched}


@dataclass
class RouteIdPrefixTracker(_PrefixTracker):
    """Strip a declared edition prefix from route IDs only, across one schedule edition.

    Some publishers rotate a prefix on route_id with every timetable period
    (``11260127-LW``, then ``01270427-LW``) while trip, stop, service and shape IDs
    stay bare, and a transition edition lists the same route under both prefixes.
    Several distinct prefixes and unprefixed route IDs are allowed; two routes.txt
    rows that strip to the same route ID keep the first row when route_type agrees.
    """

    _empty_reason: ClassVar[str] = "route_id_prefix_empty"
    _field_name: ClassVar[str] = "route_id_prefix_pattern"
    _id_label: ClassVar[str] = "route ID"
    _check_route_short_name: ClassVar[bool] = False
    _refuse_duplicate_raw_route: ClassVar[bool] = False

    def finish(
        self, logger: logging.Logger | None, *, provider_id: str
    ) -> dict[str, int | list[str]]:
        """Log how many route IDs lost a prefix and return a summary."""
        if self.seen and not self.matched and logger is not None:
            logger.warning(
                "Declared route_id_prefix_pattern %r matched 0 of %d route IDs for %s; "
                "the route prefix format may have changed or been removed",
                self.normalizer.source,
                self.seen,
                provider_id,
            )
        elif self.matched and logger is not None:
            logger.info(
                "Normalized %d route IDs for %s with route prefixes %s",
                self.matched,
                provider_id,
                ", ".join(sorted(self.prefixes)),
            )
        return {"prefixes": sorted(self.prefixes), "matched_ids": self.matched}


@dataclass(frozen=True, slots=True)
class ScheduleIdNormalizer:
    """Strip a declared leading booking-code prefix from static GTFS identifiers."""

    source: str
    pattern: re.Pattern[str]

    @classmethod
    def from_pattern(cls, pattern: str | None) -> ScheduleIdNormalizer | None:
        if pattern is None:
            return None
        return cls(pattern, validate_prefix_pattern(pattern))

    def prefix_of(self, value: str) -> str | None:
        match = self.pattern.match(value)
        if match is None:
            return None
        end = match.end()
        if end == 0 or end >= len(value):
            return None
        return value[:end]

    def strip(self, value: str) -> str:
        match = self.pattern.match(value)
        if match is None:
            return value
        end = match.end()
        if end == 0 or end >= len(value):
            return value
        return value[end:]

    def tracker(self) -> PrefixMatchTracker:
        return PrefixMatchTracker(self)

    def route_tracker(self) -> RouteIdPrefixTracker:
        return RouteIdPrefixTracker(self)


def deduplicate_routes(
    rows: list[dict[str, Any]],
    tracker: _PrefixTracker,
) -> list[dict[str, Any]]:
    """Strip route_id in parsed routes.txt rows and keep one row per plain route_id."""
    kept = []
    for row in rows:
        raw = row["route_id"]
        row["route_id"] = tracker.strip(raw)
        if tracker.keep_route(
            raw,
            row["route_id"],
            row["route_type"],
            row.get("route_short_name"),
        ):
            kept.append(row)
    return kept


def normalize_routes_by_prefix(
    rows: list[dict[str, Any]],
    tracker: PrefixMatchTracker,
) -> tuple[list[dict[str, Any]], dict[str, list[dict[str, Any]]]]:
    """Strip route_id in parsed routes.txt rows; return (first_rows, rows_by_prefix)."""
    kept: list[dict[str, Any]] = []
    by_prefix: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in rows:
        raw = row["route_id"]
        prefix = tracker.normalizer.prefix_of(raw)
        plain = tracker.strip(raw)
        row["route_id"] = plain
        if tracker.keep_route(raw, plain, row["route_type"], row.get("route_short_name")):
            kept.append(row)
        if prefix is not None:
            by_prefix[prefix].append(row)
    return kept, dict(by_prefix)


def normalize_stops_by_prefix(
    rows: list[dict[str, Any]],
    tracker: PrefixMatchTracker,
) -> tuple[list[dict[str, Any]], dict[str, list[dict[str, Any]]]]:
    """Strip stop_id and parent_station; return (first_rows, rows_by_prefix)."""
    kept: list[dict[str, Any]] = []
    by_prefix: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in rows:
        raw = row["stop_id"]
        prefix = tracker.normalizer.prefix_of(raw)
        plain = tracker.strip(raw)
        plain_parent = tracker.strip_optional(row.get("parent_station"))
        row["stop_id"] = plain
        row["parent_station"] = plain_parent
        if tracker.keep_stop(
            raw,
            plain,
            location_type=row.get("location_type"),
            lat=row.get("stop_lat"),
            lon=row.get("stop_lon"),
        ):
            kept.append(row)
        if prefix is not None:
            by_prefix[prefix].append(row)
    return kept, dict(by_prefix)


def strip_route_ids(
    rows: list[dict[str, Any]],
    trips: list[dict[str, Any]],
    tracker: RouteIdPrefixTracker,
) -> list[dict[str, Any]]:
    """Strip route IDs in parsed routes and trips rows; one routes row per stripped ID."""
    kept = deduplicate_routes(rows, tracker)
    for trip in trips:
        trip["route_id"] = tracker.strip(trip["route_id"])
    return kept


def _opt_cell(row: Sequence[str], idx: int | None) -> str | None:
    if idx is None or idx >= len(row):
        return None
    val = row[idx].strip()
    return val or None


def _opt_int_cell(row: Sequence[str], idx: int | None) -> int | None:
    val = _opt_cell(row, idx)
    return int(val) if val is not None else None


def _opt_float_cell(row: Sequence[str], idx: int | None) -> float | None:
    val = _opt_cell(row, idx)
    return float(val) if val is not None else None


def rewrite_schedule_zip_ids(
    source: Path,
    target: Path,
    normalizer: ScheduleIdNormalizer,
    *,
    provider_id: str,
    drop_members: Collection[str] = (),
    service_date: date | None = None,
    logger: logging.Logger | None = None,
) -> PrefixMatchTracker:
    """Copy a GTFS archive while normalizing declared prefix IDs in core CSV tables.

    For single-booking editions every ID column is stripped identically to the plain ID.
    For multi-booking editions:
    - routes.txt and stops.txt keep one row per plain ID (preferring the booking in force
      on ``service_date`` when provided),
    - service_id and shape_id stay raw so bookings and geometry never mix,
    - when a plain trip_id repeats on non-overlapping dates, the trip active on
      ``service_date`` (or the preceding day, else first in file order) gets its plain
      trip_id while inactive repeats keep their raw trip_id so every primary key stays
      unique for downstream validators.
    """
    dropped = {name.lower() for name in drop_members}
    tracker = normalizer.tracker()

    with ZipFile(source) as archive:
        member_by_base = {
            PurePosixPath(info.filename).name.lower(): info
            for info in archive.infolist()
            if not info.is_dir()
        }

        # Pass 1: inspect core entity and calendar tables to validate consistency,
        # check same-date trip overlaps, and choose rows/IDs for the active period.
        regular: list[CalendarRule] = []
        exceptions: list[CalendarException] = []

        if (cal_info := member_by_base.get("calendar.txt")) is not None:
            with (
                archive.open(cal_info) as raw_in,
                TextIOWrapper(raw_in, encoding="utf-8-sig", newline="") as text_in,
            ):
                reader = csv.reader(text_in)
                header = next(reader, None)
                if header:
                    cols = {col.strip(): i for i, col in enumerate(header)}
                    i_sid = cols.get("service_id")
                    i_start = cols.get("start_date")
                    i_end = cols.get("end_date")
                    wd_idx = [cols.get(day) for day in _WEEKDAYS]
                    for row in reader:
                        raw_sid = _opt_cell(row, i_sid)
                        if raw_sid is None:
                            continue
                        tracker.strip(raw_sid)
                        start_s = _opt_cell(row, i_start)
                        end_s = _opt_cell(row, i_end)
                        if start_s and end_s and all(i is not None for i in wd_idx):
                            wds = tuple(_opt_cell(row, i) == "1" for i in wd_idx)
                            assert len(wds) == 7
                            regular.append(
                                CalendarRule(
                                    raw_sid,
                                    parse_gtfs_date(start_s, field_name="calendar.start_date"),
                                    parse_gtfs_date(end_s, field_name="calendar.end_date"),
                                    wds,
                                )
                            )

        if (cd_info := member_by_base.get("calendar_dates.txt")) is not None:
            with (
                archive.open(cd_info) as raw_in,
                TextIOWrapper(raw_in, encoding="utf-8-sig", newline="") as text_in,
            ):
                reader = csv.reader(text_in)
                header = next(reader, None)
                if header:
                    cols = {col.strip(): i for i, col in enumerate(header)}
                    i_sid = cols.get("service_id")
                    i_date = cols.get("date")
                    i_exc = cols.get("exception_type")
                    for row in reader:
                        raw_sid = _opt_cell(row, i_sid)
                        if raw_sid is None:
                            continue
                        tracker.strip(raw_sid)
                        date_s = _opt_cell(row, i_date)
                        exc_s = _opt_cell(row, i_exc)
                        if date_s and exc_s in ("1", "2"):
                            exceptions.append(
                                CalendarException(
                                    raw_sid,
                                    parse_gtfs_date(date_s, field_name="calendar_dates.date"),
                                    exc_s == "1",
                                )
                            )

        active_today = (
            active_services_on(service_date, regular, exceptions)
            if service_date is not None
            else set()
        )
        active_prev = (
            active_services_on(service_date - timedelta(days=1), regular, exceptions)
            if service_date is not None
            else set()
        )
        active_prefixes = {
            p for sid in active_today if (p := normalizer.prefix_of(sid)) is not None
        }
        if not active_prefixes and service_date is not None:
            spans: dict[str, tuple[date, date]] = {}
            for rule in regular:
                if any(rule.weekdays):
                    prev = spans.get(rule.service_id)
                    spans[rule.service_id] = (
                        (rule.start_date, rule.end_date)
                        if prev is None
                        else (min(prev[0], rule.start_date), max(prev[1], rule.end_date))
                    )
            for exc in exceptions:
                if exc.added:
                    prev = spans.get(exc.service_id)
                    spans[exc.service_id] = (
                        (exc.service_date, exc.service_date)
                        if prev is None
                        else (min(prev[0], exc.service_date), max(prev[1], exc.service_date))
                    )
            active_prefixes = set(nearest_period_prefixes(service_date, spans, normalizer))

        route_row_by_plain: dict[str, int] = {}
        blank_route_rows: set[int] = set()
        if (routes_info := member_by_base.get("routes.txt")) is not None:
            with (
                archive.open(routes_info) as raw_in,
                TextIOWrapper(raw_in, encoding="utf-8-sig", newline="") as text_in,
            ):
                reader = csv.reader(text_in)
                header = next(reader, None)
                if header:
                    cols = {col.strip(): i for i, col in enumerate(header)}
                    i_rid = cols.get("route_id")
                    i_rtype = cols.get("route_type")
                    i_short = cols.get("route_short_name")
                    for row_idx, row in enumerate(reader):
                        raw_rid = _opt_cell(row, i_rid)
                        if raw_rid is None:
                            blank_route_rows.add(row_idx)
                            continue
                        plain_rid = tracker.strip(raw_rid)
                        raw_rtype = _opt_cell(row, i_rtype)
                        rtype_val: object = (
                            normalize_route_type(int(raw_rtype))
                            if raw_rtype is not None
                            else None
                        )
                        first = tracker.keep_route(
                            raw_rid, plain_rid, rtype_val, _opt_cell(row, i_short)
                        )
                        if first or normalizer.prefix_of(raw_rid) in active_prefixes:
                            route_row_by_plain[plain_rid] = row_idx
        kept_route_rows = blank_route_rows | set(route_row_by_plain.values())

        stop_row_by_plain: dict[str, int] = {}
        blank_stop_rows: set[int] = set()
        if (stops_info := member_by_base.get("stops.txt")) is not None:
            with (
                archive.open(stops_info) as raw_in,
                TextIOWrapper(raw_in, encoding="utf-8-sig", newline="") as text_in,
            ):
                reader = csv.reader(text_in)
                header = next(reader, None)
                if header:
                    cols = {col.strip(): i for i, col in enumerate(header)}
                    i_sid = cols.get("stop_id")
                    i_parent = cols.get("parent_station")
                    i_loc = cols.get("location_type")
                    i_lat = cols.get("stop_lat")
                    i_lon = cols.get("stop_lon")
                    for row_idx, row in enumerate(reader):
                        raw_sid = _opt_cell(row, i_sid)
                        if raw_sid is None:
                            blank_stop_rows.add(row_idx)
                            continue
                        plain_sid = tracker.strip(raw_sid)
                        tracker.strip_optional(_opt_cell(row, i_parent))
                        first = tracker.keep_stop(
                            raw_sid,
                            plain_sid,
                            location_type=_opt_int_cell(row, i_loc),
                            lat=_opt_float_cell(row, i_lat),
                            lon=_opt_float_cell(row, i_lon),
                        )
                        if first or normalizer.prefix_of(raw_sid) in active_prefixes:
                            stop_row_by_plain[plain_sid] = row_idx
        kept_stop_rows = blank_stop_rows | set(stop_row_by_plain.values())

        trip_entries: list[tuple[str, str, str]] = []
        trip_plain: dict[str, str] = {}
        if (trips_info := member_by_base.get("trips.txt")) is not None:
            with (
                archive.open(trips_info) as raw_in,
                TextIOWrapper(raw_in, encoding="utf-8-sig", newline="") as text_in,
            ):
                reader = csv.reader(text_in)
                header = next(reader, None)
                if header:
                    cols = {col.strip(): i for i, col in enumerate(header)}
                    i_tid = cols.get("trip_id")
                    i_rid = cols.get("route_id")
                    i_sid = cols.get("service_id")
                    i_shp = cols.get("shape_id")
                    for row in reader:
                        raw_tid = _opt_cell(row, i_tid)
                        raw_rid = _opt_cell(row, i_rid)
                        raw_sid = _opt_cell(row, i_sid)
                        raw_shp = _opt_cell(row, i_shp)
                        if raw_tid is not None:
                            plain_tid = tracker.strip(raw_tid)
                            trip_plain[raw_tid] = plain_tid
                            if raw_sid is not None:
                                trip_entries.append((raw_tid, plain_tid, raw_sid))
                        if raw_rid is not None:
                            tracker.strip(raw_rid)
                        if raw_sid is not None:
                            tracker.strip(raw_sid)
                        if raw_shp is not None:
                            tracker.strip(raw_shp)

        check_active_overlaps(regular, exceptions, trip_entries, normalizer)

        multi_booking = len(tracker.prefixes) > 1
        trip_id_map: dict[str, str] = {}
        if not multi_booking:
            trip_id_map.update(trip_plain)
        else:
            grouped: dict[str, list[tuple[str, str]]] = defaultdict(list)
            for raw_tid, plain_tid, raw_sid in trip_entries:
                grouped[plain_tid].append((raw_tid, raw_sid))
            for plain_tid, entries in grouped.items():
                if len(entries) == 1:
                    trip_id_map[entries[0][0]] = plain_tid
                    continue
                winner = next(
                    (raw_tid for raw_tid, raw_sid in entries if raw_sid in active_today),
                    None,
                )
                if winner is None:
                    winner = next(
                        (raw_tid for raw_tid, raw_sid in entries if raw_sid in active_prev),
                        entries[0][0],
                    )
                for raw_tid, _ in entries:
                    trip_id_map[raw_tid] = plain_tid if raw_tid == winner else raw_tid

        pass1_tables = frozenset(
            {"calendar.txt", "calendar_dates.txt", "routes.txt", "stops.txt", "trips.txt"}
        )

        # Pass 2: stream every archive member into the rewritten ZIP.
        with ZipFile(target, "w", ZIP_DEFLATED, compresslevel=1) as copy:
            for info in archive.infolist():
                if info.is_dir():
                    continue
                base = PurePosixPath(info.filename).name.lower()
                if base in dropped:
                    continue
                id_columns = SCHEDULE_ID_COLUMNS.get(base)
                if id_columns is None:
                    with (
                        archive.open(info) as src_stream,
                        copy.open(info.filename, "w", force_zip64=True) as dst_stream,
                    ):
                        shutil.copyfileobj(src_stream, dst_stream, 1 << 20)
                    continue
                with (
                    archive.open(info) as raw_in,
                    TextIOWrapper(raw_in, encoding="utf-8-sig", newline="") as text_in,
                    copy.open(info.filename, "w", force_zip64=True) as raw_out,
                    TextIOWrapper(raw_out, encoding="utf-8", newline="") as text_out,
                ):
                    csv_reader = csv.reader(text_in)
                    csv_writer = csv.writer(text_out, lineterminator="\n")
                    header = next(csv_reader, None)
                    if header is None:
                        continue
                    csv_writer.writerow(header)
                    col_specs = tuple(
                        (idx, col.strip())
                        for idx, col in enumerate(header)
                        if col.strip() in id_columns
                    )
                    if not col_specs:
                        for row in csv_reader:
                            csv_writer.writerow(row)
                        continue
                    already_tracked = base in pass1_tables
                    for row_idx, row in enumerate(csv_reader):
                        if base == "routes.txt" and row_idx not in kept_route_rows:
                            continue
                        if base == "stops.txt" and row_idx not in kept_stop_rows:
                            continue
                        row_len = len(row)
                        for idx, col_name in col_specs:
                            if idx >= row_len:
                                continue
                            cell = row[idx].strip()
                            if not cell:
                                continue
                            plain = (
                                normalizer.strip(cell) if already_tracked else tracker.strip(cell)
                            )
                            if col_name == "service_id":
                                row[idx] = cell if multi_booking else plain
                            elif col_name == "shape_id":
                                row[idx] = cell if multi_booking else plain
                            elif col_name in _TRIP_REF_COLUMNS:
                                row[idx] = trip_id_map.get(cell, plain)
                            else:
                                row[idx] = plain
                        csv_writer.writerow(row)

    tracker.finish(logger, provider_id=provider_id)
    return tracker
