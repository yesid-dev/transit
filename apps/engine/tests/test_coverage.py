import asyncio
import csv
import io
import json
from dataclasses import replace
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from test_engine import FRIDAY, SUNDAY, THURSDAY, Trip, _build_store, http
from test_historical_measures import _write_table

from transit_engine.answer_contract import MissingDataAnswer, RankingAnswer, violations
from transit_engine.clean_manifest import FEED_POLLS
from transit_engine.coverage import MISSING_DATA_METHOD_VERSION, missing_data, missing_data_csv
from transit_engine.measures import EntityKind, Question, ask, methods
from transit_engine.partials import PartialResults
from transit_engine.ranking import Ranking, rank
from transit_engine.server import Engine
from transit_engine.store import Store

TORONTO = ZoneInfo("America/Toronto")


def _anchor(day: date) -> datetime:
    return datetime.combine(day, time(12), TORONTO).astimezone(UTC) - timedelta(hours=12)


def _write_polls(
    store: Store,
    day: date,
    hours: tuple[int, ...],
    *,
    empty_polls: int = 0,
) -> None:
    anchor = _anchor(day)
    rows: list[tuple[object, ...]] = []
    for feed in ("trip_updates", "vehicle_positions"):
        for hour in hours:
            for minute in range(0, 60, 1):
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


def test_missing_data_separates_bus_silent_from_feed_down_and_tracks_partial_hours(
    tmp_path: Path,
) -> None:
    day = THURSDAY
    # _build_store starts trips at 07:00 + offset_minutes (offsets 0, 60, 360, 420, 480 ->
    # hours 7, 8, 13, 14, 15).
    trips = (
        # Morning (hours 7 & 8): feed down (capture_gap)
        Trip("T1", "10", 0, "not_measured", "capture_gap", True, (None, None, None), 0),
        Trip("T2", "10", 0, "not_measured", "capture_gap", True, (None, None, None), 60),
        # Afternoon (hours 13, 14, 15): feed up; 2 ran (1 silent stop), 1 missing, 1 unconfirmed
        Trip("T3", "10", 0, "ran", None, True, (0, 60, None), 360),
        Trip("T4", "10", 0, "ran", None, True, (0, 30, 120), 420),
        Trip("T5", "10", 0, "missing", None, True, (None, None, None), 480),
        Trip("T6", "10", 0, "unconfirmed", None, True, (None, None, None), 480),
        # Excluded from scheduled denominator: cancelled and route without live data
        Trip("T7", "10", 0, "cancelled", None, True, (None, None, None), 420),
        Trip("T8", "M1", 0, "not_measured", "route_without_live_data", False, (None, None), 420),
    )
    store = replace(_build_store(tmp_path, 13, {day: trips}), partial_results=PartialResults())
    _write_polls(store, day, hours=(13, 14, 15), empty_polls=2)

    answer = missing_data(store, "stm", day, day)
    assert violations(MissingDataAnswer, answer) == []
    assert answer["city"] == "stm"
    assert answer["method_version"] == "missing-data-v2"
    assert len(answer["days"]) == 1

    day_row = answer["days"][0]
    assert day_row["service_date"] == day.isoformat()
    assert day_row["status"] == "partial"
    assert day_row["partial_day"] is True
    assert day_row["covered_hours"] == 3
    assert day_row["scheduled_hours"] == 5
    assert day_row["hours_coverage_share"] == 3 / 5
    assert day_row["missing_hours"] == [7, 8]

    stops = day_row["stops"]
    assert stops["scheduled"] == 18
    assert stops["observed"] == 5
    assert stops["bus_silent"] == 7
    assert stops["feed_down"] == 6
    assert stops["observed"] + stops["bus_silent"] + stops["feed_down"] == stops["scheduled"]

    trips_out = day_row["trips"]
    assert trips_out["scheduled"] == 6
    assert trips_out["ran"] == 2
    assert trips_out["missing"] == 1
    assert trips_out["unconfirmed"] == 1
    assert trips_out["bus_silent"] == 2
    assert trips_out["feed_down"] == 2
    assert (
        trips_out["ran"] + trips_out["bus_silent"] + trips_out["feed_down"]
        == trips_out["scheduled"]
    )

    assert day_row["polls"]["empty"] == 4  # 2 per feed

    # Second call exercises PartialResults cache and produces identical output.
    cached = missing_data(store, "stm", day, day)
    assert cached["summary"] == answer["summary"]


def test_punctuality_attaches_hours_covered_and_excludes_sub_25_day_from_multiday_totals(
    tmp_path: Path,
) -> None:
    # Day 1 (Thursday): 40 stops, all observed and on time (100% coverage), 2/2 hours covered.
    day1_trips = tuple(
        Trip(f"D1_{i}", "10", 0, "ran", None, True, (0, 10, 20, 30), 0 if i < 5 else 60)
        for i in range(10)
    )
    # Day 2 (Friday): 40 stops, only 4 observed (10% < 25%) and all late (600s), 0/2 hours covered.
    day2_trips = (
        Trip("D2_0", "10", 0, "ran", None, True, (600, 600, 600, 600), 0),
        *(
            Trip(
                f"D2_{i}",
                "10",
                0,
                "not_measured",
                "capture_gap",
                True,
                (None, None, None, None),
                60,
            )
            for i in range(1, 10)
        ),
    )
    store = replace(
        _build_store(tmp_path, 13, {THURSDAY: day1_trips, FRIDAY: day2_trips}),
        partial_results=PartialResults(),
    )
    _write_polls(store, THURSDAY, hours=(7, 8))
    _write_polls(store, FRIDAY, hours=())

    # Multi-day ungrouped total excludes Day 2 (<25%) so late readings on Day 2 do not skew total.
    multi = ask(store, Question("on_time", "stm", THURSDAY, FRIDAY))
    assert multi["state"] == "measured"
    assert multi["value"]["on_time"] == 1.0
    assert multi["evidence"]["days_included"] == [THURSDAY.isoformat()]
    assert multi["evidence"]["days_excluded_low_coverage"] == [FRIDAY.isoformat()]
    assert multi["coverage_note"] is not None
    assert multi["evidence"]["hours_covered"]["covered"] == 2
    assert multi["evidence"]["hours_covered"]["scheduled"] == 2
    assert multi["evidence"]["hours_covered"]["partial_day"] is False

    # group=day keeps both days and attaches hours_covered to each day cell.
    daily = ask(store, Question("on_time", "stm", THURSDAY, FRIDAY, group="day"))
    by_day = {cell["key"]["day"]: cell for cell in daily["cells"]}
    assert by_day[THURSDAY.isoformat()]["state"] == "measured"
    assert by_day[THURSDAY.isoformat()]["evidence"]["hours_covered"]["covered"] == 2
    assert by_day[FRIDAY.isoformat()]["state"] == "not_measured"
    assert by_day[FRIDAY.isoformat()]["evidence"]["hours_covered"]["covered"] == 0
    assert by_day[FRIDAY.isoformat()]["evidence"]["hours_covered"]["partial_day"] is True

    # If every day in the multi-day window is <25%, result is cleanly not_measured (not unknown).
    saturday = FRIDAY + timedelta(days=1)
    all_low_store = _build_store(
        tmp_path / "all_low", 13, {FRIDAY: day2_trips, saturday: day2_trips}
    )
    _write_polls(all_low_store, FRIDAY, hours=())
    _write_polls(all_low_store, saturday, hours=())
    all_low = ask(all_low_store, Question("on_time", "stm", FRIDAY, saturday))
    assert all_low["state"] == "not_measured"
    assert all_low["evidence"]["days_excluded_low_coverage"] == [
        FRIDAY.isoformat(),
        saturday.isoformat(),
    ]


def _low_day_store(root: Path, *days: tuple[date, bool]) -> Store:
    """Build days of 60 trips at stops s1 and s2: well observed, or 10% observed and all late."""

    def trip(index: int, low: bool) -> Trip:
        delays: tuple[int | None, ...] = (400 if index < 20 else 0, 400 if index < 3 else -90)
        if low:
            delays = (900, 900) if index < 6 else (None, None)
        return Trip(
            f"T{index}", "10", 0, "ran", None, True, delays, index, stop_ids=("s1", "s2")
        )

    trips = {day: tuple(trip(index, low) for index in range(60)) for day, low in days}
    return replace(_build_store(root, 13, trips), partial_results=PartialResults())


def _late_map(store: Store, start: date, end: date, **cuts: Any) -> dict[str, Any]:
    return ask(store, Question("late", "stm", start, end, group="stop_id", map_view=True, **cuts))


def test_map_late_stops_leave_out_the_low_coverage_days_their_pages_leave_out(
    tmp_path: Path,
) -> None:
    store = _low_day_store(tmp_path, (THURSDAY, False), (FRIDAY, True))
    selections: tuple[dict[str, Any], ...] = ({}, {"line": "10"}, {"day_type": "weekday"})
    for cuts in selections:
        stops = _late_map(store, THURSDAY, FRIDAY, **cuts)
        assert stops["stop"] == ["s1", "s2"]
        assert stops["value"] == [333, 50]
        assert stops["sample"] == [60, 60]
        assert stops["state"] == [3, 3]
        assert stops["evidence"]["days_included"] == [THURSDAY.isoformat()]
        for stop, value, sample in zip(
            stops["stop"], stops["value"], stops["sample"], strict=True
        ):
            page = ask(store, Question("punctuality", "stm", THURSDAY, FRIDAY, stop=stop, **cuts))
            assert value == round(1000 * page["value"]["late"])
            assert sample == page["evidence"]["counts"]["classified"]
            for key in ("days_included", "days_excluded_low_coverage", "hours_covered"):
                assert stops["evidence"][key] == page["evidence"][key]
        assert stops["evidence"]["days_excluded_low_coverage"] == [FRIDAY.isoformat()]


def test_map_late_stops_are_empty_when_every_day_is_low_and_keep_a_single_low_day(
    tmp_path: Path,
) -> None:
    monday = FRIDAY + timedelta(days=3)
    store = _low_day_store(tmp_path, (FRIDAY, True), (monday, True))
    low_days = [FRIDAY.isoformat(), monday.isoformat()]

    empty = _late_map(store, FRIDAY, monday)
    assert [empty[key] for key in ("stop", "value", "sample", "state")] == [[], [], [], []]
    assert empty["evidence"]["days_included"] == []
    assert empty["evidence"]["days_measured"] == low_days
    assert empty["evidence"]["days_excluded_low_coverage"] == low_days

    # One day alone is the reader's own choice of day: it stays, and each stop says it is too thin.
    alone = _late_map(store, FRIDAY, FRIDAY)
    assert "days_excluded_low_coverage" not in alone["evidence"]
    assert alone["evidence"]["days_included"] == [FRIDAY.isoformat()]
    assert alone["stop"] == ["s1", "s2"]
    assert alone["sample"] == [6, 6]
    assert alone["state"] == [0, 0]
    page = ask(store, Question("punctuality", "stm", FRIDAY, FRIDAY, stop="s1"))
    assert page["state"] == "not_measured"
    assert "days_excluded_low_coverage" not in page["evidence"]


def test_punctuality_rankings_leave_out_the_low_coverage_days_their_pages_leave_out(
    tmp_path: Path,
) -> None:
    store = _low_day_store(tmp_path, (THURSDAY, False), (FRIDAY, True))
    entities: tuple[tuple[EntityKind, str, set[str]], ...] = (
        ("line", "line", {"10"}),
        ("stop", "stop", {"s1", "s2"}),
    )
    for measure in ("early", "on_time", "late", "median_delay", "p90_delay"):
        for kind, cut, ids in entities:
            ranking = rank(store, Ranking(Question(measure, "stm", THURSDAY, FRIDAY), kind))
            assert violations(RankingAnswer, ranking) == []
            assert {row["id"] for row in ranking["rows"]} == ids
            for row in ranking["rows"]:
                selection: dict[str, Any] = {cut: row["id"]}
                page = ask(store, Question(measure, "stm", THURSDAY, FRIDAY, **selection))
                assert row["value"] == page["value"][measure]
                assert row["sample"] == page["evidence"]["counts"]["classified"]
                assert ranking["coverage_note"] == page["coverage_note"]
                for key in ("days_included", "days_excluded_low_coverage", "hours_covered"):
                    assert ranking["evidence"][key] == page["evidence"][key]
            assert ranking["evidence"]["days_excluded_low_coverage"] == [FRIDAY.isoformat()]

    # Trip measures never had the rule, so a trip ranking still counts both days.
    trips = rank(store, Ranking(Question("trips_run", "stm", THURSDAY, FRIDAY), "line"))
    assert trips["evidence"]["days_included"] == [THURSDAY.isoformat(), FRIDAY.isoformat()]
    assert "days_excluded_low_coverage" not in trips["evidence"]


def test_punctuality_rankings_are_empty_when_every_day_is_low_and_keep_a_single_low_day(
    tmp_path: Path,
) -> None:
    monday = FRIDAY + timedelta(days=3)
    store = _low_day_store(tmp_path, (FRIDAY, True), (monday, True))

    empty = rank(store, Ranking(Question("late", "stm", FRIDAY, monday), "stop"))
    assert (empty["rows"], empty["excluded"], empty["ranked_count"]) == ([], [], 0)
    assert empty["evidence"]["days_included"] == []
    assert empty["evidence"]["days_excluded_low_coverage"] == [
        FRIDAY.isoformat(),
        monday.isoformat(),
    ]

    alone = rank(store, Ranking(Question("late", "stm", FRIDAY, FRIDAY), "stop"))
    assert "days_excluded_low_coverage" not in alone["evidence"]
    assert {row["id"]: row["reason"] for row in alone["excluded"]} == {
        "s1": "not_measured",
        "s2": "not_measured",
    }


def test_a_day_filter_that_leaves_one_low_day_keeps_it_everywhere(tmp_path: Path) -> None:
    store = _low_day_store(tmp_path, (FRIDAY, True), (SUNDAY, False))
    selections: tuple[tuple[dict[str, Any], date, list[str] | None], ...] = (
        ({"day_type": "weekday"}, FRIDAY, None),
        ({}, SUNDAY, [FRIDAY.isoformat()]),
    )
    for cuts, included, excluded in selections:
        page = ask(store, Question("late", "stm", FRIDAY, SUNDAY, stop="s1", **cuts))
        stops = _late_map(store, FRIDAY, SUNDAY, **cuts)
        ranking = rank(store, Ranking(Question("late", "stm", FRIDAY, SUNDAY, **cuts), "stop"))
        for answer in (page, stops, ranking):
            assert answer["evidence"]["days_included"] == [included.isoformat()]
            assert answer["evidence"].get("days_excluded_low_coverage") == excluded
        sample = page["evidence"]["counts"]["classified"]
        assert stops["sample"][stops["stop"].index("s1")] == sample
        (ranked,) = (
            row for row in (*ranking["rows"], *ranking["excluded"]) if row["id"] == "s1"
        )
        assert ranked["sample"] == sample


def test_departure_ranking_matches_its_page_when_a_low_day_is_left_out(tmp_path: Path) -> None:
    start = THURSDAY + timedelta(days=4)
    low = start + timedelta(days=5)

    def trips(day: date) -> tuple[Trip, ...]:
        # 8 stops on each of 4 departures. The low day saw 7 of its 32, all late, on the first.
        good = (400, 400, 0, 0, 0, 0, 0, 0)
        seen = {0: (900,) * 7 + (None,)}
        return tuple(
            Trip(
                f"D{index}", "10", 0, "ran", None, True,
                seen.get(index, (None,) * 8) if day == low else good, 60 * index,
            )
            for index in range(4)
        )

    days = [start + timedelta(days=offset) for offset in range(6)]
    store = _build_store(tmp_path, 13, {day: trips(day) for day in days})
    ranking = rank(store, Ranking(Question("late", "stm", start, low), "departure"))
    assert ranking["evidence"]["days_excluded_low_coverage"] == [low.isoformat()]
    assert len(ranking["rows"]) == 4
    for row in ranking["rows"]:
        cut = {key: row[key] for key in ("line", "direction", "departure")}
        page = ask(store, Question("late", "stm", start, low, **cut))
        assert row["value"] == page["value"]["late"] == 0.25
        assert row["sample"] == page["evidence"]["counts"]["classified"] == 40
        assert row["counts"]["observed_service_dates"] == 5


def test_weekly_grouping_and_http_missing_data_endpoint_and_csv(tmp_path: Path) -> None:
    next_monday = THURSDAY + timedelta(days=4)
    day1_trips = tuple(
        Trip(f"W1_{i}", "10", 0, "ran", None, True, (0, 30, 60, 90), 0)
        for i in range(10)
    )
    day2_trips = tuple(
        Trip(f"W2_{i}", "10", 0, "ran", None, True, (0, 30, 60, 90), 60)
        for i in range(10)
    )
    store = _build_store(tmp_path, 13, {THURSDAY: day1_trips, next_monday: day2_trips})
    _write_polls(store, THURSDAY, hours=(7,))
    _write_polls(store, next_monday, hours=(8,))

    weekly = ask(store, Question("on_time", "stm", THURSDAY, next_monday, group="week"))
    assert weekly["group"] == "week"
    assert len(weekly["cells"]) == 2
    thursday_week = (THURSDAY - timedelta(days=THURSDAY.weekday())).isoformat()
    assert weekly["cells"][0]["key"] == {"week": thursday_week}
    assert weekly["cells"][1]["key"] == {"week": next_monday.isoformat()}
    assert weekly["cells"][0]["state"] == "measured"
    assert weekly["cells"][1]["state"] == "measured"
    assert weekly["cells"][0]["evidence"]["hours_covered"]["covered"] == 1

    # HTTP /missing-data JSON and weekly FR CSV.
    engine = Engine(store, concurrency=1, queue_size=4, queue_wait_ms=1000)
    status, headers, body = asyncio.run(
        http(
            engine,
            "/missing-data",
            f"city=stm&from={THURSDAY.isoformat()}&to={next_monday.isoformat()}",
        )
    )
    assert status == 200
    payload = json.loads(body)
    assert len(payload["weeks"]) == 2
    assert headers[b"content-type"] == b"application/json"

    csv_status, csv_headers, csv_body = asyncio.run(
        http(
            engine,
            "/missing-data",
            f"city=stm&from={THURSDAY.isoformat()}&to={next_monday.isoformat()}&group=week&format=csv&lang=fr",
        )
    )
    assert csv_status == 200
    assert csv_headers[b"content-type"] == b"text/csv; charset=utf-8"
    parsed_rows = list(csv.reader(io.StringIO(csv_body.decode("utf-8"))))
    assert parsed_rows[0][0] == "Semaine du"
    assert len(parsed_rows) == 3  # header + 2 weeks

    # Day CSV helper works in English too.
    day_csv = list(csv.reader(io.StringIO(missing_data_csv(payload, "en", group="day"))))
    assert day_csv[0][0] == "Service date"
    assert len(day_csv) == 1 + (next_monday - THURSDAY).days + 1

    # Both files head the three columns about vehicles that sent nothing with "Vehicle".
    week_csv = list(csv.reader(io.StringIO(missing_data_csv(payload, "en", group="week"))))
    for header in (day_csv[0], week_csv[0]):
        assert [name for name in header if "silent" in name] == [
            "Vehicle silent stop arrivals",
            "Vehicle silent stop share",
            "Vehicle silent trips",
        ]

    # Registered in /how-we-measure diagnostic catalog.
    (entry,) = [entry for entry in methods() if entry["id"] == "missing_data"]
    assert entry["method_version"] == MISSING_DATA_METHOD_VERSION
