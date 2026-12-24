"""The live trip schedule lists schedule editions again only around the overnight rollover."""

from __future__ import annotations

from concurrent.futures import Future
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import pytest

from transit_ops.clean_days import declaration_for
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.live import trip_schedule
from transit_ops.live.trip_schedule import REFRESH, LiveTripSchedule


class _Immediate:
    def submit(self, function: Any, *args: Any) -> Future[Any]:
        future: Future[Any] = Future()
        try:
            future.set_result(function(*args))
        except BaseException as error:
            future.set_exception(error)
        return future


class _Covered:
    path = Path("covered.sqlite")

    def close(self) -> None:
        return None


@pytest.fixture
def schedule(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[LiveTripSchedule, list[date]]:
    manifest = declaration_for("stm")
    raw = LocalBronzeStorage("local", tmp_path / "raw")
    loads: list[date] = []
    covered: dict[str, bool] = {"today": True}

    def fake_load(self: LiveTripSchedule, today: date) -> dict[date, Any]:
        loads.append(today)
        return {today: _Covered() if covered["today"] else None}

    monkeypatch.setattr(LiveTripSchedule, "_load", fake_load)
    live = LiveTripSchedule(manifest, raw, "", _Immediate(), tmp_path)  # type: ignore[arg-type]
    live.covered = covered  # type: ignore[attr-defined]
    return live, loads


def _local(live: LiveTripSchedule, day: date, hour: int, minute: int = 0) -> datetime:
    zone = ZoneInfo(live.manifest.provider.timezone)
    return datetime(day.year, day.month, day.day, hour, minute, tzinfo=zone).astimezone(UTC)


def test_daytime_refresh_keeps_loaded_editions_without_listing_again(
    schedule: tuple[LiveTripSchedule, list[date]],
) -> None:
    live, loads = schedule
    day = date(2026, 12, 1)
    start = _local(live, day, 9)
    live.at(start, wait=True)
    for step in range(1, 20):
        live.at(start + step * REFRESH, wait=True)
    # 09:00 to 18:30 local: only the first load listed editions.
    assert loads == [day]


def test_overnight_hours_and_a_new_service_day_refresh_editions(
    schedule: tuple[LiveTripSchedule, list[date]],
) -> None:
    live, loads = schedule
    day = date(2026, 12, 1)
    live.at(_local(live, day, 22), wait=True)
    live.at(_local(live, day, 23, 40), wait=True)
    assert loads == [day]
    # The service day rolls over at midnight, then the rollover hours refresh every REFRESH.
    after_midnight = _local(live, day + timedelta(days=1), 0, 5)
    live.at(after_midnight, wait=True)
    live.at(after_midnight + REFRESH, wait=True)
    live.at(_local(live, day + timedelta(days=1), 5, 50), wait=True)
    assert loads == [day, day + timedelta(days=1), day + timedelta(days=1), day + timedelta(days=1)]
    # From 06:00 the loaded editions hold again.
    live.at(_local(live, day + timedelta(days=1), 6, 30), wait=True)
    live.at(_local(live, day + timedelta(days=1), 7, 30), wait=True)
    assert len(loads) == 4


def test_a_day_without_schedule_keeps_listing_editions_every_refresh(
    schedule: tuple[LiveTripSchedule, list[date]],
) -> None:
    live, loads = schedule
    live.covered["today"] = False  # type: ignore[attr-defined]
    day = date(2026, 12, 1)
    start = _local(live, day, 12)
    live.at(start, wait=True)
    live.at(start + REFRESH / 2, wait=True)
    live.at(start + REFRESH, wait=True)
    live.at(start + 2 * REFRESH, wait=True)
    assert loads == [day, day, day]
    assert trip_schedule.ROLLOVER_HOURS == range(0, 6)
