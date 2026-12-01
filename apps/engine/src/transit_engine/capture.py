"""Continuous capture evidence from usable realtime feed polls."""

import json
import os
from collections.abc import Mapping
from functools import cache
from pathlib import Path
from typing import Any

import duckdb
import yaml  # type: ignore[import-untyped]

# Match the cleaner's base freshness and usable-poll spacing limits.
MAX_POLL_AGE_SECONDS = 120
MAX_POLL_SPACING_SECONDS = 120
# Bucket poll coverage runs so joins stream through a small hash table.
# Disjoint coverage intervals within a service day match each observation at most once.
COVERAGE_BUCKET_MS = 15 * 60 * 1000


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
    if not declaration.is_file():
        return {}
    loader = getattr(yaml, "CSafeLoader", yaml.SafeLoader)
    data = yaml.load(declaration.read_text(encoding="utf-8"), Loader=loader)
    return data if isinstance(data, dict) else {}


def _declared_lag(provider: str) -> int:
    data = provider_declaration(provider)
    return _lag(data.get("live_source_lag_seconds", 0))


def _lag(value: object) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError("live_source_lag_seconds must be a nonnegative integer")
    return value


def set_poll_age_limits(
    conn: duckdb.DuckDBPyConnection,
    provider: str,
    receipts: Mapping[str, bytes | dict[str, Any]],
    days: list[str],
) -> None:
    limits = []
    fallback = None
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
    conn.execute("SET VARIABLE poll_age_limits = map(?::VARCHAR[], ?::BIGINT[])", [days, limits])


def poll_coverage_sql(source: str | None = None) -> str:
    """Build CTEs from realtime_polls through coverage, reading Parquet or an existing CTE."""
    if source is None:
        polls = """
            SELECT service_date, feed, captured_at_utc, feed_timestamp_utc, result, entity_count
            FROM read_parquet(?, hive_partitioning = false)
            WHERE provider = ? AND cleaning_version = ? AND service_date BETWEEN ? AND ?
                AND feed IN ('trip_updates', 'vehicle_positions')
        """
    else:
        polls = f"""
            SELECT service_date, feed, captured_at_utc, feed_timestamp_utc, result, entity_count
            FROM {source}
            WHERE service_date BETWEEN ? AND ?
                AND feed IN ('trip_updates', 'vehicle_positions')
        """
    # Failed attempts still identify feeds that require coverage. Alert feeds,
    # including i3_alerts, do not establish coverage of vehicle passages.
    return f"""
        realtime_polls AS ({polls}), realtime_feed_counts AS (
            SELECT service_date, count(DISTINCT feed) AS required_feeds
            FROM realtime_polls GROUP BY service_date
        ), poll_times AS (
            SELECT service_date, feed, captured_at_utc, max(feed_timestamp_utc) AS published
            FROM realtime_polls
            WHERE result = 'ok' AND entity_count > 0 AND feed_timestamp_utc <= captured_at_utc
            GROUP BY service_date, feed, captured_at_utc
        ), poll_history AS (
            SELECT *, max(published) OVER (
                PARTITION BY service_date, feed ORDER BY captured_at_utc
                ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
            ) AS earlier_publication
            FROM poll_times
        ), usable_polls AS (
            SELECT *, epoch(captured_at_utc - lag(captured_at_utc) OVER (
                PARTITION BY service_date, feed ORDER BY captured_at_utc
            )) > {MAX_POLL_SPACING_SECONDS} AS starts_after_gap
            FROM poll_history
            WHERE (earlier_publication IS NULL OR published > earlier_publication)
                AND epoch(captured_at_utc - published) <= coalesce(
                    map_extract_value(getvariable('poll_age_limits'), service_date::VARCHAR),
                    {MAX_POLL_AGE_SECONDS}
                )
        ), poll_runs AS (
            SELECT *, count(*) FILTER (starts_after_gap) OVER (
                PARTITION BY service_date, feed ORDER BY captured_at_utc
            ) AS run
            FROM usable_polls
        ), coverage AS (
            SELECT service_date, feed, min(captured_at_utc) AS covered_from,
                max(captured_at_utc) AS covered_to
            FROM poll_runs GROUP BY service_date, feed, run HAVING count(*) >= 2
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
