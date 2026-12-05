"""Realtime families split across endpoints in the cities catalogue and poll coverage."""

from datetime import UTC, date, datetime, timedelta
from typing import Any

import duckdb

from transit_engine.capture import CONTINUOUS_COVERAGE_SQL, poll_coverage_sql
from transit_engine.cities import _inputs

DAY = date(2026, 6, 1)
START = datetime(2026, 6, 1, 14, tzinfo=UTC)
type Poll = tuple[str, datetime, datetime]
type Row = tuple[Any, ...]


def test_inputs_count_every_endpoint_of_a_family_once() -> None:
    feeds = [
        {"family": "schedule", "endpoint": "bus"},
        {"family": "schedule", "endpoint": "rail"},
        {"family": "trip_updates", "endpoint": "bus"},
        {"family": "trip_updates", "endpoint": "rail"},
        {"family": "alerts"},
    ]
    assert _inputs(feeds) == {
        "static_schedule": True,
        "gis_static": False,
        "trip_updates": True,
        "vehicle_positions": False,
        "i3_alerts": False,
        "service_alerts": True,
    }


def _coverage(rows: list[Poll]) -> tuple[list[Row], list[Row]]:
    conn = duckdb.connect()
    conn.execute(
        "CREATE TABLE polls (service_date DATE, feed VARCHAR, captured_at_utc TIMESTAMPTZ, "
        "feed_timestamp_utc TIMESTAMPTZ, result VARCHAR, entity_count BIGINT)"
    )
    conn.executemany(
        "INSERT INTO polls VALUES (?, ?, ?, ?, 'ok', 5)",
        [(DAY, feed, captured, published) for feed, captured, published in rows],
    )
    conn.execute("SET VARIABLE poll_age_limits = map(['2026-06-01'], [120])")
    sql = f"WITH {poll_coverage_sql(source='polls')}, {CONTINUOUS_COVERAGE_SQL}"
    family = conn.execute(
        f"{sql} SELECT feed, epoch(covered_from), epoch(covered_to) FROM coverage ORDER BY ALL",
        [DAY, DAY],
    ).fetchall()
    continuous = conn.execute(
        f"{sql} SELECT epoch(covered_from), epoch(covered_to) "
        "FROM continuous_coverage ORDER BY ALL",
        [DAY, DAY],
    ).fetchall()
    return family, continuous


def _polls(feed: str, minutes: int, behind: int, offset: int = 0) -> list[Poll]:
    return [
        (
            feed,
            START + timedelta(seconds=offset + 30 * step),
            START + timedelta(seconds=offset + 30 * step - behind),
        )
        for step in range(minutes * 2 + 1)
    ]


def _utc(rows: list[Row]) -> list[Row]:
    return [
        tuple(datetime.fromtimestamp(v, UTC) if isinstance(v, float) else v for v in row)
        for row in rows
    ]


def test_single_endpoint_coverage_is_unchanged() -> None:
    family, continuous = _coverage(
        _polls("trip_updates", 10, 5) + _polls("vehicle_positions", 6, 5, offset=60)
    )
    assert _utc(family) == [
        ("trip_updates", START, START + timedelta(minutes=10)),
        ("vehicle_positions", START + timedelta(minutes=1), START + timedelta(minutes=7)),
    ]
    assert _utc(continuous) == [(START + timedelta(minutes=1), START + timedelta(minutes=7))]


def test_family_coverage_is_where_every_endpoint_is_covered() -> None:
    # The second endpoint's clock runs behind the first; each is judged on its own.
    family, continuous = _coverage(
        _polls("trip_updates_bus", 10, 5)
        + _polls("trip_updates_rail", 6, 50, offset=120)
        + _polls("vehicle_positions", 10, 5)
    )
    assert _utc(family) == [
        ("trip_updates", START + timedelta(minutes=2), START + timedelta(minutes=8)),
        ("vehicle_positions", START, START + timedelta(minutes=10)),
    ]
    assert _utc(continuous) == [(START + timedelta(minutes=2), START + timedelta(minutes=8))]
