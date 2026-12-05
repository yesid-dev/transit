"""Merge the GTFS archives of a city's schedule endpoints into one deterministic archive.

A city may publish one schedule archive per mode. The merged archive holds every
member of every part. An entity (route, stop, trip, service or shape) that more
than one part publishes must be identical in each, including its stop times,
frequencies and calendar exceptions; otherwise the merge fails closed. The result
is stored without compression and with fixed metadata, so the same parts always
give the same bytes and checksum on every host.
"""

from __future__ import annotations

import csv
import zlib
from collections.abc import Iterator, Sequence
from hashlib import blake2b
from io import BytesIO, TextIOWrapper
from pathlib import PurePosixPath
from typing import BinaryIO
from zipfile import ZIP_STORED, BadZipFile, ZipFile, ZipInfo

from transit_ops.providers.schedule import InvalidScheduleEdition

# Members whose rows belong to one entity, named by the entity's ID column.
_ENTITIES: dict[str, tuple[str, str]] = {
    "agency.txt": ("agency", "agency_id"),
    "routes.txt": ("route", "route_id"),
    "stops.txt": ("stop", "stop_id"),
    "trips.txt": ("trip", "trip_id"),
    "stop_times.txt": ("trip", "trip_id"),
    "frequencies.txt": ("trip", "trip_id"),
    "calendar.txt": ("service", "service_id"),
    "calendar_dates.txt": ("service", "service_id"),
    "shapes.txt": ("shape", "shape_id"),
}
# One row describes the whole feed; the first part that has it supplies it.
_FIRST_PART_ONLY = frozenset({"feed_info.txt"})
_FIXED_TIME = (1980, 1, 1, 0, 0, 0)
_MASK = (1 << 128) - 1
_READ_ERRORS = (ValueError, OSError, BadZipFile, RuntimeError, csv.Error, zlib.error, EOFError)


def _members(archive: ZipFile, part: int) -> dict[str, str]:
    members: dict[str, str] = {}
    for name in archive.namelist():
        if name.endswith("/"):
            continue
        base = PurePosixPath(name).name.lower()
        if base in members:
            raise InvalidScheduleEdition(part, "duplicate_member_basename")
        members[base] = name
    return members


def _rows(archive: ZipFile, name: str) -> Iterator[tuple[list[str], list[str]]]:
    with TextIOWrapper(archive.open(name), encoding="utf-8-sig", newline="") as text:
        reader = csv.reader(text)
        header = [cell.strip() for cell in next(reader, [])]
        for row in reader:
            if any(cell.strip() for cell in row):
                cells = [cell.strip() for cell in row[: len(header)]]
                yield header, cells + [""] * (len(header) - len(cells))


def _header(archive: ZipFile, name: str) -> list[str]:
    with TextIOWrapper(archive.open(name), encoding="utf-8-sig", newline="") as text:
        return [cell.strip() for cell in next(csv.reader(text), [])]


def _identity(member: str, header: Sequence[str], cells: Sequence[str]) -> tuple[str, str] | None:
    """The entity a row belongs to; None for rows without an ID, kept once each."""
    if member not in _ENTITIES:
        return None
    entity, column = _ENTITIES[member]
    key = cells[header.index(column)] if column in header else ""
    return (entity, key) if key else None


def _canonical(member: str, header: Sequence[str], cells: Sequence[str]) -> bytes:
    """A row's content, independent of column order and of absent versus empty columns."""
    fields = sorted((column, value) for column, value in zip(header, cells, strict=True) if value)
    return repr((member, fields)).encode()


def _row_hash(member: str, header: Sequence[str], cells: Sequence[str]) -> int:
    return int.from_bytes(blake2b(_canonical(member, header, cells), digest_size=16).digest())


def merge_schedule_archives(parts: Sequence[bytes], output: BinaryIO) -> None:
    """Write the merged archive of ``parts``, given in their declared order."""
    try:
        archives = [ZipFile(BytesIO(part)) for part in parts]
    except _READ_ERRORS as error:
        raise InvalidScheduleEdition(0, "invalid_member") from error
    try:
        _merge(archives, output)
    except InvalidScheduleEdition:
        raise
    except _READ_ERRORS as error:
        raise InvalidScheduleEdition(0, "invalid_member") from error
    finally:
        for archive in archives:
            archive.close()


def merged_schedule_archive(parts: Sequence[bytes]) -> bytes:
    """The merged archive of ``parts`` as bytes; one part is returned unchanged."""
    if len(parts) == 1:
        return parts[0]
    output = BytesIO()
    merge_schedule_archives(parts, output)
    return output.getvalue()


def _merge(archives: Sequence[ZipFile], output: BinaryIO) -> None:
    members = [_members(archive, index) for index, archive in enumerate(archives)]
    # Pass 1: an order-independent digest of every entity's rows in every part.
    digests: dict[tuple[str, str], dict[int, int]] = {}
    for index, archive in enumerate(archives):
        for base, name in members[index].items():
            if base not in _ENTITIES:
                continue
            for header, cells in _rows(archive, name):
                if (identity := _identity(base, header, cells)) is None:
                    continue
                by_part = digests.setdefault(identity, {})
                by_part[index] = (by_part.get(index, 0) + _row_hash(base, header, cells)) & _MASK
    owners: dict[tuple[str, str], int] = {}
    for identity, by_part in digests.items():
        if len(set(by_part.values())) > 1:
            raise InvalidScheduleEdition(0, f"conflicting_{identity[0]}_ids")
        owners[identity] = min(by_part)
    # Pass 2: each entity from its first part, other rows once, union of columns.
    with ZipFile(output, "w", compression=ZIP_STORED) as merged:
        for base in sorted(set().union(*members)):
            info = ZipInfo(base, date_time=_FIXED_TIME)
            info.compress_type = ZIP_STORED
            info.create_system = 3
            info.external_attr = 0o644 << 16
            columns: list[str] = []
            for index, archive in enumerate(archives):
                if base in members[index]:
                    header = _header(archive, members[index][base])
                    columns.extend(column for column in header if column not in columns)
            seen: set[bytes] = set()
            with (
                merged.open(info, "w", force_zip64=True) as handle,
                TextIOWrapper(handle, encoding="utf-8", newline="") as text,
            ):
                writer = csv.writer(text, lineterminator="\n")
                writer.writerow(columns)
                for index, archive in enumerate(archives):
                    if base not in members[index]:
                        continue
                    for header, cells in _rows(archive, members[index][base]):
                        if (identity := _identity(base, header, cells)) is not None:
                            if owners[identity] != index:
                                continue
                        else:
                            canonical = _canonical(base, header, cells)
                            if canonical in seen:
                                continue
                            seen.add(canonical)
                        values = dict(zip(header, cells, strict=True))
                        writer.writerow([values.get(column, "") for column in columns])
                    if base in _FIRST_PART_ONLY:
                        break
