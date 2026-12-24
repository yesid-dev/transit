from __future__ import annotations

import hashlib
import json
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import duckdb
import pytest
from typer.testing import CliRunner

from transit_ops.clean_day import CLEANING_VERSION
from transit_ops.clean_day_inputs import declaration_for
from transit_ops.cli import app
from transit_ops.core.models import FeedKind
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.rollups import (
    GPS_INTEGRITY_METHOD_VERSION,
    MISSING_DATA_METHOD_VERSION,
    ROLLUP_SCHEMA_VERSION,
    backfill_rollups,
    build_daily_rollup_from_dir,
    publish_daily_rollup,
    rollup_key,
)

TORONTO = ZoneInfo("America/Toronto")


def _anchor(day: date) -> datetime:
    return datetime.combine(day, time(12), TORONTO).astimezone(UTC) - timedelta(hours=12)


def _write_measured_clean_day(
    root: Path,
    provider: str,
    day: date,
    *,
    version: str = CLEANING_VERSION,
    include_vehicle_positions: bool = True,
    poll_feeds: tuple[str, ...] | None = None,
    poll_every_seconds: int = 60,
    scorecard_declaration: dict[str, object] | None = None,
) -> tuple[Path, bytes]:
    day_dir = root / provider / day.isoformat() / f"v{version}"
    day_dir.mkdir(parents=True, exist_ok=True)
    anchor = _anchor(day)
    wd = day.weekday()

    h7 = anchor + timedelta(hours=7)
    h7_5 = anchor + timedelta(hours=7, minutes=5)
    h13 = anchor + timedelta(hours=13)
    h13_5 = anchor + timedelta(hours=13, minutes=5)
    h13_6 = anchor + timedelta(hours=13, minutes=6)
    h13_10 = anchor + timedelta(hours=13, minutes=10)
    h14 = anchor + timedelta(hours=14)

    conn = duckdb.connect()
    try:
        # stop_events.parquet: hours 7 (capture_gap), 13 (observed + bus_silent), 14 (cancelled)
        stop_rows = [
            (
                provider, day, "T1", "10", 0, version, "S1", 1, h7, h7,
                None, None, "not_observed", None, None, "capture_gap", True, 7 * 3600, 7, wd,
            ),
            (
                provider, day, "T1", "10", 0, version, "S2", 2, h7_5, h7_5,
                None, None, "not_observed", None, None, "capture_gap", True, 7 * 3600, 7, wd,
            ),
            (
                provider, day, "T2", "10", 0, version, "S1", 1, h13, h13,
                h13, 0, "vehicle_stopped", "arrival", "V1", None, True, 13 * 3600, 13, wd,
            ),
            (
                provider, day, "T2", "10", 0, version, "S2", 2, h13_5, h13_5,
                h13_6, 60, "vehicle_stopped", "arrival", "V1", None, True, 13 * 3600, 13, wd,
            ),
            (
                provider, day, "T2", "10", 0, version, "S3", 3, h13_10, h13_10,
                None, None, "not_observed", None, None, None, True, 13 * 3600, 13, wd,
            ),
            (
                provider, day, "T3", "10", 0, version, "S1", 1, h14, h14,
                None, None, "not_observed", None, None, "cancelled", True, 14 * 3600, 14, wd,
            ),
        ]
        conn.execute(
            """
            CREATE TABLE stop_events (
                provider VARCHAR, service_date DATE, trip_id VARCHAR, route_id VARCHAR,
                direction_id INTEGER, cleaning_version VARCHAR, stop_id VARCHAR,
                stop_sequence BIGINT, scheduled_arrival_utc TIMESTAMPTZ,
                scheduled_departure_utc TIMESTAMPTZ, observed_at_utc TIMESTAMPTZ,
                delay_seconds BIGINT, basis VARCHAR, observed_event VARCHAR,
                vehicle_id VARCHAR, trip_exclusion_reason VARCHAR,
                route_has_live_data BOOLEAN, scheduled_start_seconds BIGINT,
                scheduled_local_hour SMALLINT, service_weekday SMALLINT
            )
            """
        )
        placeholders = ", ".join("?" for _ in stop_rows[0])
        conn.executemany(f"INSERT INTO stop_events VALUES ({placeholders})", stop_rows)
        conn.execute(
            "COPY stop_events TO ? (FORMAT PARQUET)",
            [(day_dir / "stop_events.parquet").as_posix()],
        )

        # trip_days.parquet
        trip_rows = [
            (provider, day, "T1", "10", 0, version, h7, "not_measured", "capture_gap", None, True),
            (provider, day, "T2", "10", 0, version, h13, "ran", None, "V1", True),
            (provider, day, "T3", "10", 0, version, h14, "cancelled", None, None, True),
            (
                provider, day, "T4", "10", 0, version,
                anchor + timedelta(hours=13, minutes=30), "missing", None, None, True,
            ),
            (
                provider, day, "T5", "10", 0, version,
                anchor + timedelta(hours=13, minutes=45), "unconfirmed", None, None, True,
            ),
        ]
        conn.execute(
            """
            CREATE TABLE trip_days (
                provider VARCHAR, service_date DATE, trip_id VARCHAR, route_id VARCHAR,
                direction_id INTEGER, cleaning_version VARCHAR,
                scheduled_start_utc TIMESTAMPTZ, state VARCHAR, state_reason VARCHAR,
                vehicle_id VARCHAR, route_has_live_data BOOLEAN
            )
            """
        )
        conn.executemany(
            "INSERT INTO trip_days VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            trip_rows,
        )
        conn.execute(
            "COPY trip_days TO ? (FORMAT PARQUET)",
            [(day_dir / "trip_days.parquet").as_posix()],
        )

        # feed_polls.parquet: continuous coverage in hour 13 only (not hour 7), plus empty polls.
        poll_rows: list[tuple[object, ...]] = []
        feeds = poll_feeds or (
            ("trip_updates", "vehicle_positions")
            if include_vehicle_positions
            else ("trip_updates",)
        )
        h2 = anchor + timedelta(hours=2)
        for feed in feeds:
            for second in range(0, 3601, poll_every_seconds):
                ts = anchor + timedelta(hours=13, seconds=second)
                poll_rows.append(
                    (
                        provider, day, version, feed, ts, f"{feed}-{second}",
                        "ok", ts - timedelta(seconds=10), 100, 12,
                    )
                )
            poll_rows.append(
                (provider, day, version, feed, h2, f"{feed}-empty", "empty", h2, 10, 0)
            )
        conn.execute(
            """
            CREATE TABLE feed_polls (
                provider VARCHAR, service_date DATE, cleaning_version VARCHAR, feed VARCHAR,
                captured_at_utc TIMESTAMPTZ, attempt_id VARCHAR, result VARCHAR,
                feed_timestamp_utc TIMESTAMPTZ, payload_bytes BIGINT, entity_count BIGINT
            )
            """
        )
        conn.executemany(
            "INSERT INTO feed_polls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            poll_rows,
        )
        conn.execute(
            "COPY feed_polls TO ? (FORMAT PARQUET)",
            [(day_dir / "feed_polls.parquet").as_posix()],
        )

        files_meta: dict[str, dict[str, object]] = {}
        table_names = ["stop_events.parquet", "trip_days.parquet", "feed_polls.parquet"]
        if include_vehicle_positions:
            t0 = h13
            t30 = t0 + timedelta(seconds=30)
            t60 = t0 + timedelta(seconds=60)
            t90 = t0 + timedelta(seconds=90)
            pos_rows = [
                (provider, version, "V1", t0, t0, 1, t0, t0, day, "T2", "10", 45.5017, -73.5673),
                (
                    provider, version, "V1", t60, t60, 1, t60, t60,
                    day, "T2", "10", 45.5050, -73.5673,
                ),
                # Teleport jump: ~5.5 km in 30 s
                (
                    provider, version, "V1", t90, t90, 1, t90, t90,
                    day, "T2", "10", 45.5550, -73.5673,
                ),
                # Null island
                (provider, version, "V2", t0, t0, 1, t0, t0, day, None, "24", 0.0, 0.0),
                # Out of bounds (outside STM bounds)
                (
                    provider, version, "V2", t30, t30, 1, t30, t30,
                    day, None, "24", 45.4215, -75.6972,
                ),
                # Missing coords
                (provider, version, "V3", t0, t0, 1, t0, t0, day, None, "80", None, None),
            ]
            conn.execute(
                """
                CREATE TABLE vehicle_positions (
                    provider VARCHAR, cleaning_version VARCHAR, vehicle_id VARCHAR,
                    captured_at_utc TIMESTAMPTZ, last_seen_at_utc TIMESTAMPTZ,
                    readings BIGINT, feed_timestamp_utc TIMESTAMPTZ,
                    observed_at_utc TIMESTAMPTZ, service_date DATE,
                    trip_id VARCHAR, route_id VARCHAR, latitude DOUBLE, longitude DOUBLE
                )
                """
            )
            conn.executemany(
                "INSERT INTO vehicle_positions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                pos_rows,
            )
            conn.execute(
                "COPY vehicle_positions TO ? (FORMAT PARQUET)",
                [(day_dir / "vehicle_positions.parquet").as_posix()],
            )
            table_names.append("vehicle_positions.parquet")
    finally:
        conn.close()

    for name in table_names:
        data = (day_dir / name).read_bytes()
        files_meta[name] = {
            "sha256": hashlib.sha256(data).hexdigest(),
            "byte_size": len(data),
            "rows": 1,
        }

    manifest = {
        "provider": provider,
        "service_date": day.isoformat(),
        "cleaning_version": version,
        "built_at_utc": "2026-11-20T07:00:00+00:00",
        "schedule_sha256": "a" * 64,
        "files": files_meta,
    }
    if scorecard_declaration is not None:
        manifest["scorecard_declaration"] = scorecard_declaration
    manifest_bytes = (json.dumps(manifest, sort_keys=True) + "\n").encode("utf-8")
    (day_dir / "manifest.json").write_bytes(manifest_bytes)
    return day_dir, manifest_bytes


def test_build_daily_rollup_from_dir_matches_gps_and_missing_data_contract(
    tmp_path: Path,
) -> None:
    day = date(2026, 11, 19)
    declaration = declaration_for("stm")
    day_dir, manifest_bytes = _write_measured_clean_day(tmp_path, "stm", day)

    payload = build_daily_rollup_from_dir(declaration, day, day_dir)
    assert payload["schema_version"] == ROLLUP_SCHEMA_VERSION
    assert payload["provider"] == "stm"
    assert payload["service_date"] == "2026-11-19"
    assert payload["cleaning_version"] == CLEANING_VERSION
    assert payload["manifest_sha256"] == hashlib.sha256(manifest_bytes).hexdigest()

    gps = payload["gps_integrity"]
    assert gps["method_version"] == GPS_INTEGRITY_METHOD_VERSION
    assert gps["bounds"] == [-74.1, 45.25, -73.2, 45.75]
    assert gps["total_positions"] == 6
    assert gps["with_coords"] == 5
    assert gps["missing_coords"] == 1
    assert gps["null_island"] == 1
    assert gps["out_of_bounds"] == 1
    assert gps["teleport_jumps"] == 1
    assert gps["flagged_positions"] == 3
    assert gps["affected_vehicles"] == 2
    assert gps["affected_routes"] == 2
    assert gps["flagged_vehicle_ids"] == ["V1", "V2"]
    assert gps["flagged_route_ids"] == ["10", "24"]
    assert [item["kind"] for item in gps["examples"]] == [
        "teleport_jump",
        "null_island",
        "out_of_bounds",
    ]

    missing = payload["missing_data"]
    assert missing["method_version"] == MISSING_DATA_METHOD_VERSION
    assert missing["scheduled_hours"] == 2
    assert missing["covered_hours"] == 1
    assert missing["hours_coverage_share"] == pytest.approx(0.5)
    assert missing["partial_day"] is True
    assert missing["missing_hours"] == [7]
    assert missing["scheduled_stops"] == 5
    assert missing["observed_stops"] == 2
    assert missing["bus_silent_stops"] == 1
    assert missing["feed_down_stops"] == 2
    assert missing["scheduled_trips"] == 4
    assert missing["ran_trips"] == 1
    assert missing["missing_trips"] == 1
    assert missing["unconfirmed_trips"] == 1
    assert missing["feed_down_trips"] == 1
    assert missing["empty_polls"] == 2


_SPLIT_FEEDS = (
    "trip_updates_bus",
    "trip_updates_ion",
    "vehicle_positions_bus",
    "vehicle_positions_ion",
)
_SPLIT_ENDPOINTS = {
    "trip_updates": ["trip_updates_bus", "trip_updates_ion"],
    "vehicle_positions": ["vehicle_positions_bus", "vehicle_positions_ion"],
}


def test_rollup_covers_a_family_split_across_endpoints(tmp_path: Path) -> None:
    # GRT publishes each realtime family from a bus and an ION endpoint.
    day = date(2026, 12, 19)
    day_dir, _ = _write_measured_clean_day(
        tmp_path,
        "grt",
        day,
        poll_feeds=_SPLIT_FEEDS,
        scorecard_declaration={
            "live_source_lag_seconds": 30,
            "feed_endpoints": _SPLIT_ENDPOINTS,
            "endpoint_idle": {},
        },
    )
    missing = build_daily_rollup_from_dir(declaration_for("grt"), day, day_dir)["missing_data"]
    assert missing["covered_hours"] == 1
    assert missing["missing_hours"] == [7]
    assert missing["usable_polls"] == 4 * 61
    assert missing["largest_gap_seconds"] == 60


def test_rollup_does_not_hide_one_silent_endpoint_of_a_split_family(tmp_path: Path) -> None:
    day = date(2026, 12, 19)
    day_dir, _ = _write_measured_clean_day(
        tmp_path,
        "grt",
        day,
        poll_feeds=("trip_updates_bus", "vehicle_positions_bus", "vehicle_positions_ion"),
        scorecard_declaration={
            "live_source_lag_seconds": 30,
            "feed_endpoints": _SPLIT_ENDPOINTS,
            "endpoint_idle": {},
        },
    )
    missing = build_daily_rollup_from_dir(declaration_for("grt"), day, day_dir)["missing_data"]
    assert missing["covered_hours"] == 0
    assert missing["partial_day"] is True


@pytest.mark.parametrize(
    ("recorded", "declared", "covered"),
    [
        (None, None, 0),
        ({"live_source_lag_seconds": 0, "max_gap_seconds": 360}, None, 1),
        # A receipt written before the spacing was recorded uses the declaration.
        ({"live_source_lag_seconds": 0}, 360, 1),
        ({"live_source_lag_seconds": 0, "max_gap_seconds": 600}, 120, 1),
    ],
)
def test_rollup_joins_polls_at_the_declared_spacing(
    tmp_path: Path,
    recorded: dict[str, object] | None,
    declared: int | None,
    covered: int,
) -> None:
    # TransLink polls trip updates every 300 s and declares max_gap_seconds: 360.
    day = date(2026, 11, 19)
    base = declaration_for("stm")
    declaration = base.model_copy(
        update={"realtime": base.realtime.model_copy(update={"max_gap_seconds": declared})}
    )
    day_dir, _ = _write_measured_clean_day(
        tmp_path, "stm", day, poll_every_seconds=300, scorecard_declaration=recorded
    )
    missing = build_daily_rollup_from_dir(declaration, day, day_dir)["missing_data"]
    assert missing["covered_hours"] == covered
    assert missing["largest_gap_seconds"] == 300


def test_build_daily_rollup_sets_gps_integrity_null_without_vehicle_positions_feed(
    tmp_path: Path,
) -> None:
    day = date(2026, 11, 19)
    base = declaration_for("stm")
    declaration = base.model_copy(
        update={
            "feeds": {
                key: feed
                for key, feed in base.feeds.items()
                if feed.feed_kind != FeedKind.VEHICLE_POSITIONS
            }
        }
    )
    day_dir, _ = _write_measured_clean_day(
        tmp_path,
        "stm",
        day,
        include_vehicle_positions=False,
    )
    payload = build_daily_rollup_from_dir(declaration, day, day_dir)
    assert payload["gps_integrity"] is None
    assert payload["missing_data"]["method_version"] == MISSING_DATA_METHOD_VERSION
    assert payload["missing_data"]["scheduled_stops"] == 5


def test_backfill_rollups_skips_existing_and_unmeasured_and_uses_local_mirror(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clean_root = tmp_path / "clean"
    mirror_root = tmp_path / "mirror"
    day1 = date(2026, 11, 18)
    day2 = date(2026, 11, 19)
    day3 = date(2026, 11, 20)

    _write_measured_clean_day(clean_root, "stm", day1)
    _write_measured_clean_day(clean_root, "stm", day2)
    # Mirror holds day2 locally so backfill reads NVMe Parquet without streaming from clean_root.
    _write_measured_clean_day(mirror_root, "stm", day2)
    day2_clean = clean_root / "stm" / day2.isoformat() / f"v{CLEANING_VERSION}"
    day2_mirror = mirror_root / "stm" / day2.isoformat() / f"v{CLEANING_VERSION}"
    (day2_mirror / "manifest.json").write_bytes((day2_clean / "manifest.json").read_bytes())
    for name in (
        "stop_events.parquet",
        "trip_days.parquet",
        "feed_polls.parquet",
        "vehicle_positions.parquet",
    ):
        (day2_mirror / name).write_bytes((day2_clean / name).read_bytes())

    # Day 3 is unmeasured (status-only manifest).
    unmeasured_dir = clean_root / "stm" / day3.isoformat() / f"v{CLEANING_VERSION}"
    unmeasured_dir.mkdir(parents=True, exist_ok=True)
    (unmeasured_dir / "manifest.json").write_text(
        json.dumps(
            {
                "provider": "stm",
                "service_date": day3.isoformat(),
                "cleaning_version": CLEANING_VERSION,
                "built_at_utc": "2026-11-21T07:00:00+00:00",
                "status": "no_raw_captures",
            }
        ),
        encoding="utf-8",
    )

    # Pre-publish day1's rollup so backfill skips it.
    storage = LocalBronzeStorage(storage_backend="local", root=clean_root)
    day1_rollup = build_daily_rollup_from_dir(
        declaration_for("stm"),
        day1,
        clean_root / "stm" / day1.isoformat() / f"v{CLEANING_VERSION}",
    )
    assert publish_daily_rollup(day1_rollup, storage, "") == "created"

    # Dry run reports 1 missing measured day without writing it.
    dry = backfill_rollups(str(clean_root), provider="stm", dry_run=True)
    assert dry.skipped_existing == 1
    assert dry.skipped_unmeasured == 1
    assert dry.would_build == 1
    assert dry.built == 0
    assert not (clean_root / rollup_key("stm", day2)).exists()

    # Spy on open_stream to confirm day2 reads Parquet from local_mirror, not clean_root.
    opened: list[str] = []
    orig_open_stream = LocalBronzeStorage.open_stream

    def spy_open_stream(self: LocalBronzeStorage, storage_path: str):
        opened.append(storage_path)
        return orig_open_stream(self, storage_path)

    monkeypatch.setattr(LocalBronzeStorage, "open_stream", spy_open_stream)

    runner = CliRunner()
    result = runner.invoke(
        app,
        [
            "backfill-rollups",
            "--provider",
            "stm",
            "--clean-root",
            str(clean_root),
            "--local-mirror",
            str(mirror_root),
        ],
    )
    assert result.exit_code == 0, result.output
    summary = json.loads(result.output)
    assert summary["built"] == 1
    assert summary["skipped_existing"] == 1
    assert summary["skipped_unmeasured"] == 1
    assert summary["used_local_mirror"] == 1
    assert summary["failed"] == {}
    assert opened == []
    assert (clean_root / rollup_key("stm", day2)).is_file()
    assert not (clean_root / rollup_key("stm", day3)).exists()

    # Re-running skips both existing rollups cleanly.
    second = backfill_rollups(str(clean_root), provider="stm")
    assert second.built == 0
    assert second.skipped_existing == 2
    assert second.skipped_unmeasured == 1


def test_local_duckdb_connection_caps_memory_and_cleans_spill_dir(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import tempfile

    from transit_ops.rollups import _open_local_duckdb

    spill_root = tmp_path / "spill"
    spill_root.mkdir()
    with _open_local_duckdb(spill_root) as conn:
        row = conn.execute(
            "SELECT current_setting('memory_limit'), current_setting('temp_directory'), "
            "current_setting('max_temp_directory_size')"
        ).fetchone()
    assert row is not None
    assert row[0] == "512.0 MiB"
    assert Path(str(row[1])) == spill_root
    assert row[2] == "4.0 GiB"

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    day = date(2026, 6, 10)
    day_dir, _ = _write_measured_clean_day(tmp_path / "clean", "stm", day)
    monkeypatch.setattr(tempfile, "tempdir", str(workspace))
    payload = build_daily_rollup_from_dir(declaration_for("stm"), day, day_dir)
    assert payload["provider"] == "stm"
    assert list(workspace.iterdir()) == []
