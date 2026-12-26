"""A crawler's question waits behind people's, from the request header to the lane."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from threading import Event
from typing import Any, cast

import pytest
from test_engine import THURSDAY, http
from test_warm_priority import _until, synthetic_store

from transit_engine.lanes import Ticket
from transit_engine.measures import Question
from transit_engine.server import Engine
from transit_engine.store import Store

__all__ = ["synthetic_store"]

DAY = f"city=alpha&from={THURSDAY}&to={THURSDAY}"
CRAWLER = ((b"x-transit-crawler", b"1"),)
WARM = ((b"x-transit-warm", b"1"),)
STRETCH = f"{DAY}&measure=stretch_timing&group=stretch&view=map"


def _gated_answers(
    monkeypatch: pytest.MonkeyPatch, held: str
) -> tuple[list[str], Event, Event]:
    """Answers that note their order; the held measure waits for its gate."""
    asked: list[str] = []
    started, gate = Event(), Event()

    def answer(source: Store, question: Question) -> dict[str, Any]:
        asked.append(question.measure)
        if question.measure == held:
            started.set()
            assert gate.wait(5)
        return {"measure": question.measure, "info": [], "evidence": {"days_pending": []}}

    monkeypatch.setattr("transit_engine.question_catalogue.ask", answer)
    return asked, started, gate


def _run(exercise: Callable[[], Any]) -> None:
    async def limited() -> None:
        async with asyncio.timeout(10):
            await exercise()

    asyncio.run(limited())


def test_a_persons_question_passes_a_waiting_crawlers(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    asked, started, gate = _gated_answers(monkeypatch, "punctuality")

    async def exercise() -> None:
        app = Engine(synthetic_store, concurrency=1, queue_size=4, queue_wait_ms=5000)
        first = asyncio.create_task(http(app, "/measure", f"{DAY}&measure=punctuality"))
        assert await asyncio.to_thread(started.wait, 5)
        crawler = asyncio.create_task(
            http(app, "/measure", f"{DAY}&measure=on_time", headers=CRAWLER)
        )
        await _until(lambda: app.record.waiting == 1)
        person = asyncio.create_task(http(app, "/measure", f"{DAY}&measure=late"))
        await _until(lambda: app.record.waiting == 2)
        gate.set()
        answers = await asyncio.gather(first, crawler, person)
        assert [status for status, _, _ in answers] == [200, 200, 200]
        assert asked == ["punctuality", "late", "on_time"]

    _run(exercise)


def test_a_person_who_asks_what_a_crawler_waits_for_moves_it_forward(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    asked, started, gate = _gated_answers(monkeypatch, "punctuality")

    async def exercise() -> None:
        app = Engine(synthetic_store, concurrency=1, queue_size=4, queue_wait_ms=5000)
        first = asyncio.create_task(http(app, "/measure", f"{DAY}&measure=punctuality"))
        assert await asyncio.to_thread(started.wait, 5)
        for measure in ("on_time", "late"):
            asks.append(
                asyncio.create_task(
                    http(app, "/measure", f"{DAY}&measure={measure}", headers=CRAWLER)
                )
            )
            await _until(lambda: app.record.waiting == len(asks))
        asks.append(asyncio.create_task(http(app, "/measure", f"{DAY}&measure=late")))
        await _until(lambda: any(entry.waiters == 2 for entry in app._in_flight.values()))
        gate.set()
        answers = await asyncio.gather(first, *asks)
        assert {status for status, _, _ in answers} == {200}
        # One query for the crawler and the person together, before the older crawler question.
        assert asked == ["punctuality", "late", "on_time"]

    asks: list[asyncio.Task[Any]] = []
    _run(exercise)


def test_a_crawler_turned_away_hears_that_the_line_is_full(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, started, gate = _gated_answers(monkeypatch, "punctuality")

    async def exercise() -> None:
        app = Engine(synthetic_store, concurrency=1, queue_size=1, queue_wait_ms=5000)
        first = asyncio.create_task(http(app, "/measure", f"{DAY}&measure=punctuality"))
        assert await asyncio.to_thread(started.wait, 5)
        crawler = asyncio.create_task(
            http(app, "/measure", f"{DAY}&measure=on_time", headers=CRAWLER)
        )
        await _until(lambda: app.record.waiting == 1)
        person = asyncio.create_task(http(app, "/measure", f"{DAY}&measure=late"))
        status, headers, _ = await crawler
        assert status == 503
        assert headers[b"x-transit-busy-reason"] == b"full"
        gate.set()
        assert (await first)[0] == (await person)[0] == 200
        assert app.busy.snapshot()["refused"] == 0

    _run(exercise)


@pytest.mark.parametrize("headers", [(), CRAWLER], ids=["person", "crawler"])
def test_warm_up_yields_to_people_and_not_to_crawlers(
    synthetic_store: Store,
    monkeypatch: pytest.MonkeyPatch,
    headers: tuple[tuple[bytes, bytes], ...],
) -> None:
    _, started, gate = _gated_answers(monkeypatch, "punctuality")

    async def exercise() -> None:
        app = Engine(
            synthetic_store, concurrency=1, queue_size=4, queue_wait_ms=5000, preempt_warm=True
        )
        warm = asyncio.create_task(
            http(app, "/measure", f"{DAY}&measure=punctuality", headers=WARM)
        )
        assert await asyncio.to_thread(started.wait, 5)
        assert (await http(app, "/measure", f"{DAY}&measure=late", headers=headers))[0] == 200
        assert app.warm_yield_counts.get("preempted", 0) == (0 if headers else 1)
        gate.set()
        assert (await warm)[0] == (200 if headers else 503)

    _run(exercise)


def test_heavy_questions_keep_their_own_places_and_memory(synthetic_store: Store) -> None:
    app = Engine(
        synthetic_store,
        concurrency=3,
        queue_size=32,
        queue_wait_ms=5000,
        heavy_concurrency=1,
        heavy_threads=2,
        heavy_memory_mib=3072,
    )
    assert (app.record.concurrency, app.heavy.concurrency) == (3, 1)
    assert (app.heavy_store.threads, app.heavy_store.memory_mib) == (2, 3072)
    assert app.store.memory_mib == synthetic_store.memory_mib
    # Without its own settings the heavy lane follows the ordinary one, as the backup does.
    plain = Engine(synthetic_store, concurrency=2, queue_size=4, queue_wait_ms=100)
    assert (plain.heavy.concurrency, plain.heavy_store) == (2, plain.store)


@pytest.mark.parametrize("moment", ["its wait ended", "a person took its spot"])
def test_a_person_never_gets_the_refusal_of_a_crawler(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch, moment: str
) -> None:
    asked, started, gate = _gated_answers(monkeypatch, "punctuality")

    async def exercise() -> None:
        app = Engine(synthetic_store, concurrency=1, queue_size=1, queue_wait_ms=5000)
        first = asyncio.create_task(http(app, "/measure", f"{DAY}&measure=punctuality"))
        assert await asyncio.to_thread(started.wait, 5)
        crawler = asyncio.create_task(
            http(app, "/measure", f"{DAY}&measure=late", headers=CRAWLER)
        )
        await _until(lambda: app.record.waiting == 1)
        ticket = next(entry.ticket for entry in app._in_flight.values() if entry.ticket.crawler)
        make_key = app._singleflight_key

        def key_as_the_crawler_leaves(*args: Any) -> tuple[Any, ...]:
            # The person looks for a question to share in the very moment the crawler loses it.
            if not ticket.turned_away:
                if moment == "its wait ended":
                    cast(Any, ticket._limit)._on_timeout()
                else:
                    assert app.record._make_room(Ticket())
            return make_key(*args)

        monkeypatch.setattr(app, "_singleflight_key", key_as_the_crawler_leaves)
        person = asyncio.create_task(http(app, "/measure", f"{DAY}&measure=late"))
        assert (await crawler)[0] == 503
        gate.set()
        assert (await first)[0] == (await person)[0] == 200
        assert asked == ["punctuality", "late"]
        assert app.busy.snapshot()["refused"] == 0

    _run(exercise)


def test_a_warm_up_query_that_a_crawler_joined_is_a_crawlers_query(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, started, gate = _gated_answers(monkeypatch, "punctuality")

    async def exercise() -> None:
        app = Engine(
            synthetic_store, concurrency=1, queue_size=4, queue_wait_ms=5000, preempt_warm=True
        )
        same = f"{DAY}&measure=punctuality"
        warm = asyncio.create_task(http(app, "/measure", same, headers=WARM))
        assert await asyncio.to_thread(started.wait, 5)
        (entry,) = app._in_flight.values()
        crawler = asyncio.create_task(http(app, "/measure", same, headers=CRAWLER))
        await _until(lambda: entry.crawlers_waiting == 1)
        assert (await http(app, "/measure", f"{DAY}&measure=late"))[0] == 200
        assert app.warm_yield_counts.get("preempted", 0) == 0
        gate.set()
        assert (await warm)[0] == (await crawler)[0] == 200

    _run(exercise)


async def _leave(caller: asyncio.Task[Any]) -> None:
    caller.cancel()
    await asyncio.gather(caller, return_exceptions=True)


@pytest.mark.parametrize("visitor", [(), CRAWLER], ids=["person", "crawler"])
@pytest.mark.parametrize("who_leaves", ["warm-up", "the visitor"])
def test_a_query_yields_only_while_warm_up_alone_waits_for_it(
    synthetic_store: Store,
    monkeypatch: pytest.MonkeyPatch,
    visitor: tuple[tuple[bytes, bytes], ...],
    who_leaves: str,
) -> None:
    _, started, gate = _gated_answers(monkeypatch, "punctuality")

    async def exercise() -> None:
        app = Engine(
            synthetic_store, concurrency=1, queue_size=4, queue_wait_ms=5000, preempt_warm=True
        )
        same = f"{DAY}&measure=punctuality"
        warm = asyncio.create_task(http(app, "/measure", same, headers=WARM))
        assert await asyncio.to_thread(started.wait, 5)
        (entry,) = app._in_flight.values()
        assert entry in app._warm_in_flight
        joined = asyncio.create_task(http(app, "/measure", same, headers=visitor))
        await _until(lambda: entry.visitors_waiting == 1)
        assert entry not in app._warm_in_flight
        stays = joined if who_leaves == "warm-up" else warm
        await _leave(warm if who_leaves == "warm-up" else joined)
        assert (entry in app._warm_in_flight) == (stays is warm)
        assert (await http(app, "/measure", f"{DAY}&measure=late"))[0] == 200
        assert app.warm_yield_counts.get("preempted", 0) == (1 if stays is warm else 0)
        gate.set()
        status, headers, _ = await stays
        assert status == (503 if stays is warm else 200)
        assert headers.get(b"x-transit-warm-reason") == (b"preempted" if stays is warm else None)
        assert (app.heavy.running, app.heavy.waiting, app._visitors_active) == (0, 0, 0)

    _run(exercise)


@pytest.mark.parametrize("visitor", [(), CRAWLER], ids=["person", "crawler"])
def test_warm_up_never_stays_in_line_for_a_visitor_who_left(
    synthetic_store: Store,
    monkeypatch: pytest.MonkeyPatch,
    visitor: tuple[tuple[bytes, bytes], ...],
) -> None:
    asked, started, gate = _gated_answers(monkeypatch, "on_time")

    async def exercise() -> None:
        app = Engine(
            synthetic_store, concurrency=1, queue_size=4, queue_wait_ms=60_000, preempt_warm=True
        )
        running = asyncio.create_task(http(app, "/measure", f"{DAY}&measure=on_time"))
        assert await asyncio.to_thread(started.wait, 5)
        same = f"{DAY}&measure=late"
        queued = asyncio.create_task(http(app, "/measure", same, headers=visitor))
        await _until(lambda: app.record.waiting == 1)
        entry = next(entry for entry in app._in_flight.values() if entry.ticket._turn is not None)
        warm = asyncio.create_task(http(app, "/measure", same, headers=WARM))
        await _until(lambda: entry.warm_waiting == 1)
        await _leave(queued)
        # At once, and not when the wait of a minute ends.
        status, headers, _ = await asyncio.wait_for(warm, 2)
        assert status == 503
        assert headers[b"x-transit-warm-reason"] in (b"lane_busy", b"preempted")
        assert app.record.waiting == 0
        assert app.busy.snapshot()["refused"] == 0
        gate.set()
        assert (await running)[0] == 200
        assert asked == ["on_time"]

    _run(exercise)


@pytest.mark.parametrize("warm_leaves", [False, True])
def test_a_network_question_that_a_crawler_joined_no_longer_yields(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch, warm_leaves: bool
) -> None:
    started, gate = Event(), Event()

    def stretch(source: Store, question: Question) -> dict[str, Any]:
        started.set()
        assert gate.wait(5)
        return {"measure": question.measure, "info": [], "evidence": {"days_pending": []}}

    monkeypatch.setattr("transit_engine.server.ask", stretch)
    _gated_answers(monkeypatch, "none")

    async def exercise() -> None:
        app = Engine(
            synthetic_store, concurrency=1, queue_size=4, queue_wait_ms=5000, preempt_warm=True
        )
        warm = asyncio.create_task(http(app, "/measure", STRETCH, headers=WARM))
        assert await asyncio.to_thread(started.wait, 5)
        assert app._warm_stretches
        crawler = asyncio.create_task(http(app, "/measure", STRETCH, headers=CRAWLER))
        await _until(lambda: not app._warm_stretches)
        if warm_leaves:
            await _leave(warm)
        assert (await http(app, "/measure", f"{DAY}&measure=late"))[0] == 200
        assert app.warm_yield_counts.get("preempted", 0) == 0
        gate.set()
        assert (await crawler)[0] == 200
        if not warm_leaves:
            assert (await warm)[0] == 200

    _run(exercise)


@pytest.mark.parametrize("measure", ["punctuality", "early"], ids=["heavy", "ordinary"])
def test_warm_up_runs_while_only_crawlers_wait(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch, measure: str
) -> None:
    _, started, gate = _gated_answers(monkeypatch, "on_time")

    async def exercise() -> None:
        app = Engine(synthetic_store, concurrency=2, queue_size=4, queue_wait_ms=5000)
        running = asyncio.create_task(
            http(app, "/measure", f"{DAY}&measure=on_time", headers=CRAWLER)
        )
        assert await asyncio.to_thread(started.wait, 5)
        waiting = asyncio.create_task(
            http(app, "/measure", f"{DAY}&measure=late", headers=CRAWLER)
        )
        await _until(lambda: app.record.waiting == 1)
        warm = await http(app, "/measure", f"{DAY}&measure={measure}", headers=WARM)
        assert warm[0] == 200
        gate.set()
        assert (await running)[0] == (await waiting)[0] == 200

    _run(exercise)


@pytest.mark.parametrize("places", [1, 2])
def test_a_network_question_asked_twice_in_line_runs_once(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch, places: int
) -> None:
    ran: list[int] = []

    def stretch(source: Store, question: Question) -> dict[str, Any]:
        ran.append(source.memory_mib)
        return {"measure": question.measure, "info": [], "evidence": {"days_pending": []}}

    monkeypatch.setattr("transit_engine.server.ask", stretch)

    async def exercise() -> None:
        app = Engine(
            synthetic_store,
            concurrency=places,
            queue_size=4,
            queue_wait_ms=5000,
            heavy_memory_mib=77,
        )
        for _ in range(places):
            assert (await app.heavy.acquire())[0]
        asks = [
            asyncio.create_task(http(app, "/measure", STRETCH, headers=headers))
            for headers in (CRAWLER, (), ())
        ]
        await _until(lambda: app.heavy.waiting == 3)
        for _ in range(places):
            app.heavy.release()
        answers = await asyncio.gather(*asks)
        assert {status for status, _, _ in answers} == {200}
        assert ran == [77]
        assert (app.heavy.running, app.heavy.waiting) == (0, 0)
        assert app._visitors_active == 0
        # They waited in line, and their timing says so.
        assert all(headers[b"x-engine-queued"] == b"true" for _, headers, _ in answers)

    _run(exercise)


def test_heavy_questions_are_asked_with_the_heavy_memory(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    memory: dict[str, int] = {}

    def answer(source: Store, question: Question) -> dict[str, Any]:
        memory[question.measure] = source.memory_mib
        return {"measure": question.measure, "info": [], "evidence": {"days_pending": []}}

    monkeypatch.setattr("transit_engine.question_catalogue.ask", answer)
    monkeypatch.setattr("transit_engine.question_catalogue.is_heavy", lambda q: q.measure == "late")

    async def exercise() -> None:
        app = Engine(
            synthetic_store, concurrency=1, queue_size=4, queue_wait_ms=5000, heavy_memory_mib=77
        )
        for measure in ("late", "on_time"):
            assert (await http(app, "/measure", f"{DAY}&measure={measure}"))[0] == 200
        assert memory["on_time"] == app.store.memory_mib
        assert memory["late"] == 77

    _run(exercise)


@pytest.mark.parametrize("visitor", [(), CRAWLER], ids=["person", "crawler"])
def test_warm_up_left_alone_on_a_side_lane_yields_to_the_person_behind_it(
    synthetic_store: Store,
    monkeypatch: pytest.MonkeyPatch,
    visitor: tuple[tuple[bytes, bytes], ...],
) -> None:
    started, gate = Event(), Event()

    def index(source: Store, city: str, today: Any, *, index: str) -> dict[str, Any]:
        if city == "alpha":
            started.set()
            assert gate.wait(5)
        return {"route_shapes": {}, "routes": [{"id": "1"}], "index": index}

    monkeypatch.setattr("transit_engine.question_catalogue.schedule_index", index)

    async def exercise() -> None:
        app = Engine(
            synthetic_store, concurrency=1, queue_size=4, queue_wait_ms=5000, preempt_warm=True
        )
        lane = app.catalogue
        first = asyncio.create_task(http(app, "/schedule-index", "city=alpha", headers=visitor))
        assert await asyncio.to_thread(started.wait, 5)
        (entry,) = app._in_flight.values()
        warm = asyncio.create_task(http(app, "/schedule-index", "city=alpha", headers=WARM))
        await _until(lambda: entry.warm_waiting == 1)
        behind = asyncio.create_task(http(app, "/schedule-index", "city=firstday"))
        await _until(lambda: lane.people_waiting == 1)
        assert app._visitors_active == 0
        await _leave(first)
        assert entry.preempted
        gate.set()
        assert (await behind)[0] == 200
        assert (await warm)[0] == 503

    _run(exercise)
