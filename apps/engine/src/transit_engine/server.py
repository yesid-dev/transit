import asyncio
import contextvars
import json
import logging
import os
import re
import shutil
import sys
import threading
from collections.abc import Callable, Mapping
from dataclasses import dataclass, replace
from hmac import compare_digest
from pathlib import Path
from time import monotonic
from typing import Any, cast
from uuid import uuid4

import duckdb
import uvicorn
from uvicorn._types import ASGIReceiveCallable, ASGISendCallable, ASGISendEvent, HTTPScope, Scope

from transit_engine.busy import BusyWindow
from transit_engine.cancellation import (
    QueryAbandoned,
    QueryCancellation,
    check_query,
    current_query,
)
from transit_engine.cities import ANSWER_REVISION, city_catalog
from transit_engine.declarations import UnknownCity, public_declaration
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
# The VM's host-health snapshot is small; a larger file is not one.
MAX_HOST_SNAPSHOT_BYTES = 256 * 1024
# Cheap visitor routes that read manifests only and do not contend with heavy warm-up queries.
_CHEAP_VISITOR_ROUTES = frozenset(("data-health",))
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


JSON_CONTENT_TYPE = b"application/json"
CSV_CONTENT_TYPE = b"text/csv; charset=utf-8"


@dataclass(frozen=True)
class _EncodedPayload:
    body: bytes
    content_type: bytes


def _encode_payload(payload: dict[str, Any] | list[dict[str, Any]] | str) -> _EncodedPayload:
    if isinstance(payload, str):
        return _EncodedPayload(payload.encode("utf-8"), CSV_CONTENT_TYPE)
    return _EncodedPayload(
        json.dumps(payload, separators=(",", ":")).encode("utf-8"),
        JSON_CONTENT_TYPE,
    )


_BUSY_PAYLOAD = _encode_payload({"message": BUSY_MESSAGE})


def _encode_stretch_variant(
    answer: dict[str, Any], output: str, language: Language, include_method: bool
) -> _EncodedPayload:
    rendered = answer if include_method else without_method_text(answer)
    payload: dict[str, Any] | str = answer_csv(rendered, language) if output == "csv" else rendered
    return _encode_payload(payload)


@dataclass(frozen=True)
class _CachedStretch:
    answer: dict[str, Any]
    days_pending: int
    encoded: dict[tuple[str, str, bool], _EncodedPayload]


class _StretchBundle:
    """One stretch answer with lazy thread-safe encoding per requested variant."""

    def __init__(self, answer: dict[str, Any]) -> None:
        self.answer = answer
        self.days_pending = len(answer["evidence"]["days_pending"])
        self._encoded: dict[tuple[str, str, bool], _EncodedPayload] = {}
        self._lock = threading.Lock()

    def encode(
        self, output: str, language: Language, include_method: bool
    ) -> _EncodedPayload:
        variant = (output, language, include_method)
        with self._lock:
            cached = self._encoded.get(variant)
            if cached is not None:
                return cached
        encoded = _encode_stretch_variant(self.answer, output, language, include_method)
        with self._lock:
            return self._encoded.setdefault(variant, encoded)

    def cached_variant(
        self, output: str, language: Language, include_method: bool
    ) -> _EncodedPayload | None:
        with self._lock:
            return self._encoded.get((output, language, include_method))

    def to_cached(self) -> _CachedStretch:
        with self._lock:
            return _CachedStretch(self.answer, self.days_pending, dict(self._encoded))


@dataclass(frozen=True)
class _CoalescedOutcome:
    status: int
    payload: _EncodedPayload
    timing: QueryTiming
    cleaning_version: int | None = None
    days_pending: int | None = None
    retry_after: int = 1
    warm_reason: str | None = None
    lane_full: bool = False


@dataclass(eq=False)
class _InFlightQuery:
    key: tuple[Any, ...]
    lane: "QueryLane"
    cancellation: QueryCancellation
    task: asyncio.Task[_CoalescedOutcome]
    waiters: int = 0
    visitor_waiters: int = 0
    preempted: bool = False


def peak_rss_bytes() -> int | None:
    if sys.platform == "linux":
        from resource import RUSAGE_SELF, getrusage

        return int(getrusage(RUSAGE_SELF).ru_maxrss) * 1024
    return None


async def respond(
    send: ASGISendCallable,
    status: int,
    payload: _EncodedPayload | dict[str, Any] | list[dict[str, Any]] | str,
    *,
    timing: QueryTiming | None = None,
    cleaning_version: int | None = None,
    days_pending: int | None = None,
    retry_after: int = 1,
    warm_reason: str | None = None,
    lane_full: bool = False,
) -> None:
    encoded = payload if isinstance(payload, _EncodedPayload) else _encode_payload(payload)
    headers = [
        (b"content-type", encoded.content_type),
        (b"cache-control", b"no-store"),
        (b"x-engine-queued", b"true" if timing and timing.queued else b"false"),
        (b"x-transit-answer-revision", ANSWER_REVISION.encode("ascii")),
    ]
    if status == 503:
        headers.append((b"retry-after", str(retry_after).encode("ascii")))
        if warm_reason is not None:
            headers.append((b"x-transit-warm-reason", warm_reason.encode("ascii")))
        if lane_full:
            # The Record line is full or its wait ran out: overload. A side lane, a question
            # still running or a short memory says busy without it.
            headers.append((b"x-transit-busy-reason", b"full"))
    if status == 401:
        headers.append((b"www-authenticate", b"Bearer"))
    if cleaning_version is not None:
        headers.append((b"x-transit-cleaning-version", str(cleaning_version).encode("ascii")))
    if days_pending is not None:
        headers.append((b"x-transit-days-pending", str(days_pending).encode("ascii")))
    if timing is not None:
        headers.append((b"server-timing", timing.header()))
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": encoded.body})


class QueryLane:
    """One line of visitor questions with its own slots, waiting room and wait limit.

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
        self.slots = asyncio.BoundedSemaphore(concurrency)
        self.queue_size = queue_size
        self.queue_timeout = queue_timeout
        self.waiting = 0
        self.busy = busy

    def is_busy(self) -> bool:
        return self.slots.locked() or self.waiting > 0

    async def acquire(self, *, wait: bool = True) -> tuple[bool, QueryTiming]:
        admitted, timing = await self._acquire(wait=wait)
        # Only a visitor waits in line; warm-up asks without waiting and yields when refused.
        if wait and self.busy is not None:
            self.busy.note(admitted)
        return admitted, timing

    async def _acquire(self, *, wait: bool) -> tuple[bool, QueryTiming]:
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
        self,
        send: ASGISendCallable,
        *,
        wait: bool = True,
        retry_after: int = 1,
        warm_reason: str | None = None,
    ) -> QueryTiming | None:
        admitted, timing = await self.acquire(wait=wait)
        if not admitted:
            await respond(
                send,
                503,
                _BUSY_PAYLOAD,
                timing=timing,
                retry_after=retry_after,
                warm_reason=warm_reason,
                lane_full=warm_reason is None and self.busy is not None,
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
        preempt_warm: bool = False,
        host_health_file: Path | None = None,
    ):
        self.store = store
        self.host_health_file = host_health_file
        self.busy = BusyWindow()
        wait_s = queue_wait_ms / 1000
        self.record = QueryLane(concurrency, queue_size, wait_s, self.busy)
        # Period scans take their own lane, so a cheap question never waits behind one.
        self.heavy = QueryLane(concurrency, queue_size, wait_s)
        self.catalogue = QueryLane(1, min(queue_size, 4), wait_s)
        self.quick = QueryLane(1, min(queue_size, 4), wait_s)
        self.small_store = replace(store, threads=1, memory_mib=min(store.memory_mib, 256))
        self.boot_id = uuid4().hex
        self.authorization = b"Bearer " + access_token if access_token else None

        self._cities_lock = asyncio.Lock()
        self._cities: dict[str, Any] | None = None
        self._cities_encoded: _EncodedPayload | None = None
        self._cities_refresh_at = 0.0
        self._mirror_stamp: int | None = None
        self.stretch_answers = PartialResults(
            max_bytes=64 * 1024 * 1024, max_entries=32, ttl_s=STRETCH_ANSWER_TTL_S
        )
        self.stretch_pending: dict[tuple[str, ...], asyncio.Task[_StretchBundle]] = {}
        self._warm_stretches: dict[tuple[str, ...], QueryCancellation] = {}
        self._in_flight: dict[tuple[Any, ...], _InFlightQuery] = {}
        self._warm_in_flight: set[_InFlightQuery] = set()
        self._visitors_active = 0
        self._preempt_warm_enabled = preempt_warm
        self.warm_yield_counts: dict[str, int] = {}

    def _current_mirror_stamp(self) -> int | None:
        return self.store.mirror_revision()

    def _singleflight_key(
        self, method: str, path: str, fields: Mapping[str, str]
    ) -> tuple[Any, ...]:
        return (
            method,
            path,
            tuple(sorted(fields.items())),
            self._current_mirror_stamp(),
            self.store.cleaning_version,
        )

    @staticmethod
    def _finish_timing(timing: QueryTiming) -> QueryTiming:
        if timing.started is None:
            return timing
        return replace(timing, engine_ms=(monotonic() - timing.started) * 1000)

    def _note_warm_yield(self, reason: str) -> None:
        count = self.warm_yield_counts.get(reason, 0) + 1
        self.warm_yield_counts[reason] = count
        LOGGER.info("warm yield reason=%s count=%d", reason, count)

    @staticmethod
    def _warm_busy_outcome(
        reason: str, *, timing: QueryTiming | None = None
    ) -> _CoalescedOutcome:
        return _CoalescedOutcome(
            status=503,
            payload=_BUSY_PAYLOAD,
            timing=timing or QueryTiming(False, 0),
            retry_after=WARM_RETRY_AFTER_S,
            warm_reason=reason,
        )

    async def _respond_warm_busy(
        self, send: ASGISendCallable, reason: str, *, note: bool = False
    ) -> None:
        if note:
            self._note_warm_yield(reason)
        await respond(
            send,
            503,
            _BUSY_PAYLOAD,
            timing=QueryTiming(False, 0),
            retry_after=WARM_RETRY_AFTER_S,
            warm_reason=reason,
        )

    def _warm_refusal_reason(self, lane: QueryLane) -> str | None:
        if lane.is_busy():
            return "lane_busy"
        # Do not start background warm work while public Record queries are active or waiting.
        if lane is self.heavy and self.record.is_busy():
            return "record_busy"
        return None

    def _preempt_warm(
        self,
        *,
        exclude_key: tuple[Any, ...] | None = None,
        exclude_stretch_key: tuple[str, ...] | None = None,
        only_lane: QueryLane | None = None,
    ) -> None:
        if not self._preempt_warm_enabled:
            return
        # Yield background warm-only queries so contending visitors get the lane and CPU.
        for active in list(self._warm_in_flight):
            if active.key == exclude_key or active.visitor_waiters > 0 or active.preempted:
                continue
            if only_lane is not None and active.lane is not only_lane:
                continue
            active.preempted = True
            self._warm_in_flight.discard(active)
            if self._in_flight.get(active.key) is active:
                self._in_flight.pop(active.key, None)
            self._note_warm_yield("preempted")
            active.cancellation.stop()
        if only_lane is None or only_lane is self.heavy:
            for stretch_key, cancellation in list(self._warm_stretches.items()):
                if stretch_key == exclude_stretch_key:
                    continue
                self._warm_stretches.pop(stretch_key, None)
                self.stretch_pending.pop(stretch_key, None)
                self._note_warm_yield("preempted")
                cancellation.stop()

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
        contends_globally: bool = False,
        preempt_same_lane: bool = False,
    ) -> None:
        if not warm and contends_globally:
            self._visitors_active += 1
        try:
            entry = self._in_flight.get(key)
            if entry is not None and (entry.task.done() or entry.preempted):
                if self._in_flight.get(key) is entry:
                    self._in_flight.pop(key, None)
                self._warm_in_flight.discard(entry)
                entry = None
            if not warm:
                if entry is not None:
                    # Promote an existing warm query to visitor priority instead of preempting it.
                    entry.visitor_waiters += 1
                    self._warm_in_flight.discard(entry)
                if contends_globally:
                    self._preempt_warm(exclude_key=key)
                elif preempt_same_lane:
                    self._preempt_warm(exclude_key=key, only_lane=lane)
            if entry is None and warm:
                reason = self._warm_refusal_reason(lane)
                if reason is not None:
                    await self._respond_warm_busy(send, reason, note=True)
                    return
            if entry is None:
                cancellation = QueryCancellation()
                created: _InFlightQuery | None = None

                async def runner() -> _CoalescedOutcome:
                    current_task = asyncio.current_task()
                    assert created is not None
                    try:
                        warm_only = warm and created.visitor_waiters == 0
                        if warm_only:
                            if created.preempted:
                                return self._warm_busy_outcome("preempted")
                            reason = self._warm_refusal_reason(lane)
                            if reason is not None:
                                self._note_warm_yield(reason)
                                return self._warm_busy_outcome(reason)
                        admitted, timing = await lane.acquire(wait=not warm_only)
                        if not admitted:
                            if warm_only:
                                self._note_warm_yield("lane_busy")
                                return self._warm_busy_outcome("lane_busy", timing=timing)
                            return _CoalescedOutcome(
                                status=503,
                                payload=_BUSY_PAYLOAD,
                                timing=timing,
                                retry_after=1,
                                lane_full=lane.busy is not None,
                            )
                        try:
                            cancellation.check()
                        except QueryAbandoned:
                            lane.slots.release()
                            if created.preempted:
                                return self._warm_busy_outcome("preempted")
                            raise

                        def run_and_encode() -> tuple[_EncodedPayload, int]:
                            raw_payload, pending = work()
                            check_query()
                            return _encode_payload(raw_payload), pending

                        ctx = contextvars.Context()
                        ctx.run(current_query.set, cancellation)
                        # Keep the slot until DuckDB stops, including when all callers disconnect.
                        thread_task = asyncio.create_task(
                            asyncio.to_thread(ctx.run, run_and_encode)
                        )
                        thread_task.add_done_callback(lane.release_when_done)
                        try:
                            encoded_payload, days_pending = await asyncio.shield(thread_task)
                        except (QueryAbandoned, duckdb.InterruptException):
                            if created.preempted:
                                return self._warm_busy_outcome("preempted")
                            raise
                        except UnknownCity as error:
                            if created.preempted:
                                return self._warm_busy_outcome("preempted")
                            return _CoalescedOutcome(
                                status=400,
                                payload=_encode_payload({"message": str(error)}),
                                timing=self._finish_timing(timing),
                            )
                        except NetworkCorridorsUnavailable as error:
                            if created.preempted:
                                return self._warm_busy_outcome("preempted")
                            return _CoalescedOutcome(
                                status=409,
                                payload=_encode_payload(
                                    {"reason": error.reason, "message": str(error)}
                                ),
                                timing=self._finish_timing(timing),
                            )
                        except ValueError as error:
                            if created.preempted:
                                return self._warm_busy_outcome("preempted")
                            if value_error_400:
                                return _CoalescedOutcome(
                                    status=400,
                                    payload=_encode_payload({"message": str(error)}),
                                    timing=self._finish_timing(timing),
                                )
                            LOGGER.error("%s failed (%s)", error_label, type(error).__name__)
                            return _CoalescedOutcome(
                                status=500,
                                payload=_encode_payload({"message": error_message}),
                                timing=self._finish_timing(timing),
                            )
                        except (duckdb.OutOfMemoryException, MemoryError) as error:
                            if created.preempted:
                                return self._warm_busy_outcome("preempted")
                            LOGGER.error("%s out of memory (%s)", error_label, type(error).__name__)
                            return _CoalescedOutcome(
                                status=503,
                                payload=_BUSY_PAYLOAD,
                                timing=self._finish_timing(timing),
                                retry_after=OOM_RETRY_AFTER_S,
                            )
                        except Exception as error:
                            if created.preempted:
                                return self._warm_busy_outcome("preempted")
                            # DuckDB errors can include storage configuration. Log the class only.
                            LOGGER.error("%s failed (%s)", error_label, type(error).__name__)
                            return _CoalescedOutcome(
                                status=500,
                                payload=_encode_payload({"message": error_message}),
                                timing=self._finish_timing(timing),
                            )
                        else:
                            return _CoalescedOutcome(
                                status=200,
                                payload=encoded_payload,
                                timing=self._finish_timing(timing),
                                cleaning_version=self.store.cleaning_version,
                                days_pending=days_pending,
                            )
                    finally:
                        self._warm_in_flight.discard(created)
                        current = self._in_flight.get(key)
                        if current is not None and current.task is current_task:
                            self._in_flight.pop(key, None)

                task = asyncio.create_task(runner())
                entry = _InFlightQuery(
                    key=key,
                    lane=lane,
                    cancellation=cancellation,
                    task=task,
                    visitor_waiters=0 if warm else 1,
                )
                created = entry
                self._in_flight[key] = entry
                if warm:
                    self._warm_in_flight.add(entry)

                def cleanup(
                    done: asyncio.Task[_CoalescedOutcome], target: _InFlightQuery = entry
                ) -> None:
                    self._warm_in_flight.discard(target)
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
                if not warm:
                    entry.visitor_waiters -= 1
                    if entry.waiters > 0 and entry.visitor_waiters == 0 and not entry.task.done():
                        self._warm_in_flight.add(entry)
                        if self._visitors_active > int(contends_globally):
                            self._preempt_warm()
                if entry.waiters == 0 and not entry.task.done():
                    self._warm_in_flight.discard(entry)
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
                warm_reason=outcome.warm_reason,
                lane_full=outcome.lane_full,
            )
        finally:
            if not warm and contends_globally:
                self._visitors_active -= 1

    def _load_cities(self) -> _EncodedPayload:
        stamp = self.store.mirror_revision()
        if (
            self._cities is None
            or self._cities_encoded is None
            or stamp != self._mirror_stamp
            or monotonic() >= self._cities_refresh_at
        ):
            catalog = city_catalog()
            for provider in catalog["providers"]:
                provider["record_through"] = self.store.record_through(provider["id"])
            receipts_revision = self.store.local_receipts(catalog["providers"])
            if receipts_revision is not None:
                catalog["record_receipts_revision"] = receipts_revision
            catalog["cleaning_version"] = self.store.cleaning_version
            catalog["capabilities"] = CAPABILITIES
            self._cities = catalog
            self._cities_encoded = _encode_payload(catalog)
            self._mirror_stamp = stamp
            # A repaired receipt can be replaced without the scheduled mirror touching its stamp.
            self._cities_refresh_at = monotonic() + 30
        return self._cities_encoded

    def _ops_health(self) -> dict[str, Any]:
        """Live disk usage of the clean root and the VM's last host-health snapshot."""
        health: dict[str, Any] = {"status": "ok", "boot_id": self.boot_id, "disk": None}
        if not self.store.root.startswith("s3://"):
            try:
                usage = shutil.disk_usage(self.store.root)
            except OSError:
                pass
            else:
                health["disk"] = {
                    "total_bytes": usage.total,
                    "free_bytes": usage.free,
                    "used_bytes": usage.used,
                }
        snapshot, error = read_host_snapshot(self.host_health_file)
        health["host_snapshot"] = snapshot
        if error is not None:
            health["host_snapshot_error"] = error
        return health

    def _published_receipts_revision(self) -> str | None:
        if self._cities is None or "record_receipts_revision" not in self._cities:
            return None
        if self.store.mirror_revision() != self._mirror_stamp:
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
            partials = self.store.partial_results
            await respond(
                send,
                200,
                {
                    "boot_id": self.boot_id,
                    "peak_rss_bytes": peak_rss_bytes(),
                    "partials": partials.stats() if partials is not None else None,
                },
            )
            return
        if scope["path"] == "/ops-healthz":
            # Host details are served only behind the bearer token checked in __call__.
            if self.authorization is None:
                await respond(send, 404, {"message": "not found"})
            else:
                health = await asyncio.to_thread(self._ops_health)
                # Read on the event loop, where the lanes count, never from the worker thread.
                health["busy"] = self.busy.snapshot()
                await respond(send, 200, health)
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
                public_declaration(fields["city"])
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
        is_cheap = row.name in _CHEAP_VISITOR_ROUTES
        contends_globally = (
            not warm and not is_cheap and not row.small_store and lane is not self.quick
        )
        preempt_same_lane = not warm and not is_cheap and not contends_globally
        await self._run_coalesced(
            self._singleflight_key("GET", row.path, fields),
            lane,
            work,
            send,
            error_label=error_label,
            error_message=error_message,
            value_error_400=row.value_errors_are_400,
            warm=warm,
            contends_globally=contends_globally,
            preempt_same_lane=preempt_same_lane,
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
        cached: _CachedStretch | None = self.stretch_answers.get(key)
        if cached is not None:
            encoded = cached.encoded.get((output, language, include_method))
            if encoded is None:
                encoded = await asyncio.to_thread(
                    _encode_stretch_variant, cached.answer, output, language, include_method
                )
            days_pending = cached.days_pending
        else:
            if not warm:
                self._visitors_active += 1
            try:
                if not warm:
                    if key in self.stretch_pending:
                        self._warm_stretches.pop(key, None)
                    self._preempt_warm(exclude_stretch_key=key)
                task = self.stretch_pending.get(key)
                stretch_cancel = self._warm_stretches.get(key) if warm else None
                if task is None:
                    if warm:
                        reason = self._warm_refusal_reason(self.heavy)
                        if reason is not None:
                            await self._respond_warm_busy(send, reason, note=True)
                            return
                    admitted = await self.heavy.admit(
                        send,
                        wait=not warm,
                        retry_after=WARM_RETRY_AFTER_S if warm else 1,
                        warm_reason="lane_busy" if warm else None,
                    )
                    if admitted is None:
                        if warm:
                            self._note_warm_yield("lane_busy")
                        return
                    timing = admitted
                    # A fresh context: a disconnected visitor does not interrupt this query,
                    # while a warm-only stretch can still yield if an unrelated visitor arrives.
                    ctx = contextvars.Context()
                    stretch_cancel = None
                    if warm:
                        stretch_cancel = QueryCancellation()
                        ctx.run(current_query.set, stretch_cancel)
                        self._warm_stretches[key] = stretch_cancel

                    def run_stretch() -> _StretchBundle:
                        bundle = _StretchBundle(ask(self.store, question))
                        check_query()
                        bundle.encode(output, language, include_method)
                        return bundle

                    task = asyncio.create_task(asyncio.to_thread(ctx.run, run_stretch))
                    task.add_done_callback(self.heavy.release_when_done)
                    self.stretch_pending[key] = task

                    def settle(
                        done: asyncio.Task[_StretchBundle],
                        key: tuple[str, ...] = key,
                        target: asyncio.Task[_StretchBundle] = task,
                        cancel: QueryCancellation | None = stretch_cancel,
                    ) -> None:
                        if self.stretch_pending.get(key) is target:
                            self.stretch_pending.pop(key, None)
                        if cancel is not None and self._warm_stretches.get(key) is cancel:
                            self._warm_stretches.pop(key, None)
                        if (
                            not done.cancelled()
                            and done.exception() is None
                            and (cancel is None or not cancel.stopped)
                        ):
                            self.stretch_answers.put(key, done.result().to_cached())

                    task.add_done_callback(settle)
                try:
                    bundle = await asyncio.wait_for(
                        asyncio.shield(task), STRETCH_SOFT_DEADLINE_S
                    )
                    encoded = bundle.cached_variant(output, language, include_method)
                    if encoded is None:
                        encoded = await asyncio.to_thread(
                            bundle.encode, output, language, include_method
                        )
                    days_pending = bundle.days_pending
                except TimeoutError:
                    if stretch_cancel is not None and stretch_cancel.stopped:
                        await self._respond_warm_busy(send, "preempted")
                        return
                    await respond(
                        send, 503, _BUSY_PAYLOAD, timing=timing,
                        retry_after=STRETCH_RETRY_AFTER_S,
                    )  # fmt: skip
                    return
                except (QueryAbandoned, duckdb.InterruptException):
                    await self._respond_warm_busy(send, "preempted")
                    return
                except UnknownCity as error:
                    if stretch_cancel is not None and stretch_cancel.stopped:
                        await self._respond_warm_busy(send, "preempted")
                        return
                    await respond(send, 400, {"message": str(error)}, timing=timing)
                    return
                except (duckdb.OutOfMemoryException, MemoryError) as error:
                    if stretch_cancel is not None and stretch_cancel.stopped:
                        await self._respond_warm_busy(send, "preempted")
                        return
                    LOGGER.error("engine query out of memory (%s)", type(error).__name__)
                    await respond(
                        send, 503, _BUSY_PAYLOAD, timing=timing,
                        retry_after=OOM_RETRY_AFTER_S,
                    )  # fmt: skip
                    return
                except Exception as error:
                    if stretch_cancel is not None and stretch_cancel.stopped:
                        await self._respond_warm_busy(send, "preempted")
                        return
                    LOGGER.error("engine query failed (%s)", type(error).__name__)
                    await respond(send, 500, {"message": "query failed"}, timing=timing)
                    return
            finally:
                if not warm:
                    self._visitors_active -= 1
        await respond(
            send, 200, encoded, timing=timing, cleaning_version=self.store.cleaning_version,
            days_pending=days_pending,
        )  # fmt: skip


def read_host_snapshot(path: Path | None) -> tuple[dict[str, Any] | None, str | None]:
    """The snapshot object, or None and a reason code that names no path or message."""
    if path is None:
        return None, "not_configured"
    try:
        with path.open("rb") as handle:
            data = handle.read(MAX_HOST_SNAPSHOT_BYTES + 1)
    except FileNotFoundError:
        return None, "missing"
    except OSError:
        return None, "unreadable"
    if len(data) > MAX_HOST_SNAPSHOT_BYTES:
        return None, "too_large"
    try:
        snapshot = json.loads(data)
    except ValueError:
        return None, "invalid"
    if not isinstance(snapshot, dict):
        return None, "invalid"
    return snapshot, None


def main() -> None:
    store = Store.from_env().with_default_partial_results()
    token_file = os.environ.get("ENGINE_ACCESS_TOKEN_FILE")
    access_token = None
    if token_file is not None:
        access_token = Path(token_file).read_bytes().rstrip(b"\r\n")
        if not re.fullmatch(rb"[!-~]+", access_token):
            raise ValueError("ENGINE_ACCESS_TOKEN_FILE must hold one nonempty bearer token")
    host_file = os.environ.get("ENGINE_HOST_HEALTH_FILE")
    app = Engine(
        store,
        concurrency=env_int("ENGINE_CONCURRENCY", 2),
        queue_size=env_int("ENGINE_QUEUE_SIZE", 16, minimum=0),
        queue_wait_ms=env_int("ENGINE_QUEUE_WAIT_MS", 5000),
        access_token=access_token,
        preempt_warm=os.environ.get("ENGINE_WARM_PREEMPT") == "1",
        host_health_file=Path(host_file) if host_file else None,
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
