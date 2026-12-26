"""Who gets the next free place: people before crawlers, and nobody's place is lost."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Any, cast

import pytest

from transit_engine.busy import BusyWindow
from transit_engine.lanes import QueryLane, Ticket


async def _settle() -> None:
    for _ in range(5):
        await asyncio.sleep(0)


def _end_wait(ticket: Ticket) -> None:
    """The very moment its wait runs out, before its own task has heard."""
    cast(Any, ticket._limit)._on_timeout()


def _ask(lane: QueryLane, name: str, order: list[str], *, crawler: bool = False) -> Ticket:
    ticket = Ticket(crawler=crawler)

    async def ask() -> None:
        admitted, _ = await lane.acquire(ticket)
        order.append(name if admitted else f"{name} refused")

    asks.append(asyncio.create_task(ask()))
    return ticket


asks: list[asyncio.Task[None]] = []


@pytest.fixture(autouse=True)
def _no_leftover_asks() -> None:
    asks.clear()


def _run(exercise: Callable[[], Awaitable[None]]) -> None:
    async def limited() -> None:
        async with asyncio.timeout(5):
            await exercise()

    asyncio.run(limited())


def test_people_go_before_crawlers_and_each_group_keeps_its_order() -> None:
    async def exercise() -> None:
        lane, order = QueryLane(1, 8, 5), list[str]()
        assert (await lane.acquire())[0]
        _ask(lane, "crawler 1", order, crawler=True)
        _ask(lane, "crawler 2", order, crawler=True)
        _ask(lane, "person 1", order)
        _ask(lane, "person 2", order)
        await _settle()
        for _ in range(4):
            lane.release()
            await _settle()
        assert order == ["person 1", "person 2", "crawler 1", "crawler 2"]
        lane.release()
        assert (lane.running, lane.waiting) == (0, 0)

    _run(exercise)


def test_a_full_line_turns_away_its_last_crawler_before_a_person() -> None:
    async def exercise() -> None:
        lane, order = QueryLane(1, 2, 5), list[str]()
        assert (await lane.acquire())[0]
        _ask(lane, "crawler 1", order, crawler=True)
        _ask(lane, "crawler 2", order, crawler=True)
        await _settle()
        _ask(lane, "crawler 3", order, crawler=True)
        await _settle()
        assert order == ["crawler 3 refused"]
        _ask(lane, "person 1", order)
        await _settle()
        assert order[-1] == "crawler 2 refused"
        _ask(lane, "person 2", order)
        await _settle()
        assert order[-1] == "crawler 1 refused"
        # Only people wait now, so the next person finds the line full.
        _ask(lane, "person 3", order)
        await _settle()
        assert order[-1] == "person 3 refused"
        assert lane.waiting == 2

    _run(exercise)


def test_a_person_who_joins_a_crawlers_question_moves_it_forward() -> None:
    async def exercise() -> None:
        lane, order = QueryLane(1, 8, 5), list[str]()
        assert (await lane.acquire())[0]
        _ask(lane, "crawler 1", order, crawler=True)
        shared = _ask(lane, "shared", order, crawler=True)
        await _settle()
        assert shared._limit is not None
        before = shared._limit.when()
        await asyncio.sleep(0.05)
        lane.promote(shared)
        # The person's own wait starts now.
        after = shared._limit.when()
        assert before is not None and after is not None and after > before
        lane.release()
        await _settle()
        assert order == ["shared"]
        lane.release()
        await _settle()
        assert order == ["shared", "crawler 1"]

    _run(exercise)


def test_crawlers_leave_one_place_free_for_people() -> None:
    async def exercise() -> None:
        lane, order = QueryLane(3, 8, 5), list[str]()
        for name in ("crawler 1", "crawler 2", "crawler 3"):
            _ask(lane, name, order, crawler=True)
        await _settle()
        assert order == ["crawler 1", "crawler 2"]
        _ask(lane, "person", order)
        await _settle()
        assert order == ["crawler 1", "crawler 2", "person"]
        assert lane.is_full()
        # Joined by a person, the waiting crawler's question may take the last place too.
        lane.release()
        await _settle()
        assert order[-1] == "person"
        lane.release()
        await _settle()
        assert order[-1] == "crawler 3"

    _run(exercise)


def test_a_promoted_question_takes_the_free_place_at_once() -> None:
    async def exercise() -> None:
        lane, order = QueryLane(2, 8, 5), list[str]()
        _ask(lane, "crawler 1", order, crawler=True)
        shared = _ask(lane, "shared", order, crawler=True)
        await _settle()
        assert order == ["crawler 1"]
        lane.promote(shared)
        await _settle()
        assert order == ["crawler 1", "shared"]

    _run(exercise)


@pytest.mark.parametrize("crawler", [False, True])
def test_a_question_that_leaves_the_line_never_keeps_a_place(crawler: bool) -> None:
    async def exercise() -> None:
        lane, order = QueryLane(1, 8, 5), list[str]()
        assert (await lane.acquire())[0]
        for name in ("gone while waiting", "gone when called", "stays"):
            _ask(lane, name, order, crawler=crawler)
        await _settle()
        asks[0].cancel()
        await _settle()
        assert lane.waiting == 2
        # Called and cancelled in the same moment: the place goes to the next in line.
        lane.release()
        asks[1].cancel()
        await _settle()
        assert order == ["stays"]
        lane.release()
        await _settle()
        assert (lane.running, lane.waiting) == (0, 0)

    _run(exercise)


@pytest.mark.parametrize("place_first", [False, True])
def test_a_place_that_comes_as_the_wait_ends_is_never_lost(place_first: bool) -> None:
    async def exercise() -> None:
        lane, order = QueryLane(1, 8, 5), list[str]()
        assert (await lane.acquire())[0]
        late = _ask(lane, "late", order)
        _ask(lane, "next", order)
        await _settle()
        if place_first:
            lane.release()
            _end_wait(late)
        else:
            _end_wait(late)
            lane.release()
        await _settle()
        # Called in time, it takes the place; too late, the next in line does.
        assert order == (["late"] if place_first else ["late refused", "next"])
        assert lane.running == 1
        lane.release()
        await _settle()
        assert order[-1] == "next"

    _run(exercise)


@pytest.mark.parametrize("moment", ["its wait ended", "a person took its spot"])
def test_a_crawler_that_was_just_turned_away_cannot_be_promoted(moment: str) -> None:
    async def exercise() -> None:
        window, order = BusyWindow(), list[str]()
        lane = QueryLane(1, 1, 5, window)
        assert (await lane.acquire())[0]
        crawler = _ask(lane, "crawler", order, crawler=True)
        await _settle()
        if moment == "its wait ended":
            _end_wait(crawler)
        else:
            assert lane._make_room(Ticket())
        assert crawler.turned_away
        lane.promote(crawler)
        await _settle()
        assert order == ["crawler refused"]
        assert window.snapshot()["refused"] == 0
        assert (lane.running, lane.waiting) == (1, 0)

    _run(exercise)


def test_the_busy_alert_counts_people_only() -> None:
    async def exercise() -> None:
        window, order = BusyWindow(), list[str]()
        lane = QueryLane(1, 1, 5, window)
        assert (await lane.acquire())[0]
        _ask(lane, "crawler 1", order, crawler=True)
        await _settle()
        _ask(lane, "crawler 2", order, crawler=True)
        _ask(lane, "person 1", order)
        _ask(lane, "person 2", order)
        await _settle()
        assert sorted(order) == ["crawler 1 refused", "crawler 2 refused", "person 2 refused"]
        assert window.snapshot()["admitted"] == 1
        assert window.snapshot()["refused"] == 1

    _run(exercise)


def test_warm_up_takes_only_a_free_place_and_never_passes_a_person() -> None:
    async def exercise() -> None:
        lane, order = QueryLane(2, 8, 5), list[str]()
        _ask(lane, "crawler 1", order, crawler=True)
        _ask(lane, "crawler 2", order, crawler=True)
        await _settle()
        assert (lane.running, lane.waiting) == (1, 1)
        # The place that crawlers leave free is there for warm-up while no person comes.
        assert (await lane.acquire(wait=False))[0]
        assert not (await lane.acquire(wait=False))[0]
        _ask(lane, "person", order)
        await _settle()
        assert lane.is_busy()
        lane.release()
        assert not (await lane.acquire(wait=False))[0]
        await _settle()
        assert order == ["crawler 1", "person"]

    _run(exercise)


@pytest.mark.parametrize("crawler", [False, True])
def test_a_withdrawn_question_leaves_the_line_at_once_and_is_no_refusal(crawler: bool) -> None:
    async def exercise() -> None:
        window, order = BusyWindow(), list[str]()
        lane = QueryLane(1, 8, 5, window)
        assert (await lane.acquire())[0]
        gone = _ask(lane, "gone", order, crawler=crawler)
        _ask(lane, "next", order, crawler=crawler)
        await _settle()
        lane.withdraw(gone)
        assert (lane.waiting, gone.turned_away) == (1, True)
        await _settle()
        assert order == ["gone refused"]
        assert window.snapshot()["refused"] == 0
        lane.release()
        await _settle()
        assert order == ["gone refused", "next"]

    _run(exercise)


def test_a_question_that_was_just_called_is_not_withdrawn() -> None:
    async def exercise() -> None:
        lane, order = QueryLane(1, 8, 5), list[str]()
        assert (await lane.acquire())[0]
        called = _ask(lane, "called", order)
        await _settle()
        lane.release()
        lane.withdraw(called)
        await _settle()
        assert order == ["called"]
        assert (lane.running, lane.waiting) == (1, 0)

    _run(exercise)
