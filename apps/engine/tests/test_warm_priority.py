"""Verify visitor questions always take priority over background warm-up work."""

from __future__ import annotations

import asyncio
from datetime import date
from pathlib import Path
from threading import Event
from typing import Any

import duckdb
import pytest
from test_engine import THURSDAY, _build_store, _wait_for_sql_interrupt, http

from transit_engine.cancellation import track_connection
from transit_engine.measures import Question, ask
from transit_engine.server import Engine
from transit_engine.store import Store


@pytest.fixture
def synthetic_store(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Store:
    providers = tmp_path / "providers"
    providers.mkdir()
    (providers / "default-city.txt").write_text("alpha\n", encoding="utf-8")
    for city in ("alpha", "beta", "firstday"):
        (providers / f"{city}.yaml").write_text(
            f"id: {city}\nstage: public\ntimezone: America/Toronto\nfeeds: []\n",
            encoding="utf-8",
        )
    monkeypatch.setenv("ENGINE_PROVIDER_DECLARATIONS", str(providers))
    return _build_store(tmp_path / "clean", cleaning_version=13, city="alpha")


def test_visitor_heavy_question_preempts_in_flight_warm_query(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    sample = ask(synthetic_store, Question("punctuality", "alpha", THURSDAY, THURSDAY))
    started = Event()
    release = Event()
    interrupted = Event()

    def wait_release() -> None:
        release.wait(5)

    def blocking_warm_ask(source: Store, question: Question) -> dict[str, Any]:
        if question.measure == "punctuality":
            with track_connection(source.connect()) as conn:
                started.set()
                try:
                    _wait_for_sql_interrupt(conn, wait_release)
                except duckdb.InterruptException:
                    interrupted.set()
                    raise
        return sample

    monkeypatch.setattr("transit_engine.question_catalogue.ask", blocking_warm_ask)

    async def exercise() -> None:
        app = Engine(synthetic_store, concurrency=1, queue_size=1, queue_wait_ms=1500)
        day_query = f"city=alpha&from={THURSDAY}&to={THURSDAY}"
        warm_headers = ((b"x-transit-warm", b"1"),)
        async with asyncio.timeout(5):
            warm = asyncio.create_task(
                http(app, "/measure", f"{day_query}&measure=punctuality", headers=warm_headers)
            )
            try:
                assert await asyncio.to_thread(started.wait, 5)
                visitor_status, _, _ = await http(
                    app, "/measure", f"{day_query}&measure=waiting_and_gaps"
                )
                assert visitor_status == 200
                assert interrupted.is_set()
                warm_status, warm_headers_out, _ = await warm
                assert warm_status == 503
                assert warm_headers_out[b"retry-after"] == b"2"
                assert not app._in_flight
                assert not app._warm_in_flight
            finally:
                release.set()

    asyncio.run(exercise())


def test_visitor_catalogue_question_preempts_in_flight_warm_catalogue_query(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    started = Event()
    release = Event()
    interrupted = Event()

    def wait_release() -> None:
        release.wait(5)

    def blocking_schedule(
        source: Store, city: str, today: date, *, index: str
    ) -> dict[str, Any]:
        if city == "alpha":
            with track_connection(source.connect()) as conn:
                started.set()
                try:
                    _wait_for_sql_interrupt(conn, wait_release)
                except duckdb.InterruptException:
                    interrupted.set()
                    raise
        return {"route_shapes": {}, "routes": [{"id": "1"}], "index": index}

    monkeypatch.setattr("transit_engine.question_catalogue.schedule_index", blocking_schedule)

    async def exercise() -> None:
        app = Engine(synthetic_store, concurrency=1, queue_size=1, queue_wait_ms=1500)
        warm_headers = ((b"x-transit-warm", b"1"),)
        async with asyncio.timeout(5):
            warm = asyncio.create_task(
                http(app, "/schedule-index", "city=alpha", headers=warm_headers)
            )
            try:
                assert await asyncio.to_thread(started.wait, 5)
                visitor_status, _, _ = await http(app, "/schedule-index", "city=firstday")
                assert visitor_status == 200
                assert interrupted.is_set()
                warm_status, warm_headers_out, _ = await warm
                assert warm_status == 503
                assert warm_headers_out[b"retry-after"] == b"2"
            finally:
                release.set()

    asyncio.run(exercise())


def test_visitor_coalescing_onto_in_flight_warm_query_promotes_it(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    sample = ask(synthetic_store, Question("punctuality", "alpha", THURSDAY, THURSDAY))
    calls = 0
    started = Event()
    release = Event()

    def slow_ask(source: Store, question: Question) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        started.set()
        assert release.wait(5)
        return sample

    monkeypatch.setattr("transit_engine.question_catalogue.ask", slow_ask)

    async def exercise() -> None:
        app = Engine(synthetic_store, concurrency=1, queue_size=1, queue_wait_ms=500)
        qs = f"city=alpha&from={THURSDAY}&to={THURSDAY}&measure=punctuality"
        warm = asyncio.create_task(
            http(app, "/measure", qs, headers=((b"x-transit-warm", b"1"),))
        )
        try:
            assert await asyncio.to_thread(started.wait, 5)
            visitor = asyncio.create_task(http(app, "/measure", qs))
            await asyncio.sleep(0.02)
            assert not app._warm_in_flight
            release.set()
            (warm_status, _, warm_body), (visitor_status, _, visitor_body) = (
                await asyncio.gather(warm, visitor)
            )
            assert calls == 1
            assert warm_status == visitor_status == 200
            assert warm_body == visitor_body
            assert not app._in_flight
        finally:
            release.set()

    asyncio.run(exercise())


def test_warm_detached_stretch_yields_to_unrelated_visitor(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    started = Event()
    release = Event()
    interrupted = Event()

    def wait_release() -> None:
        release.wait(5)

    def blocking_stretch(source: Store, question: Question) -> dict[str, Any]:
        if question.city == "alpha":
            with track_connection(source.connect()) as conn:
                started.set()
                try:
                    _wait_for_sql_interrupt(conn, wait_release)
                except duckdb.InterruptException:
                    interrupted.set()
                    raise
        return {
            "measure": question.measure,
            "info": [],
            "evidence": {"days_pending": []},
        }

    monkeypatch.setattr("transit_engine.server.ask", blocking_stretch)
    monkeypatch.setattr("transit_engine.question_catalogue.ask", blocking_stretch)

    async def exercise() -> None:
        app = Engine(synthetic_store, concurrency=1, queue_size=1, queue_wait_ms=1500)
        warm_qs = (
            f"city=alpha&from={THURSDAY}&to={THURSDAY}"
            "&measure=stretch_timing&group=stretch&view=map"
        )
        visitor_qs = f"city=beta&from={THURSDAY}&to={THURSDAY}&measure=waiting_and_gaps"
        async with asyncio.timeout(5):
            warm = asyncio.create_task(
                http(app, "/measure", warm_qs, headers=((b"x-transit-warm", b"1"),))
            )
            try:
                assert await asyncio.to_thread(started.wait, 5)
                visitor_status, _, _ = await http(app, "/measure", visitor_qs)
                assert visitor_status == 200
                assert interrupted.is_set()
                warm_status, warm_headers_out, _ = await warm
                assert warm_status == 503
                assert warm_headers_out[b"retry-after"] == b"2"
                assert not app._warm_stretches
                assert not app.stretch_pending
            finally:
                release.set()

    asyncio.run(exercise())


def test_warm_header_requires_engine_token_and_yields_across_all_lanes(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def exercise() -> None:
        token = b"secret-engine-token"
        app = Engine(
            synthetic_store, concurrency=1, queue_size=2, queue_wait_ms=100, access_token=token
        )
        day_query = f"city=alpha&from={THURSDAY}&to={THURSDAY}"
        unauth_status, _, _ = await http(
            app, "/data-health", day_query, headers=((b"x-transit-warm", b"1"),)
        )
        assert unauth_status == 401

        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = Event()

        def slow_search(source: Store, city: str) -> dict[str, Any]:
            loop.call_soon_threadsafe(started.set)
            assert release.wait(5)
            return {"city": city, "routes": []}

        monkeypatch.setattr("transit_engine.question_catalogue.search_index", slow_search)
        auth_header = (b"authorization", b"Bearer " + token)
        warm_headers = (auth_header, (b"x-transit-warm", b"1"))
        async with asyncio.timeout(5):
            visitor = asyncio.create_task(
                http(app, "/search-index", "city=alpha", headers=(auth_header,))
            )
            try:
                await started.wait()
                for path, qs in (
                    ("/data-health", day_query),
                    ("/schedule-index", "city=alpha"),
                ):
                    status, hdrs, _ = await http(app, path, qs, headers=warm_headers)
                    assert status == 503
                    assert hdrs[b"retry-after"] == b"2"
            finally:
                release.set()
            visitor_status, _, _ = await visitor
            assert visitor_status == 200

    asyncio.run(exercise())


def test_warm_cooldown_holds_off_warm_queries_after_visitor_completes(
    synthetic_store: Store,
) -> None:
    async def exercise() -> None:
        app = Engine(
            synthetic_store,
            concurrency=1,
            queue_size=2,
            queue_wait_ms=100,
            warm_cooldown_ms=120,
        )
        day_query = f"city=alpha&from={THURSDAY}&to={THURSDAY}"
        visitor_status, _, _ = await http(app, "/data-health", day_query)
        assert visitor_status == 200

        warm_headers = ((b"x-transit-warm", b"1"),)
        held_status, held_headers, _ = await http(
            app, "/data-health", day_query, headers=warm_headers
        )
        assert held_status == 503
        assert held_headers[b"retry-after"] == b"2"

        await asyncio.sleep(0.14)
        resumed_status, _, _ = await http(app, "/data-health", day_query, headers=warm_headers)
        assert resumed_status == 200

    asyncio.run(exercise())


def test_concurrent_warm_up_never_causes_visitor_503s_at_concurrency_one(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    def spin(source: Store, iterations: int) -> None:
        with track_connection(source.connect()) as conn:
            conn.execute(
                "SELECT count(*), sum(hash(i)) FROM range(0, ?) t(i)", [iterations]
            ).fetchone()

    def timed_ask(source: Store, question: Question) -> dict[str, Any]:
        spin(source, 8_000_000 if question.measure in ("punctuality", "crowding") else 300_000)
        return {"measure": question.measure, "info": [], "evidence": {"days_pending": []}}

    def timed_schedule(
        source: Store, city: str, today: date, *, index: str
    ) -> dict[str, Any]:
        spin(source, 6_000_000 if city == "alpha" else 200_000)
        return {"route_shapes": {}, "routes": [{"id": "1"}], "index": index}

    monkeypatch.setattr("transit_engine.question_catalogue.ask", timed_ask)
    monkeypatch.setattr("transit_engine.question_catalogue.schedule_index", timed_schedule)

    async def exercise() -> None:
        app = Engine(synthetic_store, concurrency=1, queue_size=2, queue_wait_ms=1000)
        day_qs = f"from={THURSDAY}&to={THURSDAY}"
        warm_queries = [
            ("/measure", f"city=alpha&{day_qs}&measure=punctuality"),
            ("/schedule-index", "city=alpha"),
            ("/measure", f"city=alpha&{day_qs}&measure=crowding"),
        ]
        visitor_queries = [
            ("/measure", f"city=alpha&{day_qs}&measure=waiting_and_gaps"),
            ("/measure", f"city=firstday&{day_qs}&measure=on_time"),
            ("/schedule-index", "city=firstday"),
            ("/measure", f"city=beta&{day_qs}&measure=waiting_and_gaps"),
            ("/data-health", f"city=beta&{day_qs}"),
        ]

        stop_warm = asyncio.Event()
        warm_started = asyncio.Event()
        warm_answered = 0

        async def warm_loop() -> None:
            nonlocal warm_answered
            idx = 0
            while not stop_warm.is_set() and warm_answered < 6:
                path, qs = warm_queries[idx % len(warm_queries)]
                idx += 1
                while not stop_warm.is_set():
                    warm_started.set()
                    status, _, _ = await http(
                        app, path, qs, headers=((b"x-transit-warm", b"1"),)
                    )
                    if status == 200:
                        warm_answered += 1
                        break
                    if status == 503:
                        await asyncio.sleep(0.05)
                        continue
                    break

        warm_task = asyncio.create_task(warm_loop())
        try:
            await warm_started.wait()
            await asyncio.sleep(0.03)
            statuses: list[int] = []
            for path, qs in visitor_queries:
                status, _, _ = await http(app, path, qs)
                statuses.append(status)
            assert statuses == [200] * len(visitor_queries)
            # Confirm warm-up still makes progress after visitors finish.
            async with asyncio.timeout(5):
                while warm_answered < 2:
                    await asyncio.sleep(0.02)
        finally:
            stop_warm.set()
            await warm_task

    asyncio.run(exercise())
