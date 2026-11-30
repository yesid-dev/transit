from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Literal

from transit_ops.capture_coverage.rules import (
    ABSENCE_FLOOR,
    RATE_FLOOR,
    CaptureKey,
    CoverageFloor,
    CoveredInterval,
    Feed,
    PollFacts,
    ReadSource,
)


def make_polls(
    feed: Feed,
    start_utc: datetime,
    end_utc: datetime,
    *,
    every_seconds: int = 30,
    index_family: str = "realtime_snapshot",
    first_row_id: int = 1,
    outages: Sequence[tuple[datetime, datetime]] = (),
) -> list[PollFacts]:
    times = (start_utc, end_utc, *(time for span in outages for time in span))
    if any(time.utcoffset() is None for time in times):
        raise ValueError("poll times must have a time zone")
    if every_seconds <= 0 or end_utc < start_utc:
        raise ValueError("poll spacing must be positive and end must not precede start")
    polls = []
    time = start_utc
    row_id = first_row_id
    while time <= end_utc:
        if any(start <= time <= end for start, end in outages):
            polls.append(PollFacts(feed, time, "failed", None, None, None, None, None))
        else:
            polls.append(
                PollFacts(
                    feed, time, "stored", CaptureKey(index_family, row_id), time, "header", 1, True
                )
            )
            row_id += 1
        time += timedelta(seconds=every_seconds)
    return polls


def make_intervals(
    *spans: tuple[datetime, datetime], every_seconds: int = 30
) -> list[CoveredInterval]:
    if every_seconds <= 0:
        raise ValueError("poll spacing must be positive")
    intervals = []
    for start, end in sorted(spans):
        if end < start:
            raise ValueError("interval end must not precede start")
        if intervals and start <= intervals[-1].end_utc:
            raise ValueError("intervals must not overlap")
        count = (end - start) // timedelta(seconds=every_seconds) + 1
        intervals.append(CoveredInterval(start, end, count))
    return intervals


def consumed_of(polls: Sequence[PollFacts]) -> set[CaptureKey]:
    return {poll.capture for poll in polls if poll.status == "stored" and poll.capture is not None}


@dataclass(frozen=True)
class CoverageCase:
    polls: tuple[PollFacts, ...]
    read_source: ReadSource
    consumed_captures: frozenset[CaptureKey] | None
    service_spans: tuple[tuple[datetime, datetime], ...]
    source_lag_seconds: int
    start_utc: datetime
    end_utc: datetime
    floor: CoverageFloor
    expected_verdict: Literal["covered", "not_covered", "too_short", "no_window"]


def _case_time(seconds: int) -> datetime:
    return datetime(2026, 1, 1, tzinfo=UTC) + timedelta(seconds=seconds)


CASES: Mapping[str, CoverageCase] = {
    "cancel_flag_then_outage": CoverageCase(
        tuple(
            make_polls(
                "trip_updates",
                _case_time(33000),
                _case_time(36600),
                outages=[(_case_time(33030), _case_time(35970))],
            )
        ),
        "worker_facts",
        None,
        ((_case_time(33000), _case_time(36600)),),
        0,
        _case_time(33000),
        _case_time(36600),
        ABSENCE_FLOOR,
        "not_covered",
    ),
    "fully_covered_day": CoverageCase(
        tuple(make_polls("trip_updates", _case_time(18000), _case_time(90000))),
        "worker_facts",
        None,
        ((_case_time(21600), _case_time(88200)),),
        0,
        _case_time(21600),
        _case_time(88200),
        RATE_FLOOR,
        "covered",
    ),
}
