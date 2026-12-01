"""Coordinate clean-day builds across hosts using a lease in the destination bucket."""

import logging
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import timedelta
from uuid import uuid4

from transit_ops.ingestion.storage import BronzeStorage

_LEASE_DURATION = timedelta(hours=3)
_LOGGER = logging.getLogger(__name__)


@contextmanager
def claim_clean_day(storage: BronzeStorage, provider_day: str) -> Iterator[bool]:
    if not storage.supports_leases:
        yield True
        return

    key = f"locks/clean-days/{provider_day}"
    current = storage.head_lease(key)
    takeover = False
    if current is None:
        if_none_match: str | None = "*"
        if_match: str | None = None
    else:
        if current.state == "held":
            if current.age < _LEASE_DURATION:
                yield False
                return
            takeover = True
        elif current.state != "open":
            raise ValueError(f"Unexpected clean-day lock state: {key}")
        if_none_match = None
        if_match = current.etag

    acquired_etag = storage.put_lease(
        key,
        body=uuid4().hex.encode(),
        state="held",
        if_none_match=if_none_match,
        if_match=if_match,
    )
    if acquired_etag is None:
        yield False
        return

    try:
        if takeover:
            # A worker can outlive its lease. Create-only publication protects
            # the new owner's data files and manifest from being overwritten.
            _LOGGER.warning("Taking over expired clean-day lock for %s", provider_day)
        yield True
    finally:
        # Each write gets a different ETag. A late retry must never release a
        # different owner's lock or acquire against an earlier open version.
        storage.put_lease(
            key,
            body=uuid4().hex.encode(),
            state="open",
            if_match=acquired_etag,
        )
