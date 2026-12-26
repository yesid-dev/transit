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


def test_warm_up_that_a_crawler_joined_still_yields_to_people(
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
        crawler = asyncio.create_task(http(app, "/measure", same, headers=CRAWLER))
        await _until(lambda: any(entry.waiters == 2 for entry in app._in_flight.values()))
        assert (await http(app, "/measure", f"{DAY}&measure=late"))[0] == 200
        assert app.warm_yield_counts.get("preempted", 0) == 1
        gate.set()
        assert (await warm)[0] == (await crawler)[0] == 503

    _run(exercise)


def test_warm_up_runs_while_only_crawlers_wait(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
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
        warm = await http(app, "/measure", f"{DAY}&measure=punctuality", headers=WARM)
        assert warm[0] == 200
        gate.set()
        assert (await running)[0] == (await waiting)[0] == 200

    _run(exercise)


STRETCH = f"{DAY}&measure=stretch_timing&group=stretch&view=map"


def test_a_network_question_asked_twice_in_line_runs_once(
    synthetic_store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    ran: list[int] = []

    def stretch(source: Store, question: Question) -> dict[str, Any]:
        ran.append(source.memory_mib)
        return {"measure": question.measure, "info": [], "evidence": {"days_pending": []}}

    monkeypatch.setattr("transit_engine.server.ask", stretch)

    async def exercise() -> None:
        app = Engine(
            synthetic_store, concurrency=1, queue_size=4, queue_wait_ms=5000, heavy_memory_mib=77
        )
        assert (await app.heavy.acquire())[0]
        asks = [
            asyncio.create_task(http(app, "/measure", STRETCH, headers=headers))
            for headers in (CRAWLER, (), ())
        ]
        await _until(lambda: app.heavy.waiting == 3)
        app.heavy.release()
        answers = await asyncio.gather(*asks)
        assert {status for status, _, _ in answers} == {200}
        assert ran == [77]
        assert (app.heavy.running, app.heavy.waiting) == (0, 0)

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
