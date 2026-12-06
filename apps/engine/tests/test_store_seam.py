"""Unit and architectural-boundary tests for the deepened Store seam."""

from __future__ import annotations

from dataclasses import replace
from datetime import date
from pathlib import Path

import pytest
from conftest import FakeStoreIO

from transit_engine.clean_manifest import ROUTE_TYPE_VERSION, STOP_ELIGIBILITY_VERSION
from transit_engine.coverage import DayCoverageSummary
from transit_engine.measures.families.punctuality import PUNCTUALITY
from transit_engine.measures.families.waiting import WAITING
from transit_engine.measures.window import ReadWindow
from transit_engine.partials import PartialResults
from transit_engine.store import (
    ROUTE_WITHOUT_LIVE_DATA,
    Store,
    has_route_type,
    parquet_relation,
    route_type_clause,
    scheduled_live_trip_sql,
    stop_without_live_data_sql,
    table_scan,
    trip_has_live_data,
    trip_without_live_data_sql,
)

SRC_ROOT = Path(__file__).resolve().parents[1] / "src" / "transit_engine"


def test_store_scan_builds_expected_sql_and_params_for_all_scope_modes() -> None:
    store = Store("/clean", cleaning_version=13)

    unscoped = store.scan("/clean/a.parquet", alias="s", union_by_name=True, filename=True)
    assert unscoped.relation == (
        "read_parquet(?, hive_partitioning = false, union_by_name = true, filename = true) s"
    )
    assert unscoped.where == ""
    assert unscoped.from_where == f"FROM {unscoped.relation}"
    assert unscoped.params == ("/clean/a.parquet",)

    one_day = store.scan(
        ["/clean/d1.parquet"],
        city="demo",
        day=date(2026, 11, 20),
        alias="t",
    )
    assert one_day.relation == "read_parquet(?, hive_partitioning = false) t"
    assert one_day.where == "t.provider = ? AND t.cleaning_version = ? AND t.service_date = ?"
    assert one_day.params == (["/clean/d1.parquet"], "demo", "13", date(2026, 11, 20))

    date_range = store.scan(
        ["/clean/d1.parquet", "/clean/d2.parquet"],
        city="demo",
        version=["12", "13"],
        start=date(2026, 11, 19),
        end=date(2026, 11, 20),
    )
    assert date_range.where == (
        "provider = ? AND cleaning_version = ANY(?) AND service_date BETWEEN ? AND ?"
    )
    assert date_range.params == (
        ["/clean/d1.parquet", "/clean/d2.parquet"],
        "demo",
        ["12", "13"],
        date(2026, 11, 19),
        date(2026, 11, 20),
    )

    no_date = store.scan(["/clean/d1.parquet"], city="demo")
    assert no_date.where == "provider = ? AND cleaning_version = ?"
    assert no_date.params == (["/clean/d1.parquet"], "demo", "13")

    with pytest.raises(ValueError, match="version is required"):
        table_scan("/clean/a.parquet", city="demo")

    assert parquet_relation() == "read_parquet(?, hive_partitioning = false)"


def test_store_read_side_file_handles_local_without_duckdb_and_remote_via_store_io(
    tmp_path: Path,
) -> None:
    side_file = tmp_path / "search" / "v1" / "demo" / "2026-11-20" / "v13.json"
    side_file.parent.mkdir(parents=True)
    side_file.write_bytes(b'{"ok":true}')

    local_store = Store(
        tmp_path.as_posix(),
        cleaning_version=13,
        io=FakeStoreIO(forbid_connect="local side files must not open DuckDB"),
    )
    assert local_store.read_side_file("search/v1/demo/2026-11-20/v13.json") == b'{"ok":true}'
    assert local_store.read_side_file("search/v1/demo/2026-11-20/missing.json") is None

    remote_root = "s3://transit-clean"
    remote_io = FakeStoreIO(dummy_connect=True, remote_prefix=remote_root, local_mirror=tmp_path)
    remote_store = Store(
        remote_root,
        cleaning_version=13,
        s3_endpoint="fixture.r2.cloudflarestorage.com",
        io=remote_io,
    )
    assert remote_store.read_side_file("search/v1/demo/2026-11-20/v13.json") == b'{"ok":true}'
    assert remote_io.reads == [f"{remote_root}/search/v1/demo/2026-11-20/v13.json"]


def test_store_edition_and_live_data_rules() -> None:
    assert ROUTE_TYPE_VERSION == 6
    assert not has_route_type(ROUTE_TYPE_VERSION - 1)
    assert has_route_type(ROUTE_TYPE_VERSION)

    old_store = Store("/clean", cleaning_version=ROUTE_TYPE_VERSION - 1)
    new_store = Store("/clean", cleaning_version=ROUTE_TYPE_VERSION)
    assert not old_store.supports_route_type()
    assert new_store.supports_route_type()
    assert old_store.supports_route_type(ROUTE_TYPE_VERSION)

    assert route_type_clause(None, 5) == ("", [])
    assert route_type_clause(3, 5) == ("AND false", [])
    assert route_type_clause(3, 6) == ("AND route_type = ?", [3])
    assert route_type_clause(1, 13, alias="t") == ("AND t.route_type = ?", [1])

    assert scheduled_live_trip_sql() == "scheduled_start_utc IS NOT NULL AND route_has_live_data"
    assert scheduled_live_trip_sql("t") == (
        "t.scheduled_start_utc IS NOT NULL AND t.route_has_live_data"
    )
    assert trip_without_live_data_sql() == (
        f"state_reason IS NOT DISTINCT FROM '{ROUTE_WITHOUT_LIVE_DATA}'"
    )
    assert trip_without_live_data_sql("t") == (
        f"t.state_reason IS NOT DISTINCT FROM '{ROUTE_WITHOUT_LIVE_DATA}'"
    )
    assert trip_has_live_data(True, None)
    assert not trip_has_live_data(False, None)
    assert not trip_has_live_data(True, ROUTE_WITHOUT_LIVE_DATA)

    assert stop_without_live_data_sql(STOP_ELIGIBILITY_VERSION - 1) == (
        "NOT added AND NOT cancelled AND NOT route_has_live_data"
    )
    assert stop_without_live_data_sql(STOP_ELIGIBILITY_VERSION) == (
        f"trip_exclusion_reason IS NOT DISTINCT FROM '{ROUTE_WITHOUT_LIVE_DATA}'"
    )


def test_store_mode_helpers_for_local_and_remote(tmp_path: Path) -> None:
    local = Store(tmp_path.as_posix(), cleaning_version=13)
    assert not local.can_cache_partials
    with_partials = local.with_default_partial_results()
    assert with_partials.can_cache_partials
    assert with_partials.with_default_partial_results() is with_partials

    custom_partials = PartialResults()
    explicit = replace(local, partial_results=custom_partials)
    assert explicit.with_default_partial_results() is explicit

    assert local.mirror_revision() is None
    stamp = local.mirror_stamp()
    stamp.write_text("ok", encoding="utf8")
    assert local.mirror_revision() == stamp.stat().st_mtime_ns

    providers = [{"id": "demo"}]
    digest = local.local_receipts(providers)
    assert isinstance(digest, str) and len(digest) == 64
    assert "record_receipts" in providers[0] and "stretch_receipts" in providers[0]

    today, stretch_digest, revision = local.stretch_stamp("demo")
    assert len(today) == 10
    assert len(stretch_digest) == 64
    assert revision == str(stamp.stat().st_mtime_ns)

    remote = Store(
        "s3://transit-clean",
        cleaning_version=13,
        s3_endpoint="fixture.r2.cloudflarestorage.com",
    )
    assert not remote.can_cache_partials
    assert remote.with_default_partial_results() is remote
    assert replace(remote, partial_results=PartialResults()).can_cache_partials is False
    assert remote.mirror_revision() is None
    assert remote.local_receipts([{"id": "demo"}]) is None
    assert remote.stretch_stamp("demo")[1:] == ("-", "-")


def _coverage(
    day: str, *, covered_hours: int, scheduled_hours: int, partial_day: bool
) -> DayCoverageSummary:
    return DayCoverageSummary(
        service_date=day,
        week_start="2026-11-16",
        scheduled_hours=scheduled_hours,
        covered_hours=covered_hours,
        hours_coverage_share=covered_hours / scheduled_hours,
        partial_day=partial_day,
        missing_hours=(0, 1, 2) if partial_day else (),
        scheduled_stops=100,
        observed_stops=90,
        bus_silent_stops=5,
        feed_down_stops=5,
        scheduled_trips=20,
        ran_trips=18,
        missing_trips=1,
        unconfirmed_trips=0,
        feed_down_trips=1,
        usable_polls=100,
        empty_polls=0,
        error_polls=0,
        stale_or_duplicate_polls=0,
        largest_gap_seconds=60,
    )


def test_read_window_hours_covered_shapes_window_day_and_week_cells() -> None:
    partial = _coverage("2026-11-19", covered_hours=12, scheduled_hours=24, partial_day=True)
    full = _coverage("2026-11-20", covered_hours=24, scheduled_hours=24, partial_day=False)
    window = ReadWindow(
        paths={},
        measured=["2026-11-19", "2026-11-20"],
        included=["2026-11-19", "2026-11-20"],
        missing=[],
        day_coverage={"2026-11-19": partial, "2026-11-20": full},
    )

    assert window.hours_covered(WAITING) is None
    assert window.hours_covered(PUNCTUALITY) == {
        "covered": 36,
        "scheduled": 48,
        "share": 0.75,
        "partial_day": True,
        "partial_days": 1,
        "days_evaluated": 2,
        "partial_dates": ["2026-11-19"],
    }
    assert window.hours_covered(
        PUNCTUALITY, group="day", key=("2026-11-19",), included=["2026-11-19"]
    ) == {
        "covered": 12,
        "scheduled": 24,
        "share": 0.5,
        "partial_day": True,
        "partial_days": 1,
        "days_evaluated": 1,
        "missing_hours": [0, 1, 2],
    }
    assert window.hours_covered(
        PUNCTUALITY, group="day", key=("2026-11-20",), included=["2026-11-20"]
    ) == {
        "covered": 24,
        "scheduled": 24,
        "share": 1.0,
        "partial_day": False,
        "partial_days": 0,
        "days_evaluated": 1,
        "missing_hours": [],
    }
    assert window.hours_covered(
        PUNCTUALITY, group="week", key=("2026-11-16",), included=["2026-11-19", "2026-11-20"]
    ) == {
        "covered": 36,
        "scheduled": 48,
        "share": 0.75,
        "partial_day": True,
        "partial_days": 1,
        "days_evaluated": 2,
        "partial_dates": ["2026-11-19"],
    }
    assert window.hours_covered(PUNCTUALITY, group="hour", key=(8,)) is None


def test_storage_boundary_keeps_read_parquet_and_s3_endpoint_inside_store() -> None:
    read_parquet_files: list[str] = []
    s3_endpoint_files: list[str] = []
    for path in sorted(SRC_ROOT.rglob("*.py")):
        rel = path.relative_to(SRC_ROOT).as_posix()
        text = path.read_text(encoding="utf8")
        if "read_parquet(" in text:
            read_parquet_files.append(rel)
        if "s3_endpoint" in text:
            s3_endpoint_files.append(rel)

    assert read_parquet_files == ["store.py"]
    assert s3_endpoint_files == ["store.py"]
