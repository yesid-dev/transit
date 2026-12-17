"""Count visitor queries the Record lane took and turned away over the last minutes.

The Record lane turns a visitor away only when its long line is full or the wait ran
out, so the share of refusals is the Engine's overload signal; /ops-healthz reports it
for the busy alert. Warm-up is not counted: it asks without waiting and yields on purpose.
"""

from __future__ import annotations

from collections import deque
from collections.abc import Callable
from time import monotonic

BUSY_WINDOW_SECONDS = 15 * 60
_BUCKET_SECONDS = 60


class BusyWindow:
    """Per-minute counts of admitted and refused visitor queries over the window."""

    def __init__(
        self, window_seconds: int = BUSY_WINDOW_SECONDS, clock: Callable[[], float] = monotonic
    ):
        self.window_seconds = window_seconds
        self._clock = clock
        self._started = clock()
        # [minute, admitted, refused], oldest first; at most one per minute of the window.
        self._buckets: deque[list[int]] = deque()

    def note(self, admitted: bool) -> None:
        minute = int(self._clock() // _BUCKET_SECONDS)
        if not self._buckets or self._buckets[-1][0] != minute:
            self._trim(minute)
            self._buckets.append([minute, 0, 0])
        self._buckets[-1][1 if admitted else 2] += 1

    def _trim(self, minute: int) -> None:
        oldest_kept = minute - self.window_seconds // _BUCKET_SECONDS + 1
        while self._buckets and self._buckets[0][0] < oldest_kept:
            self._buckets.popleft()

    def snapshot(self) -> dict[str, int]:
        """The window's totals; a shorter window right after the Engine started."""
        now = self._clock()
        self._trim(int(now // _BUCKET_SECONDS))
        return {
            "window_seconds": min(self.window_seconds, int(now - self._started)),
            "admitted": sum(bucket[1] for bucket in self._buckets),
            "refused": sum(bucket[2] for bucket in self._buckets),
        }
