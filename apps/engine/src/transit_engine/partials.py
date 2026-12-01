"""Bounded, disposable per-process compressed LRU cache for daily partials and answers."""

import pickle
import zlib
from collections import OrderedDict
from collections.abc import Callable
from threading import Lock
from time import monotonic
from typing import Any, cast

from transit_engine.cancellation import check_query

type PartialKey = tuple[str | None, ...]


class PartialResults:
    def __init__(
        self,
        max_bytes: int = 32 * 1024 * 1024,
        max_entries: int = 2048,
        *,
        ttl_s: float | None = None,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self._max_bytes = max_bytes
        self._max_entries = max_entries
        self._ttl_s = ttl_s
        self.clock = clock
        self._data: OrderedDict[PartialKey, tuple[float | None, bytes]] = OrderedDict()
        self._bytes = 0
        self._lock = Lock()

    def _now(self) -> float:
        return monotonic() if self.clock is None else self.clock()

    def get(self, key: PartialKey) -> Any | None:
        with self._lock:
            entry = self._data.get(key)
            if entry is None:
                return None
            expires, payload = entry
            if expires is not None and self._now() >= expires:
                del self._data[key]
                self._bytes -= len(payload)
                return None
            self._data.move_to_end(key)
        # These bytes only come from pickle.dumps in this process. Loading a
        # fresh object also keeps callers from mutating cached results.
        return pickle.loads(zlib.decompress(payload))

    def put(self, key: PartialKey, value: Any) -> None:
        payload = zlib.compress(pickle.dumps(value, protocol=pickle.HIGHEST_PROTOCOL), level=1)
        if len(payload) > self._max_bytes:
            return
        expires = self._now() + self._ttl_s if self._ttl_s is not None else None
        with self._lock:
            previous = self._data.pop(key, None)
            self._bytes += len(payload) - (len(previous[1]) if previous else 0)
            self._data[key] = (expires, payload)
            while self._bytes > self._max_bytes or len(self._data) > self._max_entries:
                _, (_, oldest) = self._data.popitem(last=False)
                self._bytes -= len(oldest)

    def read_or_compute[T](self, key: PartialKey, compute: Callable[[], T]) -> T:
        check_query()
        cached = self.get(key)
        if cached is not None:
            return cast(T, cached)
        result = compute()
        check_query()
        self.put(key, result)
        return result
