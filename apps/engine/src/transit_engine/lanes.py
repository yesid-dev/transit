"""Lanes: how many questions run at once, and who gets the next free place.

People come first. A crawler's question waits behind every person's, leaves the line when a
person needs its spot, and never holds the last free place of a lane with more than one. Within
each group the first to come is the first served.
"""

from __future__ import annotations

import asyncio
from collections import deque
from dataclasses import dataclass, field
from time import monotonic
from typing import Any

from transit_engine.busy import BusyWindow


@dataclass(frozen=True)
class QueryTiming:
    queued: bool
    queue_ms: float
    started: float | None = None
    engine_ms: float | None = None

    def header(self) -> bytes:
        metrics = f"queue;dur={self.queue_ms:.2f}"
        if self.engine_ms is not None:
            metrics += f", engine;dur={self.engine_ms:.2f}"
        elif self.started is not None:
            metrics += f", engine;dur={(monotonic() - self.started) * 1000:.2f}"
        return metrics.encode("ascii")


@dataclass(eq=False)
class Ticket:
    """One question's place in line.

    A person who joins a crawler's question makes it a person's, and so it stays if they leave.
    """

    crawler: bool = False
    withdrawn: bool = False
    _turn: asyncio.Future[bool] | None = field(default=None, repr=False)
    _limit: asyncio.Timeout | None = field(default=None, repr=False)

    @property
    def turned_away(self) -> bool:
        """Whether its wait is over without a place, even if its own task has not heard it yet."""
        turn = self._turn
        return turn is not None and turn.done() and (turn.cancelled() or not turn.result())


class QueryLane:
    """One line of visitor questions with its own places, waiting room and wait limit.

    Only the Record lane takes a BusyWindow: a surge fills its long line, so its refusals
    count for the busy alert and say `full`. The side lanes are short by design and refuse
    in normal use; their busy is still worth one more ask.
    """

    def __init__(
        self,
        concurrency: int,
        queue_size: int,
        queue_timeout: float,
        busy: BusyWindow | None = None,
    ):
        self.concurrency = concurrency
        self.queue_size = queue_size
        self.queue_timeout = queue_timeout
        self.busy = busy
        self.running = 0
        self._people: deque[Ticket] = deque()
        self._crawlers: deque[Ticket] = deque()

    @property
    def waiting(self) -> int:
        return len(self._people) + len(self._crawlers)

    @property
    def people_waiting(self) -> int:
        return len(self._people)

    def is_full(self) -> bool:
        return self.running >= self.concurrency

    def is_busy(self) -> bool:
        """Whether warm-up has to stay out: no place is free, or a person waits for one."""
        return self.is_full() or self.people_waiting > 0

    def _has_place_for(self, ticket: Ticket) -> bool:
        kept_for_people = 1 if ticket.crawler and self.concurrency > 1 else 0
        return self.running < self.concurrency - kept_for_people

    def _line(self, ticket: Ticket) -> deque[Ticket]:
        return self._crawlers if ticket.crawler else self._people

    def _call_next(self) -> None:
        """Give free places to those who wait, people first."""
        for line in (self._people, self._crawlers):
            while line and self._has_place_for(line[0]):
                turn = line.popleft()._turn
                if turn is not None and not turn.done():
                    self.running += 1
                    turn.set_result(True)

    async def acquire(
        self, ticket: Ticket | None = None, *, wait: bool = True
    ) -> tuple[bool, QueryTiming]:
        ticket = ticket or Ticket()
        admitted, timing = await self._acquire(ticket, wait=wait)
        # Only a person counts for the alert: warm-up yields when refused, and a crawler that
        # is turned away during a crowd is the plan, not a fault.
        if wait and self.busy is not None and not (ticket.crawler or ticket.withdrawn):
            self.busy.note(admitted)
        return admitted, timing

    async def _acquire(self, ticket: Ticket, *, wait: bool) -> tuple[bool, QueryTiming]:
        arrived = monotonic()
        ahead = len(self._people) if not ticket.crawler else self.waiting
        if self._has_place_for(ticket) and ahead == 0:
            self.running += 1
            return True, QueryTiming(False, 0, monotonic())
        if not wait or not self._make_room(ticket):
            return False, QueryTiming(False, 0)

        ticket._turn = turn = asyncio.get_running_loop().create_future()
        self._line(ticket).append(ticket)
        admitted = False
        try:
            async with asyncio.timeout(self.queue_timeout) as ticket._limit:
                admitted = await turn
        except TimeoutError:
            # The place may have come in the same moment as the end of the wait.
            admitted = turn.done() and not turn.cancelled() and turn.result()
        except asyncio.CancelledError:
            if turn.done() and not turn.cancelled() and turn.result():
                self.release()
            raise
        finally:
            ticket._limit = None
            line = self._line(ticket)
            if ticket in line:
                line.remove(ticket)
        waited_ms = (monotonic() - arrived) * 1000
        if not admitted:
            return False, QueryTiming(True, waited_ms)
        return True, QueryTiming(True, waited_ms, monotonic())

    def _make_room(self, ticket: Ticket) -> bool:
        """Whether this question may join the line; a person takes the spot of the last crawler."""
        if self.waiting < self.queue_size:
            return True
        if ticket.crawler or not self._crawlers:
            return False
        turn = self._crawlers.pop()._turn
        if turn is not None and not turn.done():
            turn.set_result(False)
        return True

    def promote(self, ticket: Ticket) -> None:
        """A person now waits for this crawler's question: it moves in line with the people."""
        if not ticket.crawler or ticket.turned_away:
            return
        waits = ticket in self._crawlers
        if waits:
            self._crawlers.remove(ticket)
        ticket.crawler = False
        if waits:
            self._people.append(ticket)
            if ticket._limit is not None:
                loop = asyncio.get_running_loop()
                ticket._limit.reschedule(loop.time() + self.queue_timeout)
            self._call_next()

    def withdraw(self, ticket: Ticket) -> None:
        """No visitor asks this question any more: it leaves the line at once, and is no refusal."""
        line = self._line(ticket)
        if ticket not in line:
            return
        line.remove(ticket)
        ticket.withdrawn = True
        if ticket._turn is not None and not ticket._turn.done():
            ticket._turn.set_result(False)

    def release(self) -> None:
        self.running -= 1
        self._call_next()

    def release_when_done(self, task: asyncio.Task[Any]) -> None:
        self.release()
        if not task.cancelled():
            task.exception()
