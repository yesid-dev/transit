import asyncio
import json
from datetime import date
from pathlib import Path
from threading import Event
from typing import Any, cast

import pytest
from uvicorn._types import ASGIReceiveEvent, ASGISendEvent, HTTPScope

from transit_engine import question_catalogue
from transit_engine.cancellation import QueryAbandoned, check_query
from transit_engine.measures import MAP_READINGS, SELECTIONS, Question
from transit_engine.question_catalogue import (
    CANCELLED_ON_DISCONNECT,
    CAPABILITIES,
    ENGINE_QUESTIONS,
    PUBLIC_FILE,
    QUESTIONS,
    RECEIPT_PATHS,
    REFRESH_COMMAND,
    WEB_FILE,
    public_text,
)
from transit_engine.server import Engine
from transit_engine.store import CITY, Store

RECORD_PATHS = {
    "/measure",
    "/ranking",
    "/data-health",
    "/missing-data",
    "/gps-integrity",
    "/blocks",
    "/fleet-supply",
    "/schedule-diff",
}
SCHEDULE_PATHS = {"/search-index", "/schedule-index", "/schedule-map", "/corridor-map"}


def test_the_store_and_the_catalogue_take_the_same_city_ids() -> None:
    assert CITY.pattern == question_catalogue.CITY_ID


@pytest.mark.parametrize("copy", [PUBLIC_FILE, WEB_FILE], ids=["proxy", "web"])
def test_each_copy_of_the_catalogue_is_current(copy: Path) -> None:
    assert copy.read_text("utf-8") == public_text(), (
        f"{copy} is stale: run `{REFRESH_COMMAND}` in apps/engine and commit it"
    )


def test_every_catalogue_row_is_in_the_capability_statement() -> None:
    questions = CAPABILITIES["questions"]
    answered = [row for row in QUESTIONS if row.cache != "live"]
    assert sorted(questions) == sorted(row.name for row in answered)
    for row in answered:
        expected: dict[str, list[str] | bool] = {}
        for param in row.params:
            if not param.forwarded:
                continue
            values = param.accepted or (param.rule.values if param.rule else ())
            expected[param.name] = list(values) if values else True
        assert questions[row.name] == expected, row.name
    assert questions["measure"]["measure"] == sorted(SELECTIONS)
    assert questions["ranking"]["measure"] == sorted(SELECTIONS)


def test_the_statement_lists_the_map_readings_the_engine_draws() -> None:
    readings = CAPABILITIES["map_readings"]
    assert readings == sorted([measure, group] for measure, group in MAP_READINGS)
    day = date(2026, 1, 5)
    for measure, group in readings:
        Question(measure, "stm", day, day, group=group, map_view=True)
    with pytest.raises(ValueError, match="map view requires a supported map reading"):
        Question("on_time", "stm", day, day, group="day", map_view=True)


def test_the_engine_still_answers_what_proxies_assume_without_a_statement() -> None:
    # A proxy reads an Engine without a statement as this frozen baseline, and a proxy
    # released before the statement asks without checking. Dropping any of it breaks them.
    baseline_file = PUBLIC_FILE.parent / "engine-baseline.json"
    baseline = json.loads(baseline_file.read_text("utf-8"))["capabilities"]
    current = CAPABILITIES["questions"]
    for name, params in baseline["questions"].items():
        for param, accepted in params.items():
            now = current[name][param]
            assert now is True or (accepted is not True and set(accepted) <= set(now)), (
                f"{name} {param}"
            )
    assert {tuple(pair) for pair in baseline["map_readings"]} <= MAP_READINGS


def test_the_engine_routes_receipts_and_cancellation_come_from_the_rows() -> None:
    assert set(ENGINE_QUESTIONS) == RECORD_PATHS | SCHEDULE_PATHS | {"/feed-validation"}
    assert RECEIPT_PATHS == RECORD_PATHS
    # /feed-validation joined the questions that stop when their caller leaves.
    assert CANCELLED_ON_DISCONNECT == RECORD_PATHS | SCHEDULE_PATHS | {
        "/cities",
        "/feed-validation",
    }


def test_public_rows_keep_the_proxy_policy() -> None:
    rows = {row.name: row for row in QUESTIONS}
    assert {name for name, row in rows.items() if row.warm} == {
        "cities", "how-we-measure", "schedule-index", "measure", "ranking", "data-health",
        "missing-data", "gps-integrity", "search-index",
    }  # fmt: skip
    assert {name: row.refresh_s for name, row in rows.items() if row.cache == "index"} == {
        "search-index": 3600,
        "schedule-index": 3600,
        "schedule-map": 3600,
        "corridor-map": 3600,
        "feed-validation": 600,
    }
    assert {name for name, row in rows.items() if row.cache == "live"} == {
        "live", "live-trips", "live-arrivals",
    }  # fmt: skip
    assert {name for name, row in rows.items() if row.city == "none"} == {
        "cities", "how-we-measure",
    }  # fmt: skip


def test_rules_mean_the_same_in_python_as_in_their_public_form() -> None:
    for row in QUESTIONS:
        for param in row.params:
            rule = param.rule
            if rule is None or rule.kind not in ("one_of", "pattern", "integer"):
                continue
            shown = json.loads(json.dumps(rule.public()))
            if rule.kind == "one_of":
                assert shown["values"] == list(rule.values)
            else:
                assert shown["pattern"] == rule.pattern
            if param.default is not None:
                assert rule.check(param.default), (row.name, param.name)


def test_a_feed_audit_stops_when_its_caller_leaves(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    started = Event()
    release = Event()
    stopped = Event()

    def blocking_audit(store: Store, city: str, day: Any = None) -> dict[str, Any]:
        started.set()
        release.wait(5)
        try:
            check_query()
        except QueryAbandoned:
            stopped.set()
            raise
        return {"city": city}

    monkeypatch.setattr(question_catalogue, "feed_validation", blocking_audit)

    async def run() -> None:
        app = Engine(Store(tmp_path.as_posix(), 12), concurrency=1, queue_size=0, queue_wait_ms=50)
        scope = cast(HTTPScope, {
            "type": "http", "method": "GET", "path": "/feed-validation", "headers": [],
            "query_string": b"city=stm",
        })  # fmt: skip
        gone = asyncio.Event()
        sent: list[ASGISendEvent] = []

        async def receive() -> ASGIReceiveEvent:
            await gone.wait()
            return {"type": "http.disconnect"}

        async def send(message: ASGISendEvent) -> None:
            sent.append(message)

        caller = asyncio.create_task(app(scope, receive, send))
        assert await asyncio.to_thread(started.wait, 5)
        gone.set()
        await asyncio.wait_for(caller, 3)
        release.set()
        assert await asyncio.to_thread(stopped.wait, 5)
        assert sent == []
        async with asyncio.timeout(3):
            while app.catalogue.is_full():
                await asyncio.sleep(0.005)
        assert not app._in_flight

    asyncio.run(run())
