import asyncio

from transit_engine.busy import BusyWindow
from transit_engine.server import QueryLane


class Clock:
    def __init__(self) -> None:
        self.now = 1_000.0

    def __call__(self) -> float:
        return self.now


def test_the_window_keeps_the_last_fifteen_minutes_of_visitor_admissions() -> None:
    clock = Clock()
    window = BusyWindow(clock=clock)
    assert window.snapshot() == {"window_seconds": 0, "admitted": 0, "refused": 0}

    window.note(True)
    window.note(False)
    window.note(False)
    clock.now += 600
    window.note(True)
    assert window.snapshot() == {"window_seconds": 600, "admitted": 2, "refused": 2}

    # The first minute's counts leave the window; the later one stays.
    clock.now += 360
    assert window.snapshot() == {"window_seconds": 900, "admitted": 1, "refused": 0}
    clock.now += 900
    assert window.snapshot() == {"window_seconds": 900, "admitted": 0, "refused": 0}


def test_the_window_holds_one_bucket_per_minute_however_busy() -> None:
    clock = Clock()
    window = BusyWindow(clock=clock)
    for _ in range(40):
        for _ in range(1_000):
            window.note(False)
        clock.now += 30
    assert len(window._buckets) <= 15
    snapshot = window.snapshot()
    assert snapshot["refused"] <= 30_000 and snapshot["admitted"] == 0


def test_a_lane_counts_visitors_it_takes_or_turns_away_but_not_warm_up() -> None:
    async def exercise() -> None:
        window = BusyWindow()
        lane = QueryLane(1, 1, 0.05, window)
        assert (await lane.acquire())[0]
        # Warm-up asks without waiting and yields on purpose: not an overload.
        assert not (await lane.acquire(wait=False))[0]
        # A visitor whose wait runs out, then one who finds the line full.
        waiting = asyncio.create_task(lane.acquire())
        await asyncio.sleep(0)
        assert not (await lane.acquire())[0]
        assert not (await waiting)[0]
        assert window.snapshot()["admitted"] == 1
        assert window.snapshot()["refused"] == 2

    asyncio.run(exercise())
