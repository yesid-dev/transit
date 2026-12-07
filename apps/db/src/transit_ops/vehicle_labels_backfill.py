"""Idempotent backfill of daily vehicle display label side files from raw captures."""

from __future__ import annotations

import json
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from transit_ops.clean_day import capture_window_end
from transit_ops.clean_day_inputs import (
    declaration_for,
    find_hour_packs,
    find_loose_captures,
    hour_packs_present,
    merged_captures,
    read_loose_captures,
    realtime_capture_present,
    without_packed,
)
from transit_ops.clean_day_output import version_key
from transit_ops.clean_day_realtime import DayCapture, FeedPoll, read_capture
from transit_ops.clean_days import _capture_manifests, _publish_vehicle_labels, parse_date
from transit_ops.core.models import ProviderManifest
from transit_ops.gtfs.vehicle_instance_rule import SANITY_DELAY_SECONDS
from transit_ops.ingestion.storage import BronzeStorage, storage_for_location
from transit_ops.lake.objects import ObjectKeyTaken
from transit_ops.providers.schedule import service_day_start
from transit_ops.realtime_decode import (
    iter_record_vehicles,
    source_second,
    unique_vehicle_labels,
)
from transit_ops.s3 import format_storage_error

_OVERNIGHT_SERVICE_SECONDS = 30 * 3600


@dataclass
class BackfillSummary:
    """Outcome counters for a vehicle-labels backfill run."""

    published: dict[str, dict[str, int]] = field(default_factory=dict)
    already_present: dict[str, list[str]] = field(default_factory=dict)
    not_built: dict[str, list[str]] = field(default_factory=dict)
    unmeasured: dict[str, list[str]] = field(default_factory=dict)
    no_raw: dict[str, list[str]] = field(default_factory=dict)
    no_labels: dict[str, list[str]] = field(default_factory=dict)
    skipped_unlabelled: list[str] = field(default_factory=list)
    failed: dict[str, dict[str, str]] = field(default_factory=dict)
    dry_run: bool = False

    def as_dict(self) -> dict[str, Any]:
        return {
            "dry_run": self.dry_run,
            "published": self.published,
            "already_present": self.already_present,
            "not_built": self.not_built,
            "unmeasured": self.unmeasured,
            "no_raw": self.no_raw,
            "no_labels": self.no_labels,
            "skipped_unlabelled": self.skipped_unlabelled,
            "failed": self.failed,
        }


def labelled_provider_ids() -> list[str]:
    """Return sorted provider ids whose declaration enables separate vehicle display labels."""
    directory = Path(__file__).resolve().parents[2] / "config" / "providers"
    ids: list[str] = []
    for path in sorted(directory.glob("*.yaml")):
        declaration = declaration_for(path.stem, directory=directory)
        if _provider_uses_vehicle_labels(declaration):
            ids.append(declaration.provider.provider_id)
    return ids


def _provider_uses_vehicle_labels(declaration: ProviderManifest) -> bool:
    return (
        declaration.realtime.vehicle_label_source == "label"
        and declaration.public.stable_vehicle_ids is not False
    )


def _parse_start_date(raw: str | None) -> date | None:
    if not raw or len(raw) != 8 or not raw.isdigit():
        return None
    try:
        return date(int(raw[:4]), int(raw[4:6]), int(raw[6:8]))
    except ValueError:
        return None


def _vehicle_position_captures(
    raw: BronzeStorage,
    raw_prefix: str,
    declaration: ProviderManifest,
    start: datetime,
    end: datetime,
) -> Iterator[DayCapture | FeedPoll] | None:
    selections = [
        (manifest, family)
        for manifest, family in _capture_manifests(raw, raw_prefix, declaration, start, end)
        if family == "vehicle_positions"
    ]
    archived = {(manifest.endpoint_key, manifest.utc_date) for manifest, _ in selections}
    hours = [
        (pack, family)
        for pack, family in find_hour_packs(raw, raw_prefix, declaration, start, end, archived)
        if family == "vehicle_positions"
    ]
    loose = [
        capture
        for capture in without_packed(
            find_loose_captures(raw, raw_prefix, declaration, start, end, archived),
            hours,
        )
        if capture.family == "vehicle_positions"
    ]
    if not (
        loose
        or realtime_capture_present(selections, start, end)
        or hour_packs_present(hours, start, end)
    ):
        return None
    return merged_captures(
        raw, raw_prefix, selections, start, end, read_loose_captures(raw, loose), hours
    )


def extract_day_vehicle_labels(
    raw: BronzeStorage,
    raw_prefix: str,
    declaration: ProviderManifest,
    day: date,
) -> dict[str, str] | None:
    """Extract unique vehicle display labels for one service day from raw position captures.

    Returns ``None`` when no raw ``vehicle_positions`` captures exist in the service-day window.
    """
    zone = ZoneInfo(declaration.provider.timezone)
    anchor = service_day_start(day, zone)
    margin = timedelta(seconds=SANITY_DELAY_SECONDS)
    start = anchor - margin
    end = capture_window_end(anchor, _OVERNIGHT_SERVICE_SECONDS)
    captures = _vehicle_position_captures(raw, raw_prefix, declaration, start, end)
    if captures is None:
        return None

    seen_payloads: dict[tuple[str, bytes], FeedPoll] = {}
    observations: set[tuple[str, str | None]] = set()
    saw_capture = False
    for capture in captures:
        if not isinstance(capture, DayCapture) or capture.family != "vehicle_positions":
            continue
        saw_capture = True
        poll, message = read_capture(capture, seen_payloads)
        if message is None or poll.result != "ok":
            continue
        captured = capture.captured_at_utc
        capture_second = int(captured.timestamp())
        header = poll.feed_timestamp_utc
        header_stamp = int(header.timestamp()) if header is not None else message.header.timestamp
        feed_second = source_second(header_stamp, capture_second, capture_second)
        captured_local_date = captured.astimezone(zone).date()
        for live in iter_record_vehicles(
            message,
            capture_second,
            feed_second,
            vehicle_label_source="label",
        ):
            if not live.vehicle_id:
                continue
            dated = _parse_start_date(live.start_date)
            if dated == day or (dated is None and captured_local_date == day):
                observations.add((live.vehicle_id, live.vehicle_label))
    if not saw_capture:
        return None
    return unique_vehicle_labels(observations)


def backfill_vehicle_labels(
    source: str,
    dest: str,
    *,
    first: str,
    last: str,
    providers: list[str] | None = None,
    dry_run: bool = False,
) -> BackfillSummary:
    """Write missing vehicle_labels/v1 side files for built days without touching Parquet."""
    start_day = parse_date(first)
    end_day = parse_date(last)
    if start_day > end_day:
        raise ValueError("--from must be on or before --to")

    raw, raw_prefix = storage_for_location(source, "SOURCE")
    clean, clean_prefix = storage_for_location(dest, "DEST")
    selected = list(providers) if providers else labelled_provider_ids()
    summary = BackfillSummary(dry_run=dry_run)

    for provider_id in selected:
        declaration = declaration_for(provider_id)
        if not _provider_uses_vehicle_labels(declaration):
            summary.skipped_unlabelled.append(provider_id)
            continue

        day_start = (
            max(start_day, declaration.clean_days_from)
            if declaration.clean_days_from is not None
            else start_day
        )
        for ordinal in range(day_start.toordinal(), end_day.toordinal() + 1):
            day = date.fromordinal(ordinal)
            day_iso = day.isoformat()
            manifest_key = f"{clean_prefix}{version_key(provider_id, day)}/manifest.json"
            label_key = f"{clean_prefix}vehicle_labels/v1/{version_key(provider_id, day)}.json"
            try:
                if not clean.exists(manifest_key):
                    summary.not_built.setdefault(provider_id, []).append(day_iso)
                    continue
                if clean.exists(label_key):
                    summary.already_present.setdefault(provider_id, []).append(day_iso)
                    continue
                manifest = json.loads(clean.read_bytes(manifest_key))
                if manifest.get("status") == "unmeasured":
                    summary.unmeasured.setdefault(provider_id, []).append(day_iso)
                    continue
                labels = extract_day_vehicle_labels(raw, raw_prefix, declaration, day)
                if labels is None:
                    summary.no_raw.setdefault(provider_id, []).append(day_iso)
                    continue
                if not labels:
                    summary.no_labels.setdefault(provider_id, []).append(day_iso)
                    continue
                if not dry_run:
                    try:
                        _publish_vehicle_labels(clean, clean_prefix, day, provider_id, labels)
                    except ObjectKeyTaken:
                        summary.already_present.setdefault(provider_id, []).append(day_iso)
                        continue
                summary.published.setdefault(provider_id, {})[day_iso] = len(labels)
            except Exception as error:
                summary.failed.setdefault(provider_id, {})[day_iso] = format_storage_error(error)
    return summary
