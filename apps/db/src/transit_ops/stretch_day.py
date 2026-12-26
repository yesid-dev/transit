"""Build one day's stretch passes from a measured clean day and publish them.

The inputs are three files of the published clean day, checked against its receipt,
and the schedule ZIP the receipt pins (stops, trips and shapes only). The output
goes to its own prefix, ``stretch/v13/<provider>/<date>/``, create-only, with a
receipt written last, so the clean-day folders and the engine's mirror of them never
change. Data files carry their checksum in their names and the receipt lists
them under ``tables``: the receipt alone says what the day's data is.

Everything is staged in a temporary folder that is removed when the day is
published, so nothing stays on the builder's disk.
"""

import hashlib
import json
import logging
import math
import re
from array import array
from collections.abc import Callable, Iterator, Mapping
from dataclasses import asdict
from datetime import UTC, date, datetime
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile
from zoneinfo import ZoneInfo

from transit_ops.clean_day_output import version_key
from transit_ops.gtfs.static_gtfs import RowRejection, iter_member_rows
from transit_ops.ingestion.storage import BronzeStorage
from transit_ops.lake.objects import builder_git_commit, publish_version, put_create_only
from transit_ops.lake.parquet_codec import connect, stage_table_parquet
from transit_ops.providers.schedule_archive import shape_coordinates
from transit_ops.providers.schedule_ids import (
    CalendarException,
    CalendarRule,
    ScheduleIdNormalizer,
    active_services_on,
    check_active_overlaps,
    nearest_period_prefixes,
)
from transit_ops.stretch_passes import (
    STRETCH_PASSES,
    STRETCH_SUMMARY,
    STRETCH_VERSION,
    STRETCHES,
    PathStop,
    StretchDay,
    TripPath,
    VehicleInterval,
    build_stretch_day,
)

LOGGER = logging.getLogger(__name__)
SOURCE_FILES = ("vehicle_positions.parquet", "scheduled_stop_times.parquet", "trip_days.parquet")
_SUPPORTED_SOURCE_VERSIONS = frozenset(("12", "13", "14"))


class CleanDayNotMeasured(ValueError):
    """The clean-day receipt settles the day without measured tables."""


def stretch_key_prefix(provider: str, day: date) -> str:
    return f"stretch/v{STRETCH_VERSION}/{provider}/{day.isoformat()}"


def source_receipt(payload: bytes, provider: str, day: date) -> dict[str, object]:
    """The measured clean-day receipt (v12, v13 or v14), or CleanDayNotMeasured."""
    manifest = json.loads(payload)
    raw_version = manifest.get("cleaning_version") if isinstance(manifest, dict) else None
    version_ok = (
        isinstance(raw_version, str)
        and re.fullmatch(r"[0-9]+", raw_version) is not None
        and raw_version in _SUPPORTED_SOURCE_VERSIONS
    )
    if not isinstance(manifest, dict) or (
        manifest.get("provider"),
        manifest.get("service_date"),
    ) != (provider, day.isoformat()) or not version_ok:
        raise CleanDayNotMeasured("The clean-day receipt is not a measured v12/v13/v14 day")
    files = manifest.get("files")
    if "status" in manifest or not isinstance(files, dict):
        raise CleanDayNotMeasured("The clean day was settled without measured tables")
    if missing := [name for name in SOURCE_FILES if name not in files]:
        raise ValueError(f"The clean-day receipt lacks {', '.join(missing)}")
    if not isinstance(manifest.get("schedule_sha256"), str):
        raise ValueError("The clean-day receipt lacks its schedule checksum")
    return manifest


def fetch_clean_day(
    storage: BronzeStorage, prefix: str, provider: str, day: date, directory: Path
) -> bytes:
    """Copy the source files of a published clean day, checked against its receipt."""
    base = f"{prefix}{version_key(provider, day)}"
    payload = storage.read_bytes(f"{base}/manifest.json")
    files = source_receipt(payload, provider, day)["files"]
    assert isinstance(files, dict)
    for name in SOURCE_FILES:
        data = storage.read_bytes(f"{base}/{name}")
        entry = files[name]
        if (hashlib.sha256(data).hexdigest(), len(data)) != (
            entry.get("sha256"),
            entry.get("byte_size"),
        ):
            raise ValueError(f"Clean-day file differs from its receipt: {base}/{name}")
        (directory / name).write_bytes(data)
    (directory / "manifest.json").write_bytes(payload)
    return payload


def _member(
    archive: ZipFile,
    member: str,
    provider: str,
    *,
    id_normalizer: Callable[[str], str] | None = None,
) -> Iterator[dict[str, object]]:
    for row in iter_member_rows(
        archive,
        member,
        provider_id=provider,
        dataset_version_id=0,
        id_normalizer=id_normalizer,
    ):
        if isinstance(row, RowRejection):
            raise ValueError(f"Schedule {member} row {row.row_number}: {row.reason}")
        yield row


_EMPTY_SHAPE: tuple[tuple[float, float], ...] = ()


class _DayPaths(Mapping[str, TripPath]):
    """Compact scheduled trip paths backed by flat stop-sequence and stop-index arrays.

    Materialises ``TripPath`` and its ``PathStop`` list for one trip at a time on
    lookup instead of holding millions of ``PathStop`` tuples simultaneously.
    """

    __slots__ = (
        "_trip_meta",
        "_shape_of",
        "_shapes",
        "_kinds",
        "_stop_ids",
        "_stop_lats",
        "_stop_lons",
        "_sequences",
        "_stop_indices",
    )

    def __init__(
        self,
        *,
        trip_meta: dict[str, tuple[int, int, str | None, int | None]],
        shape_of: dict[str, tuple[str, str]],
        shapes: dict[str, list[tuple[float, float]]],
        kinds: dict[str, int],
        stop_ids: tuple[str, ...],
        stop_lats: array[float],
        stop_lons: array[float],
        sequences: array[int],
        stop_indices: array[int],
    ) -> None:
        self._trip_meta = trip_meta
        self._shape_of = shape_of
        self._shapes = shapes
        self._kinds = kinds
        self._stop_ids = stop_ids
        self._stop_lats = stop_lats
        self._stop_lons = stop_lons
        self._sequences = sequences
        self._stop_indices = stop_indices

    def __contains__(self, key: object) -> bool:
        return key in self._trip_meta

    def __len__(self) -> int:
        return len(self._trip_meta)

    def __iter__(self) -> Iterator[str]:
        return iter(self._trip_meta)

    def __getitem__(self, trip_id: str) -> TripPath:
        start, end, route_id, direction_id = self._trip_meta[trip_id]
        plain_shape_id, raw_shape_id = self._shape_of.get(trip_id, ("", ""))
        stop_ids = self._stop_ids
        stop_lats = self._stop_lats
        stop_lons = self._stop_lons
        sequences = self._sequences
        stop_indices = self._stop_indices
        ordered = [
            PathStop(
                sequences[i],
                stop_ids[sidx],
                None if math.isnan(lat) else lat,
                None if math.isnan(lon) else lon,
            )
            for i in range(start, end)
            for sidx in (stop_indices[i],)
            for lat, lon in ((stop_lats[sidx], stop_lons[sidx]),)
        ]
        return TripPath(
            route_id,
            direction_id,
            plain_shape_id,
            self._shapes.get(raw_shape_id, _EMPTY_SHAPE),
            ordered,
            self._kinds.get(trip_id),
        )


_WEEKDAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")


def day_paths(
    clean_dir: Path,
    archive: bytes,
    provider: str,
    temp_dir: Path,
    *,
    schedule_id_prefix_pattern: str | None = None,
    day: date | None = None,
) -> Mapping[str, TripPath]:
    """The day's scheduled trips with their shapes, ordered stops and vehicle type."""
    stop_ids: list[str] = []
    stop_index: dict[str, int] = {}
    route_intern: dict[str, str] = {}
    sequences: array[int] = array("q")
    stop_indices: array[int] = array("I")
    trip_meta: dict[str, tuple[int, int, str | None, int | None]] = {}

    with connect(temp_dir) as connection:
        kinds: dict[str, int] = {
            str(trip_id): int(route_type)
            for trip_id, route_type in connection.execute(
                """SELECT trip_id, route_type FROM read_parquet(?, hive_partitioning = false)
                WHERE route_type IS NOT NULL""",
                [str(clean_dir / "trip_days.parquet")],
            ).fetchall()
        }
        cursor = connection.execute(
            """SELECT trip_id, route_id, direction_id, stop_sequence, stop_id
            FROM read_parquet(?, hive_partitioning = false)
            ORDER BY trip_id, stop_sequence""",
            [str(clean_dir / "scheduled_stop_times.parquet")],
        )
        current_trip: str | None = None
        current_start = 0
        current_route: str | None = None
        current_dir: int | None = None
        pos = 0
        while rows := cursor.fetchmany(50_000):
            for trip_id, route_id, direction_id, sequence, stop_id in rows:
                trip_s = str(trip_id)
                if trip_s != current_trip:
                    if current_trip is not None:
                        trip_meta[current_trip] = (
                            current_start,
                            pos,
                            current_route,
                            current_dir,
                        )
                    current_trip = trip_s
                    current_start = pos
                stop_s = str(stop_id)
                sidx = stop_index.get(stop_s)
                if sidx is None:
                    sidx = len(stop_ids)
                    stop_index[stop_s] = sidx
                    stop_ids.append(stop_s)
                sequences.append(int(sequence))
                stop_indices.append(sidx)
                current_route = (
                    route_intern.setdefault(route_id, route_id)
                    if isinstance(route_id, str)
                    else None
                )
                current_dir = direction_id if isinstance(direction_id, int) else None
                pos += 1
        if current_trip is not None:
            trip_meta[current_trip] = (current_start, pos, current_route, current_dir)

    if day is None:
        manifest_path = clean_dir / "manifest.json"
        if manifest_path.is_file():
            raw_date = json.loads(manifest_path.read_bytes()).get("service_date")
            if isinstance(raw_date, str):
                day = date.fromisoformat(raw_date)
    stop_lats = array("d", [math.nan]) * len(stop_ids)
    stop_lons = array("d", [math.nan]) * len(stop_ids)
    normalizer = ScheduleIdNormalizer.from_pattern(schedule_id_prefix_pattern)
    tracker = normalizer.tracker() if normalizer is not None else None
    with ZipFile(BytesIO(archive)) as zipped:
        shape_intern: dict[str, str] = {}
        shape_of: dict[str, tuple[str, str]] = {}
        active_services: set[str] | None = None
        if tracker is not None:
            assert normalizer is not None
            regular_rules: list[CalendarRule] = []
            for row in _member(zipped, "calendar.txt", provider):
                raw_sid = str(row["service_id"])
                tracker.strip(raw_sid)
                start_d = row["start_date"]
                end_d = row["end_date"]
                assert isinstance(start_d, date) and isinstance(end_d, date)
                wds = tuple(bool(row[wd]) for wd in _WEEKDAYS)
                assert len(wds) == 7
                regular_rules.append(CalendarRule(raw_sid, start_d, end_d, wds))
            exception_rules: list[CalendarException] = []
            for row in _member(zipped, "calendar_dates.txt", provider):
                raw_sid = str(row["service_id"])
                tracker.strip(raw_sid)
                exc_d = row["service_date"]
                exc_type = row["exception_type"]
                assert isinstance(exc_d, date)
                if exc_type in (1, 2):
                    exception_rules.append(CalendarException(raw_sid, exc_d, exc_type == 1))
            active_prefixes: set[str] = set()
            if day is not None and (regular_rules or exception_rules):
                active_services = active_services_on(day, regular_rules, exception_rules)
                active_prefixes = {
                    p for sid in active_services if (p := normalizer.prefix_of(sid)) is not None
                }
                if not active_prefixes:
                    spans: dict[str, tuple[date, date]] = {}
                    for rule in regular_rules:
                        if any(rule.weekdays):
                            prev = spans.get(rule.service_id)
                            spans[rule.service_id] = (
                                (rule.start_date, rule.end_date)
                                if prev is None
                                else (min(prev[0], rule.start_date), max(prev[1], rule.end_date))
                            )
                    for exc in exception_rules:
                        if exc.added:
                            prev = spans.get(exc.service_id)
                            d = exc.service_date
                            spans[exc.service_id] = (
                                (d, d) if prev is None else (min(prev[0], d), max(prev[1], d))
                            )
                    active_prefixes = set(nearest_period_prefixes(day, spans, normalizer))
            for row in _member(zipped, "routes.txt", provider):
                raw_rid = str(row["route_id"])
                plain_rid = tracker.strip(raw_rid)
                short = row.get("route_short_name")
                tracker.keep_route(
                    raw_rid,
                    plain_rid,
                    row["route_type"],
                    short if isinstance(short, str) else None,
                )
            trip_entries: list[tuple[str, str, str]] = []
            for row in _member(zipped, "trips.txt", provider):
                raw_trip = str(row["trip_id"])
                plain_trip = tracker.strip(raw_trip)
                tracker.strip(str(row["route_id"]))
                raw_sid = str(row["service_id"])
                tracker.strip(raw_sid)
                raw_shape = row.get("shape_id")
                plain_shape = tracker.strip(str(raw_shape)) if raw_shape else None
                trip_entries.append((raw_trip, plain_trip, raw_sid))
                if not raw_shape or plain_shape is None:
                    continue
                if active_services is not None and raw_sid not in active_services:
                    continue
                if plain_trip in trip_meta:
                    raw_s = shape_intern.setdefault(str(raw_shape), str(raw_shape))
                    plain_s = shape_intern.setdefault(plain_shape, plain_shape)
                    shape_of[plain_trip] = (plain_s, raw_s)
            check_active_overlaps(
                regular_rules, exception_rules, trip_entries, tracker.normalizer
            )
            for row in _member(zipped, "stops.txt", provider):
                raw_stop = str(row["stop_id"])
                plain_stop = tracker.strip(raw_stop)
                raw_parent = row.get("parent_station")
                if isinstance(raw_parent, str):
                    tracker.strip(raw_parent)
                loc = row.get("location_type")
                lat, lon = row["stop_lat"], row["stop_lon"]
                kept = tracker.keep_stop(
                    raw_stop,
                    plain_stop,
                    location_type=loc if isinstance(loc, int) else None,
                    lat=lat if isinstance(lat, float) else None,
                    lon=lon if isinstance(lon, float) else None,
                )
                if (sidx := stop_index.get(plain_stop)) is not None and (
                    normalizer.prefix_of(raw_stop) in active_prefixes or kept
                ):
                    stop_lats[sidx] = lat if isinstance(lat, float) else math.nan
                    stop_lons[sidx] = lon if isinstance(lon, float) else math.nan
            selected_raw_shapes = {raw_s for _, raw_s in shape_of.values()}
            shapes = shape_coordinates(
                zipped,
                provider,
                0,
                selected_raw_shapes,
                id_normalizer=lambda raw: (tracker.strip(raw), raw)[1],
            )
        else:
            for row in _member(zipped, "trips.txt", provider):
                shape_val = row.get("shape_id")
                if not shape_val:
                    continue
                trip_s = str(row["trip_id"])
                if trip_s in trip_meta:
                    shape_s = shape_intern.setdefault(str(shape_val), str(shape_val))
                    shape_of[trip_s] = (shape_s, shape_s)
            for row in _member(zipped, "stops.txt", provider):
                sidx = stop_index.get(str(row["stop_id"]))
                if sidx is not None:
                    lat, lon = row["stop_lat"], row["stop_lon"]
                    stop_lats[sidx] = lat if isinstance(lat, float) else math.nan
                    stop_lons[sidx] = lon if isinstance(lon, float) else math.nan
            shapes = shape_coordinates(
                zipped, provider, 0, {raw_s for _, raw_s in shape_of.values()}
            )
    if tracker is not None:
        tracker.finish(LOGGER, provider_id=provider)

    return _DayPaths(
        trip_meta=trip_meta,
        shape_of=shape_of,
        shapes=shapes,
        kinds=kinds,
        stop_ids=tuple(stop_ids),
        stop_lats=stop_lats,
        stop_lons=stop_lons,
        sequences=sequences,
        stop_indices=stop_indices,
    )


_INTERVAL_SQL = """
    SELECT trip_id, vehicle_id, epoch(observed_at_utc), epoch(captured_at_utc),
        epoch(last_seen_at_utc), readings, latitude, longitude
    FROM read_parquet(?, hive_partitioning = false)
    WHERE service_date = ? AND trip_id IS NOT NULL
        AND latitude IS NOT NULL AND longitude IS NOT NULL
    ORDER BY trip_id, vehicle_id, observed_at_utc, captured_at_utc
"""


def intervals_from_parquet(path: Path, day: date, temp_dir: Path) -> Iterator[VehicleInterval]:
    with connect(temp_dir) as connection:
        cursor = connection.execute(_INTERVAL_SQL, [str(path), day])
        while rows := cursor.fetchmany(50_000):
            for row in rows:
                yield VehicleInterval(*row)


def build_from_clean_dir(
    provider: str,
    day: date,
    clean_dir: Path,
    archive: bytes,
    temp_dir: Path,
    *,
    schedule_id_prefix_pattern: str | None = None,
) -> StretchDay:
    """Stretch passes for one day from a local copy of its v13 files."""
    receipt = source_receipt((clean_dir / "manifest.json").read_bytes(), provider, day)
    if hashlib.sha256(archive).hexdigest() != receipt["schedule_sha256"]:
        raise ValueError("Schedule ZIP differs from the clean day's pinned edition")
    paths = day_paths(
        clean_dir,
        archive,
        provider,
        temp_dir,
        schedule_id_prefix_pattern=schedule_id_prefix_pattern,
        day=day,
    )
    intervals = intervals_from_parquet(clean_dir / "vehicle_positions.parquet", day, temp_dir)
    return build_stretch_day(provider, day, paths, intervals)


def stage_stretch_day(
    day: StretchDay, source_manifest: bytes, zone: ZoneInfo, temporary: Path
) -> tuple[Path, dict[str, dict[str, int | str]]]:
    """Write the three tables and the receipt into a staging folder."""
    source = source_receipt(source_manifest, day.provider, day.date)
    metadata = {
        "cleaning_version": STRETCH_VERSION,
        "provider": day.provider,
        "service_date": day.date.isoformat(),
        "schedule_sha256": str(source["schedule_sha256"]),
    }
    staged = temporary / "version"
    staged.mkdir()
    written = {
        "stretches": stage_table_parquet(
            "stretches",
            STRETCHES,
            day.stretch_rows(),
            staged,
            temporary,
            metadata,
            content_named=True,
        ),
        "stretch_passes": stage_table_parquet(
            "stretch_passes",
            STRETCH_PASSES,
            day.iter_pass_rows(),
            staged,
            temporary,
            metadata,
            content_named=True,
        ),
        "stretch_summary": stage_table_parquet(
            "stretch_summary",
            STRETCH_SUMMARY,
            day.iter_summary_rows(zone),
            staged,
            temporary,
            metadata,
            content_named=True,
        ),
    }
    files: dict[str, dict[str, int | str]] = {
        window.path.name: {
            "sha256": window.sha256,
            "byte_size": window.byte_size,
            "rows": window.rows,
        }
        for window in written.values()
    }
    tables = {table: window.path.name for table, window in written.items()}
    receipt = {
        **metadata,
        "source_cleaning_version": str(source["cleaning_version"]),
        "source_manifest_sha256": hashlib.sha256(source_manifest).hexdigest(),
        "tables": tables,
        "files": files,
        "facts": asdict(day.facts),
        "built_at_utc": datetime.now(UTC).isoformat(),
        "builder_git_commit": builder_git_commit(),
    }
    (staged / "manifest.json").write_text(json.dumps(receipt, sort_keys=True) + "\n", "utf-8")
    return staged, files


def publish_stretch_day(
    day: StretchDay,
    source_manifest: bytes,
    zone: ZoneInfo,
    storage: BronzeStorage,
    prefix: str,
) -> dict[str, dict[str, int | str]]:
    """Publish create-only with server-verified SHA-256, writing the receipt last."""
    directory = f"{prefix}{stretch_key_prefix(day.provider, day.date)}"
    with TemporaryDirectory(prefix="stretch-day-") as temporary:
        staged, files = stage_stretch_day(day, source_manifest, zone, Path(temporary))
        publish_version(
            storage,
            directory,
            [
                (name, staged / name, (str(entry["sha256"]), int(entry["byte_size"])))
                for name, entry in files.items()
            ],
            staged / "manifest.json",
            put=put_create_only,
        )
    return files
