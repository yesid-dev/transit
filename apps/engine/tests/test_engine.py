import asyncio
import csv
import io
import json
import sys
import threading
import types
from collections import Counter
from collections.abc import Callable
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from hashlib import sha256
from pathlib import Path
from threading import Event
from typing import Any, NamedTuple, Never, cast
from urllib.parse import parse_qs, urlencode, urlsplit

import duckdb
import pytest
from conftest import FakeStoreIO
from uvicorn._types import ASGIReceiveEvent, ASGISendEvent, HTTPScope

from transit_engine import timing
from transit_engine.cancellation import QueryAbandoned, track_connection
from transit_engine.clean_manifest import (
    ALERTS,
    FEED_POLLS,
    PREDICTION_SAMPLES,
    SCHEDULED_STOP_TIMES,
    SEGMENT_RUNS,
    SEGMENT_RUNS_VERSION,
    STOP_EVENTS,
    TRIP_DAYS,
    file_identities,
)
from transit_engine.lanes import QueryLane, QueryTiming, Ticket
from transit_engine.measures import (
    MIN_CLASSIFIED_STOP_EVENTS,
    MIN_SERVICE_DELIVERED_TRIPS,
    Question,
    ask,
    methods,
)
from transit_engine.partials import PartialKey, PartialResults
from transit_engine.question_catalogue import ENGINE_QUESTIONS, is_heavy
from transit_engine.ranking import Ranking, rank
from transit_engine.server import Engine
from transit_engine.store import Store

THURSDAY = date(2026, 11, 19)
FRIDAY = date(2026, 11, 20)
SATURDAY = date(2026, 11, 21)
SUNDAY = date(2026, 11, 22)
FALL_BACK = date(2026, 11, 1)
V4_EXTRA_FILES = (SCHEDULED_STOP_TIMES, "vehicle_positions.parquet", "feed_polls.parquet")


class StopTiming(NamedTuple):
    stop_id: str
    arrival: int | None
    departure: int | None
    event: str = "arrival"
    basis: str = "trip_update_reported"


class Trip(NamedTuple):
    id: str
    line: str
    direction: int | None
    state: str
    reason: str | None
    live: bool
    delays: tuple[int | None, ...]
    offset_minutes: int = 0
    duration_minutes: int = 0
    notice_seconds: int | None = None
    route_type: int = 3
    basis: str = "trip_update_reported"
    stop_times: tuple[StopTiming, ...] = ()
    captured: bool = False
    stop_ids: tuple[str, ...] = ()
    wheelchair: int | None = None
    stop_wheelchair: tuple[int | None, int | None] | None = None


class Poll(NamedTuple):
    feed: str
    offset_seconds: int
    result: str = "ok"
    publication_age: int = 0


TRIPS = (
    Trip("observed", "A", 0, "ran", None, True, (-61, -60, 300, 301) * 8 + (None,)),
    Trip("reverse", "A", 1, "ran", None, True, (28,) * 4),
    Trip("another_line", "B", 0, "ran", None, True, (901,) * 32),
    Trip("cancelled", "A", 0, "cancelled", None, True, (5,)),
    Trip("unconfirmed", "U", 0, "unconfirmed", None, True, (None,)),
    Trip("no_live", "N", 0, "not_measured", "route_without_live_data", False, (None,) * 3),
    Trip("gap", "G", 0, "not_measured", "capture_gap", True, (None,) * 2),
    Trip("added", "A", 0, "added", None, True, (None,)),
    Trip("missing", "A", 0, "missing", None, True, (None,)),
)


@pytest.fixture
def store(tmp_path: Path) -> Store:
    return _build_store(tmp_path, cleaning_version=3)


def _build_store(
    tmp_path: Path,
    cleaning_version: int,
    trips_by_day: dict[date, tuple[Trip, ...]] | None = None,
    polls_by_day: dict[date, tuple[Poll, ...]] | None = None,
    *,
    city: str = "stm",
) -> Store:
    version = str(cleaning_version)
    wheelchair_trip = ", wheelchair_accessible INTEGER" if cleaning_version >= 8 else ""
    wheelchair_schedule = ", wheelchair_boarding INTEGER" if cleaning_version >= 8 else ""
    with duckdb.connect() as conn:
        conn.execute(
            f"""
            CREATE TABLE trips (
                provider VARCHAR, service_date DATE, cleaning_version VARCHAR, trip_id VARCHAR,
                route_id VARCHAR, direction_id INTEGER, state VARCHAR, state_reason VARCHAR,
                route_has_live_data BOOLEAN, scheduled_start_utc TIMESTAMPTZ,
                cancellation_notice_utc TIMESTAMPTZ, route_type INTEGER,
                first_capture_utc TIMESTAMPTZ{wheelchair_trip}
            );
            CREATE TABLE stops (
                provider VARCHAR, service_date DATE, cleaning_version VARCHAR, trip_id VARCHAR,
                stop_id VARCHAR, stop_sequence BIGINT, delay_seconds BIGINT,
                scheduled_arrival_utc TIMESTAMPTZ, scheduled_departure_utc TIMESTAMPTZ,
                observed_at_utc TIMESTAMPTZ, basis VARCHAR, observed_event VARCHAR
            );
            CREATE TABLE schedule (
                provider VARCHAR, service_date DATE, cleaning_version VARCHAR, trip_id VARCHAR,
                route_id VARCHAR, direction_id INTEGER, stop_id VARCHAR,
                scheduled_arrival_utc TIMESTAMPTZ, scheduled_departure_utc TIMESTAMPTZ,
                stop_sequence BIGINT, scheduled_arrival_seconds BIGINT,
                scheduled_departure_seconds BIGINT{wheelchair_schedule}
            );
            CREATE TABLE polls (
                provider VARCHAR, service_date DATE, cleaning_version VARCHAR,
                feed VARCHAR, captured_at_utc TIMESTAMPTZ, result VARCHAR,
                feed_timestamp_utc TIMESTAMPTZ, entity_count BIGINT, attempt_id VARCHAR
            );
            """
        )
        for day, trips in (
            trips_by_day or dict.fromkeys((FALL_BACK, THURSDAY, SATURDAY, SUNDAY), TRIPS)
        ).items():
            directory = tmp_path / city / str(day) / f"v{version}"
            directory.mkdir(parents=True)
            start = (
                datetime(2026, 11, 2, 6, 15, tzinfo=UTC)
                if day == FALL_BACK
                else datetime(day.year, day.month, day.day, 12, tzinfo=UTC)
            )
            states: Counter[str] = Counter()
            bases: Counter[str] = Counter()
            polls = (polls_by_day or {}).get(day, ())
            for index, poll in enumerate(polls):
                captured = start + timedelta(seconds=poll.offset_seconds)
                conn.execute(
                    "INSERT INTO polls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [
                        city,
                        day,
                        version,
                        poll.feed,
                        captured,
                        poll.result,
                        captured - timedelta(seconds=poll.publication_age),
                        1,
                        str(index),
                    ],
                )
            for trip in trips:
                identity = (city, day, version, trip.id)
                start_at = start + timedelta(minutes=trip.offset_minutes)
                notice = (
                    start_at + timedelta(seconds=trip.notice_seconds)
                    if trip.notice_seconds is not None
                    else None
                )
                scheduled = start_at if trip.state != "added" else None
                if scheduled is not None and cleaning_version >= 4:
                    first = (
                        25 * 3600 + 15 * 60 if day == FALL_BACK else 7 * 3600
                    ) + trip.offset_minutes * 60
                    last = first + trip.duration_minutes * 60
                    boarding = trip.stop_wheelchair or (None, None)
                    schedule_rows: list[tuple[object, ...]] = [
                        (
                            *identity,
                            trip.line,
                            trip.direction,
                            "first",
                            start_at - timedelta(minutes=1),
                            start_at,
                            1,
                            first - 60,
                            first,
                        ),
                        (
                            *identity,
                            trip.line,
                            trip.direction,
                            "other",
                            start_at + timedelta(minutes=trip.duration_minutes),
                            start_at + timedelta(minutes=trip.duration_minutes + 1),
                            2,
                            last,
                            last + 60,
                        ),
                    ]
                    if cleaning_version >= 8:
                        schedule_rows = [
                            (*schedule_rows[0], boarding[0]),
                            (*schedule_rows[1], boarding[1]),
                        ]
                    conn.executemany(
                        f"INSERT INTO schedule VALUES ({', '.join('?' for _ in schedule_rows[0])})",
                        schedule_rows,
                    )
                trip_values: list[object] = [
                    *identity,
                    trip.line,
                    trip.direction,
                    trip.state,
                    trip.reason,
                    trip.live,
                    scheduled,
                    notice,
                    trip.route_type,
                    start_at if trip.captured else None,
                ]
                if cleaning_version >= 8:
                    trip_values.append(trip.wheelchair)
                conn.execute(
                    f"INSERT INTO trips VALUES ({', '.join('?' for _ in trip_values)})",
                    trip_values,
                )
                states[trip.state] += 1
                stops = []
                for seq, delay in enumerate(trip.delays, 1):
                    if day == SATURDAY:
                        delay = None
                    elif day == SUNDAY and delay is not None:
                        delay += 10  # A different distribution from Thursday.
                    stop = (
                        trip.stop_ids[seq - 1]
                        if trip.stop_ids
                        else ("first" if seq == 1 else "other")
                    )
                    arrival = scheduled if delay is not None or seq != 33 else None
                    departure = None
                    event, basis, reference = "arrival", trip.basis, start_at
                    if trip.stop_times:
                        timing = trip.stop_times[seq - 1]
                        stop, event, basis = timing.stop_id, timing.event, timing.basis
                        arrival = (
                            start_at + timedelta(seconds=timing.arrival)
                            if timing.arrival is not None
                            else None
                        )
                        departure = (
                            start_at + timedelta(seconds=timing.departure)
                            if timing.departure is not None
                            else None
                        )
                        reference = (departure if event == "departure" else arrival) or start_at
                    observed = reference + timedelta(seconds=delay) if delay is not None else None
                    basis = "not_observed" if delay is None else basis
                    stops.append(
                        (
                            *identity,
                            stop,
                            seq * 10 if trip.stop_times else seq,
                            delay,
                            arrival,
                            departure,
                            observed,
                            basis,
                            event if observed else None,
                        )
                    )
                    bases[basis] += 1
                conn.executemany(
                    "INSERT INTO stops VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", stops
                )
            files = {}
            for table, name, counts in (
                ("stops", STOP_EVENTS, bases),
                ("trips", TRIP_DAYS, states),
            ):
                source = f"SELECT * FROM {table}"
                if table == "stops" and cleaning_version >= 9:
                    source = """
                        SELECT s.*, t.route_id, t.direction_id, t.route_has_live_data,
                            CASE WHEN t.scheduled_start_utc IS NULL THEN 'added'
                                WHEN t.state = 'cancelled' THEN 'cancelled'
                                WHEN NOT t.route_has_live_data THEN 'route_without_live_data'
                                WHEN t.state_reason = 'capture_gap' THEN 'capture_gap'
                            END AS trip_exclusion_reason,
                            (epoch(t.scheduled_start_utc) - epoch(timezone('America/Toronto',
                                s.service_date + INTERVAL '12 hours')) + 43200)::BIGINT
                                AS scheduled_start_seconds,
                            hour(timezone('America/Toronto', coalesce(
                                s.scheduled_departure_utc, s.scheduled_arrival_utc)))::SMALLINT
                                AS scheduled_local_hour,
                            isodow(s.service_date)::SMALLINT AS service_weekday
                        FROM stops s JOIN trips t USING (service_date, trip_id)
                    """
                conn.execute(f"COPY ({source}) TO ? (FORMAT PARQUET)", [str(directory / name)])
                conn.execute(f"DELETE FROM {table}")
                payload = (directory / name).read_bytes()
                files[name] = {
                    "rows": sum(counts.values()),
                    "sha256": sha256(payload).hexdigest(),
                    "byte_size": len(payload),
                }
            if cleaning_version >= 4:
                extra_files = (*V4_EXTRA_FILES, ALERTS) if cleaning_version >= 5 else V4_EXTRA_FILES
                if cleaning_version >= 7:
                    extra_files = (*extra_files, PREDICTION_SAMPLES)
                if cleaning_version >= SEGMENT_RUNS_VERSION:
                    extra_files = (*extra_files, SEGMENT_RUNS)
                for name in extra_files:
                    path = directory / name
                    source = "SELECT * FROM trips WHERE FALSE"
                    rows = 0
                    if name == SCHEDULED_STOP_TIMES:
                        source = "SELECT * FROM schedule"
                        rows = 2 * (len(trips) - states["added"])
                    elif name == FEED_POLLS:
                        source = "SELECT * FROM polls"
                        rows = len(polls)
                    conn.execute(
                        f"COPY ({source}) TO ? (FORMAT PARQUET)",
                        [str(path)],
                    )
                    payload = path.read_bytes()
                    files[name] = {
                        "rows": rows,
                        "sha256": sha256(payload).hexdigest(),
                        "byte_size": len(payload),
                    }
                conn.execute("DELETE FROM schedule")
                conn.execute("DELETE FROM polls")
            (directory / "manifest.json").write_text(
                json.dumps(
                    {
                        "provider": city,
                        "service_date": str(day),
                        "cleaning_version": version,
                        "schedule_sha256": "a" * 64,
                        "built_at_utc": f"{day}T00:00:00+00:00",
                        "builder_git_commit": None,
                        "files": files,
                        "row_counts_by_state": states,
                        "row_counts_by_basis": bases,
                    }
                ),
                encoding="utf-8",
            )
    return Store(tmp_path.as_posix(), cleaning_version=cleaning_version)


def test_store_reads_v12_by_default_and_accepts_v3_override(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _build_store(tmp_path, cleaning_version=12)
    monkeypatch.setenv("ENGINE_CLEAN_ROOT", str(tmp_path))
    monkeypatch.delenv("ENGINE_CLEANING_VERSION", raising=False)
    store = Store.from_env()
    assert Store(tmp_path.as_posix()).cleaning_version == store.cleaning_version == 12
    assert query(store)["evidence"]["cleaning_versions"] == [12]
    monkeypatch.setenv("ENGINE_CLEANING_VERSION", "3")
    assert Store.from_env().cleaning_version == 3


def query(store: Store, **kwargs: Any) -> dict[str, Any]:
    parameters = {"measure": "punctuality", "city": "stm", "start": THURSDAY, "end": THURSDAY}
    return ask(store, Question(**{**parameters, **kwargs}))


DELIVERY_WEEKDAYS = tuple(
    day
    for offset in range(31)
    if (day := THURSDAY + timedelta(days=offset)) != FRIDAY and day.weekday() < 5
)[:20]
DELIVERY_DAYS = (*DELIVERY_WEEKDAYS, date(2026, 12, 19))


@pytest.fixture
def delivery(tmp_path: Path) -> tuple[Store, dict[date, tuple[Trip, ...]]]:
    trips_by_day: dict[date, tuple[Trip, ...]] = {}
    for index, day in enumerate(DELIVERY_DAYS):
        trips_by_day[day] = (
            Trip(
                "first", "A", 0, "missing" if index == 1 else "ran", None, True, (None, None), 0, 30
            ),
            Trip(
                "mid",
                "A",
                0,
                "cancelled" if index == 2 else "unconfirmed",
                None,
                True,
                (None, None),
                60,
                45,
                -1800 if index == 2 else None,
            ),
            Trip("reverse", "A", 1, "ran", None, True, (0, None), 120, 15, -480),
            Trip(
                "end",
                "A",
                0,
                "cancelled" if index == 0 else "ran",
                None,
                True,
                (None, None),
                1095,
                90,
                30 if index == 0 else None,
            ),
            Trip("gap", "A", 0, "not_measured", "capture_gap", True, (None, None), 90, 120),
            Trip(
                "no_live",
                "N",
                0,
                "not_measured",
                "route_without_live_data",
                False,
                (None, None),
                0,
                60,
            ),
            Trip("added", "A", 0, "added", None, True, (None,)),
        )
        if index == 0:
            # Two trips with unknown outcomes tie the day's scheduled boundaries.
            trips_by_day[day] += (
                Trip("first_tie", "A", 0, "unconfirmed", None, True, (None, None), 0, 60),
                Trip("last_tie", "A", 0, "unconfirmed", None, True, (None, None), 1095, 60),
            )
    return _build_store(tmp_path, 5, trips_by_day), trips_by_day


def test_service_delivered_matches_python_across_batches(
    delivery: tuple[Store, dict[date, tuple[Trip, ...]]], monkeypatch: pytest.MonkeyPatch
) -> None:
    store, trips_by_day = delivery
    monkeypatch.setattr("transit_engine.measures.window.DAYS_PER_QUERY_BATCH", 7)
    answer = query(store, measure="service_delivered", end=DELIVERY_DAYS[-1], line="A")
    evidence = answer["evidence"]
    assert answer["state"] == "measured"
    assert evidence["cleaning_versions"] == [5]
    assert str(FRIDAY) in evidence["days_not_measured"]
    assert evidence["days_included"] == list(map(str, DELIVERY_DAYS))
    assert answer["coverage_note"]["en"] == "Only measured days are included."
    line = [trip for trips in trips_by_day.values() for trip in trips if trip.line == "A"]
    scheduled = [trip for trip in line if trip.state != "added"]
    eligible = [trip for trip in scheduled if trip.state in {"ran", "cancelled", "missing"}]
    ran = [trip for trip in eligible if trip.state == "ran"]
    counts = evidence["counts"]
    assert (
        counts["scheduled"]
        == len(scheduled)
        == sum(
            counts[state]
            for state in ("ran", "cancelled", "missing", "unconfirmed", "not_measured")
        )
    )
    assert counts["eligible"] == len(eligible)
    assert evidence["excluded"] == {
        "added": len(DELIVERY_DAYS),
        "route_without_live_data": 0,
        "capture_gap": len(DELIVERY_DAYS),
        "unconfirmed": 22,
    }
    assert counts["unconfirmed"] == 22
    assert evidence["share_unconfirmed"] == 22 / len(scheduled)
    expected = Counter(trip.state for trip in eligible)
    for measure, state in (
        ("trips_run", "ran"),
        ("missing_trips", "missing"),
        ("cancelled_trips", "cancelled"),
    ):
        assert counts[state] == expected[state]
        assert answer["value"][measure] == expected[state] / len(eligible)
    assert counts["cancellation_notices"] == 2
    assert counts["cancellations_announced_after_departure"] == 1
    assert evidence["median_cancellation_lead_seconds"] is None
    assert evidence["cancellation_lead_state"] == "too_few_to_judge"
    late_day = query(store, measure="cancelled_trips")["evidence"]
    assert late_day["median_cancellation_lead_seconds"] is None
    assert late_day["counts"]["cancellations_announced_after_departure"] == 1
    expected_scheduled = sum(trip.duration_minutes for trip in eligible)
    expected_ran = sum(trip.duration_minutes for trip in ran)
    assert counts["scheduled_hours"] == expected_scheduled / 60
    assert counts["ran_hours"] == expected_ran / 60
    assert answer["value"]["service_hours"] == expected_ran / expected_scheduled

    network = query(store, measure="service_delivered", end=DELIVERY_DAYS[-1])
    assert network["value"] == answer["value"]
    assert network["evidence"]["counts"]["scheduled"] == len(scheduled) + len(DELIVERY_DAYS)
    assert network["evidence"]["excluded"]["route_without_live_data"] == len(DELIVERY_DAYS)


def test_service_delivered_boundaries_and_trip_cuts(
    delivery: tuple[Store, dict[date, tuple[Trip, ...]]],
) -> None:
    store, _ = delivery
    weekday = {"line": "A", "day_type": "weekday", "end": DELIVERY_DAYS[-1]}
    answer = query(store, measure="service_delivered", **weekday)
    assert answer["value"]["first_trip"] == answer["value"]["last_trip"] == 19 / 20
    assert answer["evidence"]["days_included"] == list(map(str, DELIVERY_WEEKDAYS))
    edges = answer["evidence"]["boundary_departures"]
    assert len(edges) == 40
    assert edges[:2] == [
        {
            "measure": measure,
            "service_date": str(THURSDAY),
            "scheduled_departure": departure,
            "scheduled": 2,
            "eligible": 1,
            "ran": ran,
            "unconfirmed": 1,
            "route_without_live_data": 0,
            "capture_gap": 0,
        }
        for measure, departure, ran in (("first_trip", "07:00:00", 1), ("last_trip", "25:15:00", 0))
    ]
    only_departure = query(
        store, measure="trips_run", direction=0, departure="25:15:00", hour=1, **weekday
    )
    assert only_departure["value"]["trips_run"] == 19 / 20
    assert only_departure["evidence"]["counts"]["eligible"] == MIN_SERVICE_DELIVERED_TRIPS == 20
    assert only_departure["evidence"]["counts"]["scheduled"] == 21
    below_floor = query(
        store, measure="first_trip", line="A", day_type="weekday", end=DELIVERY_WEEKDAYS[-2]
    )
    assert below_floor["state"] == "too_few_to_judge"
    assert below_floor["value"] == {"first_trip": None}
    daily = query(store, measure="service_delivered", group="day", **weekday)
    assert daily["cells"][0]["evidence"]["measure_states"]["first_trip"] == "not_measured"
    assert daily["cells"][0]["evidence"]["boundary_departures"] == edges[:2]
    hourly = query(store, measure="last_trip", group="hour", **weekday)
    assert hourly["cells"][1]["value"]["last_trip"] == 19 / 20
    assert hourly["cells"][7]["value"]["last_trip"] is None
    assert query(store, measure="trips_run", line="N")["state"] == "no_live_data"
    assert (
        query(store, measure="trips_run", line="A", hour=8, direction=0, departure="08:30:00")[
            "state"
        ]
        == "not_measured"
    )
    assert query(store, measure="trips_run", line="U")["state"] == "unknown"


def test_stop_service_delivery_matches_daily_and_cached_trip_counts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def trip(
        index: int, state: str = "ran", *, stop: str = "loop",
        reason: str | None = None, minute: int = 0,
    ) -> Trip:
        delays = (0, 0) if state in {"ran", "added"} else (None, None)
        return Trip(
            str(index), "A", 0, state, reason, reason != "route_without_live_data",
            delays, offset_minutes=minute, stop_ids=(stop, stop),
        )

    store = _build_store(tmp_path, 5, {
        THURSDAY: (
            trip(0)._replace(delays=(None, None, 0), stop_ids=("loop", "loop", "junction")),
            *(trip(i) for i in range(1, 24)),
            trip(24, "cancelled"), trip(25, "cancelled"), trip(26, "missing"),
            trip(27, "unconfirmed"), trip(28, "not_measured", reason="capture_gap"),
            trip(29, "not_measured", reason="route_without_live_data"), trip(30, "added"),
            trip(31, stop="other"),
        ),
        FRIDAY: (
            trip(0, stop="other"), trip(1, minute=19 * 60), trip(2, "cancelled"),
            trip(3, "missing"), trip(4, "unconfirmed"),
        ),
    })
    question = Question("service_delivered", "stm", THURSDAY, SATURDAY, stop="loop")
    answer = ask(store, question)
    evidence = answer["evidence"]
    expected = dict(scheduled=34, ran=25, cancelled=3, missing=2, unconfirmed=2, not_measured=2)
    assert {key: evidence["counts"][key] for key in expected} == expected
    assert evidence["counts"]["eligible"] == 30
    assert evidence["excluded"] == {
        "added": 1, "route_without_live_data": 1, "capture_gap": 1, "unconfirmed": 2,
    }
    assert answer["value"]["trips_run"] == 25 / 30
    day_question = replace(question, group="day")
    daily = ask(store, day_question)
    assert [cell["state"] for cell in daily["cells"]] == [
        "measured", "too_few_to_judge", "not_measured",
    ]
    assert [cell["evidence"]["counts"]["scheduled"] for cell in daily["cells"]] == [30, 4, None]
    for key, total in expected.items():
        assert sum(cell["evidence"]["counts"][key] for cell in daily["cells"][:2]) == total

    cache = PartialResults()
    cached_store = replace(store, partial_results=cache)
    read_or_compute = cache.read_or_compute
    misses = 0

    def track[T](key: PartialKey, compute: Callable[[], T]) -> T:
        def count_miss() -> T:
            nonlocal misses
            misses += 1
            return compute()

        return read_or_compute(key, count_miss)

    monkeypatch.setattr(cache, "read_or_compute", track)
    for selection, reference in ((question, answer), (day_question, daily)):
        for result in (ask(cached_store, selection), ask(cached_store, selection)):
            result["evidence"].pop("query_ms")
            reference["evidence"].pop("query_ms", None)
            assert result == reference
    assert misses == 4
    other = ask(cached_store, replace(question, stop="other"))
    assert misses == 6
    network = ask(store, replace(question, stop=None))
    for key, total in expected.items():
        assert total + other["evidence"]["counts"][key] == network["evidence"]["counts"][key]


@pytest.mark.parametrize("damage", ["missing", "wrong_size"])
def test_service_hours_checks_the_schedule_file(
    delivery: tuple[Store, dict[date, tuple[Trip, ...]]], damage: str
) -> None:
    store, _ = delivery
    path = Path(store.root) / "stm" / str(THURSDAY) / "v5" / SCHEDULED_STOP_TIMES
    if damage == "missing":
        path.unlink()
    else:
        path.write_bytes(path.read_bytes()[:-1])
    answer = query(store, measure="service_hours")
    assert answer["state"] == "not_measured"
    assert answer["evidence"]["days_not_measured"] == [str(THURSDAY)]
    assert query(store, measure="trips_run", end=DELIVERY_DAYS[-1])["state"] == "measured"


def test_service_delivered_trip_queries_use_v3(store: Store) -> None:
    answer = query(store, measure="missing_trips", start=FALL_BACK, end=SUNDAY)
    assert answer["state"] == "measured"
    assert answer["value"] == {"missing_trips": 4 / 20}
    assert answer["evidence"]["cleaning_versions"] == [3]
    assert answer["evidence"]["counts"]["scheduled_hours"] is None
    stop = query(store, measure="missing_trips", start=FALL_BACK, end=SUNDAY, stop="first")
    assert stop["value"] == answer["value"]
    unknown = query(store, measure="trips_run", line="U")
    assert unknown["state"] == "not_measured"
    assert unknown["value"] == {"trips_run": None}
    assert unknown["evidence"]["share_unconfirmed"] == 1


def test_v4_manifest_requires_all_five_file_entries(store: Store) -> None:
    directory = Path(store.root) / "stm" / THURSDAY.isoformat() / "v3"
    manifest = json.loads((directory / "manifest.json").read_bytes())
    manifest["cleaning_version"] = "4"
    files = manifest["files"]
    for name in V4_EXTRA_FILES:
        files[name] = {"rows": 0, "byte_size": 128, "sha256": "a" * 64}

    def validate() -> dict[str, tuple[str, int]] | None:
        return file_identities(json.dumps(manifest).encode(), "stm", THURSDAY.isoformat(), "4")

    assert validate() == {
        name: (entry["sha256"], entry["byte_size"]) for name, entry in files.items()
    }
    entry = files.pop("feed_polls.parquet")
    assert validate() is None
    files["feed_polls.parquet"] = {**entry, "rows": -1}
    assert validate() is None


def test_v5_requires_an_alert_receipt_or_not_tracked(tmp_path: Path) -> None:
    store = _build_store(tmp_path, cleaning_version=5)
    directory = tmp_path / "stm" / THURSDAY.isoformat() / "v5"
    marker = directory / "manifest.json"
    manifest = json.loads(marker.read_bytes())

    with store.connect() as conn:
        assert store.verify(conn, "stm", THURSDAY)
        (directory / ALERTS).unlink()
        assert store.query_day(conn, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS)).files is None
        assert query(store, measure="service_hours")["state"] == "not_measured"
        manifest["alerts"] = "not_tracked"
        marker.write_text(json.dumps(manifest), encoding="utf-8")
        # Conflicting receipt and status.
        assert store.query_day(conn, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS)).files is None
        del manifest["files"][ALERTS]
        marker.write_text(json.dumps(manifest), encoding="utf-8")
        assert store.verify(conn, "stm", THURSDAY)
        assert query(store, measure="service_hours")["evidence"]["days_included"] == [str(THURSDAY)]
        del manifest["alerts"]
        marker.write_text(json.dumps(manifest), encoding="utf-8")
        assert store.query_day(conn, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS)).files is None


def test_v14_manifest_and_store_round_trip(tmp_path: Path) -> None:
    store = _build_store(tmp_path, cleaning_version=14)
    directory = tmp_path / "stm" / THURSDAY.isoformat() / "v14"
    manifest_bytes = (directory / "manifest.json").read_bytes()
    identities = file_identities(manifest_bytes, "stm", THURSDAY.isoformat(), "14")
    assert identities is not None
    assert set(identities) == {
        STOP_EVENTS,
        TRIP_DAYS,
        ALERTS,
        *V4_EXTRA_FILES,
        PREDICTION_SAMPLES,
        SEGMENT_RUNS,
    }
    answer = query(store, measure="missing_trips", start=FALL_BACK, end=SUNDAY)
    assert answer["state"] == "measured"
    assert answer["evidence"]["cleaning_versions"] == [14]


@pytest.mark.parametrize("cleaning_version", [3, 4, 5, 7, 8])
def test_bands_use_exact_thresholds(tmp_path: Path, cleaning_version: int) -> None:
    store = _build_store(tmp_path, cleaning_version)
    result = query(store, line="A", direction=0)
    evidence = result["evidence"]
    assert result["state"] == "measured"
    assert evidence["counts"] == {
        "scheduled": 34,
        "classified": 32,
        "early": 8,
        "on_time": 16,
        "late": 8,
        "vehicle_stopped": 0,
        "vehicle_nearby": 0,
        "trip_update_reported": 32,
        "trip_update_passed": 0,
    }
    assert [result["value"][key] for key in ("early", "on_time", "late")] == [0.25, 0.5, 0.25]
    assert evidence["excluded"] == {
        "added": 1,
        "cancelled": 1,
        "route_without_live_data": 0,
        "capture_gap": 0,
        "unclassified": 2,
    }
    assert evidence["cleaning_versions"] == [cleaning_version]
    assert evidence["query_ms"] >= 0


def test_multi_day_line_agrees_with_independent_recomputation(
    store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("transit_engine.measures.window.DAYS_PER_QUERY_BATCH", 2)
    answer = query(store, measure="punctuality", line="A", end=SUNDAY)
    evidence = answer["evidence"]
    assert evidence["days_measured"] == list(map(str, (THURSDAY, SATURDAY, SUNDAY)))
    assert evidence["days_not_measured"] == [str(FRIDAY)]
    assert evidence["days_excluded_low_coverage"] == [str(SATURDAY)]
    assert evidence["days_included"] == list(map(str, (THURSDAY, SUNDAY)))
    assert answer["coverage_note"] == {
        "en": "Only measured days are included.",
        "fr": "Seuls les jours mesurés sont inclus.",
    }
    scheduled: list[int | None] = []
    for day in (THURSDAY, SUNDAY):
        for trip in TRIPS:
            if trip.line != "A" or trip.state in {"cancelled", "added"}:
                continue
            for delay in trip.delays:
                if delay is None:
                    scheduled.append(None)
                else:
                    scheduled.append(delay + (10 if day == SUNDAY else 0))
    observed = sorted(delay for delay in scheduled if delay is not None)
    bands = Counter(
        "early" if delay < -60 else "late" if delay > 300 else "on_time" for delay in observed
    )
    assert evidence["counts"] == {
        "scheduled": len(scheduled), "classified": len(observed), **bands,
        "vehicle_stopped": 0, "vehicle_nearby": 0,
        "trip_update_reported": len(observed), "trip_update_passed": 0,
    }
    assert sum(bands.values()) == len(observed) <= len(scheduled)
    assert evidence["share_observed"] == len(observed) / len(scheduled)
    for band, count in bands.items():
        assert answer["value"][band] == count / len(observed)
    assert answer["value"]["median_delay"] == 29.5
    # Exact continuous percentiles are computed independently on the small fixture.
    for key, fraction in (("median_delay", 0.5), ("p90_delay", 0.9)):
        rank = (len(observed) - 1) * fraction
        lo = int(rank)
        exact = observed[lo] + (observed[lo + 1] - observed[lo]) * (rank - lo)
        assert abs(exact - answer["value"][key]) <= 7


def test_stop_departure_hour_and_day_type_cuts(store: Store) -> None:
    assert query(store, line="A", stop="other")["evidence"]["counts"]["classified"] == 34
    assert query(store, line="A", stop="first")["evidence"]["counts"]["classified"] == 2
    result = query(
        store,
        start=FALL_BACK,
        end=FALL_BACK,
        line="A",
        direction=0,
        departure="25:15:00",
        hour=1,
        day_type="sunday",
    )
    assert result["evidence"]["counts"]["classified"] == 32
    assert (
        query(store, start=FALL_BACK, end=FALL_BACK, line="A", direction=0, departure="01:15:00")[
            "state"
        ]
        == "unknown"
    )
    for day_type, count in (("weekday", 36), ("saturday", 0), ("sunday", 36)):
        assert (
            query(store, line="A", end=SUNDAY, day_type=day_type)["evidence"]["counts"][
                "classified"
            ]
            == count
        )
    missing_weekday = query(store, start=FRIDAY, end=SUNDAY, day_type="weekday")
    assert missing_weekday["state"] == "not_measured"
    assert missing_weekday["evidence"]["days_included"] == []


def test_gaps_and_real_zero_have_distinct_meanings(store: Store) -> None:
    no_days = query(store, start=FRIDAY, end=FRIDAY)
    assert no_days["evidence"]["counts"]["scheduled"] is None
    assert no_days["evidence"]["cleaning_versions"] == []
    too_few = query(store, line="A", direction=1)
    assert 0 < too_few["evidence"]["counts"]["classified"] < MIN_CLASSIFIED_STOP_EVENTS
    for result, state in (
        (no_days, "not_measured"),
        (query(store, line="G"), "not_measured"),
        (query(store, line="N"), "no_live_data"),
        (query(store, line="U"), "not_measured"),
        (query(store, line="absent"), "unknown"),
        (too_few, "too_few_to_judge"),
    ):
        assert result["state"] == state
        assert result["state_text"]["en"] and result["state_text"]["fr"]
        assert set(result["value"].values()) == {None}
    network = query(store)["evidence"]
    assert network["excluded"]["route_without_live_data"] == 3
    assert network["excluded"]["capture_gap"] == 2
    assert network["counts"]["scheduled"] == 34 + 4 + 32 + 1 + 2
    assert network["share_observed"] == (32 + 4 + 32) / 73
    assert query(store, measure="on_time", line="B")["value"] == {"on_time": 0}


@pytest.mark.parametrize("damage", ["no_manifest", "invalid_json", "wrong_day", "missing", "size"])
def test_incomplete_clean_day_is_not_measured(store: Store, damage: str) -> None:
    directory = Path(store.root) / "stm" / str(THURSDAY) / "v3"
    marker = directory / "manifest.json"
    if damage == "no_manifest":
        marker.unlink()
    elif damage == "invalid_json":
        marker.write_bytes(b"{")
    elif damage == "wrong_day":
        value = json.loads(marker.read_bytes())
        value["service_date"] = "2026-11-17"
        marker.write_text(json.dumps(value), encoding="utf-8")
    elif damage == "missing":
        (directory / TRIP_DAYS).unlink()
    else:
        path = directory / STOP_EVENTS
        path.write_bytes(path.read_bytes()[:-1])
    result = query(store)
    assert result["state"] == "not_measured"
    assert result["evidence"]["days_not_measured"] == [str(THURSDAY)]
    assert result["evidence"]["days_measured"] == []
    assert result["evidence"]["counts"]["classified"] is None
    (cell,) = query(store, group="day")["cells"]
    assert cell["state"] == "not_measured"
    assert cell["evidence"]["counts"]["classified"] is None


@pytest.mark.parametrize("reason", ["no_raw_captures", "no_schedule_edition"])
def test_unmeasured_receipt_settles_day(tmp_path: Path, reason: str) -> None:
    store = Store(tmp_path.as_posix(), cleaning_version=8)
    directory = tmp_path / "stm" / str(THURSDAY) / "v8"
    directory.mkdir(parents=True)
    (directory / "manifest.json").write_text(
        json.dumps(
            {
                "status": reason,
                "provider": "stm",
                "service_date": str(THURSDAY),
                "cleaning_version": "8",
                "built_at_utc": f"{THURSDAY}T00:00:00+00:00",
                "builder_git_commit": None,
            }
        ),
        encoding="utf-8",
    )
    for measure in ("punctuality", "accessibility", "open_data_scorecard"):
        result = query(store, measure=measure, end=FRIDAY)
        assert result["state"] == "not_measured"
        assert result["evidence"]["days_not_measured"] == [str(THURSDAY), str(FRIDAY)]
        assert result["evidence"]["days_not_measured_reasons"] == {str(THURSDAY): reason}
        assert result["evidence"]["days_pending"] == [str(FRIDAY)]
        assert result["evidence"]["days_measured"] == []
    assert query(store)["evidence"]["counts"]["classified"] is None


def test_blob_discovery_checks_both_files(store: Store) -> None:
    # Exercise httpfs's glob/read_blob query path against local files.
    remote = Store(store.root, store.cleaning_version, s3_endpoint="example.invalid")
    with store.connect() as conn:
        assert remote.query_day(conn, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS)).files is not None
        path = Path(store.root) / "stm" / str(THURSDAY) / "v3" / TRIP_DAYS
        path.write_bytes(path.read_bytes()[:-1])
        assert remote.query_day(conn, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS)).files is None


@pytest.mark.parametrize("remote", [False, True])
def test_explicit_audit_detects_same_size_corruption(store: Store, remote: bool) -> None:
    target = (
        Store(store.root, store.cleaning_version, s3_endpoint="example.invalid")
        if remote
        else store
    )
    with store.connect() as conn:
        assert target.verify(conn, "stm", THURSDAY)
        path = Path(store.root) / "stm" / str(THURSDAY) / "v3" / STOP_EVENTS
        path.write_bytes(b"XXXX" + path.read_bytes()[4:])
        assert target.query_day(conn, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS)).files is not None
        assert not target.verify(conn, "stm", THURSDAY)


async def http(
    app: Engine,
    path: str,
    query_string: str = "",
    *,
    authorization: tuple[bytes, ...] = (),
    headers: tuple[tuple[bytes, bytes], ...] = (),
) -> tuple[int, dict[bytes, bytes], bytes]:
    scope = cast(
        HTTPScope,
        {
            "type": "http",
            "method": "GET",
            "path": path,
            "query_string": query_string.encode(),
            "headers": [*headers, *((b"authorization", value) for value in authorization)],
        },
    )
    messages: list[ASGISendEvent] = []

    async def receive() -> Never:
        await asyncio.Event().wait()
        raise AssertionError("the test client does not disconnect")

    async def send(message: ASGISendEvent) -> None:
        messages.append(message)

    await app(scope, receive, send)
    start, body = messages
    assert start["type"] == "http.response.start" and body["type"] == "http.response.body"
    return start["status"], dict(start["headers"]), body.get("body", b"")


@pytest.mark.parametrize(
    ("path", "query"),
    [("/healthz", ""), ("/cities", ""), ("/schedule-index", "city=stm")],
)
def test_private_engine_requires_bearer(store: Store, path: str, query: str) -> None:
    app = Engine(store, 1, 0, 50, access_token=b"test-engine-token")

    async def run() -> None:
        good = b"Bearer test-engine-token"
        for values in ((), (b"Bearer wrong",), (good, good)):
            status, headers, _ = await http(app, path, query, authorization=values)
            assert status == 401
            assert headers[b"www-authenticate"] == b"Bearer"
        status, _, _ = await http(app, path, query, authorization=(good,))
        assert status == 200

    asyncio.run(run())


def test_ops_health_needs_the_bearer_and_reads_the_host_snapshot(
    store: Store, tmp_path: Path
) -> None:
    snapshot_file = tmp_path / "status.json"
    app = Engine(
        store, 1, 0, 50, access_token=b"test-engine-token", host_health_file=snapshot_file
    )
    good = b"Bearer test-engine-token"

    async def ops(authorization: tuple[bytes, ...] = (good,)) -> tuple[int, Any]:
        status, _, body = await http(app, "/ops-healthz", authorization=authorization)
        return status, json.loads(body)

    async def run() -> None:
        for values in ((), (b"Bearer wrong",), (good, good)):
            assert (await ops(values))[0] == 401
        status, health = await ops()
        assert status == 200
        assert health["status"] == "ok" and health["boot_id"] == app.boot_id
        disk = health["disk"]
        assert disk["total_bytes"] >= disk["free_bytes"] > 0 and disk["used_bytes"] > 0
        assert health["host_snapshot"] is None
        assert health["host_snapshot_error"] == "missing"

        snapshot = {"generated_at_utc": "2026-12-09T12:00:00+00:00", "failed_units": []}
        snapshot_file.write_text(json.dumps(snapshot), encoding="utf-8")
        status, health = await ops()
        assert health["host_snapshot"] == snapshot
        assert "host_snapshot_error" not in health

        for corrupt in ("{not json", "[1, 2]"):
            snapshot_file.write_text(corrupt, encoding="utf-8")
            status, health = await ops()
            assert status == 200
            assert health["host_snapshot"] is None
            assert health["host_snapshot_error"] == "invalid"
        snapshot_file.write_text(" " * (300 * 1024), encoding="utf-8")
        assert (await ops())[1]["host_snapshot_error"] == "too_large"

        # /healthz keeps its contract for the data proxy and the Container ping.
        status, _, body = await http(app, "/healthz", authorization=(good,))
        assert status == 200
        assert set(json.loads(body)) == {"boot_id", "peak_rss_bytes", "partials"}

    asyncio.run(run())


def test_ops_health_is_not_served_without_a_bearer_token(store: Store) -> None:
    app = Engine(store, 1, 0, 50)

    async def run() -> None:
        status, _, _ = await http(app, "/ops-healthz")
        assert status == 404
        status, _, body = await http(app, "/healthz")
        assert status == 200 and set(json.loads(body)) == {"boot_id", "peak_rss_bytes", "partials"}

    asyncio.run(run())


def test_ops_health_snapshot_is_optional(store: Store) -> None:
    app = Engine(store, 1, 0, 50, access_token=b"t")

    async def run() -> None:
        status, _, body = await http(app, "/ops-healthz", authorization=(b"Bearer t",))
        health = json.loads(body)
        assert status == 200
        assert health["host_snapshot"] is None
        assert health["host_snapshot_error"] == "not_configured"

    asyncio.run(run())


def test_every_catalog_measure_has_bilingual_display_names() -> None:
    web = Path(__file__).resolve().parents[2] / "web"
    names = json.loads(
        (web / "src/lib/features/record/methodNames.json").read_text(encoding="utf-8")
    )
    missing = []
    for measure in methods():
        label = names.get(measure["id"])
        if not isinstance(label, list) or len(label) != 2 or not all(
            isinstance(text, str) and text.strip() for text in label
        ):
            missing.append(measure["id"])
    assert not missing, f"Missing English or French display names: {', '.join(missing)}"


@pytest.mark.parametrize("family", ["punctuality", "service_delivered"])
def test_http_and_bilingual_csv_come_from_same_registry(
    store: Store, delivery: tuple[Store, dict[date, tuple[Trip, ...]]], family: str
) -> None:
    if family == "service_delivered":
        store, _ = delivery
    app = Engine(store, concurrency=1, queue_size=1, queue_wait_ms=50)
    params = urlencode({"measure": family, "city": "stm", "from": THURSDAY, "to": THURSDAY})

    async def run() -> None:
        status, _, catalog = await http(app, "/how-we-measure")
        assert status == 200
        status, headers, answer = await http(app, "/measure", params)
        assert status == 200
        assert headers[b"x-transit-cleaning-version"] == str(store.cleaning_version).encode()
        info = [
            item for item in json.loads(catalog)
            if item["family"] == family and item["id"] != "delay_distribution"
        ]
        assert [
            {key: value for key, value in entry.items() if key != "family_text"} for entry in info
        ] == json.loads(answer)["info"]
        assert all("query_ms" not in entry["evidence_fields"] for entry in info)
        if family == "service_delivered":
            status, _, stop_answer = await http(app, "/measure", params + "&stop=first")
            assert status == 200
            scoped = json.loads(stop_answer)
            assert scoped["evidence"]["cuts"]["stop"] == "first"
            for item in scoped["info"]:
                assert STOP_EVENTS in item["tables"]
                assert "scheduled to call here" in item["text"]["en"]["counts"]
                assert "prévoit un passage à cet arrêt" in item["text"]["fr"]["counts"]
        for lang in ("en", "fr"):
            status, headers, payload = await http(
                app, "/measure", params + f"&format=csv&lang={lang}"
            )
            assert status == 200
            assert headers[b"content-type"] == b"text/csv; charset=utf-8"
            assert headers[b"x-transit-cleaning-version"] == str(store.cleaning_version).encode()
            reader = csv.reader(io.StringIO(payload.decode()))
            columns = next(reader)
            assert columns == info[0]["csv_columns"][lang]
            assert "Query time (ms)" not in columns
            assert "Durée de la requête (ms)" not in columns
            assert [row[0] for row in reader] == [measure["id"] for measure in info]

    asyncio.run(run())


@pytest.mark.parametrize(
    ("lang", "weekday_column"), [("en", "Service weekday"), ("fr", "Jour de la semaine de service")]
)
def test_weekday_hour_csv_labels_service_weekday(
    store: Store, lang: str, weekday_column: str
) -> None:
    app = Engine(store, concurrency=1, queue_size=1, queue_wait_ms=50)
    params = urlencode({
        "measure": "late", "city": "stm", "from": THURSDAY, "to": THURSDAY,
        "group": "weekday_hour", "format": "csv", "lang": lang,
    })
    status, _, payload = asyncio.run(http(app, "/measure", params))
    assert status == 200
    assert weekday_column in next(csv.reader(io.StringIO(payload.decode())))


@pytest.mark.parametrize("reason", ["no_raw_captures", "no_schedule_edition"])
def test_pending_days_distinguish_incomplete_days_from_permanent_receipts(
    tmp_path: Path, reason: str
) -> None:
    store = _build_store(tmp_path, 8)
    app = Engine(store, concurrency=1, queue_size=1, queue_wait_ms=50)
    window = urlencode({"city": "stm", "from": THURSDAY, "to": SATURDAY})
    predictions = tmp_path / "stm" / str(SATURDAY) / "v8" / PREDICTION_SAMPLES
    original = predictions.read_bytes()
    predictions.write_bytes(b"")

    async def run() -> None:
        status, headers, body = await http(app, "/measure", window + "&measure=on_time")
        assert status == 200
        assert headers[b"x-transit-days-pending"] == b"2"
        evidence = json.loads(body)["evidence"]
        assert evidence["days_pending"] == [str(FRIDAY), str(SATURDAY)]
        assert evidence["days_measured"] == [str(THURSDAY), str(SATURDAY)]

        receipt = tmp_path / "stm" / str(FRIDAY) / "v8" / "manifest.json"
        receipt.parent.mkdir(parents=True)
        receipt.write_text(
            json.dumps(
                {
                    "provider": "stm",
                    "service_date": str(FRIDAY),
                    "cleaning_version": "8",
                    "built_at_utc": "2026-11-22T00:00:00Z",
                    "status": reason,
                }
            ),
            encoding="utf-8",
        )

        status, headers, body = await http(app, "/measure", window + "&measure=on_time&group=day")
        assert status == 200
        assert headers[b"x-transit-days-pending"] == b"1"
        evidence = json.loads(body)["evidence"]
        assert evidence["days_pending"] == [str(SATURDAY)]
        assert evidence["days_not_measured"] == [str(FRIDAY)]
        assert evidence["days_not_measured_reasons"] == {str(FRIDAY): reason}

        status, headers, _ = await http(app, "/ranking", window + "&kind=line&format=csv")
        assert status == 200
        assert headers[b"x-transit-days-pending"] == b"1"

        predictions.write_bytes(original)
        status, headers, body = await http(app, "/data-health", window)
        assert status == 200
        assert headers[b"x-transit-days-pending"] == b"0"
        days = json.loads(body)["days"]
        assert days[1]["reason"] == reason
        assert [day["status"] for day in days] == [
            "present",
            "not_measured",
            "present",
        ]

    asyncio.run(run())


def test_s3_query_day_checks_only_required_tables(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    local_store = _build_store(tmp_path, 8)
    directory = tmp_path / "stm" / str(THURSDAY) / "v8"
    manifest_bytes = (directory / "manifest.json").read_bytes()
    manifest = json.loads(manifest_bytes)
    prefix = f"s3://transit-clean/stm/{THURSDAY.isoformat()}/v8"
    sizes = {f"{prefix}/{name}": info["byte_size"] for name, info in manifest["files"].items()}
    # Simulate an unrelated table (prediction_samples) missing or mismatched on S3.
    del sizes[f"{prefix}/{PREDICTION_SAMPLES}"]

    io = FakeStoreIO(remote_prefix=prefix, remote_sizes=sizes)
    s3_store = Store(
        "s3://transit-clean",
        s3_endpoint="fixture.r2.cloudflarestorage.com",
        cleaning_version=8,
        io=io,
    )
    probed = (manifest_bytes, set(sizes))

    # S3 mode checks only the query-required tables (no extra HEADs for unrelated tables).
    result = s3_store.query_day(None, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS), probed=probed)
    assert result.files == (f"{prefix}/{STOP_EVENTS}", f"{prefix}/{TRIP_DAYS}")
    assert result.settled is True
    assert io.heads == [f"{prefix}/{STOP_EVENTS}", f"{prefix}/{TRIP_DAYS}"]

    # Explicit check_all=True still audits every table listed in the manifest.
    io.heads.clear()
    strict = s3_store.query_day(
        None, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS), check_all=True, probed=probed
    )
    assert strict.settled is False
    assert f"{prefix}/{PREDICTION_SAMPLES}" in io.heads
    assert local_store.query_day(None, "stm", THURSDAY, (STOP_EVENTS, TRIP_DAYS)).settled is True


@pytest.mark.parametrize(
    "parameters",
    [
        "&line=",
        "&city=stm",
        "&surprise=x",
        "&direction=2",
        "&departure=07:30:00",
        "&hour=24",
        "&day_type=holiday",
        "&group=month",
        "&group=",
        "&group=day&group=hour",
        "&group=direction",
        "&group=day&to=2028-01-01",
        "&format=yaml",
        "&lang=es",
        "&stop=%00",
        "&stop=%ff",
        "&stop=%xx",
        "&from=20261119",
        "&to=2026-11-18",
    ],
)
def test_invalid_parameters_fail_before_admission(store: Store, parameters: str) -> None:
    app = Engine(store, concurrency=1, queue_size=0, queue_wait_ms=50)
    params = {"measure": "punctuality", "city": "stm", "from": THURSDAY, "to": THURSDAY}
    for key in ("to", "from"):
        if f"&{key}=" in parameters:
            params.pop(key)
    status, _, _ = asyncio.run(http(app, "/measure", urlencode(params) + parameters))
    assert status == 400


def test_timing_over_two_clean_days(
    store: Store, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = Engine(store, concurrency=1, queue_size=1, queue_wait_ms=50)
    out = tmp_path / "timing.json"

    def request(url: str, *, timeout: float) -> tuple[int, bool, dict[str, Any]]:
        assert timeout >= 30
        parts = urlsplit(url)
        assert parts.path == "/measure"
        assert parse_qs(parts.query)["measure"] == ["punctuality"]
        status, headers, body = asyncio.run(http(app, parts.path, parts.query))
        return status, headers[b"x-engine-queued"] == b"true", json.loads(body)

    monkeypatch.setattr("transit_engine.timing.request", request)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "timing",
            "--city",
            "stm",
            "--end-date",
            str(SUNDAY),
            "--spans",
            "1",
            "2",
            "--out",
            str(out),
        ],
    )
    timing.main()
    report = json.loads(out.read_text(encoding="utf-8"))
    assert [entry["days"] for entry in report["timings"]] == [1, 2]
    runs = report["timings"][1]["runs"]
    assert len(runs) == 3
    assert all(run["counts"]["classified"] == 68 and not run["days_not_measured"] for run in runs)


def _long_range_answers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, version: int = 7
) -> dict[str, Any]:
    start = date(2026, 10, 18)
    end = start + timedelta(days=34)
    trips_by_day: dict[date, tuple[Trip, ...]] = {
        start + timedelta(days=offset): TRIPS if offset % 7 < 5 else TRIPS[1:]
        for offset in range(35)
        if offset != 33
    }
    if version >= 8:
        trips_by_day[FALL_BACK] += (
            Trip(
                "overnight", "A", 0, "ran", None, True, (0, 301),
                stop_times=(
                    StopTiming("first", -16 * 60, 0, "departure"),
                    StopTiming("other", 0, 3_600, "departure"),
                ),
            ),
            Trip("cancelled_no_live", "N", 0, "cancelled", None, False, (0,)),
        )
    store = _build_store(tmp_path, cleaning_version=version, trips_by_day=trips_by_day)
    wide_store = Store(store.root, cleaning_version=version, memory_mib=2048, threads=4)
    # Wall time is telemetry. Fix the clock so the entire public response can be compared.
    fixed_clock = lambda: 1.0  # noqa: E731
    answers = {
        "network": ask(store, Question("punctuality", "stm", start, end), clock=fixed_clock),
        "line": ask(store, Question("punctuality", "stm", start, end, line="A"), clock=fixed_clock),
        "grid": ask(
            store if version < 8 else wide_store,
            Question("punctuality", "stm", start, end, group="weekday_hour"),
            clock=fixed_clock,
        ),
        "delivery": ask(
            store, Question("service_delivered", "stm", start, end), clock=fixed_clock
        ),
        "line_rank": rank(
            store, Ranking(Question("on_time", "stm", start, end), "line"), clock=fixed_clock
        ),
        "stop_rank": rank(
            store, Ranking(Question("on_time", "stm", start, end), "stop"), clock=fixed_clock
        ),
        "departure_rank": rank(
            wide_store,
            Ranking(Question("on_time", "stm", start, end), "departure"),
            clock=fixed_clock,
        ),
    }
    if version >= 8:
        answers.update(
            {
                "hour": ask(
                    store, Question("punctuality", "stm", start, end, group="hour"),
                    clock=fixed_clock,
                ),
                "day_type": ask(
                    store,
                    Question("punctuality", "stm", start, end, group="day_type"),
                    clock=fixed_clock,
                ),
                "day": ask(
                    store, Question("punctuality", "stm", start, end, group="day"),
                    clock=fixed_clock,
                ),
                "departure_cut": ask(
                    store,
                    Question(
                        "punctuality", "stm", start, end, line="A", direction=0,
                        departure="07:00:00", hour=7,
                    ),
                    clock=fixed_clock,
                ),
                "stop_series": ask(
                    store,
                    Question("punctuality", "stm", start, end, line="A", group="stop"),
                    clock=fixed_clock,
                ),
                "stop_percentile": rank(
                    store,
                    Ranking(Question("median_delay", "stm", start, end), "stop"),
                    clock=fixed_clock,
                ),
            }
        )
    return answers


def test_long_range_matches_baseline(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # These digests include the public evidence labels and both CSV header lists.
    # The fixture spans two query batches, a DST transition, and one missing day.
    # Stop "first" (47.9% observed) is excluded for low coverage, not ranked.
    expected = {
        "network": "26ee533b817ab76fa70d6c0a7b8cb9ca3eb13a9d80af1e578a06c434d2ddce27",
        "line": "9a677e204d5d598e8a886212a06d1d754994105cc8101002d941457ad77f262b",
        # The grid includes the service weekday CSV header, hours_covered, and revised method text.
        "grid": "14ceb6f147fb0caca2cd0aedd6c5fd1bccd0bb5384e404b6ef6894e25ef65d0e",
        # Delivery method text holds each French semicolon to its word.
        "delivery": "60a27673cd1d7a4e374c56290b9c1374b432c42a8401a9feb6943c81cb0e491c",
        # The rankings leave out 21 November (no stop observed), like the network and line answers.
        "line_rank": "ffc54ce18e1872e18e14b0b60d7ef098e3da3defe8185adcdb44792e3f14a683",
        "stop_rank": "d3278b5cbcaf8979f69842691e8939ab3588820cc64a6fe57d4e6d0475b42455",
        "departure_rank": "81d1c04db819c0c6bfaaa98f8c24ec92d70db299600c9d456660b818603db734",
    }
    answers = _long_range_answers(tmp_path, monkeypatch)
    assert {
        name: sha256(json.dumps(answer, sort_keys=True).encode()).hexdigest()
        for name, answer in answers.items()
    } == expected


@pytest.mark.parametrize("version", [9, 10])
def test_long_range_one_scan_matches_v8(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, version: int
) -> None:
    old = _long_range_answers(tmp_path, monkeypatch, 8)
    new = _long_range_answers(tmp_path, monkeypatch, version)
    for answer in old.values():
        assert answer["evidence"].pop("cleaning_versions") == [8]
    for answer in new.values():
        assert answer["evidence"].pop("cleaning_versions") == [version]
    assert new == old


def test_bounded_wait_queue(store: Store, monkeypatch: pytest.MonkeyPatch) -> None:
    answer = query(store)
    release = Event()

    def blocking_query(store: Store, question: Question) -> dict[str, Any]:
        assert release.wait(5)
        return answer

    monkeypatch.setattr("transit_engine.question_catalogue.ask", blocking_query)

    async def run() -> None:
        app = Engine(store, concurrency=1, queue_size=1, queue_wait_ms=50)

        def request(day: date) -> Any:
            return http(
                app,
                "/measure",
                urlencode(
                    {
                        "measure": "punctuality",
                        "city": "stm",
                        "from": day,
                        "to": day,
                    }
                ),
            )

        active = asyncio.create_task(request(THURSDAY))
        await asyncio.sleep(0)
        waiting = asyncio.create_task(request(SATURDAY))
        await asyncio.sleep(0)
        try:
            full_status, full_headers, _ = await request(FRIDAY)
            wait_status, wait_headers, _ = await waiting
            assert full_status == wait_status == 503
            assert full_headers[b"retry-after"] == wait_headers[b"retry-after"] == b"1"
            assert wait_headers[b"x-engine-queued"] == b"true"
            assert full_headers[b"x-engine-queued"] == b"false"
            assert float(wait_headers[b"server-timing"].removeprefix(b"queue;dur=")) > 0
        finally:
            release.set()
        status, _, _ = await active
        assert status == 200

    asyncio.run(run())


def _accessibility_trips() -> tuple[Trip, ...]:
    return (
        *(
            Trip(
                f"acc_{index}", "A", 0, "ran", None, True, (0,),
                wheelchair=1, stop_wheelchair=(1, 2),
            )
            for index in range(4)
        ),
        *(
            Trip(
                f"not_{index}", "A", 0, "ran", None, True, (0,),
                wheelchair=2, stop_wheelchair=(1, 2),
            )
            for index in range(3)
        ),
        *(
            Trip(
                f"info_{index}", "A", 0, "ran", None, True, (0,),
                wheelchair=0, stop_wheelchair=(1, 2),
            )
            for index in range(2)
        ),
        Trip("null", "A", 0, "ran", None, True, (0,), wheelchair=None, stop_wheelchair=(1, 2)),
        Trip("added", "A", 0, "added", None, True, (0,)),
    )


def _wait_for_sql_interrupt(
    conn: duckdb.DuckDBPyConnection, reached_sql: Callable[[], None]
) -> None:
    # A first row proves DuckDB started the statement. Leave its stream open at the gate.
    conn.execute("SELECT i FROM range(4096) t(i)")
    assert conn.fetchone() == (0,)
    reached_sql()
    conn.complete()


def _observe_waiting_slot(lane: QueryLane, monkeypatch: pytest.MonkeyPatch) -> asyncio.Event:
    waiting = asyncio.Event()
    acquire = lane.acquire

    async def observed_acquire(
        ticket: Ticket | None = None, *, wait: bool = True
    ) -> tuple[bool, QueryTiming]:
        if lane.is_full():
            waiting.set()
        return await acquire(ticket, wait=wait)

    monkeypatch.setattr(lane, "acquire", observed_acquire)
    return waiting


@pytest.mark.parametrize("route", ["/schedule-index", "/measure"])
@pytest.mark.parametrize("before_sql", [False, True], ids=["in-flight", "before-first-sql"])
def test_short_queries_bypass_record_work_and_disconnects_reclaim_slots(
    store: Store, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, route: str, before_sql: bool
) -> None:
    first_statement_output = tmp_path / "first-statement.csv"

    async def exercise() -> None:
        app = Engine(store, concurrency=1, queue_size=1, queue_wait_ms=2000)
        loop = asyncio.get_running_loop()
        at_gate = asyncio.Event()
        waiting = _observe_waiting_slot(app.record, monkeypatch)
        release = Event()
        outcome: asyncio.Future[type[Exception] | None] = loop.create_future()

        def wait_at_gate() -> None:
            loop.call_soon_threadsafe(at_gate.set)
            release.wait()

        def long_query(source: Store, question: Question) -> dict[str, Any]:
            if question.measure != "punctuality":
                return ask(source, question)
            try:
                with track_connection(source.connect()) as conn:
                    if before_sql:
                        wait_at_gate()
                        conn.execute(
                            "COPY (SELECT 1) TO ? (FORMAT CSV)", [str(first_statement_output)]
                        )
                    else:
                        _wait_for_sql_interrupt(conn, wait_at_gate)
            except Exception as error:
                loop.call_soon_threadsafe(outcome.set_result, type(error))
                raise
            loop.call_soon_threadsafe(outcome.set_result, None)
            raise AssertionError("the disconnected query completed")

        monkeypatch.setattr("transit_engine.question_catalogue.ask", long_query)
        monkeypatch.setattr(
            "transit_engine.question_catalogue.schedule_index", lambda *_a, **_kw: {}
        )
        query = urlencode({"city": "stm", "from": str(THURSDAY), "to": str(THURSDAY)})

        async def abandoned(gone: asyncio.Event, query_string: str) -> None:
            scope = cast(HTTPScope, {
                "type": "http", "method": "GET", "path": "/measure", "headers": [],
                "query_string": query_string.encode(),
            })

            async def receive() -> ASGIReceiveEvent:
                await gone.wait()
                return {"type": "http.disconnect"}

            async def send(_response: ASGISendEvent) -> None:
                pytest.fail("responded to a disconnected caller")

            await app(scope, receive, send)

        first_gone = asyncio.Event()
        first = asyncio.create_task(abandoned(first_gone, query + "&measure=punctuality"))
        queued_gone = asyncio.Event()
        try:
            await asyncio.wait_for(at_gate.wait(), 3)
            # Distinct query occupies the wait queue instead of coalescing with first.
            queued = asyncio.create_task(
                abandoned(queued_gone, query + "&measure=punctuality&line=A")
            )
            await asyncio.wait_for(waiting.wait(), 3)
            assert app.record.waiting == 1
            queued_gone.set()
            await asyncio.wait_for(queued, 3)
            assert app.record.waiting == 0
            quick = "city=stm" if route == "/schedule-index" else query + "&measure=alert_counts"
            status, headers, _ = await asyncio.wait_for(http(app, route, quick), 3)
            assert status == 200 and headers[b"x-engine-queued"] == b"false"
            assert not first.done()
            first_gone.set()
            await asyncio.wait_for(first, 3)
            assert app.record.is_full()
        finally:
            first_gone.set()
            queued_gone.set()
            release.set()

        expected = QueryAbandoned if before_sql else duckdb.InterruptException
        assert await asyncio.wait_for(outcome, 3) is expected
        assert not first_statement_output.exists()
        status, _, _ = await http(app, "/measure", query + "&measure=on_time")
        assert status == 200

    asyncio.run(exercise())


def test_quick_lane_bounds_waiters_and_keeps_record_capacity(
    store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def exercise() -> None:
        app = Engine(store, concurrency=1, queue_size=1, queue_wait_ms=2000)
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        stopped = asyncio.Event()
        waiting = _observe_waiting_slot(app.quick, monkeypatch)
        release = Event()

        def wait_at_gate() -> None:
            loop.call_soon_threadsafe(started.set)
            release.wait()

        def alert_query(source: Store, question: Question) -> dict[str, Any]:
            if question.measure != "alert_counts":
                return ask(source, question)
            with track_connection(source.connect()) as conn:
                try:
                    _wait_for_sql_interrupt(conn, wait_at_gate)
                except duckdb.InterruptException:
                    loop.call_soon_threadsafe(stopped.set)
                    raise
            raise AssertionError("the disconnected query should have been interrupted")

        monkeypatch.setattr("transit_engine.question_catalogue.ask", alert_query)
        query = f"city=stm&from={THURSDAY}&to={THURSDAY}"
        alert = query + "&measure=alert_counts"

        async def abandon(gone: asyncio.Event, query_string: str) -> None:
            async def receive() -> ASGIReceiveEvent:
                await gone.wait()
                return {"type": "http.disconnect"}

            async def send(_response: ASGISendEvent) -> None:
                pytest.fail("responded to a disconnected caller")

            await app(cast(HTTPScope, {
                "type": "http", "method": "GET", "path": "/measure", "headers": [],
                "query_string": query_string.encode(),
            }), receive, send)

        active_gone = asyncio.Event()
        queued_gone = asyncio.Event()
        try:
            async with asyncio.timeout(3):
                active = asyncio.create_task(abandon(active_gone, alert))
                await started.wait()
                queued = asyncio.create_task(abandon(queued_gone, alert + "&line=A"))
                await waiting.wait()
                assert app.quick.waiting == 1
                status, headers, _ = await http(app, "/measure", alert + "&line=B")
                assert status == 503
                assert headers[b"server-timing"] == b"queue;dur=0.00"
                status, headers, _ = await http(app, "/measure", query + "&measure=punctuality")
                assert status == 200
                assert headers[b"x-engine-queued"] == b"false"
                assert headers[b"server-timing"].startswith(b"queue;dur=0.00, engine;dur=")
                queued_gone.set()
                await queued
                assert app.quick.waiting == 0
                active_gone.set()
                await active
                assert app.quick.is_full()
                release.set()
                await stopped.wait()
                monkeypatch.setattr("transit_engine.question_catalogue.ask", ask)
                status, _, _ = await http(app, "/measure", alert)
                assert status == 200
        finally:
            active_gone.set()
            queued_gone.set()
            release.set()

    asyncio.run(exercise())


def test_cheap_question_never_waits_behind_heavy_scans(
    store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def exercise() -> None:
        # One slot per lane, as in production.
        app = Engine(store, concurrency=1, queue_size=4, queue_wait_ms=2000)
        loop = asyncio.get_running_loop()
        running = asyncio.Semaphore(0)
        finish = Event()

        def heavy_scan(source: Store, question: Question) -> dict[str, Any]:
            if question.measure == "waiting_and_gaps":
                loop.call_soon_threadsafe(running.release)
                assert finish.wait(5)
            return ask(source, question)

        monkeypatch.setattr("transit_engine.question_catalogue.ask", heavy_scan)
        query = f"city=stm&from={THURSDAY}&to={THURSDAY}"
        heavy = query + "&measure=waiting_and_gaps"
        async with asyncio.timeout(5):
            first = asyncio.create_task(http(app, "/measure", heavy))
            second = asyncio.create_task(http(app, "/measure", heavy + "&line=A"))
            await running.acquire()
            # The second scan waits for the first in the heavy lane; the record lane stays free.
            while app.heavy.waiting != 1:
                await asyncio.sleep(0)
            status, headers, _ = await http(app, "/measure", query + "&measure=punctuality")
            assert status == 200
            assert headers[b"x-engine-queued"] == b"false"
            assert not first.done() and not second.done()
            finish.set()
            for scan in (first, second):
                status, _, _ = await scan
                assert status == 200

    asyncio.run(exercise())


def test_a_scan_waiting_too_long_says_busy_and_when_to_ask_again(
    store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def exercise() -> None:
        app = Engine(store, concurrency=1, queue_size=4, queue_wait_ms=50)
        loop = asyncio.get_running_loop()
        running = asyncio.Event()
        finish = Event()

        def heavy_scan(source: Store, question: Question) -> dict[str, Any]:
            if question.measure == "crowding":
                loop.call_soon_threadsafe(running.set)
                assert finish.wait(5)
            return ask(source, question)

        monkeypatch.setattr("transit_engine.question_catalogue.ask", heavy_scan)
        query = f"city=stm&from={THURSDAY}&to={THURSDAY}"
        async with asyncio.timeout(5):
            first = asyncio.create_task(http(app, "/measure", query + "&measure=crowding"))
            await running.wait()
            # The web reads a 503 with Retry-After as busy and asks again.
            status, headers, _ = await http(app, "/measure", query + "&measure=waiting_and_gaps")
            assert status == 503 and headers[b"retry-after"] == b"1"
            # A full scan lane is not overload: the Engine Worker may still ask once more.
            assert b"x-transit-busy-reason" not in headers
            finish.set()
            status, _, _ = await first
            assert status == 200

    asyncio.run(exercise())


def test_a_full_record_line_says_so_and_counts_in_ops_health(
    store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def exercise() -> None:
        app = Engine(store, concurrency=1, queue_size=4, queue_wait_ms=50, access_token=b"t")
        loop = asyncio.get_running_loop()
        running = asyncio.Event()
        finish = Event()

        def slow_record(source: Store, question: Question) -> dict[str, Any]:
            if question.measure == "on_time":
                loop.call_soon_threadsafe(running.set)
                assert finish.wait(5)
            return ask(source, question)

        monkeypatch.setattr("transit_engine.question_catalogue.ask", slow_record)
        query = f"city=stm&from={THURSDAY}&to={THURSDAY}"
        bearer = (b"Bearer t",)
        async with asyncio.timeout(5):
            first = asyncio.create_task(
                http(app, "/measure", query + "&measure=on_time", authorization=bearer)
            )
            await running.wait()
            status, headers, _ = await http(
                app, "/measure", query + "&measure=late", authorization=bearer
            )
            # The proxy and the Engine Worker read this as overload and do not ask again at once.
            assert status == 503 and headers[b"x-transit-busy-reason"] == b"full"
            finish.set()
            assert (await first)[0] == 200
            status, _, body = await http(app, "/ops-healthz", authorization=bearer)
            assert status == 200
            busy = json.loads(body)["busy"]
            assert busy["admitted"] == 1 and busy["refused"] == 1
            assert 0 <= busy["window_seconds"] <= 900

    asyncio.run(exercise())


def test_warm_query_in_flight_does_not_starve_public_record_questions(
    store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def exercise() -> None:
        app = Engine(store, concurrency=1, queue_size=4, queue_wait_ms=50)
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = Event()

        def slow_warm_measure(source: Store, question: Question) -> dict[str, Any]:
            if question.measure == "punctuality":
                loop.call_soon_threadsafe(started.set)
                assert release.wait(5)
            return ask(source, question)

        monkeypatch.setattr("transit_engine.question_catalogue.ask", slow_warm_measure)
        day_query = f"city=stm&from={THURSDAY}&to={THURSDAY}"
        warm_headers = ((b"x-transit-warm", b"1"),)
        async with asyncio.timeout(5):
            warm = asyncio.create_task(
                http(app, "/measure", f"{day_query}&measure=punctuality", headers=warm_headers)
            )
            try:
                await started.wait()
                # Public /data-health and Record queries stay on the free record lane.
                health_status, health_headers, health_body = await http(
                    app, "/data-health", day_query
                )
                assert health_status == 200
                assert health_headers[b"x-engine-queued"] == b"false"
                assert json.loads(health_body)["days"][0]["service_date"] == str(THURSDAY)

                measure_status, measure_headers, _ = await http(
                    app, "/measure", f"{day_query}&measure=on_time"
                )
                assert measure_status == 200
                assert measure_headers[b"x-engine-queued"] == b"false"

                # A second warm query fails fast without entering any public wait queue.
                busy_status, busy_headers, _ = await http(
                    app, "/measure", f"{day_query}&measure=on_time", headers=warm_headers
                )
                assert busy_status == 503
                assert busy_headers[b"retry-after"] == b"2"
                assert busy_headers[b"x-engine-queued"] == b"false"
                assert app.heavy.waiting == 0
                assert app.record.waiting == 0
                assert not warm.done()
            finally:
                release.set()
            warm_status, warm_headers_out, _ = await warm
            assert warm_status == 200
            assert warm_headers_out[b"x-engine-queued"] == b"false"

    asyncio.run(exercise())


def test_warm_query_yields_when_public_record_query_is_in_flight(
    store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def exercise() -> None:
        app = Engine(store, concurrency=1, queue_size=4, queue_wait_ms=50)
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = Event()

        def slow_public_measure(source: Store, question: Question) -> dict[str, Any]:
            if question.measure == "punctuality":
                loop.call_soon_threadsafe(started.set)
                assert release.wait(5)
            return ask(source, question)

        monkeypatch.setattr("transit_engine.question_catalogue.ask", slow_public_measure)
        day_query = f"city=stm&from={THURSDAY}&to={THURSDAY}"
        warm_headers = ((b"x-transit-warm", b"1"),)
        async with asyncio.timeout(5):
            public = asyncio.create_task(
                http(app, "/measure", f"{day_query}&measure=punctuality")
            )
            try:
                await started.wait()
                for path, qs in (
                    ("/measure", f"{day_query}&measure=on_time"),
                    ("/data-health", day_query),
                ):
                    status, headers, _ = await http(app, path, qs, headers=warm_headers)
                    assert status == 503
                    assert headers[b"retry-after"] == b"2"
                    assert headers[b"x-engine-queued"] == b"false"
                assert not app.heavy.is_full()
                assert app.heavy.waiting == 0
            finally:
                release.set()
            pub_status, _, _ = await public
            assert pub_status == 200

            # Once the public Record query finishes, the warm query runs immediately.
            warm_status, warm_headers_out, _ = await http(
                app, "/data-health", day_query, headers=warm_headers
            )
            assert warm_status == 200
            assert warm_headers_out[b"x-engine-queued"] == b"false"

    asyncio.run(exercise())


def _selection(path: str, query: str) -> Any:
    row = ENGINE_QUESTIONS[path]
    assert row.arguments is not None
    return row.arguments(row.fields(query.encode()))[0]


@pytest.mark.parametrize(
    ("query", "heavy"),
    [
        ("measure=waiting_and_gaps", True),
        ("measure=crowding", True),
        ("measure=vehicle_days_in_service", True),
        ("measure=vehicles&vehicle=40061", True),
        ("measure=vehicles", False),
        ("measure=punctuality", False),
        ("measure=punctuality&line=24", False),
    ],
)
def test_heavy_questions_are_the_period_scans(query: str, heavy: bool) -> None:
    question = _selection("/measure", f"city=stm&from={THURSDAY}&to={THURSDAY}&{query}")
    assert is_heavy(question) is heavy


def test_vehicle_rankings_are_heavy() -> None:
    query = f"city=stm&from={THURSDAY}&to={THURSDAY}"
    vehicles = _selection(
        "/ranking", f"{query}&measure=vehicle_reporting_gaps_per_100_hours&kind=vehicle"
    )
    lines = _selection("/ranking", f"{query}&measure=on_time&kind=line")
    assert is_heavy(vehicles) and not is_heavy(lines)


def test_json_can_omit_method_prose_without_changing_values(store: Store) -> None:
    app = Engine(store, 1, 0, 50)
    query = urlencode({
        "city": "stm", "from": str(THURSDAY), "to": str(THURSDAY), "measure": "on_time",
    })
    _, _, body = asyncio.run(http(app, "/measure", query))
    status, _, lean_body = asyncio.run(http(app, "/measure", query + "&include_method=0"))
    assert status == 200
    full, lean = json.loads(body), json.loads(lean_body)
    assert "text" in full["info"][0]
    full["info"][0].pop("text")
    full["info"][0].pop("csv_columns")
    for answer in (full, lean):
        answer["evidence"].pop("query_ms")
    assert full == lean


def test_accessibility_matches_python_recomputation(tmp_path: Path) -> None:
    trips = _accessibility_trips()
    store = _build_store(tmp_path, 8, {THURSDAY: trips})
    answer = query(store, measure="accessible_trips")
    evidence = answer["evidence"]
    assert answer["state"] == "measured"
    assert evidence["cleaning_versions"] == [8]

    scheduled = [trip for trip in trips if trip.state != "added"]
    by_value = Counter(trip.wheelchair for trip in scheduled)
    declared = sum(count for value, count in by_value.items() if value is not None)
    assert evidence["counts"]["trips_accessible"] == by_value[1]
    assert evidence["counts"]["trips_not_accessible"] == by_value[2]
    assert evidence["counts"]["trips_no_information"] == by_value[0]
    assert (
        evidence["counts"]["trips_accessible"]
        + evidence["counts"]["trips_not_accessible"]
        + evidence["counts"]["trips_no_information"]
        == declared
    )
    assert evidence["counts"]["trips_not_published"] == len(scheduled) - declared
    value = answer["value"]["accessible_trips"]
    assert value == pytest.approx(by_value[1] / declared)
    assert 0 <= value <= 1

    # The stop cut means "trips serving that stop" for trip measures.
    served = query(store, measure="accessible_trips", stop="first")
    assert served["state"] == "measured"
    assert served["value"]["accessible_trips"] == value

    stops = query(store, measure="accessible_stops")
    assert stops["state"] == "measured"
    # Distinct stops: "first" declared accessible, "other" declared not accessible.
    assert stops["evidence"]["counts"]["stops_accessible"] == 1
    assert stops["evidence"]["counts"]["stops_not_accessible"] == 1
    assert stops["evidence"]["counts"]["stops_no_information"] == 0
    assert stops["value"]["accessible_stops"] == pytest.approx(1 / 2)

    family = query(store, measure="accessibility")
    assert family["value"]["accessible_trips"] == value
    assert family["value"]["accessible_stops"] == pytest.approx(1 / 2)
    assert family["evidence"]["measure_states"] == {
        "accessible_trips": "measured",
        "accessible_stops": "measured",
    }


@pytest.mark.parametrize("latest", [2, None])
def test_accessible_stops_use_latest_service_date(tmp_path: Path, latest: int | None) -> None:
    trip = Trip("a", "A", 0, "ran", None, True, (0,), stop_wheelchair=(1, 0))
    store = _build_store(
        tmp_path, 8, {THURSDAY: (trip,), FRIDAY: (trip._replace(stop_wheelchair=(latest, 0)),)}
    )

    answer = query(store, measure="accessible_stops", end=FRIDAY)
    counts = answer["evidence"]["counts"]
    assert counts["stops_accessible"] == 0
    assert counts["stops_not_accessible"] == int(latest == 2)
    assert counts["stops_no_information"] == 1
    assert counts["stops_not_published"] == int(latest is None)
    assert sum(counts[f"stops_{part}"] for part in (
        "accessible", "not_accessible", "no_information"
    )) == 2 - counts["stops_not_published"]
    assert answer["value"]["accessible_stops"] == 0

    first_day = query(store, measure="accessible_stops", stop="first")
    assert first_day["value"]["accessible_stops"] == 1


def test_accessibility_not_published_when_column_absent(tmp_path: Path) -> None:
    trips = tuple(Trip(f"t{index}", "A", 0, "ran", None, True, (0,)) for index in range(3))
    store = _build_store(tmp_path, 8, {THURSDAY: trips})
    answer = query(store, measure="accessible_trips")
    assert answer["state"] == "not_published"
    assert answer["state_text"]["en"] == "Not published"
    assert answer["value"] == {"accessible_trips": None}
    assert answer["evidence"]["counts"]["trips_accessible"] == 0
    assert query(store, measure="accessible_stops")["state"] == "not_published"


def test_accessibility_before_v8_is_not_measured(tmp_path: Path) -> None:
    trips = tuple(Trip(f"t{index}", "A", 0, "ran", None, True, (0,)) for index in range(3))
    store = _build_store(tmp_path, 7, {THURSDAY: trips})
    answer = query(store, measure="accessible_trips")
    assert answer["state"] == "not_measured"
    assert answer["value"] == {"accessible_trips": None}
    assert answer["evidence"]["days_not_measured"] == [str(THURSDAY)]
    # Other families still read the v7 day normally.
    assert query(store, measure="punctuality")["evidence"]["days_measured"] == [str(THURSDAY)]


def test_accessibility_rejects_series_grouping(store: Store) -> None:
    with pytest.raises(ValueError, match="series grouping"):
        Question("accessible_trips", "stm", THURSDAY, THURSDAY, group="day")


def test_singleflight_coalesces_concurrent_identical_queries_across_endpoints(
    store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    sample_measure = query(store)
    calls = 0
    started = Event()
    release = Event()

    def slow_ask(source: Store, question: Question) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        started.set()
        assert release.wait(5)
        return sample_measure

    monkeypatch.setattr("transit_engine.question_catalogue.ask", slow_ask)

    async def run() -> None:
        # queue_size=0 proves coalesced callers consume zero extra lane slots or queue spots.
        app = Engine(store, concurrency=1, queue_size=0, queue_wait_ms=50)
        q1 = f"city=stm&from={THURSDAY}&to={THURSDAY}&measure=punctuality"
        q2 = f"measure=punctuality&to={THURSDAY}&city=stm&from={THURSDAY}"
        t1 = asyncio.create_task(http(app, "/measure", q1))
        await asyncio.to_thread(started.wait, 5)
        t2 = asyncio.create_task(http(app, "/measure", q2))
        t3 = asyncio.create_task(http(app, "/measure", q1))
        await asyncio.sleep(0.02)
        assert app.record.waiting == 0
        release.set()
        results = await asyncio.gather(t1, t2, t3)
        assert calls == 1
        statuses = [status for status, _, _ in results]
        bodies = [body for _, _, body in results]
        assert statuses == [200, 200, 200]
        assert bodies[0] == bodies[1] == bodies[2]
        assert not app._in_flight

    asyncio.run(run())


def test_singleflight_coalesces_diagnostic_endpoints(
    store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = 0
    started = Event()
    release = Event()

    def slow_health(source: Store, city: str, start: date, end: date) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        started.set()
        assert release.wait(5)
        return {"cleaning_version": str(source.cleaning_version), "days": []}

    monkeypatch.setattr("transit_engine.question_catalogue.data_health", slow_health)

    async def run() -> None:
        app = Engine(store, concurrency=1, queue_size=0, queue_wait_ms=50)
        q1 = f"city=stm&from={THURSDAY}&to={THURSDAY}"
        q2 = f"to={THURSDAY}&city=stm&from={THURSDAY}"
        t1 = asyncio.create_task(http(app, "/data-health", q1))
        await asyncio.to_thread(started.wait, 5)
        t2 = asyncio.create_task(http(app, "/data-health", q2))
        await asyncio.sleep(0.02)
        release.set()
        (s1, _, b1), (s2, _, b2) = await asyncio.gather(t1, t2)
        assert calls == 1
        assert s1 == s2 == 200
        assert b1 == b2
        assert not app._in_flight

    asyncio.run(run())


def test_singleflight_keeps_running_when_one_waiter_disconnects_and_cancels_when_all_disconnect(
    store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    sample = query(store)
    started = Event()
    release = Event()
    interrupted = Event()

    def wait_release() -> None:
        release.wait(5)

    def blocking_ask(source: Store, question: Question) -> dict[str, Any]:
        with track_connection(source.connect()) as conn:
            started.set()
            try:
                _wait_for_sql_interrupt(conn, wait_release)
            except duckdb.InterruptException:
                interrupted.set()
                raise
        return sample

    monkeypatch.setattr("transit_engine.question_catalogue.ask", blocking_ask)

    async def run() -> None:
        app = Engine(store, concurrency=1, queue_size=0, queue_wait_ms=50)
        qs = f"city=stm&from={THURSDAY}&to={THURSDAY}&measure=punctuality"
        scope = cast(HTTPScope, {
            "type": "http", "method": "GET", "path": "/measure", "headers": [],
            "query_string": qs.encode(),
        })
        first_gone = asyncio.Event()

        async def disconnecting_client(gone: asyncio.Event) -> None:
            async def receive() -> ASGIReceiveEvent:
                await gone.wait()
                return {"type": "http.disconnect"}

            async def send(_msg: ASGISendEvent) -> None:
                pass

            await app(scope, receive, send)

        # Case 1: first caller disconnects while second waits -> shared query completes for second.
        c1 = asyncio.create_task(disconnecting_client(first_gone))
        await asyncio.to_thread(started.wait, 5)
        c2 = asyncio.create_task(http(app, "/measure", qs))
        await asyncio.sleep(0.02)
        first_gone.set()
        await asyncio.wait_for(c1, 3)
        assert not interrupted.is_set()
        release.set()
        status, _, _ = await asyncio.wait_for(c2, 3)
        assert status == 200
        assert not app._in_flight

        # Case 2: all callers disconnect -> DuckDB is interrupted and lane slot is reclaimed.
        started.clear()
        release.clear()
        interrupted.clear()
        g1 = asyncio.Event()
        g2 = asyncio.Event()
        d1 = asyncio.create_task(disconnecting_client(g1))
        await asyncio.to_thread(started.wait, 5)
        d2 = asyncio.create_task(disconnecting_client(g2))
        await asyncio.sleep(0.02)
        g1.set()
        await asyncio.wait_for(d1, 3)
        assert not interrupted.is_set()
        g2.set()
        await asyncio.wait_for(d2, 3)
        release.set()
        assert await asyncio.to_thread(interrupted.wait, 5)
        async with asyncio.timeout(3):
            while app.record.is_full():
                await asyncio.sleep(0.005)
        assert not app._in_flight
        # Subsequent request succeeds on reclaimed slot.
        monkeypatch.setattr("transit_engine.question_catalogue.ask", lambda *_a, **_kw: sample)
        s_after, _, _ = await asyncio.wait_for(http(app, "/measure", qs), 3)
        assert s_after == 200

    asyncio.run(run())


@pytest.mark.parametrize(
    "exc",
    [duckdb.OutOfMemoryException("Out of Memory"), MemoryError("oom")],
    ids=["duckdb-oom", "python-oom"],
)
def test_oom_returns_503_with_retry_after_and_is_not_cached(
    store: Store, monkeypatch: pytest.MonkeyPatch, exc: Exception
) -> None:
    sample = query(store)
    calls = 0

    def fail_once(source: Store, question: Question) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise exc
        return sample

    monkeypatch.setattr("transit_engine.question_catalogue.ask", fail_once)

    async def run() -> None:
        app = Engine(store, concurrency=1, queue_size=1, queue_wait_ms=50)
        qs = f"city=stm&from={THURSDAY}&to={THURSDAY}&measure=punctuality"
        status, headers, _ = await http(app, "/measure", qs)
        assert status == 503
        assert headers[b"retry-after"] == b"5"
        # Short of memory is not a full line: the Engine Worker may ask again.
        assert b"x-transit-busy-reason" not in headers
        assert not app._in_flight
        # Error was not cached: next request runs and succeeds.
        status2, _, _ = await http(app, "/measure", qs)
        assert status2 == 200
        assert calls == 2

    asyncio.run(run())


def test_store_optional_bounded_temp_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("ENGINE_CLEAN_ROOT", str(tmp_path))
    monkeypatch.delenv("ENGINE_TEMP_DIR", raising=False)
    monkeypatch.delenv("ENGINE_MAX_TEMP_MIB", raising=False)
    default_store = Store.from_env()
    assert default_store.temp_dir is None
    with default_store.connect() as conn:
        assert conn.execute(
            "SELECT current_setting('temp_directory'), current_setting('max_temp_directory_size')"
        ).fetchone() == ("", "0 bytes")

    spill = tmp_path / "spill"
    spill.mkdir()
    monkeypatch.setenv("ENGINE_TEMP_DIR", str(spill))
    spill_store = Store.from_env()
    assert spill_store.temp_dir == spill.resolve().as_posix()
    assert spill_store.max_temp_mib == 2048
    with spill_store.connect() as conn:
        temp_dir, max_size = conn.execute(
            "SELECT current_setting('temp_directory'), current_setting('max_temp_directory_size')"
        ).fetchone() or ("", "")
        assert Path(temp_dir).resolve() == spill.resolve()
        assert max_size == "2.0 GiB"

    monkeypatch.setenv("ENGINE_MAX_TEMP_MIB", "512")
    custom_store = Store.from_env()
    assert custom_store.max_temp_mib == 512
    with custom_store.connect() as conn:
        _, max_size = conn.execute(
            "SELECT current_setting('temp_directory'), current_setting('max_temp_directory_size')"
        ).fetchone() or ("", "")
        assert max_size == "512.0 MiB"


def test_coalesced_and_stretch_waiters_serialize_response_once_off_event_loop(
    store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    sample_measure = query(store)
    dumps_lock = threading.Lock()
    dumps_threads: list[threading.Thread] = []
    real_dumps = json.dumps

    def tracked_dumps(*args: Any, **kwargs: Any) -> str:
        with dumps_lock:
            dumps_threads.append(threading.current_thread())
        return real_dumps(*args, **kwargs)

    monkeypatch.setattr(
        "transit_engine.server.json",
        types.SimpleNamespace(dumps=tracked_dumps, loads=json.loads),
    )

    measure_calls = 0
    measure_started = Event()
    measure_release = Event()

    def slow_measure(source: Store, question: Question) -> dict[str, Any]:
        nonlocal measure_calls
        measure_calls += 1
        measure_started.set()
        assert measure_release.wait(5)
        return sample_measure

    monkeypatch.setattr("transit_engine.question_catalogue.ask", slow_measure)

    stretch_sample = {
        "measure": "stretch_timing",
        "info": [{"id": "stretch_timing", "text": {"en": "Method"}, "csv_columns": {"en": ["a"]}}],
        "evidence": {"days_pending": []},
        "rows": [{"stretch": "s1", "value": 12.5}],
    }
    stretch_calls = 0
    stretch_started = Event()
    stretch_release = Event()

    def slow_stretch(source: Store, question: Question) -> dict[str, Any]:
        nonlocal stretch_calls
        stretch_calls += 1
        stretch_started.set()
        assert stretch_release.wait(5)
        return stretch_sample

    monkeypatch.setattr("transit_engine.server.ask", slow_stretch)

    async def run() -> None:
        event_loop_thread = threading.current_thread()
        app = Engine(store, concurrency=1, queue_size=0, queue_wait_ms=100)

        # 1. Six concurrent waiters on one uncached /measure question (including default vs
        # explicit parameters) execute ask once and serialize JSON once off the event loop.
        queries = (
            f"city=stm&from={THURSDAY}&to={THURSDAY}&measure=punctuality",
            f"measure=punctuality&to={THURSDAY}&city=stm&from={THURSDAY}",
            f"city=stm&from={THURSDAY}&to={THURSDAY}&measure=punctuality&include_method=1",
            f"city=stm&from={THURSDAY}&to={THURSDAY}&measure=punctuality&format=json&lang=en",
            f"city=stm&from={THURSDAY}&to={THURSDAY}&measure=punctuality",
            f"measure=punctuality&city=stm&from={THURSDAY}&to={THURSDAY}",
        )
        t_first = asyncio.create_task(http(app, "/measure", queries[0]))
        assert await asyncio.to_thread(measure_started.wait, 5)
        t_rest = [asyncio.create_task(http(app, "/measure", qs)) for qs in queries[1:]]
        await asyncio.sleep(0.02)
        measure_release.set()
        results = await asyncio.gather(t_first, *t_rest)

        expected_measure_bytes = real_dumps(sample_measure, separators=(",", ":")).encode("utf-8")
        assert measure_calls == 1
        assert len(dumps_threads) == 1
        assert dumps_threads[0] is not event_loop_thread
        assert [status for status, _, _ in results] == [200] * len(queries)
        assert all(body == expected_measure_bytes for _, _, body in results)

        # 2. Concurrent stretch waiters sharing one query across include_method=1 and
        # include_method=0 serialize each requested variant once off the event loop, and
        # subsequent stretch_answers cache hits reuse pre-encoded bytes with zero json.dumps.
        dumps_threads.clear()
        stretch_full_qs = (
            f"city=stm&from={THURSDAY}&to={THURSDAY}&measure=stretch_timing&group=stretch&view=map"
        )
        stretch_lean_qs = f"{stretch_full_qs}&include_method=0"
        s_first = asyncio.create_task(http(app, "/measure", stretch_full_qs))
        assert await asyncio.to_thread(stretch_started.wait, 5)
        s_waiters = [
            asyncio.create_task(http(app, "/measure", stretch_full_qs)),
            asyncio.create_task(http(app, "/measure", stretch_full_qs)),
            asyncio.create_task(http(app, "/measure", stretch_lean_qs)),
            asyncio.create_task(http(app, "/measure", stretch_lean_qs)),
        ]
        await asyncio.sleep(0.02)
        stretch_release.set()
        stretch_results = await asyncio.gather(s_first, *s_waiters)

        assert stretch_calls == 1
        assert len(dumps_threads) == 2
        assert all(thread is not event_loop_thread for thread in dumps_threads)
        full_bodies = [body for _, _, body in stretch_results[:3]]
        lean_bodies = [body for _, _, body in stretch_results[3:]]
        assert full_bodies[0] == full_bodies[1] == full_bodies[2]
        assert lean_bodies[0] == lean_bodies[1]
        assert "text" in json.loads(full_bodies[0])["info"][0]
        assert "text" not in json.loads(lean_bodies[0])["info"][0]

        # Subsequent cached hit for the pre-encoded variant runs zero json.dumps calls.
        dumps_threads.clear()
        cached_status, _, cached_full = await http(app, "/measure", stretch_full_qs)
        assert cached_status == 200
        assert cached_full == full_bodies[0]
        assert dumps_threads == []

    asyncio.run(run())
