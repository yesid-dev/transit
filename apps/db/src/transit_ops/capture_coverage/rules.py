from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from itertools import groupby
from typing import Literal, NamedTuple

Feed = Literal["trip_updates", "vehicle_positions", "alerts"]
ReadSource = Literal["worker_facts", "daily_pass"]

USABLE_SPACING_MAX_SECONDS = 120
FRESH_FEED_AGE_SECONDS = 120


class CaptureKey(NamedTuple):
    index_family: str
    capture_row_id: int


@dataclass(frozen=True)
class PollFacts:
    feed: Feed
    time_utc: datetime
    status: Literal["stored", "failed", "skipped_identical", "unfinished", "capture_missing"]
    capture: CaptureKey | None
    feed_timestamp_utc: datetime | None
    feed_timestamp_source: Literal["header", "capture_time"] | None
    entity_count: int | None
    processed: bool | None
    # One of several endpoints publishing this family; None means the family's only one.
    endpoint: str | None = None

    @property
    def source(self) -> tuple[str, str]:
        """The publisher whose header timestamps must advance: family and endpoint."""
        return self.feed, self.endpoint or self.feed


@dataclass(frozen=True)
class CoveredInterval:
    start_utc: datetime
    end_utc: datetime
    usable_poll_count: int


PollFailure = Literal[
    "not_stored",
    "unusable_not_processed",
    "unusable_not_advanced",
    "unusable_stale",
    "unusable_empty",
]


class PollVerdict(NamedTuple):
    """One poll and its first failing test; reason=None means usable."""

    poll: PollFacts
    reason: PollFailure | None


def _utc(time: datetime) -> datetime:
    if time.utcoffset() is None:
        raise ValueError("times must have a time zone")
    return time.astimezone(UTC)


def _validate_times(polls: Sequence[PollFacts], spans: Sequence[tuple[datetime, datetime]]) -> None:
    times = [time for p in polls for time in (p.time_utc, p.feed_timestamp_utc) if time is not None]
    times.extend(time for span in spans for time in span)
    for time in times:
        _utc(time)
    if any(_utc(end) < _utc(start) for start, end in spans):
        raise ValueError("service span ends before it starts")


def _poll_failure(
    poll: PollFacts,
    previous: datetime | None,
    consumed: Collection[CaptureKey] | None,
    spans: Sequence[tuple[datetime, datetime]],
    lag: int,
) -> PollFailure | None:
    if poll.status != "stored":
        return "not_stored"
    processed = poll.capture in consumed if consumed is not None else poll.processed is True
    if not processed:
        return "unusable_not_processed"
    exempt = poll.feed == "alerts" and poll.feed_timestamp_source == "capture_time"
    if not exempt:
        timestamp = _utc(poll.feed_timestamp_utc) if poll.feed_timestamp_utc is not None else None
        if (
            poll.feed_timestamp_source != "header"
            or timestamp is None
            or (previous is not None and timestamp <= previous)
        ):
            return "unusable_not_advanced"
        if (_utc(poll.time_utc) - timestamp).total_seconds() > FRESH_FEED_AGE_SECONDS + lag:
            return "unusable_stale"
    if poll.entity_count is None or (
        poll.entity_count == 0
        and poll.feed != "alerts"
        and any(start <= _utc(poll.time_utc) <= end for start, end in spans)
    ):
        return "unusable_empty"
    return None


def judge_polls(
    polls: Sequence[PollFacts],
    *,
    read_source: ReadSource,
    consumed_captures: Collection[CaptureKey] | None,
    service_spans: Sequence[tuple[datetime, datetime]],
    source_lag_seconds: int,
    endpoint_spans: Mapping[tuple[str, str], Sequence[tuple[datetime, datetime]]] | None = None,
) -> list[PollVerdict]:
    """Judge once, in stable time order, returning the first failed test per poll.

    Equal-time polls share earlier history, independently of their input order.
    Each endpoint of a family keeps its own header history, so independent
    publishers of one family never hold each other back. ``endpoint_spans``
    replaces the service spans for an endpoint that serves only some modes: an
    empty poll outside its own modes' service is then usable.
    """
    if read_source == "daily_pass" and consumed_captures is None:
        raise ValueError("daily_pass requires consumed_captures")
    if source_lag_seconds < 0:
        raise ValueError("source_lag_seconds must not be negative")
    _validate_times(polls, service_spans)
    service_spans = [(_utc(start), _utc(end)) for start, end in service_spans]
    own_spans = {
        source: [(_utc(start), _utc(end)) for start, end in spans]
        for source, spans in (endpoint_spans or {}).items()
    }
    newest: dict[tuple[str, str], datetime] = {}
    verdicts: list[PollVerdict] = []
    for _, group in groupby(
        sorted(polls, key=lambda p: _utc(p.time_utc)), key=lambda p: _utc(p.time_utc)
    ):
        batch = list(group)
        verdicts.extend(
            PollVerdict(
                p,
                _poll_failure(
                    p,
                    newest.get(p.source),
                    consumed_captures,
                    own_spans.get(p.source, service_spans),
                    source_lag_seconds,
                ),
            )
            for p in batch
        )
        for poll in batch:
            timestamp = poll.feed_timestamp_utc
            if timestamp is not None:
                timestamp = _utc(timestamp)
                newest[poll.source] = max(timestamp, newest.get(poll.source, timestamp))
    return verdicts


def usable_polls(
    polls: Sequence[PollFacts],
    *,
    read_source: ReadSource,
    consumed_captures: Collection[CaptureKey] | None,
    service_spans: Sequence[tuple[datetime, datetime]],
    source_lag_seconds: int,
    endpoint_spans: Mapping[tuple[str, str], Sequence[tuple[datetime, datetime]]] | None = None,
) -> list[PollFacts]:
    """Return usable polls unchanged, in stable ascending time order."""
    return [
        v.poll
        for v in judge_polls(
            polls,
            read_source=read_source,
            consumed_captures=consumed_captures,
            service_spans=service_spans,
            source_lag_seconds=source_lag_seconds,
            endpoint_spans=endpoint_spans,
        )
        if v.reason is None
    ]


def covered_intervals(
    usable: Sequence[PollFacts], *, max_gap_seconds: int = USABLE_SPACING_MAX_SECONDS
) -> list[CoveredInterval]:
    """Join usable polls of one feed endpoint at spacings up to ``max_gap_seconds``.

    A provider that polls more slowly declares a wider gap so its ordinary
    spacing is not read as the feed being down. Endpoints of one family are
    joined separately and combined with ``intersect_intervals``.
    """
    if max_gap_seconds <= 0:
        raise ValueError("max_gap_seconds must be positive")
    _validate_times(usable, ())
    if len({poll.source for poll in usable}) > 1:
        raise ValueError("covered_intervals requires a single feed endpoint")
    intervals: list[CoveredInterval] = []
    for poll in sorted(usable, key=lambda p: _utc(p.time_utc)):
        time = _utc(poll.time_utc)
        if intervals and (time - intervals[-1].end_utc).total_seconds() <= max_gap_seconds:
            last = intervals[-1]
            intervals[-1] = CoveredInterval(last.start_utc, time, last.usable_poll_count + 1)
        else:
            intervals.append(CoveredInterval(time, time, 1))
    return intervals


def union_intervals(
    intervals: Sequence[CoveredInterval], *, max_gap_seconds: int = USABLE_SPACING_MAX_SECONDS
) -> list[CoveredInterval]:
    """Join intervals that overlap or lie within ``max_gap_seconds`` of each other."""
    joined: list[CoveredInterval] = []
    for interval in sorted(intervals, key=lambda item: (item.start_utc, item.end_utc)):
        if joined and (
            interval.start_utc - joined[-1].end_utc
        ).total_seconds() <= max_gap_seconds:
            last = joined[-1]
            joined[-1] = CoveredInterval(
                last.start_utc,
                max(last.end_utc, interval.end_utc),
                last.usable_poll_count + interval.usable_poll_count,
            )
        else:
            joined.append(interval)
    return joined


def intersect_intervals(
    endpoints: Sequence[Sequence[CoveredInterval]],
) -> list[CoveredInterval]:
    """Times every endpoint of one family covers; a single endpoint is returned unchanged.

    A family split across endpoints is only continuous where each endpoint is, so
    an outage of one endpoint is never hidden by another. An overlap counts the
    usable polls of every endpoint inside it.
    """
    if not endpoints:
        return []
    result = list(endpoints[0])
    for other in endpoints[1:]:
        merged: list[CoveredInterval] = []
        for left in result:
            for right in other:
                start = max(left.start_utc, right.start_utc)
                end = min(left.end_utc, right.end_utc)
                if start <= end:
                    merged.append(
                        CoveredInterval(
                            start, end, left.usable_poll_count + right.usable_poll_count
                        )
                    )
        result = sorted(merged, key=lambda interval: interval.start_utc)
    return result
