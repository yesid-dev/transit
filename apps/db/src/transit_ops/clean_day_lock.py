"""Coordinate clean-day builds across hosts using a lease in the destination bucket."""

import logging
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import timedelta

from transit_ops.ingestion.storage import BronzeStorage

_LEASE_DURATION = timedelta(hours=3)
_LOGGER = logging.getLogger(__name__)


@contextmanager
def claim_clean_day(storage: BronzeStorage, provider_day: str) -> Iterator[bool]:
    with storage.claim_lease(
        f"locks/clean-days/{provider_day}", duration=_LEASE_DURATION
    ) as claim:
        if claim.took_over:
            # A worker can outlive its lease. Create-only publication protects
            # the new owner's data files and manifest from being overwritten.
            _LOGGER.warning("Taking over expired clean-day lock for %s", provider_day)
        yield claim.acquired
