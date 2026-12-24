"""Unit and architectural-boundary tests for the deepened Store seam."""

from __future__ import annotations

import asyncio
import json
import re
from dataclasses import replace
from datetime import date
from pathlib import Path
from typing import Any, cast

import duckdb
import pytest
from conftest import DummyConnection, FakeStoreIO
from test_engine import FRIDAY, THURSDAY, Poll, Trip, _build_store, http

from transit_engine.clean_manifest import (
    ROUTE_TYPE_VERSION,
    STOP_ELIGIBILITY_VERSION,
    STOP_EVENTS,
    TRIP_DAYS,
)
from transit_engine.coverage import DayCoverageSummary
from transit_engine.feed_validation import feed_validation
from transit_engine.measures import Question, ask
from transit_engine.measures.families.punctuality import PUNCTUALITY
from transit_engine.measures.families.waiting import WAITING
from transit_engine.measures.model import SCORECARD, SELECTIONS, STRETCH_ID
from transit_engine.measures.window import ReadWindow
from transit_engine.partials import PartialResults
from transit_engine.search import schedule_index
from transit_engine.server import Engine
from transit_engine.store import (
    ROUTE_WITHOUT_LIVE_DATA,
    Store,
    has_route_type,
    parquet_relation,
    remote_stretch_store_from_env,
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
    assert remote_store.read_side_file("search/v1/demo/2026-11-20/missing.json") is None
    assert remote_io.globs == [
        f"{remote_root}/search/v1/demo/2026-11-20",
        f"{remote_root}/search/v1/demo/2026-11-20",
    ]
    # Direct StoreIO read without a present set still raises like real remote read_blob.
    with pytest.raises(duckdb.HTTPException, match="404"):
        remote_io.read_bytes(
            remote_store,
            cast(duckdb.DuckDBPyConnection, DummyConnection()),
            f"{remote_root}/search/v1/demo/2026-11-20/missing.json",
            present=None,
        )


def test_remote_side_file_reuses_parent_listing_and_surfaces_access_errors(
    tmp_path: Path,
) -> None:
    folder = tmp_path / "validation" / "v1" / "demo"
    folder.mkdir(parents=True)
    (folder / "2026-11-20.json").write_bytes(b'{"date":"2026-11-20"}')

    prev_index = tmp_path / "search" / "v1" / "demo" / "2026-11-19" / "v13.json"
    prev_index.parent.mkdir(parents=True)
    prev_index.write_bytes(b'{"date":"2026-11-19","routes":[],"stops":[]}')

    remote_root = "s3://transit-clean"
    remote_io = FakeStoreIO(dummy_connect=True, remote_prefix=remote_root, local_mirror=tmp_path)
    remote_store = Store(
        remote_root,
        cleaning_version=13,
        s3_endpoint="fixture.r2.cloudflarestorage.com",
        io=remote_io,
    )

    with remote_store.probe_session() as session:
        assert (
            remote_store.read_side_file("validation/v1/demo/2026-11-20.json", session=session)
            == b'{"date":"2026-11-20"}'
        )
        assert (
            remote_store.read_side_file("validation/v1/demo/2026-11-21.json", session=session)
            is None
        )
        assert (
            remote_store.read_side_file("validation/v1/demo/latest.json", session=session) is None
        )
    assert remote_io.globs == [f"{remote_root}/validation/v1/demo"]

    remote_io.globs.clear()
    assert feed_validation(remote_store, "demo", date(2026, 11, 21)) is None
    assert schedule_index(remote_store, "demo", date(2026, 11, 20)) == {
        "date": "2026-11-19",
        "routes": [],
        "stops": [],
    }
    assert remote_io.globs == [
        f"{remote_root}/validation/v1/demo",
        f"{remote_root}/search/v1/demo/2026-11-20",
        f"{remote_root}/search/v1/demo/2026-11-19",
    ]

    class _AccessErrorIO(FakeStoreIO):
        def list_glob(
            self,
            store: Store,
            conn: duckdb.DuckDBPyConnection | None,
            directory: str,
            pattern: str,
        ) -> list[str]:
            raise duckdb.HTTPException("HTTP Error: Access Denied (403)")

    denied_store = Store(
        remote_root,
        cleaning_version=13,
        s3_endpoint="fixture.r2.cloudflarestorage.com",
        io=_AccessErrorIO(dummy_connect=True, remote_prefix=remote_root, local_mirror=tmp_path),
    )
    with pytest.raises(duckdb.HTTPException, match="403"):
        denied_store.read_side_file("validation/v1/demo/2026-11-21.json")
    with pytest.raises(duckdb.HTTPException, match="403"):
        feed_validation(denied_store, "demo", date(2026, 11, 21))


def test_catalogue_refuses_unsupported_views_for_every_family_without_evaluator(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    declarations = tmp_path / "declarations"
    declarations.mkdir()
    (declarations / "fixture_city.yaml").write_text(
        "stage: public\ntimezone: America/Toronto\n", encoding="utf-8"
    )
    monkeypatch.setenv("ENGINE_PROVIDER_DECLARATIONS", str(declarations))
    store = Store((tmp_path / "clean").as_posix(), cleaning_version=13)
    app = Engine(store, concurrency=1, queue_size=0, queue_wait_ms=10)

    for key, (family, _selected) in sorted(SELECTIONS.items()):
        if family.evaluator is not None:
            continue
        if family.id == SCORECARD:
            # Scorecard has its own ungrouped handler and rejects series grouping.
            Question(key, "fixture_city", THURSDAY, THURSDAY)
            with pytest.raises(ValueError, match="scorecard measures do not support group"):
                Question(key, "fixture_city", THURSDAY, THURSDAY, group="day")
            continue
        # Map-only families (clear_run, stretch_timing) must fail closed with 400 outside map view.
        assert family.id in (STRETCH_ID, "clear_run")
        with pytest.raises(ValueError):
            Question(key, "fixture_city", THURSDAY, THURSDAY)
        with pytest.raises(ValueError):
            Question(key, "fixture_city", THURSDAY, THURSDAY, group="day")
        status, _, body = asyncio.run(
            http(
                app,
                "/measure",
                f"city=fixture_city&from={THURSDAY}&to={THURSDAY}&measure={key}",
            )
        )
        assert status == 400, f"{key} returned {status}: {body!r}"
        payload = json.loads(body)
        assert isinstance(payload.get("message"), str) and payload["message"]


def test_store_edition_and_live_data_rules() -> None:
    assert ROUTE_TYPE_VERSION == 6
    assert not has_route_type(ROUTE_TYPE_VERSION - 1)
    assert has_route_type(ROUTE_TYPE_VERSION)

    old_store = Store("/clean", cleaning_version=ROUTE_TYPE_VERSION - 1)
    new_store = Store("/clean", cleaning_version=ROUTE_TYPE_VERSION)
    assert not has_route_type(old_store.cleaning_version)
    assert has_route_type(new_store.cleaning_version)
    assert has_route_type(ROUTE_TYPE_VERSION)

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
    # Object storage alone keeps day summaries within the same bound, never whole daily results.
    small_remote = replace(remote, partials_max_mib=32).with_default_partial_results()
    assert small_remote.partial_results is not None
    assert small_remote.partial_results.stats()["max_bytes"] == 32 * 1024 * 1024
    assert small_remote.can_cache_partials is False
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


def test_punctuality_measure_evidence_pins_hours_covered_after_family_evidence(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    declarations = tmp_path / "declarations"
    declarations.mkdir()
    (declarations / "fixture_city.yaml").write_text(
        "stage: public\ntimezone: America/Toronto\n", encoding="utf-8"
    )
    monkeypatch.setenv("ENGINE_PROVIDER_DECLARATIONS", str(declarations))
    store = _build_store(
        tmp_path / "clean",
        cleaning_version=13,
        city="fixture_city",
        trips_by_day={
            THURSDAY: (
                Trip("t1", "L1", 0, "ran", None, True, (0,) * 20, offset_minutes=0),
                Trip("t2", "L1", 0, "ran", None, True, (10,) * 20, offset_minutes=120),
            )
        },
        polls_by_day={
            THURSDAY: (
                Poll("trip_updates", 0),
                Poll("trip_updates", 300),
                Poll("trip_updates", 600),
            )
        },
    )
    answer = ask(store, Question("on_time", "fixture_city", THURSDAY, THURSDAY))
    assert answer["evidence"]["hours_covered"]["partial_day"] is True
    assert list(answer["evidence"].keys()) == [
        "city",
        "start_date",
        "end_date",
        "cuts",
        "days_measured",
        "days_not_measured",
        "days_not_measured_reasons",
        "days_pending",
        "days_included",
        "cleaning_versions",
        "method_version",
        "query_ms",
        "counts",
        "excluded",
        "share_observed",
        "hours_covered",
    ]


def test_store_probe_days_uses_remote_cursors_and_skips_local_or_single_day(
    tmp_path: Path,
) -> None:
    local_store = _build_store(
        tmp_path,
        cleaning_version=13,
        city="fixture_city",
        trips_by_day={
            THURSDAY: (Trip("t1", "L1", 0, "ran", None, True, (0,) * 5),),
            FRIDAY: (Trip("t2", "L1", 0, "ran", None, True, (0,) * 5),),
        },
    )

    class _FakeConn(DummyConnection):
        def __init__(self) -> None:
            self.statements: list[str] = []
            self.cursors_opened = 0

        def execute(self, sql: str, *_args: object) -> _FakeConn:
            self.statements.append(sql)
            return self

        def cursor(self) -> _FakeConn:
            self.cursors_opened += 1
            return self

    conn = _FakeConn()
    assert (
        local_store.probe_days(
            cast(duckdb.DuckDBPyConnection, conn),
            "fixture_city",
            [THURSDAY, FRIDAY],
            (STOP_EVENTS, TRIP_DAYS),
        )
        == {}
    )
    assert conn.statements == []

    remote_root = "s3://transit-clean"
    remote_io = FakeStoreIO(remote_prefix=remote_root, local_mirror=tmp_path)
    remote_store = Store(
        remote_root,
        cleaning_version=local_store.cleaning_version,
        s3_endpoint="fixture.r2.cloudflarestorage.com",
        io=remote_io,
    )
    assert (
        remote_store.probe_days(
            cast(duckdb.DuckDBPyConnection, conn),
            "fixture_city",
            [THURSDAY],
            (STOP_EVENTS, TRIP_DAYS),
        )
        == {}
    )
    assert conn.statements == []

    receipts: dict[str, bytes] = {}
    checked = remote_store.probe_days(
        cast(duckdb.DuckDBPyConnection, conn),
        "fixture_city",
        [THURSDAY, FRIDAY],
        (STOP_EVENTS, TRIP_DAYS),
        receipts=receipts,
    )
    assert conn.statements == ["SET enable_http_metadata_cache = true"]
    assert conn.cursors_opened == 2
    assert set(checked) == {THURSDAY, FRIDAY}
    assert all(day.files is not None and day.settled for day in checked.values())
    assert set(receipts) == {THURSDAY.isoformat(), FRIDAY.isoformat()}


def test_store_configure_broad_scan_sets_threshold_only_for_remote() -> None:
    class _RecordingConn:
        def __init__(self) -> None:
            self.statements: list[str] = []

        def execute(self, sql: str, *_args: object) -> None:
            self.statements.append(sql)

    local = Store("/clean", cleaning_version=13)
    local_conn = _RecordingConn()
    local.configure_broad_scan(cast(duckdb.DuckDBPyConnection, local_conn))
    assert local_conn.statements == []

    remote = Store(
        "s3://transit-clean",
        cleaning_version=13,
        s3_endpoint="fixture.r2.cloudflarestorage.com",
    )
    remote_conn = _RecordingConn()
    remote.configure_broad_scan(cast(duckdb.DuckDBPyConnection, remote_conn))
    assert remote_conn.statements == ["SET force_download_threshold = 8388608"]


def test_store_remote_stretch_store_and_env_cannot_open_real_connection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _SecretConn:
        def __init__(self) -> None:
            self.calls: list[tuple[str, list[Any]]] = []

        def execute(self, sql: str, params: list[Any] | None = None) -> _SecretConn:
            self.calls.append((sql, list(params or [])))
            return self

        def fetchone(self) -> None:
            return None

    monkeypatch.delenv("ENGINE_STRETCH_R2_ROOT", raising=False)
    monkeypatch.delenv("AWS_ACCESS_KEY_ID", raising=False)
    monkeypatch.delenv("AWS_SECRET_ACCESS_KEY", raising=False)
    monkeypatch.setattr("transit_engine.store.load_httpfs", lambda _conn: None)

    conn = _SecretConn()
    local = Store(
        "/clean",
        cleaning_version=13,
        io=FakeStoreIO(forbid_connect="stretch store must not open a real connection"),
    )
    assert local.remote_stretch_store(cast(duckdb.DuckDBPyConnection, conn)) is None

    monkeypatch.setenv("ENGINE_STRETCH_R2_ROOT", "s3://fixture-clean")
    monkeypatch.setenv("TRANSIT1_R2_ENDPOINT", "https://fixture.r2.cloudflarestorage.com/")
    monkeypatch.setenv("TRANSIT1_R2_READ_ACCESS_KEY_ID", "fixture-key")
    monkeypatch.setenv("TRANSIT1_R2_READ_SECRET_ACCESS_KEY", "fixture-secret")

    remote_only = Store(
        "s3://transit-clean",
        cleaning_version=13,
        s3_endpoint="fixture.r2.cloudflarestorage.com",
    )
    assert remote_only.remote_stretch_store(cast(duckdb.DuckDBPyConnection, conn)) is None

    from_store = local.remote_stretch_store(cast(duckdb.DuckDBPyConnection, conn))
    assert from_store is not None
    assert from_store.root == "s3://fixture-clean"
    assert from_store.s3_endpoint == "fixture.r2.cloudflarestorage.com"
    assert any("CREATE OR REPLACE SECRET stretch_r2" in sql for sql, _ in conn.calls)
    with pytest.raises(AssertionError, match="must not open a real connection"):
        from_store.connect()

    from_env = remote_stretch_store_from_env(cast(duckdb.DuckDBPyConnection, conn))
    assert from_env is not None
    assert from_env.root == "s3://fixture-clean"
    with pytest.raises(KeyError, match="AWS_ACCESS_KEY_ID"):
        from_env.connect()


def test_storage_boundary_keeps_parquet_scans_and_mode_fields_inside_store() -> None:
    patterns = {
        "read_parquet": re.compile(r"\bread_parquet\s*\(", re.IGNORECASE),
        "parquet_scan": re.compile(r"\bparquet_scan\s*\(", re.IGNORECASE),
        "quoted_parquet_sql": re.compile(
            r"\b(?:from|join)\s+['\"][^'\"]+\.parquet['\"]", re.IGNORECASE
        ),
        "s3_endpoint": re.compile(r"\bs3_endpoint\b"),
        "_is_remote_path": re.compile(r"\b_is_remote_path\b"),
        "cold_r2_root": re.compile(r"\bcold_r2_root\b"),
    }
    hits: dict[str, list[str]] = {name: [] for name in patterns}
    for path in sorted(SRC_ROOT.rglob("*.py")):
        rel = path.relative_to(SRC_ROOT).as_posix()
        text = path.read_text(encoding="utf8")
        for name, pattern in patterns.items():
            if pattern.search(text):
                hits[name].append(rel)

    assert hits["read_parquet"] == ["store.py"]
    assert hits["parquet_scan"] == []
    assert hits["quoted_parquet_sql"] == []
    assert hits["s3_endpoint"] == ["store.py"]
    assert hits["_is_remote_path"] == ["store.py"]
    assert hits["cold_r2_root"] == ["store.py"]


def test_engine_connections_keep_asof_joins_for_small_estimates(tmp_path: Path) -> None:
    # A small estimated side must not turn an ASOF join into a nested loop join: the
    # waiting query's join then takes minutes instead of seconds.
    sql = """
        EXPLAIN
        SELECT p.k, u.t
        FROM (SELECT 1 AS k, 5 AS t UNION ALL SELECT 1, 9) p
        ASOF LEFT JOIN (SELECT 1 AS k, range AS t FROM range(100000)) u
            ON p.k = u.k AND p.t > u.t
    """
    with Store(str(tmp_path)).connect() as conn:
        plan = "\n".join(str(row[1]) for row in conn.execute(sql).fetchall())
    assert "ASOF_JOIN" in plan.replace(" ", "_").upper()
    assert "NESTED_LOOP" not in plan.replace(" ", "_").upper()


def test_resolve_day_returns_paths_only_for_a_fully_present_day(tmp_path: Path) -> None:
    store = _build_store(tmp_path, 13)
    tables = (STOP_EVENTS, TRIP_DAYS)
    day_dir = f"{tmp_path.as_posix()}/stm/{THURSDAY.isoformat()}/v13"

    present = store.resolve_day(None, "stm", THURSDAY, tables)
    assert present.status == "present" and present.reason is None
    assert present.paths == {table: f"{day_dir}/{table}" for table in tables}
    assert present.present_receipt == present.manifest_sha256
    # Only the requested tables resolve, and an explicit version reads that edition.
    only_trips = store.resolve_day(None, "stm", THURSDAY, (TRIP_DAYS,), version="13")
    assert only_trips.paths == {TRIP_DAYS: f"{day_dir}/{TRIP_DAYS}"}

    absent = store.resolve_day(None, "stm", date(2020, 1, 2), tables)
    assert (absent.status, absent.reason, absent.paths) == ("missing", "no_manifest", None)
    assert absent.present_receipt is None

    trip_file = Path(day_dir) / TRIP_DAYS
    original = trip_file.read_bytes()
    trip_file.write_bytes(original + b"!")
    resized = store.resolve_day(None, "stm", THURSDAY, tables)
    assert (resized.status, resized.reason, resized.paths) == ("incomplete", "size_mismatch", None)
    assert resized.present_receipt is None and resized.manifest_sha256 is not None
    trip_file.unlink()
    gone = store.resolve_day(None, "stm", THURSDAY, tables)
    assert (gone.status, gone.reason, gone.paths) == ("incomplete", "file_missing", None)
    trip_file.write_bytes(original)
    assert store.resolve_day(None, "stm", THURSDAY, tables).status == "present"

    with pytest.raises(ValueError, match="Invalid city"):
        store.resolve_day(None, "../stm", THURSDAY, tables)


def test_day_resolution_stays_behind_store() -> None:
    probe = re.compile(r"\bdef _probe_\w+|\binspect_day\b|\.data_directory\b")
    offenders = [
        path.relative_to(SRC_ROOT).as_posix()
        for path in sorted(SRC_ROOT.rglob("*.py"))
        if path.name != "store.py" and probe.search(path.read_text(encoding="utf8"))
    ]
    assert offenders == []
