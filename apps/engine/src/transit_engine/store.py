import os
import re
from contextlib import nullcontext
from dataclasses import dataclass
from datetime import date
from hashlib import file_digest, sha256
from pathlib import Path
from stat import S_ISREG
from typing import Any, Self

import duckdb

from transit_engine.cancellation import check_query
from transit_engine.clean_manifest import (
    ALERT_VERSION,
    ALERTS,
    SEGMENT_RUNS_VERSION,
    STOP_EVENTS,
    STRETCH_VERSION,
    TRIP_DAYS,
    parse_manifest,
    source_date,
)
from transit_engine.partials import PartialResults

DEFAULT_CLEANING_VERSION = SEGMENT_RUNS_VERSION
CITY = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
_PUNCTUALITY_FILES = (STOP_EVENTS, TRIP_DAYS)
_STRETCH_MONTH_FOLDER = re.compile(r"[0-9]{4}-(?:0[1-9]|1[0-2])-.+")


def env_int(name: str, default: int, *, minimum: int = 1) -> int:
    value = int(os.environ.get(name, str(default)))
    if value < minimum:
        raise ValueError(f"{name} must be at least {minimum}")
    return value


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
class Store:
    root: str
    cleaning_version: int = DEFAULT_CLEANING_VERSION
    memory_mib: int = 256
    threads: int = 1
    s3_endpoint: str | None = None
    partial_results: PartialResults | None = None
    temp_dir: str | None = None
    max_temp_mib: int = 2048

    @classmethod
    def from_env(cls) -> Self:
        root = os.environ.get("ENGINE_CLEAN_ROOT", "./clean-days")
        endpoint = os.environ.get("ENGINE_S3_ENDPOINT")
        if root.startswith("s3://"):
            if not re.fullmatch(r"s3://[a-z0-9][a-z0-9.-]*(/[a-zA-Z0-9._/-]+)?/?", root):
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
        raw_temp_dir = (os.environ.get("ENGINE_TEMP_DIR") or "").strip()
        temp_dir = Path(raw_temp_dir).resolve().as_posix() if raw_temp_dir else None
        max_temp_mib = env_int("ENGINE_MAX_TEMP_MIB", 2048) if temp_dir else 0
        return cls(
            root,
            env_int("ENGINE_CLEANING_VERSION", DEFAULT_CLEANING_VERSION),
            env_int("ENGINE_QUERY_MEMORY_MIB", 256),
            env_int("ENGINE_QUERY_THREADS", 1),
            endpoint,
            temp_dir=temp_dir,
            max_temp_mib=max_temp_mib,
        )

    def connect(self) -> duckdb.DuckDBPyConnection:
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
            },
        )
        if self.s3_endpoint:
            try:
                conn.execute("LOAD httpfs")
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

    def mirror_stamp(self) -> Path:
        return Path(self.root) / f".record-v{self.cleaning_version}"

    def list_glob(
        self, conn: duckdb.DuckDBPyConnection | None, directory: str, pattern: str
    ) -> list[str]:
        if self.s3_endpoint:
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
        if self.s3_endpoint:
            assert conn is not None
            if present is not None:
                if path not in present:
                    return None
            elif not conn.execute("SELECT file FROM glob(?)", [path]).fetchone():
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
        if self.s3_endpoint:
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
        connection = self.connect() if self.s3_endpoint else nullcontext(None)
        with connection as conn:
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
        return None

    def files(
        self,
        conn: duckdb.DuckDBPyConnection | None,
        city: str,
        day: date,
        tables: tuple[str, ...] = _PUNCTUALITY_FILES,
        *,
        allow_untracked_alerts: bool = False,
        receipts: dict[str, bytes] | None = None,
    ) -> tuple[str, ...] | None:
        """An empty alert path represents an explicit not-tracked receipt when allowed."""
        return self._checked_files(
            conn,
            city,
            day,
            tables,
            verify_digests=False,
            allow_untracked_alerts=allow_untracked_alerts,
            receipts=receipts,
        ).files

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
        if check_all is None:
            check_all = self.s3_endpoint is None
        directory = f"{self.root.rstrip('/')}/{city}/{day.isoformat()}/v{self.cleaning_version}"
        payload, present = self.probe_directory(conn, directory) if probed is None else probed
        if payload is None:
            return CheckedDay(None, False)
        parsed = parse_manifest(payload, city, day.isoformat(), str(self.cleaning_version))
        if parsed is None:
            return CheckedDay(None, False)
        manifest, identities = parsed
        if not identities:
            return CheckedDay(None, True, manifest["status"], manifest=manifest)
        if preferred_tables and all(name in identities for name in preferred_tables):
            tables = preferred_tables
        checked_paths: dict[str, str] = {}
        supported = True
        for name in tables:
            if name in identities:
                checked_paths[name] = f"{directory}/{name}"
            elif not (
                name == ALERTS
                and allow_untracked_alerts
                and self.cleaning_version >= ALERT_VERSION
            ):
                supported = False
        if check_all and ALERTS in identities:
            checked_paths[ALERTS] = f"{directory}/{ALERTS}"

        def matches(name: str) -> bool:
            path = f"{directory}/{name}"
            return self._matches_file(conn, path, identities[name], verify_digests, present=present)

        for name in checked_paths:
            check_query()
            if not matches(name):
                return CheckedDay(None, False, invalid_table=name)
        settled = (not check_all and supported) or all(
            matches(name) for name in identities if name not in checked_paths
        )
        files = tuple(checked_paths.get(name, "") for name in tables) if supported else None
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
    ) -> bool:
        digest, size = identity
        if not verify_digests:
            return self.file_size(conn, path, present=present) == size
        if self.s3_endpoint:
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
