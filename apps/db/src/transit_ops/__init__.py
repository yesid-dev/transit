"""Transit capture, clean-day and live publication."""

import zoneinfo
from importlib.util import find_spec

__all__ = ["__version__", "use_locked_tzdata"]

__version__ = "0.1.0"


def use_locked_tzdata() -> bool:
    """Read time zone rules from the locked tzdata package, never the host's copy.

    Hosts update their zone rules on their own schedule, so the same service day could
    otherwise fall at different instants on different machines. With an empty search
    path, zoneinfo reads only the tzdata package pinned in uv.lock, as it already does on
    Windows. Without that package the host's rules stay. Returns whether the path changed.
    """
    if find_spec("tzdata") is None or not zoneinfo.TZPATH:
        return False
    zoneinfo.reset_tzpath(())
    zoneinfo.ZoneInfo.clear_cache()
    return True


use_locked_tzdata()
