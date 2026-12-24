"""A city's declared poll spacing decides continuous capture in every engine reader."""

from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import duckdb
import pytest

from transit_engine.capture import (
    CONTINUOUS_COVERAGE_SQL,
    MAX_POLL_SPACING_SECONDS,
    capture_gap_seconds,
    poll_coverage_sql,
    poll_gap_sql,
    set_poll_age_limits,
)
from transit_engine.coverage import MISSING_DATA_METHOD_VERSION, rollup_method_versions
from transit_engine.measures.families.scorecard import feed_results

DAY = date(2026, 12, 20)
START = datetime(2026, 12, 20, 16, tzinfo=UTC)


def _declarations(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, **cities: str) -> None:
    for city, text in cities.items():
        (tmp_path / f"{city}.yaml").write_text(text, encoding="utf-8")
    monkeypatch.setenv("ENGINE_PROVIDER_DECLARATIONS", str(tmp_path))


def _receipt(**declaration: object) -> dict[str, Any]:
    return {"scorecard_declaration": {"live_source_lag_seconds": 0, **declaration}}


def _spaced(feed: str, every: int, minutes: int = 60) -> list[tuple[str, datetime, datetime]]:
    return [
        (feed, START + timedelta(seconds=second), START + timedelta(seconds=second - 10))
        for second in range(0, minutes * 60 + 1, every)
    ]


def _poll_table(
    conn: duckdb.DuckDBPyConnection, rows: list[tuple[str, datetime, datetime]]
) -> None:
    conn.execute(
        "CREATE TABLE polls (provider VARCHAR, service_date DATE, cleaning_version VARCHAR, "
        "feed VARCHAR, captured_at_utc TIMESTAMPTZ, attempt_id VARCHAR, result VARCHAR, "
        "feed_timestamp_utc TIMESTAMPTZ, entity_count BIGINT)"
    )
    conn.executemany(
        "INSERT INTO polls VALUES ('city', ?, '14', ?, ?, ?, 'ok', ?, 5)",
        [
            (DAY, feed, captured, f"{feed}{index}", published)
            for index, (feed, captured, published) in enumerate(rows)
        ],
    )


def test_capture_gap_reads_the_receipt_then_the_declaration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _declarations(tmp_path, monkeypatch, slow="max_gap_seconds: 360\n", plain="id: plain\n")
    assert capture_gap_seconds("slow", _receipt(max_gap_seconds=600)) == 600
    # A receipt written before the spacing was recorded falls back to the declaration.
    assert capture_gap_seconds("slow", _receipt()) == 360
    assert capture_gap_seconds("slow") == 360
    assert capture_gap_seconds("plain", _receipt()) == MAX_POLL_SPACING_SECONDS
    assert capture_gap_seconds("absent") == MAX_POLL_SPACING_SECONDS
    with pytest.raises(ValueError, match="max_gap_seconds"):
        capture_gap_seconds("plain", _receipt(max_gap_seconds=0))


@pytest.mark.parametrize(("gap", "covered"), [(None, []), (360, [(0, 3600)])])
def test_coverage_joins_polls_at_the_day_spacing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, gap: int | None, covered: list[object]
) -> None:
    # TransLink polls trip updates every 300 s and vehicle positions every 150 s.
    _declarations(tmp_path, monkeypatch, city="id: city\n")
    conn = duckdb.connect()
    _poll_table(conn, _spaced("trip_updates", 300) + _spaced("vehicle_positions", 150))
    receipt = _receipt() if gap is None else _receipt(max_gap_seconds=gap)
    set_poll_age_limits(conn, "city", {DAY.isoformat(): receipt}, [DAY.isoformat()])
    rows = conn.execute(
        f"WITH {poll_coverage_sql(source='polls')}, {CONTINUOUS_COVERAGE_SQL} "
        "SELECT epoch(covered_from), epoch(covered_to) FROM continuous_coverage ORDER BY ALL",
        [DAY, DAY],
    ).fetchall()
    assert [(start - START.timestamp(), end - START.timestamp()) for start, end in rows] == covered


def test_poll_gap_sql_defaults_without_limits() -> None:
    conn = duckdb.connect()
    assert conn.execute(f"SELECT {poll_gap_sql(repr(DAY.isoformat()))}").fetchone() == (
        MAX_POLL_SPACING_SECONDS,
    )


@pytest.mark.parametrize(
    ("gap", "samples", "median"), [(MAX_POLL_SPACING_SECONDS, 0, None), (360, 120, 300)]
)
def test_scorecard_update_interval_uses_the_declared_spacing(
    tmp_path: Path, gap: int, samples: int, median: int | None
) -> None:
    conn = duckdb.connect()
    _poll_table(conn, _spaced("trip_updates", 300, minutes=600))
    path = tmp_path / "feed_polls.parquet"
    conn.execute(f"COPY polls TO '{path.as_posix()}' (FORMAT parquet)")
    interval = feed_results(
        duckdb.connect(),
        [str(path)],
        "city",
        ["14"],
        {"feed_update_interval"},
        {"trip_updates"},
        max_gap_seconds=gap,
    )["feed_update_interval"]
    # At the default spacing every 300 s update reads as a capture gap.
    assert interval.counts["trip_updates"]["samples"] == samples
    assert interval.value["trip_updates"] == {"median_seconds": median, "p90_seconds": median}


def test_old_rollups_serve_only_unsplit_cities_at_the_default_spacing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _declarations(
        tmp_path,
        monkeypatch,
        plain="feeds:\n  - {family: trip_updates}\n  - {family: vehicle_positions}\n",
        split=(
            "feeds:\n"
            "  - {family: trip_updates, endpoint: bus}\n"
            "  - {family: trip_updates, endpoint: ion}\n"
        ),
        slow="max_gap_seconds: 360\nfeeds:\n  - {family: trip_updates}\n",
    )
    both = (MISSING_DATA_METHOD_VERSION, "missing-data-v1")
    assert rollup_method_versions("plain", _receipt()) == both
    assert rollup_method_versions("plain", None) == (MISSING_DATA_METHOD_VERSION,)
    assert rollup_method_versions("split", _receipt()) == (MISSING_DATA_METHOD_VERSION,)
    assert rollup_method_versions(
        "plain", _receipt(feed_endpoints={"trip_updates": ["trip_updates_bus"]})
    ) == (MISSING_DATA_METHOD_VERSION,)
    assert rollup_method_versions("slow", _receipt()) == (MISSING_DATA_METHOD_VERSION,)
