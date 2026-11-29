"""Verify combined day_type='weekend' matches Saturday + Sunday across every measure family."""

import asyncio
import json
from collections import Counter
from dataclasses import replace
from datetime import date, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

import pytest
from test_engine import FRIDAY, SATURDAY, SUNDAY, THURSDAY, Trip, _build_store, http, query
from test_historical_measures import _write_table, utc
from test_stretches import LAYER, Pass, _complete_v12, _roll_up, _row, _write_day

from transit_engine.clean_manifest import FEED_POLLS, STOP_EVENTS, TRIP_DAYS, VEHICLE_POSITIONS
from transit_engine.measures import EntityKind, Question, ask
from transit_engine.partials import PartialResults
from transit_engine.ranking import Ranking, rank
from transit_engine.server import Engine


def _strip_timing(answer: dict[str, Any]) -> dict[str, Any]:
    cleaned: dict[str, Any] = json.loads(json.dumps(answer))
    if "evidence" in cleaned:
        cleaned["evidence"].pop("query_ms", None)
        cleaned["evidence"].pop("cuts", None)
        cleaned["evidence"].pop("start_date", None)
        cleaned["evidence"].pop("end_date", None)
        cleaned["evidence"].pop("days_measured", None)
    if "reference" in cleaned:
        cleaned["reference"] = _strip_timing(cleaned["reference"])
    return cleaned


def _weekday_and_weekend_trips() -> dict[date, tuple[Trip, ...]]:
    """Distinct weekday, Saturday, and Sunday schedules with enough samples for every family."""
    weekday = tuple(
        Trip(
            f"wk-{line}-{i}",
            line,
            0,
            "ran" if i % 5 != 0 else "cancelled",
            None,
            True,
            (0, 60, 120) if line == "A" else (350, 360, 370),
            offset_minutes=5 * i,
            route_type=3,
            stop_ids=("s1", "s2", "s3"),
        )
        for line in ("A", "B")
        for i in range(18)
    )
    saturday = tuple(
        Trip(
            f"sat-{line}-{i}",
            line,
            0,
            "ran" if i % 6 != 0 else "missing",
            None,
            True,
            (320, 330, 340) if line == "A" else (10, 20, 30),
            offset_minutes=6 * i,
            route_type=3,
            stop_ids=("s1", "s2", "s3"),
        )
        for line in ("A", "B")
        for i in range(15)
    )
    sunday = tuple(
        Trip(
            f"sun-{line}-{i}",
            line,
            0,
            "ran",
            None,
            True,
            (-90, 0, 400) if line == "A" else (0, 0, 0),
            offset_minutes=8 * i,
            route_type=3,
            stop_ids=("s1", "s2", "s3"),
        )
        for line in ("A", "B")
        for i in range(12)
    )
    return {THURSDAY: weekday, FRIDAY: weekday, SATURDAY: saturday, SUNDAY: sunday}


def test_weekend_day_type_matches_saturday_plus_sunday_across_core_families(
    tmp_path: Path,
) -> None:
    store = replace(
        _build_store(tmp_path, 9, _weekday_and_weekend_trips()),
        partial_results=PartialResults(),
    )

    # 1. Punctuality (on_time, late, median_delay) and group=day_type series preservation.
    for measure in ("punctuality", "on_time", "late", "median_delay"):
        wknd = ask(store, Question(measure, "stm", THURSDAY, SUNDAY, day_type="weekend"))
        sat_sun = ask(store, Question(measure, "stm", SATURDAY, SUNDAY))
        assert wknd["evidence"]["days_included"] == [str(SATURDAY), str(SUNDAY)]
        assert wknd["evidence"]["cuts"] == {"day_type": "weekend"}
        assert _strip_timing(wknd) == _strip_timing(sat_sun), measure

        sat = ask(store, Question(measure, "stm", THURSDAY, SUNDAY, day_type="saturday"))
        sun = ask(store, Question(measure, "stm", THURSDAY, SUNDAY, day_type="sunday"))
        assert (
            wknd["evidence"]["counts"]["classified"]
            == sat["evidence"]["counts"]["classified"] + sun["evidence"]["counts"]["classified"]
        )

    # group=day_type still groups into weekday, saturday, sunday; weekend leaves weekday unmeasured.
    unfiltered_series = ask(store, Question("on_time", "stm", THURSDAY, SUNDAY, group="day_type"))
    assert [c["key"]["day_type"] for c in unfiltered_series["cells"]] == [
        "weekday", "saturday", "sunday"
    ]
    weekend_series = ask(
        store, Question("on_time", "stm", THURSDAY, SUNDAY, group="day_type", day_type="weekend")
    )
    assert [c["key"]["day_type"] for c in weekend_series["cells"]] == [
        "weekday", "saturday", "sunday"
    ]
    assert weekend_series["cells"][0]["state"] == "not_measured"
    assert weekend_series["cells"][1]["value"] == unfiltered_series["cells"][1]["value"]
    assert weekend_series["cells"][2]["value"] == unfiltered_series["cells"][2]["value"]

    # 2. Service delivery, first_trip, last_trip, and service_offered.
    for measure in ("service_delivered", "trips_run", "service_offered"):
        wknd = ask(store, Question(measure, "stm", THURSDAY, SUNDAY, day_type="weekend"))
        sat_sun = ask(store, Question(measure, "stm", SATURDAY, SUNDAY))
        assert _strip_timing(wknd) == _strip_timing(sat_sun), measure
        assert wknd["evidence"]["days_included"] == [str(SATURDAY), str(SUNDAY)]

    for boundary in ("first_trip", "last_trip"):
        wknd = ask(store, Question(boundary, "stm", THURSDAY, SUNDAY, line="A", day_type="weekend"))
        sat_sun = ask(
            store, Question(boundary, "stm", SATURDAY, SUNDAY, line="A", day_type="weekend")
        )
        sat = ask(store, Question(boundary, "stm", THURSDAY, SUNDAY, line="A", day_type="saturday"))
        sun = ask(store, Question(boundary, "stm", THURSDAY, SUNDAY, line="A", day_type="sunday"))
        assert _strip_timing(wknd) == _strip_timing(sat_sun), boundary
        assert len(wknd["evidence"]["boundary_departures"]) == (
            len(sat["evidence"]["boundary_departures"])
            + len(sun["evidence"]["boundary_departures"])
        )

    # 3. Waiting and gaps (including map layer with PartialResults cache isolation).
    for measure in ("waiting_and_gaps", "excess_wait_time", "bunching", "long_gaps"):
        # Populate partial cache with weekday and saturday first to ensure no key collisions.
        ask(store, Question(measure, "stm", THURSDAY, SUNDAY, day_type="weekday"))
        ask(store, Question(measure, "stm", THURSDAY, SUNDAY, day_type="saturday"))
        wknd = ask(store, Question(measure, "stm", THURSDAY, SUNDAY, day_type="weekend"))
        sat_sun = ask(store, Question(measure, "stm", SATURDAY, SUNDAY))
        assert _strip_timing(wknd) == _strip_timing(sat_sun), measure

    layer_wknd = ask(
        store,
        Question(
            "excess_wait_time", "stm", THURSDAY, SUNDAY,
            group="line_stop", map_view=True, day_type="weekend",
        ),
    )
    layer_sat_sun = ask(
        store,
        Question("excess_wait_time", "stm", SATURDAY, SUNDAY, group="line_stop", map_view=True),
    )
    assert _strip_timing(layer_wknd) == _strip_timing(layer_sat_sun)

    # 4. Corridors (mean_time_lost, median_time_lost, total_vehicle_minutes_lost).
    for measure in (
        "corridors", "mean_time_lost", "median_time_lost", "total_vehicle_minutes_lost"
    ):
        wknd = ask(store, Question(measure, "stm", THURSDAY, SUNDAY, line="A", day_type="weekend"))
        sat_sun = ask(store, Question(measure, "stm", SATURDAY, SUNDAY, line="A"))
        assert _strip_timing(wknd) == _strip_timing(sat_sun), measure

    # 5. Rankings (line, stop, segment).
    ranking_cases: tuple[tuple[str, EntityKind], ...] = (
        ("on_time", "line"),
        ("late", "stop"),
        ("median_time_lost", "segment"),
    )
    for measure, kind in ranking_cases:
        wknd = rank(
            store, Ranking(Question(measure, "stm", THURSDAY, SUNDAY, day_type="weekend"), kind)
        )
        sat_sun = rank(store, Ranking(Question(measure, "stm", SATURDAY, SUNDAY), kind))
        assert _strip_timing(wknd) == _strip_timing(sat_sun), (measure, kind)


def test_weekend_day_type_matches_saturday_plus_sunday_on_stretches_and_month_rollups(
    tmp_path: Path,
) -> None:
    shared = ("a", "b", 2, 1)
    wk_passes = [Pass(f"W{i}", "A", shared, 10 + i, 40.0, minute=i) for i in range(22)]
    sat_passes = [Pass(f"S{i}", "A", shared, 20 + i, 30.0, minute=i) for i in range(25)]
    sun_passes = [Pass(f"U{i}", "B", shared, 35 + i, 20.0, minute=i) for i in range(25)]
    by_day = {THURSDAY: wk_passes, FRIDAY: wk_passes, SATURDAY: sat_passes, SUNDAY: sun_passes}
    trips_by_day = {
        day: tuple(
            Trip(p.trip, p.line, 0, "ran", None, True, (0,), route_type={"A": 3, "B": 0}[p.line])
            for p in passes
        )
        for day, passes in by_day.items()
    }
    store = _build_store(tmp_path, 12, trips_by_day)
    for day, passes in by_day.items():
        _complete_v12(Path(store.root), day)
        _write_day(Path(store.root), day, passes, {"A": 3, "B": 0})

    month = {"start": date(2026, 11, 1), "end": date(2026, 11, 30)}
    # Before month rollup: daily files for weekend vs explicit Sat..Sun.
    daily_weekend = query(store, **LAYER, **month, day_type="weekend")
    sat_sun = query(store, **LAYER, start=SATURDAY, end=SUNDAY)
    assert _row(daily_weekend, shared)["passes"] == 50
    for column in (
        "from_stop", "passes", "clear_run_seconds", "median_seconds",
        "time_lost_seconds", "total_time_lost_seconds", "clear_run_speed_kmh", "value", "state",
    ):
        assert daily_weekend[column] == sat_sun[column], column

    # After month rollup (which stores day_type as 'weekday', 'saturday', 'sunday'):
    _roll_up(store, "2026-11", (THURSDAY, FRIDAY, SATURDAY, SUNDAY))
    # Hide daily summaries so the query must read the month rollup exclusively.
    daily_files = sorted(
        (Path(store.root) / "stretch" / "v13" / "stm").glob("2026-*/stretch_summary-*")
    )
    for path in daily_files:
        path.rename(path.with_suffix(".hidden"))
    try:
        rolled_weekend = query(store, **LAYER, **month, day_type="weekend")
        rolled_sat = query(store, **LAYER, **month, day_type="saturday")
        rolled_sun = query(store, **LAYER, **month, day_type="sunday")
        for column in (
            "from_stop", "passes", "clear_run_seconds", "median_seconds",
            "time_lost_seconds", "total_time_lost_seconds", "clear_run_speed_kmh", "value", "state",
        ):
            assert rolled_weekend[column] == daily_weekend[column], column
        assert _row(rolled_weekend, shared)["passes"] == (
            _row(rolled_sat, shared)["passes"] + _row(rolled_sun, shared)["passes"]
        )
    finally:
        for path in daily_files:
            path.with_suffix(".hidden").rename(path)

    # Line-filtered stretches (stretch_passes path) also honor day_type="weekend".
    line_weekend = query(store, **LAYER, **month, lines=("A",), day_type="weekend")
    line_sat_sun = query(store, **LAYER, start=SATURDAY, end=SUNDAY, lines=("A",))
    assert line_weekend["passes"] == line_sat_sun["passes"] == [25]


def test_weekend_day_type_matches_saturday_plus_sunday_on_vehicles_and_http(
    tmp_path: Path,
) -> None:
    days = (THURSDAY, FRIDAY, SATURDAY, SUNDAY)
    store = _build_store(
        tmp_path, 6, dict.fromkeys(days, (Trip("placeholder", "A", 0, "ran", None, True, (0,)),))
    )
    day_gaps = {THURSDAY: 600, FRIDAY: 500, SATURDAY: 340, SUNDAY: 420}
    with store.connect() as conn:
        for day, gap_seconds in day_gaps.items():
            base = utc(day, 6)
            trips: list[tuple[object, ...]] = []
            stops: list[tuple[object, ...]] = []
            positions: list[tuple[object, ...]] = []
            # 20 trips per day (~11.5 vehicle-hours) so vehicle ranking floors are met.
            for index in range(20):
                start = base + timedelta(minutes=36 * index)
                end = start + timedelta(minutes=35)
                trip = f"v1-{index}"
                trips.append((trip, "A", "v1", "ran", None, True, start, end, 0))
                stops.append((trip, 1, "v1", start, start, 0, "vehicle_stopped", None, "s1", 0))
                if index == 0:
                    positions.extend([
                        ("v1", trip, "A", start, start, start + timedelta(seconds=600), 31),
                        (
                            "v1", trip, "A",
                            start + timedelta(seconds=600 + gap_seconds),
                            start + timedelta(seconds=600 + gap_seconds),
                            end,
                            31,
                        ),
                    ])
                else:
                    positions.append(("v1", trip, "A", start, start, end, 106))
            polls = [
                (
                    "vehicle_positions",
                    base + timedelta(seconds=sec),
                    base + timedelta(seconds=sec),
                    "ok",
                    1,
                )
                for sec in range(-300, 36 * 60 * 20 + 180, 20)
            ]
            _write_table(
                conn, store, day, TRIP_DAYS,
                "trip_id VARCHAR, route_id VARCHAR, vehicle_id VARCHAR, state VARCHAR, "
                "state_reason VARCHAR, route_has_live_data BOOLEAN, scheduled_start_utc "
                "TIMESTAMPTZ, last_capture_utc TIMESTAMPTZ, direction_id INTEGER",
                trips,
            )
            _write_table(
                conn, store, day, STOP_EVENTS,
                "trip_id VARCHAR, stop_sequence BIGINT, vehicle_id VARCHAR, "
                "scheduled_arrival_utc TIMESTAMPTZ, observed_at_utc TIMESTAMPTZ, "
                "delay_seconds BIGINT, basis VARCHAR, scheduled_departure_utc TIMESTAMPTZ, "
                "stop_id VARCHAR, direction_id INTEGER",
                stops,
            )
            _write_table(
                conn, store, day, VEHICLE_POSITIONS,
                "vehicle_id VARCHAR, trip_id VARCHAR, route_id VARCHAR, "
                "observed_at_utc TIMESTAMPTZ, captured_at_utc TIMESTAMPTZ, "
                "last_seen_at_utc TIMESTAMPTZ, readings BIGINT",
                positions,
            )
            _write_table(
                conn, store, day, FEED_POLLS,
                "feed VARCHAR, captured_at_utc TIMESTAMPTZ, feed_timestamp_utc TIMESTAMPTZ, "
                "result VARCHAR, entity_count BIGINT",
                polls,
            )
            marker = Path(store.root) / "stm" / str(day) / "v6" / "manifest.json"
            manifest = json.loads(marker.read_text(encoding="utf-8"))
            manifest["row_counts_by_state"] = {"ran": len(trips)}
            manifest["row_counts_by_basis"] = Counter({"vehicle_stopped": len(stops)})
            marker.write_text(json.dumps(manifest), encoding="utf-8")

    wknd = ask(
        store, Question("vehicles", "stm", THURSDAY, SUNDAY, vehicle="v1", day_type="weekend")
    )
    sat_sun = ask(store, Question("vehicles", "stm", SATURDAY, SUNDAY, vehicle="v1"))
    assert _strip_timing(wknd) == _strip_timing(sat_sun)
    assert wknd["value"]["vehicle_reporting_gaps"] == 2
    assert wknd["evidence"]["counts"]["longest_silent_seconds"] == 420.0
    assert wknd["evidence"]["counts"]["longest_silent_date"] == str(SUNDAY)

    reporting_rate = "vehicle_reporting_gaps_per_100_hours"
    rank_wknd = rank(
        store,
        Ranking(Question(reporting_rate, "stm", THURSDAY, SUNDAY, day_type="weekend"), "vehicle"),
    )
    rank_sat_sun = rank(
        store,
        Ranking(Question(reporting_rate, "stm", SATURDAY, SUNDAY), "vehicle"),
    )
    assert _strip_timing(rank_wknd) == _strip_timing(rank_sat_sun)

    # HTTP parser accepts day_type=weekend on /measure and /ranking, and rejects invalid day types.
    app = Engine(store, concurrency=1, queue_size=1, queue_wait_ms=50)
    common = {"city": "stm", "from": THURSDAY, "to": SUNDAY, "day_type": "weekend"}
    for path, params in (
        ("/measure", {**common, "measure": "vehicles"}),
        ("/ranking", {**common, "kind": "vehicle"}),
    ):
        status, _, raw = asyncio.run(http(app, path, urlencode(params)))
        assert status == 200, raw
        payload = json.loads(raw)
        assert payload["evidence"]["cuts"]["day_type"] == "weekend"
        assert payload["evidence"]["days_included"] == [str(SATURDAY), str(SUNDAY)]

    with pytest.raises(ValueError, match="day_type"):
        Question("on_time", "stm", THURSDAY, SUNDAY, day_type="holiday")
