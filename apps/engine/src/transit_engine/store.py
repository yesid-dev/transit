from __future__ import annotations

import json
import os
import re
import threading
from collections import OrderedDict
from collections.abc import Iterable, Iterator, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager, nullcontext
from contextvars import copy_context
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime
from hashlib import file_digest, sha256
from importlib.metadata import distribution
from itertools import batched
from pathlib import Path
from stat import S_ISREG
from typing import Any, Literal, Self

import duckdb

from transit_engine.cancellation import check_query, track_connection
from transit_engine.clean_manifest import (
    ALERT_VERSION,
    ALERTS,
    ROUTE_TYPE_VERSION,
    SEGMENT_RUNS_VERSION,
    STOP_ELIGIBILITY_VERSION,
    STOP_EVENTS,
    STRETCH_VERSION,
    TRIP_DAYS,
    parse_manifest,
    source_date,
)
from transit_engine.partials import (
    DEFAULT_PARTIALS_MAX_ENTRIES,
    DEFAULT_PARTIALS_MAX_MIB,
    PartialResults,
)

DEFAULT_CLEANING_VERSION = SEGMENT_RUNS_VERSION
COLD_MARKER = ".cold-r2"
CITY = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
_PUNCTUALITY_FILES = (STOP_EVENTS, TRIP_DAYS)
_STRETCH_MONTH_FOLDER = re.compile(r"[0-9]{4}-(?:0[1-9]|1[0-2])-.+")
_S3_URL = re.compile(r"s3://[a-z0-9][a-z0-9.-]*(/[a-zA-Z0-9._/-]+)?/?")
_R2_ENDPOINT = re.compile(r"[a-z0-9-]+\.r2\.cloudflarestorage\.com")
_COLD_VERIFIED_MAX = 4096
_COLD_VERIFIED_LOCK = threading.Lock()
_COLD_VERIFIED: OrderedDict[tuple[str, str, str, str, str], dict[str, int]] = OrderedDict()
_PARQUET_SCHEMA_CACHE: OrderedDict[tuple[str, int, int] | str, frozenset[str]] = OrderedDict()
_PARQUET_SCHEMA_LOCK = threading.Lock()
_MAX_SCHEMA_CACHE = 4096
ROUTE_WITHOUT_LIVE_DATA = "route_without_live_data"


def has_route_type(version: str | int) -> bool:
    """Return whether clean edition ``version`` carries ``route_type`` on ``trip_days``."""
    return int(version) >= ROUTE_TYPE_VERSION


def route_type_clause(
    route_type: int | None, version: str | int, *, alias: str = ""
) -> tuple[str, list[object]]:
    """Build a ``route_type`` filter clause that fails closed before ``ROUTE_TYPE_VERSION``."""
    if route_type is None:
        return "", []
    if not has_route_type(version):
        return "AND false", []
    prefix = f"{alias}." if alias else ""
    return f"AND {prefix}route_type = ?", [route_type]


def scheduled_live_trip_sql(alias: str = "") -> str:
    """SQL predicate for scheduled trips on lines with live data."""
    prefix = f"{alias}." if alias else ""
    return f"{prefix}scheduled_start_utc IS NOT NULL AND {prefix}route_has_live_data"


def trip_without_live_data_sql(alias: str = "") -> str:
    """SQL predicate for trip rows marked as belonging to a line without live data."""
    prefix = f"{alias}." if alias else ""
    return f"{prefix}state_reason IS NOT DISTINCT FROM '{ROUTE_WITHOUT_LIVE_DATA}'"


def trip_has_live_data(route_has_live_data: object, state_reason: object) -> bool:
    """Return whether one trip_days row belongs to a line with live data."""
    return bool(route_has_live_data) and state_reason != ROUTE_WITHOUT_LIVE_DATA


def stop_without_live_data_sql(version: str | int) -> str:
    """SQL predicate for stop-event rows excluded because their line has no live data."""
    if int(version) >= STOP_ELIGIBILITY_VERSION:
        return f"trip_exclusion_reason IS NOT DISTINCT FROM '{ROUTE_WITHOUT_LIVE_DATA}'"
    return "NOT added AND NOT cancelled AND NOT route_has_live_data"


def parquet_relation(
    *,
    alias: str = "",
    union_by_name: bool = False,
    filename: bool = False,
) -> str:
    """Build a parameterized DuckDB ``read_parquet`` relation expression."""
    options = ["hive_partitioning = false"]
    if union_by_name:
        options.append("union_by_name = true")
    if filename:
        options.append("filename = true")
    source = f"read_parquet(?, {', '.join(options)})"
    return f"{source} {alias}" if alias else source


def parquet_scope(
    *,
    alias: str = "",
    multi_version: bool = False,
    dated: Literal["none", "day", "range"] = "none",
) -> str:
    """Build the provider, clean edition, and optional service-date scope predicate."""
    prefix = f"{alias}." if alias else ""
    version_op = "= ANY(?)" if multi_version else "= ?"
    clauses = [f"{prefix}provider = ?", f"{prefix}cleaning_version {version_op}"]
    if dated == "day":
        clauses.append(f"{prefix}service_date = ?")
    elif dated == "range":
        clauses.append(f"{prefix}service_date BETWEEN ? AND ?")
    return " AND ".join(clauses)


@dataclass(frozen=True)
class TableScan:
    """One scoped Parquet scan built by Store."""

    relation: str
    where: str
    relation_params: tuple[object, ...]
    where_params: tuple[object, ...]

    @property
    def params(self) -> tuple[object, ...]:
        return (*self.relation_params, *self.where_params)

    @property
    def from_where(self) -> str:
        if self.where:
            return f"FROM {self.relation}\nWHERE {self.where}"
        return f"FROM {self.relation}"


def table_scan(
    paths: str | Sequence[str],
    *,
    city: str | None = None,
    version: str | int | Sequence[str] | None = None,
    day: date | None = None,
    start: date | None = None,
    end: date | None = None,
    alias: str = "",
    union_by_name: bool = False,
    filename: bool = False,
) -> TableScan:
    """Build a scoped Parquet scan for one file or list of files."""
    relation = parquet_relation(alias=alias, union_by_name=union_by_name, filename=filename)
    bound_paths: object = paths if isinstance(paths, str) else list(paths)
    if city is None:
        return TableScan(relation, "", (bound_paths,), ())
    if version is None:
        raise ValueError("version is required when city scope is set")
    if isinstance(version, (str, int)):
        multi_version = False
        bound_version: object = str(version)
    else:
        multi_version = True
        bound_version = list(version)
    if day is not None:
        where = parquet_scope(alias=alias, multi_version=multi_version, dated="day")
        where_params: tuple[object, ...] = (city, bound_version, day)
    elif start is not None and end is not None:
        where = parquet_scope(alias=alias, multi_version=multi_version, dated="range")
        where_params = (city, bound_version, start, end)
    else:
        where = parquet_scope(alias=alias, multi_version=multi_version, dated="none")
        where_params = (city, bound_version)
    return TableScan(relation, where, (bound_paths,), where_params)


def _schema_key(path: str) -> tuple[str, int, int] | str:
    # Remote schema cache entries are keyed by path only; published clean files are immutable.
    if path.startswith("s3://"):
        return path
    info = Path(path).stat()
    return (path, info.st_mtime_ns, info.st_size)


def _normalize_schema_path(path: str) -> str:
    return path if path.startswith("s3://") else Path(path).as_posix()


def parquet_has_column(
    conn: duckdb.DuckDBPyConnection, paths: str | Sequence[str], column: str
) -> bool:
    """Check whether any Parquet file in ``paths`` declares ``column`` (with bounded caching)."""
    file_list = [paths] if isinstance(paths, str) else list(paths)
    if not file_list:
        return False
    missing: list[tuple[str, str, tuple[str, int, int] | str]] = []
    with _PARQUET_SCHEMA_LOCK:
        for path in file_list:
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


class StoreIO:
    """Default storage IO seam for Store; tests can subclass to intercept or fake remote IO."""

    def connect(self, store: Store) -> duckdb.DuckDBPyConnection:
        return store._connect_default()

    def list_glob(
        self,
        store: Store,
        conn: duckdb.DuckDBPyConnection | None,
        directory: str,
        pattern: str,
    ) -> list[str]:
        return store._list_glob_default(conn, directory, pattern)

    def read_bytes(
        self,
        store: Store,
        conn: duckdb.DuckDBPyConnection | None,
        path: str,
        *,
        present: set[str] | None = None,
    ) -> bytes | None:
        return store._read_bytes_default(conn, path, present=present)

    def file_size(
        self,
        store: Store,
        conn: duckdb.DuckDBPyConnection | None,
        path: str,
        *,
        present: set[str] | None = None,
    ) -> int | None:
        return store._file_size_default(conn, path, present=present)

    def probe_directory(
        self,
        store: Store,
        conn: duckdb.DuckDBPyConnection | None,
        directory: str,
    ) -> tuple[bytes | None, set[str] | None]:
        return store._probe_directory_default(conn, directory)


def _cold_cache_get(key: tuple[str, str, str, str, str]) -> dict[str, int]:
    with _COLD_VERIFIED_LOCK:
        cached = _COLD_VERIFIED.get(key)
        if cached is None:
            return {}
        _COLD_VERIFIED.move_to_end(key)
        return dict(cached)


def _cold_cache_put(key: tuple[str, str, str, str, str], verified: dict[str, int]) -> None:
    if not verified:
        return
    with _COLD_VERIFIED_LOCK:
        entry = _COLD_VERIFIED.get(key)
        if entry is None:
            entry = {}
            _COLD_VERIFIED[key] = entry
        else:
            _COLD_VERIFIED.move_to_end(key)
        entry.update(verified)
        while len(_COLD_VERIFIED) > _COLD_VERIFIED_MAX:
            _COLD_VERIFIED.popitem(last=False)


def env_int(name: str, default: int, *, minimum: int = 1) -> int:
    value = int(os.environ.get(name, str(default)))
    if value < minimum:
        raise ValueError(f"{name} must be at least {minimum}")
    return value


def load_httpfs(conn: duckdb.DuckDBPyConnection) -> None:
    try:
        conn.execute("LOAD httpfs")
    except duckdb.Error as error:
        # Local engines do not install extensions; load the locked wheel's binary.
        wheel = distribution("duckdb-core-ext-httpfs")
        binary = next(
            (file for file in wheel.files or () if file.name == "httpfs.duckdb_extension"),
            None,
        )
        if binary is None:
            raise RuntimeError(
                "The locked httpfs wheel does not contain its extension binary"
            ) from error
        conn.load_extension(str(wheel.locate_file(binary)))


def cold_marker_payload(manifest_sha256: str) -> bytes:
    return (
        json.dumps(
            {"storage": "r2", "manifest_sha256": manifest_sha256},
            separators=(",", ":"),
        ).encode()
        + b"\n"
    )


def parse_cold_marker(raw: bytes, expected_manifest_sha256: str) -> bool:
    try:
        marker = json.loads(raw)
    except ValueError:
        return False
    return (
        isinstance(marker, dict)
        and marker.get("storage") == "r2"
        and marker.get("manifest_sha256") == expected_manifest_sha256
    )


def _local_cold_state(
    local_directory: str, payload: bytes
) -> Literal["hot", "cold", "invalid"]:
    marker_path = Path(local_directory) / COLD_MARKER
    try:
        raw = marker_path.read_bytes()
    except FileNotFoundError:
        return "hot"
    except OSError:
        return "invalid"
    return "cold" if parse_cold_marker(raw, sha256(payload).hexdigest()) else "invalid"


@dataclass(frozen=True)
class CheckedDay:
    files: tuple[str, ...] | None
    settled: bool
    unmeasured_reason: str | None = None
    source_date: str | None = None
    tables: tuple[str, ...] = ()
    invalid_table: str | None = None
    manifest: dict[str, Any] | None = None


@dataclass(frozen=True)
class ResolvedDay:
    """One city day's receipt check and where each requested table can be read.

    ``paths`` is set only when every requested table is present at its declared size,
    whether in the local mirror or, for a cold day, in R2.
    """

    status: Literal["missing", "not_measured", "present", "incomplete"]
    reason: str | None
    manifest: dict[str, Any] | None = None
    identities: dict[str, tuple[str, int]] | None = None
    manifest_sha256: str | None = None
    data_directory: str | None = None
    table_sizes: dict[str, int | None] | None = None
    paths: dict[str, str] | None = None

    @property
    def present(self) -> bool:
        return self.status == "present"

    @property
    def present_receipt(self) -> str | None:
        """The receipt digest of a present day, the key its cached partials share."""
        return self.manifest_sha256 if self.present else None


class ProbeSession:
    def __init__(self, store: Store) -> None:
        self._store = store
        self._stack = ExitStack()
        self._conn: duckdb.DuckDBPyConnection | None = None
        self._listings: dict[str, set[str]] = {}
        if store.s3_endpoint:
            self._conn = self._stack.enter_context(track_connection(store.connect()))

    @property
    def connection(self) -> duckdb.DuckDBPyConnection | None:
        return self._conn

    def ensure_connection(self) -> duckdb.DuckDBPyConnection:
        if self._conn is None:
            self._conn = self._stack.enter_context(track_connection(self._store.connect()))
        return self._conn

    def present_in(self, directory: str) -> set[str]:
        cached = self._listings.get(directory)
        if cached is None:
            cached = set(self._store.list_glob(self._conn, directory, "*"))
            self._listings[directory] = cached
        return cached

    def close(self) -> None:
        self._stack.close()
        self._conn = None
        self._listings.clear()


@dataclass(frozen=True)
class Store:
    root: str
    cleaning_version: int = DEFAULT_CLEANING_VERSION
    memory_mib: int = 256
    threads: int = 1
    s3_endpoint: str | None = None
    partial_results: PartialResults | None = None
    temp_dir: str | None = None
    max_temp_mib: int = 2048
    cold_r2_root: str | None = None
    cold_s3_endpoint: str | None = None
    io: StoreIO | None = field(default=None, repr=False, compare=False)
    partials_max_mib: int = DEFAULT_PARTIALS_MAX_MIB
    partials_max_entries: int = DEFAULT_PARTIALS_MAX_ENTRIES

    def __post_init__(self) -> None:
        if self.partials_max_mib < 0 or self.partials_max_entries < 0:
            raise ValueError("partials_max_mib and partials_max_entries must be nonnegative")

    @property
    def direct_storage(self) -> bool:
        """Whether every read is an object storage request, with no local mirror."""
        return self.s3_endpoint is not None

    @property
    def can_cache_partials(self) -> bool:
        """Whether whole daily results are kept too, which only a local mirror does."""
        return self.partial_results is not None and self.s3_endpoint is None

    def with_default_partial_results(self) -> Store:
        if (
            self.partial_results is not None
            or self.partials_max_mib == 0
            or self.partials_max_entries == 0
        ):
            return self
        return replace(
            self,
            partial_results=PartialResults(
                max_bytes=self.partials_max_mib * 1024 * 1024,
                max_entries=self.partials_max_entries,
            ),
        )

    def scan(
        self,
        paths: str | Sequence[str],
        *,
        city: str | None = None,
        version: str | int | Sequence[str] | None = None,
        day: date | None = None,
        start: date | None = None,
        end: date | None = None,
        alias: str = "",
        union_by_name: bool = False,
        filename: bool = False,
    ) -> TableScan:
        resolved_version = (
            self.cleaning_version if city is not None and version is None else version
        )
        return table_scan(
            paths,
            city=city,
            version=resolved_version,
            day=day,
            start=start,
            end=end,
            alias=alias,
            union_by_name=union_by_name,
            filename=filename,
        )

    def mirror_revision(self) -> int | None:
        if self.s3_endpoint is not None:
            return None
        try:
            return self.mirror_stamp().stat().st_mtime_ns
        except (FileNotFoundError, NotADirectoryError):
            return None

    def local_receipts(self, providers: Iterable[dict[str, Any]]) -> str | None:
        """Attach local record and stretch receipts to providers and return their digest."""
        if self.s3_endpoint is not None:
            return None
        receipts: dict[str, dict[str, Any]] = {}
        for provider in providers:
            city = str(provider["id"])
            record_receipts = self.record_receipts(city)
            stretch_receipts = self.stretch_receipts(city)
            provider["record_receipts"] = record_receipts
            provider["stretch_receipts"] = stretch_receipts
            receipts[city] = {"record": record_receipts, "stretch": stretch_receipts}
        return sha256(json.dumps(receipts, sort_keys=True).encode()).hexdigest()

    def read_side_file(
        self,
        relative_path: str,
        *,
        conn: duckdb.DuckDBPyConnection | None = None,
        session: ProbeSession | None = None,
    ) -> bytes | None:
        path = f"{self.root.rstrip('/')}/{relative_path.lstrip('/')}"
        if not self._is_remote_path(path):
            return self.read_bytes(None, path)
        active_conn = session.connection if session is not None else conn
        if active_conn is not None:
            present = (
                session.present_in(path.rsplit("/", 1)[0])
                if session is not None
                else None
            )
            return self.read_bytes(active_conn, path, present=present)
        with track_connection(self.connect()) as opened_conn:
            return self.read_bytes(opened_conn, path)

    def read_local_cold_manifest(
        self,
        city: str,
        day: date,
        version: str,
        required_tables: tuple[str, ...],
    ) -> tuple[dict[str, Any], str] | None:
        """Validate a local cold day's manifest and .cold-r2 marker without touching R2."""
        if self.s3_endpoint is not None or not self.cold_r2_root or not CITY.fullmatch(city):
            return None
        day_dir = Path(self.root) / city / day.isoformat() / f"v{version}"
        try:
            manifest_bytes = (day_dir / "manifest.json").read_bytes()
            cold_raw = (day_dir / COLD_MARKER).read_bytes()
        except OSError:
            return None
        receipt_sha = sha256(manifest_bytes).hexdigest()
        if not parse_cold_marker(cold_raw, receipt_sha):
            return None
        parsed = parse_manifest(manifest_bytes, city, day.isoformat(), version)
        if parsed is None:
            return None
        manifest, identities = parsed
        if not identities or not all(table in identities for table in required_tables):
            return None
        return manifest, receipt_sha

    def probe_days(
        self,
        conn: duckdb.DuckDBPyConnection,
        city: str,
        days: Sequence[date],
        tables: tuple[str, ...],
        *,
        receipts: dict[str, bytes] | None = None,
    ) -> dict[date, CheckedDay]:
        """Overlap independent receipt checks on remote storage."""
        if self.s3_endpoint is None or len(days) <= 1:
            return {}
        conn.execute("SET enable_http_metadata_cache = true")

        def check(day: date) -> tuple[date, CheckedDay, dict[str, bytes]]:
            receipt: dict[str, bytes] = {}
            with track_connection(conn.cursor()) as cursor:
                checked = self.query_day(cursor, city, day, tables, receipts=receipt)
            return day, checked, receipt

        checked_days: dict[date, CheckedDay] = {}
        with ThreadPoolExecutor(max_workers=4) as executor:
            for chunk in batched(days, 16):
                futures = [executor.submit(copy_context().run, check, day) for day in chunk]
                for future in futures:
                    day, checked, receipt = future.result()
                    checked_days[day] = checked
                    if receipts is not None:
                        receipts.update(receipt)
        return checked_days

    def configure_broad_scan(self, conn: duckdb.DuckDBPyConnection) -> None:
        """Fetch small remote Parquet files in one request on broad multi-day scans."""
        if self.s3_endpoint is not None:
            conn.execute("SET force_download_threshold = 8388608")

    def stretch_stamp(self, city: str) -> tuple[str, str, str]:
        """Key local stretch answers by today, stretch receipts digest, and mirror stamp."""
        today = datetime.now(UTC).date().isoformat()
        if self.s3_endpoint is not None:
            return today, "-", "-"
        receipts = self.stretch_receipts(city)
        digest = sha256(json.dumps(receipts, sort_keys=True).encode()).hexdigest()
        revision = self.mirror_revision()
        return today, digest, "-" if revision is None else str(revision)

    def remote_stretch_store(self, conn: duckdb.DuckDBPyConnection) -> Store | None:
        """Return an R2 Store for stretch days older than the local mirror, or None."""
        if self.s3_endpoint is not None:
            return None
        return remote_stretch_store_from_env(conn, io=self.io)

    @classmethod
    def from_env(cls) -> Self:
        root = os.environ.get("ENGINE_CLEAN_ROOT", "./clean-days")
        endpoint = os.environ.get("ENGINE_S3_ENDPOINT")
        cold_r2_root: str | None = None
        cold_s3_endpoint: str | None = None
        if root.startswith("s3://"):
            if not _S3_URL.fullmatch(root):
                raise ValueError("ENGINE_CLEAN_ROOT must be an s3://bucket[/prefix] URL")
            if not endpoint or not re.fullmatch(r"[a-zA-Z0-9.-]+(?::[0-9]+)?", endpoint):
                raise ValueError("ENGINE_S3_ENDPOINT must be an HTTPS host without a scheme")
            if not all(
                os.environ.get(key) for key in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY")
            ):
                raise ValueError("S3 requires AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY")
        else:
            root = Path(root).resolve().as_posix()
            endpoint = None
            raw_cold_root = (os.environ.get("ENGINE_COLD_R2_ROOT") or "").strip()
            if raw_cold_root:
                if not _S3_URL.fullmatch(raw_cold_root):
                    raise ValueError("ENGINE_COLD_R2_ROOT must be an s3://bucket[/prefix] URL")
                raw_r2_endpoint = (
                    (os.environ.get("TRANSIT1_R2_ENDPOINT") or "")
                    .strip()
                    .removeprefix("https://")
                    .rstrip("/")
                )
                if not _R2_ENDPOINT.fullmatch(raw_r2_endpoint):
                    raise ValueError(
                        "ENGINE_COLD_R2_ROOT requires a valid Cloudflare R2 TRANSIT1_R2_ENDPOINT"
                    )
                if not all(
                    (os.environ.get(key) or "").strip()
                    for key in (
                        "TRANSIT1_R2_READ_ACCESS_KEY_ID",
                        "TRANSIT1_R2_READ_SECRET_ACCESS_KEY",
                    )
                ):
                    raise ValueError(
                        "ENGINE_COLD_R2_ROOT requires TRANSIT1_R2_READ_ACCESS_KEY_ID and "
                        "TRANSIT1_R2_READ_SECRET_ACCESS_KEY"
                    )
                cold_r2_root = raw_cold_root.rstrip("/")
                cold_s3_endpoint = raw_r2_endpoint
        raw_temp_dir = (os.environ.get("ENGINE_TEMP_DIR") or "").strip()
        temp_dir = Path(raw_temp_dir).resolve().as_posix() if raw_temp_dir else None
        max_temp_mib = env_int("ENGINE_MAX_TEMP_MIB", 2048) if temp_dir else 0
        partials_max_mib = env_int(
            "ENGINE_PARTIALS_MAX_MIB", DEFAULT_PARTIALS_MAX_MIB, minimum=0
        )
        partials_max_entries = env_int(
            "ENGINE_PARTIALS_MAX_ENTRIES", DEFAULT_PARTIALS_MAX_ENTRIES, minimum=0
        )
        return cls(
            root,
            env_int("ENGINE_CLEANING_VERSION", DEFAULT_CLEANING_VERSION),
            env_int("ENGINE_QUERY_MEMORY_MIB", 256),
            env_int("ENGINE_QUERY_THREADS", 1),
            endpoint,
            temp_dir=temp_dir,
            max_temp_mib=max_temp_mib,
            cold_r2_root=cold_r2_root,
            cold_s3_endpoint=cold_s3_endpoint,
            partials_max_mib=partials_max_mib,
            partials_max_entries=partials_max_entries,
        )

    def connect(self) -> duckdb.DuckDBPyConnection:
        if self.io is not None:
            return self.io.connect(self)
        return self._connect_default()

    def _connect_default(self) -> duckdb.DuckDBPyConnection:
        check_query()
        if self.temp_dir and self.max_temp_mib > 0:
            temp_directory = self.temp_dir
            max_temp_directory_size = f"{self.max_temp_mib} MiB"
        else:
            # No spill folder either: DuckDB otherwise creates ".tmp" in the working
            # directory, which the sandboxed service cannot write.
            temp_directory = ""
            max_temp_directory_size = "0 bytes"
        conn = duckdb.connect(
            config={
                "threads": self.threads,
                "memory_limit": f"{self.memory_mib} MiB",
                "max_temp_directory_size": max_temp_directory_size,
                "temp_directory": temp_directory,
                "autoload_known_extensions": False,
                "autoinstall_known_extensions": False,
                # Keep ASOF joins as ASOF joins. With DuckDB 2.0.1's cardinality estimates
                # (duckdb#28193, duckdb#28243) a small estimated side turns the waiting
                # query's ASOF join into a nested loop join that takes minutes.
                "asof_loop_join_threshold": 0,
            },
        )
        if self.s3_endpoint:
            try:
                load_httpfs(conn)
                conn.execute(
                    """
                    CREATE SECRET clean_days (
                        TYPE s3, KEY_ID ?, SECRET ?, SESSION_TOKEN ?,
                        ENDPOINT ?, REGION 'auto', URL_STYLE 'path', USE_SSL true, SCOPE ?
                    )
                    """,
                    [
                        os.environ["AWS_ACCESS_KEY_ID"],
                        os.environ["AWS_SECRET_ACCESS_KEY"],
                        os.environ.get("AWS_SESSION_TOKEN", ""),
                        self.s3_endpoint,
                        f"{self.root.rstrip('/')}/",
                    ],
                )
            except Exception:
                conn.close()
                raise
        return conn

    def ensure_cold_r2(self, conn: duckdb.DuckDBPyConnection) -> None:
        """Lazily load httpfs and register the cold R2 secret only when a cold day is touched."""
        if self.s3_endpoint is not None or not (self.cold_r2_root and self.cold_s3_endpoint):
            return
        if (
            conn.execute(
                "SELECT 1 FROM duckdb_secrets() WHERE name = 'clean_days_cold'"
            ).fetchone()
            is not None
        ):
            return
        key_id = (os.environ.get("TRANSIT1_R2_READ_ACCESS_KEY_ID") or "").strip()
        secret = (os.environ.get("TRANSIT1_R2_READ_SECRET_ACCESS_KEY") or "").strip()
        if not key_id or not secret:
            raise ValueError(
                "Missing TRANSIT1_R2_READ_ACCESS_KEY_ID or "
                "TRANSIT1_R2_READ_SECRET_ACCESS_KEY"
            )
        load_httpfs(conn)
        conn.execute(
            """
            CREATE OR REPLACE SECRET clean_days_cold (
                TYPE s3, KEY_ID ?, SECRET ?,
                ENDPOINT ?, REGION 'auto', URL_STYLE 'path', USE_SSL true, SCOPE ?
            )
            """,
            [
                key_id,
                secret,
                self.cold_s3_endpoint,
                f"{self.cold_r2_root.rstrip('/')}/",
            ],
        )

    def prepare_paths(self, conn: duckdb.DuckDBPyConnection, paths: Iterable[str]) -> None:
        """Ensure cold R2 credentials are configured on conn when any path is remote."""
        if self.s3_endpoint is not None or not (self.cold_r2_root and self.cold_s3_endpoint):
            return
        if any(self._is_remote_path(path) for path in paths):
            self.ensure_cold_r2(conn)

    @contextmanager
    def probe_session(self) -> Iterator[ProbeSession]:
        session = ProbeSession(self)
        try:
            yield session
        finally:
            session.close()

    def _is_remote_path(self, path: str) -> bool:
        if self.s3_endpoint is not None:
            return True
        if self.cold_r2_root is not None:
            cold_root = self.cold_r2_root.rstrip("/")
            return path == cold_root or path.startswith(f"{cold_root}/")
        return False

    def mirror_stamp(self) -> Path:
        return Path(self.root) / f".record-v{self.cleaning_version}"

    def list_glob(
        self, conn: duckdb.DuckDBPyConnection | None, directory: str, pattern: str
    ) -> list[str]:
        if self.io is not None:
            return self.io.list_glob(self, conn, directory, pattern)
        return self._list_glob_default(conn, directory, pattern)

    def _list_glob_default(
        self, conn: duckdb.DuckDBPyConnection | None, directory: str, pattern: str
    ) -> list[str]:
        if self._is_remote_path(directory):
            assert conn is not None
            return [
                row[0]
                for row in conn.execute(
                    "SELECT file FROM glob(?)", [f"{directory.rstrip('/')}/{pattern}"]
                ).fetchall()
            ]
        return [path.as_posix() for path in Path(directory).glob(pattern)]

    def read_bytes(
        self,
        conn: duckdb.DuckDBPyConnection | None,
        path: str,
        *,
        present: set[str] | None = None,
    ) -> bytes | None:
        if self._is_remote_path(path) and present is None:
            parent = path.rsplit("/", 1)[0]
            present = set(self.list_glob(conn, parent, "*"))
        if self.io is not None:
            return self.io.read_bytes(self, conn, path, present=present)
        return self._read_bytes_default(conn, path, present=present)

    def _read_bytes_default(
        self,
        conn: duckdb.DuckDBPyConnection | None,
        path: str,
        *,
        present: set[str] | None = None,
    ) -> bytes | None:
        if self._is_remote_path(path):
            assert conn is not None
            if present is None:
                parent = path.rsplit("/", 1)[0]
                present = set(self.list_glob(conn, parent, "*"))
            if path not in present:
                return None
            row = conn.execute("SELECT content FROM read_blob(?)", [path]).fetchone()
            return None if row is None else bytes(row[0])
        try:
            return Path(path).read_bytes()
        except (FileNotFoundError, IsADirectoryError, NotADirectoryError):
            return None

    def file_size(
        self,
        conn: duckdb.DuckDBPyConnection | None,
        path: str,
        *,
        present: set[str] | None = None,
    ) -> int | None:
        if self.io is not None:
            return self.io.file_size(self, conn, path, present=present)
        return self._file_size_default(conn, path, present=present)

    def _file_size_default(
        self,
        conn: duckdb.DuckDBPyConnection | None,
        path: str,
        *,
        present: set[str] | None = None,
    ) -> int | None:
        if self._is_remote_path(path):
            assert conn is not None
            if present is not None and path not in present:
                return None
            # With only size projected, httpfs uses HEAD and skips the body.
            row = conn.execute("SELECT size FROM read_blob(?)", [path]).fetchone()
            return None if row is None else int(row[0])
        try:
            info = Path(path).stat()
        except (FileNotFoundError, IsADirectoryError, NotADirectoryError):
            return None
        return info.st_size if S_ISREG(info.st_mode) else None

    def probe_directory(
        self, conn: duckdb.DuckDBPyConnection | None, directory: str
    ) -> tuple[bytes | None, set[str] | None]:
        if self.io is not None:
            return self.io.probe_directory(self, conn, directory)
        return self._probe_directory_default(conn, directory)

    def _probe_directory_default(
        self, conn: duckdb.DuckDBPyConnection | None, directory: str
    ) -> tuple[bytes | None, set[str] | None]:
        marker = f"{directory}/manifest.json"
        if self.s3_endpoint:
            # A signed list distinguishes absent data from an access failure.
            present = set(self.list_glob(conn, directory, "*"))
            return self.read_bytes(conn, marker, present=present), present
        return self.read_bytes(conn, marker), None

    def record_receipts(self, city: str) -> dict[str, str]:
        """Identify the published facts by date, including editions used as fallbacks."""
        if not CITY.fullmatch(city):
            raise ValueError("Invalid city")
        editions: dict[str, list[str]] = {}
        for marker in sorted((Path(self.root) / city).glob("*/v*/manifest.json")):
            day = marker.parent.parent.name
            version = marker.parent.name[1:]
            if not version.isdigit() or not 1 <= int(version) <= self.cleaning_version:
                continue
            try:
                if date.fromisoformat(day).isoformat() != day:
                    continue
                payload = marker.read_bytes()
            except (ValueError, FileNotFoundError, IsADirectoryError):
                continue
            editions.setdefault(day, []).append(f"{version}:{sha256(payload).hexdigest()}")
        return {
            day: sha256("\n".join(receipts).encode()).hexdigest()
            for day, receipts in sorted(editions.items())
        }

    def stretch_receipts(self, city: str) -> dict[str, dict[str, str]]:
        """Identify local stretch day and month rollup receipts by date or month."""
        if not CITY.fullmatch(city):
            raise ValueError("Invalid city")
        base = Path(self.root) / "stretch" / f"v{STRETCH_VERSION}" / city
        days: dict[str, str] = {}
        for marker in sorted(base.glob("*/manifest.json")):
            day = marker.parent.name
            try:
                if date.fromisoformat(day).isoformat() != day:
                    continue
                payload = marker.read_bytes()
            except (ValueError, FileNotFoundError, IsADirectoryError):
                continue
            days[day] = sha256(payload).hexdigest()
        month_editions: dict[str, list[str]] = {}
        for marker in sorted((base / "months").glob("*-*/manifest.json")):
            folder = marker.parent.name
            if not _STRETCH_MONTH_FOLDER.fullmatch(folder):
                continue
            try:
                payload = marker.read_bytes()
            except (FileNotFoundError, IsADirectoryError):
                continue
            month_editions.setdefault(folder[:7], []).append(
                f"{folder}:{sha256(payload).hexdigest()}"
            )
        months = {
            month: sha256("\n".join(receipts).encode()).hexdigest()
            for month, receipts in sorted(month_editions.items())
        }
        return {"days": days, "months": months}

    def record_through(self, city: str) -> str | None:
        """Find the last complete date. Earlier gaps do not shorten the record."""
        directory = f"{self.root.rstrip('/')}/{city}"
        pattern = f"*/v{self.cleaning_version}/manifest.json"
        conn: duckdb.DuckDBPyConnection | None = self.connect() if self.s3_endpoint else None
        try:
            markers = self.list_glob(conn, directory, pattern)
            for marker in sorted(markers, reverse=True):
                day_key = marker.split("/")[-3]
                try:
                    day = date.fromisoformat(day_key)
                except ValueError:
                    continue
                if day.isoformat() != day_key:
                    continue
                # The receipt declares the edition's files, including whether alerts
                # are tracked. Require every listed file before advancing the anchor.
                checked = self.query_day(
                    conn,
                    city,
                    day,
                    _PUNCTUALITY_FILES,
                    allow_untracked_alerts=True,
                    check_all=True,
                )
                if checked.settled and checked.files:
                    return day_key
        finally:
            if conn is not None:
                conn.close()
        return None

    def resolve_day(
        self,
        session_or_conn: ProbeSession | duckdb.DuckDBPyConnection | None,
        city: str,
        day: date,
        tables: tuple[str, ...],
        *,
        version: str | None = None,
    ) -> ResolvedDay:
        """Check one day's receipt and resolve each requested table to a readable path.

        A local mirror day marked cold reads its tables from R2 when a cold root is
        configured, verifying their sizes once per receipt; without one it is
        incomplete. Missing, unmeasured and incomplete days carry no paths.
        """
        check_query()
        if not CITY.fullmatch(city):
            raise ValueError("Invalid city")
        ver = str(self.cleaning_version) if version is None else version
        local_dir = f"{self.root.rstrip('/')}/{city}/{day.isoformat()}/v{ver}"
        active_conn = (
            session_or_conn.connection
            if isinstance(session_or_conn, ProbeSession)
            else session_or_conn
        )
        manifest_bytes, present = self.probe_directory(active_conn, local_dir)
        if manifest_bytes is None:
            return ResolvedDay("missing", "no_manifest")
        is_cold = False
        if self.s3_endpoint is None:
            cold_state = _local_cold_state(local_dir, manifest_bytes)
            if cold_state == "invalid":
                return ResolvedDay("missing", "invalid_manifest")
            is_cold = cold_state == "cold"
        parsed = parse_manifest(manifest_bytes, city, day.isoformat(), ver)
        if parsed is None:
            return ResolvedDay("missing", "invalid_manifest")
        manifest, identities = parsed
        receipt_sha = sha256(manifest_bytes).hexdigest()
        if not identities:
            return ResolvedDay(
                "not_measured",
                str(manifest["status"]),
                manifest=manifest,
                identities=identities,
                manifest_sha256=receipt_sha,
            )
        if is_cold and not self.cold_r2_root:
            return ResolvedDay(
                "incomplete",
                "file_missing",
                manifest=manifest,
                identities=identities,
                manifest_sha256=receipt_sha,
                table_sizes=dict.fromkeys(tables, None),
            )
        data_dir = (
            f"{self.cold_r2_root.rstrip('/')}/{city}/{day.isoformat()}/v{ver}"
            if is_cold and self.cold_r2_root is not None
            else local_dir
        )
        table_sizes: dict[str, int | None] = {}
        if is_cold:
            assert self.cold_r2_root is not None and receipt_sha is not None
            cache_key = (city, day.isoformat(), ver, receipt_sha, self.cold_r2_root.rstrip("/"))
            cached_sizes = _cold_cache_get(cache_key)
            uncached: list[str] = []
            for name in tables:
                if name not in identities:
                    table_sizes[name] = None
                elif cached_sizes.get(name) == identities[name][1]:
                    table_sizes[name] = cached_sizes[name]
                else:
                    uncached.append(name)
            if uncached:
                need_conn = active_conn is None
                if need_conn and isinstance(session_or_conn, ProbeSession):
                    active_conn = session_or_conn.ensure_connection()
                    need_conn = False
                conn_ctx = (
                    track_connection(self.connect()) if need_conn else nullcontext(active_conn)
                )
                newly_verified: dict[str, int] = {}
                with conn_ctx as conn:
                    assert conn is not None
                    self.ensure_cold_r2(conn)
                    data_present: set[str] | None = set(self._remote_glob(conn, data_dir, "*"))
                    for name in uncached:
                        check_query()
                        path = f"{data_dir}/{name}"
                        size = self._remote_file_size(conn, path, present=data_present)
                        table_sizes[name] = size
                        if size == identities[name][1]:
                            newly_verified[name] = size
                _cold_cache_put(cache_key, newly_verified)
        else:
            for name in tables:
                check_query()
                if name not in identities:
                    table_sizes[name] = None
                    continue
                path = f"{data_dir}/{name}"
                table_sizes[name] = (
                    self._remote_file_size(active_conn, path, present=present)
                    if self.s3_endpoint is not None
                    else self.file_size(active_conn, path, present=present)
                )
        for name in tables:
            if name not in identities or table_sizes.get(name) is None:
                return ResolvedDay(
                    "incomplete",
                    "file_missing",
                    manifest=manifest,
                    identities=identities,
                    manifest_sha256=receipt_sha,
                    data_directory=data_dir,
                    table_sizes=table_sizes,
                )
            if table_sizes[name] != identities[name][1]:
                return ResolvedDay(
                    "incomplete",
                    "size_mismatch",
                    manifest=manifest,
                    identities=identities,
                    manifest_sha256=receipt_sha,
                    data_directory=data_dir,
                    table_sizes=table_sizes,
                )
        return ResolvedDay(
            "present",
            None,
            manifest=manifest,
            identities=identities,
            manifest_sha256=receipt_sha,
            data_directory=data_dir,
            table_sizes=table_sizes,
            paths={name: f"{data_dir}/{name}" for name in tables},
        )

    def _remote_glob(
        self, conn: duckdb.DuckDBPyConnection, directory: str, pattern: str
    ) -> list[str]:
        if self._is_remote_path(directory):
            return self.list_glob(conn, directory, pattern)
        return [
            row[0]
            for row in conn.execute(
                "SELECT file FROM glob(?)", [f"{directory.rstrip('/')}/{pattern}"]
            ).fetchall()
        ]

    def _remote_file_size(
        self,
        conn: duckdb.DuckDBPyConnection | None,
        path: str,
        *,
        present: set[str] | None = None,
    ) -> int | None:
        if self._is_remote_path(path):
            return self.file_size(conn, path, present=present)
        assert conn is not None
        if present is not None and path not in present:
            return None
        row = conn.execute("SELECT size FROM read_blob(?)", [path]).fetchone()
        return None if row is None else int(row[0])

    def query_day(
        self,
        conn: duckdb.DuckDBPyConnection | None,
        city: str,
        day: date,
        tables: tuple[str, ...],
        *,
        preferred_tables: tuple[str, ...] = (),
        allow_untracked_alerts: bool = False,
        receipts: dict[str, bytes] | None = None,
        check_all: bool | None = None,
        probed: tuple[bytes | None, set[str] | None] | None = None,
    ) -> CheckedDay:
        """Validate query inputs, preferring an alternate set when the receipt lists it."""
        return self._checked_files(
            conn,
            city,
            day,
            tables,
            verify_digests=False,
            preferred_tables=preferred_tables,
            allow_untracked_alerts=allow_untracked_alerts,
            check_all=check_all,
            receipts=receipts,
            probed=probed,
        )

    def verify(self, conn: duckdb.DuckDBPyConnection | None, city: str, day: date) -> bool:
        """Audit every table listed in the receipt against its full SHA-256 digest."""
        checked = self._checked_files(
            conn,
            city,
            day,
            _PUNCTUALITY_FILES,
            verify_digests=True,
            check_all=True,
        )
        return checked.settled and checked.files is not None

    def _checked_files(
        self,
        conn: duckdb.DuckDBPyConnection | None,
        city: str,
        day: date,
        tables: tuple[str, ...],
        *,
        verify_digests: bool,
        preferred_tables: tuple[str, ...] = (),
        allow_untracked_alerts: bool = False,
        receipts: dict[str, bytes] | None = None,
        check_all: bool | None = None,
        probed: tuple[bytes | None, set[str] | None] | None = None,
    ) -> CheckedDay:
        check_query()
        if not CITY.fullmatch(city):
            raise ValueError("Invalid city")
        directory = f"{self.root.rstrip('/')}/{city}/{day.isoformat()}/v{self.cleaning_version}"
        payload, present = self.probe_directory(conn, directory) if probed is None else probed
        if payload is None:
            return CheckedDay(None, False)
        is_cold = False
        if self.s3_endpoint is None:
            cold_state = _local_cold_state(directory, payload)
            if cold_state == "invalid":
                return CheckedDay(None, False)
            is_cold = cold_state == "cold"
        parsed = parse_manifest(payload, city, day.isoformat(), str(self.cleaning_version))
        if parsed is None:
            return CheckedDay(None, False)
        manifest, identities = parsed
        if not identities:
            return CheckedDay(None, True, manifest["status"], manifest=manifest)
        if is_cold and not self.cold_r2_root:
            return CheckedDay(None, False)
        if check_all is None:
            check_all = self.s3_endpoint is None and not is_cold
        if preferred_tables and all(name in identities for name in preferred_tables):
            tables = preferred_tables
        data_directory = (
            f"{self.cold_r2_root.rstrip('/')}/{city}/{day.isoformat()}/v{self.cleaning_version}"
            if is_cold and self.cold_r2_root is not None
            else directory
        )
        checked_paths: dict[str, str] = {}
        supported = True
        for name in tables:
            if name in identities:
                checked_paths[name] = f"{data_directory}/{name}"
            elif not (
                name == ALERTS
                and allow_untracked_alerts
                and self.cleaning_version >= ALERT_VERSION
            ):
                supported = False
        if check_all and ALERTS in identities:
            checked_paths[ALERTS] = f"{data_directory}/{ALERTS}"

        if is_cold and not verify_digests:
            assert self.cold_r2_root is not None
            cache_key = (
                city,
                day.isoformat(),
                str(self.cleaning_version),
                sha256(payload).hexdigest(),
                self.cold_r2_root.rstrip("/"),
            )
            cached_sizes = _cold_cache_get(cache_key)
            extra_names = (
                [name for name in identities if name not in checked_paths] if check_all else []
            )
            uncached_primary = [
                name for name in checked_paths if cached_sizes.get(name) != identities[name][1]
            ]
            uncached_extra = [
                name for name in extra_names if cached_sizes.get(name) != identities[name][1]
            ]
            extra_ok = True
            if uncached_primary or uncached_extra:
                cold_conn_ctx = (
                    track_connection(self.connect()) if conn is None else nullcontext(conn)
                )
                newly_verified: dict[str, int] = {}
                with cold_conn_ctx as active_conn:
                    assert active_conn is not None
                    self.ensure_cold_r2(active_conn)
                    cold_present = set(self._remote_glob(active_conn, data_directory, "*"))
                    for name in uncached_primary:
                        check_query()
                        size = self._remote_file_size(
                            active_conn, f"{data_directory}/{name}", present=cold_present
                        )
                        if size != identities[name][1]:
                            _cold_cache_put(cache_key, newly_verified)
                            return CheckedDay(None, False, invalid_table=name)
                        newly_verified[name] = size
                    for name in uncached_extra:
                        check_query()
                        size = self._remote_file_size(
                            active_conn, f"{data_directory}/{name}", present=cold_present
                        )
                        if size == identities[name][1]:
                            newly_verified[name] = size
                        else:
                            extra_ok = False
                            break
                _cold_cache_put(cache_key, newly_verified)
            settled = (not check_all and supported) or extra_ok
        else:
            verify_conn_ctx = (
                track_connection(self.connect())
                if is_cold and conn is None
                else nullcontext(conn)
            )
            with verify_conn_ctx as verify_conn:
                if is_cold:
                    assert verify_conn is not None
                    self.ensure_cold_r2(verify_conn)
                    data_present: set[str] | None = set(
                        self._remote_glob(verify_conn, data_directory, "*")
                    )
                else:
                    data_present = present

                def matches(name: str) -> bool:
                    path = f"{data_directory}/{name}"
                    return self._matches_file(
                        verify_conn,
                        path,
                        identities[name],
                        verify_digests,
                        present=data_present,
                        remote=is_cold or self.s3_endpoint is not None,
                    )

                for name in checked_paths:
                    check_query()
                    if not matches(name):
                        return CheckedDay(None, False, invalid_table=name)
                settled = (not check_all and supported) or all(
                    matches(name) for name in identities if name not in checked_paths
                )
        files = tuple(checked_paths.get(name, "") for name in tables) if supported else None
        if is_cold and files is not None and conn is not None:
            self.ensure_cold_r2(conn)
        if files is not None and receipts is not None:
            receipts[day.isoformat()] = payload
        return CheckedDay(
            files,
            settled,
            source_date=source_date(manifest),
            tables=tables,
            manifest=manifest,
        )

    def _matches_file(
        self,
        conn: duckdb.DuckDBPyConnection | None,
        path: str,
        identity: tuple[str, int],
        verify_digests: bool,
        *,
        present: set[str] | None = None,
        remote: bool | None = None,
    ) -> bool:
        digest, size = identity
        use_remote = self._is_remote_path(path) if remote is None else remote
        if not verify_digests:
            actual_size = (
                self._remote_file_size(conn, path, present=present)
                if use_remote
                else self.file_size(conn, path, present=present)
            )
            return actual_size == size
        if use_remote:
            assert conn is not None
            if present is not None and path not in present:
                return False
            actual = conn.execute(
                "SELECT size, sha256(content) FROM read_blob(?)", [path]
            ).fetchone()
            return actual == (size, digest)
        try:
            parquet = Path(path)
            info = parquet.stat()
            if not S_ISREG(info.st_mode) or info.st_size != size:
                return False
            with parquet.open("rb") as stream:
                return file_digest(stream, "sha256").hexdigest() == digest
        except (FileNotFoundError, IsADirectoryError, NotADirectoryError):
            return False


def remote_stretch_store_from_env(
    conn: duckdb.DuckDBPyConnection, *, io: StoreIO | None = None
) -> Store | None:
    """Configure an R2 Store for stretch days older than the local mirror, or return None."""
    root = os.environ.get("ENGINE_STRETCH_R2_ROOT", "")
    if not root:
        return None
    endpoint = os.environ.get("TRANSIT1_R2_ENDPOINT", "").removeprefix("https://").rstrip("/")
    key = os.environ.get("TRANSIT1_R2_READ_ACCESS_KEY_ID", "")
    secret = os.environ.get("TRANSIT1_R2_READ_SECRET_ACCESS_KEY", "")
    if not re.fullmatch(r"s3://[a-z0-9][a-z0-9.-]*", root.rstrip("/")) or not (
        _R2_ENDPOINT.fullmatch(endpoint) and key and secret
    ):
        raise ValueError("ENGINE_STRETCH_R2_ROOT needs an s3:// bucket and the R2 read key")
    load_httpfs(conn)
    conn.execute(
        """CREATE OR REPLACE SECRET stretch_r2 (
            TYPE s3, KEY_ID ?, SECRET ?, ENDPOINT ?, REGION 'auto', URL_STYLE 'path',
            USE_SSL true, SCOPE ?
        )""",
        [key, secret, endpoint, f"{root.rstrip('/')}/stretch/"],
    )
    return Store(root.rstrip("/"), s3_endpoint=endpoint, io=io)
