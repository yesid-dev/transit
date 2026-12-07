import asyncio
import csv
import json
from collections import Counter, defaultdict
from collections.abc import Iterator
from datetime import date, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

import pytest
from test_engine import FRIDAY, THURSDAY, Trip, _build_store, http
from test_health import unmeasured_receipt
from test_historical_measures import _write_table

from transit_engine.answer_contract import ExcludedRow, RankingAnswer, violations
from transit_engine.cities import service_query
from transit_engine.clean_manifest import STOP_EVENTS, TRIP_DAYS, VEHICLE_POSITIONS
from transit_engine.measures import (
    PUNCTUALITY,
    STATES,
    EntityKind,
    Question,
    ReadWindow,
    ask,
    methods,
    punctuality_query,
    read_window,
)
from transit_engine.ranking import LineSchedule, Ranking, rank, wilson_interval
from transit_engine.server import Engine
from transit_engine.store import Store


def _service(
    line: str,
    trips: int,
    delays: tuple[int | None, ...],
    *,
    start: int = 0,
    step: int = 10,
    route_type: int = 3,
    reason: str | None = None,
) -> tuple[Trip, ...]:
    return tuple(
        Trip(
            f"{line}-{index}",
            line,
            0,
            "not_measured" if reason else "ran",
            reason,
            reason != "route_without_live_data",
            delays,
            start + index * step,
            duration_minutes=35 + index % 2,
            route_type=route_type,
        )
        for index in range(trips)
    )


@pytest.fixture
def network(tmp_path: Path) -> tuple[Store, tuple[Trip, ...]]:
    half = (-60, 300, -61, 301) * 2
    trips = (
        *_service("B", 24, half),
        *_service("A", 24, half),
        *_service("C", 20, half),
        *_service("W", 20, (601,) * 8),
        *_service("S", 7, (0,) * 8),
        *_service("X", 7, (None,) * 8, reason="route_without_live_data"),
        *_service("G", 7, (None,) * 8, reason="capture_gap"),
        *_service("N", 20, (0,) * 32, start=19 * 60),
        *_service("R", 20, (0,) * 16, route_type=1),
    )
    return _build_store(
        tmp_path, 12, {THURSDAY: trips, **{
            THURSDAY + timedelta(days=i): (
                _service("N", 2, (0,) * 32, start=19 * 60) if i != 2 else
                _service("N", 3, (0,) * 32, start=19 * 60)
            )
            for i in (2, 3, 4, 5, 6)
        }}
    ), trips


def _request(store: Store, **options: str) -> tuple[int, dict[bytes, bytes], bytes]:
    app = Engine(store, concurrency=1, queue_size=1, queue_wait_ms=50)
    params = {"city": "stm", "kind": "line", "from": str(THURSDAY), "to": str(FRIDAY)}
    return asyncio.run(http(app, "/ranking", urlencode({**params, **options})))


def _json(store: Store, **options: str) -> dict[str, Any]:
    status, _, body = _request(store, **options)
    assert status == 200, body
    result: dict[str, Any] = json.loads(body)
    return result


def test_lines_match_independent_calculation_and_show_every_exclusion(
    network: tuple[Store, tuple[Trip, ...]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixture, trips = network
    monkeypatch.setenv("ENGINE_CLEAN_ROOT", fixture.root)
    monkeypatch.delenv("ENGINE_CLEANING_VERSION", raising=False)
    store = Store.from_env()
    answer = _json(store)
    samples: dict[str, list[int]] = defaultdict(list)
    observed_trips: Counter[str] = Counter()
    for trip in trips:
        # Select the line class with the morning peak start pattern.
        if trip.live and trip.line not in {"N", "R"}:
            if any(delay is not None for delay in trip.delays):
                observed_trips[trip.line] += 1
            for delay in trip.delays:
                if delay is not None:
                    samples[trip.line].append(delay)
    expected = [
        (line, sum(-60 <= delay <= 300 for delay in delays) / len(delays), len(delays))
        for line, delays in samples.items()
        if len(delays) >= 100 and observed_trips[line] >= 20
    ]
    expected.sort(key=lambda row: (wilson_interval(row[1], row[2])[1], -row[2], row[0]))
    assert expected == [("W", 0.0, 160), ("A", 0.5, 192), ("B", 0.5, 192), ("C", 0.5, 160)]
    assert [(r["id"], r["value"], r["sample"]) for r in answer["rows"]] == expected
    assert [r["rank"] for r in answer["rows"]] == [1, 2, 3, 4]
    assert answer["rows"][1]["counts"]["on_time"] == 96
    assert answer["rows"][1]["range"]["lower"] < 0.5 < answer["rows"][1]["range"]["upper"]
    assert answer["class"] == "3:frequent"
    assert answer["available_classes"] == ["1:frequent", "3:frequent", "3:night"]
    assert {row["id"]: row["reason"] for row in answer["excluded"]} == {
        "G": "not_measured",
        "S": "too_few_to_judge",
        "X": "no_live_data",
    }
    evidence = answer["evidence"]
    assert evidence["days_measured"] == [str(THURSDAY)]
    assert evidence["days_not_measured"] == [str(FRIDAY)]
    assert evidence["days_included"] == [str(THURSDAY)]
    assert evidence["cleaning_versions"] == [12]
    assert evidence["query_ms"] >= 0
    assert answer["coverage_note"]["en"] == "Only measured days are included."
    assert [r["id"] for r in _json(store, **{"class": "3:night"})["rows"]] == ["N"]
    all_lines = _json(store, **{"class": "all", "limit": "1"})
    assert all_lines["ranked_count"] == 6
    assert all_lines["excluded_count"] == 3
    assert [row["id"] for row in all_lines["excluded"]] == ["G"]
    assert [row["id"] for row in all_lines["rows"]] == ["W"]


def test_ranked_stop_and_departure_keep_registry_cuts(
    network: tuple[Store, tuple[Trip, ...]],
) -> None:
    store, _ = network
    stops = _json(store, kind="stop", hour="7", measure="late", day_type="weekday")
    assert stops["rows"][0]["id"] == "other"
    assert stops["rows"][0]["classes"] == ["1:frequent", "3:frequent"]
    assert stops["evidence"]["cuts"] == {"day_type": "weekday", "hour": 7}

    last = str(THURSDAY + timedelta(days=6))
    departures = _json(store, kind="departure", hour="2", to=last)
    assert all(row["reason"] == "too_few_to_judge" for row in departures["excluded"])
    assert {row["counts"]["observed_service_dates"] for row in departures["excluded"]} == {1}
    first, second = departures["rows"]
    assert [(r["line"], r["direction"], r["departure"], r["class"]) for r in (first, second)] == [
        ("N", 0, "26:00:00", "3:night"),
        ("N", 0, "26:10:00", "3:night"),
    ]
    limited = _json(store, kind="departure", hour="2", limit="1", to=last)
    assert limited["ranked_count"] == 2
    assert limited["rows"] == [first]
    assert limited["excluded_count"] == len(departures["excluded"])
    assert limited["excluded"] == departures["excluded"][:1]
    measured = _json(store, measure="p90_delay", **{"class": "all"})
    assert measured["rows"][0]["id"] == "W"
    top = measured["rows"][0]
    assert top["range"] == {
        "lower": top["value"] - 7,
        "upper": top["value"] + 7,
        "method": "histogram_half_bin",
    }


def test_delivery_values_and_boundary_use_registry(tmp_path: Path) -> None:
    trips = list(_service("D", 30, (0,), step=0))
    trips[:10] = [row._replace(state="cancelled", notice_seconds=-120) for row in trips[:10]]
    store = _build_store(tmp_path, 6, {THURSDAY: tuple(trips)})
    for measure, kind in (
        ("trips_run", "departure"),
        ("cancelled_trips", "line"),
        ("first_trip", "line"),
        ("last_trip", "line"),
        ("service_hours", "line"),
    ):
        answer = _json(store, measure=measure, kind=kind, day_type="weekday")
        (row,) = answer["rows"]
        reference = ask(
            store, Question(measure, "stm", THURSDAY, FRIDAY, line="D", day_type="weekday")
        )
        assert row["value"] == reference["value"][measure]
        assert row["sample"] == 30
        assert row["range"]["lower"] < row["value"] < row["range"]["upper"]
        if measure == "first_trip":
            assert row["boundary_departures"][0]["ran"] == 20
        elif measure == "cancelled_trips":
            assert row["median_cancellation_lead_seconds"] == 127.5
            assert row["range"]["method"] == "wilson_95"
        elif measure == "service_hours":
            assert row["range"]["method"] == "duration_weighted_wilson_95"


def test_wilson_and_registry_csv(network: tuple[Store, tuple[Trip, ...]]) -> None:
    assert wilson_interval(0.5, 30) == pytest.approx((0.3315413, 0.6684587))
    assert wilson_interval(0, 30)[0] == 0
    assert wilson_interval(1, 30)[1] == 1
    store, _ = network
    status, headers, body = _request(store, format="csv", lang="fr")
    assert status == 200
    assert headers[b"content-type"] == b"text/csv; charset=utf-8"
    records = list(csv.reader(body.decode().splitlines()))
    registry = next(item for item in methods() if item["id"] == "on_time")
    assert records[0][-len(registry["csv_columns"]["fr"]) :] == registry["csv_columns"]["fr"]
    assert any("Aucune donnée en direct" in row for row in records[1:])


def test_invalid_ranking_selection_is_rejected(network: tuple[Store, tuple[Trip, ...]]) -> None:
    store, _ = network
    for options in (
        {"limit": "0"},
        {"limit": "501"},
        {"kind": "bus"},
        {"kind": "stop", "measure": "trips_run"},
        {"kind": "departure", "measure": "first_trip", "day_type": "weekday"},
        {"kind": "line", "measure": "punctuality"},
    ):
        assert _request(store, **options)[0] == 400


def test_legacy_cleaning_marks_route_type_unknown(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    trips = _service("A", 20, (0,) * 16)
    fixture = _build_store(tmp_path, 5, {THURSDAY: trips})
    monkeypatch.setenv("ENGINE_CLEAN_ROOT", fixture.root)
    monkeypatch.setenv("ENGINE_CLEANING_VERSION", "5")
    store = Store.from_env()
    request = Ranking(Question("on_time", "stm", THURSDAY, THURSDAY), "line")
    assert rank(store, request)["rows"][0]["class"] == "unknown:frequent"


def test_low_coverage_lines_are_excluded_and_unrankable_classes_are_not_offered(
    tmp_path: Path,
) -> None:
    # 3 of 8 scheduled stops observed (37.5%): above the 25% minimum, under the 50% limit.
    sparse = (0, 0, 0, None, None, None, None, None)
    trips = (
        *_service("A", 24, (0, 0, 0, 301) * 2),
        *_service("L", 40, sparse),
        *_service("M", 20, (None,) * 8, route_type=1, reason="route_without_live_data"),
    )
    store = _build_store(tmp_path, 9, {THURSDAY: trips})
    answer = _json(store, **{"class": "all"})
    assert [row["id"] for row in answer["rows"]] == ["A"]
    assert answer["ranked_count"] == 1
    excluded = {row["id"]: row for row in answer["excluded"]}
    assert excluded["L"]["reason"] == "low_coverage"
    assert excluded["L"]["reason_text"] == {"en": "Low coverage", "fr": "Faible couverture"}
    assert excluded["L"]["share_observed"] == pytest.approx(3 / 8)
    assert excluded["L"]["counts"]["scheduled"] == 320
    assert excluded["L"]["low_coverage"] is True
    assert "value" not in excluded["L"]
    assert excluded["M"]["reason"] == "no_live_data"
    # The métro-like class has no line with live data, so it is never offered.
    assert answer["available_classes"] == ["3:frequent"]
    # Stops follow the same rule: no ranked stop is under the limit.
    stops = _json(store, kind="stop")
    assert stops["rows"]
    assert all(row["share_observed"] >= 0.5 for row in stops["rows"])


def _build_multiweek_percentile_store(tmp_path: Path, version: int = 9) -> tuple[Store, date, date]:
    start = THURSDAY + timedelta(days=4)
    end = start + timedelta(days=10)
    a_stops = ("shared", "a-only") * 4
    b_stops = ("shared", *(f"b-thin-{index}" for index in range(1, 8)))
    trips_by_day: dict[date, tuple[Trip, ...]] = {}
    for offset in range(11):
        if offset in {5, 6}:
            continue
        day = start + timedelta(days=offset)
        a_delays = (300,) * 8 if offset < 4 else (-61, -60, 0, 30, 60, 90, 300, 301)
        b_delays = (15,) * 8 if offset in {0, 1, 8, 9} else (None,) * 8
        day_trips: list[Trip] = [
            *(
                trip._replace(stop_ids=a_stops)
                for trip in _service("A", 4, a_delays)
            ),
            *(
                trip._replace(stop_ids=b_stops)
                for trip in _service("B", 4, b_delays)
            ),
            Trip(
                f"A-nodir-{offset}",
                "A",
                None,
                "ran",
                None,
                True,
                (120, 300, 301, 60),
                offset_minutes=50,
                duration_minutes=35,
                stop_ids=("shared", "a-only", "shared", "a-only"),
            ),
            Trip(
                f"A-added-{offset}",
                "A",
                0,
                "added",
                None,
                True,
                (0, 0),
                offset_minutes=70,
                duration_minutes=35,
                stop_ids=("shared", "added-only"),
            ),
        ]
        # Route C serves the shared stop only in the second week batch with a different class.
        if offset >= 9:
            day_trips.append(
                Trip(
                    f"C-late-{offset}",
                    "C",
                    0,
                    "ran",
                    None,
                    True,
                    (45,) * 4,
                    offset_minutes=90,
                    duration_minutes=35,
                    route_type=1,
                    stop_ids=("shared",) * 4,
                )
            )
        trips_by_day[day] = tuple(day_trips)
    store = _build_store(tmp_path, version, trips_by_day)
    if version == 9:
        unmeasured_receipt(
            tmp_path, start + timedelta(days=5), "no_schedule_edition", version=version
        )
    return store, start, end


@pytest.mark.parametrize("kind", ["line", "stop", "departure"])
@pytest.mark.parametrize("measure", ["median_delay", "p90_delay"])
def test_percentile_ranking_pools_bins_and_evidence_across_week_batches(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    kind: EntityKind,
    measure: str,
) -> None:
    store, start, end = _build_multiweek_percentile_store(tmp_path, version=9)
    ranking = Ranking(Question(measure, "stm", start, end), kind)
    batches = ReadWindow.batches

    def unbatched(window: ReadWindow, *, days: int | None = None) -> Iterator[dict[str, list[str]]]:
        return batches(window)

    with monkeypatch.context() as original:
        original.setattr(ReadWindow, "batches", unbatched)
        expected = rank(store, ranking)

    sizes: list[int] = []

    def tracked(window: ReadWindow, *, days: int | None = None) -> Iterator[dict[str, list[str]]]:
        for batch in batches(window, days=days):
            sizes.append(len(batch[STOP_EVENTS]))
            yield batch

    monkeypatch.setattr(ReadWindow, "batches", tracked)
    answer = rank(store, ranking)
    assert sizes == [7, 2]
    del answer["evidence"]["query_ms"], expected["evidence"]["query_ms"]
    assert answer == expected
    unmeasured_day = str(start + timedelta(days=5))
    missing_day = str(start + timedelta(days=6))
    assert answer["evidence"]["days_not_measured"] == [unmeasured_day, missing_day]
    assert answer["evidence"]["days_not_measured_reasons"] == {
        unmeasured_day: "no_schedule_edition",
    }
    if kind == "line":
        assert answer["ranked_count"] == 1
        assert answer["rows"][0]["id"] == "A"
        assert answer["rows"][0]["counts"]["observed_trips"] == 45
        assert {row["id"]: row["counts"]["observed_trips"] for row in answer["excluded"]} == {
            "B": 16,
        }
        assert {row["reason"] for row in answer["excluded"]} == {"too_few_to_judge"}
    elif kind == "stop":
        rows_by_id = {row["id"]: row for row in answer["rows"]}
        excluded_by_id = {row["id"]: row for row in answer["excluded"]}
        assert set(rows_by_id) == {"shared", "a-only"}
        assert "added-only" not in rows_by_id and "added-only" not in excluded_by_id
        assert rows_by_id["shared"]["classes"] == ["1:regular", "3:regular"]
        assert rows_by_id["shared"]["counts"]["classified"] == 186
        assert rows_by_id["a-only"]["counts"]["classified"] == 162
        assert {row["reason"] for row in excluded_by_id.values()} == {"too_few_to_judge"}
        assert {row["counts"]["classified"] for row in excluded_by_id.values()} == {16}
    else:
        assert answer["ranked_count"] == 5
        assert {row["counts"]["observed_service_dates"] for row in answer["rows"]} == {9}
        null_dir = [row for row in answer["rows"] if row["direction"] is None]
        assert len(null_dir) == 1
        assert null_dir[0]["counts"]["observed_service_dates"] == 9
        assert {row["reason"] for row in answer["excluded"]} == {"too_few_to_judge"}
        assert {row["counts"]["observed_service_dates"] for row in answer["excluded"]} == {2, 4}


@pytest.mark.parametrize("kind", ["line", "stop", "departure"])
def test_percentile_ranking_legacy_cleaning_matches_unbatched(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    kind: EntityKind,
) -> None:
    store, start, end = _build_multiweek_percentile_store(tmp_path, version=8)
    ranking = Ranking(Question("median_delay", "stm", start, end), kind)
    batches = ReadWindow.batches

    def unbatched(window: ReadWindow, *, days: int | None = None) -> Iterator[dict[str, list[str]]]:
        return batches(window)

    with monkeypatch.context() as original:
        original.setattr(ReadWindow, "batches", unbatched)
        expected = rank(store, ranking)

    answer = rank(store, ranking)
    del answer["evidence"]["query_ms"], expected["evidence"]["query_ms"]
    assert answer == expected


def test_punctuality_query_uses_single_parquet_scan_and_streaming_fanout(tmp_path: Path) -> None:
    fixture_root = Path(__file__).parent / "fixtures" / "real-measures"
    real_day = date(2026, 11, 20)
    store = Store(fixture_root.as_posix(), cleaning_version=11, memory_mib=1024, threads=2)

    def collect_ctes(node: dict[str, Any], found: list[dict[str, Any]]) -> None:
        if node.get("type") == "CTE":
            found.append(node.get("extra_info", {}))
        for child in node.get("children", []):
            collect_ctes(child, found)

    cases: list[tuple[str, Question, EntityKind | None]] = [
        ("line-median", Question("median_delay", "stm", real_day, real_day), "line"),
        ("stop-median", Question("median_delay", "stm", real_day, real_day), "stop"),
        ("dep-median", Question("median_delay", "stm", real_day, real_day), "departure"),
        ("line-ontime", Question("on_time", "stm", real_day, real_day), "line"),
        ("dep-ontime", Question("on_time", "stm", real_day, real_day), "departure"),
        (
            "line-series-median",
            Question("median_delay", "stm", real_day, real_day, group="line"),
            None,
        ),
        ("line-series-ontime", Question("on_time", "stm", real_day, real_day, group="line"), None),
    ]
    selected = (PUNCTUALITY.measures[0],)
    with service_query(store, "stm") as conn:
        for label, question, group in cases:
            window = read_window(conn, store, question, PUNCTUALITY, selected, group)
            batch = next(window.batches(days=7))
            sql, params, _, _ = punctuality_query(PUNCTUALITY, batch, question, "11", group)
            plan = "\n".join(row[1] for row in conn.execute("EXPLAIN " + sql, params).fetchall())
            assert plan.count("READ_PARQUET") == 1, f"{label} scanned Parquet more than once"
            profile_file = tmp_path / f"{label}.json"
            conn.execute("PRAGMA enable_profiling = 'json'")
            conn.execute(f"PRAGMA profiling_output = '{profile_file.as_posix()}'")
            conn.execute(sql, params).fetchall()
            conn.execute("PRAGMA disable_profiling")
            profile = json.loads(profile_file.read_text(encoding="utf-8"))
            ctes: list[dict[str, Any]] = []
            for operator in profile.get("operator", []):
                collect_ctes(operator, ctes)
            for info in ctes:
                assert info.get("Execution Mode") == "STREAMING_FANOUT", (label, info)
                assert info.get("Chunk Storage") == "NONE", (label, info)

    # Verify v8 (clean_events=False) scans trip_days once and stop_events once (total 2).
    legacy_store, start, end = _build_multiweek_percentile_store(tmp_path / "v8", version=8)
    with service_query(legacy_store, "stm") as conn:
        for kind in ("line", "stop", "departure"):
            question = Question("median_delay", "stm", start, end)
            window = read_window(conn, legacy_store, question, PUNCTUALITY, selected, kind)
            batch = next(window.batches(days=7))
            sql, params, _, _ = punctuality_query(PUNCTUALITY, batch, question, "8", kind)
            plan = "\n".join(row[1] for row in conn.execute("EXPLAIN " + sql, params).fetchall())
            assert plan.count("READ_PARQUET") == 2, (
                f"v8 {kind} should scan trip_days and stop_events once each"
            )


def test_line_series_percentiles_match_line_ranking_and_memory_cap(tmp_path: Path) -> None:
    store, start, end = _build_multiweek_percentile_store(tmp_path, version=9)
    capped = Store(store.root, cleaning_version=9, memory_mib=1024, threads=2)
    series = ask(capped, Question("median_delay", "stm", start, end, group="line"))
    ranking = rank(
        capped,
        Ranking(Question("median_delay", "stm", start, end), "line", service_class="all"),
    )
    ranked_by_id = {row["id"]: row for row in (*ranking["rows"], *ranking["excluded"])}
    cells_by_id = {cell["key"]["line"]: cell for cell in series["cells"]}
    assert set(cells_by_id) == set(ranked_by_id)
    for line_id, cell in cells_by_id.items():
        ranked = ranked_by_id[line_id]
        assert cell["evidence"]["counts"]["observed_trips"] == ranked["counts"]["observed_trips"]
        assert cell["evidence"]["counts"]["classified"] == ranked["counts"]["classified"]
        if "value" in ranked:
            assert cell["value"]["median_delay"] == ranked["value"]

    # Confirm all three percentile ranking kinds succeed under the production
    # 1024 MiB / 2 threads / no-spill DuckDB configuration.
    for kind in ("line", "stop", "departure"):
        ans = rank(capped, Ranking(Question("median_delay", "stm", start, end), kind))
        assert ans["ranked_count"] > 0
        assert ans["evidence"]["days_included"] == [
            str(start + timedelta(days=offset)) for offset in range(11) if offset not in {5, 6}
        ]


def test_non_line_rankings_skip_line_schedules(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    trips = _service("A", 20, (0,) * 8)
    store = _build_store(tmp_path / "v9", 9, {THURSDAY: trips})
    vehicle_store = _build_store(tmp_path / "vehicle", 10, {THURSDAY: trips[:1]})
    with vehicle_store.connect() as conn:
        _write_table(
            conn,
            vehicle_store,
            THURSDAY,
            TRIP_DAYS,
            "trip_id VARCHAR, route_id VARCHAR, vehicle_id VARCHAR, state VARCHAR, "
            "state_reason VARCHAR, route_has_live_data BOOLEAN, scheduled_start_utc TIMESTAMPTZ, "
            "last_capture_utc TIMESTAMPTZ, terminus_reached_at_utc TIMESTAMPTZ, "
            "terminus_vehicle_id VARCHAR",
            [],
        )
        _write_table(
            conn,
            vehicle_store,
            THURSDAY,
            VEHICLE_POSITIONS,
            "vehicle_id VARCHAR, readings BIGINT, trip_id VARCHAR, route_id VARCHAR, "
            "observed_at_utc TIMESTAMPTZ, captured_at_utc TIMESTAMPTZ, "
            "last_seen_at_utc TIMESTAMPTZ",
            [],
        )
    calls = 0
    original = __import__("transit_engine.ranking", fromlist=["_line_schedules"])._line_schedules

    def counted(*args: Any, **kwargs: Any) -> None:
        nonlocal calls
        calls += 1
        original(*args, **kwargs)

    monkeypatch.setattr("transit_engine.ranking._line_schedules", counted)
    skipped: tuple[tuple[Store, EntityKind, str], ...] = (
        (store, "segment", "median_time_lost"),
        (vehicle_store, "vehicle", "vehicle_reporting_gaps_per_100_hours"),
    )
    for target, kind, measure in skipped:
        ans = rank(target, Ranking(Question(measure, "stm", THURSDAY, THURSDAY), kind))
        assert ans["available_classes"] == []
    assert calls == 0
    scheduled: tuple[EntityKind, ...] = ("line", "stop", "departure")
    for kind in scheduled:
        before = calls
        rank(store, Ranking(Question("on_time", "stm", THURSDAY, THURSDAY), kind))
        assert calls > before


@pytest.mark.parametrize(
    ("route_types", "expected"),
    [({0}, "0:regular"), ({3}, "3:regular"), ({4}, "4:regular"), ({1501}, "1501:regular")],
)
def test_service_class_keeps_ferry_and_communal_taxi_route_types(
    route_types: set[int], expected: str
) -> None:
    # The web names each mode from this numeric key; extended types are never folded away.
    assert LineSchedule(route_types=route_types, trips=4).service_class == expected


def test_every_ranking_exclusion_reason_has_a_state_and_survives_single_reason_rollups(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import types
    from typing import Literal, TypeAliasType, Union, get_args, get_origin, get_type_hints

    def literal_values(hint: Any) -> set[str]:
        while isinstance(hint, TypeAliasType):
            hint = hint.__value__
        origin = get_origin(hint)
        if origin is Literal:
            return {value for value in get_args(hint) if isinstance(value, str)}
        if origin in (Union, types.UnionType):
            out: set[str] = set()
            for part in get_args(hint):
                out |= literal_values(part)
            return out
        return set()

    declared_reasons = literal_values(get_type_hints(ExcludedRow)["reason"])
    assert declared_reasons
    assert declared_reasons <= set(STATES), (
        f"ExcludedRow reasons missing from STATES: {sorted(declared_reasons - set(STATES))}"
    )
    for name in declared_reasons:
        label = STATES[name]
        assert label.en and label.fr
        assert " :" not in label.fr

    trips = _service("A", 4, (0, 0))
    store = _build_store(tmp_path, 6, {THURSDAY: trips})
    for reason in sorted(declared_reasons - {"measured"}):
        if reason == "low_coverage":
            def stub_evaluate(
                family: Any,
                selected: Any,
                totals: Any,
                window: Any,
                /,
                *,
                _reason: str = reason,
                **kwargs: Any,
            ) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
                return (
                    "measured",
                    {"total_vehicle_minutes_lost": 1.0},
                    {"counts": {}, "excluded": {}, "share_observed": 0.3, "low_coverage": True},
                    {"total_vehicle_minutes_lost": 24},
                )
        else:
            def stub_evaluate(
                family: Any,
                selected: Any,
                totals: Any,
                window: Any,
                /,
                *,
                _reason: str = reason,
                **kwargs: Any,
            ) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
                return (
                    _reason,
                    {"total_vehicle_minutes_lost": None},
                    {"counts": {}, "excluded": {}},
                    {"total_vehicle_minutes_lost": 0},
                )

        monkeypatch.setattr("transit_engine.ranking.evaluate", stub_evaluate)
        answer = _json(
            store, kind="line", measure="total_vehicle_minutes_lost", to=str(THURSDAY)
        )
        assert answer["rows"] == []
        assert answer["state"] == reason
        assert answer["state_text"] == STATES[reason]._asdict()
        assert violations(RankingAnswer, answer) == []
