"""Write one host-health snapshot of the capture VM for the Engine's /ops-healthz.

The snapshot holds the disk usage, the local raw spool's size and any completed
spool hours still unpacked more than two hours after they ended, and the failed
transit-* systemd units. It never holds paths, messages or secrets: a part that
cannot be read is reported as null with a short reason code.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from transit_ops.raw_spool import RawSpool, write_atomic

DEFAULT_OUTPUT = Path("/run/transit-host-health/status.json")
DEFAULT_SPOOL_ROOT = Path("/var/lib/transit-capture/spool")
# A completed hour is packed at the next flush; two hours of grace covers retries.
UNPACKED_GRACE = timedelta(hours=2)
FAILED_UNIT = re.compile(r"transit-[A-Za-z0-9@_.-]+\.(?:service|timer)")
_SYSTEMCTL = (
    "systemctl",
    "list-units",
    "--state=failed",
    "--plain",
    "--no-legend",
    "--no-pager",
    "transit-*",
)

# Returns the plain listing of failed units, or raises when systemd cannot answer.
ListFailedUnits = Callable[[], str]


def systemctl_failed_units() -> str:
    result = subprocess.run(_SYSTEMCTL, capture_output=True, text=True, timeout=30, check=False)
    if result.returncode != 0:
        raise OSError("systemctl did not list units")
    return result.stdout


def failed_unit_names(listing: str) -> list[str]:
    """Only well-formed transit-* service and timer names, sorted and unique."""
    names = set()
    for line in listing.splitlines():
        for token in line.replace("●", " ").split()[:1]:
            if FAILED_UNIT.fullmatch(token):
                names.add(token)
    return sorted(names)


def unpacked_spool_hours(spool_root: Path, now: datetime) -> dict[str, Any]:
    """Completed spool hours of every city still unpacked past the grace period.

    Age counts from the end of the hour, so an hour that completed an hour ago
    is not late even though it started two hours ago.
    """
    count = 0
    oldest: timedelta | None = None
    cities = set()
    if spool_root.is_dir():
        for city in sorted(child.name for child in spool_root.iterdir() if child.is_dir()):
            for hour in RawSpool(spool_root, city, max_bytes=1).pending_hours(now):
                age = now - (hour.start + timedelta(hours=1))
                if age > UNPACKED_GRACE:
                    count += 1
                    cities.add(city)
                    oldest = age if oldest is None else max(oldest, age)
    return {
        "count": count,
        "oldest_completed_age_seconds": None if oldest is None else int(oldest.total_seconds()),
        "cities": sorted(cities),
    }


def _spool_bytes(spool_root: Path) -> int:
    if not spool_root.is_dir():
        return 0
    total = 0
    for path in spool_root.rglob("*"):
        try:
            if path.is_file():
                total += path.stat().st_size
        except FileNotFoundError:
            # Capture workers rename .tmp files and prune verified hours concurrently.
            continue
    return total


def host_snapshot(
    *,
    disk_path: Path,
    spool_root: Path,
    now: datetime,
    list_failed_units: ListFailedUnits = systemctl_failed_units,
) -> dict[str, Any]:
    snapshot: dict[str, Any] = {"generated_at_utc": now.astimezone(UTC).isoformat()}
    try:
        usage = shutil.disk_usage(disk_path)
    except OSError:
        snapshot.update(disk_total_bytes=None, disk_free_bytes=None, disk_used_bytes=None)
        snapshot["disk_error"] = "unreadable"
    else:
        snapshot.update(
            disk_total_bytes=usage.total, disk_free_bytes=usage.free, disk_used_bytes=usage.used
        )
    try:
        snapshot["spool_bytes"] = _spool_bytes(spool_root)
        snapshot["spool_unpacked_over_2h"] = unpacked_spool_hours(spool_root, now)
    except (OSError, ValueError):
        snapshot.update(spool_bytes=None, spool_unpacked_over_2h=None, spool_error="unreadable")
    try:
        snapshot["failed_units"] = failed_unit_names(list_failed_units())
    except (OSError, subprocess.SubprocessError):
        snapshot.update(failed_units=None, failed_units_error="unavailable")
    return snapshot


def write_snapshot(path: Path, snapshot: dict[str, Any]) -> None:
    """Replace the snapshot atomically as a 0644 file the Engine's account can read."""
    write_atomic(path, json.dumps(snapshot, sort_keys=True).encode())


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--disk-path", type=Path, default=Path("/"))
    parser.add_argument("--spool-root", type=Path, default=DEFAULT_SPOOL_ROOT)
    args = parser.parse_args(argv)
    snapshot = host_snapshot(
        disk_path=args.disk_path,
        spool_root=args.spool_root,
        now=datetime.now(UTC),
        list_failed_units=systemctl_failed_units,
    )
    write_snapshot(args.output, snapshot)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
