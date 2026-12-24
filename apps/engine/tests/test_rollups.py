from __future__ import annotations

import json
import shutil
from collections import Counter
from collections.abc import Iterator
from dataclasses import replace
from datetime import UTC, date, datetime, time, timedelta
from hashlib import sha256
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import duckdb
import pytest
from conftest import FakeStoreIO
from test_engine import FRIDAY, SATURDAY, THURSDAY, Trip, _build_store
from test_historical_measures import _write_table

import transit_engine.coverage as coverage_mod
import transit_engine.gps_integrity as gps_mod
from transit_engine.clean_manifest import FEED_POLLS, VEHICLE_POSITIONS
from transit_engine.coverage import (
    MISSING_DATA_METHOD_VERSION,
    compute_day_coverage,
    missing_data,
)
from transit_engine.gps_integrity import (
    GPS_INTEGRITY_METHOD_VERSION,
    compute_day_gps_integrity,
    gps_integrity,
)
from transit_engine.measures import Question, ask
from transit_engine.partials import PartialResults
from transit_engine.ranking import Ranking, rank
from transit_engine.rollups import ROLLUP_SCHEMA_VERSION, ROLLUPS_PREFIX
from transit_engine.store import COLD_MARKER, Store, cold_marker_payload

TORONTO = ZoneInfo("America/Toronto")


def _anchor(day: date) -> datetime:
    return datetime.combine(day, time(12), TORONTO).astimezone(UTC) - timedelta(hours=12)


def _write_polls(store: Store, day: date, hours: tuple[int, ...], *, empty_polls: int = 0) -> None:
    anchor = _anchor(day)
    rows: list[tuple[object, ...]] = []
    for feed in ("trip_updates", "vehicle_positions"):
        for hour in hours:
            for minute in range(0, 60):
                ts = anchor + timedelta(hours=hour, minutes=minute)
                rows.append((feed, ts, ts - timedelta(seconds=10), "ok", 15))
        if hours:
            end_ts = anchor + timedelta(hours=max(hours) + 1)
            rows.append((feed, end_ts, end_ts - timedelta(seconds=10), "ok", 15))
        for idx in range(empty_polls):
            ts = anchor + timedelta(hours=2, minutes=idx)
            rows.append((feed, ts, ts - timedelta(seconds=10), "empty", 0))
    with store.connect() as conn:
        _write_table(
            conn,
            store,
            day,
            FEED_POLLS,
            "feed VARCHAR, captured_at_utc TIMESTAMPTZ, feed_timestamp_utc TIMESTAMPTZ, "
            "result VARCHAR, entity_count BIGINT",
            rows,
        )


def _write_positions(store: Store, day: date, rows: list[tuple[object, ...]]) -> None:
    with store.connect() as conn:
        _write_table(
            conn,
            store,
            day,
            VEHICLE_POSITIONS,
            "vehicle_id VARCHAR, route_id VARCHAR, observed_at_utc TIMESTAMPTZ, "
            "captured_at_utc TIMESTAMPTZ, last_seen_at_utc TIMESTAMPTZ, readings BIGINT, "
            "latitude DOUBLE, longitude DOUBLE",
            rows,
        )


def _evict_day_to_cold(hot_root: Path, cold_root: Path, city: str, day: date, version: int) -> None:
    hot_dir = hot_root / city / day.isoformat() / f"v{version}"
    cold_dir = cold_root / city / day.isoformat() / f"v{version}"
    cold_dir.mkdir(parents=True, exist_ok=True)
    manifest_bytes = (hot_dir / "manifest.json").read_bytes()
    shutil.copy2(hot_dir / "manifest.json", cold_dir / "manifest.json")
    for parquet in list(hot_dir.glob("*.parquet")):
        shutil.copy2(parquet, cold_dir / parquet.name)
        parquet.unlink()
    (hot_dir / COLD_MARKER).write_bytes(cold_marker_payload(sha256(manifest_bytes).hexdigest()))


def _strip_query_ms(answer: dict[str, Any]) -> dict[str, Any]:
    copied: dict[str, Any] = json.loads(json.dumps(answer))
    copied["evidence"].pop("query_ms", None)
    return copied


def _build_rollup_json_from_live(store: Store, city: str, day: date) -> dict[str, Any]:
    day_dir = Path(store.root) / city / day.isoformat() / f"v{store.cleaning_version}"
    manifest_bytes = (day_dir / "manifest.json").read_bytes()
    manifest = json.loads(manifest_bytes)
    receipt_sha = sha256(manifest_bytes).hexdigest()
    version = str(store.cleaning_version)
    bounds = (-74.1, 45.25, -73.2, 45.75)

    with store.connect() as conn:
        gps = compute_day_gps_integrity(
            conn,
            store,
            city,
            version,
            day,
            bounds,
            positions_path=(day_dir / VEHICLE_POSITIONS).as_posix(),
            receipt_sha=None,
        )
        cov = compute_day_coverage(
            conn,
            store,
            city,
            version,
            day,
            {"timezone": "America/Toronto"},
            stop_events_path=(day_dir / "stop_events.parquet").as_posix(),
            trip_days_path=(day_dir / "trip_days.parquet").as_posix(),
            feed_polls_path=(day_dir / FEED_POLLS).as_posix(),
            manifest=manifest,
            receipt_sha=None,
        )

    examples = []
    for ex in gps.examples:
        item: dict[str, Any] = {
            "service_date": ex.service_date,
            "kind": ex.kind,
            "vehicle_id": ex.vehicle_id,
            "route_id": ex.route_id,
            "observed_at_utc": ex.observed_at_utc,
            "latitude": ex.latitude,
            "longitude": ex.longitude,
        }
        if ex.kind == "teleport_jump":
            item.update(
                {
                    "prev_latitude": ex.prev_latitude,
                    "prev_longitude": ex.prev_longitude,
                    "distance_m": ex.distance_m,
                    "elapsed_seconds": ex.elapsed_seconds,
                    "implied_speed_kmh": ex.implied_speed_kmh,
                }
            )
        examples.append(item)

    return {
        "schema_version": ROLLUP_SCHEMA_VERSION,
        "provider": city,
        "service_date": day.isoformat(),
        "cleaning_version": version,
        "manifest_sha256": receipt_sha,
        "gps_integrity": {
            "method_version": GPS_INTEGRITY_METHOD_VERSION,
            "bounds": list(bounds),
            "week_start": gps.week_start,
            "total_positions": gps.total_positions,
            "with_coords": gps.with_coords,
            "missing_coords": gps.missing_coords,
            "null_island": gps.null_island,
            "out_of_bounds": gps.out_of_bounds,
            "teleport_jumps": gps.teleport_jumps,
            "flagged_positions": gps.flagged_positions,
            "affected_vehicles": gps.affected_vehicles,
            "affected_routes": gps.affected_routes,
            "flagged_vehicle_ids": list(gps.flagged_vehicle_ids),
            "flagged_route_ids": list(gps.flagged_route_ids),
            "examples": examples,
        },
        "missing_data": {
            "method_version": MISSING_DATA_METHOD_VERSION,
            "week_start": cov.week_start,
            "scheduled_hours": cov.scheduled_hours,
            "covered_hours": cov.covered_hours,
            "hours_coverage_share": cov.hours_coverage_share,
            "partial_day": cov.partial_day,
            "missing_hours": list(cov.missing_hours),
            "scheduled_stops": cov.scheduled_stops,
            "observed_stops": cov.observed_stops,
            "bus_silent_stops": cov.bus_silent_stops,
            "feed_down_stops": cov.feed_down_stops,
            "scheduled_trips": cov.scheduled_trips,
            "ran_trips": cov.ran_trips,
            "missing_trips": cov.missing_trips,
            "unconfirmed_trips": cov.unconfirmed_trips,
            "feed_down_trips": cov.feed_down_trips,
            "usable_polls": cov.usable_polls,
            "empty_polls": cov.empty_polls,
            "error_polls": cov.error_polls,
            "stale_or_duplicate_polls": cov.stale_or_duplicate_polls,
            "largest_gap_seconds": cov.largest_gap_seconds,
        },
    }


def _write_rollup(root: Path, city: str, day: date, version: int, payload: dict[str, Any]) -> Path:
    target = root / ROLLUPS_PREFIX / city / day.isoformat() / f"v{version}.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(payload, sort_keys=True) + "\n", encoding="utf-8")
    return target


def _make_multiday_fixture(tmp_path: Path) -> tuple[Path, Path, Store]:
    hot_root = tmp_path / "hot"
    cold_root = tmp_path / "cold"
    day1_trips = (
        Trip("T1", "10", 0, "not_measured", "capture_gap", True, (None, None, None), 0),
        Trip("T2", "10", 0, "ran", None, True, (0, 60, None), 360),
        Trip("T3", "10", 0, "missing", None, True, (None, None, None), 420),
    )
    day2_trips = (
        Trip("T4", "24", 0, "ran", None, True, (0, 30, 60), 0),
        Trip("T5", "24", 0, "unconfirmed", None, True, (None, None, None), 60),
    )
    day3_trips = (Trip("T6", "80", 0, "ran", None, True, (0, 15, 30), 60),)
    store = _build_store(
        hot_root,
        13,
        {THURSDAY: day1_trips, FRIDAY: day2_trips, SATURDAY: day3_trips},
    )
    _write_polls(store, THURSDAY, hours=(13, 14), empty_polls=2)
    _write_polls(store, FRIDAY, hours=(7, 8), empty_polls=1)
    _write_polls(store, SATURDAY, hours=(8,))

    t1 = _anchor(THURSDAY) + timedelta(hours=8)
    t1_30 = t1 + timedelta(seconds=30)
    _write_positions(
        store,
        THURSDAY,
        [
            ("V1", "10", t1, t1, t1, 1, 45.5017, -73.5673),
            ("V1", "10", t1_30, t1_30, t1_30, 1, 45.5550, -73.5673),
            ("V2", "24", t1, t1, t1, 1, 0.0, 0.0),
            ("V3", "80", t1, t1, t1, 1, None, None),
        ],
    )
    t2 = _anchor(FRIDAY) + timedelta(hours=9)
    _write_positions(
        store,
        FRIDAY,
        [
            ("V2", "24", t2, t2, t2, 1, 45.4215, -75.6972),
            ("V4", "24", t2, t2, t2, 1, 45.5100, -73.5700),
        ],
    )
    t3 = _anchor(SATURDAY) + timedelta(hours=10)
    _write_positions(store, SATURDAY, [("V5", "80", t3, t3, t3, 1, 45.5200, -73.5800)])
    return hot_root, cold_root, store


def test_rollups_match_live_duckdb_identically_with_zero_duckdb_across_mixed_hot_and_cold_days(
    tmp_path: Path,
) -> None:
    hot_root, cold_root, store = _make_multiday_fixture(tmp_path)

    # 1. Baseline live DuckDB results before any rollups exist.
    live_gps = gps_integrity(store, "stm", THURSDAY, SATURDAY)
    live_missing = missing_data(store, "stm", THURSDAY, SATURDAY)

    # 2. Write valid rollups for all 3 days, then evict THURSDAY & FRIDAY to .cold-r2.
    for day in (THURSDAY, FRIDAY, SATURDAY):
        payload = _build_rollup_json_from_live(store, "stm", day)
        _write_rollup(hot_root, "stm", day, 13, payload)
    _evict_day_to_cold(hot_root, cold_root, "stm", THURSDAY, 13)
    _evict_day_to_cold(hot_root, cold_root, "stm", FRIDAY, 13)

    # 3. Forbid DuckDB connections entirely: all 3 days (2 cold + 1 hot) must hydrate from rollups.
    mixed_store = Store(
        hot_root.as_posix(),
        cleaning_version=13,
        cold_r2_root=cold_root.as_posix(),
        io=FakeStoreIO(forbid_connect="Rollup-served window must not open DuckDB"),
    )

    rollup_gps = gps_integrity(mixed_store, "stm", THURSDAY, SATURDAY)
    rollup_missing = missing_data(mixed_store, "stm", THURSDAY, SATURDAY)

    assert _strip_query_ms(rollup_gps) == _strip_query_ms(live_gps)
    assert _strip_query_ms(rollup_missing) == _strip_query_ms(live_missing)


def test_rollups_fail_closed_and_fallback_to_duckdb_when_missing_or_tampered(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    hot_root, cold_root, store = _make_multiday_fixture(tmp_path)
    live_gps = gps_integrity(store, "stm", THURSDAY, SATURDAY)
    live_missing = missing_data(store, "stm", THURSDAY, SATURDAY)

    # THURSDAY: valid rollup (cold)
    p1 = _build_rollup_json_from_live(store, "stm", THURSDAY)
    _write_rollup(hot_root, "stm", THURSDAY, 13, p1)
    # FRIDAY: tampered manifest_sha256 (cold -> must fall back to cold DuckDB)
    p2 = _build_rollup_json_from_live(store, "stm", FRIDAY)
    p2["manifest_sha256"] = "0" * 64
    _write_rollup(hot_root, "stm", FRIDAY, 13, p2)
    # SATURDAY: missing rollup (hot -> must fall back to local DuckDB)

    _evict_day_to_cold(hot_root, cold_root, "stm", THURSDAY, 13)
    _evict_day_to_cold(hot_root, cold_root, "stm", FRIDAY, 13)

    mixed_store = Store(hot_root.as_posix(), cleaning_version=13, cold_r2_root=cold_root.as_posix())

    gps_live_days: list[str] = []
    orig_gps_compute = gps_mod.compute_day_gps_integrity

    def spy_gps_compute(*args: Any, **kwargs: Any) -> Any:
        gps_live_days.append(args[4].isoformat())
        return orig_gps_compute(*args, **kwargs)

    cov_live_days: list[str] = []
    orig_cov_compute = coverage_mod.compute_day_coverage

    def spy_cov_compute(*args: Any, **kwargs: Any) -> Any:
        cov_live_days.append(args[4].isoformat())
        return orig_cov_compute(*args, **kwargs)

    monkeypatch.setattr(gps_mod, "compute_day_gps_integrity", spy_gps_compute)
    monkeypatch.setattr(coverage_mod, "compute_day_coverage", spy_cov_compute)

    fallback_gps = gps_integrity(mixed_store, "stm", THURSDAY, SATURDAY)
    fallback_missing = missing_data(mixed_store, "stm", THURSDAY, SATURDAY)

    # Only FRIDAY (tampered sha) and SATURDAY (missing rollup) fell back to live DuckDB.
    assert gps_live_days == [FRIDAY.isoformat(), SATURDAY.isoformat()]
    assert cov_live_days == [FRIDAY.isoformat(), SATURDAY.isoformat()]
    assert _strip_query_ms(fallback_gps) == _strip_query_ms(live_gps)
    assert _strip_query_ms(fallback_missing) == _strip_query_ms(live_missing)

    # Method version mismatch also fails closed and falls back cleanly.
    p1_bad_method = json.loads(json.dumps(p1))
    p1_bad_method["gps_integrity"]["method_version"] = "gps-integrity-v0"
    p1_bad_method["missing_data"]["method_version"] = "missing-data-v0"
    _write_rollup(hot_root, "stm", THURSDAY, 13, p1_bad_method)

    gps_live_days.clear()
    cov_live_days.clear()
    after_method_gps = gps_integrity(mixed_store, "stm", THURSDAY, THURSDAY)
    after_method_missing = missing_data(mixed_store, "stm", THURSDAY, THURSDAY)
    assert gps_live_days == [THURSDAY.isoformat()]
    assert cov_live_days == [THURSDAY.isoformat()]
    assert after_method_gps["summary"]["total_positions"] == 4
    assert after_method_missing["summary"]["stops"]["scheduled"] == 9


def test_partial_results_hits_skip_service_query_even_without_rollups(
    tmp_path: Path,
) -> None:
    _, _, base_store = _make_multiday_fixture(tmp_path)
    cached_store = replace(base_store, partial_results=PartialResults())

    first_gps = gps_integrity(cached_store, "stm", THURSDAY, FRIDAY)
    first_missing = missing_data(cached_store, "stm", THURSDAY, FRIDAY)

    no_connect = replace(
        cached_store,
        io=FakeStoreIO(forbid_connect="PartialResults-cached window must not open DuckDB"),
    )
    second_gps = gps_integrity(no_connect, "stm", THURSDAY, FRIDAY)
    second_missing = missing_data(no_connect, "stm", THURSDAY, FRIDAY)

    assert _strip_query_ms(second_gps) == _strip_query_ms(first_gps)
    assert _strip_query_ms(second_missing) == _strip_query_ms(first_missing)


def test_s3_endpoint_mode_reads_rollups_via_store_read_bytes_without_service_query(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    hot_root, _, base_store = _make_multiday_fixture(tmp_path)
    live_gps = gps_integrity(base_store, "stm", THURSDAY, THURSDAY)
    live_missing = missing_data(base_store, "stm", THURSDAY, THURSDAY)
    payload = _build_rollup_json_from_live(base_store, "stm", THURSDAY)
    _write_rollup(hot_root, "stm", THURSDAY, 13, payload)

    s3_root = "s3://transit-clean"
    io = FakeStoreIO(dummy_connect=True, remote_prefix=s3_root, local_mirror=hot_root)
    s3_store = Store(
        s3_root,
        cleaning_version=13,
        s3_endpoint="fixture.r2.cloudflarestorage.com",
        io=io,
    )
    monkeypatch.setattr(
        gps_mod,
        "service_query",
        lambda *_a, **_kw: (_ for _ in ()).throw(AssertionError("must not open service_query")),
    )
    monkeypatch.setattr(
        coverage_mod,
        "service_query",
        lambda *_a, **_kw: (_ for _ in ()).throw(AssertionError("must not open service_query")),
    )

    s3_gps = gps_integrity(s3_store, "stm", THURSDAY, THURSDAY)
    s3_missing = missing_data(s3_store, "stm", THURSDAY, THURSDAY)
    expected_rollup = f"{s3_root}/{ROLLUPS_PREFIX}/stm/{THURSDAY.isoformat()}/v13.json"
    assert io.reads.count(expected_rollup) == 2
    assert _strip_query_ms(s3_gps) == _strip_query_ms(live_gps)
    assert _strip_query_ms(s3_missing) == _strip_query_ms(live_missing)


def test_cold_day_with_rollup_fails_closed_when_cold_r2_root_is_unset(
    tmp_path: Path,
) -> None:
    hot_root, cold_root, baseline = _make_multiday_fixture(tmp_path)
    payload = _build_rollup_json_from_live(baseline, "stm", THURSDAY)
    _write_rollup(hot_root, "stm", THURSDAY, 13, payload)
    _evict_day_to_cold(hot_root, cold_root, "stm", THURSDAY, 13)

    no_cold_store = Store(hot_root.as_posix(), cleaning_version=13)
    gps_res = gps_integrity(no_cold_store, "stm", THURSDAY, THURSDAY)
    missing_res = missing_data(no_cold_store, "stm", THURSDAY, THURSDAY)
    assert gps_res["days"][0]["status"] == "incomplete"
    assert gps_res["days"][0]["reason"] == "file_missing"
    assert missing_res["days"][0]["status"] == "incomplete"
    assert missing_res["days"][0]["reason"] == "file_missing"


def test_missing_rollup_is_probed_only_once_per_day_in_window_queries(
    tmp_path: Path,
) -> None:
    hot_root, _cold_root, store = _make_multiday_fixture(tmp_path)
    io = FakeStoreIO()
    traced_store = replace(store, io=io)
    gps_integrity(traced_store, "stm", THURSDAY, THURSDAY)
    missing_data(traced_store, "stm", THURSDAY, THURSDAY)
    expected = f"{hot_root.as_posix()}/{ROLLUPS_PREFIX}/stm/{THURSDAY.isoformat()}/v13.json"
    probed_rollups = [path for path in io.reads if ROLLUPS_PREFIX in path]
    # Once for gps_integrity, once for missing_data (never re-probed inside compute_day_*).
    assert probed_rollups == [expected, expected]


class _DirectStoreIO(FakeStoreIO):
    """Object storage alone, faked over a local folder so DuckDB never loads httpfs."""

    def __init__(self, root: Path) -> None:
        super().__init__(remote_prefix=root.as_posix(), local_mirror=root)
        self.root = root.as_posix()

    def connect(self, store: Store) -> duckdb.DuckDBPyConnection:
        return replace(store, s3_endpoint=None, io=None).connect()

    def take_requests(self) -> Counter[str]:
        """Return the storage requests since the last call."""
        requests = Counter(
            f"{verb} {path.removeprefix(self.root)}"
            for verb, paths in (("LIST", self.globs), ("GET", self.reads), ("HEAD", self.heads))
            for path in paths
        )
        for paths in (self.globs, self.reads, self.heads):
            paths.clear()
        return requests


def _direct_store(root: Path) -> tuple[Store, _DirectStoreIO]:
    io = _DirectStoreIO(root)
    store = Store(
        root.as_posix(),
        cleaning_version=13,
        s3_endpoint="fixture.r2.cloudflarestorage.com",
        io=io,
    )
    return store.with_default_partial_results(), io


def _window_requests(*days: date) -> Counter[str]:
    """Requests that prove each day's receipt and the two tables the question reads."""
    return Counter(
        request
        for day in days
        for folder in (f"/stm/{day.isoformat()}/v13",)
        for request in (
            f"LIST {folder}",
            f"GET {folder}/manifest.json",
            f"HEAD {folder}/stop_events.parquet",
            f"HEAD {folder}/trip_days.parquet",
        )
    )


def _coverage_requests(*days: date) -> Counter[str]:
    """Requests that find each day's feed polls and its rollup."""
    return Counter(
        request
        for day in days
        for folder, rollups in (
            (f"/stm/{day.isoformat()}/v13", f"/{ROLLUPS_PREFIX}/stm/{day.isoformat()}"),
        )
        for request in (
            f"LIST {folder}",
            f"GET {folder}/manifest.json",
            f"HEAD {folder}/{FEED_POLLS}",
            f"LIST {rollups}",
            f"GET {rollups}/v13.json",
        )
    )


def _punctuality_answers(store: Store) -> Iterator[dict[str, Any]]:
    """Ask one window the way a page, the map's late stops and a ranking do."""
    yield ask(store, Question("punctuality", "stm", THURSDAY, SATURDAY))
    yield ask(store, Question("late", "stm", THURSDAY, SATURDAY, group="stop_id", map_view=True))
    yield rank(store, Ranking(Question("late", "stm", THURSDAY, SATURDAY), "line"))


def test_direct_storage_reads_each_day_summary_once_across_punctuality_questions(
    tmp_path: Path,
) -> None:
    root, _, mirror = _make_multiday_fixture(tmp_path)
    days = (THURSDAY, FRIDAY, SATURDAY)
    for day in days:
        _write_rollup(root, "stm", day, 13, _build_rollup_json_from_live(mirror, "stm", day))
    expected = [_strip_query_ms(answer) for answer in _punctuality_answers(mirror)]
    store, io = _direct_store(root)

    requests = []
    for _ in range(2):
        for answer, mirrored in zip(_punctuality_answers(store), expected, strict=True):
            assert _strip_query_ms(answer) == mirrored
            assert mirrored["evidence"]["hours_covered"]["days_evaluated"] > 0
            requests.append(io.take_requests())

    # The first question pays five more requests a day; every later one only its own window.
    assert requests[0] == _window_requests(*days) + _coverage_requests(*days)
    assert _coverage_requests(*days).total() == 5 * len(days)
    assert requests[1:] == [_window_requests(*days)] * 5


def test_direct_storage_reads_a_republished_day_again(tmp_path: Path) -> None:
    root, _, mirror = _make_multiday_fixture(tmp_path)
    days = (THURSDAY, FRIDAY, SATURDAY)
    for day in days:
        _write_rollup(root, "stm", day, 13, _build_rollup_json_from_live(mirror, "stm", day))
    store, io = _direct_store(root)
    before = [_strip_query_ms(answer) for answer in _punctuality_answers(store)]
    io.take_requests()

    # Only the poll log changes: the question's own tables stay the same, the receipt does not.
    _write_polls(mirror, FRIDAY, hours=(8,))
    _write_rollup(root, "stm", FRIDAY, 13, _build_rollup_json_from_live(mirror, "stm", FRIDAY))
    expected = [_strip_query_ms(answer) for answer in _punctuality_answers(mirror)]
    after = []
    requests = []
    for answer in _punctuality_answers(store):
        after.append(_strip_query_ms(answer))
        requests.append(io.take_requests())

    assert after == expected
    for old, new in zip(before, after, strict=True):
        covered = [answer["evidence"]["hours_covered"]["covered"] for answer in (old, new)]
        assert covered[1] == covered[0] - 1
    assert requests[0] == _window_requests(*days) + _coverage_requests(FRIDAY)
    assert requests[1:] == [_window_requests(*days)] * 2
