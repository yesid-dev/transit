"""Rebuild an inclusive range from the raw capture and schedule archive."""

import hashlib
import json
import re
from collections import Counter
from collections.abc import Iterable, Iterator
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal, TextIO
from zoneinfo import ZoneInfo

import typer
from botocore.exceptions import BotoCoreError, ClientError

from transit_ops.clean_day import REALTIME_FEEDS, capture_window, capture_window_end
from transit_ops.clean_day_inputs import (
    CALENDAR_LOOKBACK_EDITIONS,
    Edition,
    archive_span_reader,
    capture_feeds,
    clean_from_inputs,
    declaration_for,
    edition_bytes,
    edition_index,
    find_hour_packs,
    find_loose_captures,
    hour_packs_present,
    load_contexts,
    merged_captures,
    merged_edition,
    read_loose_captures,
    realtime_capture_present,
    realtime_feeds,
    resolve_merged,
    without_packed,
)
from transit_ops.clean_day_lock import claim_clean_day
from transit_ops.clean_day_output import (
    UnmeasuredReason,
    publish_clean_day,
    publish_unmeasured_day,
    version_key,
)
from transit_ops.clean_day_realtime import DayCapture, FeedPoll
from transit_ops.core.models import ProviderManifest
from transit_ops.history.manifest import Manifest, decode_manifest
from transit_ops.ingestion.storage import BronzeStorage, storage_for_location
from transit_ops.lake.objects import ObjectKeyTaken, put_create_only
from transit_ops.providers.schedule import InvalidScheduleEdition, service_day_start
from transit_ops.providers.schedule_archive import ArchiveScheduleContext
from transit_ops.rollups import build_daily_rollup_from_dir, publish_daily_rollup
from transit_ops.s3 import format_storage_error
from transit_ops.stretch_day import (
    CleanDayNotMeasured,
    build_from_clean_dir,
    fetch_clean_day,
    publish_stretch_day,
    stretch_key_prefix,
)
from transit_ops.stretch_month import closed_months, publish_month_rollup, sync_month_rollup

_ORIGINAL = re.compile(r"([0-9]{4}-[0-9]{2}-[0-9]{2})/([0-9]{8}T[0-9]{12}Z)__([0-9a-f]{12})__[^/]+")
_ZIP = re.compile(r"([0-9a-f]{64})\.zip")
_MANIFEST = re.compile(r"([1-9][0-9]*)\.manifest\.json\.gz")
_LOOKBACK_DAYS = 14
# The engine reads a city's schedule index from the newest of this many service days.
SCHEDULE_INDEX_DAYS = 7
_MAX_OVERNIGHT_SECONDS = 48 * 3600


def discover_editions(
    storage: BronzeStorage, prefix: str, declaration: ProviderManifest
) -> dict[date, tuple[Edition, ...]]:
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


def _capture_manifests(
    storage: BronzeStorage,
    prefix: str,
    declaration: ProviderManifest,
    start: datetime,
    end: datetime,
) -> Iterator[tuple[Manifest, str]]:
    provider = declaration.provider.provider_id
    for endpoint, family in capture_feeds(declaration).items():
        day = start.date()
        while day <= end.date():
            base = f"archive/v1/captures/{provider}/{endpoint}/{day:%Y/%m}/{day.isoformat()}.c"
            search = prefix + base
            latest = max(
                (
                    (int(match[1]), key)
                    for key in storage.list_keys(search)
                    if (match := _MANIFEST.fullmatch(key.removeprefix(search)))
                ),
                default=None,
            )
            if latest is not None:
                version, key = latest
                manifest = decode_manifest(storage.read_bytes(key))
                if (
                    (manifest.provider_id, manifest.endpoint_key, manifest.utc_date)
                    != (provider, endpoint, day)
                    or manifest.feed_kind != family
                    or manifest.content_version != version
                    or (manifest.pack and manifest.pack.path != f"{base}{version}.pack.xz")
                ):
                    raise ValueError(f"Capture manifest disagrees with archive key: {key}")
                yield manifest, family
            day += timedelta(days=1)


def parse_date(value: str) -> date:
    parsed = date.fromisoformat(value)
    if parsed.isoformat() != value:
        raise ValueError("Expected a service date in YYYY-MM-DD form")
    return parsed


def _publish_search_schedule(
    clean: BronzeStorage, prefix: str, schedule: ArchiveScheduleContext, day: date, city: str
) -> None:
    clean.ensure_ready()
    with TemporaryDirectory(prefix="search-schedule-") as temporary:
        edition_key = version_key(city, day)
        # Write corridors and shapes before search/v1 so search/v1 acts as the completion sentinel.
        corridors = Path(temporary) / "corridors.json"
        corridors.write_text(
            json.dumps(
                {"date": day.isoformat(), "paths": schedule.corridor_paths},
                ensure_ascii=False,
                separators=(",", ":"),
            ),
            encoding="utf-8",
        )
        put_create_only(clean, corridors, f"{prefix}corridors/v1/{edition_key}.json")
        shapes = Path(temporary) / "shapes.json"
        shapes.write_text(
            json.dumps(
                {"date": day.isoformat(), "route_shapes": dict(schedule.route_shapes)},
                ensure_ascii=False,
                separators=(",", ":"),
            ),
            encoding="utf-8",
        )
        put_create_only(clean, shapes, f"{prefix}maps/v1/{edition_key}.json")
        index = Path(temporary) / "index.json"
        index.write_text(
            json.dumps(schedule.search_index(day), ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        put_create_only(clean, index, f"{prefix}search/v1/{edition_key}.json")


def publish_schedule_index(
    declaration: ProviderManifest,
    raw: BronzeStorage,
    raw_prefix: str,
    clean: BronzeStorage,
    clean_prefix: str,
    now: datetime,
) -> Literal["present", "published", "no_schedule_edition", "schedule_archive_unreadable"]:
    """Publish today's schedule index for a city whose engine has no recent one.

    A clean day publishes its search, map and corridor index once the day has ended, so
    a newly captured city would show no stop names, route colours or stop search until
    its first clean day. This publishes the index of the local service day in force now,
    from the same edition a clean day of that date selects, with create-only writes.
    """
    provider = declaration.provider.provider_id
    day = now.astimezone(ZoneInfo(declaration.provider.timezone)).date()
    recent = (day - timedelta(days=offset) for offset in range(SCHEDULE_INDEX_DAYS))
    if any(
        clean.exists(f"{clean_prefix}search/v1/{version_key(provider, d)}.json") for d in recent
    ):
        return "present"
    editions = discover_editions(raw, raw_prefix, declaration)
    if day < min(editions):
        return "no_schedule_edition"
    schedules, _ = load_contexts(declaration, day, editions, raw.read_bytes)
    if day not in schedules:
        return "schedule_archive_unreadable"
    _publish_search_schedule(clean, clean_prefix, schedules[day], day, provider)
    return "published"


def _build_day(
    declaration: ProviderManifest,
    day: date,
    editions: dict[date, tuple[Edition, ...]],
    raw: BronzeStorage,
    raw_prefix: str,
    clean: BronzeStorage,
    clean_prefix: str,
    *,
    scheduled_at: datetime | None,
    schedule_cache: dict[Edition, ArchiveScheduleContext | None],
    ignored_cache: dict[Edition, dict[str, str]],
    archive_cache: dict[str, bytes],
    span_cache: dict[Edition, tuple[date, date] | None] | None = None,
    preloaded: tuple[dict[date, ArchiveScheduleContext], list[dict[str, str]]] | None = None,
) -> tuple[UnmeasuredReason | Literal["incomplete"] | None, list[dict[str, str]]]:
    """Build one day, defer an incomplete day, or return unmeasured evidence."""
    if day < min(editions):
        return "no_schedule_edition", []
    if preloaded is not None:
        schedules, ignored = preloaded
    else:
        schedules, ignored = load_contexts(
            declaration,
            day,
            editions,
            raw.read_bytes,
            cache=schedule_cache,
            ignored_cache=ignored_cache,
            archive_cache=archive_cache,
            span_cache=span_cache,
        )
    if day not in schedules:
        return "schedule_archive_unreadable", ignored
    start, end = capture_window(schedules[day], day)
    if scheduled_at is not None and scheduled_at < end:
        return "incomplete", []
    realtime_present, captures = day_captures(raw, raw_prefix, declaration, start, end)
    if realtime_feeds(declaration) and not realtime_present:
        return "no_raw_captures", ignored
    try:
        _publish_search_schedule(
            clean,
            clean_prefix,
            schedules[day],
            day,
            declaration.provider.provider_id,
        )
    except ObjectKeyTaken as exc:
        # publish_schedule_index may have indexed this day early, from an edition that a
        # later one replaced the same day. The early index stays; the clean day pins its
        # own edition in its manifest.
        typer.echo(f"Warning: kept an earlier schedule index: {exc}", err=True)
    cleaned = clean_from_inputs(declaration, day, schedules, captures)
    rollup_payload: dict[str, object] | None = None

    def _capture_rollup(staged_dir: Path) -> None:
        nonlocal rollup_payload
        try:
            rollup_payload = build_daily_rollup_from_dir(declaration, day, staged_dir)
        except Exception as exc:
            typer.echo(
                f"Warning: rollup build skipped for {declaration.provider.provider_id} "
                f"{day.isoformat()}: {exc}",
                err=True,
            )

    publish_clean_day(
        cleaned,
        clean,
        clean_prefix,
        ignored_invalid_original=ignored,
        on_staged=_capture_rollup,
    )
    if rollup_payload is not None:
        try:
            publish_daily_rollup(rollup_payload, clean, clean_prefix)
        except Exception as exc:
            typer.echo(
                f"Warning: rollup publish skipped for {declaration.provider.provider_id} "
                f"{day.isoformat()}: {exc}",
                err=True,
            )
    return None, ignored


def _schedule_archive(
    raw: BronzeStorage,
    editions: dict[date, tuple[Edition, ...]],
    checksum: str,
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
            data = raw.read_bytes(edition.key)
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
    span_of = archive_span_reader(raw.read_bytes)
    for _, edition in by_day:
        if edition in merged:
            merged.remove(edition)
            try:
                resolved = resolve_merged(edition, day, span_of) if day is not None else edition
                data = edition_bytes(resolved, raw.read_bytes)
            except InvalidScheduleEdition:
                continue
            if hashlib.sha256(data).hexdigest() == checksum:
                archives.clear()
                archives[checksum] = data
                return data
    raise ValueError("No schedule edition matches the clean day's pinned checksum")


def _build_stretch_day(
    declaration: ProviderManifest,
    day: date,
    editions: dict[date, tuple[Edition, ...]],
    raw: BronzeStorage,
    clean: BronzeStorage,
    clean_prefix: str,
    archives: dict[str, bytes],
) -> None:
    provider = declaration.provider.provider_id
    with TemporaryDirectory(prefix="stretch-source-") as temporary:
        folder = Path(temporary)
        manifest = fetch_clean_day(clean, clean_prefix, provider, day, folder)
        checksum = str(json.loads(manifest)["schedule_sha256"])
        archive = _schedule_archive(raw, editions, checksum, archives, day)
        built = build_from_clean_dir(provider, day, folder, archive, folder)
        zone = ZoneInfo(declaration.provider.timezone)
        publish_stretch_day(built, manifest, zone, clean, clean_prefix)


def day_captures(
    raw: BronzeStorage,
    raw_prefix: str,
    declaration: ProviderManifest,
    start: datetime,
    end: datetime,
) -> tuple[bool, Iterator[DayCapture | FeedPoll]]:
    """Select the same checked capture streams for cleaning and private inspection."""
    selections = list(_capture_manifests(raw, raw_prefix, declaration, start, end))
    archived = {(manifest.endpoint_key, manifest.utc_date) for manifest, _ in selections}
    hours = find_hour_packs(raw, raw_prefix, declaration, start, end, archived)
    loose = without_packed(
        find_loose_captures(raw, raw_prefix, declaration, start, end, archived), hours
    )
    realtime_present = (
        any(capture.family in REALTIME_FEEDS for capture in loose)
        or realtime_capture_present(selections, start, end)
        or hour_packs_present(hours, start, end)
    )
    return realtime_present, merged_captures(
        raw, raw_prefix, selections, start, end, read_loose_captures(raw, loose), hours
    )


def run_clean_days(
    provider: str,
    source: str,
    dest: str,
    *,
    selection: tuple[str, str] | datetime,
    summary: TextIO | None = None,
    clean_tables: bool = True,
    stretch_tables: bool = True,
) -> None:
    """Clean explicit dates or catch up as of the scheduled run's start time.

    ``clean_tables`` builds missing v13 days and ``stretch_tables`` builds the
    stretch timing of v13 days that exist. The scheduled service runs them as two
    units, so stretch timing never delays a v13 day or the engine's copy of it.
    """
    scheduled_at = selection if isinstance(selection, datetime) else None
    zone = None
    try:
        if isinstance(selection, tuple):
            start_day, end_day = map(parse_date, selection)
            if start_day > end_day:
                raise ValueError("--from must be on or before --to")
        declaration = declaration_for(provider)
        if scheduled_at is not None:
            zone = ZoneInfo(declaration.provider.timezone)
            end_day = scheduled_at.astimezone(zone).date()
            start_day = end_day - timedelta(days=_LOOKBACK_DAYS)
        if declaration.clean_days_from is not None:
            # Days before capture began are neither built nor recorded as not measured.
            start_day = max(start_day, declaration.clean_days_from)
        raw, raw_prefix = storage_for_location(source, "SOURCE")
        clean, clean_prefix = storage_for_location(dest, "DEST")
    except (ValueError, OSError, BotoCoreError, ClientError) as error:
        typer.echo(format_storage_error(error), err=True)
        raise typer.Exit(1) from None

    editions = None
    schedule_cache: dict[Edition, ArchiveScheduleContext | None] = {}
    ignored_cache: dict[Edition, dict[str, str]] = {}
    span_cache: dict[Edition, tuple[date, date] | None] = {}
    built: list[date] = []
    skipped: list[date] = []
    busy: list[date] = []
    incomplete: list[date] = []
    unmeasured: dict[date, UnmeasuredReason] = {}
    failed: dict[date, str] = {}
    stretch_built: list[date] = []
    stretch_failed: dict[date, str] = {}
    archives: dict[str, bytes] = {}
    for ordinal in range(start_day.toordinal(), end_day.toordinal() + 1):
        day = date.fromordinal(ordinal)
        day_start = service_day_start(day, zone) if zone is not None else None
        if (
            day_start is not None
            and scheduled_at is not None
            and scheduled_at < capture_window_end(day_start)
        ):
            incomplete.append(day)
            continue
        marker = f"{clean_prefix}{version_key(provider, day)}/manifest.json"
        ready = False
        try:
            if clean.exists(marker):
                skipped.append(day)
                ready = True
            elif not clean_tables:
                pass
            else:
                preloaded: (
                    tuple[dict[date, ArchiveScheduleContext], list[dict[str, str]]] | None
                ) = None
                if (
                    day_start is not None
                    and scheduled_at is not None
                    and scheduled_at < capture_window_end(day_start, _MAX_OVERNIGHT_SECONDS)
                ):
                    if editions is None:
                        editions = discover_editions(raw, raw_prefix, declaration)
                    if day >= min(editions):
                        preloaded = load_contexts(
                            declaration,
                            day,
                            editions,
                            raw.read_bytes,
                            cache=schedule_cache,
                            ignored_cache=ignored_cache,
                            archive_cache=archives,
                            span_cache=span_cache,
                        )
                        if (
                            day in preloaded[0]
                            and scheduled_at < capture_window(preloaded[0][day], day)[1]
                        ):
                            incomplete.append(day)
                            continue
                with claim_clean_day(clean, f"{clean_prefix}{provider}/{day}") as acquired:
                    if not acquired:
                        busy.append(day)
                    elif clean.is_remote and clean.exists(marker):
                        skipped.append(day)
                        ready = True
                    else:
                        if editions is None:
                            editions = discover_editions(raw, raw_prefix, declaration)
                        outcome, ignored = _build_day(
                            declaration,
                            day,
                            editions,
                            raw,
                            raw_prefix,
                            clean,
                            clean_prefix,
                            scheduled_at=scheduled_at,
                            schedule_cache=schedule_cache,
                            ignored_cache=ignored_cache,
                            archive_cache=archives,
                            span_cache=span_cache,
                            preloaded=preloaded,
                        )
                        if outcome is None:
                            built.append(day)
                            ready = True
                        elif outcome == "incomplete":
                            incomplete.append(day)
                        else:
                            publish_unmeasured_day(
                                provider,
                                day,
                                clean,
                                clean_prefix,
                                outcome,
                                ignored_invalid_original=ignored,
                            )
                            unmeasured[day] = outcome
        except Exception as error:
            # A failed day must leave the next service day eligible for rebuilding.
            failed[day] = format_storage_error(error)
        if not ready or not stretch_tables:
            continue
        # Stretch timing follows its v13 day. Its failure leaves the v13 day, and the
        # engine's copy of it, as they are; the next run tries the day again.
        stretch_marker = f"{clean_prefix}{stretch_key_prefix(provider, day)}/manifest.json"
        try:
            if clean.exists(stretch_marker):
                continue
            with claim_clean_day(
                clean, f"{clean_prefix}{stretch_key_prefix(provider, day)}"
            ) as acquired:
                if not acquired or (clean.is_remote and clean.exists(stretch_marker)):
                    continue
                if editions is None:
                    editions = discover_editions(raw, raw_prefix, declaration)
                _build_stretch_day(declaration, day, editions, raw, clean, clean_prefix, archives)
                stretch_built.append(day)
        except CleanDayNotMeasured:
            continue
        except Exception as error:
            stretch_failed[day] = format_storage_error(error)
    counts = Counter(unmeasured.values())
    typer.echo(
        f"Built {len(built)}, skipped {len(skipped)}, no raw captures {counts['no_raw_captures']}, "
        f"no schedule edition {counts['no_schedule_edition']}, "
        f"failed {len(failed)}"
    )
    if unreadable := counts["schedule_archive_unreadable"]:
        typer.echo(f"Unreadable schedule archive {unreadable}")
    if busy:
        typer.echo(f"Deferred {len(busy)} locked service days: {', '.join(map(str, busy))}")
    months_built: list[str] = []
    months_failed: dict[str, str] = {}
    if stretch_tables:
        # Once a month has closed, its days are added up into one rollup in R2.
        local_today = (
            (scheduled_at or datetime.now(UTC))
            .astimezone(ZoneInfo(declaration.provider.timezone))
            .date()
        )
        window = (
            date.fromordinal(o) for o in range(start_day.toordinal(), end_day.toordinal() + 1)
        )
        for month in closed_months(window, local_today):
            try:
                if sync_month_rollup(
                    clean,
                    clean_prefix,
                    provider,
                    month,
                    force_check=any(d.strftime("%Y-%m") == month for d in stretch_built),
                    publish=publish_month_rollup,
                ):
                    months_built.append(month)
            except Exception as error:
                months_failed[month] = format_storage_error(error)
        typer.echo(f"Stretch timing built {len(stretch_built)}, failed {len(stretch_failed)}")
        typer.echo(f"Stretch months built {len(months_built)}, failed {len(months_failed)}")
    if summary is not None:
        print(f"## Clean service days for {provider}\n", file=summary)
        groups: dict[str, Iterable[object]] = {
            "Built": built,
            "Skipped as already built": skipped,
            "Deferred while locked": busy,
            "Still incomplete": incomplete,
            "Recorded as not measured": unmeasured,
            "Failed": failed,
        }
        if stretch_tables:
            groups["Stretch timing built"] = stretch_built
            groups["Stretch timing failed"] = stretch_failed
            groups["Stretch months built"] = months_built
            groups["Stretch months failed"] = months_failed
        for label, days in groups.items():
            print(f"- {label}: {', '.join(map(str, days)) or 'none'}", file=summary)
    for month, reason in months_failed.items():
        typer.echo(f"{month}: stretch month: {reason}", err=True)
    for day, reason in stretch_failed.items():
        typer.echo(f"{day}: stretch timing: {reason}", err=True)
    for day, reason in failed.items():
        typer.echo(f"{day}: {reason}", err=True)
    if failed:
        raise typer.Exit(1)
