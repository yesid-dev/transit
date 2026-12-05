"""Realtime families split across endpoints in the cities catalogue and poll coverage."""

from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import duckdb

from transit_engine.capture import (
    CONTINUOUS_COVERAGE_SQL,
    poll_coverage_sql,
    set_poll_age_limits,
)
from transit_engine.cities import _inputs
from transit_engine.measures.families.scorecard import feed_results
from transit_engine.measures.families.vehicles import vehicle_cadence_sql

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


def _poll_table(conn: duckdb.DuckDBPyConnection, rows: list[Poll]) -> None:
    conn.execute(
        "CREATE TABLE polls (provider VARCHAR, service_date DATE, cleaning_version VARCHAR, "
        "feed VARCHAR, captured_at_utc TIMESTAMPTZ, attempt_id VARCHAR, result VARCHAR, "
        "feed_timestamp_utc TIMESTAMPTZ, entity_count BIGINT)"
    )
    conn.executemany(
        "INSERT INTO polls VALUES ('city', ?, '13', ?, ?, ?, 'ok', ?, 5)",
        [
            (DAY, feed, captured, f"{feed}{index}", published)
            for index, (feed, captured, published) in enumerate(rows)
        ],
    )


def test_vehicle_cadence_spaces_each_endpoint_on_its_own() -> None:
    conn = duckdb.connect()
    _poll_table(
        conn,
        _polls("vehicle_positions_bus", 30, 5)
        + _polls("vehicle_positions_rail", 30, 5, offset=15)
        + _polls("trip_updates", 30, 5, offset=7),
    )
    cadence = conn.execute(vehicle_cadence_sql(source="polls")).fetchall()
    assert [value for _, value in cadence] == [30_000_000]


def test_scorecard_follows_each_endpoint_as_its_own_publisher(tmp_path: Path) -> None:
    conn = duckdb.connect()
    # The rail endpoint's clock runs 20 s behind the bus endpoint's.
    _poll_table(
        conn,
        _polls("vehicle_positions_bus", 120, 5) + _polls("vehicle_positions_rail", 120, 25),
    )
    path = tmp_path / "feed_polls.parquet"
    conn.execute(f"COPY polls TO '{path.as_posix()}' (FORMAT parquet)")
    results = feed_results(
        duckdb.connect(),
        [str(path)],
        "city",
        ["13"],
        {"feed_update_interval", "poll_success"},
        {"vehicle_positions"},
    )
    interval = results["feed_update_interval"]
    assert interval.counts["vehicle_positions"]["backwards_timestamps"] == 0
    assert interval.value["vehicle_positions"] == {"median_seconds": 30, "p90_seconds": 30}
    assert results["poll_success"].counts["vehicle_positions"]["attempts"] == 2 * 241


def _receipt_coverage(rows: list[Poll], declaration: dict[str, Any]) -> list[Row]:
    conn = duckdb.connect()
    _poll_table(conn, rows)
    set_poll_age_limits(
        conn,
        "city",
        {"2026-06-01": {"scorecard_declaration": {"live_source_lag_seconds": 0, **declaration}}},
        ["2026-06-01"],
    )
    return _utc(
        conn.execute(
            f"WITH {poll_coverage_sql(source='polls')} "
            "SELECT feed, epoch(covered_from), epoch(covered_to) FROM coverage ORDER BY ALL",
            [DAY, DAY],
        ).fetchall()
    )


NIGHT = START + timedelta(hours=16, minutes=30)
METRO_FIRST = START + timedelta(hours=1)
METRO_LAST = START + timedelta(hours=3)


def _night_city() -> list[Poll]:
    bus = _polls("trip_updates_bus", 240, 5, offset=-3600) + [
        (
            "trip_updates_bus",
            NIGHT + timedelta(seconds=30 * step),
            NIGHT + timedelta(seconds=30 * step - 5),
        )
        for step in range(141)
    ]
    return bus + _polls("trip_updates_metro", 150, 5, offset=-3600)


def test_engine_coverage_lets_a_closed_mode_sleep_but_flags_its_outage() -> None:
    declared = {"trip_updates": ["trip_updates_bus", "trip_updates_metro"]}
    idle = {
        "trip_updates_metro": [
            [
                (START - timedelta(hours=10)).isoformat(),
                (METRO_FIRST - timedelta(minutes=5)).isoformat(),
            ],
            [METRO_LAST.isoformat(), (START + timedelta(hours=20)).isoformat()],
        ]
    }
    covered = _receipt_coverage(_night_city(), {"feed_endpoints": declared, "endpoint_idle": idle})
    assert covered == [
        ("trip_updates", START - timedelta(hours=1), METRO_FIRST + timedelta(minutes=30)),
        ("trip_updates", METRO_LAST, START + timedelta(hours=3)),
        ("trip_updates", NIGHT, NIGHT + timedelta(minutes=70)),
    ]
    # Without idle times the metro endpoint constrains its family all day.
    assert _receipt_coverage(_night_city(), {"feed_endpoints": declared}) == [
        ("trip_updates", START - timedelta(hours=1), METRO_FIRST + timedelta(minutes=30)),
    ]


def test_a_declared_endpoint_without_polls_leaves_its_family_uncovered() -> None:
    declared = {"trip_updates": ["trip_updates_bus", "trip_updates_metro"]}
    rows = _polls("trip_updates_bus", 10, 5)
    assert _receipt_coverage(rows, {"feed_endpoints": declared}) == []
    assert _receipt_coverage(rows, {}) == [("trip_updates", START, START + timedelta(minutes=10))]
