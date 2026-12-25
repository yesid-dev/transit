"""Build compact, checksum-pinned service-day schedules off the live loop."""

from __future__ import annotations

import csv
import logging
import sqlite3
import sys
import zlib
from collections import defaultdict
from collections.abc import Callable, Collection, Iterator, Mapping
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
from transit_ops.providers.schedule_ids import ScheduleIdNormalizer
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
type ScheduledTrip = tuple[str, str, int | None, str | None]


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
        if not result:
            return result
        try:
            conn = self._connection()
            for chunk in batched(sorted(result), _SQLITE_IN_CHUNK):
                placeholders = ",".join("?" for _ in chunk)
                rows = conn.execute(
                    f"SELECT trip, seq, stop, arrival, departure FROM stops "
                    f"WHERE trip IN ({placeholders}) ORDER BY trip, seq",
                    chunk,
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


def _calendar(
    archive: ZipFile, *, id_normalizer: Callable[[str], str] | None = None
) -> Calendar:
    norm = id_normalizer if id_normalizer is not None else (lambda value: value)
    regular: list[tuple[str, date, date, tuple[bool, ...]]] = []
    for row in _archive_rows(archive, "calendar.txt", optional=True):
        service_id = norm(_require_field(row, "service_id"))
        regular.append(
            (
                service_id,
                parse_gtfs_date(_require_field(row, "start_date"), field_name="start_date"),
                parse_gtfs_date(_require_field(row, "end_date"), field_name="end_date"),
                tuple(row[weekday] == "1" for weekday in WEEKDAYS),
            )
        )
    exceptions: dict[date, dict[str, bool]] = defaultdict(dict)
    for row in _archive_rows(archive, "calendar_dates.txt", optional=True):
        day = parse_gtfs_date(_require_field(row, "date"), field_name="date")
        exceptions[day][norm(_require_field(row, "service_id"))] = row["exception_type"] == "1"
    # A removal (exception_type 2) never extends the dates the calendar runs.
    added = [day for day, services in exceptions.items() if any(services.values())]
    starts = [row[1] for row in regular] + added
    ends = [row[2] for row in regular] + added
    coverage = (min(starts), max(ends)) if starts else None
    return Calendar(regular, dict(exceptions), coverage)


def _selected_trips(
    archive: ZipFile,
    manifest: Declaration,
    services: set[str],
    *,
    id_normalizer: Callable[[str], str] | None = None,
) -> tuple[dict[str, ScheduledTrip], Mapping[str, int], RouteIdentity, frozenset[str]]:
    norm = id_normalizer if id_normalizer is not None else (lambda value: value)
    route_prefix = ScheduleIdNormalizer.from_pattern(manifest.route_id_prefix_pattern)
    route_tracker = route_prefix.route_tracker() if route_prefix is not None else None
    route_norm = route_tracker.strip if route_tracker is not None else (lambda value: value)
    routes: dict[str, int] = {}
    aliases = []
    for row in _archive_rows(archive, "routes.txt"):
        raw_route = norm(_require_field(row, "route_id"))
        route_id = route_norm(raw_route)
        route_type = normalize_route_type(int(_require_field(row, "route_type")))
        if route_tracker is not None and not route_tracker.keep_route(
            raw_route, route_id, route_type
        ):
            continue
        routes[route_id] = route_type
        aliases.append((route_id, (row.get("route_short_name") or "").strip() or None))
    excluded_routes = manifest.excluded_route_ids(routes)
    selected = {}
    excluded_trips: set[str] = set()
    for row in _archive_rows(archive, "trips.txt"):
        service = norm(_require_field(row, "service_id"))
        raw_trip = _require_field(row, "trip_id")
        trip = norm(raw_trip) if raw_trip else ""
        route = route_norm(norm(_require_field(row, "route_id")))
        if route in excluded_routes:
            # Exclusion follows the route, whatever day the trip runs.
            if trip:
                excluded_trips.add(trip)
            continue
        if service not in services:
            continue
        if not trip or trip in selected:
            raise ValueError("Invalid scheduled trip identity")
        direction = row.get("direction_id") or None
        headsign = (row.get("trip_headsign") or "").strip()
        selected[trip] = (
            service,
            route,
            None if direction is None else int(direction),
            sys.intern(headsign) if headsign else None,
        )
    if any(
        norm(_require_field(r, "trip_id")) in selected
        for r in _archive_rows(archive, "frequencies.txt", optional=True)
    ):
        raise ValueError("Trip templates do not identify single scheduled journeys")
    if route_tracker is not None:
        route_tracker.finish(LOGGER, provider_id=manifest.id)
    return (
        selected,
        MappingProxyType(routes),
        RouteIdentity.from_routes(aliases, route_prefix=route_prefix),
        frozenset(excluded_trips),
    )


def _stop_rows(
    archive: ZipFile,
    trips: dict[str, ScheduledTrip],
    *,
    id_normalizer: Callable[[str], str] | None = None,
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
            row_trip = id_normalizer(row[trip_id]) if id_normalizer is not None else row[trip_id]
            if row_trip in trips:
                row_stop = id_normalizer(row[stop]) if id_normalizer is not None else row[stop]
                yield (
                    row_trip,
                    int(row[seq]),
                    row_stop,
                    _seconds(row[arrival]),
                    _seconds(row[departure]),
                )


def build_days(
    source: Path, target: Path, manifest: Declaration, days: list[date]
) -> dict[date, DaySchedule | None]:
    """Store the selected service days' stop calls in a compact indexed scratch file."""
    normalizer = ScheduleIdNormalizer.from_pattern(manifest.schedule_id_prefix_pattern)
    tracker = normalizer.tracker() if normalizer is not None else None
    id_normalizer = tracker.strip if tracker is not None else None
    with ZipFile(source) as archive:
        calendar = _calendar(archive, id_normalizer=id_normalizer)
        active = {day: calendar.on(day) for day in days}
        services = set().union(*(value for value in active.values() if value is not None))
        trips, route_types, route_identity, excluded_trips = _selected_trips(
            archive, manifest, services, id_normalizer=id_normalizer
        )
        norm = id_normalizer if id_normalizer is not None else (lambda value: value)
        stop_ids = (
            frozenset(
                norm(_require_field(row, "stop_id")) for row in _archive_rows(archive, "stops.txt")
            )
            if manifest.realtime_scope == "static"
            else frozenset()
        )
        with closing(sqlite3.connect(target)) as conn, conn:
            conn.execute(
                "CREATE TABLE stops (trip TEXT, seq INTEGER, stop TEXT, arrival INTEGER,"
                " departure INTEGER, PRIMARY KEY (trip, seq)) WITHOUT ROWID"
            )
            for batch in batched(_stop_rows(archive, trips, id_normalizer=id_normalizer), 4096):
                conn.executemany("INSERT INTO stops VALUES (?, ?, ?, ?, ?)", batch)
            ends = {
                trip: (first, last)
                for trip, first, last in conn.execute(
                    """WITH seqs AS (
                        SELECT trip, min(seq) AS first, max(seq) AS last FROM stops GROUP BY trip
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
    for trip, (service, route, direction, headsign) in trips.items():
        span = ends.get(trip)
        if span is None:
            skipped_unstopped += 1
            continue
        first, last = span
        if first is None or last is None or not first <= last <= MAX_SERVICE_SECONDS:
            raise ValueError("Unsupported or missing scheduled service span")
        by_service[service].append(TripSpan(trip, route, first, last, direction, headsign))
    check_unstopped_trips(
        skipped=skipped_unstopped,
        total=len(trips),
        logger=LOGGER,
        error_factory=lambda: ValueError("Unsupported or missing scheduled service span"),
    )
    return {
        day: None
        if value is None
        else DaySchedule(
            target,
            {trip.trip_id: trip for service in value for trip in by_service[service]},
            route_types=route_types,
            route_identity=route_identity,
            excluded_trips=excluded_trips,
            stop_ids=stop_ids,
        )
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
