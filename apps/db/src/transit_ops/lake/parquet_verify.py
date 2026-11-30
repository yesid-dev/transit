"""Check a Parquet window against its canonical CSV digests, metadata, types and row count."""

import hashlib
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import duckdb

from transit_ops.lake import wide_rows
from transit_ops.lake.parquet_codec import MAX_ROW_GROUP_ROWS, connect, read_canonical_csv
from transit_ops.lake.table_schema import TableSchema


@dataclass(frozen=True)
class Expected:
    content_sha256: str
    rows: int
    object_sha256: str | None


@dataclass(frozen=True)
class FileChecks:
    rows: int
    content_sha256: str
    object_sha256: str
    object_bytes: int
    schema_sha256: str
    checked_with: str


Reason = Literal[
    "content_digest",
    "object_digest",
    "rows",
    "schema",
    "metadata",
    "types",
]


class CopyDiffers(ValueError):
    def __init__(self, reason: Reason, detail: str) -> None:
        self.reason, self.detail = reason, detail
        super().__init__(f"{reason}: {detail}")


def _literal_path(path: Path) -> None:
    if any(character in str(path) for character in "*?[]{}"):
        raise ValueError(f"Glob characters in path: {path}")


def _digest(path: Path) -> tuple[str, int]:
    digest, size = hashlib.sha256(), 0
    with path.open("rb") as source:
        while chunk := source.read(64 * 1024):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def _check_types(connection: duckdb.DuckDBPyConnection, path: Path, schema: TableSchema) -> None:
    physical = connection.execute(
        "SELECT name, type, duckdb_type, logical_type FROM parquet_schema(?) ORDER BY column_id",
        [str(path)],
    ).fetchall()[1:]
    types = schema.duckdb_types()
    if [row[0] for row in physical] != list(types) or [
        duckdb.sqltype(row[2]) for row in physical
    ] != [duckdb.sqltype(value) for value in types.values()]:
        raise CopyDiffers("types", "Parquet column names, order or types differ")
    for row in physical:
        if row[2].startswith("TIMESTAMP") and (
            row[1] != "INT64" or "MICROS=MicroSeconds()" not in (row[3] or "")
        ):
            raise CopyDiffers("types", "Parquet timestamp storage must use microseconds")


def check_window_files(
    csv_path: Path,
    parquet_path: Path,
    schema: TableSchema,
    *,
    expect: Expected,
    temp_dir: Path,
    validate_csv_input: bool = True,
) -> FileChecks:
    """Check digests, metadata, ordered types and counts, without claiming equality.

    Callers must keep both files unchanged throughout the checks.
    """
    for path in (csv_path, parquet_path, temp_dir):
        _literal_path(path)
    with wide_rows.window_layout(csv_path, temp_dir, MAX_ROW_GROUP_ROWS) as layout:
        return _check_files(
            csv_path,
            parquet_path,
            schema,
            expect,
            temp_dir,
            layout,
            validate_csv_input=validate_csv_input,
        )


def _check_files(
    csv_path: Path,
    parquet_path: Path,
    schema: TableSchema,
    expect: Expected,
    temp_dir: Path,
    layout: wide_rows.Layout | None,
    *,
    validate_csv_input: bool = True,
) -> FileChecks:
    content, _ = _digest(csv_path)
    if content != expect.content_sha256:
        raise CopyDiffers("content_digest", "CSV SHA-256 differs from expected")
    object_sha, object_bytes = _digest(parquet_path)
    if expect.object_sha256 is not None and object_sha != expect.object_sha256:
        raise CopyDiffers("object_digest", "Parquet SHA-256 differs from expected")
    with csv_path.open("rb") as source:
        if (
            source.readline()
            != (",".join(column.name for column in schema.columns) + "\n").encode()
        ):
            raise CopyDiffers("schema", "CSV header differs from schema")
    with connect(temp_dir) as connection:
        try:
            metadata = dict(
                connection.execute(
                    "SELECT key, value FROM parquet_kv_metadata(?)", [str(parquet_path)]
                ).fetchall()
            )
        except duckdb.InvalidInputException as error:
            raise CopyDiffers("metadata", "Unreadable Parquet metadata") from error
        for key, value in {
            b"transit.schema": schema.to_json(),
            b"transit.content_sha256": expect.content_sha256.encode(),
            b"transit.rows": str(expect.rows).encode(),
        }.items():
            if metadata.get(key) != value:
                raise CopyDiffers("metadata", f"{key.decode()} differs from expected")
        _check_types(connection, parquet_path, schema)
        parquet = connection.read_parquet(str(parquet_path), hive_partitioning=False)
        csv = read_canonical_csv(
            connection, csv_path, schema, layout=layout, validate=validate_csv_input
        )
        for name, relation in (("CSV", csv), ("Parquet", parquet)):
            count = int(relation.aggregate("count(*)").fetchall()[0][0])
            if count != expect.rows:
                raise CopyDiffers("rows", f"{name} has {count} rows; expected {expect.rows}")
    return FileChecks(
        expect.rows, content, object_sha, object_bytes, schema.columns_sha256(), duckdb.__version__
    )
