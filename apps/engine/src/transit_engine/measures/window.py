"""Shared DuckDB read window, batching, caching and SQL cut helpers."""

from __future__ import annotations

import json
from collections import OrderedDict
from collections.abc import Callable, Iterable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context
from dataclasses import dataclass, field, replace
from datetime import date
from hashlib import sha256
from itertools import batched
from pathlib import Path
from threading import Lock
from time import perf_counter
from typing import TYPE_CHECKING, Any

import duckdb

from transit_engine.cancellation import check_query, track_connection
from transit_engine.capture import set_poll_age_limits
from transit_engine.cities import public_declaration
from transit_engine.clean_manifest import (
    ALERTS,
    FEED_POLLS,
    PREDICTION_SAMPLES,
    SCHEDULED_STOP_TIMES,
    SEGMENT_RUNS,
    STOP_EVENTS,
    TRIP_DAYS,
    VEHICLE_POSITIONS,
)

if TYPE_CHECKING:
    from transit_engine.coverage import DayCoverageSummary
from transit_engine.measures.model import (
    ALERT_COUNTS_ID,
    CLEAR_RUN_ID,
    CORRIDORS_ID,
    CROWDING_ID,
    DEPARTURE_SECONDS,
    PARTIAL,
    PUNCTUALITY_ID,
    SCORECARD,
    SERVICE_DELIVERED_ID,
    SERVICE_OFFERED_ID,
    TRIP_END_NOT_OBSERVABLE,
    VEHICLE_COMPLETION_IDS,
    VEHICLES_ID,
    WAITING_ID,
    Batch,
    EntityKey,
    EntityKind,
    Family,
    Measure,
    NetworkCorridorsUnavailable,
    Question,
    Text,
)
from transit_engine.measures.model import DAYS_PER_QUERY_BATCH as DAYS_PER_QUERY_BATCH
from transit_engine.series import SeriesGroup, day_type_matches, series_sql
from transit_engine.store import CheckedDay, Store

type DayProbeCache = dict[tuple[date, int], tuple[bytes | None, set[str] | None]]

_PARQUET_SCHEMA_CACHE: OrderedDict[tuple[str, int, int] | str, frozenset[str]] = OrderedDict()
_PARQUET_SCHEMA_LOCK = Lock()
_MAX_SCHEMA_CACHE = 4096


def hour_range_sql(hour_sql: str, hours: tuple[int, int]) -> tuple[str, list[object]]:
    start, end = hours
    joiner = "AND" if start < end else "OR"
    return f"(({hour_sql}) >= ? {joiner} ({hour_sql}) < ?)", [start, end]


def hour_in_range(hour: int, hours: tuple[int, int]) -> bool:
    start, end = hours
    return start <= hour < end if start < end else (hour >= start or hour < end)


def cuts(
    question: Question,
    hour_sql: str | None,
    *,
    departure_sql: str = DEPARTURE_SECONDS,
    stop_sql: str | None = "stop_id",
) -> tuple[str, list[object]]:
    filters = []
    parameters: list[object] = []
    for name, value in question.cuts().items():
        if name == "lines":
            filters.append("route_id = ANY(?)")
            parameters.append(list(value) if isinstance(value, tuple) else value)
            continue
        expression = {
            "line": "route_id",
            "direction": "direction_id",
            "stop": stop_sql,
            "departure": departure_sql,
            "hour": hour_sql,
            "from_stop": "from_stop",
            "to_stop": "to_stop",
        }.get(name)
        if expression is not None:
            filters.append(f"({expression}) = ?")
            if name == "departure":
                hour, minute, second = map(int, str(value).split(":"))
                parameters.append(hour * 3600 + minute * 60 + second)
            else:
                parameters.append(value)
    hours = question.layer_hours() if question.map_view else question.hour_range()
    if hour_sql is not None and hours is not None:
        clause, bounds = hour_range_sql(hour_sql, hours)
        filters.append(clause)
        parameters.extend(bounds)
    return " AND ".join(filters) or "true", parameters


def route_type_clause(
    route_type: int | None, version: str, *, alias: str = ""
) -> tuple[str, list[object]]:
    if route_type is None:
        return "", []
    if int(version) < 6:
        return "AND false", []
    prefix = f"{alias}." if alias else ""
    return f"AND {prefix}route_type = ?", [route_type]


def trip_type_cut(
    question: Question, version: str, paths: dict[str, list[str]], *, alias: str = "s"
) -> tuple[str, list[object]]:
    clause, params = route_type_clause(question.route_type, version, alias="t")
    if not clause or not params:
        return clause, params
    return f"""
        AND EXISTS (
            SELECT 1 FROM read_parquet(?, hive_partitioning = false) t
            WHERE t.provider = {alias}.provider
                AND t.cleaning_version = {alias}.cleaning_version
                AND t.service_date = {alias}.service_date AND t.trip_id = {alias}.trip_id
                {clause}
        )
    """, [paths[TRIP_DAYS], *params]


def entity_sql(
    group: EntityKind | None, series: SeriesGroup | None = None, hour: str = "NULL"
) -> str:
    if series == "departure":
        return f"row(direction_id, ({DEPARTURE_SECONDS})::BIGINT)"
    if series:
        return series_sql(series, hour)
    return {
        None: "row(NULL::VARCHAR)",
        "line": "row(route_id)",
        "stop": "row(stop_id)",
        "departure": f"row(route_id, direction_id, ({DEPARTURE_SECONDS})::BIGINT)",
        "segment": series_sql("segment", hour),
    }[group]


def grouped_batches(
    rows: list[tuple[Any, ...]], counters: Iterable[str], sample: str, grouped: bool
) -> dict[EntityKey, Batch]:
    groups: dict[EntityKey, Batch] = {}
    for key, edge, routes, *values in rows:
        entity = tuple(key) if grouped else ()
        result = groups.get(entity)
        if result is None:
            result = groups[entity] = Batch()
        bucket = dict(zip(counters, values, strict=True))
        for name in ("observed_trips", "observed_service_dates"):
            if name in bucket:
                result.counts[name] = max(result.counts[name], bucket.pop(name))
        result.counts.update(bucket)
        if edge is not None:
            result.histogram[edge] = bucket[sample]
        if routes:
            result.scheduled_routes.update(routes)
    return groups


def packed_batches(
    rows: list[tuple[Any, ...]], counters: Iterable[str], grouped: bool
) -> dict[EntityKey, Batch]:
    names = tuple(counters)
    groups: dict[EntityKey, Batch] = {}
    for key, edges, counts, routes, *values in rows:
        entity = tuple(key) if grouped else ()
        result = groups.get(entity)
        if result is None:
            result = groups[entity] = Batch()
        result.counts.update(dict(zip(names, values, strict=True)))
        if edges:
            histogram = result.histogram
            for edge, count in zip(edges, counts, strict=True):
                histogram[edge] += count
        if routes:
            result.scheduled_routes.update(routes)
    return groups


def _schema_key(path: str) -> tuple[str, int, int] | str:
    if path.startswith("s3://"):
        return path
    info = Path(path).stat()
    return (path, info.st_mtime_ns, info.st_size)


def _normalize_schema_path(path: str) -> str:
    return path if path.startswith("s3://") else Path(path).as_posix()


def parquet_has_column(
    conn: duckdb.DuckDBPyConnection, paths: list[str], column: str
) -> bool:
    if not paths:
        return False
    missing: list[tuple[str, str, tuple[str, int, int] | str]] = []
    with _PARQUET_SCHEMA_LOCK:
        for path in paths:
            key = _schema_key(path)
            cols = _PARQUET_SCHEMA_CACHE.get(key)
            if cols is None:
                missing.append((path, _normalize_schema_path(path), key))
            else:
                _PARQUET_SCHEMA_CACHE.move_to_end(key)
                if column in cols:
                    return True
    if not missing:
        return False
    by_file: dict[str, set[str]] = {normalized: set() for _, normalized, _ in missing}
    for file_name, name in conn.execute(
        "SELECT file_name, name FROM parquet_schema(?)",
        [[path for path, _, _ in missing]],
    ).fetchall():
        normalized = _normalize_schema_path(file_name)
        if normalized in by_file:
            by_file[normalized].add(name)
    found = False
    with _PARQUET_SCHEMA_LOCK:
        for _, normalized, key in missing:
            cols = frozenset(by_file[normalized])
            _PARQUET_SCHEMA_CACHE[key] = cols
            _PARQUET_SCHEMA_CACHE.move_to_end(key)
            if column in cols:
                found = True
        while len(_PARQUET_SCHEMA_CACHE) > _MAX_SCHEMA_CACHE:
            _PARQUET_SCHEMA_CACHE.popitem(last=False)
    return found


@dataclass
class ReadWindow:
    paths: dict[str, list[str]]
    measured: list[str] = field(default_factory=list)
    missing: list[str] = field(default_factory=list)
    pending: list[str] = field(default_factory=list)
    unmeasured_reasons: dict[str, str] = field(default_factory=dict)
    included: list[str] = field(default_factory=list)
    missing_in_cut: bool = False
    not_tracked: list[str] = field(default_factory=list)
    not_tracked_reasons: dict[str, str] = field(default_factory=dict)
    batch_days: int | None = None
    versions: dict[str, int] = field(default_factory=dict)
    source_dates: dict[str, str] = field(default_factory=dict)
    partial_receipts: dict[str, str] = field(default_factory=dict)
    day_manifests: dict[str, dict[str, Any]] = field(default_factory=dict)
    day_receipt_shas: dict[str, str] = field(default_factory=dict)
    days_excluded_low_coverage: list[str] = field(default_factory=list)
    day_coverage: dict[str, DayCoverageSummary] = field(default_factory=dict)

    @property
    def no_days_measured(self) -> bool:
        return (
            not self.measured
            or (self.missing_in_cut and not self.included)
            or (bool(self.days_excluded_low_coverage) and not self.included)
        )

    @property
    def coverage_note(self) -> dict[str, str] | None:
        if (
            self.not_tracked
            and VEHICLE_POSITIONS in self.paths
            and (len(self.not_tracked) < len(self.included))
        ):
            return Text(
                "Days without vehicle tracking are excluded.",
                "Les jours sans suivi des véhicules sont exclus.",
            )._asdict()
        if ALERTS in self.paths and self.measured and (self.missing or self.not_tracked):
            return Text(
                "The record of notices is missing for some dates. Published periods can still "
                "cover those dates.",
                "Le bilan des avis manque pour certaines dates. Les périodes publiées "
                "peuvent quand même couvrir ces dates.",
            )._asdict()
        return (
            PARTIAL._asdict()
            if self.measured and (self.missing or self.days_excluded_low_coverage)
            else None
        )

    def batches(self, *, days: int | None = None) -> Iterator[dict[str, list[str]]]:
        size = self.batch_days or days or DAYS_PER_QUERY_BATCH
        days_read = len(next(iter(self.paths.values())))
        for offset in range(0, days_read, size):
            check_query()
            yield {table: files[offset : offset + size] for table, files in self.paths.items()}

    def evidence(
        self,
        store: Store,
        question: Question,
        family: Family,
        started: float,
        *,
        clock: Callable[[], float] = perf_counter,
    ) -> dict[str, Any]:
        untracked = set(self.not_tracked) if family.id == VEHICLES_ID else set()
        included = self.measured if family.id == ALERT_COUNTS_ID else [
            day for day in self.included if day not in untracked
        ]
        latest = max((self.source_dates.get(day, "") for day in included), default="")
        return {
            "city": question.city,
            "start_date": question.start.isoformat(),
            "end_date": question.end.isoformat(),
            "cuts": question.cuts(),
            "days_measured": [day for day in self.measured if day not in untracked],
            "days_not_measured": self.missing,
            "days_not_measured_reasons": self.unmeasured_reasons,
            "days_pending": self.pending,
            "days_included": included,
            **(
                {"days_excluded_low_coverage": self.days_excluded_low_coverage}
                if self.days_excluded_low_coverage
                else {}
            ),
            **({"source_date": latest} if latest else {}),
            "cleaning_versions": [store.cleaning_version] if self.included else [],
            "method_version": family.method_version,
            "query_ms": (clock() - started) * 1000,
            **(
                {"days_not_tracked": self.not_tracked, "days_alerts_tracked": self.measured}
                if family.id == ALERT_COUNTS_ID
                else {}
            ),
            **({"days_not_tracked": self.not_tracked} if family.id == VEHICLES_ID else {}),
            **(
                {"days_not_tracked_reasons": self.not_tracked_reasons}
                if question.measure in VEHICLE_COMPLETION_IDS
                else {}
            ),
        }

    def record_vehicle_tracking(
        self, family: Family, offset: int, result: dict[EntityKey, Batch]
    ) -> None:
        if family.id == VEHICLES_ID and (None,) in result:
            day = self.included[offset]
            if day not in self.not_tracked_reasons:
                self.not_tracked.append(day)


def partial_scope(question: Question, family: Family) -> bool:
    if question.layer_map:
        return True
    cuts_map = question.cuts()
    if family.id == SERVICE_DELIVERED_ID:
        return cuts_map.keys() == {"stop"} and question.group in {None, "day"}
    if family.id == VEHICLES_ID:
        return (
            (question.measure == "vehicle_days_in_service" and question.group == "vehicle"
             and not cuts_map)
            or (question.vehicle is not None and cuts_map.keys() == {"vehicle"}
                and question.group in {None, "day"})
        )
    if family.id in {CROWDING_ID, WAITING_ID}:
        # The network, or one line (in one direction), as the line page asks it.
        return question.group is None and cuts_map.keys() <= {"line", "direction"}
    return not cuts_map and question.group is None and (
        question.measure in {"vehicle_field_completeness", "vehicles_without_trip"}
    )


def daily_partial[T](
    store: Store,
    window: ReadWindow,
    family: Family,
    question: Question,
    day: str,
    measure: str,
    compute: Callable[[], T],
) -> T:
    if store.partial_results is None or day not in window.partial_receipts:
        return compute()
    key: tuple[str | None, ...] = (
        "daily_partial_v1", question.city, day, str(window.versions[day]), family.id,
        family.method_version, measure, question.group, question.vehicle, question.stop,
        window.partial_receipts[day],
    )
    cuts_map = question.cuts()
    # A line or direction cut, or a map layer's cuts, changes what the day holds.
    if question.layer_map or cuts_map:
        key += (json.dumps(cuts_map, sort_keys=True),)
    return store.partial_results.read_or_compute(key, compute)


def read_window(
    conn: duckdb.DuckDBPyConnection,
    store: Store,
    question: Question,
    family: Family,
    selected: tuple[Measure, ...],
    group: EntityKind | None = None,
    *,
    extra_tables: tuple[str, ...] = (),
    receipts: dict[str, bytes] | None = None,
    manifests: dict[str, dict[str, Any]] | None = None,
    probe_cache: DayProbeCache | None = None,
    batch_days: int | None = None,
) -> ReadWindow:
    tables = tuple(
        dict.fromkeys(
            (*family.tables, *(table for m in selected for table in m.extra_tables), *extra_tables)
        )
    )
    preferred_tables: tuple[str, ...] = ()
    if (
        family.id == PUNCTUALITY_ID
        and question.group == "stop"
        and store.cleaning_version >= 4
        and SCHEDULED_STOP_TIMES not in tables
    ):
        tables += (SCHEDULED_STOP_TIMES,)
    if family.id == CLEAR_RUN_ID and question.route_type is not None:
        tables += (TRIP_DAYS,)
    if family.id == SERVICE_OFFERED_ID and question.route_type is not None:
        tables += (TRIP_DAYS,)
    if family.id == CORRIDORS_ID:
        preferred_tables = (SEGMENT_RUNS, FEED_POLLS)
        if group is not None or question.route_type is not None:
            preferred_tables += (TRIP_DAYS,)
    if question.network_corridors:
        tables = preferred_tables
        preferred_tables = ()
    if group and family.id == ALERT_COUNTS_ID:
        tables += (TRIP_DAYS, STOP_EVENTS) if group == "stop" else (TRIP_DAYS,)
    elif (
        family.id == ALERT_COUNTS_ID
        and question.route_type is not None
        and TRIP_DAYS not in tables
    ):
        tables += (TRIP_DAYS,)
    # Bound window sorts over dense position records and stop sequences.
    resolved_batch_days = (
        1 if VEHICLE_POSITIONS in tables or family.id in {WAITING_ID, CLEAR_RUN_ID}
        or (family.id == SERVICE_DELIVERED_ID and question.stop is not None)
        or (family.id == CORRIDORS_ID and not question.network_corridors)
        else batch_days
    )
    window = ReadWindow({table: [] for table in tables}, batch_days=resolved_batch_days)
    uses_poll_coverage = FEED_POLLS in tables and family.query is not None
    cacheable = (
        store.partial_results is not None and store.s3_endpoint is None
        and (group is None or (family.id == WAITING_ID and group == "line"))
        and partial_scope(question, family)
    )
    if (cacheable or family.id == PUNCTUALITY_ID) and receipts is None:
        receipts = {}
    parsed_manifests: dict[str, dict[str, Any]] = {} if manifests is None else manifests
    if (
        family.minimum_cleaning_version is not None
        and store.cleaning_version < family.minimum_cleaning_version
    ):
        # The family's columns do not exist before its minimum cleaning version.
        for ordinal in range(question.start.toordinal(), question.end.toordinal() + 1):
            window.missing.append(date.fromordinal(ordinal).isoformat())
        window.missing_in_cut = True
        return window
    ordinals = range(question.start.toordinal(), question.end.toordinal() + 1)
    checked_days: dict[date, CheckedDay] = {}
    if family.id == WAITING_ID and store.s3_endpoint and len(ordinals) > 1:
        # Overlap independent receipt requests. Separate cursors share this
        # query's HTTP metadata, including file sizes needed by the Parquet scan.
        conn.execute("SET enable_http_metadata_cache = true")

        def check(day: date) -> tuple[date, CheckedDay, dict[str, bytes]]:
            receipt: dict[str, bytes] = {}
            with track_connection(conn.cursor()) as cursor:
                checked = store.query_day(cursor, question.city, day, tables, receipts=receipt)
            return day, checked, receipt

        with ThreadPoolExecutor(max_workers=4) as executor:
            for days in batched(map(date.fromordinal, ordinals), 16):
                futures = [executor.submit(copy_context().run, check, day) for day in days]
                for future in futures:
                    day, checked, receipt = future.result()
                    checked_days[day] = checked
                    if receipts is not None:
                        receipts.update(receipt)

    for day in map(date.fromordinal, ordinals):
        day_key = day.isoformat()
        in_cut = day_type_matches(question.day_type, day)
        if in_cut and question.measure in VEHICLE_COMPLETION_IDS:
            window.not_tracked.append(day_key)
            window.not_tracked_reasons[day_key] = TRIP_END_NOT_OBSERVABLE
        configured = store.cleaning_version
        candidates = (
            range(configured, 2, -1)
            if family.id == SCORECARD and PREDICTION_SAMPLES not in tables and configured >= 3
            else (configured,)
        )
        files = None
        settled = True
        checked = CheckedDay(None, False)
        for version in candidates:
            source = store if version == configured else replace(store, cleaning_version=version)
            pending_check = checked_days.get(day)
            if pending_check is not None:
                checked = pending_check
            else:
                probed = None
                if probe_cache is not None:
                    cache_key = (day, version)
                    probed = probe_cache.get(cache_key)
                    if probed is None:
                        root = source.root.rstrip("/")
                        directory = f"{root}/{question.city}/{day_key}/v{version}"
                        probed = source.probe_directory(conn, directory)
                        probe_cache[cache_key] = probed
                checked = source.query_day(
                    conn,
                    question.city,
                    day,
                    tables,
                    preferred_tables=preferred_tables,
                    allow_untracked_alerts=family.id == ALERT_COUNTS_ID,
                    receipts=receipts,
                    probed=probed,
                )
            # A preferred scorecard version can still arrive after a fallback answer.
            settled = settled and checked.settled
            if checked.unmeasured_reason is not None:
                window.unmeasured_reasons[day_key] = checked.unmeasured_reason
                break
            files = checked.files
            if files is not None:
                window.versions[day_key] = version
                if checked.source_date is not None:
                    window.source_dates[day_key] = checked.source_date
                if checked.manifest is not None:
                    parsed_manifests[day_key] = checked.manifest
                    window.day_manifests[day_key] = checked.manifest
                break
        if not settled:
            window.pending.append(day_key)
        if files is None:
            if (question.network_corridors or family.id == CLEAR_RUN_ID) and (
                checked.invalid_table == SEGMENT_RUNS
            ):
                raise NetworkCorridorsUnavailable(
                    "segment_runs_missing", f"Clean segment runs are unavailable for {day_key}"
                )
            window.missing.append(day_key)
            window.missing_in_cut |= in_cut
        else:
            dated = (
                window.not_tracked
                if family.id == ALERT_COUNTS_ID and not files[0]
                else window.measured
            )
            dated.append(day_key)
            if in_cut:
                window.included.append(day_key)
                if settled and receipts is not None and day_key in receipts:
                    receipt_sha = sha256(receipts[day_key]).hexdigest()
                    window.day_receipt_shas[day_key] = receipt_sha
                    if cacheable:
                        window.partial_receipts[day_key] = receipt_sha
            # A weekday schedule can establish that a line exists for a weekend zero.
            if in_cut or family.id == SERVICE_OFFERED_ID:
                if SEGMENT_RUNS in checked.tables and SEGMENT_RUNS not in window.paths:
                    # Corridor windows use one cleaning version across all dates.
                    window.paths = {table: [] for table in checked.tables}
                    window.batch_days = batch_days
                for table, path in zip(checked.tables, files, strict=True):
                    window.paths[table].append(path)
    if uses_poll_coverage and window.included:
        set_poll_age_limits(conn, question.city, parsed_manifests, window.included)
    if family.id == WAITING_ID and store.s3_endpoint and not (question.line or question.stop):
        # Broad waiting queries read most of these small daily files. Fetch them
        # in one request each and leave larger objects on range reads.
        conn.execute("SET force_download_threshold = 8388608")
    return window


def attach_punctuality_coverage(
    conn: duckdb.DuckDBPyConnection,
    store: Store,
    question: Question,
    window: ReadWindow,
    *,
    exclude_low_coverage_days: bool,
) -> None:
    """Attach daily hours-covered summaries and optionally exclude <25% days from multi-day runs."""
    if not window.included or STOP_EVENTS not in window.paths:
        return
    from transit_engine.coverage import compute_day_coverage

    declaration, _ = public_declaration(question.city)
    stop_paths = window.paths[STOP_EVENTS]
    excluded_indices: set[int] = set()
    for idx, day_iso in enumerate(window.included):
        manifest = window.day_manifests.get(day_iso)
        if manifest is None:
            continue
        version_num = window.versions.get(day_iso, store.cleaning_version)
        version = str(version_num)
        day_date = date.fromisoformat(day_iso)
        source = (
            store
            if version_num == store.cleaning_version
            else replace(store, cleaning_version=version_num)
        )
        files_meta = manifest.get("files") or {}
        if TRIP_DAYS in window.paths and len(window.paths[TRIP_DAYS]) == len(stop_paths):
            trip_path: str | None = window.paths[TRIP_DAYS][idx]
        elif TRIP_DAYS in files_meta:
            resolved_trips = source.files(conn, question.city, day_date, (TRIP_DAYS,))
            trip_path = resolved_trips[0] if resolved_trips else None
        else:
            trip_path = None
        if FEED_POLLS in window.paths and len(window.paths[FEED_POLLS]) == len(stop_paths):
            polls_path: str | None = window.paths[FEED_POLLS][idx]
        elif FEED_POLLS in files_meta:
            resolved_polls = source.files(conn, question.city, day_date, (FEED_POLLS,))
            polls_path = resolved_polls[0] if resolved_polls else None
        else:
            polls_path = None
        summary = compute_day_coverage(
            conn,
            store,
            question.city,
            version,
            day_date,
            declaration,
            stop_events_path=stop_paths[idx],
            trip_days_path=trip_path,
            feed_polls_path=polls_path,
            manifest=manifest,
            receipt_sha=window.day_receipt_shas.get(day_iso),
        )
        window.day_coverage[day_iso] = summary
        if exclude_low_coverage_days and summary.below_min_coverage:
            excluded_indices.add(idx)

    if excluded_indices:
        kept_included: list[str] = []
        for idx, day_iso in enumerate(window.included):
            if idx in excluded_indices:
                window.days_excluded_low_coverage.append(day_iso)
                window.partial_receipts.pop(day_iso, None)
            else:
                kept_included.append(day_iso)
        window.included = kept_included
        for table, files in list(window.paths.items()):
            if len(files) == len(stop_paths):
                window.paths[table] = [
                    path for idx, path in enumerate(files) if idx not in excluded_indices
                ]
