import asyncio
import contextvars
import json
import logging
import os
import re
import sys
from collections.abc import Callable
from dataclasses import dataclass, replace
from hashlib import sha256
from hmac import compare_digest
from pathlib import Path
from time import monotonic
from typing import Any, cast
from urllib.parse import parse_qsl, urlencode
from uuid import uuid4

import duckdb
import uvicorn
from uvicorn._types import ASGIReceiveCallable, ASGISendCallable, ASGISendEvent, HTTPScope, Scope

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
)
from transit_engine.measures import (
    Language,
    NetworkCorridorsUnavailable,
    Question,
    answer_csv,
    ask,
    methods,
)
from transit_engine.partials import PartialResults
from transit_engine.question_catalogue import (
    CANCELLED_ON_DISCONNECT,
    CAPABILITIES,
    ENGINE_QUESTIONS,
    RECEIPT_PATHS,
    QuestionRow,
    without_method_text,
)
from transit_engine.store import Store, env_int
from transit_engine.stretches import STRETCH_ANSWER_TTL_S, stretch_stamp

BUSY_MESSAGE = "busy, try again"
OOM_RETRY_AFTER_S = 5
WARM_RETRY_AFTER_S = 2
# The origin deadline is 25 s. A stretch question still running after this says busy and
# keeps going; the reader retries after STRETCH_RETRY_AFTER_S and gets the finished answer.
STRETCH_SOFT_DEADLINE_S = env_int("ENGINE_STRETCH_SOFT_DEADLINE_S", 20)
STRETCH_RETRY_AFTER_S = 15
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
            catalog["capabilities"] = CAPABILITIES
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
        revision = (
            self._published_receipts_revision() if scope["path"] in RECEIPT_PATHS else None
        )

        async def send_answer(message: ASGISendEvent) -> None:
            if (message["type"] == "http.response.start" and revision is not None
                and revision == self._published_receipts_revision()):
                message["headers"] = [
                    *message.get("headers", []),
                    (b"x-transit-record-receipts", revision.encode("ascii")),
                ]
            await send(message)

        if scope["path"] in CANCELLED_ON_DISCONNECT:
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
        row = ENGINE_QUESTIONS.get(scope["path"])
        if row is None:
            await respond(send, 404, {"message": "not found"})
            return
        await self._ask(
            row,
            scope["query_string"],
            send,
            warm=(b"x-transit-warm", b"1") in scope["headers"],
            require_public_city=(b"x-transit-require-public-city", b"1") in scope["headers"],
        )

    async def _ask(
        self,
        row: QuestionRow,
        raw: bytes,
        send: ASGISendCallable,
        *,
        warm: bool,
        require_public_city: bool,
    ) -> None:
        """Run one catalogue question: parse, check the city, pick a lane and answer."""
        arguments = cast(Callable[[dict[str, str]], Any], row.arguments)
        try:
            fields = row.fields(raw)
            parsed = arguments(fields)
            if row.public_city == "always" or (
                row.public_city == "on_request" and require_public_city
            ):
                await asyncio.to_thread(public_declaration, fields["city"])
        except UnicodeError:
            await respond(send, 400, {"message": "invalid query encoding"})
            return
        except ValueError as error:
            await respond(send, 400, {"message": str(error)})
            return

        if row.detached is not None and row.detached(parsed):
            question, output, language, include_method = parsed
            await self._stretch(question, output, language, include_method, send, warm=warm)
            return
        lane = {"record": self.record, "heavy": self.heavy, "catalogue": self.catalogue}[
            cast(str, row.lane)
        ]
        if lane is self.record:
            if warm or (row.heavy is not None and row.heavy(parsed)):
                # Background warm queries use the heavy lane so public Record slots stay free.
                lane = self.heavy
            elif row.quick is not None and row.quick(parsed):
                lane = self.quick
        store = self.small_store if row.small_store or lane is self.quick else self.store
        answer = cast(Callable[[Store, Any], tuple[dict[str, Any] | str, int]], row.answer)

        def work() -> tuple[dict[str, Any] | str, int]:
            check_query()
            return answer(store, parsed)

        error_label, error_message = row.failure
        await self._run_coalesced(
            self._singleflight_key("GET", row.path, raw),
            lane,
            work,
            send,
            error_label=error_label,
            error_message=error_message,
            value_error_400=row.value_errors_are_400,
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
