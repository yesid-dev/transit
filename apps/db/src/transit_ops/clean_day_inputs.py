"""Load checksum-pinned schedules and Bronze or archived captures for a service day."""

import csv
import hashlib
import json
import zlib
from collections import deque
from collections.abc import Callable, Collection, Iterable, Iterator, Mapping
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from heapq import merge
from itertools import chain
from pathlib import Path
from zipfile import BadZipFile
from zoneinfo import ZoneInfo

from transit_ops.capture_coverage import USABLE_SPACING_MAX_SECONDS, Feed
from transit_ops.clean_day import REALTIME_FEEDS, CleanDay, build_clean_day
from transit_ops.clean_day_alerts import (
    AlertVersion,
    alert_sources,
    collect_alerts,
    read_alert_capture,
)
from transit_ops.clean_day_realtime import DayCapture, FeedPoll
from transit_ops.core.models import ProviderManifest, SourceFormat
from transit_ops.edition_in_force import (
    Edition,
    choose_edition,
    edition_bytes,
    edition_index,
)
from transit_ops.gtfs.rt_identity import RouteIdentity
from transit_ops.gtfs.rt_scope import alert_in_scope
from transit_ops.gtfs.types import normalize_route_type
from transit_ops.history.manifest import (
    HourManifest,
    Manifest,
    ManifestInvalid,
    decode_hour_manifest,
    decode_manifest,
    hour_keys,
    hour_layout,
)
from transit_ops.history.pack import PackedCapture, read_pack
from transit_ops.ingestion.storage import (
    BronzeStorage,
    ByteStream,
    LocalBronzeStorage,
)
from transit_ops.providers.declaration import validate_provider_id
from transit_ops.providers.registry import load_provider_manifest
from transit_ops.providers.schedule import InvalidScheduleEdition, ScheduleMembersUnknown
from transit_ops.providers.schedule_archive import ArchiveScheduleContext, archive_service_span

_SPAN_ERRORS = (ValueError, BadZipFile, EOFError, RuntimeError, zlib.error, csv.Error)


def declaration_for(provider: str, *, directory: Path | None = None) -> ProviderManifest:
    validate_provider_id(provider)
    if directory is None:
        directory = Path(__file__).resolve().parents[2] / "config" / "providers"
    config = directory / f"{provider}.yaml"
    declaration = load_provider_manifest(config)
    if declaration.provider.provider_id != provider:
        raise ValueError(f"Provider manifest does not match {provider}")
    return declaration


def clean_from_inputs(
    declaration: ProviderManifest,
    day: date,
    schedules: Mapping[date, ArchiveScheduleContext],
    captures: Iterable[DayCapture | FeedPoll],
) -> CleanDay:
    feeds = realtime_feeds(declaration)
    routes = declaration.realtime.excluded_route_ids(schedules[day].route_types)
    sources = alert_sources(declaration)
    versions: dict[tuple[str, str, SourceFormat], AlertVersion] = {}
    seen: dict[tuple[str, bytes], FeedPoll] = {}
    zone = schedules[day].timezone
    feed_endpoints: dict[str, Feed] = {
        endpoint: family
        for endpoint, kind in feeds.items()
        for family in REALTIME_FEEDS
        if kind == family
    }
    routes_of_day = RouteIdentity.from_routes(
        (route["id"], route["short"] or None) for route in schedules[day].search_routes
    )
    scope = declaration.realtime.realtime_scope
    scheduled_routes = {route for context in schedules.values() for route in context.route_types}

    def scheduled_trip(trip_id: str) -> bool:
        return any(context.trip(d, trip_id) is not None for d, context in schedules.items())

    def scheduled_stop(stop_id: str) -> bool:
        return any(context.stop(d, stop_id) is not None for d, context in schedules.items())

    def clean_captures() -> Iterator[DayCapture | FeedPoll]:
        for capture in captures:
            if (source := sources.get(capture.feed)) is None:
                if capture.feed in feeds:
                    yield capture
            elif capture.captured_at_utc.astimezone(zone).date() == day:
                if isinstance(capture, FeedPoll):
                    yield capture
                else:
                    poll, records = read_alert_capture(capture, source[0], seen)
                    records = routes_of_day.resolve_alerts(records)
                    if scope == "static":
                        records = tuple(
                            record
                            for record in records
                            if alert_in_scope(
                                record,
                                trip=scheduled_trip,
                                route=scheduled_routes.__contains__,
                                stop=scheduled_stop,
                            )
                        )
                    collect_alerts(versions, source[0], capture.captured_at_utc, records)
                    yield poll

    result = build_clean_day(
        declaration.provider.provider_id,
        day,
        schedules,
        clean_captures(),
        required_feeds=tuple(family for family in REALTIME_FEEDS if family in feeds.values()),
        source_lag_seconds=declaration.provider.live_source_lag_seconds,
        routes_without_live_data=routes,
        max_gap_seconds=declaration.realtime.max_gap_seconds or USABLE_SPACING_MAX_SECONDS,
        feed_endpoints=feed_endpoints,
        endpoint_route_types={
            endpoint: frozenset(normalize_route_type(kind) for kind in route_types)
            for endpoint in feeds
            if (route_types := declaration.feeds[endpoint].route_types)
        },
        vehicle_label_source=(
            declaration.realtime.vehicle_label_source
            if declaration.public.stable_vehicle_ids is not False
            else None
        ),
        realtime_scope=scope,
    )
    result.alerts = versions if sources else None
    result.schedule_id_prefix = schedules[day].schedule_id_prefix
    licence = declaration.public.download_licence
    if licence is not None and licence.source_date_required:
        # Successful decoded inputs have publisher header timestamps. Archive-only
        # attempts and repeated payloads cannot establish a newer source update.
        latest = max(
            (
                poll.feed_timestamp_utc
                for poll in result.feed_polls
                if poll.result in ("ok", "empty")
                and poll.feed_timestamp_utc is not None
                and poll.feed_timestamp_utc <= poll.captured_at_utc
            ),
            default=None,
        )
        if latest is not None:
            result.source_date = latest.astimezone(zone).date().isoformat()
    result.scorecard_declaration = {
        "timezone": declaration.provider.timezone,
        "live_source_lag_seconds": declaration.provider.live_source_lag_seconds,
        "feeds": [*sorted(set(feeds.values())), *(["alerts"] if sources else [])],
        "unpublished_vehicle_fields": sorted(set(declaration.realtime.unpublished_vehicle_fields)),
    }
    if declaration.realtime.max_gap_seconds is not None:
        # Rollups and the engine join usable polls at the spacing this day was cleaned with.
        result.scorecard_declaration["max_gap_seconds"] = declaration.realtime.max_gap_seconds
    by_family: dict[str, list[str]] = {}
    for endpoint, family in sorted(feed_endpoints.items()):
        by_family.setdefault(family, []).append(endpoint)
    if result.endpoint_idle or any(len(endpoints) > 1 for endpoints in by_family.values()):
        # The engine judges coverage from the same declared endpoints and idle times.
        result.scorecard_declaration["feed_endpoints"] = by_family
        result.scorecard_declaration["endpoint_idle"] = {
            endpoint: [[start.isoformat(), end.isoformat()] for start, end in spans]
            for endpoint, spans in result.endpoint_idle.items()
        }
    return result


def schedule_contexts(
    manifest: ProviderManifest, day: date, index_path: Path
) -> dict[date, ArchiveScheduleContext]:
    """Use the latest declared effective date on or before each candidate day."""
    value = json.loads(index_path.read_text(encoding="utf-8"))
    editions = edition_index(value, manifest.provider.provider_id)
    contexts, _ = load_contexts(
        manifest,
        day,
        {effective: (edition,) for effective, edition in editions.items()},
        lambda key: (index_path.parent / key).read_bytes(),
    )
    if day not in contexts:
        raise ValueError(f"No schedule edition in force on {day}")
    return contexts


def load_contexts(
    manifest: ProviderManifest,
    day: date,
    editions: Mapping[date, tuple[Edition, ...]],
    read: Callable[[str], bytes],
    *,
    cache: dict[Edition, ArchiveScheduleContext | None] | None = None,
    ignored_cache: dict[Edition, dict[str, str]] | None = None,
    archive_cache: dict[str, bytes] | None = None,
    span_cache: dict[Edition, tuple[date, date] | None] | None = None,
) -> tuple[dict[date, ArchiveScheduleContext], list[dict[str, str]]]:
    """Use the latest valid original for each day and keep evidence of rejected originals.

    Only editions actually selected for the three service dates remain referenced
    after return, and each selected edition is parsed once.
    """
    spans: dict[Edition, tuple[date, date] | None] = span_cache if span_cache is not None else {}
    provider = manifest.provider
    zone = ZoneInfo(provider.timezone)
    ident_by_edition: dict[Edition, int] = {}
    for ident, edition in enumerate(
        (ed for effective in sorted(editions, reverse=True) for ed in editions[effective]),
        1,
    ):
        ident_by_edition.setdefault(edition, ident)
    days = [day + timedelta(days=offset) for offset in (0, -1, 1)]
    contexts: dict[Edition, ArchiveScheduleContext | None] = cache if cache is not None else {}
    ignored_by_edition: dict[Edition, dict[str, str]] = (
        ignored_cache if ignored_cache is not None else {}
    )
    loaded: dict[Edition, ArchiveScheduleContext] = {}
    selected: dict[date, ArchiveScheduleContext] = {}
    selected_edition_by_day: dict[date, Edition] = {}
    ignored: list[dict[str, str]] = []
    seen_ignored: set[Edition] = set()
    # One-slot buffer so a single archive read during span inspection is parsed without
    # re-reading storage, while never retaining unselected archive bytes.
    last_read: tuple[Edition, bytes] | None = None

    def record_ignored(edition: Edition) -> None:
        if edition not in seen_ignored and (record := ignored_by_edition.get(edition)):
            seen_ignored.add(edition)
            ignored.append(record)

    def parse_edition(ident: int, edition: Edition) -> ArchiveScheduleContext | None:
        nonlocal last_read
        if edition in loaded:
            return loaded[edition]
        if edition in contexts:
            cached = contexts[edition]
            if cached is None:
                record_ignored(edition)
                return None
            rescoped = cached.for_dates(days)
            loaded[edition] = rescoped
            return rescoped
        payload: bytes | None = None
        if last_read is not None and last_read[0] == edition:
            payload = last_read[1]
            last_read = None
        checksum = ""
        if payload is None and not edition.parts:
            if archive_cache is not None and len(edition.sha256) == 64:
                payload = archive_cache.get(edition.sha256)
            if payload is None:
                payload = read(edition.key)
        if payload is not None:
            checksum = hashlib.sha256(payload).hexdigest()
            # A Bronze key pins a 12-digit prefix. An archive copy pins the full digest.
            if not checksum.startswith(edition.sha256):
                raise InvalidScheduleEdition(ident, "checksum_mismatch")
        try:
            if payload is None:
                # Parts that disagree about a shared ID refuse the merged edition.
                payload = edition_bytes(edition, read)
                checksum = hashlib.sha256(payload).hexdigest()
            parsed = ArchiveScheduleContext(
                provider_id=provider.provider_id,
                dataset_version_id=ident,
                edition_sha256=checksum,
                archive_bytes=payload,
                service_dates=days,
                timezone=zone,
                schedule_id_prefix_pattern=manifest.schedule_id_prefix_pattern,
            )
        except (InvalidScheduleEdition, ScheduleMembersUnknown) as error:
            if edition.original_key is None or (
                isinstance(error, InvalidScheduleEdition) and error.reason == "checksum_mismatch"
            ):
                raise
            contexts[edition] = None
            ignored_by_edition[edition] = {
                "object_key": edition.original_key,
                "sha256": checksum or edition.sha256,
            }
            record_ignored(edition)
            return None
        if archive_cache is not None:
            archive_cache[checksum] = payload
        spans[edition] = parsed.service_span
        loaded[edition] = parsed
        return parsed

    def span_for_edition(edition: Edition) -> tuple[date, date] | None:
        nonlocal last_read
        if edition in loaded:
            return loaded[edition].service_span
        if edition in contexts:
            cached = contexts[edition]
            return None if cached is None else cached.service_span
        if edition in spans:
            return spans[edition]
        payload = (
            archive_cache.get(edition.sha256)
            if archive_cache is not None and len(edition.sha256) == 64
            else None
        )
        if payload is None:
            payload = read(edition.key)
        checksum = hashlib.sha256(payload).hexdigest()
        if not checksum.startswith(edition.sha256):
            raise InvalidScheduleEdition(ident_by_edition.get(edition, 0), "checksum_mismatch")
        last_read = (edition, payload)
        try:
            span = archive_service_span(payload)
        except _SPAN_ERRORS:
            return None
        spans[edition] = span
        return span

    for candidate_day in days:
        choice = choose_edition(
            editions,
            candidate_day,
            span_of=span_for_edition,
            accept=parse_edition,
            count_unreadable_in_lookback=False,
        )
        last_read = None
        if choice is not None:
            selected[candidate_day] = choice.value
            selected_edition_by_day[candidate_day] = choice.edition
        if candidate_day == day and day not in selected:
            break

    selected_editions = set(selected_edition_by_day.values())
    if cache is not None:
        for key in [k for k, v in cache.items() if v is not None and k not in selected_editions]:
            del cache[key]
        for ed in selected_editions:
            cache[ed] = loaded[ed]
    if archive_cache is not None:
        selected_checksums = {ctx.edition_sha256 for ctx in selected.values()}
        for checksum_key in [k for k in archive_cache if k not in selected_checksums]:
            del archive_cache[checksum_key]
    return selected, ignored


def loose_captures(
    manifest: ProviderManifest, root: Path, start: datetime, end: datetime
) -> Iterator[DayCapture]:
    provider_root = root / manifest.provider.provider_id
    if not provider_root.is_dir():
        raise ValueError(f"Missing Bronze provider directory: {provider_root}")
    storage = LocalBronzeStorage(storage_backend="local", root=root)
    files = find_loose_captures(storage, "", manifest, start, end, set())
    if not files:
        raise ValueError("No captures found in the service-day input window")
    yield from read_loose_captures(storage, files)


@dataclass(frozen=True, order=True)
class LooseCapture:
    captured: datetime
    endpoint: str
    family: str
    key: str
    checksum: str


def find_loose_captures(
    storage: BronzeStorage,
    prefix: str,
    manifest: ProviderManifest,
    start: datetime,
    end: datetime,
    archived: set[tuple[str, date]],
) -> list[LooseCapture]:
    files: list[LooseCapture] = []
    provider = manifest.provider.provider_id
    sources = alert_sources(manifest)
    for endpoint, family in capture_feeds(manifest).items():
        extension = sources[endpoint][1] if endpoint in sources else ".pb"
        day = start.date()
        while day <= end.date():
            if (endpoint, day) not in archived:
                partition = f"{prefix}{provider}/{endpoint}/captured_at_utc={day}/"
                for key in storage.list_keys(partition):
                    name = key.removeprefix(partition)
                    if "/" in name or not name.endswith(extension):
                        continue
                    stamp, checksum, _ = name.split("__", 2)
                    captured = datetime.strptime(stamp, "%Y%m%dT%H%M%S%fZ").replace(tzinfo=UTC)
                    if captured.date() != day:
                        raise ValueError(f"Capture timestamp disagrees with partition: {key}")
                    if start <= captured <= end:
                        files.append(LooseCapture(captured, endpoint, family, key, checksum))
            day += timedelta(days=1)
    return sorted(files)


def read_loose_captures(
    storage: BronzeStorage, files: Iterable[LooseCapture]
) -> Iterator[DayCapture]:
    def read(file: LooseCapture) -> DayCapture:
        payload = storage.read_bytes(file.key)
        if hashlib.sha256(payload).hexdigest()[:12] != file.checksum:
            raise ValueError(f"Capture checksum differs from Bronze key: {file.key}")
        return DayCapture(
            file.family, file.endpoint, file.captured, file.key.rsplit("/", 1)[-1], payload
        )

    if not storage.supports_concurrent_reads:
        yield from map(read, files)
        return
    items = iter(files)
    first = next(items, None)
    if first is None:
        return
    second = next(items, None)
    if second is None:
        yield read(first)
        return
    # Keep a bounded sliding window in flight without retaining a full day of payloads in memory.
    window: deque[Future[DayCapture]] = deque()
    with ThreadPoolExecutor(max_workers=10) as pool:
        for item in chain((first, second), items):
            window.append(pool.submit(read, item))
            if len(window) >= 20:
                yield window.popleft().result()
        while window:
            yield window.popleft().result()


def archived_captures(
    provider: ProviderManifest, root: Path, manifests: list[Path], start: datetime, end: datetime
) -> Iterator[DayCapture | FeedPoll]:
    """Read explicitly selected local pack manifests, one version per feed/UTC day."""
    families = capture_feeds(provider)
    selections = {}
    for path in manifests:
        manifest = decode_manifest(path.read_bytes())
        key = (manifest.endpoint_key, manifest.utc_date)
        if (
            manifest.provider_id != provider.provider.provider_id
            or manifest.endpoint_key not in families
            or manifest.feed_kind != families[manifest.endpoint_key]
            or key in selections
        ):
            raise ValueError(f"Unexpected or duplicate capture feed/day manifest: {path}")
        selections[key] = manifest
        if manifest.pack and not (root / manifest.pack.path).resolve().is_relative_to(
            root.resolve()
        ):
            raise ValueError(f"Capture pack escapes Bronze root: {manifest.pack.path}")
    yield from merged_captures(
        LocalBronzeStorage(storage_backend="local", root=root),
        "",
        ((manifest, families[manifest.endpoint_key]) for _, manifest in sorted(selections.items())),
        start,
        end,
    )


def find_hour_packs(
    storage: BronzeStorage,
    prefix: str,
    manifest: ProviderManifest,
    start: datetime,
    end: datetime,
    archived: Collection[tuple[str, date]] = (),
) -> list[tuple[HourManifest, str]]:
    """Checked format 2 hour manifests overlapping the window, in feed and time order.

    One listing per feed-day finds the hours; a feed-day already covered by a
    format 1 day archive is skipped.
    """
    provider = manifest.provider.provider_id
    found: list[tuple[HourManifest, str]] = []
    first = start.astimezone(UTC).replace(minute=0, second=0, microsecond=0)
    for endpoint, family in capture_feeds(manifest).items():
        day = first.date()
        while day <= end.astimezone(UTC).date():
            if (endpoint, day) not in archived:
                expected = {
                    prefix + hour_keys(provider, endpoint, day, hour)[1]: hour
                    for hour in range(24)
                    if first <= datetime.combine(day, time(hour), UTC) <= end.astimezone(UTC)
                }
                listing = f"{prefix}packs/v2/{provider}/{endpoint}/utc_date={day}/"
                for key in storage.list_keys(listing):
                    if (hour := expected.get(key)) is None:
                        continue
                    hm = decode_hour_manifest(storage.read_bytes(key))
                    if (hm.provider_id, hm.endpoint_key, hm.utc_date, hm.utc_hour) != (
                        provider,
                        endpoint,
                        day,
                        hour,
                    ) or hm.feed_kind != family:
                        raise ManifestInvalid(f"Hour manifest disagrees with its key: {key}")
                    found.append((hm, family))
            day += timedelta(days=1)
    return sorted(
        found, key=lambda item: (item[0].endpoint_key, item[0].utc_date, item[0].utc_hour)
    )


def without_packed(
    files: Iterable[LooseCapture], hours: Iterable[tuple[HourManifest, str]]
) -> list[LooseCapture]:
    """Drop per-poll objects an hour pack already holds, by capture time and checksum.

    During dual writes and on a cutover day the same capture exists in both
    layouts; the pack copy carries the full checksum and is kept.
    """
    packed = {
        (hm.endpoint_key, capture.captured_at_utc, capture.sha256[:12])
        for hm, _ in hours
        for capture in hm.captures
    }
    return [f for f in files if (f.endpoint, f.captured, f.checksum) not in packed]


def hour_packs_present(
    hours: Iterable[tuple[HourManifest, str]], start: datetime, end: datetime
) -> bool:
    """Whether a declared realtime feed has an hour-packed capture inside the window."""
    return any(
        family in REALTIME_FEEDS
        and any(start <= capture.captured_at_utc <= end for capture in hm.captures)
        for hm, family in hours
    )


def merged_captures(
    storage: BronzeStorage,
    prefix: str,
    selections: Iterable[tuple[Manifest, str]],
    start: datetime,
    end: datetime,
    loose: Iterable[DayCapture] = (),
    hours: Iterable[tuple[HourManifest, str]] = (),
) -> Iterator[DayCapture | FeedPoll]:
    streams: list[Iterator[DayCapture | FeedPoll]] = [iter(loose)]
    for manifest, family in selections:
        if start.date() <= manifest.utc_date <= end.date():
            streams.append(_packed_day(storage, prefix, manifest, family, start, end))
            streams.append(_manifest_only_polls(manifest, start, end))
    by_feed: dict[str, list[tuple[HourManifest, str]]] = {}
    for hm, family in hours:
        by_feed.setdefault(hm.endpoint_key, []).append((hm, family))
    for feed_hours in by_feed.values():
        # Hours of one feed are disjoint, so one pack stream is open per feed at a time.
        ordered = sorted(feed_hours, key=lambda item: (item[0].utc_date, item[0].utc_hour))
        streams.append(
            chain.from_iterable(
                _hour_inputs(storage, prefix, hm, family, start, end) for hm, family in ordered
            )
        )
    captures = merge(*streams, key=lambda capture: capture.captured_at_utc)
    first = next(captures, None)
    if first is None:
        raise ValueError("No archived captures in the service-day input window")
    yield first
    yield from captures


def realtime_feeds(manifest: ProviderManifest) -> dict[str, str]:
    return {
        endpoint: feed.feed_kind.value
        for endpoint, feed in manifest.feeds.items()
        if feed.is_enabled and feed.feed_kind.value in REALTIME_FEEDS
    }


def realtime_capture_present(
    selections: Iterable[tuple[Manifest, str]], start: datetime, end: datetime
) -> bool:
    """Whether a declared realtime feed has a packed capture inside the window."""
    return any(
        family in REALTIME_FEEDS
        and any(
            capture.packed and start <= capture.captured_at_utc <= end
            for capture in manifest.captures
        )
        for manifest, family in selections
    )


def capture_feeds(manifest: ProviderManifest) -> dict[str, str]:
    return {
        **realtime_feeds(manifest),
        **{
            endpoint: manifest.feeds[endpoint].feed_kind.value
            for endpoint in alert_sources(manifest)
        },
    }


class _PackReader:
    def __init__(self, stream: ByteStream) -> None:
        self.stream = stream
        self.digest = hashlib.sha256()
        self.size = 0

    def read(self, size: int = -1) -> bytes:
        data = self.stream.read(size)
        self.digest.update(data)
        self.size += len(data)
        return data


def _hour_inputs(
    storage: BronzeStorage,
    prefix: str,
    manifest: HourManifest,
    family: str,
    start: datetime,
    end: datetime,
) -> Iterator[DayCapture | FeedPoll]:
    """One hour's payloads and failed polls in time order; quiet-hour skips are not polls."""
    failures: list[DayCapture | FeedPoll] = [
        FeedPoll(
            manifest.endpoint_key,
            poll.time_utc,
            f"{manifest.utc_date}T{manifest.utc_hour:02d}#{poll.ordinal}",
            "error",
            None,
            None,
            None,
        )
        for poll in manifest.polls
        if poll.status == "failed" and start <= poll.time_utc <= end
    ]
    yield from merge(
        failures,
        _hour_payloads(storage, prefix, manifest, family, start, end),
        key=lambda item: item.captured_at_utc,
    )


def _hour_payloads(
    storage: BronzeStorage,
    prefix: str,
    manifest: HourManifest,
    family: str,
    start: datetime,
    end: datetime,
) -> Iterator[DayCapture]:
    if manifest.pack is None or not any(
        start <= c.captured_at_utc <= end for c in manifest.captures
    ):
        return
    streams, packed = hour_layout(manifest)
    key = prefix + manifest.pack.path
    with storage.open_stream(key) as source:
        stream = _PackReader(source)
        for entry, payload in zip(
            manifest.captures, read_pack(stream, streams, packed, codec="zstd"), strict=True
        ):
            if start <= entry.captured_at_utc <= end:
                yield DayCapture(
                    family, manifest.endpoint_key, entry.captured_at_utc, entry.name, payload
                )
        if (
            stream.read(1)
            or stream.size != manifest.pack.byte_size
            or stream.digest.hexdigest() != manifest.pack.sha256
        ):
            raise ValueError(f"Capture pack checksum or size differs from manifest: {key}")


def _manifest_only_polls(manifest: Manifest, start: datetime, end: datetime) -> Iterator[FeedPoll]:
    entries = {entry.capture_row_id: entry for entry in manifest.captures}
    for poll in manifest.polls:
        if not start <= poll.time_utc <= end or poll.status == "not_scheduled":
            continue
        capture = entries.get(poll.capture_row_id) if poll.capture_row_id is not None else None
        if (
            capture is not None
            and capture.packed
            and capture.ingestion_run_id == poll.ingestion_run_id
            and start <= capture.captured_at_utc <= end
        ):
            # The payload supplies the outcome and header for this attempt.
            continue
        duplicate = poll.status == "skipped_identical"
        if duplicate and poll.duplicate_of_row_id is not None:
            capture = entries.get(poll.duplicate_of_row_id)
        yield FeedPoll(
            manifest.endpoint_key,
            poll.time_utc,
            str(poll.ingestion_run_id),
            "duplicate" if duplicate else "error",
            poll.feed_timestamp_utc if poll.feed_timestamp_source == "header" else None,
            capture.byte_size if capture is not None else None,
            poll.entity_count,
        )


def _packed_day(
    storage: BronzeStorage,
    prefix: str,
    manifest: Manifest,
    family: str,
    start: datetime,
    end: datetime,
) -> Iterator[DayCapture]:
    packed = []
    entries = [c for c in manifest.captures if c.packed]
    if manifest.pack is None or not any(start <= c.captured_at_utc <= end for c in entries):
        return
    for entry in entries:
        assert entry.stream is not None and entry.offset is not None
        packed.append(PackedCapture(entry.stream, entry.offset, entry.byte_size, entry.sha256))
    key = prefix + manifest.pack.path
    with storage.open_stream(key) as source:
        stream = _PackReader(source)
        for entry, payload in zip(
            entries, read_pack(stream, manifest.streams, packed), strict=True
        ):
            if start <= entry.captured_at_utc <= end:
                yield DayCapture(
                    family,
                    manifest.endpoint_key,
                    entry.captured_at_utc,
                    str(entry.ingestion_run_id),
                    payload,
                )
        if (
            stream.read(1)
            or stream.size != manifest.pack.byte_size
            or stream.digest.hexdigest() != manifest.pack.sha256
        ):
            raise ValueError(f"Capture pack checksum or size differs from manifest: {key}")
