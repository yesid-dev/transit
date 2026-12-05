import json
import shutil
from collections.abc import Callable
from dataclasses import replace
from datetime import UTC, date, datetime, time, timedelta
from hashlib import sha256
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import duckdb
import pytest
from test_engine import FRIDAY, SATURDAY, THURSDAY, Poll, Trip, _build_store
from test_historical_measures import _write_table

from transit_engine.blocks import block_shifts
from transit_engine.clean_manifest import FEED_POLLS, STOP_EVENTS, TRIP_DAYS, VEHICLE_POSITIONS
from transit_engine.coverage import missing_data
from transit_engine.fleet_supply import fleet_supply
from transit_engine.gps_integrity import gps_integrity
from transit_engine.health import data_health
from transit_engine.measures import Question, ask
from transit_engine.partials import PartialKey, PartialResults
from transit_engine.ranking import Ranking, rank
from transit_engine.schedule_diff import schedule_diff
from transit_engine.search import _recent_vehicles
from transit_engine.store import COLD_MARKER, Store, cold_marker_payload, load_httpfs
from transit_engine.stretches import remote_stretches

TORONTO = ZoneInfo("America/Toronto")


def _anchor(day: date) -> datetime:
    return datetime.combine(day, time(12), TORONTO).astimezone(UTC) - timedelta(hours=12)


def _add_positions(store: Store, day: date) -> None:
    t0 = _anchor(day) + timedelta(hours=7)
    rows: list[tuple[object, ...]] = [
        (
            "V100",
            "A",
            "T1",
            "first",
            "IN_TRANSIT_TO",
            "MANY_SEATS_AVAILABLE",
            25,
            t0 + timedelta(minutes=idx),
            t0 + timedelta(minutes=idx),
            t0 + timedelta(minutes=idx, seconds=30),
            12,
            45.5017 + idx * 0.0002,
            -73.5673,
        )
        for idx in range(10)
    ]
    with store.connect() as conn:
        _write_table(
            conn,
            store,
            day,
            VEHICLE_POSITIONS,
            "vehicle_id VARCHAR, route_id VARCHAR, trip_id VARCHAR, stop_id VARCHAR, "
            "current_status VARCHAR, occupancy_status VARCHAR, occupancy_percentage INTEGER, "
            "observed_at_utc TIMESTAMPTZ, captured_at_utc TIMESTAMPTZ, "
            "last_seen_at_utc TIMESTAMPTZ, readings BIGINT, latitude DOUBLE, longitude DOUBLE",
            rows,
        )
        day_dir = Path(store.root) / "stm" / day.isoformat() / f"v{store.cleaning_version}"
        trip_path = day_dir / TRIP_DAYS
        staged = day_dir / "trip_days_v13.parquet"
        conn.execute(
            "COPY (SELECT *, 'V100' AS vehicle_id, 'BLK1' AS block_id "
            "FROM read_parquet(?)) TO ? (FORMAT PARQUET)",
            [trip_path.as_posix(), staged.as_posix()],
        )
        staged.replace(trip_path)
        trip_bytes = trip_path.read_bytes()
        marker = day_dir / "manifest.json"
        manifest = json.loads(marker.read_bytes())
        manifest["files"][TRIP_DAYS]["sha256"] = sha256(trip_bytes).hexdigest()
        manifest["files"][TRIP_DAYS]["byte_size"] = len(trip_bytes)
        marker.write_text(json.dumps(manifest), encoding="utf-8")


def _evict_day_to_cold(hot_root: Path, cold_root: Path, city: str, day: date, version: int) -> None:
    hot_dir = hot_root / city / day.isoformat() / f"v{version}"
    cold_dir = cold_root / city / day.isoformat() / f"v{version}"
    cold_dir.mkdir(parents=True, exist_ok=True)
    manifest_bytes = (hot_dir / "manifest.json").read_bytes()
    shutil.copy2(hot_dir / "manifest.json", cold_dir / "manifest.json")
    for parquet in list(hot_dir.glob("*.parquet")):
        shutil.copy2(parquet, cold_dir / parquet.name)
        parquet.unlink()
    (hot_dir / COLD_MARKER).write_bytes(
        cold_marker_payload(sha256(manifest_bytes).hexdigest())
    )


def test_store_from_env_validates_cold_r2_root_and_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("ENGINE_CLEAN_ROOT", str(tmp_path))
    monkeypatch.delenv("ENGINE_COLD_R2_ROOT", raising=False)
    plain = Store.from_env()
    assert plain.cold_r2_root is None
    assert plain.cold_s3_endpoint is None

    monkeypatch.setenv("ENGINE_COLD_R2_ROOT", "s3://transit-clean/")
    monkeypatch.delenv("TRANSIT1_R2_ENDPOINT", raising=False)
    monkeypatch.delenv("TRANSIT1_R2_READ_ACCESS_KEY_ID", raising=False)
    monkeypatch.delenv("TRANSIT1_R2_READ_SECRET_ACCESS_KEY", raising=False)
    with pytest.raises(ValueError, match="TRANSIT1_R2_ENDPOINT"):
        Store.from_env()

    monkeypatch.setenv("TRANSIT1_R2_ENDPOINT", "https://fixture.r2.cloudflarestorage.com/")
    with pytest.raises(ValueError, match="TRANSIT1_R2_READ_ACCESS_KEY_ID"):
        Store.from_env()

    monkeypatch.setenv("TRANSIT1_R2_READ_ACCESS_KEY_ID", "read-key")
    monkeypatch.setenv("TRANSIT1_R2_READ_SECRET_ACCESS_KEY", "read-secret")
    monkeypatch.setenv("ENGINE_COLD_R2_ROOT", "https://not-s3.example/bucket")
    with pytest.raises(ValueError, match="s3://"):
        Store.from_env()

    monkeypatch.setenv("ENGINE_COLD_R2_ROOT", "s3://transit-clean/")
    configured = Store.from_env()
    assert configured.cold_r2_root == "s3://transit-clean"
    assert configured.cold_s3_endpoint == "fixture.r2.cloudflarestorage.com"


def test_clean_days_cold_and_stretch_r2_secrets_coexist_and_load_httpfs_falls_back(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("ENGINE_CLEAN_ROOT", str(tmp_path))
    monkeypatch.setenv("ENGINE_COLD_R2_ROOT", "s3://transit-clean")
    monkeypatch.setenv("ENGINE_STRETCH_R2_ROOT", "s3://transit-clean")
    monkeypatch.setenv("TRANSIT1_R2_ENDPOINT", "https://fixture.r2.cloudflarestorage.com")
    monkeypatch.setenv("TRANSIT1_R2_READ_ACCESS_KEY_ID", "read-key")
    monkeypatch.setenv("TRANSIT1_R2_READ_SECRET_ACCESS_KEY", "read-secret")

    store = Store.from_env()
    with store.connect() as conn:
        # Hot-only connections do not eagerly load httpfs or register clean_days_cold.
        assert (
            conn.execute(
                "SELECT name FROM duckdb_secrets() WHERE name = 'clean_days_cold'"
            ).fetchone()
            is None
        )
        store.prepare_paths(conn, [f"{tmp_path.as_posix()}/stm/2026-11-19/v13/stop_events.parquet"])
        assert (
            conn.execute(
                "SELECT name FROM duckdb_secrets() WHERE name = 'clean_days_cold'"
            ).fetchone()
            is None
        )
        store.prepare_paths(conn, ["s3://transit-clean/stm/2026-11-19/v13/stop_events.parquet"])
        stretch_store = remote_stretches(conn)
        assert stretch_store is not None
        day_secret = conn.execute(
            "SELECT name FROM which_secret("
            "'s3://transit-clean/stm/2026-11-19/v13/stop_events.parquet', 's3')"
        ).fetchone()
        stretch_secret = conn.execute(
            "SELECT name FROM which_secret("
            "'s3://transit-clean/stretch/v13/stm/2026-11-19/stretches.parquet', 's3')"
        ).fetchone()
        assert day_secret == ("clean_days_cold",)
        assert stretch_secret == ("stretch_r2",)

    # Verify load_httpfs falls back to the locked wheel binary when LOAD httpfs fails.
    loaded_paths: list[str] = []

    class FakeBinary:
        name = "httpfs.duckdb_extension"

    class FakeWheel:
        files = (FakeBinary(),)

        def locate_file(self, _binary: FakeBinary) -> Path:
            return tmp_path / "httpfs.duckdb_extension"

    class FakeConn:
        def execute(self, _sql: str) -> None:
            raise duckdb.IOException("extension not installed")

        def load_extension(self, path: str) -> None:
            loaded_paths.append(path)

    monkeypatch.setattr("transit_engine.store.distribution", lambda _name: FakeWheel())
    load_httpfs(FakeConn())  # type: ignore[arg-type]
    assert loaded_paths == [str(tmp_path / "httpfs.duckdb_extension")]


def test_cold_and_hot_fail_closed_invariants_and_s3_path_resolution(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    hot_root = tmp_path / "hot"
    cold_root = tmp_path / "cold"
    trips = (Trip("T1", "A", 0, "ran", None, True, (0, 10) * 12, 60, 30),)
    _build_store(hot_root, 13, {THURSDAY: trips, FRIDAY: trips})

    # Make THURSDAY cold and leave FRIDAY hot.
    _evict_day_to_cold(hot_root, cold_root, "stm", THURSDAY, 13)

    # 1. Cold day fails closed when cold_r2_root is unset.
    no_cold = Store(hot_root.as_posix(), cleaning_version=13)
    assert no_cold.query_day(None, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS)).files is None
    assert not no_cold.verify(None, "stm", THURSDAY)
    health_no_cold = data_health(no_cold, "stm", THURSDAY, FRIDAY)
    assert [d["status"] for d in health_no_cold["days"]] == ["incomplete", "present"]

    # 2. Hot day WITHOUT .cold-r2 fails closed when a local Parquet file is missing,
    #    even if cold_r2_root holds a copy of that day's Parquet files.
    friday_cold_copy = cold_root / "stm" / FRIDAY.isoformat() / "v13"
    shutil.copytree(hot_root / "stm" / FRIDAY.isoformat() / "v13", friday_cold_copy)
    (hot_root / "stm" / FRIDAY.isoformat() / "v13" / STOP_EVENTS).unlink()
    mixed = Store(hot_root.as_posix(), cleaning_version=13, cold_r2_root=cold_root.as_posix())
    assert mixed.query_day(None, "stm", FRIDAY, (STOP_EVENTS, TRIP_DAYS)).files is None
    assert mixed.query_day(None, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS)).files is not None

    # 3. Tampered .cold-r2 (wrong manifest_sha256 or invalid JSON) fails closed.
    cold_marker = hot_root / "stm" / THURSDAY.isoformat() / "v13" / COLD_MARKER
    valid_marker = cold_marker.read_bytes()
    cold_marker.write_bytes(cold_marker_payload("0" * 64))
    assert mixed.query_day(None, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS)).files is None
    cold_marker.write_bytes(b"{not-json")
    assert mixed.query_day(None, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS)).files is None
    cold_marker.write_bytes(valid_marker)

    # 4. S3 URL resolution uses s3:// prefix and checks only required tables by default.
    manifest = json.loads(
        (hot_root / "stm" / THURSDAY.isoformat() / "v13" / "manifest.json").read_bytes()
    )
    s3_prefix = f"s3://transit-clean/stm/{THURSDAY.isoformat()}/v13"
    s3_sizes = {
        f"{s3_prefix}/{name}": info["byte_size"] for name, info in manifest["files"].items()
    }
    s3_store = Store(hot_root.as_posix(), cleaning_version=13, cold_r2_root="s3://transit-clean")
    checked_s3: list[str] = []

    monkeypatch.setattr(
        Store,
        "list_glob",
        lambda self, conn, directory, pattern: (
            list(s3_sizes) if directory == s3_prefix else [
                p.as_posix() for p in Path(directory).glob(pattern)
            ]
        ),
    )

    def fake_file_size(
        self: Store, conn: Any, path: str, *, present: set[str] | None = None
    ) -> int | None:
        checked_s3.append(path)
        if present is not None and path not in present:
            return None
        return s3_sizes.get(path)

    monkeypatch.setattr(Store, "file_size", fake_file_size)
    with duckdb.connect() as conn:
        resolved = s3_store.query_day(conn, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS))
    assert resolved.files == (f"{s3_prefix}/{STOP_EVENTS}", f"{s3_prefix}/{TRIP_DAYS}")
    assert resolved.settled is True
    assert checked_s3 == [f"{s3_prefix}/{STOP_EVENTS}", f"{s3_prefix}/{TRIP_DAYS}"]


def test_mixed_hot_and_cold_store_executes_queries_seamlessly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    baseline_root = tmp_path / "baseline"
    hot_root = tmp_path / "hot"
    cold_root = tmp_path / "cold"

    polls = tuple(Poll("vehicle_positions", idx * 30) for idx in range(160)) + tuple(
        Poll("trip_updates", idx * 30) for idx in range(160)
    )
    trips_by_day: dict[date, tuple[Trip, ...]] = {
        THURSDAY: (
            Trip("T1", "A", 0, "ran", None, True, (0, 20) * 12, 60, 30, captured=True),
            Trip("T2", "B", 0, "cancelled", None, True, (None, None), 90, 25),
        ),
        FRIDAY: (
            Trip("T1", "A", 0, "ran", None, True, (30, 360) * 12, 60, 30, captured=True),
            Trip("T3", "A", 1, "missing", None, True, (None, None), 120, 20),
        ),
        SATURDAY: (
            Trip("T1", "A", 0, "ran", None, True, (-10, 40) * 12, 60, 30, captured=True),
            Trip("T4", "A", 0, "ran", None, True, (15, 25) * 12, 180, 35, captured=True),
        ),
    }
    baseline = _build_store(
        baseline_root,
        13,
        trips_by_day,
        dict.fromkeys((THURSDAY, FRIDAY, SATURDAY), polls),
    )
    for day in (THURSDAY, FRIDAY, SATURDAY):
        _add_positions(baseline, day)

    shutil.copytree(baseline_root / "stm", hot_root / "stm")
    # Evict THURSDAY and FRIDAY to cold_root; keep SATURDAY hot in hot_root only.
    _evict_day_to_cold(hot_root, cold_root, "stm", THURSDAY, 13)
    _evict_day_to_cold(hot_root, cold_root, "stm", FRIDAY, 13)
    assert list((hot_root / "stm" / THURSDAY.isoformat() / "v13").glob("*.parquet")) == []
    assert list((hot_root / "stm" / FRIDAY.isoformat() / "v13").glob("*.parquet")) == []
    assert not (cold_root / "stm" / SATURDAY.isoformat()).exists()

    mixed = Store(hot_root.as_posix(), cleaning_version=13, cold_r2_root=cold_root.as_posix())

    # record_receipts reads all hot and cold local manifests without opening DuckDB.
    def forbid_connect(self: Store) -> Any:
        raise AssertionError("record_receipts and hot record_through must not open DuckDB")

    monkeypatch.setattr(Store, "connect", forbid_connect)
    assert mixed.record_receipts("stm") == baseline.record_receipts("stm")
    assert set(mixed.record_receipts("stm")) == {
        THURSDAY.isoformat(),
        FRIDAY.isoformat(),
        SATURDAY.isoformat(),
    }
    # Latest day (SATURDAY) is hot, so record_through resolves without opening DuckDB.
    assert mixed.record_through("stm") == SATURDAY.isoformat()
    monkeypatch.undo()

    # verify() lazily opens a connection when conn=None on a cold day and checks digests.
    assert mixed.verify(None, "stm", THURSDAY)
    cold_stop = cold_root / "stm" / THURSDAY.isoformat() / "v13" / STOP_EVENTS
    original_bytes = cold_stop.read_bytes()
    cold_stop.write_bytes(b"XXXX" + original_bytes[4:])
    assert not mixed.verify(None, "stm", THURSDAY)
    cold_stop.write_bytes(original_bytes)

    # Multi-day measures, series, rankings, and diagnostics match pure-hot baseline identically.
    for measure_name, group in (
        ("punctuality", None),
        ("punctuality", "day"),
        ("service_delivered", None),
        ("poll_success", None),
        ("vehicle_field_completeness", None),
    ):
        q = Question(measure_name, "stm", THURSDAY, SATURDAY, group=group)  # type: ignore[arg-type]
        got = ask(mixed, q)
        ref = ask(baseline, q)
        got["evidence"].pop("query_ms", None)
        ref["evidence"].pop("query_ms", None)
        assert got == ref

    r_got = rank(mixed, Ranking(Question("on_time", "stm", THURSDAY, SATURDAY), "line"))
    r_ref = rank(baseline, Ranking(Question("on_time", "stm", THURSDAY, SATURDAY), "line"))
    r_got["evidence"].pop("query_ms", None)
    r_ref["evidence"].pop("query_ms", None)
    assert r_got == r_ref

    md_got = missing_data(mixed, "stm", THURSDAY, SATURDAY)
    md_ref = missing_data(baseline, "stm", THURSDAY, SATURDAY)
    md_got["evidence"].pop("query_ms", None)
    md_ref["evidence"].pop("query_ms", None)
    assert md_got == md_ref

    gps_got = gps_integrity(mixed, "stm", THURSDAY, SATURDAY)
    gps_ref = gps_integrity(baseline, "stm", THURSDAY, SATURDAY)
    gps_got["evidence"].pop("query_ms", None)
    gps_ref["evidence"].pop("query_ms", None)
    assert gps_got == gps_ref

    assert data_health(mixed, "stm", THURSDAY, SATURDAY) == data_health(
        baseline, "stm", THURSDAY, SATURDAY
    )

    diff_got = schedule_diff(mixed, "stm", THURSDAY, SATURDAY)
    diff_ref = schedule_diff(baseline, "stm", THURSDAY, SATURDAY)
    diff_got["evidence"].pop("query_ms", None)
    diff_ref["evidence"].pop("query_ms", None)
    assert diff_got == diff_ref

    blk_got = block_shifts(mixed, "stm", THURSDAY, vehicle="V100")
    blk_ref = block_shifts(baseline, "stm", THURSDAY, vehicle="V100")
    blk_got["evidence"].pop("query_ms", None)
    blk_ref["evidence"].pop("query_ms", None)
    assert blk_got == blk_ref

    fs_got = fleet_supply(mixed, "stm", THURSDAY)
    fs_ref = fleet_supply(baseline, "stm", THURSDAY)
    fs_got["evidence"].pop("query_ms", None)
    fs_ref["evidence"].pop("query_ms", None)
    assert fs_got == fs_ref

    assert _recent_vehicles(mixed, None, "stm", [SATURDAY, FRIDAY, THURSDAY]) == _recent_vehicles(
        baseline, None, "stm", [SATURDAY, FRIDAY, THURSDAY]
    )

    # When even the newest day is cold, record_through lazily connects and still finds it.
    _evict_day_to_cold(hot_root, cold_root, "stm", SATURDAY, 13)
    assert mixed.record_through("stm") == SATURDAY.isoformat()


def test_partial_results_cache_hits_across_hot_to_cold_transition_without_leaking_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    hot_root = tmp_path / "hot_nvme"
    cold_root = tmp_path / "cold_r2"
    polls = tuple(Poll("vehicle_positions", idx * 30) for idx in range(40)) + tuple(
        Poll("trip_updates", idx * 30) for idx in range(40)
    )
    trips = (Trip("T1", "A", 0, "ran", None, True, (0, 20) * 12, 60, 30, captured=True),)
    base_store = _build_store(hot_root, 13, {THURSDAY: trips}, {THURSDAY: polls})
    _add_positions(base_store, THURSDAY)

    cache = PartialResults()
    read_or_compute = cache.read_or_compute
    misses = 0
    seen_keys: list[PartialKey] = []

    def tracked[T](key: PartialKey, compute: Callable[[], T]) -> T:
        seen_keys.append(key)

        def on_miss() -> T:
            nonlocal misses
            misses += 1
            return compute()

        return read_or_compute(key, on_miss)

    monkeypatch.setattr(cache, "read_or_compute", tracked)

    hot_store = replace(
        base_store,
        cold_r2_root=cold_root.as_posix(),
        partial_results=cache,
    )
    q_delivery = Question("service_delivered", "stm", THURSDAY, THURSDAY, stop="first")
    hot_delivery = ask(hot_store, q_delivery)
    hot_missing = missing_data(hot_store, "stm", THURSDAY, THURSDAY)
    hot_gps = gps_integrity(hot_store, "stm", THURSDAY, THURSDAY)
    assert misses == 3

    # Transition THURSDAY from hot NVMe to cold R2 (and even relocate mirror root) sharing cache.
    _evict_day_to_cold(hot_root, cold_root, "stm", THURSDAY, 13)
    relocated_root = tmp_path / "relocated_mirror"
    shutil.copytree(hot_root, relocated_root)
    cold_store = Store(
        relocated_root.as_posix(),
        cleaning_version=13,
        cold_r2_root=cold_root.as_posix(),
        partial_results=cache,
    )

    cold_delivery = ask(cold_store, q_delivery)
    cold_missing = missing_data(cold_store, "stm", THURSDAY, THURSDAY)
    cold_gps = gps_integrity(cold_store, "stm", THURSDAY, THURSDAY)
    # Zero recomputation across hot -> cold transition!
    assert misses == 3

    for left, right in (
        (cold_delivery, hot_delivery),
        (cold_missing, hot_missing),
        (cold_gps, hot_gps),
    ):
        left["evidence"].pop("query_ms", None)
        right["evidence"].pop("query_ms", None)
        assert left == right

    # Verify no cache key contains any storage root or file path.
    for key in seen_keys:
        joined = " ".join(part for part in key if part is not None)
        assert "hot_nvme" not in joined
        assert "relocated_mirror" not in joined
        assert "cold_r2" not in joined
        assert "s3://" not in joined
        assert ".parquet" not in joined


def test_cold_verification_cache_skips_repeat_r2_probes_and_verify_bypasses_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    hot_root = tmp_path / "hot"
    cold_root = tmp_path / "cold"
    polls = (Poll("vehicle_positions", 0), Poll("trip_updates", 0))
    trips = (Trip("T1", "A", 0, "ran", None, True, (0, 10) * 12, 60, 30),)
    _build_store(hot_root, 13, {THURSDAY: trips}, {THURSDAY: polls})
    _evict_day_to_cold(hot_root, cold_root, "stm", THURSDAY, 13)

    manifest = json.loads(
        (hot_root / "stm" / THURSDAY.isoformat() / "v13" / "manifest.json").read_bytes()
    )
    bucket = f"s3://transit-clean-{tmp_path.name}"
    s3_prefix = f"{bucket}/stm/{THURSDAY.isoformat()}/v13"
    s3_sizes = {
        f"{s3_prefix}/{name}": info["byte_size"] for name, info in manifest["files"].items()
    }
    s3_store = Store(hot_root.as_posix(), cleaning_version=13, cold_r2_root=bucket)

    globs: list[str] = []
    heads: list[str] = []

    def fake_list_glob(
        self: Store, conn: Any, directory: str, pattern: str
    ) -> list[str]:
        if directory == s3_prefix:
            globs.append(directory)
            return list(s3_sizes)
        return [p.as_posix() for p in Path(directory).glob(pattern)]

    monkeypatch.setattr(Store, "list_glob", fake_list_glob)

    def fake_file_size(
        self: Store, conn: Any, path: str, *, present: set[str] | None = None
    ) -> int | None:
        heads.append(path)
        if present is not None and path not in present:
            return None
        return s3_sizes.get(path)

    monkeypatch.setattr(Store, "file_size", fake_file_size)

    # Failed probes (missing file) must NOT be cached.
    missing_stop = s3_sizes.pop(f"{s3_prefix}/{STOP_EVENTS}")
    with duckdb.connect() as conn:
        assert s3_store.query_day(conn, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS)).files is None
    assert len(globs) == 1
    s3_sizes[f"{s3_prefix}/{STOP_EVENTS}"] = missing_stop

    # First successful probe verifies STOP_EVENTS and TRIP_DAYS via R2 LIST + HEAD.
    globs.clear()
    heads.clear()
    with duckdb.connect() as conn:
        first = s3_store.query_day(conn, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS))
    assert first.files == (f"{s3_prefix}/{STOP_EVENTS}", f"{s3_prefix}/{TRIP_DAYS}")
    assert globs == [s3_prefix]
    assert heads == [f"{s3_prefix}/{STOP_EVENTS}", f"{s3_prefix}/{TRIP_DAYS}"]

    # Second query_day AND inspect_day hit the bounded cache with zero R2 probes and zero connect().
    globs.clear()
    heads.clear()
    monkeypatch.setattr(
        Store,
        "connect",
        lambda self: (_ for _ in ()).throw(AssertionError("cache hit must not open DuckDB")),
    )
    second = s3_store.query_day(None, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS))
    assert second.files == first.files
    inspected = s3_store.inspect_day(None, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS))
    assert inspected.status == "present"
    assert globs == [] and heads == []

    # Probing an additional uncached table (FEED_POLLS) probes ONLY FEED_POLLS.
    with duckdb.connect() as conn:
        with_polls = s3_store.query_day(conn, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS, FEED_POLLS))
    assert with_polls.files is not None
    assert globs == [s3_prefix]
    assert heads == [f"{s3_prefix}/{FEED_POLLS}"]

    # verify() always bypasses the cache and re-reads full digests from cold storage.
    monkeypatch.undo()
    mixed = Store(hot_root.as_posix(), cleaning_version=13, cold_r2_root=cold_root.as_posix())
    assert mixed.query_day(None, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS)).files is not None
    cold_stop = cold_root / "stm" / THURSDAY.isoformat() / "v13" / STOP_EVENTS
    original = cold_stop.read_bytes()
    cold_stop.write_bytes(b"BAD!" + original[4:])
    assert not mixed.verify(None, "stm", THURSDAY)
    cold_stop.write_bytes(original)
    assert mixed.verify(None, "stm", THURSDAY)


def test_unmeasured_status_only_day_with_cold_marker_reports_not_measured(
    tmp_path: Path,
) -> None:
    day_dir = tmp_path / "stm" / THURSDAY.isoformat() / "v13"
    day_dir.mkdir(parents=True, exist_ok=True)
    receipt = {
        "provider": "stm",
        "service_date": THURSDAY.isoformat(),
        "cleaning_version": "13",
        "built_at_utc": f"{THURSDAY.isoformat()}T07:00:00Z",
        "status": "no_schedule_edition",
    }
    payload = json.dumps(receipt).encode()
    (day_dir / "manifest.json").write_bytes(payload)
    (day_dir / COLD_MARKER).write_bytes(cold_marker_payload(sha256(payload).hexdigest()))

    no_cold = Store(tmp_path.as_posix(), cleaning_version=13)
    checked = no_cold.query_day(None, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS))
    assert checked.settled is True
    assert checked.files is None
    assert checked.unmeasured_reason == "no_schedule_edition"
    inspected = no_cold.inspect_day(None, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS))
    assert inspected.status == "not_measured"
    assert inspected.reason == "no_schedule_edition"
