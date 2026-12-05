"""Read a city's published feed audit: its feeds checked against the GTFS specifications."""

from __future__ import annotations

import json
from contextlib import nullcontext
from datetime import date
from typing import Any

from transit_engine.cancellation import track_connection
from transit_engine.store import CITY, Store

VALIDATION_PREFIX = "validation/v1"


def feed_validation(store: Store, city: str, day: date | None = None) -> dict[str, Any] | None:
    """The audit of ``day``, or the newest one; None when none was published.

    A local mirror is read as a file, without a database connection.
    """
    if not CITY.fullmatch(city):
        raise ValueError("invalid city")
    name = day.isoformat() if day is not None else "latest"
    path = f"{store.root.rstrip('/')}/{VALIDATION_PREFIX}/{city}/{name}.json"
    context = track_connection(store.connect()) if store.s3_endpoint else nullcontext(None)
    with context as conn:
        raw = store.read_bytes(conn, path)
    if raw is None:
        return None
    audit = json.loads(raw)
    if not isinstance(audit, dict):
        raise ValueError("feed audit is not an object")
    return audit
