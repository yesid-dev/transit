"""Continuous capture of a clean day's feed polls, judged as the Engine judges it.

The SQL matches ``poll_coverage_sql`` in apps/engine/src/transit_engine/capture.py, so a
daily rollup and the Engine's own computation agree: each endpoint of a family is judged
on its own header history and spacing, and a family is covered only where every one of
its endpoints is. The spacing limit is the city's declared ``max_gap_seconds``.
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import datetime
from typing import Any

import duckdb

from transit_ops.core.models import ProviderManifest

# Keep identical to apps/engine/src/transit_engine/capture.py.
MAX_POLL_AGE_SECONDS = 120
MAX_POLL_SPACING_SECONDS = 120
# A family's polls carry its key, or its key plus an endpoint suffix when the
# city publishes the family from several endpoints.
ENDPOINT_SUFFIX = r"(_[a-z0-9][a-z0-9_-]*)?$"
REALTIME_FEED_PATTERN = rf"^(trip_updates|vehicle_positions){ENDPOINT_SUFFIX}"

_DECLARED_TYPE = "STRUCT(service_date VARCHAR, feed VARCHAR, endpoint VARCHAR)[]"
_IDLE_TYPE = "STRUCT(service_date VARCHAR, endpoint VARCHAR, idle_from DOUBLE, idle_to DOUBLE)[]"


def _recorded(manifest: Mapping[str, Any], name: str) -> object:
    declaration = manifest.get("scorecard_declaration")
    if isinstance(declaration, Mapping) and name in declaration:
        return declaration[name]
    return manifest.get(name)


def poll_age_limit(manifest: Mapping[str, Any], declaration: ProviderManifest) -> int:
    """The oldest usable publication: the base age plus the day's recorded source lag."""
    lag = _recorded(manifest, "live_source_lag_seconds")
    if lag is None:
        lag = declaration.provider.live_source_lag_seconds
    if isinstance(lag, bool) or not isinstance(lag, int) or lag < 0:
        raise ValueError("live_source_lag_seconds must be a nonnegative integer")
    return MAX_POLL_AGE_SECONDS + lag


def capture_gap_seconds(manifest: Mapping[str, Any], declaration: ProviderManifest) -> int:
    """The longest spacing between usable polls that still counts as continuous capture.

    A day receipt records the spacing its cleaner used; an older receipt falls back to
    the provider declaration, and an undeclared spacing is ``MAX_POLL_SPACING_SECONDS``.
    """
    gap = _recorded(manifest, "max_gap_seconds")
    if gap is None:
        gap = declaration.realtime.max_gap_seconds
    if gap is None:
        return MAX_POLL_SPACING_SECONDS
    if isinstance(gap, bool) or not isinstance(gap, int) or gap <= 0:
        raise ValueError("max_gap_seconds must be a positive integer")
    return gap


def set_capture_limits(
    conn: duckdb.DuckDBPyConnection,
    day: str,
    manifest: Mapping[str, Any],
    declaration: ProviderManifest,
) -> None:
    """Set the day's age and spacing limits and its split-endpoint facts for the SQL."""
    recorded = manifest.get("scorecard_declaration")
    scorecard = recorded if isinstance(recorded, Mapping) else {}
    declared = [
        {"service_date": day, "feed": family, "endpoint": endpoint}
        for family, endpoints in (scorecard.get("feed_endpoints") or {}).items()
        for endpoint in endpoints
    ]
    idle = [
        {
            "service_date": day,
            "endpoint": endpoint,
            "idle_from": datetime.fromisoformat(start).timestamp(),
            "idle_to": datetime.fromisoformat(end).timestamp(),
        }
        for endpoint, spans in (scorecard.get("endpoint_idle") or {}).items()
        for start, end in spans
    ]
    conn.execute(
        "SET VARIABLE poll_age_limits = map(?::VARCHAR[], ?::BIGINT[])",
        [[day], [poll_age_limit(manifest, declaration)]],
    )
    conn.execute(
        "SET VARIABLE poll_gap_limits = map(?::VARCHAR[], ?::BIGINT[])",
        [[day], [capture_gap_seconds(manifest, declaration)]],
    )
    conn.execute(f"SET VARIABLE declared_endpoints = ?::{_DECLARED_TYPE}", [declared])
    conn.execute(f"SET VARIABLE endpoint_idle = ?::{_IDLE_TYPE}", [idle])


def _gap_sql() -> str:
    return (
        "coalesce(map_extract_value(getvariable('poll_gap_limits'), service_date::VARCHAR), "
        f"{MAX_POLL_SPACING_SECONDS})"
    )


def poll_coverage_sql() -> str:
    """CTEs from realtime_polls through coverage over ``feed_polls.parquet``.

    Parameters: the Parquet path, provider, cleaning version, first and last service date.
    ``feed`` is the family and ``endpoint`` the publishing endpoint.
    """
    family = f"nullif(regexp_extract(feed, '{REALTIME_FEED_PATTERN}', 1), '')"
    gap = _gap_sql()
    # Failed attempts still identify feeds that require coverage. Alert feeds do not
    # establish coverage of vehicle passages.
    return f"""
        realtime_polls AS (
            SELECT service_date, {family} AS feed, feed AS endpoint, captured_at_utc,
                feed_timestamp_utc, result, entity_count
            FROM read_parquet(?, hive_partitioning = false)
            WHERE provider = ? AND cleaning_version = ? AND service_date BETWEEN ? AND ?
                AND regexp_matches(feed, '{REALTIME_FEED_PATTERN}')
        ), realtime_feed_counts AS (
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
            )) > {gap} AS starts_after_gap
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
            )) > {gap}, true) AS starts_span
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


CONTINUOUS_COVERAGE_SQL = """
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
    )
"""
