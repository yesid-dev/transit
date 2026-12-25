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
from typing import Any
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
    "transfers.txt": (
        "from_stop_id",
        "to_stop_id",
        "from_route_id",
        "to_route_id",
        "from_trip_id",
        "to_trip_id",
    ),
    "pathways.txt": ("from_stop_id", "to_stop_id"),
    "fare_rules.txt": ("route_id",),
    "stop_areas.txt": ("stop_id",),
    "attributions.txt": ("route_id", "trip_id"),
}


class ScheduleIdPrefixError(ValueError):
    """A declared static schedule ID prefix failed consistency or collision checks."""

    def __init__(self, reason: str, message: str) -> None:
        self.reason = reason
        super().__init__(message)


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
    """Apply a declared prefix pattern across one schedule edition and enforce consistency.

    Enforces three invariants in one place across every normalized column:
    1. Two distinct raw values never strip to the same normalized identifier.
    2. Once any ID matches, every normalized ID cell must match (no silent partial match).
    3. At most one distinct prefix may match across the edition.
    """

    normalizer: ScheduleIdNormalizer
    seen: int = 0
    matched: int = 0
    prefixes: set[str] = field(default_factory=set)
    _raw_by_normalized: dict[str, str] = field(default_factory=dict)

    def strip(self, value: str) -> str:
        self.seen += 1
        match = self.normalizer.pattern.match(value)
        if match is not None:
            end = match.end()
            if 0 < end < len(value):
                self.matched += 1
                if len(self.prefixes) < 10:
                    self.prefixes.add(value[:end])
                normalized = value[end:]
            else:
                normalized = value
        else:
            normalized = value
        previous = self._raw_by_normalized.get(normalized)
        if previous is None:
            self._raw_by_normalized[normalized] = value
        elif previous != value:
            raise ScheduleIdPrefixError(
                "id_prefix_collision",
                f"Distinct static schedule IDs {previous!r} and {value!r} "
                f"both normalize to {normalized!r}",
            )
        return normalized

    def strip_optional(self, value: str | None) -> str | None:
        return None if value is None else self.strip(value)

    def finish(
        self, logger: logging.Logger | None, *, provider_id: str
    ) -> dict[str, int | str | None]:
        """Validate edition-wide prefix consistency, log a summary, and return manifest metadata."""
        if self.seen == 0:
            return {"prefix": None, "matched_ids": 0}
        if self.matched == 0:
            if logger is not None:
                logger.warning(
                    "Declared schedule_id_prefix_pattern %r matched 0 of %d static schedule IDs "
                    "for %s; booking prefix format may have changed or been removed",
                    self.normalizer.source,
                    self.seen,
                    provider_id,
                )
            return {"prefix": None, "matched_ids": 0}
        if self.matched < self.seen:
            raise ScheduleIdPrefixError(
                "id_prefix_partial_match",
                f"Declared schedule_id_prefix_pattern {self.normalizer.source!r} matched only "
                f"{self.matched} of {self.seen} static schedule IDs for {provider_id}",
            )
        if len(self.prefixes) > 1:
            found = ", ".join(sorted(self.prefixes))
            raise ScheduleIdPrefixError(
                "id_prefix_multiple_prefixes",
                f"Declared schedule_id_prefix_pattern {self.normalizer.source!r} matched "
                f"multiple distinct prefixes ({found}) for {provider_id}",
            )
        prefix = next(iter(self.prefixes))
        if logger is not None:
            logger.info(
                "Normalized %d static schedule IDs for %s with booking prefix %r",
                self.matched,
                provider_id,
                prefix,
            )
        return {"prefix": prefix, "matched_ids": self.matched}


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

    def route_tracker(self) -> RouteIdPrefixTracker:
        return RouteIdPrefixTracker(self)


@dataclass
class RouteIdPrefixTracker:
    """Strip a declared edition prefix from route IDs only, across one schedule edition.

    Some publishers rotate a prefix on route_id with every timetable period
    (``11260127-LW``, then ``01270427-LW``) while trip, stop, service and shape IDs
    stay bare, and a transition edition lists the same route under both prefixes.
    Unlike :class:`PrefixMatchTracker`, several distinct prefixes and unprefixed
    route IDs are allowed. Two routes.txt rows that strip to the same route ID are
    one route: the first row in file order is kept, and the rows must agree on
    route_type.
    """

    normalizer: ScheduleIdNormalizer
    seen: int = 0
    matched: int = 0
    prefixes: set[str] = field(default_factory=set)
    _kept: dict[str, tuple[str, object]] = field(default_factory=dict)

    def strip(self, value: str) -> str:
        self.seen += 1
        match = self.normalizer.pattern.match(value)
        if match is None:
            return value
        end = match.end()
        if end >= len(value):
            raise ScheduleIdPrefixError(
                "route_id_prefix_empty",
                f"Declared route_id_prefix_pattern {self.normalizer.source!r} leaves "
                f"nothing of route ID {value!r}",
            )
        self.matched += 1
        if len(self.prefixes) < 10:
            self.prefixes.add(value[:end])
        return value[end:]

    def keep_route(self, raw_route_id: str, route_id: str, route_type: object) -> bool:
        """Register one routes.txt row by its stripped ID. False for a repeat of a kept route."""
        kept = self._kept.get(route_id)
        if kept is None:
            self._kept[route_id] = (raw_route_id, route_type)
            return True
        first, first_type = kept
        if first_type != route_type:
            raise ScheduleIdPrefixError(
                "route_id_prefix_conflict",
                f"Route IDs {first!r} and {raw_route_id!r} both normalize to {route_id!r} "
                f"but disagree on route_type ({first_type!r} and {route_type!r})",
            )
        return False

    def finish(
        self, logger: logging.Logger | None, *, provider_id: str
    ) -> dict[str, int | list[str]]:
        """Log how many route IDs lost a prefix and return a summary."""
        if self.seen and not self.matched and logger is not None:
            logger.warning(
                "Declared route_id_prefix_pattern %r matched 0 of %d route IDs for %s; "
                "the route prefix format may have changed or been removed",
                self.normalizer.source,
                self.seen,
                provider_id,
            )
        elif self.matched and logger is not None:
            logger.info(
                "Normalized %d route IDs for %s with route prefixes %s",
                self.matched,
                provider_id,
                ", ".join(sorted(self.prefixes)),
            )
        return {"prefixes": sorted(self.prefixes), "matched_ids": self.matched}


def strip_route_ids(
    rows: list[dict[str, Any]],
    trips: list[dict[str, Any]],
    tracker: RouteIdPrefixTracker,
) -> list[dict[str, Any]]:
    """Strip route IDs in parsed routes and trips rows; one routes row per stripped ID."""
    kept = []
    for row in rows:
        raw = row["route_id"]
        row["route_id"] = tracker.strip(raw)
        if tracker.keep_route(raw, row["route_id"], row["route_type"]):
            kept.append(row)
    for trip in trips:
        trip["route_id"] = tracker.strip(trip["route_id"])
    return kept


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
    tracker.finish(logger, provider_id=provider_id)
    return tracker
