"""Verify global route_type slicing across measure families, rankings, and HTTP endpoints."""

import asyncio
import json
from collections import Counter
from datetime import timedelta
from pathlib import Path
from urllib.parse import urlencode

from test_engine import (
    FRIDAY,
    THURSDAY,
    Poll,
    StopTiming,
    Trip,
    _build_store,
    http,
)
from test_historical_measures import _ALERT_SCHEMA, _write_table, utc

from transit_engine.clean_manifest import (
    ALERTS,
    FEED_POLLS,
    STOP_EVENTS,
    TRIP_DAYS,
    VEHICLE_POSITIONS,
)
from transit_engine.measures import Question, ask
from transit_engine.ranking import Ranking, rank
from transit_engine.server import Engine


def _multi_mode_trips() -> tuple[Trip, ...]:
    """Two distinct modes (Bus=3 on lines A/B, Metro=1 on line M) with disjoint profiles."""
    stop_times = (
        StopTiming("s1", 0, 0),
        StopTiming("s2", 180, 180),
        StopTiming("s3", 360, 360),
    )
    bus_a = tuple(
        Trip(
            f"bus-a-{i}",
            "A",
            0,
            "ran" if i % 5 != 0 else "cancelled",
            None,
            True,
            (0, 10, 20),
            offset_minutes=5 * i,
            duration_minutes=30,
            route_type=3,
            stop_ids=("s1", "s2", "s3"),
            stop_times=stop_times,
            wheelchair=1,
            stop_wheelchair=(1, 1),
        )
        for i in range(25)
    )
    bus_b = tuple(
        Trip(
            f"bus-b-{i}",
            "B",
            0,
            "ran",
            None,
            True,
            (400, 410, 420),
            offset_minutes=5 * i,
            duration_minutes=30,
            route_type=3,
            stop_ids=("s1", "s2", "s3"),
            stop_times=stop_times,
            wheelchair=1,
            stop_wheelchair=(1, 1),
        )
        for i in range(25)
    )
    metro_m = tuple(
        Trip(
            f"metro-m-{i}",
            "M",
            0,
            "ran",
            None,
            True,
            (0, 0, 0),
            offset_minutes=4 * i,
            duration_minutes=25,
            route_type=1,
            stop_ids=("m1", "m2", "m3"),
            stop_times=(
                StopTiming("m1", 0, 0),
                StopTiming("m2", 120, 120),
                StopTiming("m3", 240, 240),
            ),
            wheelchair=2,
            stop_wheelchair=(2, 2),
        )
        for i in range(25)
    )
    return (*bus_a, *bus_b, *metro_m)


def test_route_type_filters_core_measures_rankings_and_http(tmp_path: Path) -> None:
    day_trips = _multi_mode_trips()
    day_polls = tuple(
        Poll(feed, sec)
        for feed in ("trip_updates", "vehicle_positions")
        for sec in range(-300, 4 * 3600, 60)
    )
    store = _build_store(
        tmp_path,
        9,
        {THURSDAY: day_trips, FRIDAY: day_trips},
        {THURSDAY: day_polls, FRIDAY: day_polls},
    )

    # 1. Punctuality and delay_distribution: Metro is 100% on time; Bus mixes A and B.
    all_p = ask(store, Question("punctuality", "stm", THURSDAY, FRIDAY))
    bus_p = ask(store, Question("punctuality", "stm", THURSDAY, FRIDAY, route_type=3))
    metro_p = ask(store, Question("punctuality", "stm", THURSDAY, FRIDAY, route_type=1))
    assert bus_p["state"] == "measured"
    assert metro_p["state"] == "measured"
    assert metro_p["value"]["on_time"] == 1.0
    assert bus_p["value"]["on_time"] < 0.6
    assert bus_p["evidence"]["cuts"] == {"route_type": 3}
    assert (
        bus_p["evidence"]["counts"]["classified"] + metro_p["evidence"]["counts"]["classified"]
        == all_p["evidence"]["counts"]["classified"]
    )

    dist_bus = ask(store, Question("delay_distribution", "stm", THURSDAY, FRIDAY, route_type=3))
    dist_metro = ask(store, Question("delay_distribution", "stm", THURSDAY, FRIDAY, route_type=1))
    assert dist_bus["state"] == "measured"
    assert dist_metro["state"] == "measured"
    assert (
        sum(c["value"]["stop_events"] for c in dist_metro["cells"])
        == metro_p["evidence"]["counts"]["classified"]
    )

    # 2. Delivery, schedule (service_offered, accessible_trips), waiting, corridors, scorecard.
    all_sd = ask(store, Question("service_delivered", "stm", THURSDAY, FRIDAY))
    bus_sd = ask(store, Question("service_delivered", "stm", THURSDAY, FRIDAY, route_type=3))
    metro_sd = ask(store, Question("service_delivered", "stm", THURSDAY, FRIDAY, route_type=1))
    assert bus_sd["state"] == "measured"
    assert metro_sd["state"] == "measured"
    assert metro_sd["value"]["trips_run"] == 1.0
    assert bus_sd["value"]["trips_run"] < 1.0
    assert (
        bus_sd["evidence"]["counts"]["scheduled"] + metro_sd["evidence"]["counts"]["scheduled"]
        == all_sd["evidence"]["counts"]["scheduled"]
    )

    bus_acc = ask(store, Question("accessible_trips", "stm", THURSDAY, FRIDAY, route_type=3))
    metro_acc = ask(store, Question("accessible_trips", "stm", THURSDAY, FRIDAY, route_type=1))
    assert bus_acc["value"]["accessible_trips"] == 1.0
    assert metro_acc["value"]["accessible_trips"] == 0.0

    for measure in ("service_offered", "waiting_and_gaps", "corridors", "live_trip_coverage"):
        bus_ans = ask(store, Question(measure, "stm", THURSDAY, FRIDAY, route_type=3))
        metro_ans = ask(store, Question(measure, "stm", THURSDAY, FRIDAY, route_type=1))
        assert bus_ans["state"] == "measured", (measure, bus_ans)
        assert metro_ans["state"] == "measured", (measure, metro_ans)
        assert bus_ans["evidence"]["cuts"] == {"route_type": 3}

    # 3. Rankings (line, stop, departure, segment).
    bus_lines = rank(
        store, Ranking(Question("on_time", "stm", THURSDAY, FRIDAY, route_type=3), "line", "all")
    )
    metro_lines = rank(
        store, Ranking(Question("on_time", "stm", THURSDAY, FRIDAY, route_type=1), "line", "all")
    )
    assert {row["id"] for row in bus_lines["rows"]} == {"A", "B"}
    assert {row["id"] for row in metro_lines["rows"]} == {"M"}
    assert bus_lines["available_classes"] == ["3:frequent"]
    assert metro_lines["available_classes"] == ["1:frequent"]

    bus_stops = rank(
        store, Ranking(Question("late", "stm", THURSDAY, FRIDAY, route_type=3), "stop")
    )
    metro_stops = rank(
        store, Ranking(Question("late", "stm", THURSDAY, FRIDAY, route_type=1), "stop")
    )
    assert {row["id"] for row in bus_stops["rows"]} == {"s1", "s2", "s3"}
    assert {row["id"] for row in metro_stops["rows"]} == {"m1", "m2", "m3"}

    bus_deps = rank(
        store, Ranking(Question("on_time", "stm", THURSDAY, FRIDAY, route_type=3), "departure")
    )
    metro_deps = rank(
        store, Ranking(Question("on_time", "stm", THURSDAY, FRIDAY, route_type=1), "departure")
    )
    assert all(row["line"] in {"A", "B"} for row in bus_deps["rows"])
    assert all(row["line"] == "M" for row in metro_deps["rows"])

    bus_segs = rank(
        store,
        Ranking(Question("median_time_lost", "stm", THURSDAY, FRIDAY, route_type=3), "segment"),
    )
    metro_segs = rank(
        store,
        Ranking(Question("median_time_lost", "stm", THURSDAY, FRIDAY, route_type=1), "segment"),
    )
    assert bus_segs["rows"]
    assert all(row["line"] in {"A", "B"} for row in bus_segs["rows"])
    assert metro_segs["rows"]
    assert all(row["line"] == "M" for row in metro_segs["rows"])

    # 4. HTTP /measure and /ranking accept route_type and reject invalid/unsupported queries.
    app = Engine(store, concurrency=1, queue_size=1, queue_wait_ms=50)
    span = {"city": "stm", "from": str(THURSDAY), "to": str(FRIDAY)}
    for path, params in (
        ("/measure", {**span, "measure": "on_time", "route_type": "3"}),
        ("/ranking", {**span, "kind": "line", "class": "all", "route_type": "1"}),
        ("/ranking", {**span, "kind": "stop", "measure": "late", "route_type": "3"}),
    ):
        status, _, raw = asyncio.run(http(app, path, urlencode(params)))
        assert status == 200, (path, params, raw)
        payload = json.loads(raw)
        assert payload["evidence"]["cuts"]["route_type"] == int(params["route_type"])

    for bad_path, bad_params in (
        ("/measure", {**span, "measure": "on_time", "route_type": "-1"}),
        ("/measure", {**span, "measure": "on_time", "route_type": "bus"}),
        ("/ranking", {**span, "kind": "line", "route_type": "10000"}),
        ("/measure", {**span, "measure": "poll_success", "route_type": "3"}),
        ("/measure", {**span, "measure": "open_data_scorecard", "route_type": "3"}),
    ):
        status, _, _ = asyncio.run(http(app, bad_path, urlencode(bad_params)))
        assert status == 400, (bad_path, bad_params)


def test_route_type_filters_crowding_alerts_and_vehicles(tmp_path: Path) -> None:
    store = _build_store(
        tmp_path,
        9,
        {
            THURSDAY: (
                Trip("bus-t", "B1", 0, "ran", None, True, (0,), route_type=3),
                Trip("tram-t", "T1", 0, "ran", None, True, (0,), route_type=0),
            )
        },
    )
    base = utc(THURSDAY, 12)
    trips: list[tuple[object, ...]] = []
    stops: list[tuple[object, ...]] = []
    positions: list[tuple[object, ...]] = []
    for index in range(20):
        start = base + timedelta(minutes=36 * index)
        end = start + timedelta(minutes=35)
        b_trip = f"vb-{index}"
        t_trip = f"vt-{index}"
        trips.append((b_trip, "B1", "v-bus", "ran", None, True, start, start, end, 0, 3))
        trips.append((t_trip, "T1", "v-tram", "ran", None, True, start, start, end, 0, 0))
        stops.append((b_trip, 1, "v-bus", start, start, 0, "vehicle_stopped", None, "s1", 0))
        stops.append((t_trip, 1, "v-tram", start, start, 400, "vehicle_stopped", None, "s2", 0))
        # Bus is empty (occupancy_status=0); Tram is full (occupancy_status=5) with one 600s gap.
        positions.append(("v-bus", b_trip, "B1", start, start, end, 106, 0, None, None))
        if index == 0:
            positions.extend([
                (
                    "v-tram",
                    t_trip,
                    "T1",
                    start,
                    start,
                    start + timedelta(seconds=600),
                    31,
                    5,
                    None,
                    None,
                ),
                (
                    "v-tram",
                    t_trip,
                    "T1",
                    start + timedelta(seconds=1200),
                    start + timedelta(seconds=1200),
                    end,
                    31,
                    5,
                    None,
                    None,
                ),
            ])
        else:
            positions.append(("v-tram", t_trip, "T1", start, start, end, 106, 5, None, None))

    polls = [
        ("vehicle_positions", base + timedelta(seconds=sec), base + timedelta(seconds=sec), "ok", 2)
        for sec in range(-300, 36 * 60 * 20 + 180, 20)
    ]
    alerts = [
        (
            "a-bus",
            "1",
            base,
            base + timedelta(hours=1),
            [{"start_utc": base, "end_utc": base + timedelta(hours=1)}],
            ["B1"],
            ["s1"],
            "DETOUR",
            "CONSTRUCTION",
            "gtfs_rt",
            "Bus detour",
            "Détour autobus",
            "",
            "",
        ),
        (
            "a-tram",
            "1",
            base,
            base + timedelta(hours=2),
            [{"start_utc": base, "end_utc": base + timedelta(hours=2)}],
            ["T1"],
            ["s2"],
            "SIGNIFICANT_DELAYS",
            "TECHNICAL_PROBLEM",
            "gtfs_rt",
            "Tram delay",
            "Retard tramway",
            "",
            "",
        ),
        (
            "a-both",
            "1",
            base,
            base + timedelta(hours=1),
            [{"start_utc": base, "end_utc": base + timedelta(hours=1)}],
            ["B1", "T1"],
            ["s1", "s2"],
            "MODIFIED_SERVICE",
            "OTHER_CAUSE",
            "gtfs_rt",
            "Shared notice",
            "Avis partagé",
            "",
            "",
        ),
    ]
    with store.connect() as conn:
        _write_table(
            conn,
            store,
            THURSDAY,
            TRIP_DAYS,
            "trip_id VARCHAR, route_id VARCHAR, vehicle_id VARCHAR, state VARCHAR, "
            "state_reason VARCHAR, route_has_live_data BOOLEAN, scheduled_start_utc "
            "TIMESTAMPTZ, first_capture_utc TIMESTAMPTZ, last_capture_utc TIMESTAMPTZ, "
            "direction_id INTEGER, route_type INTEGER",
            trips,
        )
        _write_table(
            conn,
            store,
            THURSDAY,
            STOP_EVENTS,
            "trip_id VARCHAR, stop_sequence BIGINT, vehicle_id VARCHAR, "
            "scheduled_arrival_utc TIMESTAMPTZ, observed_at_utc TIMESTAMPTZ, "
            "delay_seconds BIGINT, basis VARCHAR, scheduled_departure_utc TIMESTAMPTZ, "
            "stop_id VARCHAR, direction_id INTEGER",
            stops,
        )
        _write_table(
            conn,
            store,
            THURSDAY,
            VEHICLE_POSITIONS,
            "vehicle_id VARCHAR, trip_id VARCHAR, route_id VARCHAR, "
            "observed_at_utc TIMESTAMPTZ, captured_at_utc TIMESTAMPTZ, "
            "last_seen_at_utc TIMESTAMPTZ, readings BIGINT, occupancy_status INTEGER, "
            "occupancy_percentage BIGINT, stop_id VARCHAR",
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
        _write_table(conn, store, THURSDAY, ALERTS, _ALERT_SCHEMA, alerts)
        marker = Path(store.root) / "stm" / str(THURSDAY) / "v9" / "manifest.json"
        manifest = json.loads(marker.read_text(encoding="utf-8"))
        manifest["row_counts_by_state"] = {"ran": len(trips)}
        manifest["row_counts_by_basis"] = Counter({"vehicle_stopped": len(stops)})
        marker.write_text(json.dumps(manifest), encoding="utf-8")

    # Crowding: Bus is 100% empty, Tram is 100% full.
    bus_crowd = ask(store, Question("crowding", "stm", THURSDAY, THURSDAY, route_type=3))
    tram_crowd = ask(store, Question("crowding", "stm", THURSDAY, THURSDAY, route_type=0))
    assert bus_crowd["state"] == "measured"
    assert bus_crowd["value"]["crowding_empty"] == 1.0
    assert bus_crowd["value"]["crowding_full"] == 0.0
    assert tram_crowd["state"] == "measured"
    assert tram_crowd["value"]["crowding_full"] == 1.0
    assert tram_crowd["value"]["crowding_empty"] == 0.0

    # Alerts: Bus sees a-bus + a-both (2), Tram sees a-tram + a-both (2), line group filters mode.
    bus_alerts = ask(store, Question("alert_counts", "stm", THURSDAY, THURSDAY, route_type=3))
    tram_alerts = ask(store, Question("alert_counts", "stm", THURSDAY, THURSDAY, route_type=0))
    assert bus_alerts["value"]["alerts"] == 2
    assert tram_alerts["value"]["alerts"] == 2
    bus_alert_lines = ask(
        store, Question("alert_counts", "stm", THURSDAY, THURSDAY, group="line", route_type=3)
    )
    assert [cell["key"]["line"] for cell in bus_alert_lines["cells"]] == ["B1"]

    # Vehicles & vehicle ranking: Bus sees only v-bus, Tram sees only v-tram.
    bus_fleet = ask(
        store,
        Question(
            "vehicle_days_in_service", "stm", THURSDAY, THURSDAY, group="vehicle", route_type=3
        ),
    )
    tram_fleet = ask(
        store,
        Question(
            "vehicle_days_in_service", "stm", THURSDAY, THURSDAY, group="vehicle", route_type=0
        ),
    )
    assert [cell["key"]["vehicle"] for cell in bus_fleet["cells"]] == ["v-bus"]
    assert [cell["key"]["vehicle"] for cell in tram_fleet["cells"]] == ["v-tram"]

    reporting_rate = "vehicle_reporting_gaps_per_100_hours"
    bus_rank = rank(
        store,
        Ranking(Question(reporting_rate, "stm", THURSDAY, THURSDAY, route_type=3), "vehicle"),
    )
    tram_rank = rank(
        store,
        Ranking(Question(reporting_rate, "stm", THURSDAY, THURSDAY, route_type=0), "vehicle"),
    )
    assert [row["id"] for row in bus_rank["rows"]] == ["v-bus"]
    assert [row["id"] for row in tram_rank["rows"]] == ["v-tram"]
    assert bus_rank["rows"][0]["value"] == 0.0
    assert tram_rank["rows"][0]["value"] > 0.0

    # Vehicle field completeness and vehicles without trip reject route_type rather than
    # fabricating 100% trip completeness via a post-LEFT-JOIN trip filter.
    for measure in ("vehicle_field_completeness", "vehicles_without_trip"):
        try:
            ask(store, Question(measure, "stm", THURSDAY, THURSDAY, route_type=3))
        except ValueError as exc:
            assert "supports only" in str(exc)
        else:
            raise AssertionError(f"Expected {measure} to reject route_type")

    # Coverage scorecard still accepts route_type cleanly.
    bus_cov = ask(store, Question("live_trip_coverage", "stm", THURSDAY, THURSDAY, route_type=3))
    assert bus_cov["state"] == "measured"
