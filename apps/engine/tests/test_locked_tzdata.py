import zoneinfo
from collections.abc import Iterator
from datetime import datetime, timedelta
from importlib.resources import files
from pathlib import Path

import pytest

from transit_engine import use_locked_tzdata

WINTER = datetime(2026, 12, 15, 12)
# A host copy of the zone rules from before western Canada kept daylight time all year.
STALE = {"America/Vancouver": "America/Los_Angeles", "America/Edmonton": "America/Phoenix"}
LOCKED = {"America/Vancouver": timedelta(hours=-7), "America/Edmonton": timedelta(hours=-6)}


def _offset(zone: str) -> timedelta | None:
    return WINTER.replace(tzinfo=zoneinfo.ZoneInfo(zone)).utcoffset()


@pytest.fixture
def stale_host(tmp_path: Path) -> Iterator[None]:
    for zone, rules in STALE.items():
        target = tmp_path / zone
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(files("tzdata.zoneinfo").joinpath(rules).read_bytes())
    zoneinfo.reset_tzpath((str(tmp_path),))
    zoneinfo.ZoneInfo.clear_cache()
    yield
    use_locked_tzdata()


def test_package_import_reads_only_the_locked_tzdata() -> None:
    assert zoneinfo.TZPATH == ()
    assert {zone: _offset(zone) for zone in LOCKED} == LOCKED


def test_locked_tzdata_replaces_a_stale_host_copy(stale_host: None) -> None:
    assert _offset("America/Vancouver") == timedelta(hours=-8)
    assert _offset("America/Edmonton") == timedelta(hours=-7)
    assert use_locked_tzdata() is True
    assert {zone: _offset(zone) for zone in LOCKED} == LOCKED
    assert use_locked_tzdata() is False
