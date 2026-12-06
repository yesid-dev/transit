"""Decide which schedule edition is in force for one provider and service day.

All edition discovery, lookback over older editions, calendar-span checking,
split-endpoint merged resolution, and checksum-pinned archive lookup live here
behind one small interface.
"""

from __future__ import annotations

import csv
import hashlib
import json
import re
import zlib
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any, Literal, overload
from zipfile import BadZipFile
from zoneinfo import ZoneInfo

from transit_ops.core.models import ProviderManifest
from transit_ops.ingestion.storage import BronzeStorage
from transit_ops.providers.schedule import InvalidScheduleEdition
from transit_ops.providers.schedule_archive import archive_service_span
from transit_ops.providers.schedule_merge import merged_schedule_archive
from transit_ops.s3 import ObjectStorageError

# Older editions examined, beyond the newest, for one whose calendar reaches a date.
CALENDAR_LOOKBACK_EDITIONS = 14

type Span = tuple[date, date] | None
type SpanOf = Callable[[Edition], Span]
type CandidateOutcome = Literal[
    "selected_in_span",
    "selected_merged",
    "selected_fallback",
    "selected_unreadable_newest",
    "out_of_span",
    "no_calendar_span",
    "unreadable",
    "rejected",
]
type ChoiceReason = Literal["in_span", "merged", "fallback", "unreadable_newest"]

_ORIGINAL = re.compile(r"([0-9]{4}-[0-9]{2}-[0-9]{2})/([0-9]{8}T[0-9]{12}Z)__([0-9a-f]{12})__[^/]+")
_ZIP = re.compile(r"([0-9a-f]{64})\.zip")
_SPAN_READ_ERRORS: tuple[type[BaseException], ...] = (
    ValueError,
    BadZipFile,
    EOFError,
    RuntimeError,
    zlib.error,
    csv.Error,
)


@dataclass(frozen=True)
class Edition:
    """One schedule archive, or the merge of one archive per schedule endpoint.

    A merged edition reads and checks each part, in declared endpoint order; its
    ``sha256`` names the combination, and the merged archive's own checksum pins
    the day.
    """

    key: str
    sha256: str
    original_key: str | None = None
    parts: tuple[Edition, ...] = ()
    # Per endpoint, its archives on or before the day, newest first. A merged
    # edition picks each endpoint's archive in force on the date it serves.
    history: tuple[tuple[Edition, ...], ...] = ()


@dataclass(frozen=True, slots=True)
class ExaminedCandidate:
    """One candidate edition inspected while deciding the edition in force."""

    effective_date: date
    edition: Edition
    outcome: CandidateOutcome
    span: Span = None


@dataclass(frozen=True, slots=True)
class EditionChoice[T]:
    """The schedule edition chosen for one service day and the candidates inspected."""

    effective_date: date
    edition: Edition
    value: T
    reason: ChoiceReason
    examined: tuple[ExaminedCandidate, ...]


def merged_edition(
    parts: Sequence[Edition], history: tuple[tuple[Edition, ...], ...] = ()
) -> Edition:
    """The edition merging ``parts``, one per schedule endpoint in declared order."""
    identity = "\n".join(f"{part.key}:{part.sha256}" for part in parts)
    newest = max(parts, key=lambda part: (part.original_key or part.key).rsplit("/", 1)[-1])
    return Edition(
        "+".join(part.key for part in parts),
        hashlib.sha256(identity.encode()).hexdigest()[:12],
        newest.original_key or newest.key,
        tuple(parts),
        history,
    )


def edition_index(value: object, provider: str) -> dict[date, Edition]:
    """Parse and validate a pinned schedule ``editions.json`` document."""
    if not isinstance(value, dict) or value.get("provider") != provider:
        raise ValueError("Schedule index must name the selected provider")
    records = value.get("editions")
    if not isinstance(records, list) or not records:
        raise ValueError("Schedule index must supply a nonempty editions list")
    editions: dict[date, Edition] = {}
    for record in records:
        if not isinstance(record, dict) or not all(
            isinstance(record.get(key), str) for key in ("effective_date", "path", "sha256")
        ):
            raise ValueError("Each edition needs effective_date, path and sha256 strings")
        effective = date.fromisoformat(record["effective_date"])
        if effective in editions:
            raise ValueError(f"Competing schedule editions effective {effective}")
        if not re.fullmatch(r"[0-9a-f]{64}", record["sha256"]):
            raise ValueError(f"Invalid schedule checksum for {effective}")
        editions[effective] = Edition(record["path"], record["sha256"])
    return editions


def discover_editions(
    storage: BronzeStorage, prefix: str, declaration: ProviderManifest
) -> dict[date, tuple[Edition, ...]]:
    """List dated schedule editions from pinned archive index or Bronze originals."""
    provider = declaration.provider
    archive = f"{prefix}archive/v1/schedules/{provider.provider_id}/"
    index = archive + "editions.json"
    if storage.exists(index):
        pinned = edition_index(json.loads(storage.read_bytes(index)), provider.provider_id)
        for edition in pinned.values():
            if edition.key != f"{edition.sha256}.zip":
                raise ValueError("Archive edition index paths must be sibling checksum ZIPs")
        return {
            day: (Edition(archive + edition.key, edition.sha256),)
            for day, edition in pinned.items()
        }

    archived: dict[str, list[Edition]] = {}
    for key in storage.list_keys(archive):
        if match := _ZIP.fullmatch(key.removeprefix(archive)):
            archived.setdefault(match[1][:12], []).append(Edition(key, match[1]))
    zone = ZoneInfo(provider.timezone)
    by_endpoint: dict[str, dict[date, dict[datetime, Edition]]] = {}
    for endpoint, feed in declaration.feeds.items():
        if not feed.is_enabled or feed.feed_kind.value != "static_schedule":
            continue
        originals = by_endpoint.setdefault(endpoint, {})
        original = f"{prefix}{provider.provider_id}/{endpoint}/ingested_at_utc="
        for key in storage.list_keys(original):
            if not (match := _ORIGINAL.fullmatch(key.removeprefix(original))):
                continue
            observed = datetime.strptime(match[2], "%Y%m%dT%H%M%S%fZ").replace(tzinfo=UTC)
            if observed.date().isoformat() != match[1]:
                raise ValueError(f"Schedule timestamp disagrees with Bronze partition: {key}")
            day = observed.astimezone(zone).date()
            candidates = archived.get(match[3], [])
            edition = (
                Edition(candidates[0].key, candidates[0].sha256, key)
                if len(candidates) == 1
                else Edition(key, match[3], key)
            )
            observations = originals.setdefault(day, {})
            previous = observations.setdefault(observed, edition)
            if (previous.key, previous.sha256) != (edition.key, edition.sha256):
                raise ValueError(f"Competing schedule editions observed at {observed.isoformat()}")
    if not any(by_endpoint.values()):
        raise ValueError("No dated Bronze schedule originals or archive editions.json found")
    if len(by_endpoint) == 1:
        (originals,) = by_endpoint.values()
        return {
            day: tuple(observations[stamp] for stamp in sorted(observations, reverse=True))
            for day, observations in originals.items()
        }
    return _merged_editions(by_endpoint)


def _merged_editions(
    by_endpoint: dict[str, dict[date, dict[datetime, Edition]]],
) -> dict[date, tuple[Edition, ...]]:
    """One merged edition per local day once every schedule endpoint has an archive.

    Each day combines every endpoint's newest archive observed on or before it, in
    declared endpoint order, so a new archive from any endpoint starts a new edition.
    It keeps each endpoint's earlier archives, so one published ahead of its service
    gives way, for that endpoint alone, to the archive still running.
    """
    observed = {
        endpoint: sorted(
            (local_day, stamp, edition)
            for local_day, observations in originals.items()
            for stamp, edition in observations.items()
        )
        for endpoint, originals in by_endpoint.items()
    }
    days = sorted({day for originals in by_endpoint.values() for day in originals})
    editions: dict[date, tuple[Edition, ...]] = {}
    for day in days:
        history: list[tuple[Edition, ...]] = []
        for endpoint in by_endpoint:
            current = [
                edition
                for local, _, edition in sorted(observed[endpoint], reverse=True)
                if local <= day
            ]
            if not current:
                break
            history.append(tuple(current[: CALENDAR_LOOKBACK_EDITIONS + 1]))
        else:
            editions[day] = (merged_edition([items[0] for items in history], tuple(history)),)
    if not editions:
        raise ValueError("Every schedule endpoint needs an archive before a merged edition")
    return editions


def _part_bytes(edition: Edition, read: Callable[[str], bytes]) -> list[bytes]:
    payloads = []
    for ident, part in enumerate(edition.parts, 1):
        payload = read(part.key)
        if not hashlib.sha256(payload).hexdigest().startswith(part.sha256):
            raise InvalidScheduleEdition(ident, "checksum_mismatch")
        payloads.append(payload)
    return payloads


def edition_bytes(edition: Edition, read: Callable[[str], bytes]) -> bytes:
    """The archive of a single edition, or the merged archive of its checked parts."""
    if not edition.parts:
        return read(edition.key)
    return merged_schedule_archive(_part_bytes(edition, read))


def _span_covers(span: Span, day: date) -> bool:
    return span is not None and span[0] <= day <= span[1]


def _raising_span_reader(
    read: Callable[[str], bytes], cache: dict[Edition, Span] | None = None
) -> SpanOf:
    """Read calendar spans, caching valid results and raising archive errors."""
    spans = cache if cache is not None else {}

    def span_of(edition: Edition) -> Span:
        if edition not in spans:
            try:
                spans[edition] = archive_service_span(read(edition.key))
            except ObjectStorageError:
                raise
        return spans[edition]

    return span_of


def _safe_span_reader(
    span_of: SpanOf,
    span_errors: tuple[type[BaseException], ...],
    *,
    propagate_storage_error: bool = False,
    cache: dict[Edition, Span] | None = None,
) -> SpanOf:
    """Wrap ``span_of`` so unreadable archive errors yield ``None`` instead of raising."""
    if not span_errors:
        return span_of
    spans = cache if cache is not None else {}

    def safe(edition: Edition) -> Span:
        if edition not in spans:
            try:
                spans[edition] = span_of(edition)
            except ObjectStorageError:
                if propagate_storage_error:
                    raise
                spans[edition] = None
            except span_errors:
                spans[edition] = None
        return spans[edition]

    return safe


def _in_force_part(candidates: Sequence[Edition], day: date, span_of: SpanOf) -> Edition | None:
    """The newest endpoint archive whose calendar reaches ``day`` within the lookback."""
    for examined, candidate in enumerate(candidates):
        if _span_covers(span_of(candidate), day):
            return candidate
        if examined >= CALENDAR_LOOKBACK_EDITIONS:
            break
    return None


def _resolve_merged(edition: Edition, day: date, span_of: SpanOf) -> Edition:
    """Each endpoint's archive in force on ``day``, merged; its newest when none is.

    Endpoints choose independently, so one endpoint publishing ahead of its service
    never hides behind another endpoint's running calendar.
    """
    if not edition.history:
        return edition
    return merged_edition(
        [_in_force_part(history, day, span_of) or history[0] for history in edition.history]
    )


@overload
def choose_edition(
    editions: Mapping[date, tuple[Edition, ...]],
    day: date,
    *,
    read: Callable[[str], bytes] | None = None,
    span_of: SpanOf | None = None,
    span_errors: tuple[type[BaseException], ...] = (),
    accept: None = None,
    one_per_effective_date: bool = False,
    keep_unreadable_newest: bool = False,
    count_unreadable_in_lookback: bool = True,
) -> EditionChoice[Edition] | None: ...


@overload
def choose_edition[T](
    editions: Mapping[date, tuple[Edition, ...]],
    day: date,
    *,
    read: Callable[[str], bytes] | None = None,
    span_of: SpanOf | None = None,
    span_errors: tuple[type[BaseException], ...] = (),
    accept: Callable[[int, Edition], T | None],
    one_per_effective_date: bool = False,
    keep_unreadable_newest: bool = False,
    count_unreadable_in_lookback: bool = True,
) -> EditionChoice[T] | None: ...


def choose_edition[T](
    editions: Mapping[date, tuple[Edition, ...]],
    day: date,
    *,
    read: Callable[[str], bytes] | None = None,
    span_of: SpanOf | None = None,
    span_errors: tuple[type[BaseException], ...] = (),
    accept: Callable[[int, Edition], T | None] | None = None,
    one_per_effective_date: bool = False,
    keep_unreadable_newest: bool = False,
    count_unreadable_in_lookback: bool = True,
) -> EditionChoice[Any] | None:
    """Choose the schedule edition in force on ``day`` within the lookback window.

    Walks editions effective on or before ``day``, newest first, picking the newest
    whose calendar span reaches ``day`` within ``CALENDAR_LOOKBACK_EDITIONS`` older
    editions. Split-endpoint merged editions resolve each endpoint independently.
    When no edition within the lookback reaches ``day``, falls back to the newest
    valid candidate.

    Explicit policy options preserve current differences between callers:
    - ``one_per_effective_date``: inspect only the newest edition per effective date
      rather than every capture recorded on that date.
    - ``keep_unreadable_newest``: return an unreadable newest edition immediately
      instead of looking back to an older edition.
    - ``count_unreadable_in_lookback``: count unreadable or rejected candidates
      against the lookback limit.
    """
    # A storage failure says nothing about the edition, so it is never a reason to
    # pass over one: it stops the choice unless the caller names its own span errors.
    propagate_storage_error = not span_errors
    if span_of is None:
        if read is None:
            raise ValueError("choose_edition requires either read or span_of")
        span_of = _raising_span_reader(read)
        effective_errors = span_errors or _SPAN_READ_ERRORS
    else:
        effective_errors = span_errors
    part_span = _safe_span_reader(
        span_of, effective_errors, propagate_storage_error=propagate_storage_error
    )

    all_candidates = [
        (effective, edition)
        for effective in sorted(editions, reverse=True)
        for edition in (editions[effective][:1] if one_per_effective_date else editions[effective])
    ]

    trail: list[ExaminedCandidate] = []
    # Each fallback holds (ident, effective_date, edition, preloaded_value_or_none).
    fallbacks: list[tuple[int, date, Edition, Any]] = []
    examined = 0

    def advance_budget(counts: bool) -> bool:
        nonlocal examined
        if counts:
            examined += 1
        return examined > CALENDAR_LOOKBACK_EDITIONS

    for ident, (effective, listed) in enumerate(all_candidates, 1):
        if effective > day:
            continue
        edition = _resolve_merged(listed, day, part_span)

        if listed.history:
            value = edition if accept is None else accept(ident, edition)
            if value is None:
                trail.append(ExaminedCandidate(effective, edition, "rejected"))
                if advance_budget(count_unreadable_in_lookback):
                    break
                continue
            trail.append(ExaminedCandidate(effective, edition, "selected_merged"))
            return EditionChoice(effective, edition, value, "merged", tuple(trail))

        if edition.parts:
            value = edition if accept is None else accept(ident, edition)
            if value is None:
                trail.append(ExaminedCandidate(effective, edition, "rejected"))
                if advance_budget(count_unreadable_in_lookback):
                    break
                continue
            span = part_span(edition)
            if _span_covers(span, day):
                trail.append(ExaminedCandidate(effective, edition, "selected_in_span", span))
                return EditionChoice(effective, edition, value, "in_span", tuple(trail))
            outcome: CandidateOutcome = "out_of_span" if span is not None else "no_calendar_span"
            trail.append(ExaminedCandidate(effective, edition, outcome, span))
            fallbacks.append((ident, effective, edition, value))
            if advance_budget(True):
                break
            continue

        unreadable = False
        span = None
        try:
            span = span_of(edition)
        except ObjectStorageError:
            if propagate_storage_error:
                raise
            unreadable = True
        except effective_errors:
            unreadable = True

        if unreadable:
            if examined == 0 and keep_unreadable_newest and accept is None:
                trail.append(ExaminedCandidate(effective, edition, "selected_unreadable_newest"))
                return EditionChoice(
                    effective, edition, edition, "unreadable_newest", tuple(trail)
                )
            if accept is None:
                trail.append(ExaminedCandidate(effective, edition, "unreadable"))
                fallbacks.append((ident, effective, edition, edition))
                if advance_budget(count_unreadable_in_lookback):
                    break
                continue
            value = accept(ident, edition)
            if value is None:
                trail.append(ExaminedCandidate(effective, edition, "rejected"))
                if advance_budget(count_unreadable_in_lookback):
                    break
                continue
            trail.append(ExaminedCandidate(effective, edition, "no_calendar_span"))
            fallbacks.append((ident, effective, edition, value))
            if advance_budget(True):
                break
            continue

        if _span_covers(span, day):
            value = edition if accept is None else accept(ident, edition)
            if value is None:
                trail.append(ExaminedCandidate(effective, edition, "rejected", span))
                if advance_budget(count_unreadable_in_lookback):
                    break
                continue
            trail.append(ExaminedCandidate(effective, edition, "selected_in_span", span))
            return EditionChoice(effective, edition, value, "in_span", tuple(trail))

        if span is not None:
            # Calendar does not reach the day; defer any full parse unless fallback needs it.
            trail.append(ExaminedCandidate(effective, edition, "out_of_span", span))
            fallbacks.append((ident, effective, edition, None if accept is not None else edition))
            if advance_budget(True):
                break
            continue

        # span is None: valid archive with no calendar rows (or span_of returned None).
        if accept is None:
            trail.append(ExaminedCandidate(effective, edition, "no_calendar_span"))
            fallbacks.append((ident, effective, edition, edition))
            if advance_budget(True):
                break
            continue
        value = accept(ident, edition)
        if value is None:
            trail.append(ExaminedCandidate(effective, edition, "rejected"))
            if advance_budget(count_unreadable_in_lookback):
                break
            continue
        resolved_span = part_span(edition)
        if _span_covers(resolved_span, day):
            trail.append(ExaminedCandidate(effective, edition, "selected_in_span", resolved_span))
            return EditionChoice(effective, edition, value, "in_span", tuple(trail))
        trail.append(ExaminedCandidate(effective, edition, "no_calendar_span", resolved_span))
        fallbacks.append((ident, effective, edition, value))
        if advance_budget(True):
            break

    for fb_ident, fb_effective, fb_edition, preloaded in fallbacks:
        if accept is None:
            trail.append(ExaminedCandidate(fb_effective, fb_edition, "selected_fallback"))
            return EditionChoice(fb_effective, fb_edition, fb_edition, "fallback", tuple(trail))
        value = preloaded if preloaded is not None else accept(fb_ident, fb_edition)
        if value is not None:
            trail.append(ExaminedCandidate(fb_effective, fb_edition, "selected_fallback"))
            return EditionChoice(fb_effective, fb_edition, value, "fallback", tuple(trail))
        trail.append(ExaminedCandidate(fb_effective, fb_edition, "rejected"))

    return None


def archive_for_checksum(
    editions: Mapping[date, tuple[Edition, ...]],
    checksum: str,
    read: Callable[[str], bytes],
    archives: dict[str, bytes],
    day: date | None = None,
) -> bytes:
    """The schedule ZIP a clean day pins, kept for the next day of the same edition."""
    if (data := archives.get(checksum)) is not None:
        return data
    merged: list[Edition] = []
    for edition in {edition for group in editions.values() for edition in group}:
        if edition.parts:
            merged.append(edition)
        elif checksum.startswith(edition.sha256):
            data = read(edition.key)
            if hashlib.sha256(data).hexdigest() == checksum:
                archives.clear()
                archives[checksum] = data
                return data
    # A merged edition's checksum is known only once merged; the day's own edition,
    # the newest in force on or before it, is tried first.
    by_day = sorted(
        ((effective, edition) for effective, group in editions.items() for edition in group),
        key=lambda item: (day is None or item[0] <= day, item[0]),
        reverse=True,
    )
    span_of = _safe_span_reader(
        _raising_span_reader(read), _SPAN_READ_ERRORS, propagate_storage_error=True
    )
    for _, edition in by_day:
        if edition in merged:
            merged.remove(edition)
            try:
                resolved = _resolve_merged(edition, day, span_of) if day is not None else edition
                data = edition_bytes(resolved, read)
            except InvalidScheduleEdition:
                continue
            if hashlib.sha256(data).hexdigest() == checksum:
                archives.clear()
                archives[checksum] = data
                return data
    raise ValueError("No schedule edition matches the clean day's pinned checksum")
