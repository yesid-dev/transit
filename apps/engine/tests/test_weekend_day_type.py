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
from test_engine import (
    FRIDAY,
    SATURDAY,
    SUNDAY,
    THURSDAY,
    Poll,
    StopTiming,
    Trip,
    _build_store,
    http,
    query,
)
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
    # _build_store leaves Saturday delays empty (0% observed), so multi-day punctuality excludes
    # Saturday as below minimum coverage consistently for both day_type=weekend and sat..sun.
    for measure in ("punctuality", "on_time", "late", "median_delay"):
        wknd = ask(store, Question(measure, "stm", THURSDAY, SUNDAY, day_type="weekend"))
        sat_sun = ask(store, Question(measure, "stm", SATURDAY, SUNDAY))
        assert wknd["evidence"]["days_included"] == [str(SUNDAY)]
        assert wknd["evidence"]["days_excluded_low_coverage"] == [str(SATURDAY)]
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


def test_time_band_and_hour_range_on_non_map_measures_and_rankings(tmp_path: Path) -> None:
    # Build trips across morning (07:00 = +0m), midday (11:00 = +240m), evening (20:00 = +780m).
    # In _build_store, offset_minutes=0 starts at 07:00 local (12:00 UTC in America/Toronto Nov).
    stop_times = (
        StopTiming("s1", 0, 0),
        StopTiming("s2", 180, 180),
        StopTiming("s3", 360, 360),
    )
    morning_trips = tuple(
        Trip(
            f"m-{line}-{i}",
            line,
            0,
            "ran",
            None,
            True,
            (0, 10, 20) if line == "A" else (350, 360, 370),
            offset_minutes=5 * i,
            route_type=3,
            stop_ids=("s1", "s2", "s3"),
            stop_times=stop_times,
            wheelchair=1,
            stop_wheelchair=(1, 1),
        )
        for line in ("A", "B")
        for i in range(18)
    )
    midday_trips = tuple(
        Trip(
            f"d-{line}-{i}",
            line,
            0,
            "ran" if i != 0 else "cancelled",
            None,
            True,
            (400, 410, 420) if line == "A" else (0, 0, 0),
            offset_minutes=240 + 5 * i,
            route_type=3,
            stop_ids=("s1", "s2", "s3"),
            stop_times=stop_times,
            wheelchair=2,
            stop_wheelchair=(2, 2),
        )
        for line in ("A", "B")
        for i in range(18)
    )
    evening_trips = tuple(
        Trip(
            f"e-{line}-{i}",
            line,
            0,
            "ran",
            None,
            True,
            (-120, -90, 0),
            offset_minutes=780 + 5 * i,
            route_type=3,
            stop_ids=("s1", "s2", "s3"),
            stop_times=stop_times,
            wheelchair=1,
            stop_wheelchair=(1, 1),
        )
        for line in ("A", "B")
        for i in range(18)
    )
    day_trips = (*morning_trips, *midday_trips, *evening_trips)
    day_polls = tuple(
        Poll(feed, sec)
        for feed in ("trip_updates", "vehicle_positions")
        for sec in range(-300, 15 * 3600, 60)
    )
    store = _build_store(
        tmp_path,
        9,
        {THURSDAY: day_trips, FRIDAY: day_trips},
        {THURSDAY: day_polls, FRIDAY: day_polls},
    )

    # Punctuality: time_band="morning" (5..9) matches hour_from=5, hour_to=9.
    p_band = ask(store, Question("punctuality", "stm", THURSDAY, FRIDAY, time_band="morning"))
    p_range = ask(store, Question("punctuality", "stm", THURSDAY, FRIDAY, hour_from=5, hour_to=9))
    p_all = ask(store, Question("punctuality", "stm", THURSDAY, FRIDAY, time_band="all"))
    p_full = ask(store, Question("punctuality", "stm", THURSDAY, FRIDAY))
    assert _strip_timing(p_band) == _strip_timing(p_range)
    assert _strip_timing(p_all) == _strip_timing(p_full)
    assert p_band["evidence"]["counts"]["classified"] < p_full["evidence"]["counts"]["classified"]
    assert p_band["evidence"]["cuts"] == {"time_band": "morning"}

    # Overnight wrap-around hour_from=19, hour_to=9 captures evening + morning (not midday).
    p_wrap = ask(store, Question("punctuality", "stm", THURSDAY, FRIDAY, hour_from=19, hour_to=9))
    p_mid = ask(store, Question("punctuality", "stm", THURSDAY, FRIDAY, time_band="midday"))
    assert (
        p_wrap["evidence"]["counts"]["classified"] + p_mid["evidence"]["counts"]["classified"]
        == p_full["evidence"]["counts"]["classified"]
    )

    # delay_distribution supports time_band and hour_from/hour_to.
    dist_band = ask(
        store, Question("delay_distribution", "stm", THURSDAY, FRIDAY, time_band="morning")
    )
    dist_range = ask(
        store, Question("delay_distribution", "stm", THURSDAY, FRIDAY, hour_from=5, hour_to=9)
    )
    assert _strip_timing(dist_band) == _strip_timing(dist_range)
    assert dist_band["state"] == "measured"

    # Service delivered, service offered, waiting & gaps, corridors, accessibility, scorecard.
    for measure in (
        "service_delivered",
        "service_offered",
        "waiting_and_gaps",
        "corridors",
        "accessibility",
        "live_trip_coverage",
    ):
        band = ask(store, Question(measure, "stm", THURSDAY, FRIDAY, time_band="morning"))
        hr = ask(store, Question(measure, "stm", THURSDAY, FRIDAY, hour_from=5, hour_to=9))
        assert _strip_timing(band) == _strip_timing(hr), measure
        assert band["state"] == "measured", measure
    offered_mid = ask(
        store, Question("service_offered", "stm", THURSDAY, FRIDAY, time_band="midday")
    )
    assert all(p["period"] == "midday" for p in offered_mid["evidence"]["periods"])
    # time_band="all" preserves full-day service_delivered boundaries (first_trip / last_trip).
    sd_full = ask(
        store, Question("service_delivered", "stm", THURSDAY, FRIDAY, line="A", day_type="weekday")
    )
    sd_all = ask(
        store,
        Question(
            "service_delivered",
            "stm",
            THURSDAY,
            FRIDAY,
            line="A",
            day_type="weekday",
            time_band="all",
        ),
    )
    assert sd_all["state"] == "measured"
    assert sd_all["evidence"]["measure_states"]["first_trip"] != "unknown"
    assert sd_all["evidence"]["measure_states"]["last_trip"] != "unknown"
    assert len(sd_all["evidence"]["boundary_departures"]) > 0
    assert _strip_timing(sd_all) == _strip_timing(sd_full)
    sd_morning = ask(
        store,
        Question(
            "service_delivered",
            "stm",
            THURSDAY,
            FRIDAY,
            line="A",
            day_type="weekday",
            time_band="morning",
        ),
    )
    assert sd_morning["evidence"]["measure_states"]["first_trip"] == "unknown"
    assert sd_morning["evidence"]["measure_states"]["last_trip"] == "unknown"
    # Accessibility: morning trips are all wheelchair=1 (100%), midday are all wheelchair=2 (0%).
    acc_morning = ask(
        store, Question("accessible_trips", "stm", THURSDAY, FRIDAY, time_band="morning")
    )
    acc_midday = ask(
        store, Question("accessible_trips", "stm", THURSDAY, FRIDAY, time_band="midday")
    )
    assert acc_morning["value"]["accessible_trips"] == 1.0
    assert acc_midday["value"]["accessible_trips"] == 0.0

    # Rankings (line, stop, departure, segment) support time_band and hour_from/hour_to.
    ranking_cases: tuple[tuple[str, EntityKind], ...] = (
        ("on_time", "line"),
        ("late", "stop"),
        ("median_time_lost", "segment"),
    )
    for measure, kind in ranking_cases:
        r_band = rank(
            store, Ranking(Question(measure, "stm", THURSDAY, FRIDAY, time_band="morning"), kind)
        )
        r_range = rank(
            store, Ranking(Question(measure, "stm", THURSDAY, FRIDAY, hour_from=5, hour_to=9), kind)
        )
        assert _strip_timing(r_band) == _strip_timing(r_range), (measure, kind)
        assert r_band["rows"], (measure, kind)
    dep_band = rank(
        store,
        Ranking(Question("on_time", "stm", THURSDAY, FRIDAY, time_band="morning"), "departure"),
    )
    dep_range = rank(
        store,
        Ranking(Question("on_time", "stm", THURSDAY, FRIDAY, hour_from=5, hour_to=9), "departure"),
    )
    assert _strip_timing(dep_band) == _strip_timing(dep_range)
    # Line A is on-time in morning (0s delay) and late in midday (400s delay); line B is opposite.
    morning_rank = rank(
        store,
        Ranking(Question("late", "stm", THURSDAY, FRIDAY, time_band="morning"), "line", "all"),
    )
    midday_rank = rank(
        store,
        Ranking(Question("late", "stm", THURSDAY, FRIDAY, time_band="midday"), "line", "all"),
    )
    assert morning_rank["rows"][0]["id"] == "B"
    assert midday_rank["rows"][0]["id"] == "A"

    # HTTP /measure and /ranking accept time_band & hour_from/hour_to, reject unsupported families.
    app = Engine(store, concurrency=1, queue_size=1, queue_wait_ms=50)
    span = {"city": "stm", "from": THURSDAY, "to": FRIDAY}
    for path, params in (
        ("/measure", {**span, "measure": "on_time", "time_band": "morning"}),
        ("/measure", {**span, "measure": "on_time", "hour_from": "19", "hour_to": "9"}),
        ("/ranking", {**span, "kind": "line", "measure": "late", "time_band": "midday"}),
        ("/ranking", {**span, "kind": "stop", "measure": "late", "hour_from": "5", "hour_to": "9"}),
    ):
        status, _, raw = asyncio.run(http(app, path, urlencode(params)))
        assert status == 200, (path, params, raw)

    # Rejected on alert_counts, first_trip/last_trip, vehicles, and conflicting time cuts.
    bad_cuts: tuple[dict[str, Any], ...] = (
        {"measure": "alert_counts", "time_band": "morning"},
        {"measure": "alert_counts", "hour_from": 6, "hour_to": 9},
        {"measure": "first_trip", "line": "A", "day_type": "weekday", "time_band": "morning"},
        {
            "measure": "last_trip", "line": "A", "day_type": "weekday",
            "hour_from": 19, "hour_to": 24,
        },
        {"measure": "vehicles", "time_band": "morning"},
        {"measure": "vehicle_hours_in_service", "hour_from": 6, "hour_to": 9},
        {"measure": "on_time", "hour": 7, "time_band": "morning"},
        {"measure": "on_time", "hour": 7, "hour_from": 6, "hour_to": 9},
        {"measure": "on_time", "hour_from": 7, "hour_to": 7},
        {"measure": "on_time", "hour_from": 7},
        {"measure": "on_time", "time_band": "rush"},
    )
    for bad in bad_cuts:
        with pytest.raises(ValueError):
            Question(city="stm", start=THURSDAY, end=FRIDAY, **bad)


def test_crowding_supports_time_band_and_hour_range(tmp_path: Path) -> None:
    store = _build_store(
        tmp_path, 6, {THURSDAY: (Trip("placeholder", "A", 0, "ran", None, True, (0,)),)}
    )
    # 07:00 local = 12:00 UTC (morning: 1.5h empty); 11:00 local = 16:00 UTC (midday: 2h full).
    morning_start = utc(THURSDAY, 12)
    midday_start = utc(THURSDAY, 16)
    positions = [
        (
            "v1", "t1", "A", morning_start, morning_start,
            morning_start + timedelta(hours=1, minutes=30), 10, 0,
        ),
        ("v1", "t2", "A", midday_start, midday_start, midday_start + timedelta(hours=2), 10, 5),
    ]
    polls = [
        (
            "vehicle_positions",
            morning_start + timedelta(seconds=sec),
            morning_start + timedelta(seconds=sec),
            "ok",
            1,
        )
        for sec in range(0, 6 * 3600 + 60, 20)
    ]
    with store.connect() as conn:
        _write_table(
            conn, store, THURSDAY, VEHICLE_POSITIONS,
            "vehicle_id VARCHAR, trip_id VARCHAR, route_id VARCHAR, "
            "observed_at_utc TIMESTAMPTZ, captured_at_utc TIMESTAMPTZ, "
            "last_seen_at_utc TIMESTAMPTZ, readings BIGINT, occupancy_status INTEGER, "
            "occupancy_percentage BIGINT, stop_id VARCHAR",
            [(*row, None, None) for row in positions],
        )
        _write_table(
            conn, store, THURSDAY, FEED_POLLS,
            "feed VARCHAR, captured_at_utc TIMESTAMPTZ, feed_timestamp_utc TIMESTAMPTZ, "
            "result VARCHAR, entity_count BIGINT",
            polls,
        )
    morning = ask(store, Question("crowding", "stm", THURSDAY, THURSDAY, time_band="morning"))
    midday = ask(store, Question("crowding", "stm", THURSDAY, THURSDAY, time_band="midday"))
    custom = ask(store, Question("crowding", "stm", THURSDAY, THURSDAY, hour_from=5, hour_to=9))
    assert morning["state"] == "measured"
    assert morning["value"]["crowding_empty"] == 1.0
    assert morning["value"]["crowding_full"] == 0.0
    assert midday["state"] == "measured"
    assert midday["value"]["crowding_full"] == 1.0
    assert midday["value"]["crowding_empty"] == 0.0
    assert _strip_timing(morning) == _strip_timing(custom)


def test_scorecard_vehicle_measures_with_hour_range_and_filters(tmp_path: Path) -> None:
    store = _build_store(
        tmp_path,
        9,
        {
            THURSDAY: (
                Trip("t-dir0", "A", 0, "ran", None, True, (0,)),
                Trip("t-dir1", "A", 1, "ran", None, True, (0,)),
                Trip("t-lineB", "B", 0, "ran", None, True, (0,)),
            )
        },
    )
    # 07:00 local = 12:00 UTC (morning); 11:00 local = 16:00 UTC (midday).
    morning_start = utc(THURSDAY, 12)
    midday_start = utc(THURSDAY, 16)
    positions: list[tuple[object, ...]] = []
    for i in range(25):
        at = morning_start + timedelta(minutes=2 * i)
        end = at + timedelta(minutes=1)
        # v1 on line A, dir 0, stop s1: all 6 vehicle fields populated.
        positions.append(("v1", "t-dir0", "A", "s1", 2, 0, None, 45.5, -73.6, at, at, end, 2))
        # v2 on line A, dir 1, stop s1: missing current_status and occupancy (4/6 fields).
        positions.append(("v2", "t-dir1", "A", "s1", None, None, None, 45.5, -73.6, at, at, end, 2))
        # v3 untripped on line A, stop s1: missing trip_id and occupancy (4/6 fields).
        positions.append(("v3", None, "A", "s1", 2, None, None, 45.5, -73.6, at, at, end, 2))
        # v4 on line B, dir 0, stop s2 in midday: all 6 vehicle fields populated.
        mid_at = midday_start + timedelta(minutes=2 * i)
        mid_end = mid_at + timedelta(minutes=1)
        positions.append(
            ("v4", "t-lineB", "B", "s2", 2, 0, None, 45.5, -73.6, mid_at, mid_at, mid_end, 2)
        )
    polls = [
        (
            "vehicle_positions",
            morning_start + timedelta(seconds=sec),
            morning_start + timedelta(seconds=sec),
            "ok",
            4,
        )
        for sec in range(0, 6 * 3600 + 60, 20)
    ]
    with store.connect() as conn:
        _write_table(
            conn,
            store,
            THURSDAY,
            VEHICLE_POSITIONS,
            "vehicle_id VARCHAR, trip_id VARCHAR, route_id VARCHAR, stop_id VARCHAR, "
            "current_status INTEGER, occupancy_status INTEGER, occupancy_percentage BIGINT, "
            "latitude DOUBLE, longitude DOUBLE, observed_at_utc TIMESTAMPTZ, "
            "captured_at_utc TIMESTAMPTZ, last_seen_at_utc TIMESTAMPTZ, readings BIGINT",
            positions,
        )
        _write_table(
            conn,
            store,
            THURSDAY,
            FEED_POLLS,
            "feed VARCHAR, captured_at_utc TIMESTAMPTZ, feed_timestamp_utc TIMESTAMPTZ, "
            "result VARCHAR, entity_count BIGINT",
            polls,
        )

    for measure in ("vehicle_field_completeness", "vehicles_without_trip"):
        for extra in (
            {"line": "A"},
            {"stop": "s1"},
            {"line": "A", "direction": 0},
            {"line": "A", "direction": 1},
            {"line": "A", "stop": "s1", "direction": 0},
        ):
            band = ask(
                store, Question(measure, "stm", THURSDAY, THURSDAY, time_band="morning", **extra)
            )
            hr = ask(
                store,
                Question(measure, "stm", THURSDAY, THURSDAY, hour_from=5, hour_to=9, **extra),
            )
            assert _strip_timing(band) == _strip_timing(hr), (measure, extra)
            assert band["state"] == "measured", (measure, extra)

    # Confirm numeric direction filter actually filters direction rather than hour_range bounds.
    dir0 = ask(
        store,
        Question(
            "vehicle_field_completeness",
            "stm",
            THURSDAY,
            THURSDAY,
            line="A",
            direction=0,
            time_band="morning",
        ),
    )
    dir1 = ask(
        store,
        Question(
            "vehicle_field_completeness",
            "stm",
            THURSDAY,
            THURSDAY,
            line="A",
            direction=1,
            time_band="morning",
        ),
    )
    assert dir0["value"]["vehicle_field_completeness"] == {
        "trip": pytest.approx(1.0),
        "route": pytest.approx(1.0),
        "stop": pytest.approx(1.0),
        "current_status": pytest.approx(1.0),
        "occupancy": pytest.approx(1.0),
        "position": pytest.approx(1.0),
    }
    assert dir1["value"]["vehicle_field_completeness"] == {
        "trip": pytest.approx(1.0),
        "route": pytest.approx(1.0),
        "stop": pytest.approx(1.0),
        "current_status": pytest.approx(0.0),
        "occupancy": pytest.approx(0.0),
        "position": pytest.approx(1.0),
    }

    # Confirm untripped vehicle share is scoped by line, stop, direction, and time window.
    line_a_morning = ask(
        store,
        Question("vehicles_without_trip", "stm", THURSDAY, THURSDAY, line="A", time_band="morning"),
    )
    line_a_dir0_morning = ask(
        store,
        Question(
            "vehicles_without_trip",
            "stm",
            THURSDAY,
            THURSDAY,
            line="A",
            direction=0,
            hour_from=5,
            hour_to=9,
        ),
    )
    line_b_midday = ask(
        store,
        Question("vehicles_without_trip", "stm", THURSDAY, THURSDAY, line="B", time_band="midday"),
    )
    line_a_midday = ask(
        store,
        Question("vehicles_without_trip", "stm", THURSDAY, THURSDAY, line="A", time_band="midday"),
    )
    assert line_a_morning["value"]["vehicles_without_trip"] == pytest.approx(1 / 3)
    assert line_a_dir0_morning["value"]["vehicles_without_trip"] == pytest.approx(0.0)
    assert line_b_midday["value"]["vehicles_without_trip"] == pytest.approx(0.0)
    assert line_a_midday["state"] == "unknown"
    assert line_a_midday["value"]["vehicles_without_trip"] is None
