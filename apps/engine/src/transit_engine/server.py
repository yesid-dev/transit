import asyncio
import contextvars
import json
import logging
import os
import re
import sys
from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import UTC, date, datetime
from hashlib import sha256
from hmac import compare_digest
from pathlib import Path
from time import monotonic
from typing import Any, Literal, cast
from urllib.parse import parse_qs, parse_qsl, urlencode
from uuid import uuid4

import duckdb
import uvicorn
from uvicorn._types import ASGIReceiveCallable, ASGISendCallable, ASGISendEvent, HTTPScope, Scope

from transit_engine.blocks import block_shifts, block_shifts_csv
from transit_engine.cancellation import (
    QueryAbandoned,
    QueryCancellation,
    check_query,
    current_query,
)
from transit_engine.cities import (
    ANSWER_REVISION,
    UnknownCity,
    city_catalog,
    public_declaration,
    service_zone,
)
from transit_engine.coverage import missing_data, missing_data_csv
from transit_engine.feed_validation import feed_validation
from transit_engine.fleet_supply import VALID_STEPS, fleet_supply, fleet_supply_csv
from transit_engine.gps_integrity import gps_integrity, gps_integrity_csv
from transit_engine.health import data_health
from transit_engine.measures import (
    ALERT_COUNTS_ID,
    CORRIDOR_RANKING_DEFAULT,
    SELECTIONS,
    STRETCH_MEASURES,
    VEHICLE_RANKING_DEFAULT,
    EntityKind,
    Language,
    NetworkCorridorsUnavailable,
    Question,
    answer_csv,
    ask,
    methods,
)
from transit_engine.partials import PartialResults
from transit_engine.ranking import DEFAULT_LIMIT, Ranking, rank, ranking_csv
from transit_engine.schedule_diff import schedule_diff, schedule_diff_csv
from transit_engine.search import schedule_index, search_index
from transit_engine.series import VALID_DAY_TYPES, SeriesGroup
from transit_engine.store import Store, env_int
from transit_engine.stretches import STRETCH_ANSWER_TTL_S, stretch_stamp

BUSY_MESSAGE = "busy, try again"
OOM_RETRY_AFTER_S = 5
WARM_RETRY_AFTER_S = 2
# The origin deadline is 25 s. A stretch question still running after this says busy and
# keeps going; the reader retries after STRETCH_RETRY_AFTER_S and gets the finished answer.
STRETCH_SOFT_DEADLINE_S = env_int("ENGINE_STRETCH_SOFT_DEADLINE_S", 20)
STRETCH_RETRY_AFTER_S = 15
SCHEDULE_ROUTES = {"/search-index", "/schedule-index", "/schedule-map", "/corridor-map"}
LOGGER = logging.getLogger("uvicorn.error")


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


@dataclass(frozen=True)
class _CoalescedOutcome:
    status: int
    payload: dict[str, Any] | list[dict[str, Any]] | str
    timing: QueryTiming
    cleaning_version: int | None = None
    days_pending: int | None = None
    retry_after: int = 1


@dataclass
class _InFlightQuery:
    key: tuple[Any, ...]
    cancellation: QueryCancellation
    task: asyncio.Task[_CoalescedOutcome]
    waiters: int = 0


def peak_rss_bytes() -> int | None:
    if sys.platform == "linux":
        from resource import RUSAGE_SELF, getrusage

        return int(getrusage(RUSAGE_SELF).ru_maxrss) * 1024
    return None


async def respond(
    send: ASGISendCallable,
    status: int,
    payload: dict[str, Any] | list[dict[str, Any]] | str,
    *,
    timing: QueryTiming | None = None,
    cleaning_version: int | None = None,
    days_pending: int | None = None,
    retry_after: int = 1,
) -> None:
    csv_response = isinstance(payload, str)
    headers = [
        (b"content-type", b"text/csv; charset=utf-8" if csv_response else b"application/json"),
        (b"cache-control", b"no-store"),
        (b"x-engine-queued", b"true" if timing and timing.queued else b"false"),
        (b"x-transit-answer-revision", ANSWER_REVISION.encode("ascii")),
    ]
    if status == 503:
        headers.append((b"retry-after", str(retry_after).encode("ascii")))
    if status == 401:
        headers.append((b"www-authenticate", b"Bearer"))
    if cleaning_version is not None:
        headers.append((b"x-transit-cleaning-version", str(cleaning_version).encode("ascii")))
    if days_pending is not None:
        headers.append((b"x-transit-days-pending", str(days_pending).encode("ascii")))
    if timing is not None:
        headers.append((b"server-timing", timing.header()))
    await send({"type": "http.response.start", "status": status, "headers": headers})
    body = payload if isinstance(payload, str) else json.dumps(payload, separators=(",", ":"))
    await send({"type": "http.response.body", "body": body.encode()})


def _date(value: str) -> date:
    parsed = date.fromisoformat(value)
    if parsed.isoformat() != value:
        raise ValueError("dates must be YYYY-MM-DD")
    return parsed


def _line_ids(value: str) -> tuple[str, ...]:
    ids = json.loads(value)
    if not isinstance(ids, list) or not 1 <= len(ids) <= 256 or not all(
        isinstance(line, str)
        and 1 <= len(line) <= 256
        and line.isprintable()
        and line == line.strip()
        for line in ids
    ):
        raise ValueError("provide 1 to 256 valid line IDs")
    return tuple(sorted(set(ids)))


def _question(
    raw: bytes, *, ranking: bool = False
) -> tuple[Question | Ranking, Literal["json", "csv"], Language, bool]:
    required = {"city", "from", "to"}
    optional = {
        "line",
        "direction",
        "from_stop",
        "to_stop",
        "hour",
        "time_band",
        "hour_from",
        "hour_to",
        "day_type",
        "route_type",
        "effect",
        "cause",
        "format",
        "lang",
        "include_method",
    }
    if ranking:
        required.add("kind")
        optional.update({"measure", "class", "limit"})
    else:
        required.add("measure")
        optional.update({
            "stop", "departure", "vehicle", "group", "alert_details", "view", "include_overall",
            "lines",
        })
    if len(raw) > 4096 or re.search(rb"%(?![a-fA-F0-9]{2})", raw):
        raise ValueError("invalid query string")
    fields = parse_qs(
        raw.decode("ascii"),
        keep_blank_values=True,
        strict_parsing=True,
        errors="strict",
        max_num_fields=len(required | optional),
    )
    if not required <= fields.keys() <= required | optional or any(
        len(values) != 1 or not values[0] for values in fields.values()
    ):
        raise ValueError(f"provide {', '.join(sorted(required))} and use each parameter once")
    params = {name: values[0] for name, values in fields.items()}
    for name in ("line", "stop", "from_stop", "to_stop"):
        if (value := params.get(name)) is not None and (
            not value.isprintable() or value != value.strip()
        ):
            raise ValueError(f"{name} must be a valid schedule ID")
    for name in ("effect", "cause"):
        if (value := params.get(name)) is not None and (
            not value.isprintable() or value != value.strip()
        ):
            raise ValueError(f"{name} must be a published alert value")
    vehicle = params.get("vehicle")
    if vehicle is not None and (not vehicle.isprintable() or vehicle != vehicle.strip()):
        raise ValueError("vehicle must be a valid vehicle ID")
    direction = params.get("direction")
    if direction is not None and direction not in {"0", "1"}:
        raise ValueError("direction must be 0 or 1")
    hour = params.get("hour")
    if hour is not None and not re.fullmatch(r"[01]?[0-9]|2[0-3]", hour):
        raise ValueError("hour must be from 0 to 23")
    for key, pattern in (
        ("hour_from", r"[01]?[0-9]|2[0-3]"),
        ("hour_to", r"[01]?[0-9]|2[0-4]"),
        ("route_type", r"[0-9]{1,4}"),
    ):
        if key in params and not re.fullmatch(pattern, params[key]):
            raise ValueError(f"invalid {key}")
    day_type = params.get("day_type")
    if day_type is not None and day_type not in VALID_DAY_TYPES:
        raise ValueError("day_type must be weekday, weekend, saturday or sunday")
    departure = params.get("departure")
    if departure is not None and not re.fullmatch(r"[0-9]{2,6}:[0-5][0-9]:[0-5][0-9]", departure):
        raise ValueError("departure must be a GTFS service time (HH:MM:SS)")
    if "alert_details" in params and params["alert_details"] != "1":
        raise ValueError("alert_details must be 1")
    output = params.get("format", "json")
    language = params.get("lang", "en")
    if output not in ("json", "csv") or language not in ("en", "fr"):
        raise ValueError("format must be json or csv and lang must be en or fr")
    include_method = params.get("include_method", "1")
    if include_method not in ("0", "1") or (output == "csv" and include_method == "0"):
        raise ValueError("include_method=0 requires JSON")
    if "view" in params and (params["view"] != "map" or output != "json"):
        raise ValueError("view=map requires JSON")
    if "include_overall" in params and (params["include_overall"] != "1" or output != "json"):
        raise ValueError("include_overall=1 requires JSON")
    output_format: Literal["json", "csv"] = "csv" if output == "csv" else "json"
    output_language: Language = "fr" if language == "fr" else "en"
    question = Question(
        params.get(
            "measure",
            {
                "segment": CORRIDOR_RANKING_DEFAULT,
                "vehicle": VEHICLE_RANKING_DEFAULT,
            }.get(params.get("kind", ""), "on_time"),
        ),
        params["city"],
        _date(params["from"]),
        _date(params["to"]),
        params.get("line"),
        int(direction) if direction is not None else None,
        params.get("stop"),
        departure,
        int(hour) if hour is not None else None,
        day_type,
        ranking=ranking,
        effect=params.get("effect"),
        cause=params.get("cause"),
        vehicle=vehicle,
        group=cast(SeriesGroup | None, params.get("group")),
        from_stop=params.get("from_stop"),
        to_stop=params.get("to_stop"),
        alert_details="alert_details" in params,
        map_view=params.get("view") == "map",
        include_overall="include_overall" in params,
        lines=_line_ids(params["lines"]) if "lines" in params else (),
        route_type=int(params["route_type"]) if "route_type" in params else None,
        time_band=params.get("time_band"),
        hour_from=int(params["hour_from"]) if "hour_from" in params else None,
        hour_to=int(params["hour_to"]) if "hour_to" in params else None,
    )
    if ranking:
        kind = params["kind"]
        if kind not in ("line", "stop", "departure", "vehicle", "segment"):
            raise ValueError("kind must be line, stop, departure, vehicle or segment")
        limit = params.get("limit", str(DEFAULT_LIMIT))
        if not re.fullmatch(r"[0-9]{1,3}", limit):
            raise ValueError("limit must be a positive integer")
        selection = Ranking(question, cast(EntityKind, kind), params.get("class"), int(limit))
        return selection, output_format, output_language, include_method == "1"
    return question, output_format, output_language, include_method == "1"


def without_method_text(answer: dict[str, Any]) -> dict[str, Any]:
    stripped = {
        **answer,
        "info": [
            {key: value for key, value in entry.items() if key not in ("text", "csv_columns")}
            for entry in answer.get("info", ())
        ],
    }
    if "overall" in stripped:
        stripped["overall"] = without_method_text(stripped["overall"])
    if "reference" in stripped:
        stripped["reference"] = without_method_text(stripped["reference"])
    return stripped


def _blocks_params(
    raw: bytes,
) -> tuple[str, date, str | None, str | None, str | None, Literal["json", "csv"], Language]:
    allowed = {"city", "date", "block", "vehicle", "line", "format", "lang"}
    if len(raw) > 4096 or re.search(rb"%(?![a-fA-F0-9]{2})", raw):
        raise ValueError("invalid query string")
    fields = parse_qs(
        raw.decode("ascii"),
        keep_blank_values=True,
        strict_parsing=True,
        errors="strict",
        max_num_fields=len(allowed),
    )
    if not {"city", "date"} <= fields.keys() or not fields.keys() <= allowed or any(
        len(values) != 1 or not values[0] for values in fields.values()
    ):
        raise ValueError("provide city, date and one of block, vehicle or line")
    params = {name: values[0] for name, values in fields.items()}
    selectors = [key for key in ("block", "vehicle", "line") if key in params]
    if len(selectors) != 1:
        raise ValueError("provide exactly one of block, vehicle or line")
    for key in selectors:
        if len(params[key]) > 256:
            raise ValueError(f"{key} is too long")
    fmt = params.get("format", "json")
    if fmt not in ("json", "csv"):
        raise ValueError("format must be json or csv")
    lang = params.get("lang", "en")
    if lang not in ("en", "fr"):
        raise ValueError("lang must be en or fr")
    return (
        params["city"],
        _date(params["date"]),
        params.get("block"),
        params.get("vehicle"),
        params.get("line"),
        cast(Literal["json", "csv"], fmt),
        cast(Language, lang),
    )


def _fleet_supply_params(raw: bytes) -> tuple[str, date, int, Literal["json", "csv"], Language]:
    allowed = {"city", "date", "step", "format", "lang"}
    if len(raw) > 4096 or re.search(rb"%(?![a-fA-F0-9]{2})", raw):
        raise ValueError("invalid query string")
    fields = parse_qs(
        raw.decode("ascii"),
        keep_blank_values=True,
        strict_parsing=True,
        errors="strict",
        max_num_fields=len(allowed),
    )
    if not {"city", "date"} <= fields.keys() or not fields.keys() <= allowed or any(
        len(values) != 1 or not values[0] for values in fields.values()
    ):
        raise ValueError("provide city and date, and use each parameter once")
    params = {name: values[0] for name, values in fields.items()}
    step_raw = params.get("step", "60")
    if not step_raw.isdigit() or int(step_raw) not in VALID_STEPS:
        raise ValueError("step must be 15 or 60")
    fmt = params.get("format", "json")
    if fmt not in ("json", "csv"):
        raise ValueError("format must be json or csv")
    lang = params.get("lang", "en")
    if lang not in ("en", "fr"):
        raise ValueError("lang must be en or fr")
    return (
        params["city"],
        _date(params["date"]),
        int(step_raw),
        cast(Literal["json", "csv"], fmt),
        cast(Language, lang),
    )


def _schedule_diff_params(
    raw: bytes,
) -> tuple[str, date, date, str | None, int | None, Literal["json", "csv"], Language]:
    required = {"city", "before", "after"}
    optional = {"line", "direction", "format", "lang"}
    if len(raw) > 4096 or re.search(rb"%(?![a-fA-F0-9]{2})", raw):
        raise ValueError("invalid query string")
    fields = parse_qs(
        raw.decode("ascii"),
        keep_blank_values=True,
        strict_parsing=True,
        errors="strict",
        max_num_fields=len(required | optional),
    )
    if not required <= fields.keys() <= required | optional or any(
        len(values) != 1 or not values[0] for values in fields.values()
    ):
        raise ValueError("provide city, before and after, and use each parameter once")
    params = {name: values[0] for name, values in fields.items()}
    line = params.get("line")
    if line is not None and (not line.isprintable() or line != line.strip()):
        raise ValueError("line must be a valid schedule ID")
    direction = params.get("direction")
    if direction is not None and direction not in {"0", "1"}:
        raise ValueError("direction must be 0 or 1")
    if direction is not None and line is None:
        raise ValueError("direction requires line")
    output = params.get("format", "json")
    language = params.get("lang", "en")
    if output not in ("json", "csv") or language not in ("en", "fr"):
        raise ValueError("format must be json or csv and lang must be en or fr")
    return (
        params["city"],
        _date(params["before"]),
        _date(params["after"]),
        line,
        int(direction) if direction is not None else None,
        "csv" if output == "csv" else "json",
        "fr" if language == "fr" else "en",
    )


def _feed_validation_params(raw: bytes) -> tuple[str, date | None]:
    if len(raw) > 4096 or re.search(rb"%(?![a-fA-F0-9]{2})", raw):
        raise ValueError("invalid query string")
    fields = parse_qs(
        raw.decode("ascii"),
        keep_blank_values=True,
        strict_parsing=True,
        errors="strict",
        max_num_fields=2,
    )
    if not {"city"} <= fields.keys() <= {"city", "date"} or any(
        len(values) != 1 or not values[0] for values in fields.values()
    ):
        raise ValueError("provide city and an optional date, and use each parameter once")
    return fields["city"][0], _date(fields["date"][0]) if "date" in fields else None


def _health(raw: bytes) -> tuple[str, date, date]:
    required = {"city", "from", "to"}
    if len(raw) > 4096 or re.search(rb"%(?![a-fA-F0-9]{2})", raw):
        raise ValueError("invalid query string")
    fields = parse_qs(
        raw.decode("ascii"),
        keep_blank_values=True,
        strict_parsing=True,
        errors="strict",
        max_num_fields=len(required),
    )
    if fields.keys() != required or any(
        len(values) != 1 or not values[0] for values in fields.values()
    ):
        raise ValueError("provide city, from and to, and use each parameter once")
    params = {name: values[0] for name, values in fields.items()}
    return params["city"], _date(params["from"]), _date(params["to"])


def _range_diagnostic_params(
    raw: bytes,
) -> tuple[str, date, date, Literal["day", "week"], Literal["json", "csv"], Language]:
    required = {"city", "from", "to"}
    optional = {"group", "format", "lang"}
    if len(raw) > 4096 or re.search(rb"%(?![a-fA-F0-9]{2})", raw):
        raise ValueError("invalid query string")
    fields = parse_qs(
        raw.decode("ascii"),
        keep_blank_values=True,
        strict_parsing=True,
        errors="strict",
        max_num_fields=len(required | optional),
    )
    if not required <= fields.keys() <= required | optional or any(
        len(values) != 1 or not values[0] for values in fields.values()
    ):
        raise ValueError("provide city, from and to, and use each parameter once")
    params = {name: values[0] for name, values in fields.items()}
    group = params.get("group", "day")
    if group not in ("day", "week"):
        raise ValueError("group must be day or week")
    output = params.get("format", "json")
    language = params.get("lang", "en")
    if output not in ("json", "csv") or language not in ("en", "fr"):
        raise ValueError("format must be json or csv and lang must be en or fr")
    return (
        params["city"],
        _date(params["from"]),
        _date(params["to"]),
        cast(Literal["day", "week"], group),
        cast(Literal["json", "csv"], output),
        cast(Language, language),
    )


# Questions that scan every reading of the period: seconds of engine time for each week asked.
_HEAVY_MEASURES = frozenset((
    "crowding",
    "vehicle_days_in_service",
    "vehicle_field_completeness",
    "vehicle_reporting_gaps_per_100_hours",
    "vehicle_unfinished_trips",
    "waiting_and_gaps",
    *STRETCH_MEASURES,
))


def is_heavy(question: Question | Ranking) -> bool:
    """A period scan, which takes the heavy lane instead of the record lane."""
    if isinstance(question, Ranking):
        return question.kind == "vehicle" or is_heavy(question.question)
    return question.measure in _HEAVY_MEASURES or (
        question.measure == "vehicles" and question.vehicle is not None
    )


class QueryLane:
    def __init__(self, concurrency: int, queue_size: int, queue_timeout: float):
        self.slots = asyncio.BoundedSemaphore(concurrency)
        self.queue_size = queue_size
        self.queue_timeout = queue_timeout
        self.waiting = 0

    def is_busy(self) -> bool:
        return self.slots.locked() or self.waiting > 0

    async def acquire(self, *, wait: bool = True) -> tuple[bool, QueryTiming]:
        arrived = monotonic()
        if not self.slots.locked() and (wait or self.waiting == 0):
            await self.slots.acquire()
            return True, QueryTiming(False, 0, monotonic())
        if not wait or self.waiting >= self.queue_size:
            return False, QueryTiming(False, 0)
        self.waiting += 1
        try:
            async with asyncio.timeout(self.queue_timeout):
                await self.slots.acquire()
        except TimeoutError:
            return False, QueryTiming(True, (monotonic() - arrived) * 1000)
        finally:
            self.waiting -= 1
        started = monotonic()
        return True, QueryTiming(True, (started - arrived) * 1000, started)

    async def admit(
        self, send: ASGISendCallable, *, wait: bool = True, retry_after: int = 1
    ) -> QueryTiming | None:
        admitted, timing = await self.acquire(wait=wait)
        if not admitted:
            await respond(
                send, 503, {"message": BUSY_MESSAGE}, timing=timing, retry_after=retry_after
            )
            return None
        return timing

    def release_when_done(self, task: asyncio.Task[Any]) -> None:
        self.slots.release()
        if not task.cancelled():
            task.exception()


async def disconnected(receive: ASGIReceiveCallable) -> None:
    while (await receive())["type"] != "http.disconnect":
        pass


class Engine:
    def __init__(
        self,
        store: Store,
        concurrency: int,
        queue_size: int,
        queue_wait_ms: int,
        *,
        access_token: bytes | None = None,
    ):
        self.store = store
        self.record = QueryLane(concurrency, queue_size, queue_wait_ms / 1000)
        # Period scans take their own lane, so a cheap question never waits behind one.
        self.heavy = QueryLane(concurrency, queue_size, queue_wait_ms / 1000)
        self.catalogue = QueryLane(1, min(queue_size, 4), queue_wait_ms / 1000)
        self.quick = QueryLane(1, min(queue_size, 4), queue_wait_ms / 1000)
        self.small_store = replace(store, threads=1, memory_mib=min(store.memory_mib, 256))
        self.boot_id = uuid4().hex
        self.authorization = b"Bearer " + access_token if access_token else None

        self._cities_lock = asyncio.Lock()
        self._cities: dict[str, Any] | None = None
        self._cities_refresh_at = 0.0
        self._mirror_stamp: int | None = None
        self.stretch_answers = PartialResults(
            max_bytes=64 * 1024 * 1024, max_entries=32, ttl_s=STRETCH_ANSWER_TTL_S
        )
        self.stretch_pending: dict[tuple[str, ...], asyncio.Task[dict[str, Any]]] = {}
        self._in_flight: dict[tuple[Any, ...], _InFlightQuery] = {}

    def _current_mirror_stamp(self) -> int | None:
        if self.store.s3_endpoint:
            return None
        try:
            return self.store.mirror_stamp().stat().st_mtime_ns
        except FileNotFoundError:
            return None

    def _singleflight_key(self, method: str, path: str, raw: bytes) -> tuple[Any, ...]:
        pairs = parse_qsl(raw.decode("ascii"), keep_blank_values=True)
        pairs.sort()
        return (
            method,
            path,
            urlencode(pairs),
            self._current_mirror_stamp(),
            self.store.cleaning_version,
        )

    @staticmethod
    def _finish_timing(timing: QueryTiming) -> QueryTiming:
        if timing.started is None:
            return timing
        return replace(timing, engine_ms=(monotonic() - timing.started) * 1000)

    def _warm_can_admit(self, lane: QueryLane) -> bool:
        if lane.is_busy():
            return False
        # Do not start background warm work while public Record queries are active or waiting.
        return not (lane is self.heavy and self.record.is_busy())

    async def _run_coalesced(
        self,
        key: tuple[Any, ...],
        lane: QueryLane,
        work: Callable[[], tuple[dict[str, Any] | str, int]],
        send: ASGISendCallable,
        *,
        error_label: str,
        error_message: str,
        value_error_400: bool = False,
        warm: bool = False,
    ) -> None:
        entry = self._in_flight.get(key)
        if entry is not None and entry.task.done():
            self._in_flight.pop(key, None)
            entry = None
        if entry is None and warm and not self._warm_can_admit(lane):
            await respond(
                send,
                503,
                {"message": BUSY_MESSAGE},
                timing=QueryTiming(False, 0),
                retry_after=WARM_RETRY_AFTER_S,
            )
            return
        if entry is None:
            cancellation = QueryCancellation()

            async def runner() -> _CoalescedOutcome:
                current_task = asyncio.current_task()
                try:
                    if warm and not self._warm_can_admit(lane):
                        return _CoalescedOutcome(
                            status=503,
                            payload={"message": BUSY_MESSAGE},
                            timing=QueryTiming(False, 0),
                            retry_after=WARM_RETRY_AFTER_S,
                        )
                    admitted, timing = await lane.acquire(wait=not warm)
                    if not admitted:
                        return _CoalescedOutcome(
                            status=503,
                            payload={"message": BUSY_MESSAGE},
                            timing=timing,
                            retry_after=WARM_RETRY_AFTER_S if warm else 1,
                        )
                    try:
                        cancellation.check()
                    except QueryAbandoned:
                        lane.slots.release()
                        raise
                    ctx = contextvars.Context()
                    ctx.run(current_query.set, cancellation)
                    # Keep the slot until DuckDB stops, including when all callers disconnect.
                    thread_task = asyncio.create_task(asyncio.to_thread(ctx.run, work))
                    thread_task.add_done_callback(lane.release_when_done)
                    try:
                        payload, days_pending = await asyncio.shield(thread_task)
                    except UnknownCity as error:
                        return _CoalescedOutcome(
                            status=400,
                            payload={"message": str(error)},
                            timing=self._finish_timing(timing),
                        )
                    except NetworkCorridorsUnavailable as error:
                        return _CoalescedOutcome(
                            status=409,
                            payload={"reason": error.reason, "message": str(error)},
                            timing=self._finish_timing(timing),
                        )
                    except ValueError as error:
                        if value_error_400:
                            return _CoalescedOutcome(
                                status=400,
                                payload={"message": str(error)},
                                timing=self._finish_timing(timing),
                            )
                        LOGGER.error("%s failed (%s)", error_label, type(error).__name__)
                        return _CoalescedOutcome(
                            status=500,
                            payload={"message": error_message},
                            timing=self._finish_timing(timing),
                        )
                    except (duckdb.OutOfMemoryException, MemoryError) as error:
                        LOGGER.error("%s out of memory (%s)", error_label, type(error).__name__)
                        return _CoalescedOutcome(
                            status=503,
                            payload={"message": BUSY_MESSAGE},
                            timing=self._finish_timing(timing),
                            retry_after=OOM_RETRY_AFTER_S,
                        )
                    except QueryAbandoned:
                        raise
                    except Exception as error:
                        # DuckDB errors can include storage configuration. Log the class only.
                        LOGGER.error("%s failed (%s)", error_label, type(error).__name__)
                        return _CoalescedOutcome(
                            status=500,
                            payload={"message": error_message},
                            timing=self._finish_timing(timing),
                        )
                    else:
                        return _CoalescedOutcome(
                            status=200,
                            payload=payload,
                            timing=self._finish_timing(timing),
                            cleaning_version=self.store.cleaning_version,
                            days_pending=days_pending,
                        )
                finally:
                    current = self._in_flight.get(key)
                    if current is not None and current.task is current_task:
                        self._in_flight.pop(key, None)

            task = asyncio.create_task(runner())
            entry = _InFlightQuery(key=key, cancellation=cancellation, task=task)
            self._in_flight[key] = entry

            def cleanup(
                done: asyncio.Task[_CoalescedOutcome], target: _InFlightQuery = entry
            ) -> None:
                if self._in_flight.get(key) is target:
                    self._in_flight.pop(key, None)
                if not done.cancelled():
                    done.exception()

            task.add_done_callback(cleanup)

        entry.waiters += 1
        try:
            outcome = await asyncio.shield(entry.task)
        finally:
            entry.waiters -= 1
            if entry.waiters == 0 and not entry.task.done():
                if self._in_flight.get(key) is entry:
                    self._in_flight.pop(key, None)
                entry.cancellation.stop()
                entry.task.cancel()
                await asyncio.shield(asyncio.gather(entry.task, return_exceptions=True))

        await respond(
            send,
            outcome.status,
            outcome.payload,
            timing=outcome.timing,
            cleaning_version=outcome.cleaning_version,
            days_pending=outcome.days_pending,
            retry_after=outcome.retry_after,
        )

    def _load_cities(self) -> dict[str, Any]:
        stamp = None
        if not self.store.s3_endpoint:
            try:
                stamp = self.store.mirror_stamp().stat().st_mtime_ns
            except FileNotFoundError:
                pass
        if (
            self._cities is None
            or stamp != self._mirror_stamp
            or monotonic() >= self._cities_refresh_at
        ):
            catalog = city_catalog()
            for provider in catalog["providers"]:
                provider["record_through"] = self.store.record_through(provider["id"])
                if not self.store.s3_endpoint:
                    provider["record_receipts"] = self.store.record_receipts(provider["id"])
                    provider["stretch_receipts"] = self.store.stretch_receipts(provider["id"])
            if not self.store.s3_endpoint:
                receipts = {
                    row["id"]: {
                        "record": row["record_receipts"],
                        "stretch": row["stretch_receipts"],
                    }
                    for row in catalog["providers"]
                }
                catalog["record_receipts_revision"] = sha256(
                    json.dumps(receipts, sort_keys=True).encode()
                ).hexdigest()
            catalog["cleaning_version"] = self.store.cleaning_version
            self._cities = catalog
            self._mirror_stamp = stamp
            # A repaired receipt can be replaced without the scheduled mirror touching its stamp.
            self._cities_refresh_at = monotonic() + 30
        return self._cities

    def _published_receipts_revision(self) -> str | None:
        if self._cities is None or self.store.s3_endpoint:
            return None
        try:
            stamp = self.store.mirror_stamp().stat().st_mtime_ns
        except FileNotFoundError:
            stamp = None
        if stamp != self._mirror_stamp:
            return None
        return cast(str, self._cities["record_receipts_revision"])

    async def __call__(
        self, scope: Scope, receive: ASGIReceiveCallable, send: ASGISendCallable
    ) -> None:
        if scope["type"] != "http":
            raise RuntimeError("Only HTTP is supported")
        if self.authorization is not None:
            provided = [value for name, value in scope["headers"] if name == b"authorization"]
            if len(provided) != 1 or not compare_digest(provided[0], self.authorization):
                await respond(send, 401, {"message": "Unauthorized"})
                return
        if scope["method"] != "GET":
            await respond(send, 405, {"message": "use GET"})
            return
        if scope["path"] in {
            "/measure",
            "/ranking",
            "/data-health",
            "/missing-data",
            "/gps-integrity",
            "/blocks",
            "/fleet-supply",
            "/schedule-diff",
        }:
            revision = self._published_receipts_revision()
        else:
            revision = None

        async def send_answer(message: ASGISendEvent) -> None:
            if (message["type"] == "http.response.start" and revision is not None
                and revision == self._published_receipts_revision()):
                message["headers"] = [
                    *message.get("headers", []),
                    (b"x-transit-record-receipts", revision.encode("ascii")),
                ]
            await send(message)

        if scope["path"] in SCHEDULE_ROUTES | {
            "/measure",
            "/ranking",
            "/data-health",
            "/missing-data",
            "/gps-integrity",
            "/blocks",
            "/fleet-supply",
            "/schedule-diff",
            "/cities",
        }:
            cancellation = QueryCancellation()
            token = current_query.set(cancellation)
            try:
                request = asyncio.create_task(self._get(scope, send_answer if revision else send))
            finally:
                current_query.reset(token)
            gone = asyncio.create_task(disconnected(receive))
            try:
                await asyncio.wait((request, gone), return_when=asyncio.FIRST_COMPLETED)
                if request.done():
                    await request
                else:
                    await gone
            finally:
                if not request.done():
                    cancellation.stop()
                    request.cancel()
                gone.cancel()
                await asyncio.gather(request, gone, return_exceptions=True)
            return
        await self._get(scope, send)

    async def _get(self, scope: HTTPScope, send: ASGISendCallable) -> None:
        if scope["path"] == "/healthz":
            await respond(send, 200, {"boot_id": self.boot_id, "peak_rss_bytes": peak_rss_bytes()})
            return
        if scope["path"] == "/cities":
            if scope["query_string"]:
                await respond(send, 400, {"message": "this endpoint takes no parameters"})
            else:
                async with self._cities_lock:
                    catalog = await asyncio.to_thread(self._load_cities)
                await respond(send, 200, catalog, cleaning_version=self.store.cleaning_version)
            return
        if scope["path"] == "/how-we-measure":
            if scope["query_string"]:
                await respond(send, 400, {"message": "this endpoint takes no parameters"})
            else:
                await respond(send, 200, methods(), cleaning_version=self.store.cleaning_version)
            return
        require_public_city = (b"x-transit-require-public-city", b"1") in scope["headers"]
        warm = (b"x-transit-warm", b"1") in scope["headers"]
        if scope["path"] == "/data-health":
            await self._data_health(scope["query_string"], send, warm=warm)
            return
        if scope["path"] == "/missing-data":
            await self._missing_data(scope["query_string"], send, warm=warm)
            return
        if scope["path"] == "/gps-integrity":
            await self._gps_integrity(scope["query_string"], send, warm=warm)
            return
        if scope["path"] == "/blocks":
            await self._blocks(scope["query_string"], send, warm=warm)
            return
        if scope["path"] == "/fleet-supply":
            await self._fleet_supply(scope["query_string"], send, warm=warm)
            return
        if scope["path"] == "/schedule-diff":
            await self._schedule_diff(scope["query_string"], send, warm=warm)
            return
        if scope["path"] == "/feed-validation":
            await self._feed_validation(scope["query_string"], send, warm=warm)
            return
        route = scope["path"]
        if route not in SCHEDULE_ROUTES | {"/measure", "/ranking"}:
            await respond(send, 404, {"message": "not found"})
            return
        try:
            question: Question | Ranking | str
            language: Language
            include_method = True
            raw = scope["query_string"]
            lines = None
            if route in SCHEDULE_ROUTES:
                scoped_map = route == "/schedule-map"
                if scoped_map and (len(raw) > 4096 or re.search(rb"%(?![a-fA-F0-9]{2})", raw)):
                    raise ValueError("invalid query encoding or length")
                fields = parse_qs(
                    raw.decode("ascii"),
                    strict_parsing=True,
                    max_num_fields=2 if scoped_map else 1,
                    keep_blank_values=scoped_map,
                    errors="strict" if scoped_map else "replace",
                )
                if "city" not in fields or any(len(values) != 1 for values in fields.values()):
                    raise ValueError("provide city")
                if set(fields) - ({"city", "lines"} if scoped_map else {"city"}):
                    raise ValueError("unknown parameter")
                if "lines" in fields:
                    lines = set(_line_ids(fields["lines"][0]))
                question, output, language = fields["city"][0], "json", "en"
            else:
                question, output, language, include_method = _question(
                    raw, ranking=route == "/ranking"
                )
                if require_public_city:
                    selection = question.question if isinstance(question, Ranking) else question
                    await asyncio.to_thread(public_declaration, selection.city)
        except UnicodeError:
            await respond(send, 400, {"message": "invalid query encoding"})
            return
        except ValueError as error:
            await respond(send, 400, {"message": str(error)})
            return

        if isinstance(question, Question) and question.measure in STRETCH_MEASURES:
            await self._stretch(question, output, language, include_method, send, warm=warm)
            return
        lane = self.record
        if isinstance(question, str):
            lane = self.catalogue
        elif warm or is_heavy(question):
            # Background warm queries use the heavy lane so public Record slots stay free.
            lane = self.heavy
        elif (
            isinstance(question, Question)
            and output == "json"
            and (question.end - question.start).days < 31
            and SELECTIONS[question.measure][0].id == ALERT_COUNTS_ID
        ):
            # Alert questions read the compact advisory history. Long exports
            # and rankings can read additional data and stay on the record lane.
            lane = self.quick

        def run_query() -> tuple[dict[str, Any] | str, int]:
            check_query()
            if isinstance(question, str):
                if route in {"/schedule-index", "/schedule-map", "/corridor-map"}:
                    declaration, _ = public_declaration(question)
                    today = datetime.now(UTC).astimezone(service_zone(declaration)).date()
                    # From today: a city's first day has an index ahead of its clean day.
                    schedule = schedule_index(
                        self.small_store, question, today,
                        index=(
                            "corridors" if route == "/corridor-map"
                            else "maps" if route == "/schedule-map"
                            else "search"
                        ),
                    )
                    if schedule is not None and lines is not None:
                        shapes = schedule["route_shapes"]
                        schedule["route_shapes"] = {
                            line: shapes[line] for line in sorted(lines) if line in shapes
                        }
                    return {"schedule": schedule}, 0
                return search_index(self.small_store, question), 0
            if isinstance(question, Ranking):
                answer = rank(self.store, question, with_reference=output == "json")
                answer["excluded_count"] = len(answer["excluded"])
                answer["excluded"] = answer["excluded"][: question.limit]
                if not include_method:
                    answer = without_method_text(answer)
                payload = ranking_csv(answer, language) if output == "csv" else answer
            else:
                answer = ask(self.small_store if lane is self.quick else self.store, question)
                if not include_method:
                    answer = without_method_text(answer)
                payload = answer_csv(answer, language) if output == "csv" else answer
            return payload, len(answer["evidence"]["days_pending"])

        await self._run_coalesced(
            self._singleflight_key(scope["method"], route, raw),
            lane,
            run_query,
            send,
            error_label="engine query",
            error_message="query failed",
            warm=warm,
        )

    async def _stretch(
        self,
        question: Question,
        output: str,
        language: Language,
        include_method: bool,
        send: ASGISendCallable,
        *,
        warm: bool = False,
    ) -> None:
        """Answer within the soft deadline, or say busy and keep going for the retry.

        A long network question can take longer than the proxy waits. Its query runs
        detached from the request, keeps its heavy slot until DuckDB finishes, and
        leaves its answer for the reader's retry.
        """
        key = (repr(question), *stretch_stamp(self.store, question.city))
        timing = QueryTiming(False, 0, monotonic())
        cached: dict[str, Any] | None = self.stretch_answers.get(key)
        if cached is not None:
            answer = cached
        else:
            task = self.stretch_pending.get(key)
            if task is None:
                if warm and not self._warm_can_admit(self.heavy):
                    await respond(
                        send,
                        503,
                        {"message": BUSY_MESSAGE},
                        timing=QueryTiming(False, 0),
                        retry_after=WARM_RETRY_AFTER_S,
                    )
                    return
                admitted = await self.heavy.admit(
                    send, wait=not warm, retry_after=WARM_RETRY_AFTER_S if warm else 1
                )
                if admitted is None:
                    return
                timing = admitted
                # A fresh context: a disconnected caller does not interrupt this query.
                task = asyncio.create_task(
                    asyncio.to_thread(contextvars.Context().run, ask, self.store, question)
                )
                task.add_done_callback(self.heavy.release_when_done)
                self.stretch_pending[key] = task

                def settle(done: asyncio.Task[dict[str, Any]], key: tuple[str, ...] = key) -> None:
                    self.stretch_pending.pop(key, None)
                    if not done.cancelled() and done.exception() is None:
                        self.stretch_answers.put(key, done.result())

                task.add_done_callback(settle)
            try:
                answer = await asyncio.wait_for(asyncio.shield(task), STRETCH_SOFT_DEADLINE_S)
            except TimeoutError:
                await respond(
                    send, 503, {"message": BUSY_MESSAGE}, timing=timing,
                    retry_after=STRETCH_RETRY_AFTER_S,
                )  # fmt: skip
                return
            except UnknownCity as error:
                await respond(send, 400, {"message": str(error)}, timing=timing)
                return
            except (duckdb.OutOfMemoryException, MemoryError) as error:
                LOGGER.error("engine query out of memory (%s)", type(error).__name__)
                await respond(
                    send, 503, {"message": BUSY_MESSAGE}, timing=timing,
                    retry_after=OOM_RETRY_AFTER_S,
                )  # fmt: skip
                return
            except Exception as error:
                LOGGER.error("engine query failed (%s)", type(error).__name__)
                await respond(send, 500, {"message": "query failed"}, timing=timing)
                return
        if not include_method:
            answer = without_method_text(answer)
        payload = answer_csv(answer, language) if output == "csv" else answer
        await respond(
            send, 200, payload, timing=timing, cleaning_version=self.store.cleaning_version,
            days_pending=len(answer["evidence"]["days_pending"]),
        )  # fmt: skip

    async def _data_health(
        self, raw: bytes, send: ASGISendCallable, *, warm: bool = False
    ) -> None:
        try:
            city, start, end = _health(raw)
            # A private city has no answer, whoever asks, like /measure and /ranking.
            await asyncio.to_thread(public_declaration, city)
        except UnicodeError:
            await respond(send, 400, {"message": "invalid query encoding"})
            return
        except ValueError as error:
            await respond(send, 400, {"message": str(error)})
            return

        def run_health() -> tuple[dict[str, Any] | str, int]:
            answer = data_health(self.store, city, start, end)
            days_pending = sum(
                day["status"] not in {"present", "not_measured"} for day in answer["days"]
            )
            return answer, days_pending

        # Same admission as /measure, so health cannot bypass the overload limits.
        await self._run_coalesced(
            self._singleflight_key("GET", "/data-health", raw),
            self.heavy if warm else self.record,
            run_health,
            send,
            error_label="data health",
            error_message="data health failed",
            value_error_400=True,
            warm=warm,
        )

    async def _missing_data(
        self, raw: bytes, send: ASGISendCallable, *, warm: bool = False
    ) -> None:
        try:
            city, start, end, group, output, language = _range_diagnostic_params(raw)
            await asyncio.to_thread(public_declaration, city)
        except UnicodeError:
            await respond(send, 400, {"message": "invalid query encoding"})
            return
        except ValueError as error:
            await respond(send, 400, {"message": str(error)})
            return

        def run_missing() -> tuple[dict[str, Any] | str, int]:
            answer = missing_data(self.store, city, start, end)
            payload: dict[str, Any] | str = (
                missing_data_csv(answer, language, group=group) if output == "csv" else answer
            )
            return payload, int(answer["evidence"]["days_pending"])

        await self._run_coalesced(
            self._singleflight_key("GET", "/missing-data", raw),
            self.heavy if warm else self.record,
            run_missing,
            send,
            error_label="missing data",
            error_message="missing data failed",
            value_error_400=True,
            warm=warm,
        )

    async def _gps_integrity(
        self, raw: bytes, send: ASGISendCallable, *, warm: bool = False
    ) -> None:
        try:
            city, start, end, group, output, language = _range_diagnostic_params(raw)
            await asyncio.to_thread(public_declaration, city)
        except UnicodeError:
            await respond(send, 400, {"message": "invalid query encoding"})
            return
        except ValueError as error:
            await respond(send, 400, {"message": str(error)})
            return

        def run_gps() -> tuple[dict[str, Any] | str, int]:
            answer = gps_integrity(self.store, city, start, end)
            payload: dict[str, Any] | str = (
                gps_integrity_csv(answer, language, group=group) if output == "csv" else answer
            )
            return payload, int(answer["evidence"]["days_pending"])

        # Period scan over vehicle positions uses the heavy lane so record queries stay fast.
        await self._run_coalesced(
            self._singleflight_key("GET", "/gps-integrity", raw),
            self.heavy,
            run_gps,
            send,
            error_label="gps integrity",
            error_message="gps integrity failed",
            value_error_400=True,
            warm=warm,
        )

    async def _blocks(
        self, raw: bytes, send: ASGISendCallable, *, warm: bool = False
    ) -> None:
        try:
            city, day, block, vehicle, line, fmt, language = _blocks_params(raw)
            await asyncio.to_thread(public_declaration, city)
        except UnicodeError:
            await respond(send, 400, {"message": "invalid query encoding"})
            return
        except ValueError as error:
            await respond(send, 400, {"message": str(error)})
            return

        def run_blocks() -> tuple[dict[str, Any] | str, int]:
            answer = block_shifts(
                self.store,
                city,
                day,
                block=block,
                vehicle=vehicle,
                line=line,
            )
            payload: dict[str, Any] | str = (
                block_shifts_csv(answer, language) if fmt == "csv" else answer
            )
            return payload, int(answer["evidence"]["days_pending"])

        await self._run_coalesced(
            self._singleflight_key("GET", "/blocks", raw),
            self.heavy if warm else self.record,
            run_blocks,
            send,
            error_label="block shifts",
            error_message="block shifts failed",
            value_error_400=True,
            warm=warm,
        )

    async def _fleet_supply(
        self, raw: bytes, send: ASGISendCallable, *, warm: bool = False
    ) -> None:
        try:
            city, day, step, fmt, language = _fleet_supply_params(raw)
            await asyncio.to_thread(public_declaration, city)
        except UnicodeError:
            await respond(send, 400, {"message": "invalid query encoding"})
            return
        except ValueError as error:
            await respond(send, 400, {"message": str(error)})
            return

        def run_supply() -> tuple[dict[str, Any] | str, int]:
            answer = fleet_supply(self.store, city, day, step=step)
            payload: dict[str, Any] | str = (
                fleet_supply_csv(answer, language) if fmt == "csv" else answer
            )
            return payload, int(answer["evidence"]["days_pending"])

        await self._run_coalesced(
            self._singleflight_key("GET", "/fleet-supply", raw),
            self.heavy if warm else self.record,
            run_supply,
            send,
            error_label="fleet supply",
            error_message="fleet supply failed",
            value_error_400=True,
            warm=warm,
        )

    async def _schedule_diff(
        self, raw: bytes, send: ASGISendCallable, *, warm: bool = False
    ) -> None:
        try:
            city, before, after, line, direction, output, language = _schedule_diff_params(raw)
            await asyncio.to_thread(public_declaration, city)
        except UnicodeError:
            await respond(send, 400, {"message": "invalid query encoding"})
            return
        except ValueError as error:
            await respond(send, 400, {"message": str(error)})
            return

        def run_diff() -> tuple[dict[str, Any] | str, int]:
            answer = schedule_diff(
                self.store, city, before, after, line=line, direction=direction
            )
            payload: dict[str, Any] | str = (
                schedule_diff_csv(answer, language) if output == "csv" else answer
            )
            return payload, int(answer["evidence"]["days_pending"])

        await self._run_coalesced(
            self._singleflight_key("GET", "/schedule-diff", raw),
            self.heavy if warm else self.record,
            run_diff,
            send,
            error_label="schedule diff",
            error_message="schedule diff failed",
            value_error_400=True,
            warm=warm,
        )

    async def _feed_validation(
        self, raw: bytes, send: ASGISendCallable, *, warm: bool = False
    ) -> None:
        try:
            city, day = _feed_validation_params(raw)
            await asyncio.to_thread(public_declaration, city)
        except UnicodeError:
            await respond(send, 400, {"message": "invalid query encoding"})
            return
        except ValueError as error:
            await respond(send, 400, {"message": str(error)})
            return

        await self._run_coalesced(
            self._singleflight_key("GET", "/feed-validation", raw),
            self.catalogue,
            lambda: ({"city": city, "validation": feed_validation(self.small_store, city, day)}, 0),
            send,
            error_label="feed validation",
            error_message="feed validation failed",
            warm=warm,
        )


def main() -> None:
    store = Store.from_env()
    if not store.s3_endpoint:
        store = replace(store, partial_results=PartialResults())
    token_file = os.environ.get("ENGINE_ACCESS_TOKEN_FILE")
    access_token = None
    if token_file is not None:
        access_token = Path(token_file).read_bytes().rstrip(b"\r\n")
        if not re.fullmatch(rb"[!-~]+", access_token):
            raise ValueError("ENGINE_ACCESS_TOKEN_FILE must hold one nonempty bearer token")
    app = Engine(
        store,
        concurrency=env_int("ENGINE_CONCURRENCY", 2),
        queue_size=env_int("ENGINE_QUEUE_SIZE", 16, minimum=0),
        queue_wait_ms=env_int("ENGINE_QUEUE_WAIT_MS", 5000),
        access_token=access_token,
    )
    uvicorn.run(
        app,
        host=os.environ.get("ENGINE_HOST", "127.0.0.1"),
        port=env_int("ENGINE_PORT", 8080),
        workers=1,
        lifespan="off",
        ws="none",
        backlog=128,
        timeout_keep_alive=2,
        access_log=False,
    )
