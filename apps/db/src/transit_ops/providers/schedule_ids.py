"""Declared booking-code prefix normalization for static GTFS identifiers."""

from __future__ import annotations

import csv
import logging
import re
import shutil
from collections.abc import Collection, Mapping
from dataclasses import dataclass, field
from io import TextIOWrapper
from pathlib import Path, PurePosixPath
from zipfile import ZIP_DEFLATED, ZipFile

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
}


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


@dataclass
class PrefixMatchTracker:
    """Apply a declared prefix pattern across one schedule edition and track matches."""

    normalizer: ScheduleIdNormalizer
    seen: int = 0
    matched: int = 0
    prefixes: set[str] = field(default_factory=set)

    def strip(self, value: str) -> str:
        self.seen += 1
        match = self.normalizer.pattern.match(value)
        if match is None:
            return value
        end = match.end()
        if end == 0 or end >= len(value):
            return value
        self.matched += 1
        if len(self.prefixes) < 10:
            self.prefixes.add(value[:end])
        return value[end:]

    def strip_optional(self, value: str | None) -> str | None:
        return None if value is None else self.strip(value)

    def warn_if_unmatched(self, logger: logging.Logger, *, provider_id: str) -> bool:
        """Log a warning when a declared pattern matched zero IDs; return whether it matched."""
        if self.seen > 0 and self.matched == 0:
            logger.warning(
                "Declared schedule_id_prefix_pattern %r matched 0 of %d static schedule IDs "
                "for %s; booking prefix format may have changed or been removed",
                self.normalizer.source,
                self.seen,
                provider_id,
            )
            return False
        return True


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


def rewrite_schedule_zip_ids(
    source: Path,
    target: Path,
    normalizer: ScheduleIdNormalizer,
    *,
    provider_id: str,
    drop_members: Collection[str] = (),
    logger: logging.Logger | None = None,
) -> PrefixMatchTracker:
    """Copy a GTFS archive while normalizing declared prefix IDs in core CSV tables."""
    dropped = {name.lower() for name in drop_members}
    tracker = normalizer.tracker()
    with ZipFile(source) as archive, ZipFile(target, "w", ZIP_DEFLATED, compresslevel=1) as copy:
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
                indices = tuple(
                    idx for idx, col in enumerate(header) if col.strip() in id_columns
                )
                if not indices:
                    for row in csv_reader:
                        csv_writer.writerow(row)
                    continue
                for row in csv_reader:
                    row_len = len(row)
                    for idx in indices:
                        if idx < row_len:
                            cell = row[idx].strip()
                            if cell:
                                row[idx] = tracker.strip(cell)
                    csv_writer.writerow(row)
    if logger is not None:
        tracker.warn_if_unmatched(logger, provider_id=provider_id)
    return tracker
