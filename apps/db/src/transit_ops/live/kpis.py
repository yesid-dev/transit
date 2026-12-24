"""Aggregate live KPIs across public cities directly from the local live/v2 tree."""

from __future__ import annotations

import json
import math
import stat
import threading
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import TypeGuard

import yaml  # type: ignore[import-untyped]

AGGREGATE_VERSION = 2
# A city polled more slowly declares max_gap_seconds, which replaces this cap so its
# vehicles stay live between two ordinary polls.
KPI_VEHICLE_LIVE_AGE_LIMIT_SECONDS = 60
CLOCK_FUTURE_SKEW_SECONDS = 5
TOP_ROUTES_LIMIT = 5
KPIS_ROUTE_PATH = "/live/v2/kpis.json"


@dataclass(frozen=True, slots=True)
class _FeedHealth:
    captured_at_s: float
    source_at_s: float
    fresh_for_seconds: float
    source_lag_seconds: float
    read_failed: bool
    idle: bool = False


@dataclass(frozen=True, slots=True)
class _RouteAggregate:
    route: str
    city: str
    vehicles: int
    delay_sum: float
    delay_count: int


@dataclass(frozen=True, slots=True)
class _CitySummary:
    city: str
    vehicle_feeds: tuple[_FeedHealth, ...]
    trip_feeds: tuple[_FeedHealth, ...]
    has_vehicles: bool
    vehicles: int
    delay_sum: float
    delay_count: int
    routes_live: int
    routes_total: int | None
    top_routes: tuple[_RouteAggregate, ...]


@dataclass(frozen=True, slots=True)
class _CacheEntry:
    mtime_ns: int
    size: int
    summary: _CitySummary | None


def _is_finite_number(value: object) -> TypeGuard[int | float]:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def _is_non_negative_int(value: object) -> TypeGuard[int]:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _parse_iso_epoch_s(value: object) -> float | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        stamp = datetime.fromisoformat(value)
    except ValueError:
        return None
    if stamp.utcoffset() is None:
        return None
    return stamp.timestamp()


def _format_utc_z(epoch_s: float) -> str:
    return datetime.fromtimestamp(math.floor(epoch_s), tz=UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _rounded_mean(total: float, count: int) -> int | None:
    if count <= 0:
        return None
    # Match JavaScript Math.sign(sum) * Math.round(Math.abs(sum) / count).
    magnitude = math.floor(abs(total) / count + 0.5)
    if magnitude == 0:
        return 0
    return -magnitude if total < 0 else magnitude


def _parse_feed_health(value: object) -> _FeedHealth:
    if not isinstance(value, Mapping):
        return _FeedHealth(0.0, 0.0, 0.0, 0.0, True)
    idle = value.get("idle") is True
    captured = _parse_iso_epoch_s(value.get("captured_at"))
    raw_source = value.get("source_at")
    source = captured if raw_source is None else _parse_iso_epoch_s(raw_source)
    fresh_for = value.get("fresh_for_seconds")
    source_lag = value.get("source_lag_seconds")
    read_failed = value.get("read_failed")
    if (
        captured is None
        or source is None
        or not _is_finite_number(fresh_for)
        or not _is_finite_number(source_lag)
        or not isinstance(read_failed, bool)
    ):
        return _FeedHealth(0.0, 0.0, 0.0, 0.0, True, idle=idle)
    return _FeedHealth(
        captured_at_s=captured,
        source_at_s=source,
        fresh_for_seconds=float(fresh_for),
        source_lag_seconds=float(source_lag),
        read_failed=read_failed,
        idle=idle,
    )


def _active_family_feeds(feeds: tuple[_FeedHealth, ...]) -> tuple[_FeedHealth, ...]:
    """Use non-idle endpoints when any are scheduled to run, falling back if all are idle."""
    active = tuple(feed for feed in feeds if not feed.idle)
    return active if active else feeds


def _extract_family_feeds(feeds: object, family: str) -> tuple[_FeedHealth, ...]:
    if not isinstance(feeds, Mapping):
        return ()
    matched: list[_FeedHealth] = []
    for key, value in feeds.items():
        if not isinstance(value, Mapping):
            continue
        declared = value.get("family")
        if declared == family or (declared is None and key == family):
            matched.append(_parse_feed_health(value))
    return tuple(matched)


def _is_current_feed(feed: _FeedHealth, now_s: float, limit_s: float | None = None) -> bool:
    if feed.read_failed or feed.fresh_for_seconds <= 0:
        return False
    max_age = (
        min(feed.fresh_for_seconds, limit_s)
        if limit_s is not None
        else feed.fresh_for_seconds
    )
    captured_age = now_s - feed.captured_at_s
    source_age = now_s - feed.source_at_s
    return (
        -CLOCK_FUTURE_SKEW_SECONDS <= captured_age < max_age
        and -CLOCK_FUTURE_SKEW_SECONDS <= source_age < max_age + feed.source_lag_seconds
    )


def _feed_expiry_s(feed: _FeedHealth, limit_s: float | None = None) -> float:
    max_age = (
        min(feed.fresh_for_seconds, limit_s)
        if limit_s is not None
        else feed.fresh_for_seconds
    )
    return min(
        feed.captured_at_s + max_age,
        feed.source_at_s + max_age + feed.source_lag_seconds,
    )


def _parse_city_snapshot(
    city: str, payload: object, last_routes_total: int | None
) -> _CitySummary | None:
    if not isinstance(payload, Mapping):
        return None
    if payload.get("version") != 2 or payload.get("city") != city:
        return None

    schedule = payload.get("schedule")
    routes_total = last_routes_total
    if isinstance(schedule, Mapping):
        raw_total = schedule.get("routes_total")
        if _is_non_negative_int(raw_total):
            routes_total = raw_total

    raw_vehicles = payload.get("vehicle_positions")
    has_vehicles = isinstance(raw_vehicles, list)
    vehicle_count = 0
    delay_sum = 0.0
    delay_count = 0
    by_route: dict[str, list[float]] = {}
    if isinstance(raw_vehicles, list):
        vehicle_count = len(raw_vehicles)
        for item in raw_vehicles:
            if not isinstance(item, Mapping):
                continue
            raw_delay = item.get("delay")
            if _is_finite_number(raw_delay):
                has_delay = True
                delay_val = float(raw_delay)
                delay_sum += delay_val
                delay_count += 1
            else:
                has_delay = False
                delay_val = 0.0
            route_id = item.get("route_id")
            if not isinstance(route_id, str) or not route_id:
                continue
            entry = by_route.get(route_id)
            if entry is None:
                entry = [0.0, 0.0, 0.0]
                by_route[route_id] = entry
            entry[0] += 1.0
            if has_delay:
                entry[1] += delay_val
                entry[2] += 1.0

    top_routes = tuple(
        _RouteAggregate(
            route=route_id,
            city=city,
            vehicles=int(stats[0]),
            delay_sum=stats[1],
            delay_count=int(stats[2]),
        )
        for route_id, stats in sorted(
            by_route.items(), key=lambda pair: (-int(pair[1][0]), pair[0])
        )[:TOP_ROUTES_LIMIT]
    )

    feeds = payload.get("feeds")
    return _CitySummary(
        city=city,
        vehicle_feeds=_extract_family_feeds(feeds, "vehicle_positions"),
        trip_feeds=_extract_family_feeds(feeds, "trip_updates"),
        has_vehicles=has_vehicles,
        vehicles=vehicle_count,
        delay_sum=delay_sum,
        delay_count=delay_count,
        routes_live=len(by_route),
        routes_total=routes_total,
        top_routes=top_routes,
    )


def _public_declarations(provider_dir: Path) -> Iterator[tuple[str, Mapping[str, object]]]:
    for path in sorted(provider_dir.glob("*.yaml")):
        raw = yaml.safe_load(path.read_text(encoding="utf-8"))
        if not isinstance(raw, Mapping) or raw.get("stage") != "public":
            continue
        provider_id = raw.get("id")
        yield (provider_id if isinstance(provider_id, str) and provider_id else path.stem), raw


def load_public_cities(provider_dir: Path) -> tuple[str, ...]:
    """Read the sorted IDs of all ``stage: public`` provider declarations in ``provider_dir``."""
    return tuple(sorted({city for city, _ in _public_declarations(provider_dir)}))


def load_vehicle_age_limits(provider_dir: Path) -> dict[str, int]:
    """Each public city's live vehicle age cap when its declared poll spacing is longer."""
    limits: dict[str, int] = {}
    for city, raw in _public_declarations(provider_dir):
        gap = raw.get("max_gap_seconds")
        if isinstance(gap, int) and not isinstance(gap, bool):
            if gap > KPI_VEHICLE_LIVE_AGE_LIMIT_SECONDS:
                limits[city] = gap
    return limits


class LiveKpiAggregator:
    """Compute compact multi-city live KPI summaries from local ``live/v2/<city>.json`` files.

    Each city snapshot is cached by ``(mtime_ns, size)`` so unchanged snapshots require only a
    ``stat()`` call per request.
    """

    def __init__(
        self,
        root: Path,
        *,
        public_cities: Sequence[str] | None = None,
        provider_dir: Path | None = None,
    ) -> None:
        self._root = root
        self._vehicle_age_limits = (
            load_vehicle_age_limits(provider_dir) if provider_dir is not None else {}
        )
        if public_cities is not None:
            self._public_cities: tuple[str, ...] | None = tuple(sorted(set(public_cities)))
        elif provider_dir is not None:
            self._public_cities = load_public_cities(provider_dir)
        else:
            self._public_cities = None
        self._lock = threading.Lock()
        self._cache: dict[str, _CacheEntry] = {}
        self._known_routes_total: dict[str, int] = {}

    def _target_cities(self) -> tuple[str, ...]:
        if self._public_cities is not None:
            return self._public_cities
        live_dir = self._root / "live" / "v2"
        if not live_dir.is_dir():
            return ()
        cities: list[str] = []
        for path in live_dir.iterdir():
            if (
                path.name.startswith(".")
                or path.suffix != ".json"
                or path.name == "kpis.json"
            ):
                continue
            if path.is_file() and not path.is_symlink():
                cities.append(path.stem)
        cities.sort()
        return tuple(cities)

    def _load_city(self, city: str) -> _CitySummary | None:
        path = self._root / "live" / "v2" / f"{city}.json"
        try:
            info = path.lstat()
        except OSError:
            self._cache.pop(city, None)
            return None
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
            self._cache.pop(city, None)
            return None
        cached = self._cache.get(city)
        if (
            cached is not None
            and cached.mtime_ns == info.st_mtime_ns
            and cached.size == info.st_size
        ):
            return cached.summary
        try:
            payload = json.loads(path.read_bytes())
        except (OSError, ValueError):
            self._cache[city] = _CacheEntry(info.st_mtime_ns, info.st_size, None)
            return None
        summary = _parse_city_snapshot(city, payload, self._known_routes_total.get(city))
        if summary is not None and summary.routes_total is not None:
            self._known_routes_total[city] = summary.routes_total
        self._cache[city] = _CacheEntry(info.st_mtime_ns, info.st_size, summary)
        return summary

    def summarize(self, now: datetime | None = None) -> dict[str, object]:
        """Build the aggregate KPI document evaluated against ``now``."""
        current = now.astimezone(UTC) if now is not None else datetime.now(UTC)
        now_s = current.timestamp()
        with self._lock:
            cities = self._target_cities()
            summaries = [self._load_city(city) for city in cities]

        cities_total = len(cities)
        cities_live = 0
        vehicles_total = 0
        routes_live_total = 0
        routes_total_sum = 0
        routes_total_complete = True
        delays_usable_cities = 0
        delay_sum_total = 0.0
        delay_count_total = 0
        newest_captured_s: float | None = None
        max_vehicle_expiry_s: float | None = None
        max_delays_expiry_s: float | None = None
        route_candidates: list[tuple[int, str, str, int | None]] = []

        for summary in summaries:
            if summary is None:
                continue
            vehicle_feeds = _active_family_feeds(summary.vehicle_feeds)
            if not summary.has_vehicles or not vehicle_feeds:
                continue
            age_limit = self._vehicle_age_limits.get(
                summary.city, KPI_VEHICLE_LIVE_AGE_LIMIT_SECONDS
            )
            if not all(_is_current_feed(feed, now_s, age_limit) for feed in vehicle_feeds):
                continue

            cities_live += 1
            vehicles_total += summary.vehicles
            routes_live_total += summary.routes_live
            if summary.routes_total is None:
                routes_total_complete = False
            else:
                routes_total_sum += summary.routes_total

            city_captured_s = min(feed.captured_at_s for feed in vehicle_feeds)
            city_expiry_s = min(_feed_expiry_s(feed, age_limit) for feed in vehicle_feeds)
            newest_captured_s = (
                city_captured_s
                if newest_captured_s is None
                else max(newest_captured_s, city_captured_s)
            )
            max_vehicle_expiry_s = (
                city_expiry_s
                if max_vehicle_expiry_s is None
                else max(max_vehicle_expiry_s, city_expiry_s)
            )

            trip_feeds = _active_family_feeds(summary.trip_feeds)
            trips_usable = bool(trip_feeds) and all(
                _is_current_feed(feed, now_s) for feed in trip_feeds
            )
            if trips_usable:
                delays_usable_cities += 1
                delay_sum_total += summary.delay_sum
                delay_count_total += summary.delay_count
                city_delays_expiry_s = min(_feed_expiry_s(feed) for feed in trip_feeds)
                max_delays_expiry_s = (
                    city_delays_expiry_s
                    if max_delays_expiry_s is None
                    else max(max_delays_expiry_s, city_delays_expiry_s)
                )

            for route in summary.top_routes:
                route_delay = (
                    _rounded_mean(route.delay_sum, route.delay_count) if trips_usable else None
                )
                route_candidates.append((route.vehicles, route.route, route.city, route_delay))

        routes_total_out = (
            routes_total_sum if cities_live > 0 and routes_total_complete else None
        )
        if cities_live == 0 or newest_captured_s is None or max_vehicle_expiry_s is None:
            return {
                "version": AGGREGATE_VERSION,
                "generated_at": _format_utc_z(now_s),
                "snapshot_at": None,
                "expires_at": None,
                "delays_expires_at": None,
                "cities_live": 0,
                "cities_total": cities_total,
                "vehicles": None,
                "avg_delay_s": None,
                "coverage": None,
                "routes_live": None,
                "routes_total": routes_total_out,
                "top_routes": [],
            }

        route_candidates.sort(key=lambda item: (-item[0], item[1], item[2]))
        top_routes = [
            {"route": route, "vehicles": count, "avg_delay_s": avg_delay}
            for count, route, _city, avg_delay in route_candidates[:TOP_ROUTES_LIMIT]
        ]
        delays_usable = delays_usable_cities > 0
        return {
            "version": AGGREGATE_VERSION,
            "generated_at": _format_utc_z(now_s),
            "snapshot_at": _format_utc_z(newest_captured_s),
            "expires_at": _format_utc_z(max_vehicle_expiry_s),
            "delays_expires_at": (
                _format_utc_z(max_delays_expiry_s)
                if delays_usable and max_delays_expiry_s is not None
                else None
            ),
            "cities_live": cities_live,
            "cities_total": cities_total,
            "vehicles": vehicles_total,
            "avg_delay_s": (
                _rounded_mean(delay_sum_total, delay_count_total) if delays_usable else None
            ),
            "coverage": (
                delay_count_total / vehicles_total
                if delays_usable and vehicles_total > 0
                else None
            ),
            "routes_live": routes_live_total,
            "routes_total": routes_total_out,
            "top_routes": top_routes,
        }
