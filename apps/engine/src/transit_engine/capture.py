"""Continuous capture evidence from usable realtime feed polls."""

import copy
import json
import os
import threading
from collections import OrderedDict
from collections.abc import Mapping
from datetime import datetime
from functools import cache
from pathlib import Path
from stat import S_ISREG
from typing import Any

import duckdb
import yaml  # type: ignore[import-untyped]

from transit_engine.store import parquet_relation, parquet_scope

# Match the cleaner's base freshness and usable-poll spacing limits. A city that polls
# more slowly declares max_gap_seconds, which replaces the spacing limit for its days.
MAX_POLL_AGE_SECONDS = 120
MAX_POLL_SPACING_SECONDS = 120
# Bucket poll coverage runs so joins stream through a small hash table.
# Disjoint coverage intervals within a service day match each observation at most once.
COVERAGE_BUCKET_MS = 15 * 60 * 1000
_MAX_DECLARATION_CACHE = 256
_DECLARATION_CACHE: OrderedDict[tuple[str, int, int], dict[str, object]] = OrderedDict()
_DECLARATION_LOCK = threading.Lock()


def provider_directory() -> Path:
    path = Path(
        os.environ.get("ENGINE_PROVIDER_DECLARATIONS")
        or Path(__file__).resolve().parents[3] / "db" / "config" / "providers"
    )
    return _resolve_declarations(path)


@cache
def _resolve_declarations(path: Path) -> Path:
    # Keep a running engine on its own declarations when the VM activates a release.
    return path.resolve()


def provider_declaration(provider: str) -> dict[str, object]:
    declaration = provider_directory() / f"{provider}.yaml"
    try:
        info = declaration.stat()
    except OSError:
        return {}
    if not S_ISREG(info.st_mode):
        return {}
    path_key = declaration.as_posix()
    stat_key = (path_key, info.st_mtime_ns, info.st_size)
    with _DECLARATION_LOCK:
        cached = _DECLARATION_CACHE.get(stat_key)
        if cached is not None:
            _DECLARATION_CACHE.move_to_end(stat_key)
            return copy.deepcopy(cached)
    try:
        with declaration.open("rb") as handle:
            opened_info = os.fstat(handle.fileno())
            if not S_ISREG(opened_info.st_mode):
                return {}
            raw = handle.read()
    except OSError:
        return {}
    loader = getattr(yaml, "CSafeLoader", yaml.SafeLoader)
    data = yaml.load(raw.decode("utf-8"), Loader=loader)
    parsed: dict[str, object] = data if isinstance(data, dict) else {}
    opened_key = (path_key, opened_info.st_mtime_ns, len(raw))
    with _DECLARATION_LOCK:
        _DECLARATION_CACHE[opened_key] = parsed
        _DECLARATION_CACHE.move_to_end(opened_key)
        while len(_DECLARATION_CACHE) > _MAX_DECLARATION_CACHE:
            _DECLARATION_CACHE.popitem(last=False)
    return copy.deepcopy(parsed)


def _declared_lag(provider: str) -> int:
    data = provider_declaration(provider)
    return _lag(data.get("live_source_lag_seconds", 0))


def _lag(value: object) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError("live_source_lag_seconds must be a nonnegative integer")
    return value


def _gap(value: object) -> int:
    if value is None:
        return MAX_POLL_SPACING_SECONDS
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ValueError("max_gap_seconds must be a positive integer")
    return value


def capture_gap_seconds(provider: str, receipt: Mapping[str, Any] | None = None) -> int:
    """The longest spacing between usable polls that still counts as continuous capture.

    A day receipt records the spacing its cleaner used; a receipt written before it was
    recorded falls back to the provider declaration, and an undeclared spacing is
    ``MAX_POLL_SPACING_SECONDS``.
    """
    declaration = (receipt or {}).get("scorecard_declaration") or {}
    if "max_gap_seconds" in declaration:
        return _gap(declaration["max_gap_seconds"])
    return _gap(provider_declaration(provider).get("max_gap_seconds"))


def poll_gap_sql(service_date: str = "service_date") -> str:
    """SQL for the day's continuous-capture spacing in seconds, set by ``set_poll_age_limits``."""
    return (
        f"coalesce(map_extract_value(getvariable('poll_gap_limits'), {service_date}::VARCHAR), "
        f"{MAX_POLL_SPACING_SECONDS})"
    )


def set_poll_age_limits(
    conn: duckdb.DuckDBPyConnection,
    provider: str,
    receipts: Mapping[str, bytes | dict[str, Any]],
    days: list[str],
) -> None:
    """Set each day's poll age and spacing limits and its split-endpoint facts for coverage SQL.

    A day cleaned from several endpoints of one family names them, and names the
    times an endpoint serving only some modes may be quiet; both come from the day
    receipt, so the engine judges the same endpoints as the cleaner. The spacing
    limit is ``capture_gap_seconds`` of each day.
    """
    limits = []
    gaps = []
    fallback = None
    declared: list[dict[str, str]] = []
    idle: list[dict[str, object]] = []
    for day in days:
        raw = receipts[day]
        receipt = raw if isinstance(raw, dict) else json.loads(raw)
        declaration = receipt.get("scorecard_declaration") or {}
        lag = declaration.get("live_source_lag_seconds", receipt.get("live_source_lag_seconds"))
        if lag is None:
            if fallback is None:
                fallback = _declared_lag(provider)
            lag = fallback
        limits.append(MAX_POLL_AGE_SECONDS + _lag(lag))
        gaps.append(capture_gap_seconds(provider, receipt))
        for family, endpoints in (declaration.get("feed_endpoints") or {}).items():
            declared.extend(
                {"service_date": day, "feed": family, "endpoint": endpoint}
                for endpoint in endpoints
            )
        for endpoint, spans in (declaration.get("endpoint_idle") or {}).items():
            idle.extend(
                {
                    "service_date": day,
                    "endpoint": endpoint,
                    "idle_from": datetime.fromisoformat(start).timestamp(),
                    "idle_to": datetime.fromisoformat(end).timestamp(),
                }
                for start, end in spans
            )
    conn.execute("SET VARIABLE poll_age_limits = map(?::VARCHAR[], ?::BIGINT[])", [days, limits])
    conn.execute("SET VARIABLE poll_gap_limits = map(?::VARCHAR[], ?::BIGINT[])", [days, gaps])
    conn.execute(f"SET VARIABLE declared_endpoints = ?::{_DECLARED_TYPE}", [declared])
    conn.execute(f"SET VARIABLE endpoint_idle = ?::{_IDLE_TYPE}", [idle])


_DECLARED_TYPE = "STRUCT(service_date VARCHAR, feed VARCHAR, endpoint VARCHAR)[]"
_IDLE_TYPE = "STRUCT(service_date VARCHAR, endpoint VARCHAR, idle_from DOUBLE, idle_to DOUBLE)[]"


# A family's polls carry its key, or its key plus an endpoint suffix when the
# city publishes the family from several endpoints.
ENDPOINT_SUFFIX = r"(_[a-z0-9][a-z0-9_-]*)?$"
REALTIME_FEED_PATTERN = rf"^(trip_updates|vehicle_positions){ENDPOINT_SUFFIX}"
POLL_FEED_PATTERN = (
    rf"^(trip_updates|vehicle_positions|alerts|i3_alerts|service_alerts){ENDPOINT_SUFFIX}"
)


def feed_family_sql(column: str = "feed", pattern: str = REALTIME_FEED_PATTERN) -> str:
    """The family of a poll's feed column, or NULL for a feed outside the pattern."""
    return f"nullif(regexp_extract({column}, '{pattern}', 1), '')"


def poll_coverage_sql(source: str | None = None) -> str:
    """Build CTEs from realtime_polls through coverage, reading Parquet or an existing CTE.

    ``feed`` is the family and ``endpoint`` the publishing endpoint. Each endpoint
    is judged on its own header history and spacing; a family is covered only
    where every one of its endpoints is.
    """
    columns = f"""
        service_date, {feed_family_sql()} AS feed, feed AS endpoint, captured_at_utc,
        feed_timestamp_utc, result, entity_count
    """
    if source is None:
        polls = f"""
            SELECT {columns}
            FROM {parquet_relation()}
            WHERE {parquet_scope(dated="range")}
                AND regexp_matches(feed, '{REALTIME_FEED_PATTERN}')
        """
    else:
        polls = f"""
            SELECT {columns}
            FROM {source}
            WHERE service_date BETWEEN ? AND ?
                AND regexp_matches(feed, '{REALTIME_FEED_PATTERN}')
        """
    # Failed attempts still identify feeds that require coverage. Alert feeds,
    # including i3_alerts, do not establish coverage of vehicle passages.
    return f"""
        realtime_polls AS ({polls}), realtime_feed_counts AS (
            SELECT service_date, count(DISTINCT feed) AS required_feeds
            FROM realtime_polls GROUP BY service_date
        ), declared_endpoints AS (
            SELECT service_date::DATE AS service_date, feed, endpoint
            FROM (SELECT unnest(
                coalesce(getvariable('declared_endpoints'), []::{_DECLARED_TYPE}),
                recursive := true
            ))
        ), realtime_endpoints AS (
            -- A declared endpoint without any poll that day still has to be covered.
            SELECT DISTINCT service_date, feed, endpoint FROM realtime_polls
            UNION
            SELECT d.service_date, d.feed, d.endpoint FROM declared_endpoints d
            WHERE EXISTS (
                SELECT 1 FROM realtime_polls p
                WHERE p.service_date = d.service_date AND p.feed = d.feed
            )
        ), realtime_endpoint_counts AS (
            SELECT service_date, feed, count(*) AS endpoints
            FROM realtime_endpoints GROUP BY service_date, feed
        ), poll_times AS (
            SELECT service_date, feed, endpoint, captured_at_utc,
                max(feed_timestamp_utc) AS published
            FROM realtime_polls
            WHERE result = 'ok' AND entity_count > 0 AND feed_timestamp_utc <= captured_at_utc
            GROUP BY service_date, feed, endpoint, captured_at_utc
        ), poll_history AS (
            SELECT *, max(published) OVER (
                PARTITION BY service_date, endpoint ORDER BY captured_at_utc
                ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
            ) AS earlier_publication
            FROM poll_times
        ), usable_polls AS (
            SELECT *, epoch(captured_at_utc - lag(captured_at_utc) OVER (
                PARTITION BY service_date, endpoint ORDER BY captured_at_utc
            )) > {poll_gap_sql()} AS starts_after_gap
            FROM poll_history
            WHERE (earlier_publication IS NULL OR published > earlier_publication)
                AND epoch(captured_at_utc - published) <= coalesce(
                    map_extract_value(getvariable('poll_age_limits'), service_date::VARCHAR),
                    {MAX_POLL_AGE_SECONDS}
                )
        ), poll_runs AS (
            SELECT *, count(*) FILTER (starts_after_gap) OVER (
                PARTITION BY service_date, endpoint ORDER BY captured_at_utc
            ) AS run
            FROM usable_polls
        ), endpoint_runs AS (
            SELECT service_date, feed, endpoint, min(captured_at_utc) AS covered_from,
                max(captured_at_utc) AS covered_to
            FROM poll_runs GROUP BY service_date, feed, endpoint, run HAVING count(*) >= 2
        ), endpoint_spans AS (
            -- Outside the scheduled service of its own modes an endpoint may be quiet.
            SELECT * FROM endpoint_runs
            UNION ALL
            SELECT e.service_date, e.feed, e.endpoint, to_timestamp(i.idle_from),
                to_timestamp(i.idle_to)
            FROM (SELECT unnest(
                coalesce(getvariable('endpoint_idle'), []::{_IDLE_TYPE}), recursive := true
            )) i
            JOIN realtime_endpoints e
                ON e.service_date = i.service_date::DATE AND e.endpoint = i.endpoint
        ), endpoint_breaks AS (
            SELECT *, coalesce(epoch(covered_from - max(covered_to) OVER (
                PARTITION BY service_date, endpoint ORDER BY covered_from, covered_to
                ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
            )) > {poll_gap_sql()}, true) AS starts_span
            FROM endpoint_spans
        ), endpoint_islands AS (
            SELECT *, count(*) FILTER (starts_span) OVER (
                PARTITION BY service_date, endpoint ORDER BY covered_from, covered_to
                ROWS UNBOUNDED PRECEDING
            ) AS island
            FROM endpoint_breaks
        ), endpoint_coverage AS (
            SELECT service_date, feed, endpoint, min(covered_from) AS covered_from,
                max(covered_to) AS covered_to
            FROM endpoint_islands GROUP BY service_date, feed, endpoint, island
        ), coverage_edges AS (
            SELECT service_date, feed, endpoint, covered_from AS edge_at, 1 AS step
            FROM endpoint_coverage
            UNION ALL
            SELECT service_date, feed, endpoint, covered_to AS edge_at, -1 AS step
            FROM endpoint_coverage
        ), coverage_depth AS (
            -- Runs of one endpoint are disjoint, so depth counts the endpoints covering
            -- each instant; a start sorts before an end at the same instant.
            SELECT service_date, feed, edge_at, step, sum(step) OVER edges AS depth,
                lead(edge_at) OVER edges AS next_at
            FROM coverage_edges
            WINDOW edges AS (
                PARTITION BY service_date, feed ORDER BY edge_at, step DESC, endpoint
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            )
        ), coverage AS (
            SELECT d.service_date, d.feed, d.edge_at AS covered_from, d.next_at AS covered_to
            FROM coverage_depth d JOIN realtime_endpoint_counts c USING (service_date, feed)
            WHERE d.step = 1 AND d.depth = c.endpoints
        )
    """


POLL_COVERAGE_SQL = poll_coverage_sql()

CONTINUOUS_COVERAGE_SQL = f"""
    continuous_coverage AS (
        SELECT c.service_date, c.covered_from, c.covered_to
        FROM coverage c JOIN realtime_feed_counts f USING (service_date)
        WHERE f.required_feeds = 1
        UNION ALL
        SELECT t.service_date, greatest(t.covered_from, v.covered_from),
            least(t.covered_to, v.covered_to)
        FROM coverage t JOIN coverage v USING (service_date)
        WHERE t.feed = 'trip_updates' AND v.feed = 'vehicle_positions'
            AND t.covered_from <= v.covered_to AND v.covered_from <= t.covered_to
    ), coverage_buckets AS (
        SELECT service_date, covered_from, covered_to, unnest(range(
            epoch_ms(covered_from) // {COVERAGE_BUCKET_MS},
            epoch_ms(covered_to) // {COVERAGE_BUCKET_MS} + 1
        )) AS bucket
        FROM continuous_coverage
    )
"""
