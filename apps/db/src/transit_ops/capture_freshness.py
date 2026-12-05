"""Check declared raw capture feeds using Bronze object keys.

Evidence, newest wins: per-poll objects, hourly format 2 packs, and the capture
worker's heartbeat object. A feed the heartbeat reports as not_scheduled (inside
its declared quiet hours) is fresh while the heartbeat itself is current.
"""

import argparse
import json
import re
from contextlib import closing
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Literal
from zoneinfo import ZoneInfo

from transit_ops.core.models import ProviderManifest
from transit_ops.history.manifest import HOUR_PACK_ROOT, decode_hour_manifest
from transit_ops.ingestion.common import project_root
from transit_ops.ingestion.storage import BronzeStorage, BronzeStorageScope
from transit_ops.providers.registry import ProviderRegistry
from transit_ops.raw_capture import (
    HEARTBEAT_ROOT,
    REMOTE_HEARTBEAT_SECONDS,
    STATIC,
    archive_feed,
    capture_fresh_for_seconds,
    in_quiet_hours,
    quiet_hours_end,
)
from transit_ops.settings import Settings

_DAY = re.compile(r"\d{4}-\d{2}-\d{2}/")
_OBJECT = re.compile(r"(\d{8}T\d{12}Z)__[0-9a-f]{12}__[^/]+")
PACK_LAG_SECONDS = 3600
_HOUR_MANIFEST = re.compile(r"hour=(\d{2})/\d{4}-\d{2}-\d{2}T\d{2}\.manifest\.json\.gz")


@dataclass(frozen=True)
class Heartbeat:
    updated_at: datetime
    interval_seconds: int
    feeds: dict[str, dict[str, object]]


@dataclass(frozen=True)
class CaptureReading:
    city: str
    feed: str
    status: Literal["fresh", "late", "missing", "unavailable"]
    age_seconds: int | None
    limit_seconds: int


def _latest_in_prefix(
    storage: BronzeStorage, day_prefix: str, search_prefix: str, day: date, now: datetime
) -> datetime | None:
    latest = None
    for key in storage.list_keys(search_prefix):
        if match := _OBJECT.fullmatch(key.removeprefix(day_prefix)):
            try:
                captured = datetime.strptime(match[1], "%Y%m%dT%H%M%S%fZ").replace(tzinfo=UTC)
            except ValueError:
                continue
            if captured.date() == day and captured <= now:
                latest = max(latest, captured) if latest else captured
    return latest


def _latest_capture(
    storage: BronzeStorage, prefix: str, now: datetime, *, narrow_hours: bool = False
) -> datetime | None:
    if narrow_hours:
        for hour in (now, now - timedelta(hours=1)):
            day_prefix = f"{prefix}{hour:%Y-%m-%d}/"
            latest = _latest_in_prefix(
                storage, day_prefix, f"{day_prefix}{hour:%Y%m%dT%H}", hour.date(), now
            )
            if latest is not None:
                return latest
    # List day partitions first to avoid paging through all retained objects.
    days = []
    for child in storage.list_prefixes(prefix):
        suffix = child.removeprefix(prefix)
        if _DAY.fullmatch(suffix):
            try:
                day = date.fromisoformat(suffix[:-1])
            except ValueError:
                continue
            if day <= now.date():
                days.append((day, child))
    for day, child in sorted(days, reverse=True):
        latest = _latest_in_prefix(storage, child, child, day, now)
        if latest is not None:
            return latest
    return None


def _parse_utc(value: object) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed.astimezone(UTC) if parsed.utcoffset() is not None else None


def _heartbeat(storage: BronzeStorage, city: str, now: datetime) -> Heartbeat | None:
    """The worker's heartbeat, if present, well formed and not ahead of ``now``."""
    key = f"{HEARTBEAT_ROOT}/{city}.json"
    if not storage.exists(key):
        return None
    try:
        document = json.loads(storage.read_bytes(key))
    except ValueError:
        return None
    if not isinstance(document, dict) or document.get("provider") != city:
        return None
    updated = _parse_utc(document.get("updated_at_utc"))
    interval = document.get("heartbeat_seconds", REMOTE_HEARTBEAT_SECONDS)
    feeds = document.get("feeds")
    if (
        updated is None
        or updated > now + timedelta(seconds=60)
        or type(interval) is not int
        or interval <= 0
        or not isinstance(feeds, dict)
    ):
        return None
    return Heartbeat(
        updated,
        interval,
        {key: value for key, value in feeds.items() if isinstance(value, dict)},
    )


def _latest_pack(storage: BronzeStorage, city: str, feed: str, now: datetime) -> datetime | None:
    """The newest capture time in this or the previous UTC day's hour packs."""
    for day in (now.date(), now.date() - timedelta(days=1)):
        prefix = f"{HOUR_PACK_ROOT}/{city}/{feed}/utc_date={day}/"
        hours = sorted(
            (
                (int(match[1]), key)
                for key in storage.list_keys(prefix)
                if (match := _HOUR_MANIFEST.fullmatch(key.removeprefix(prefix)))
            ),
            reverse=True,
        )
        for _, key in hours:
            manifest = decode_hour_manifest(storage.read_bytes(key))
            captured = [c.captured_at_utc for c in manifest.captures if c.captured_at_utc <= now]
            if captured:
                return max(captured)
    return None


def _quiet_pause_applies(manifest: ProviderManifest, heartbeat: Heartbeat, now: datetime) -> bool:
    """Whether a not_scheduled heartbeat is explained by the declared pausing quiet hours.

    Only a pause (quiet hours without interval_seconds) skips polls. The claim holds
    inside the window, or for one heartbeat interval after a window the heartbeat
    was written in; anything else is judged on capture evidence like any feed.
    """
    quiet = manifest.capture_quiet_hours
    if quiet is None or quiet.interval_seconds is not None:
        return False
    zone = ZoneInfo(manifest.provider.timezone)
    if in_quiet_hours(quiet, zone, now):
        return True
    if not in_quiet_hours(quiet, zone, heartbeat.updated_at):
        return False
    ended = quiet_hours_end(quiet, zone, heartbeat.updated_at)
    return now <= ended + timedelta(seconds=heartbeat.interval_seconds)


def check_capture_freshness(
    registry: ProviderRegistry, storage: BronzeStorage, *, now: datetime
) -> list[CaptureReading]:
    readings = []
    for city in registry.list_provider_ids():
        manifest = registry.get_provider(city)
        if not manifest.capture_enabled:
            continue
        try:
            heartbeat = _heartbeat(storage, city, now)
        except Exception:
            heartbeat = None
        for endpoint, feed in manifest.feeds.items():
            if not feed.is_enabled:
                continue
            limit = capture_fresh_for_seconds(feed)
            realtime = feed.feed_kind not in STATIC
            if realtime:
                limit = max(900, limit)
            partition = "captured_at_utc" if realtime else "ingested_at_utc"
            folder = archive_feed(feed)
            # A current heartbeat is evidence the worker is alive; its capture times
            # may be one heartbeat interval old when they are read.
            beat = (
                heartbeat.feeds.get(endpoint)
                if heartbeat is not None
                and (now - heartbeat.updated_at).total_seconds()
                <= 2 * heartbeat.interval_seconds + 60
                else None
            )
            if (
                beat is not None
                and heartbeat is not None
                and realtime
                and beat.get("status") == "not_scheduled"
                and _quiet_pause_applies(manifest, heartbeat, now)
            ):
                age = max(0, int((now - heartbeat.updated_at).total_seconds()))
                readings.append(CaptureReading(city, endpoint, "fresh", age, limit))
                continue
            try:
                evidence: list[tuple[datetime, int]] = []
                captured = _latest_capture(
                    storage, f"{city}/{folder}/{partition}=", now, narrow_hours=realtime
                )
                if captured is not None:
                    evidence.append((captured, limit))
                if realtime and (packed := _latest_pack(storage, city, folder, now)):
                    # A pack is shipped only after its UTC hour ends.
                    evidence.append((packed, limit + PACK_LAG_SECONDS))
            except Exception:
                # Storage exceptions can include request URLs or authentication details.
                readings.append(CaptureReading(city, endpoint, "unavailable", None, limit))
                continue
            if beat is not None and heartbeat is not None:
                reported = _parse_utc(beat.get("last_capture_at_utc"))
                if reported is not None and reported <= now:
                    evidence.append((reported, limit + heartbeat.interval_seconds))
            if not evidence:
                readings.append(CaptureReading(city, endpoint, "missing", None, limit))
                continue
            age_limit = [(int((now - at).total_seconds()), allowed) for at, allowed in evidence]
            fresh = [item for item in age_limit if item[0] <= item[1]]
            age, allowed = min(fresh or age_limit)
            status: Literal["late", "fresh"] = "fresh" if fresh else "late"
            readings.append(CaptureReading(city, endpoint, status, age, allowed))
    return readings


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--provider-dir", type=Path, default=project_root() / "config" / "providers"
    )
    args = parser.parse_args()
    try:
        settings = Settings(_env_file=None)  # type: ignore[call-arg]
        registry = ProviderRegistry(args.provider_dir, settings=settings)
        with closing(BronzeStorageScope(settings, project_root=project_root())) as scope:
            readings = check_capture_freshness(
                registry, scope.resolve(settings.BRONZE_STORAGE_BACKEND), now=datetime.now(UTC)
            )
    except Exception:
        print("Raw capture probe unavailable. Check provider and storage configuration.")
        return 1

    for reading in readings:
        details = (
            f" (age {reading.age_seconds}s, limit {reading.limit_seconds}s)"
            if reading.age_seconds is not None
            else ""
        )
        print(f"{reading.city}/{reading.feed}: {reading.status}{details}")
    return int(any(reading.status != "fresh" for reading in readings))


if __name__ == "__main__":
    raise SystemExit(main())
