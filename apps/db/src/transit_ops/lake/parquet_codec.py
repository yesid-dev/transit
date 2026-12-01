"""Typed Parquet encoding with single-pass DuckDB write and readback verification."""

import csv
import hashlib
import io
import json
import os
from collections.abc import Iterable, Mapping
from dataclasses import asdict, dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Final, Literal

import duckdb

from transit_ops.lake.table_schema import TableSchema

CSV_OPTIONS = (
    "auto_detect=false, header=true, delim=',', quote='\"', escape='\"', nullstr='', "
    "allow_quoted_nulls=false, strict_mode=true, ignore_errors=false, hive_partitioning=false, "
    "max_line_size=2097152"
)


class CsvHeaderMismatch(ValueError):
    """The CSV header differs from the ordered schema."""


class InvalidCsvValue(ValueError):
    """A CSV record or column value is malformed or unsupported."""


class RequiredValueMissing(ValueError):
    """A required column contains NULL."""


@dataclass(frozen=True)
class ParquetCodec:
    compression: Literal["zstd"] = "zstd"
    level: int = 9
    row_group_rows: int = 122_880


DEFAULT_CODEC: Final = ParquetCodec()
MAX_ROW_GROUP_ROWS: Final = 122_880
MEMORY_LIMIT = "256MiB"


@dataclass(frozen=True)
class WrittenWindow:
    path: Path
    rows: int
    byte_size: int
    sha256: str
    content_sha256: str
    content_bytes: int
    schema: TableSchema
    codec: ParquetCodec
    writer_version: str

    def details(self) -> dict[str, object]:
        return dict(
            codec="parquet",
            codec_params=asdict(self.codec),
            writer="duckdb",
            writer_version=self.writer_version,
            schema_sha256=self.schema.columns_sha256(),
            content_digest="canonical_csv_sha256",
        )


class HashingCsvSink:
    """Stream CSV rows to disk while tracking SHA-256, byte size, and row count in one pass."""

    def __init__(self, path: Path, columns: Iterable[str]) -> None:
        self.path = path
        self._file = path.open("wb")
        self._digest = hashlib.sha256()
        self.byte_size = 0
        self.rows = 0
        self._buffer = io.StringIO()
        self._writer = csv.writer(self._buffer, lineterminator="\n")
        self._write_line(columns)

    def _write_line(self, values: Iterable[object]) -> None:
        self._buffer.seek(0)
        self._buffer.truncate(0)
        self._writer.writerow(values)
        encoded = self._buffer.getvalue().encode("utf-8")
        self._file.write(encoded)
        self._digest.update(encoded)
        self.byte_size += len(encoded)

    def writerow(self, row: Iterable[object]) -> None:
        self._write_line(row)
        self.rows += 1

    def writerows(self, rows: Iterable[Iterable[object]]) -> None:
        for row in rows:
            self.writerow(row)

    @property
    def content_digest(self) -> tuple[str, int]:
        return self._digest.hexdigest(), self.byte_size

    def close(self) -> None:
        self._file.close()

    def __enter__(self) -> "HashingCsvSink":
        return self

    def __exit__(self, *_: object) -> None:
        self.close()


def connect(temp_dir: Path) -> duckdb.DuckDBPyConnection:
    connection = duckdb.connect(
        database=":memory:",
        config={
            "threads": 1,
            "preserve_insertion_order": True,
            "autoinstall_known_extensions": False,
            "autoload_known_extensions": False,
            "temp_directory": str(temp_dir),
            "memory_limit": MEMORY_LIMIT,
            "max_temp_directory_size": "20GiB",
        },
    )
    try:
        connection.execute("SET TimeZone='UTC'")
    except Exception:
        connection.close()
        raise
    return connection


def read_canonical_csv(
    connection: duckdb.DuckDBPyConnection,
    csv_path: Path,
    schema: TableSchema,
) -> duckdb.DuckDBPyRelation:
    """Read typed CSV rows in order with strict conversion."""
    _literal_path(csv_path)
    return connection.sql(
        # Serial vector batching preserves legacy Parquet row-group boundaries
        # and object bytes when the CSV buffer is smaller than the input.
        f"SELECT * FROM read_csv(?, columns=?, {CSV_OPTIONS}, parallel=false)",
        params=[str(csv_path), schema.duckdb_types()],
    )


def _digest(path: Path, header: bytes | None = None) -> tuple[str, int]:
    digest, size = hashlib.sha256(), 0
    with path.open("rb") as source:
        if header is not None:
            first = source.readline()
            if first != header:
                raise CsvHeaderMismatch(f"Expected header {header!r}, got {first!r}")
            digest.update(first)
            size += len(first)
        while chunk := source.read(1024 * 1024):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def _metadata(
    metadata: Mapping[str, str], schema: TableSchema, content: str, count: int, codec: ParquetCodec
) -> dict[str, str]:
    return dict(
        metadata,
        **{
            "transit.schema": schema.to_json().decode(),
            "transit.content_sha256": content,
            "transit.rows": str(count),
            "transit.codec": json.dumps(asdict(codec), sort_keys=True, separators=(",", ":")),
        },
    )


def _check_parquet_types(
    connection: duckdb.DuckDBPyConnection, path: Path, schema: TableSchema
) -> None:
    physical = connection.execute(
        "SELECT name, type, duckdb_type, logical_type FROM parquet_schema(?) ORDER BY column_id",
        [str(path)],
    ).fetchall()[1:]
    types = schema.duckdb_types()
    if [row[0] for row in physical] != list(types) or [
        duckdb.sqltype(row[2]) for row in physical
    ] != [duckdb.sqltype(value) for value in types.values()]:
        raise ValueError("Parquet column names, order or types differ from schema")
    for row in physical:
        if row[2].startswith("TIMESTAMP") and (
            row[1] != "INT64" or "MICROS=MicroSeconds()" not in (row[3] or "")
        ):
            raise ValueError("Parquet timestamp storage must use microseconds")


def _readback(
    connection: duckdb.DuckDBPyConnection,
    path: Path,
    schema: TableSchema,
    expected_rows: int,
) -> int:
    """Verify row count, NOT NULL constraints, and physical types in one Parquet scan."""
    _check_parquet_types(connection, path, schema)
    required = [column.name for column in schema.columns if column.not_null]
    null_checks = [
        'count(*) - count("' + name.replace('"', '""') + '")' for name in required
    ]
    select = ", ".join(["count(*)", *null_checks])
    row = connection.execute(
        f"SELECT {select} FROM read_parquet(?, hive_partitioning=false)", [str(path)]
    ).fetchone()
    assert row is not None
    actual_rows = int(row[0])
    for name, null_count in zip(required, row[1:], strict=True):
        if int(null_count) > 0:
            raise RequiredValueMissing(name)
    if actual_rows != expected_rows:
        raise ValueError(f"Parquet has {actual_rows} rows; expected {expected_rows}")
    return actual_rows


def _literal_path(path: Path) -> None:
    if any(character in str(path) for character in "*?[]{}"):
        raise ValueError(f"Glob characters in path: {path}")


def write_window(
    csv_path: Path,
    schema: TableSchema,
    parquet_path: Path,
    *,
    metadata: Mapping[str, str],
    temp_dir: Path,
    codec: ParquetCodec = DEFAULT_CODEC,
    content_digest: tuple[str, int] | None = None,
    row_count: int | None = None,
) -> WrittenWindow:
    if type(codec.row_group_rows) is not int or not 1 <= codec.row_group_rows <= MAX_ROW_GROUP_ROWS:
        raise ValueError(f"row_group_rows must be between 1 and {MAX_ROW_GROUP_ROWS}")
    for path in (csv_path, parquet_path, temp_dir):
        _literal_path(path)
    if parquet_path.exists():
        raise FileExistsError(parquet_path)
    if any(key.startswith("transit.") for key in metadata):
        raise ValueError("Caller metadata cannot use the transit. prefix")
    with TemporaryDirectory(prefix=".transit-", dir=parquet_path.parent) as directory:
        output = Path(directory) / "window.parquet"
        if content_digest is None:
            content, content_bytes = _digest(
                csv_path, (",".join(column.name for column in schema.columns) + "\n").encode()
            )
        else:
            content, content_bytes = content_digest
        with connect(temp_dir) as connection:
            try:
                relation = read_canonical_csv(connection, csv_path, schema)
                count = (
                    row_count
                    if row_count is not None
                    else int(relation.aggregate("count(*)").fetchall()[0][0])
                )
                kv = _metadata(metadata, schema, content, count, codec)
                relation.create_view("window_rows")
                connection.execute(
                    "COPY (SELECT * FROM window_rows) TO ? (FORMAT parquet, "
                    "COMPRESSION zstd, COMPRESSION_LEVEL ?, ROW_GROUP_SIZE ?, KV_METADATA ?)",
                    [
                        str(output),
                        codec.level,
                        codec.row_group_rows,
                        dict(sorted(kv.items())),
                    ],
                )
            except duckdb.Error as error:
                raise InvalidCsvValue(str(error)) from error
            count = _readback(connection, output, schema, count)
        sha256, byte_size = _digest(output)
        os.link(output, parquet_path)
        return WrittenWindow(
            parquet_path,
            count,
            byte_size,
            sha256,
            content,
            content_bytes,
            schema,
            codec,
            duckdb.__version__,
        )


def stage_table_parquet(
    name: str,
    schema: TableSchema,
    rows: Iterable[Iterable[object]],
    staged: Path,
    temporary: Path,
    metadata: Mapping[str, str],
    *,
    content_named: bool = False,
) -> WrittenWindow:
    """Stream rows through a hashing CSV sink into a verified Parquet file."""
    source = temporary / f"{name}.csv"
    with HashingCsvSink(source, (column.name for column in schema.columns)) as sink:
        sink.writerows(rows)
    target = staged / f"{name}.parquet"
    window = write_window(
        source,
        schema,
        target,
        metadata=metadata,
        temp_dir=temporary,
        content_digest=sink.content_digest,
        row_count=sink.rows,
    )
    source.unlink()
    if content_named:
        named = target.rename(staged / f"{name}-{window.sha256[:16]}.parquet")
        return WrittenWindow(
            named,
            window.rows,
            window.byte_size,
            window.sha256,
            window.content_sha256,
            window.content_bytes,
            window.schema,
            window.codec,
            window.writer_version,
        )
    return window
