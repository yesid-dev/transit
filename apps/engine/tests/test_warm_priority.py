"""Verify visitor priority, warm preemption switch, fairness, and edge cases."""

from __future__ import annotations

import asyncio
from datetime import date
from pathlib import Path
from threading import Event
from typing import Any, cast

import duckdb
import pytest
from test_engine import THURSDAY, _build_store, http
from uvicorn._types import ASGIReceiveEvent, ASGISendEvent, HTTPScope

from transit_engine.cancellation import QueryAbandoned, check_query, track_connection
from transit_engine.measures import Question, ask
from transit_engine.server import Engine
from transit_engine.store import Store


def _block_in_duckdb_until_interrupted(
    conn: duckdb.DuckDBPyConnection, entered_sql: Event, release: Event | None = None
) -> None:
    """Stay inside interruptible DuckDB SQL until interrupted or optionally released."""
    conn.execute("SELECT 1").fetchone()
    entered_sql.set()
    # Short SQL chunks keep worst-case cancel latency low even if stop() races with execute().
    for _ in range(400):
        check_query()
        if release is not None and release.is_set():
            return
        conn.execute(
            "SELECT count(*), sum(hash(i)) FROM range(0, 1000000) t(i)"
        ).fetchone()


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


def test_preempt_warm_is_off_by_default(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    sample = ask(synthetic_store, Question("punctuality", "alpha", THURSDAY, THURSDAY))

    async def run_once(*, enable_preempt: bool) -> tuple[int, dict[bytes, bytes], int]:
        entered_sql = Event()
        release = Event()

        def blocking_warm_ask(source: Store, question: Question) -> dict[str, Any]:
            if question.measure == "punctuality":
                with track_connection(source.connect()) as conn:
                    _block_in_duckdb_until_interrupted(conn, entered_sql, release)
            return sample

        monkeypatch.setattr("transit_engine.question_catalogue.ask", blocking_warm_ask)
        kwargs: dict[str, Any] = {"preempt_warm": True} if enable_preempt else {}
        app = Engine(synthetic_store, concurrency=1, queue_size=2, queue_wait_ms=1500, **kwargs)
        day_query = f"city=alpha&from={THURSDAY}&to={THURSDAY}"
        async with asyncio.timeout(5):
            warm = asyncio.create_task(
                http(
                    app,
                    "/measure",
                    f"{day_query}&measure=punctuality",
                    headers=((b"x-transit-warm", b"1"),),
                )
            )
            try:
                assert await asyncio.to_thread(entered_sql.wait, 5)
                visitor_status, _, _ = await http(
                    app, "/measure", f"{day_query}&measure=on_time"
                )
                assert visitor_status == 200
                if not enable_preempt:
                    assert not warm.done()
                    release.set()
                warm_status, warm_headers, _ = await warm
            finally:
                release.set()
            return warm_status, warm_headers, app.warm_yield_counts.get("preempted", 0)

    off_status, _, off_preempts = asyncio.run(run_once(enable_preempt=False))
    assert off_status == 200
    assert off_preempts == 0

    on_status, on_headers, on_preempts = asyncio.run(run_once(enable_preempt=True))
    assert on_status == 503
    assert on_headers[b"retry-after"] == b"2"
    assert on_headers[b"x-transit-warm-reason"] == b"preempted"
    assert on_preempts == 1


def test_visitor_heavy_question_preempts_in_flight_warm_query(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    sample = ask(synthetic_store, Question("punctuality", "alpha", THURSDAY, THURSDAY))
    entered_sql = Event()
    interrupted = Event()

    def blocking_warm_ask(source: Store, question: Question) -> dict[str, Any]:
        if question.measure == "punctuality":
            with track_connection(source.connect()) as conn:
                try:
                    _block_in_duckdb_until_interrupted(conn, entered_sql)
                except (QueryAbandoned, duckdb.InterruptException):
                    interrupted.set()
                    raise
        return sample

    monkeypatch.setattr("transit_engine.question_catalogue.ask", blocking_warm_ask)

    async def exercise() -> None:
        app = Engine(
            synthetic_store, concurrency=1, queue_size=1, queue_wait_ms=1500, preempt_warm=True
        )
        day_query = f"city=alpha&from={THURSDAY}&to={THURSDAY}"
        warm_headers = ((b"x-transit-warm", b"1"),)
        async with asyncio.timeout(5):
            warm = asyncio.create_task(
                http(app, "/measure", f"{day_query}&measure=punctuality", headers=warm_headers)
            )
            assert await asyncio.to_thread(entered_sql.wait, 5)
            visitor_status, _, _ = await http(
                app, "/measure", f"{day_query}&measure=waiting_and_gaps"
            )
            assert visitor_status == 200
            assert interrupted.is_set()
            warm_status, warm_headers_out, _ = await warm
            assert warm_status == 503
            assert warm_headers_out[b"retry-after"] == b"2"
            assert app.warm_yield_counts.get("preempted", 0) == 1
            assert not app._in_flight
            assert not app._warm_in_flight

    asyncio.run(exercise())


def test_visitor_catalogue_question_preempts_in_flight_warm_catalogue_query(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    entered_sql = Event()
    interrupted = Event()

    def blocking_schedule(
        source: Store, city: str, today: date, *, index: str
    ) -> dict[str, Any]:
        if city == "alpha":
            with track_connection(source.connect()) as conn:
                try:
                    _block_in_duckdb_until_interrupted(conn, entered_sql)
                except (QueryAbandoned, duckdb.InterruptException):
                    interrupted.set()
                    raise
        return {"route_shapes": {}, "routes": [{"id": "1"}], "index": index}

    monkeypatch.setattr("transit_engine.question_catalogue.schedule_index", blocking_schedule)

    async def exercise() -> None:
        app = Engine(
            synthetic_store, concurrency=1, queue_size=1, queue_wait_ms=1500, preempt_warm=True
        )
        warm_headers = ((b"x-transit-warm", b"1"),)
        async with asyncio.timeout(5):
            warm = asyncio.create_task(
                http(app, "/schedule-index", "city=alpha", headers=warm_headers)
            )
            assert await asyncio.to_thread(entered_sql.wait, 5)
            visitor_status, _, _ = await http(app, "/schedule-index", "city=firstday")
            assert visitor_status == 200
            assert interrupted.is_set()
            warm_status, warm_headers_out, _ = await warm
            assert warm_status == 503
            assert warm_headers_out[b"retry-after"] == b"2"
            assert app.warm_yield_counts.get("preempted", 0) == 1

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
        app = Engine(
            synthetic_store, concurrency=1, queue_size=1, queue_wait_ms=500, preempt_warm=True
        )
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


def test_warm_detached_stretch_yields_to_unrelated_visitor_and_is_not_cached(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    entered_sql = Event()
    interrupted = Event()
    stretch_calls = 0

    def blocking_stretch(source: Store, question: Question) -> dict[str, Any]:
        nonlocal stretch_calls
        if question.measure == "stretch_timing":
            stretch_calls += 1
            if stretch_calls == 1:
                with track_connection(source.connect()) as conn:
                    try:
                        _block_in_duckdb_until_interrupted(conn, entered_sql)
                    except (QueryAbandoned, duckdb.InterruptException):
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
        app = Engine(
            synthetic_store, concurrency=1, queue_size=1, queue_wait_ms=1500, preempt_warm=True
        )
        warm_qs = (
            f"city=alpha&from={THURSDAY}&to={THURSDAY}"
            "&measure=stretch_timing&group=stretch&view=map"
        )
        visitor_qs = f"city=beta&from={THURSDAY}&to={THURSDAY}&measure=waiting_and_gaps"
        async with asyncio.timeout(5):
            warm = asyncio.create_task(
                http(app, "/measure", warm_qs, headers=((b"x-transit-warm", b"1"),))
            )
            assert await asyncio.to_thread(entered_sql.wait, 5)
            visitor_status, _, _ = await http(app, "/measure", visitor_qs)
            assert visitor_status == 200
            assert interrupted.is_set()
            warm_status, warm_headers_out, _ = await warm
            assert warm_status == 503
            assert warm_headers_out[b"retry-after"] == b"2"
            assert not app._warm_stretches
            assert not app.stretch_pending
            # Cancelled warm stretch must not be stored in stretch_answers.
            assert stretch_calls == 1

            # A subsequent visitor re-executes (cache miss) and populates stretch_answers cleanly.
            second_status, _, _ = await http(app, "/measure", warm_qs)
            assert second_status == 200
            assert stretch_calls == 2
            # Third request is served from stretch_answers without calling ask again.
            third_status, _, _ = await http(app, "/measure", warm_qs)
            assert third_status == 200
            assert stretch_calls == 2

    asyncio.run(exercise())


def test_preempted_warm_query_returning_non_interrupt_error_still_answers_503(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    """If DuckDB raises an IO/runtime error during remote-read cancel, return 503 not 500."""
    started = Event()
    release = Event()
    stretch_calls = 0

    def io_error_on_cancel(source: Store, question: Question) -> dict[str, Any]:
        nonlocal stretch_calls
        if question.measure == "stretch_timing":
            stretch_calls += 1
            if stretch_calls == 1:
                started.set()
                assert release.wait(5)
                try:
                    check_query()
                except QueryAbandoned:
                    raise duckdb.IOException("simulated httpfs abort during cancel") from None
            return {"measure": question.measure, "info": [], "evidence": {"days_pending": []}}
        if question.measure == "punctuality":
            started.set()
            assert release.wait(5)
            try:
                check_query()
            except QueryAbandoned:
                raise duckdb.IOException("simulated httpfs abort during cancel") from None
        return {"measure": question.measure, "info": [], "evidence": {"days_pending": []}}

    monkeypatch.setattr("transit_engine.question_catalogue.ask", io_error_on_cancel)
    monkeypatch.setattr("transit_engine.server.ask", io_error_on_cancel)

    async def exercise() -> None:
        app = Engine(
            synthetic_store, concurrency=1, queue_size=2, queue_wait_ms=1000, preempt_warm=True
        )
        day_qs = f"city=alpha&from={THURSDAY}&to={THURSDAY}"
        warm_headers = ((b"x-transit-warm", b"1"),)

        # Case 1: coalesced warm query raising IOException after preemption -> 503 Retry-After: 2.
        warm = asyncio.create_task(
            http(app, "/measure", f"{day_qs}&measure=punctuality", headers=warm_headers)
        )
        try:
            assert await asyncio.to_thread(started.wait, 5)
            visitor = asyncio.create_task(http(app, "/measure", f"{day_qs}&measure=on_time"))
            await asyncio.sleep(0.02)
            release.set()
            (warm_status, warm_hdrs, _), (visitor_status, _, _) = await asyncio.gather(
                warm, visitor
            )
            assert visitor_status == 200
            assert warm_status == 503
            assert warm_hdrs[b"retry-after"] == b"2"
        finally:
            release.set()

        # Case 2: detached warm stretch raising IOException after preemption -> 503, not 500.
        started.clear()
        release.clear()
        stretch_qs = f"{day_qs}&measure=stretch_timing&group=stretch&view=map"
        warm_stretch = asyncio.create_task(
            http(app, "/measure", stretch_qs, headers=warm_headers)
        )
        try:
            assert await asyncio.to_thread(started.wait, 5)
            visitor2 = asyncio.create_task(
                http(app, "/measure", f"city=beta&from={THURSDAY}&to={THURSDAY}&measure=on_time")
            )
            await asyncio.sleep(0.02)
            release.set()
            (stretch_status, stretch_hdrs, _), (visitor2_status, _, _) = await asyncio.gather(
                warm_stretch, visitor2
            )
            assert visitor2_status == 200
            assert stretch_status == 503
            assert stretch_hdrs[b"retry-after"] == b"2"
            # Verify the failed/preempted warm stretch was not cached in stretch_answers.
            retry_status, _, _ = await http(app, "/measure", stretch_qs)
            assert retry_status == 200
            assert stretch_calls == 2
        finally:
            release.set()

    asyncio.run(exercise())


def test_cheap_visitor_requests_do_not_cancel_warm_or_trigger_cooldown(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    sample = ask(synthetic_store, Question("punctuality", "alpha", THURSDAY, THURSDAY))
    started = Event()
    release = Event()

    def slow_warm(source: Store, question: Question) -> dict[str, Any]:
        if question.measure == "punctuality":
            started.set()
            assert release.wait(5)
        return sample

    def fast_search(source: Store, city: str) -> dict[str, Any]:
        return {"city": city, "routes": []}

    monkeypatch.setattr("transit_engine.question_catalogue.ask", slow_warm)
    monkeypatch.setattr("transit_engine.question_catalogue.search_index", fast_search)
    monkeypatch.setattr(
        "transit_engine.server.ask",
        lambda _s, q: {"measure": q.measure, "info": [], "evidence": {"days_pending": []}},
    )

    async def exercise() -> None:
        app = Engine(
            synthetic_store,
            concurrency=1,
            queue_size=2,
            queue_wait_ms=200,
            warm_cooldown_ms=500,
            preempt_warm=True,
        )
        day_qs = f"city=alpha&from={THURSDAY}&to={THURSDAY}"
        warm_headers = ((b"x-transit-warm", b"1"),)

        # Populate a cached stretch answer first, then clear cooldown.
        stretch_qs = f"{day_qs}&measure=stretch_timing&group=stretch&view=map"
        assert (await http(app, "/measure", stretch_qs))[0] == 200
        app._warm_blocked_until = 0.0

        # While a warm query is running on heavy, cheap visitor routes must not cancel it.
        warm = asyncio.create_task(
            http(app, "/measure", f"{day_qs}&measure=punctuality", headers=warm_headers)
        )
        try:
            assert await asyncio.to_thread(started.wait, 5)
            assert (await http(app, "/data-health", day_qs))[0] == 200
            assert (await http(app, "/search-index", "city=alpha"))[0] == 200
            assert (await http(app, "/measure", stretch_qs))[0] == 200
            assert app._visitors_active == 0
            assert app._warm_blocked_until == 0.0
            assert not warm.done()
        finally:
            release.set()

        warm_status, _, _ = await warm
        assert warm_status == 200
        assert app.warm_yield_counts.get("preempted", 0) == 0

        # Warm admission stays immediately open after cheap visitor routes (no cooldown).
        next_warm, _, _ = await http(app, "/data-health", day_qs, headers=warm_headers)
        assert next_warm == 200

    asyncio.run(exercise())


def test_visitor_counter_resets_after_disconnect_and_error(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    started = Event()
    release = Event()

    def failing_or_blocking_ask(source: Store, question: Question) -> dict[str, Any]:
        if question.measure == "on_time":
            started.set()
            assert release.wait(5)
            return {"measure": "on_time", "info": [], "evidence": {"days_pending": []}}
        raise RuntimeError("boom")

    monkeypatch.setattr("transit_engine.question_catalogue.ask", failing_or_blocking_ask)

    async def exercise() -> None:
        app = Engine(synthetic_store, concurrency=1, queue_size=2, queue_wait_ms=200)
        day_qs = f"city=alpha&from={THURSDAY}&to={THURSDAY}"
        warm_headers = ((b"x-transit-warm", b"1"),)

        # Case 1: visitor errors (500) -> _visitors_active returns to 0 and warm succeeds.
        err_status, _, _ = await http(app, "/measure", f"{day_qs}&measure=late")
        assert err_status == 500
        assert app._visitors_active == 0
        assert (await http(app, "/data-health", day_qs, headers=warm_headers))[0] == 200

        # Case 2: visitor disconnects mid-query -> _visitors_active returns to 0 and warm succeeds.
        gone = asyncio.Event()
        scope = cast(
            HTTPScope,
            {
                "type": "http",
                "method": "GET",
                "path": "/measure",
                "headers": [],
                "query_string": f"{day_qs}&measure=on_time".encode(),
            },
        )

        async def receive() -> ASGIReceiveEvent:
            await gone.wait()
            return {"type": "http.disconnect"}

        async def send(_msg: ASGISendEvent) -> None:
            pass

        client = asyncio.create_task(app(scope, receive, send))
        try:
            assert await asyncio.to_thread(started.wait, 5)
            assert app._visitors_active == 1
            gone.set()
            await asyncio.wait_for(client, 3)
        finally:
            release.set()
        async with asyncio.timeout(3):
            while app.record.slots.locked():
                await asyncio.sleep(0.005)
        assert app._visitors_active == 0
        assert (await http(app, "/data-health", day_qs, headers=warm_headers))[0] == 200

    asyncio.run(exercise())


def test_visitor_joining_same_key_right_after_cancel_runs_fresh_and_gets_200(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = 0
    entered_sql = Event()

    def ask_with_cancel(source: Store, question: Question) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        if question.measure == "punctuality" and calls == 1:
            with track_connection(source.connect()) as conn:
                _block_in_duckdb_until_interrupted(conn, entered_sql)
        return {"measure": question.measure, "info": [], "evidence": {"days_pending": []}}

    monkeypatch.setattr("transit_engine.question_catalogue.ask", ask_with_cancel)

    async def exercise() -> None:
        app = Engine(
            synthetic_store, concurrency=1, queue_size=2, queue_wait_ms=1500, preempt_warm=True
        )
        day_qs = f"city=alpha&from={THURSDAY}&to={THURSDAY}"
        warm_qs = f"{day_qs}&measure=punctuality"
        other_qs = f"{day_qs}&measure=waiting_and_gaps"
        async with asyncio.timeout(5):
            warm = asyncio.create_task(
                http(app, "/measure", warm_qs, headers=((b"x-transit-warm", b"1"),))
            )
            assert await asyncio.to_thread(entered_sql.wait, 5)
            # Visitor A cancels warm; visitor B asks the same key in the same tick.
            v_other = asyncio.create_task(http(app, "/measure", other_qs))
            v_same = asyncio.create_task(http(app, "/measure", warm_qs))
            (s_warm, hdr_warm, _), (s_other, _, _), (s_same, _, _) = await asyncio.gather(
                warm, v_other, v_same
            )
            assert s_warm == 503 and hdr_warm[b"retry-after"] == b"2"
            assert s_other == 200
            assert s_same == 200
            assert calls >= 3

    asyncio.run(exercise())


def test_warm_header_requires_engine_token_and_yields_to_contending_visitors(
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

        def slow_heavy(source: Store, question: Question) -> dict[str, Any]:
            loop.call_soon_threadsafe(started.set)
            assert release.wait(5)
            return {"measure": question.measure, "info": [], "evidence": {"days_pending": []}}

        monkeypatch.setattr("transit_engine.question_catalogue.ask", slow_heavy)
        auth_header = (b"authorization", b"Bearer " + token)
        warm_headers = (auth_header, (b"x-transit-warm", b"1"))
        async with asyncio.timeout(5):
            visitor = asyncio.create_task(
                http(
                    app,
                    "/measure",
                    f"{day_query}&measure=waiting_and_gaps",
                    headers=(auth_header,),
                )
            )
            try:
                await started.wait()
                # Both heavy and catalogue warm work yield while a visitor holds the heavy lane.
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


def test_warm_cooldown_holds_off_warm_queries_after_contending_visitor_completes(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        "transit_engine.question_catalogue.ask",
        lambda _s, q: {"measure": q.measure, "info": [], "evidence": {"days_pending": []}},
    )

    async def exercise() -> None:
        app = Engine(
            synthetic_store,
            concurrency=1,
            queue_size=2,
            queue_wait_ms=100,
            warm_cooldown_ms=120,
        )
        day_query = f"city=alpha&from={THURSDAY}&to={THURSDAY}"
        visitor_status, _, _ = await http(app, "/measure", f"{day_query}&measure=on_time")
        assert visitor_status == 200

        warm_headers = ((b"x-transit-warm", b"1"),)
        held_status, held_headers, _ = await http(
            app, "/data-health", day_query, headers=warm_headers
        )
        assert held_status == 503
        assert held_headers[b"retry-after"] == b"2"
        assert held_headers[b"x-transit-warm-reason"] == b"cooldown"
        assert app.warm_yield_counts.get("cooldown", 0) == 1

        await asyncio.sleep(0.14)
        resumed_status, _, _ = await http(app, "/data-health", day_query, headers=warm_headers)
        assert resumed_status == 200

    asyncio.run(exercise())


def test_warm_refused_on_catalogue_while_visitor_runs_record_query(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Fails on main by behaviour: main only blocked warm on heavy, not on catalogue."""
    started = Event()
    release = Event()

    def slow_record(source: Store, question: Question) -> dict[str, Any]:
        if question.measure == "on_time":
            started.set()
            assert release.wait(5)
        return {"measure": question.measure, "info": [], "evidence": {"days_pending": []}}

    def slow_warm_schedule(
        source: Store, city: str, today: date, *, index: str
    ) -> dict[str, Any]:
        return {"route_shapes": {}, "routes": [{"id": "1"}], "index": index}

    monkeypatch.setattr("transit_engine.question_catalogue.ask", slow_record)
    monkeypatch.setattr("transit_engine.question_catalogue.schedule_index", slow_warm_schedule)

    async def exercise() -> None:
        # Uses only constructor args present on main so this test fails on main by behaviour alone.
        app = Engine(synthetic_store, concurrency=1, queue_size=1, queue_wait_ms=100)
        day_qs = f"city=alpha&from={THURSDAY}&to={THURSDAY}"
        visitor = asyncio.create_task(http(app, "/measure", f"{day_qs}&measure=on_time"))
        try:
            assert await asyncio.to_thread(started.wait, 5)
            warm_status, warm_headers, _ = await http(
                app, "/schedule-index", "city=alpha", headers=((b"x-transit-warm", b"1"),)
            )
            assert warm_status == 503
            assert warm_headers[b"retry-after"] == b"2"
        finally:
            release.set()
        assert (await visitor)[0] == 200

    asyncio.run(exercise())


def test_concurrent_warm_up_never_causes_visitor_503s_at_concurrency_one(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Fails on main by behaviour: warm scan exceeds queue_wait_ms unless preempted."""
    entered_sql = Event()

    def timed_ask(source: Store, question: Question) -> dict[str, Any]:
        if question.measure == "punctuality":
            with track_connection(source.connect()) as conn:
                _block_in_duckdb_until_interrupted(conn, entered_sql)
        return {"measure": question.measure, "info": [], "evidence": {"days_pending": []}}

    monkeypatch.setattr("transit_engine.question_catalogue.ask", timed_ask)

    async def exercise() -> None:
        app = Engine(
            synthetic_store,
            concurrency=1,
            queue_size=1,
            queue_wait_ms=150,
            preempt_warm=True,
        )
        day_qs = f"from={THURSDAY}&to={THURSDAY}"
        warm_task = asyncio.create_task(
            http(
                app,
                "/measure",
                f"city=alpha&{day_qs}&measure=punctuality",
                headers=((b"x-transit-warm", b"1"),),
            )
        )
        assert await asyncio.to_thread(entered_sql.wait, 5)
        visitor_statuses = [
            (await http(app, "/measure", f"city=alpha&{day_qs}&measure=waiting_and_gaps"))[0],
            (await http(app, "/measure", f"city=firstday&{day_qs}&measure=waiting_and_gaps"))[0],
            (await http(app, "/measure", f"city=beta&{day_qs}&measure=on_time"))[0],
        ]
        assert visitor_statuses == [200, 200, 200]
        warm_status, warm_hdrs, _ = await warm_task
        assert warm_status == 503
        assert warm_hdrs[b"retry-after"] == b"2"
        assert warm_hdrs[b"x-transit-warm-reason"] == b"preempted"

    asyncio.run(exercise())


def test_warm_starvation_admits_aged_request_only_when_same_lane_is_idle(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    record_started = Event()
    record_release = Event()
    heavy_started = Event()
    heavy_release = Event()

    def slow_ask(source: Store, question: Question) -> dict[str, Any]:
        if question.measure == "on_time":
            record_started.set()
            assert record_release.wait(5)
        elif question.measure == "waiting_and_gaps":
            heavy_started.set()
            assert heavy_release.wait(5)
        return {"measure": question.measure, "info": [], "evidence": {"days_pending": []}}

    monkeypatch.setattr("transit_engine.question_catalogue.ask", slow_ask)

    async def exercise() -> None:
        app = Engine(
            synthetic_store,
            concurrency=1,
            queue_size=2,
            queue_wait_ms=200,
            warm_cooldown_ms=2000,
            warm_starvation_ms=100,
        )
        day_qs = f"city=alpha&from={THURSDAY}&to={THURSDAY}"
        warm_hdr = ((b"x-transit-warm", b"1"),)

        # While a visitor holds record, warm on heavy is initially refused, then admitted once aged.
        record_visitor = asyncio.create_task(http(app, "/measure", f"{day_qs}&measure=on_time"))
        try:
            assert await asyncio.to_thread(record_started.wait, 5)
            status1, hdrs1, _ = await http(
                app, "/measure", f"{day_qs}&measure=punctuality", headers=warm_hdr
            )
            assert status1 == 503
            assert hdrs1[b"retry-after"] == b"2"
            assert hdrs1[b"x-transit-warm-reason"] == b"visitor_active"

            await asyncio.sleep(0.12)
            status2, _, _ = await http(
                app, "/measure", f"{day_qs}&measure=punctuality", headers=warm_hdr
            )
            assert status2 == 200
        finally:
            record_release.set()
        assert (await record_visitor)[0] == 200

        # While a visitor holds heavy itself, even an aged warm query on heavy is still refused.
        heavy_visitor = asyncio.create_task(
            http(app, "/measure", f"{day_qs}&measure=waiting_and_gaps")
        )
        try:
            assert await asyncio.to_thread(heavy_started.wait, 5)
            s_busy1, h_busy1, _ = await http(
                app, "/measure", f"{day_qs}&measure=punctuality", headers=warm_hdr
            )
            assert s_busy1 == 503
            assert h_busy1[b"x-transit-warm-reason"] == b"lane_busy"

            await asyncio.sleep(0.12)
            s_busy2, h_busy2, _ = await http(
                app, "/measure", f"{day_qs}&measure=punctuality", headers=warm_hdr
            )
            assert s_busy2 == 503
            assert h_busy2[b"x-transit-warm-reason"] == b"lane_busy"
        finally:
            heavy_release.set()
        assert (await heavy_visitor)[0] == 200

    asyncio.run(exercise())


def test_concurrency_two_admits_warm_alongside_one_visitor_and_yields_at_two(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    started_one = Event()
    started_two = Event()
    release = Event()

    def slow_ask(source: Store, question: Question) -> dict[str, Any]:
        if question.measure == "on_time":
            started_one.set()
            assert release.wait(5)
        elif question.measure == "late":
            started_two.set()
            assert release.wait(5)
        return {"measure": question.measure, "info": [], "evidence": {"days_pending": []}}

    monkeypatch.setattr("transit_engine.question_catalogue.ask", slow_ask)

    async def exercise() -> None:
        app = Engine(
            synthetic_store,
            concurrency=2,
            queue_size=2,
            queue_wait_ms=200,
            warm_cooldown_ms=2000,
            warm_starvation_ms=2000,
        )
        day_qs = f"city=alpha&from={THURSDAY}&to={THURSDAY}"
        warm_hdr = ((b"x-transit-warm", b"1"),)
        v1 = asyncio.create_task(http(app, "/measure", f"{day_qs}&measure=on_time"))
        v2: asyncio.Task[Any] | None = None
        try:
            assert await asyncio.to_thread(started_one.wait, 5)
            # One visitor on concurrency=2 leaves spare capacity: warm runs immediately.
            warm_ok, _, _ = await http(
                app, "/measure", f"{day_qs}&measure=punctuality", headers=warm_hdr
            )
            assert warm_ok == 200

            v2 = asyncio.create_task(http(app, "/measure", f"{day_qs}&measure=late"))
            assert await asyncio.to_thread(started_two.wait, 5)
            # Two active visitors reach capacity: warm yields with visitor_active.
            warm_busy, warm_hdrs, _ = await http(
                app, "/measure", f"{day_qs}&measure=punctuality", headers=warm_hdr
            )
            assert warm_busy == 503
            assert warm_hdrs[b"x-transit-warm-reason"] == b"visitor_active"
        finally:
            release.set()
        assert (await v1)[0] == 200
        if v2 is not None:
            assert (await v2)[0] == 200

    asyncio.run(exercise())
