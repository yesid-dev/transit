"""Build compact, checksum-pinned service-day schedules off the live loop."""

from __future__ import annotations

import csv
import logging
import sqlite3
import sys
import zlib
from collections import defaultdict
from collections.abc import Collection, Iterator, Mapping
from concurrent.futures import Executor, Future
from contextlib import closing
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime, timedelta
from hashlib import sha256
from io import TextIOWrapper
from itertools import batched
from pathlib import Path, PurePosixPath
from types import MappingProxyType
from uuid import uuid4
from zipfile import BadZipFile, ZipFile
from zoneinfo import ZoneInfo

from botocore.exceptions import BotoCoreError, ClientError

from transit_ops.edition_in_force import Edition, choose_edition, discover_editions
from transit_ops.gtfs.rt_identity import RouteIdentity
from transit_ops.gtfs.types import normalize_route_type, parse_gtfs_date, parse_gtfs_service_time
from transit_ops.ingestion.storage import BronzeStorage
from transit_ops.live.models import ScheduleEvidence
from transit_ops.live.silent_trips import TripSpan
from transit_ops.providers.declaration import Declaration
from transit_ops.providers.schedule import check_unstopped_trips
from transit_ops.providers.schedule_ids import (
    CalendarException,
    CalendarRule,
    PrefixMatchTracker,
    ScheduleIdNormalizer,
    check_active_overlaps,
    nearest_period_prefixes,
)
from transit_ops.providers.schedule_merge import merge_schedule_archives

LOGGER = logging.getLogger(__name__)
REFRESH = timedelta(minutes=30)
# Agencies publish new editions overnight, so after the first load the periodic refresh
# lists schedule editions again only in these provider-local hours, or while today has
# no schedule. Each listing is a raw storage request per city every REFRESH otherwise.
ROLLOVER_HOURS = range(0, 6)
MAX_ARCHIVE_BYTES = 128 * 1024 * 1024
_SQLITE_IN_CHUNK = 500
SCHEDULE_ERRORS = (
    OSError,
    ValueError,
    KeyError,
    IndexError,
    csv.Error,
    BadZipFile,
    EOFError,
    zlib.error,
    NotImplementedError,
    BotoCoreError,
    ClientError,
    sqlite3.Error,
)
WEEKDAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
# Prefetch tomorrow before a service-day rollover. Keep both preceding days
# for service times through 48:00, including short local days.
DAY_OFFSETS = (0, -1, -2, 1)
MAX_SERVICE_SECONDS = 48 * 3600

type Stop = tuple[int, str, int | None, int | None]
type ScheduledTrip = tuple[str, str, str, int | None, str | None]


@dataclass(frozen=True)
class DaySchedule:
    path: Path
    trips: dict[str, TripSpan]
    evidence: ScheduleEvidence | None = None
    route_types: Mapping[str, int] = field(default_factory=lambda: MappingProxyType({}))
    route_identity: RouteIdentity = field(default_factory=RouteIdentity)
    # Trips of routes declared as lines without live data. They stay out of
    # `trips` (and so out of silent counts) but let live readers drop gap
    # vehicles that report only a trip_id.
    excluded_trips: frozenset[str] = frozenset()
    # Every stop of the edition, read only for a city whose realtime feed is kept
    # to its static schedule (realtime_scope "static"); empty otherwise.
    stop_ids: frozenset[str] = frozenset()
    # Raw service_ids active on this day; scopes SQLite stop lookups when one scratch
    # file holds consecutive days across booking or holiday boundaries.
    active_services: frozenset[str] | None = None
    _conn: sqlite3.Connection | None = field(
        default=None, init=False, repr=False, compare=False, hash=False
    )

    def _connection(self) -> sqlite3.Connection:
        conn = self._conn
        if conn is None:
            conn = sqlite3.connect(f"{self.path.as_uri()}?mode=ro", uri=True)
            object.__setattr__(self, "_conn", conn)
        return conn

    def close(self) -> None:
        conn = self._conn
        if conn is not None:
            object.__setattr__(self, "_conn", None)
            conn.close()

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass

    def stops(self, trip_ids: Collection[str]) -> dict[str, list[Stop]]:
        result: dict[str, list[Stop]] = {trip: [] for trip in trip_ids}
        if not result or (self.active_services is not None and not self.active_services):
            return result
        try:
            conn = self._connection()
            services = sorted(self.active_services) if self.active_services is not None else []
            svc_clause = (
                f" AND service IN ({','.join('?' for _ in services)})" if services else ""
            )
            for chunk in batched(sorted(result), _SQLITE_IN_CHUNK):
                placeholders = ",".join("?" for _ in chunk)
                rows = conn.execute(
                    f"SELECT trip, seq, stop, arrival, departure FROM stops "
                    f"WHERE trip IN ({placeholders}){svc_clause} ORDER BY trip, seq",
                    (*chunk, *services),
                )
                for trip, seq, stop, arrival, departure in rows:
                    result[trip].append((seq, stop, arrival, departure))
        except (OSError, sqlite3.Error):
            self.close()
            raise
        return result


@dataclass(frozen=True)
class Calendar:
    regular: list[tuple[str, date, date, tuple[bool, ...]]]
    exceptions: dict[date, dict[str, bool]]
    # First and last dates the calendar can run service; None without any.
    coverage: tuple[date, date] | None

    def on(self, day: date) -> set[str] | None:
        if self.coverage is None or not self.coverage[0] <= day <= self.coverage[1]:
            return None
        active = {
            service
            for service, first, last, weekdays in self.regular
            if first <= day <= last and weekdays[day.weekday()]
        }
        for service, added in self.exceptions.get(day, {}).items():
            if added:
                active.add(service)
            else:
                active.discard(service)
        return active


def _seconds(value: str) -> int | None:
    if not value:
        return None
    return parse_gtfs_service_time(value, field_name="stop time").total_seconds


def _archive_rows(
    archive: ZipFile, member: str, *, optional: bool = False
) -> Iterator[dict[str, str | None]]:
    members = [name for name in archive.namelist() if PurePosixPath(name).name.lower() == member]
    if not members and optional:
        return
    if len(members) != 1:
        raise ValueError("Schedule member missing or duplicated")
    with TextIOWrapper(archive.open(members[0]), encoding="utf-8-sig", newline="") as f:
        yield from csv.DictReader(f, strict=True)


def _require_field(row: Mapping[str, str | None], column: str) -> str:
    value = row[column]
    if value is None:
        raise ValueError(f"Missing {column} value in schedule row")
    return value


def _opt_str(value: str | None) -> str | None:
    if value is None:
        return None
    stripped = value.strip()
    return stripped or None


def _opt_int(value: str | None) -> int | None:
    text = _opt_str(value)
    return int(text) if text is not None else None


def _opt_float(value: str | None) -> float | None:
    text = _opt_str(value)
    return float(text) if text is not None else None


def _read_calendar(
    archive: ZipFile,
    *,
    tracker: PrefixMatchTracker | None = None,
) -> tuple[Calendar, list[CalendarRule], list[CalendarException]]:
    regular: list[tuple[str, date, date, tuple[bool, ...]]] = []
    regular_rules: list[CalendarRule] = []
    for row in _archive_rows(archive, "calendar.txt", optional=True):
        raw_sid = _require_field(row, "service_id")
        start = parse_gtfs_date(_require_field(row, "start_date"), field_name="start_date")
        end = parse_gtfs_date(_require_field(row, "end_date"), field_name="end_date")
        wds = tuple(row[weekday] == "1" for weekday in WEEKDAYS)
        regular.append((raw_sid, start, end, wds))
        if tracker is not None:
            tracker.strip(raw_sid)
            assert len(wds) == 7
            regular_rules.append(CalendarRule(raw_sid, start, end, wds))
    exceptions: dict[date, dict[str, bool]] = defaultdict(dict)
    exception_rules: list[CalendarException] = []
    for row in _archive_rows(archive, "calendar_dates.txt", optional=True):
        day = parse_gtfs_date(_require_field(row, "date"), field_name="date")
        raw_sid = _require_field(row, "service_id")
        exc_type = row["exception_type"]
        added = exc_type == "1"
        exceptions[day][raw_sid] = added
        if tracker is not None:
            tracker.strip(raw_sid)
            if exc_type in ("1", "2"):
                exception_rules.append(CalendarException(raw_sid, day, added))
    # A removal (exception_type 2) never extends the dates the calendar runs.
    added_days = [day for day, services in exceptions.items() if any(services.values())]
    starts = [row[1] for row in regular] + added_days
    ends = [row[2] for row in regular] + added_days
    coverage = (min(starts), max(ends)) if starts else None
    return Calendar(regular, dict(exceptions), coverage), regular_rules, exception_rules


def _calendar(archive: ZipFile) -> Calendar:
    return _read_calendar(archive)[0]


def _selected_trips(
    archive: ZipFile,
    manifest: Declaration,
    services: set[str],
    *,
    tracker: PrefixMatchTracker | None = None,
) -> tuple[
    dict[str, ScheduledTrip],
    Mapping[str, int],
    RouteIdentity,
    frozenset[str],
    list[tuple[str, str, str]],
    dict[str, dict[str, int]],
    dict[str, list[tuple[str, str | None]]],
]:
    route_prefix = ScheduleIdNormalizer.from_pattern(manifest.route_id_prefix_pattern)
    route_tracker = route_prefix.route_tracker() if route_prefix is not None else None
    active_route_tracker = tracker if tracker is not None else route_tracker
    routes: dict[str, int] = {}
    aliases: list[tuple[str, str | None]] = []
    routes_by_prefix: dict[str, dict[str, int]] = defaultdict(dict)
    aliases_by_prefix: dict[str, list[tuple[str, str | None]]] = defaultdict(list)
    for row in _archive_rows(archive, "routes.txt"):
        raw_route = _require_field(row, "route_id")
        route_id = (
            active_route_tracker.strip(raw_route)
            if active_route_tracker is not None
            else raw_route
        )
        route_type = normalize_route_type(int(_require_field(row, "route_type")))
        short_name = _opt_str(row.get("route_short_name"))
        keep = (
            active_route_tracker.keep_route(raw_route, route_id, route_type, short_name)
            if active_route_tracker is not None
            else True
        )
        if tracker is not None and (p := tracker.normalizer.prefix_of(raw_route)) is not None:
            routes_by_prefix[p][route_id] = route_type
            aliases_by_prefix[p].append((route_id, short_name))
        if keep:
            routes[route_id] = route_type
            aliases.append((route_id, short_name))
    excluded_routes = manifest.excluded_route_ids(routes)
    selected: dict[str, ScheduledTrip] = {}
    excluded_trips: set[str] = set()
    trip_entries: list[tuple[str, str, str]] = []
    for row in _archive_rows(archive, "trips.txt"):
        raw_service = _require_field(row, "service_id")
        raw_trip = _require_field(row, "trip_id")
        raw_route = _require_field(row, "route_id")
        if tracker is not None:
            tracker.strip(raw_service)
            plain_trip = tracker.strip(raw_trip) if raw_trip else ""
            route = tracker.strip(raw_route)
            raw_shape = _opt_str(row.get("shape_id"))
            if raw_shape is not None:
                tracker.strip(raw_shape)
            if raw_trip:
                trip_entries.append((raw_trip, plain_trip, raw_service))
        else:
            plain_trip = raw_trip
            route = route_tracker.strip(raw_route) if route_tracker is not None else raw_route
        if route in excluded_routes:
            # Exclusion follows the route, whatever day the trip runs.
            if plain_trip:
                excluded_trips.add(plain_trip)
            continue
        if raw_service not in services:
            continue
        if not raw_trip or raw_trip in selected:
            raise ValueError("Invalid scheduled trip identity")
        direction = row.get("direction_id") or None
        headsign = (row.get("trip_headsign") or "").strip()
        selected[raw_trip] = (
            raw_service,
            plain_trip,
            route,
            None if direction is None else int(direction),
            sys.intern(headsign) if headsign else None,
        )
    has_frequency_trip = False
    for r in _archive_rows(archive, "frequencies.txt", optional=True):
        raw_freq_trip = _require_field(r, "trip_id")
        if tracker is not None:
            tracker.strip(raw_freq_trip)
        if raw_freq_trip in selected:
            has_frequency_trip = True
    if has_frequency_trip:
        raise ValueError("Trip templates do not identify single scheduled journeys")
    if route_tracker is not None:
        route_tracker.finish(LOGGER, provider_id=manifest.id)
    return (
        selected,
        MappingProxyType(routes),
        RouteIdentity.from_routes(aliases, route_prefix=route_prefix),
        frozenset(excluded_trips),
        trip_entries,
        dict(routes_by_prefix),
        dict(aliases_by_prefix),
    )


def _stop_rows_plain(
    archive: ZipFile,
    trips: dict[str, ScheduledTrip],
    *,
    tracker: PrefixMatchTracker | None = None,
) -> Iterator[tuple[str, int, str, int | None, int | None]]:
    members = [
        name for name in archive.namelist() if PurePosixPath(name).name.lower() == "stop_times.txt"
    ]
    if len(members) != 1:
        raise ValueError("Schedule stop times missing or duplicated")
    with TextIOWrapper(archive.open(members[0]), encoding="utf-8-sig", newline="") as f:
        rows = csv.reader(f, strict=True)
        header = next(rows, [])
        trip_id, seq, stop, arrival, departure = (
            header.index(col)
            for col in ("trip_id", "stop_sequence", "stop_id", "arrival_time", "departure_time")
        )
        for row in rows:
            if not row:
                continue
            raw_trip = row[trip_id]
            raw_stop = row[stop]
            if tracker is not None:
                tracker.strip(raw_trip)
                plain_stop = tracker.strip(raw_stop)
            else:
                plain_stop = raw_stop
            if (trip_info := trips.get(raw_trip)) is not None:
                yield (
                    trip_info[1],
                    int(row[seq]),
                    plain_stop,
                    _seconds(row[arrival]),
                    _seconds(row[departure]),
                )


def _stop_rows_scoped(
    archive: ZipFile,
    trips: dict[str, ScheduledTrip],
    *,
    tracker: PrefixMatchTracker,
) -> Iterator[tuple[str, str, int, str, int | None, int | None]]:
    members = [
        name for name in archive.namelist() if PurePosixPath(name).name.lower() == "stop_times.txt"
    ]
    if len(members) != 1:
        raise ValueError("Schedule stop times missing or duplicated")
    with TextIOWrapper(archive.open(members[0]), encoding="utf-8-sig", newline="") as f:
        rows = csv.reader(f, strict=True)
        header = next(rows, [])
        trip_id, seq, stop, arrival, departure = (
            header.index(col)
            for col in ("trip_id", "stop_sequence", "stop_id", "arrival_time", "departure_time")
        )
        for row in rows:
            if not row:
                continue
            raw_trip = row[trip_id]
            tracker.strip(raw_trip)
            plain_stop = tracker.strip(row[stop])
            if (trip_info := trips.get(raw_trip)) is not None:
                yield (
                    trip_info[0],
                    trip_info[1],
                    int(row[seq]),
                    plain_stop,
                    _seconds(row[arrival]),
                    _seconds(row[departure]),
                )


def _period_prefixes(
    day: date,
    active_services: set[str],
    calendar: Calendar,
    normalizer: ScheduleIdNormalizer,
) -> tuple[str, ...]:
    found = sorted({p for sid in active_services if (p := normalizer.prefix_of(sid)) is not None})
    if found:
        return tuple(found)
    spans: dict[str, tuple[date, date]] = {}
    for sid, start, end, weekdays in calendar.regular:
        if any(weekdays):
            prev = spans.get(sid)
            spans[sid] = (start, end) if prev is None else (min(prev[0], start), max(prev[1], end))
    for exc_day, entries in calendar.exceptions.items():
        for sid, added in entries.items():
            if added:
                prev = spans.get(sid)
                spans[sid] = (
                    (exc_day, exc_day)
                    if prev is None
                    else (min(prev[0], exc_day), max(prev[1], exc_day))
                )
    return nearest_period_prefixes(day, spans, normalizer)


def build_days(
    source: Path, target: Path, manifest: Declaration, days: list[date]
) -> dict[date, DaySchedule | None]:
    """Store the selected service days' stop calls in a compact indexed scratch file."""
    normalizer = ScheduleIdNormalizer.from_pattern(manifest.schedule_id_prefix_pattern)
    tracker = normalizer.tracker() if normalizer is not None else None
    with ZipFile(source) as archive:
        calendar, regular_rules, exception_rules = _read_calendar(archive, tracker=tracker)
        active = {day: calendar.on(day) for day in days}
        services = set().union(*(value for value in active.values() if value is not None))
        (
            trips,
            route_types,
            route_identity,
            excluded_trips,
            trip_entries,
            routes_by_prefix,
            aliases_by_prefix,
        ) = _selected_trips(archive, manifest, services, tracker=tracker)
        stop_ids_set: set[str] = set()
        stops_by_prefix: dict[str, set[str]] = defaultdict(set)
        if tracker is not None or manifest.realtime_scope == "static":
            for row in _archive_rows(archive, "stops.txt"):
                raw_stop = _require_field(row, "stop_id")
                if tracker is not None:
                    plain_stop = tracker.strip(raw_stop)
                    tracker.strip_optional(_opt_str(row.get("parent_station")))
                    tracker.keep_stop(
                        raw_stop,
                        plain_stop,
                        location_type=_opt_int(row.get("location_type")),
                        lat=_opt_float(row.get("stop_lat")),
                        lon=_opt_float(row.get("stop_lon")),
                    )
                    if (
                        manifest.realtime_scope == "static"
                        and (p := tracker.normalizer.prefix_of(raw_stop)) is not None
                    ):
                        stops_by_prefix[p].add(plain_stop)
                else:
                    plain_stop = raw_stop
                if manifest.realtime_scope == "static":
                    stop_ids_set.add(plain_stop)
        if tracker is not None:
            check_active_overlaps(
                regular_rules, exception_rules, trip_entries, tracker.normalizer
            )
        stop_ids = frozenset(stop_ids_set)
        multi_period = tracker is not None and len(tracker.prefixes) > 1
        with closing(sqlite3.connect(target)) as conn, conn:
            if multi_period:
                assert tracker is not None
                conn.execute(
                    "CREATE TABLE stops (service TEXT, trip TEXT, seq INTEGER, stop TEXT,"
                    " arrival INTEGER, departure INTEGER, PRIMARY KEY (trip, service, seq))"
                    " WITHOUT ROWID"
                )
                for batch in batched(_stop_rows_scoped(archive, trips, tracker=tracker), 4096):
                    conn.executemany("INSERT INTO stops VALUES (?, ?, ?, ?, ?, ?)", batch)
                scoped_ends = {
                    (service, trip): (first, last)
                    for service, trip, first, last in conn.execute(
                        """WITH seqs AS (
                            SELECT service, trip, min(seq) AS first, max(seq) AS last
                            FROM stops GROUP BY service, trip
                        )
                        SELECT seqs.service, seqs.trip, a.departure, b.arrival FROM seqs
                        JOIN stops a
                            ON (a.service, a.trip, a.seq) = (seqs.service, seqs.trip, seqs.first)
                        JOIN stops b
                            ON (b.service, b.trip, b.seq) = (seqs.service, seqs.trip, seqs.last)"""
                    )
                }
            else:
                conn.execute(
                    "CREATE TABLE stops (trip TEXT, seq INTEGER, stop TEXT, arrival INTEGER,"
                    " departure INTEGER, PRIMARY KEY (trip, seq)) WITHOUT ROWID"
                )
                for plain_batch in batched(_stop_rows_plain(archive, trips, tracker=tracker), 4096):
                    conn.executemany("INSERT INTO stops VALUES (?, ?, ?, ?, ?)", plain_batch)
                plain_ends = {
                    trip: (first, last)
                    for trip, first, last in conn.execute(
                        """WITH seqs AS (
                            SELECT trip, min(seq) AS first, max(seq) AS last
                            FROM stops GROUP BY trip
                        )
                        SELECT seqs.trip, a.departure, b.arrival FROM seqs
                        JOIN stops a ON (a.trip, a.seq) = (seqs.trip, seqs.first)
                        JOIN stops b ON (b.trip, b.seq) = (seqs.trip, seqs.last)"""
                    )
                }
    if tracker is not None:
        tracker.finish(LOGGER, provider_id=manifest.id)
    by_service: dict[str, list[TripSpan]] = defaultdict(list)
    skipped_unstopped = 0
    for raw_service, plain_trip, route, direction, headsign in trips.values():
        span = (
            scoped_ends.get((raw_service, plain_trip))
            if multi_period
            else plain_ends.get(plain_trip)
        )
        if span is None:
            skipped_unstopped += 1
            continue
        first, last = span
        if first is None or last is None or not first <= last <= MAX_SERVICE_SECONDS:
            raise ValueError("Unsupported or missing scheduled service span")
        by_service[raw_service].append(
            TripSpan(plain_trip, route, first, last, direction, headsign)
        )
    check_unstopped_trips(
        skipped=skipped_unstopped,
        total=len(trips),
        logger=LOGGER,
        error_factory=lambda: ValueError("Unsupported or missing scheduled service span"),
    )
    route_types_by_prefix = {
        prefix: MappingProxyType(table) for prefix, table in routes_by_prefix.items()
    }
    identity_by_prefix = {
        prefix: RouteIdentity.from_routes(items) for prefix, items in aliases_by_prefix.items()
    }
    frozen_stops_by_prefix = {
        prefix: frozenset(items) for prefix, items in stops_by_prefix.items()
    }

    def _day_schedule(day: date, value: set[str]) -> DaySchedule:
        day_route_types = route_types
        day_identity = route_identity
        day_stops = stop_ids
        if multi_period and normalizer is not None:
            prefixes = _period_prefixes(day, value, calendar, normalizer)
            if len(prefixes) == 1:
                period = prefixes[0]
                if period in route_types_by_prefix:
                    day_route_types = route_types_by_prefix[period]
                if period in identity_by_prefix:
                    day_identity = identity_by_prefix[period]
                if period in frozen_stops_by_prefix:
                    day_stops = frozen_stops_by_prefix[period]
        return DaySchedule(
            target,
            {trip.trip_id: trip for service in value for trip in by_service[service]},
            route_types=day_route_types,
            route_identity=day_identity,
            excluded_trips=excluded_trips,
            stop_ids=day_stops,
            active_services=frozenset(value) if multi_period else None,
        )

    return {
        day: None if value is None else _day_schedule(day, value)
        for day, value in active.items()
    }


class LiveTripSchedule:
    def __init__(
        self,
        manifest: Declaration,
        raw: BronzeStorage,
        prefix: str,
        executor: Executor,
        workspace: Path,
    ):
        self.manifest = manifest
        self.raw = raw
        self.prefix = prefix
        self.executor = executor
        self.workspace = workspace
        self.zone = ZoneInfo(manifest.timezone)
        self._cache: dict[tuple[str, date], DaySchedule | None] = {}
        self._pending: Future[dict[date, DaySchedule | None]] | None = None
        self._checked: datetime | None = None
        self._days: dict[date, DaySchedule | None] = {}
        self._spans: dict[str, tuple[date, date] | None] = {}
        self._loaded_for: date | None = None

    def _archive(self, edition: Edition) -> Path:
        path = self.workspace / f"{edition.sha256}.zip"
        if path.exists():
            return path
        if edition.parts:
            parts = [self._archive(part).read_bytes() for part in edition.parts]
            pending = path.with_name(f"{uuid4().hex}.merge")
            try:
                with pending.open("w+b") as output:
                    merge_schedule_archives(parts, output)
                pending.replace(path)
            finally:
                pending.unlink(missing_ok=True)
            return path
        digest = sha256()
        size = 0
        try:
            with self.raw.open_stream(edition.key) as stream, path.open("wb") as output:
                while chunk := stream.read(1024 * 1024):
                    size += len(chunk)
                    if size > MAX_ARCHIVE_BYTES:
                        raise ValueError("Oversized schedule archive")
                    digest.update(chunk)
                    output.write(chunk)
            if not digest.hexdigest().startswith(edition.sha256):
                raise ValueError("Unverified schedule edition")
        except BaseException:
            path.unlink(missing_ok=True)
            raise
        return path

    def _span(self, edition: Edition) -> tuple[date, date] | None:
        """The edition's calendar span; raises when its archive cannot be read."""
        if edition.sha256 not in self._spans:
            with ZipFile(self._archive(edition)) as archive:
                self._spans[edition.sha256] = _calendar(archive).coverage
        return self._spans[edition.sha256]

    def _load(self, today: date) -> dict[date, DaySchedule | None]:
        editions = discover_editions(self.raw, self.prefix, self.manifest)
        selections = {}
        build = defaultdict(list)
        for offset in DAY_OFFSETS:
            day = today + timedelta(days=offset)
            choice = choose_edition(
                editions,
                day,
                span_of=self._span,
                span_errors=SCHEDULE_ERRORS,
            )
            if choice is not None:
                effective, edition = choice.effective_date, choice.edition
                selections[day] = (effective, edition)
                if (edition.sha256, day) not in self._cache:
                    build[edition].append(day)
        for edition, dates in build.items():
            target = self.workspace / f"{uuid4().hex}.sqlite"
            try:
                built = build_days(self._archive(edition), target, self.manifest, dates)
            except SCHEDULE_ERRORS as error:
                target.unlink(missing_ok=True)
                LOGGER.warning("Live trip schedule edition unavailable (%s)", type(error).__name__)
            else:
                self._cache.update({(edition.sha256, day): result for day, result in built.items()})
        self._cache = {
            key: value
            for key, value in self._cache.items()
            if key[1] in selections and selections[key[1]][1].sha256 == key[0]
        }
        days = {}
        for day, (effective, edition) in selections.items():
            schedule = self._cache.get((edition.sha256, day))
            if schedule is not None:
                original = (edition.original_key or edition.key).rsplit("/", 1)[-1]
                stamp, separator, _ = original.partition("__")
                captured = (
                    datetime.strptime(stamp, "%Y%m%dT%H%M%S%fZ").replace(tzinfo=UTC)
                    if separator
                    else None
                )
                # This is the same ZIP already read and verified to build the index.
                size = (self.workspace / f"{edition.sha256}.zip").stat().st_size
                excluded = self.manifest.excluded_route_ids(schedule.route_types)
                routes_total = sum(
                    1 for route_id in schedule.route_types if route_id not in excluded
                )
                schedule = replace(
                    schedule,
                    evidence=ScheduleEvidence(
                        captured_at=captured.isoformat() if captured else None,
                        effective_date=effective.isoformat(),
                        bytes=size,
                        routes_total=routes_total,
                    ),
                )
            days[day] = schedule
        return days

    def close(self) -> None:
        for schedule in self._days.values():
            if schedule is not None:
                schedule.close()
        for schedule in self._cache.values():
            if schedule is not None:
                schedule.close()

    def _refresh_due(self, now: datetime, today: date) -> bool:
        if self._checked is None or today != self._checked.astimezone(self.zone).date():
            return True
        if now - self._checked < REFRESH:
            return False
        # Between rollovers the loaded editions still hold unless today has no schedule.
        covered = self._loaded_for == today and self._days.get(today) is not None
        return not covered or now.astimezone(self.zone).hour in ROLLOVER_HOURS

    def at(self, now: datetime, *, wait: bool = False) -> dict[date, DaySchedule | None]:
        today = now.astimezone(self.zone).date()
        if self._pending is None and self._refresh_due(now, today):
            self._checked = now
            self._loaded_for = today
            self._pending = self.executor.submit(self._load, today)
        if self._pending is not None and (wait or self._pending.done()):
            previous_days = self._days
            try:
                self._days = self._pending.result()
            except SCHEDULE_ERRORS as error:
                self._days = {}
                self._cache = {}
                LOGGER.warning("Live trip schedule unavailable (%s)", type(error).__name__)
            finally:
                self._pending = None
            keep = {day.path for day in self._days.values() if day is not None}
            for schedule in previous_days.values():
                if schedule is not None and schedule.path not in keep:
                    schedule.close()
            for path in self.workspace.glob("*.sqlite"):
                if path not in keep:
                    path.unlink(missing_ok=True)
            for path in self.workspace.glob("*.zip"):
                if not any(path.stem == digest for digest, _ in self._cache):
                    path.unlink(missing_ok=True)
        return self._days
