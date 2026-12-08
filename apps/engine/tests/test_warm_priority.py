"""Verify visitor priority, warm preemption switch, fairness, and edge cases."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from datetime import date
from pathlib import Path
from threading import Event
from time import monotonic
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


async def _until(condition: Callable[[], bool]) -> None:
    """Poll, within a limit, for an effect the Engine shows."""
    async with asyncio.timeout(5):
        while not condition():
            await asyncio.sleep(0.005)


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
        release = Event() if not enable_preempt else None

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
                if release is not None:
                    assert not warm.done()
                    release.set()
                warm_status, warm_headers, _ = await warm
            finally:
                if release is not None:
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
    bystander_started = Event()
    release = Event()

    def slow_ask(source: Store, question: Question) -> dict[str, Any]:
        nonlocal calls
        if question.measure == "punctuality":
            calls += 1
            started.set()
            assert release.wait(5)
        return sample

    def slow_schedule(source: Store, city: str, today: date, *, index: str) -> dict[str, Any]:
        bystander_started.set()
        assert release.wait(5)
        check_query()
        return {"route_shapes": {}, "routes": [{"id": "1"}], "index": index}

    monkeypatch.setattr("transit_engine.question_catalogue.ask", slow_ask)
    monkeypatch.setattr("transit_engine.question_catalogue.schedule_index", slow_schedule)

    async def exercise() -> None:
        app = Engine(
            synthetic_store, concurrency=1, queue_size=1, queue_wait_ms=500, preempt_warm=True
        )
        day_qs = f"city=alpha&from={THURSDAY}&to={THURSDAY}"
        qs = f"{day_qs}&measure=punctuality"
        warm_headers = ((b"x-transit-warm", b"1"),)
        warm = asyncio.create_task(http(app, "/measure", qs, headers=warm_headers))
        bystander = asyncio.create_task(
            http(app, "/schedule-index", "city=alpha", headers=warm_headers)
        )
        try:
            assert await asyncio.to_thread(started.wait, 5)
            assert await asyncio.to_thread(bystander_started.wait, 5)
            visitor = asyncio.create_task(http(app, "/measure", qs))
            # The visitor joins the warm query and, in the same step, preempts the bystander.
            await _until(lambda: app.warm_yield_counts.get("preempted", 0) == 1)
            # The joined query now has visitor priority: another visitor does not preempt it.
            assert (await http(app, "/measure", f"{day_qs}&measure=on_time"))[0] == 200
            assert app.warm_yield_counts.get("preempted", 0) == 1
            release.set()
            (warm_status, _, warm_body), (visitor_status, _, visitor_body) = (
                await asyncio.gather(warm, visitor)
            )
            assert (await bystander)[0] == 503
            assert calls == 1
            assert warm_status == visitor_status == 200
            assert warm_body == visitor_body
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
            await _until(lambda: app.warm_yield_counts.get("preempted", 0) == 1)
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
            await _until(lambda: app.warm_yield_counts.get("preempted", 0) == 2)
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


def test_cheap_visitor_requests_do_not_preempt_warm(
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
            preempt_warm=True,
        )
        day_qs = f"city=alpha&from={THURSDAY}&to={THURSDAY}"
        warm_headers = ((b"x-transit-warm", b"1"),)

        # Populate a cached stretch answer first.
        stretch_qs = f"{day_qs}&measure=stretch_timing&group=stretch&view=map"
        assert (await http(app, "/measure", stretch_qs))[0] == 200

        # While a warm query runs on heavy, cheap/small-store/cached routes must not cancel it.
        warm = asyncio.create_task(
            http(app, "/measure", f"{day_qs}&measure=punctuality", headers=warm_headers)
        )
        try:
            assert await asyncio.to_thread(started.wait, 5)
            assert (await http(app, "/data-health", day_qs))[0] == 200
            assert (await http(app, "/search-index", "city=alpha"))[0] == 200
            assert (await http(app, "/measure", stretch_qs))[0] == 200
            assert app._visitors_active == 0
            assert not warm.done()
        finally:
            release.set()

        warm_status, _, _ = await warm
        assert warm_status == 200
        assert app.warm_yield_counts.get("preempted", 0) == 0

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


def test_warm_header_requires_engine_token_and_reports_refusal_reasons(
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
                # Warm heavy work yields with lane_busy while a visitor holds the heavy lane.
                status, hdrs, _ = await http(app, "/data-health", day_query, headers=warm_headers)
                assert status == 503
                assert hdrs[b"retry-after"] == b"2"
                assert hdrs[b"x-transit-warm-reason"] == b"lane_busy"
            finally:
                release.set()
            visitor_status, _, _ = await visitor
            assert visitor_status == 200

    asyncio.run(exercise())


def test_warm_admission_preserves_main_record_lane_rule(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Fails if the Record-lane rule is relaxed: heavy warm never starts while Record is busy."""
    record_started = Event()
    record_release = Event()
    started_one = Event()
    started_two = Event()
    c2_release = Event()

    def slow_ask(source: Store, question: Question) -> dict[str, Any]:
        if question.measure == "on_time":
            record_started.set()
            started_one.set()
            assert (record_release if not c2_release.is_set() else c2_release).wait(5)
        elif question.measure == "late":
            started_two.set()
            assert c2_release.wait(5)
        return {"measure": question.measure, "info": [], "evidence": {"days_pending": []}}

    def fast_schedule(
        source: Store, city: str, today: date, *, index: str
    ) -> dict[str, Any]:
        return {"route_shapes": {}, "routes": [{"id": "1"}], "index": index}

    skipped_s = 0.0
    monkeypatch.setattr("transit_engine.server.monotonic", lambda: monotonic() + skipped_s)
    monkeypatch.setattr("transit_engine.question_catalogue.ask", slow_ask)
    monkeypatch.setattr("transit_engine.question_catalogue.schedule_index", fast_schedule)
    monkeypatch.setattr(
        "transit_engine.server.ask",
        lambda _s, q: {"measure": q.measure, "info": [], "evidence": {"days_pending": []}},
    )

    async def exercise() -> None:
        nonlocal skipped_s
        day_qs = f"city=alpha&from={THURSDAY}&to={THURSDAY}"
        warm_hdr = ((b"x-transit-warm", b"1"),)
        stretch_qs = f"{day_qs}&measure=stretch_timing&group=stretch&view=map"

        # Concurrency 1: while a visitor holds Record, heavy warm (measure and stretch) is always
        # refused with record_busy, with no aging relaxation, while catalogue warm still runs.
        app_c1 = Engine(synthetic_store, concurrency=1, queue_size=2, queue_wait_ms=200)
        visitor = asyncio.create_task(http(app_c1, "/measure", f"{day_qs}&measure=on_time"))
        try:
            assert await asyncio.to_thread(record_started.wait, 5)
            for _ in range(2):
                s_meas, h_meas, _ = await http(
                    app_c1, "/measure", f"{day_qs}&measure=punctuality", headers=warm_hdr
                )
                assert s_meas == 503
                assert h_meas[b"retry-after"] == b"2"
                assert h_meas[b"x-transit-warm-reason"] == b"record_busy"

                s_stretch, h_stretch, _ = await http(
                    app_c1, "/measure", stretch_qs, headers=warm_hdr
                )
                assert s_stretch == 503
                assert h_stretch[b"retry-after"] == b"2"
                assert h_stretch[b"x-transit-warm-reason"] == b"record_busy"

                skipped_s += 3600

            # The catalogue lane is independent of Record.
            s_cat, _, _ = await http(app_c1, "/schedule-index", "city=alpha", headers=warm_hdr)
            assert s_cat == 200
        finally:
            record_release.set()
        assert (await visitor)[0] == 200
        assert app_c1.warm_yield_counts.get("record_busy", 0) == 4

        # Immediately after the visitor finishes (no cooldown), heavy warm is admitted again.
        s_after, _, _ = await http(
            app_c1, "/measure", f"{day_qs}&measure=punctuality", headers=warm_hdr
        )
        assert s_after == 200

        # Concurrency 2: 1 visitor on Record leaves a free slot (warm admitted); 2 visitors busy
        # Record (warm refused with record_busy).
        started_one.clear()
        started_two.clear()
        record_release.clear()
        app_c2 = Engine(synthetic_store, concurrency=2, queue_size=2, queue_wait_ms=200)
        v1 = asyncio.create_task(http(app_c2, "/measure", f"{day_qs}&measure=on_time"))
        v2: asyncio.Task[Any] | None = None
        try:
            assert await asyncio.to_thread(started_one.wait, 5)
            s_c2_one, _, _ = await http(
                app_c2, "/measure", f"{day_qs}&measure=punctuality", headers=warm_hdr
            )
            assert s_c2_one == 200

            v2 = asyncio.create_task(http(app_c2, "/measure", f"{day_qs}&measure=late"))
            assert await asyncio.to_thread(started_two.wait, 5)
            s_c2_two, h_c2_two, _ = await http(
                app_c2, "/measure", f"{day_qs}&measure=punctuality", headers=warm_hdr
            )
            assert s_c2_two == 503
            assert h_c2_two[b"retry-after"] == b"2"
            assert h_c2_two[b"x-transit-warm-reason"] == b"record_busy"
        finally:
            record_release.set()
            c2_release.set()
        assert (await v1)[0] == 200
        if v2 is not None:
            assert (await v2)[0] == 200

    asyncio.run(exercise())


def test_concurrent_warm_up_never_causes_visitor_503s_at_concurrency_one(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A warm scan outlasts queue_wait_ms, so visitors get a turn only if it is preempted."""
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
