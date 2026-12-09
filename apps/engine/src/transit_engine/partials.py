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

DEFAULT_PARTIALS_MAX_MIB = 512
DEFAULT_PARTIALS_MAX_BYTES = DEFAULT_PARTIALS_MAX_MIB * 1024 * 1024
DEFAULT_PARTIALS_MAX_ENTRIES = 65_536


class PartialResults:
    def __init__(
        self,
        max_bytes: int = DEFAULT_PARTIALS_MAX_BYTES,
        max_entries: int = DEFAULT_PARTIALS_MAX_ENTRIES,
        *,
        ttl_s: float | None = None,
        clock: Callable[[], float] | None = None,
    ) -> None:
        if max_bytes < 0 or max_entries < 0:
            raise ValueError("max_bytes and max_entries must be nonnegative")
        self._max_bytes = max_bytes
        self._max_entries = max_entries
        self._ttl_s = ttl_s
        self.clock = clock
        self._data: OrderedDict[PartialKey, tuple[float | None, bytes]] = OrderedDict()
        self._bytes = 0
        self._hits = 0
        self._misses = 0
        self._evictions = 0
        self._lock = Lock()

    def _now(self) -> float:
        return monotonic() if self.clock is None else self.clock()

    def stats(self) -> dict[str, int]:
        with self._lock:
            return {
                "hits": self._hits,
                "misses": self._misses,
                "evictions": self._evictions,
                "entries": len(self._data),
                "bytes": self._bytes,
                "max_bytes": self._max_bytes,
                "max_entries": self._max_entries,
            }

    def get(self, key: PartialKey) -> Any | None:
        with self._lock:
            entry = self._data.get(key)
            if entry is None:
                self._misses += 1
                return None
            expires, payload = entry
            if expires is not None and self._now() >= expires:
                del self._data[key]
                self._bytes -= len(payload)
                self._misses += 1
                return None
            self._data.move_to_end(key)
            self._hits += 1
        # These bytes only come from pickle.dumps in this process. Loading a
        # fresh object also keeps callers from mutating cached results.
        return pickle.loads(zlib.decompress(payload))

    def put(self, key: PartialKey, value: Any) -> None:
        if self._max_bytes == 0 or self._max_entries == 0:
            return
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
                self._evictions += 1

    def read_or_compute[T](self, key: PartialKey, compute: Callable[[], T]) -> T:
        check_query()
        cached = self.get(key)
        if cached is not None:
            return cast(T, cached)
        result = compute()
        check_query()
        self.put(key, result)
        return result
