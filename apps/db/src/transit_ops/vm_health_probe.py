"""Probe the VM Engine's /ops-healthz from GitHub Actions and decide each VM alert.

The probe asks the Engine origin directly, not the Cloudflare front, so the
fallback Container can never answer for the VM. It writes one decision per alert
for .github/scripts/alert-issue.sh: fire, resolve, or hold. A disk alert between
its fire and resolve levels holds, so it neither opens nor closes an issue.

One failed transit-schedule-capture@ unit on its own is not a host problem: it
is a schedule download that failed once and is retried by its timer, and a lasting
agency outage reaches the feed outage digest instead.

The raw archive alert reads the archive job's status from the same snapshot, so
it fires when the job has never run, stops running, falls behind or finds R2 and
the archive in disagreement.

The busy alert reads the Engine's own count of people's questions its Record lane
took or turned away over its last 15 minutes. That lane turns a visitor away only
when its line of 48 is full or the 40 s wait ran out, which a normal day never reaches.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import time
from collections.abc import Callable
from dataclasses import asdict, dataclass
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from transit_ops.host_health import FAILED_UNIT

GIB = 1024**3
SNAPSHOT_STALE_SECONDS = 900
HOST_HEALTH_COOLDOWN_SECONDS = 3 * 3600
# The archive runs daily. A day still unarchived three days after it closed leaves
# 87 of R2's 90 days to repair it; a status older than 36 h means a run was missed.
# Days held back for the backfill leave 30 days to start it.
RAW_ARCHIVE_LAG = timedelta(days=3)
RAW_ARCHIVE_WAITING_LIMIT = timedelta(days=60)
RAW_ARCHIVE_STALE = timedelta(hours=36)
RAW_ARCHIVE_COOLDOWN_SECONDS = 6 * 3600
# Fire when at least 30 questions from people and a tenth of them were turned away busy;
# resolve below 10 or a fiftieth, and hold in between so a slow tail does not flap.
ENGINE_BUSY_FIRE_REFUSED = 30
ENGINE_BUSY_FIRE_SHARE = 0.10
ENGINE_BUSY_RESOLVE_REFUSED = 10
ENGINE_BUSY_RESOLVE_SHARE = 0.02
ENGINE_BUSY_COOLDOWN_SECONDS = 3 * 3600
ATTEMPTS = 2
ATTEMPT_PAUSE_SECONDS = 5.0
REQUEST_TIMEOUT_SECONDS = 15
MAX_BODY_BYTES = 1 << 20
TRANSIENT_UNIT = re.compile(r"transit-schedule-capture@[A-Za-z0-9_.-]+\.service")


@dataclass(frozen=True)
class DiskAlert:
    slug: str
    title: str
    fire_below_gib: int
    resolve_at_gib: int
    cooldown_seconds: int


DISK_ALERTS = (
    DiskAlert("vm-disk-warn", "[alert] VM disk space low", 55, 58, 6 * 3600),
    DiskAlert("vm-disk-critical", "[alert] VM disk space critical", 42, 45, 0),
)


@dataclass(frozen=True)
class Decision:
    slug: str
    action: Literal["fire", "resolve", "hold"]
    title: str
    body: str
    cooldown_seconds: int


# Returns the parsed /ops-healthz answer, or raises on any failed attempt.
FetchHealth = Callable[[str, str], dict[str, Any]]


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args: object, **kwargs: object) -> None:
        return None


_OPENER = build_opener(_NoRedirect)
_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})


def _validate_health_url(url: str) -> None:
    parsed = urlsplit(url)
    if parsed.scheme == "https" and parsed.hostname:
        return
    if parsed.scheme == "http" and parsed.hostname in _LOOPBACK_HOSTS:
        return
    raise ValueError("health probe URL must use https (or loopback http)")


def fetch_health(url: str, token: str) -> dict[str, Any]:
    _validate_health_url(url)
    request = Request(
        url,
        headers={"Authorization": f"Bearer {token}", "User-Agent": "transit-vm-health-probe"},
    )
    with _OPENER.open(request, timeout=REQUEST_TIMEOUT_SECONDS) as response:
        payload = json.loads(response.read(MAX_BODY_BYTES))
    if not isinstance(payload, dict) or payload.get("status") != "ok":
        raise ValueError("unexpected /ops-healthz answer")
    return payload


def probe(
    url: str,
    token: str,
    *,
    fetch: FetchHealth = fetch_health,
    sleep: Callable[[float], None] = time.sleep,
) -> tuple[dict[str, Any] | None, str | None]:
    """The health answer, or None and the last failure's class name, after two attempts."""
    failure = None
    for attempt in range(ATTEMPTS):
        if attempt:
            sleep(ATTEMPT_PAUSE_SECONDS)
        try:
            return fetch(url, token), None
        except Exception as error:
            # Only the class name: a message can carry the request URL.
            failure = type(error).__name__
    return None, failure


def _disk_decision(alert: DiskAlert, free_bytes: int | None) -> Decision:
    def decision(action: Literal["fire", "resolve", "hold"], body: str) -> Decision:
        return Decision(alert.slug, action, alert.title, body, alert.cooldown_seconds)

    if free_bytes is None:
        return decision("hold", "disk usage unknown")
    free = f"{free_bytes / GIB:.1f} GiB free"
    if free_bytes < alert.fire_below_gib * GIB:
        return decision("fire", f"The VM disk has {free}, below {alert.fire_below_gib} GiB.")
    if free_bytes >= alert.resolve_at_gib * GIB:
        return decision("resolve", f"recovered: the VM disk has {free}")
    return decision("hold", free)


def _snapshot_problems(health: dict[str, Any], now: datetime) -> list[str]:
    snapshot = health.get("host_snapshot")
    if not isinstance(snapshot, dict):
        reason = health.get("host_snapshot_error")
        return [f"host snapshot unavailable ({reason if isinstance(reason, str) else 'unknown'})"]
    problems = []
    generated = snapshot.get("generated_at_utc")
    try:
        age = (now - datetime.fromisoformat(str(generated))).total_seconds()
    except (TypeError, ValueError):
        # Missing, malformed or without a UTC offset.
        age = None
    if age is None or age > SNAPSHOT_STALE_SECONDS:
        problems.append("host snapshot is stale" + ("" if age is None else f" ({int(age)} s old)"))
    spool = snapshot.get("spool_unpacked_over_2h")
    if not isinstance(spool, dict) or not isinstance(spool.get("count"), int):
        problems.append("raw spool unreadable")
    elif spool["count"] > 0:
        cities = [c for c in spool.get("cities", []) if isinstance(c, str)]
        oldest = spool.get("oldest_completed_age_seconds")
        hours = f"; oldest ended {oldest / 3600:.1f} h ago" if isinstance(oldest, int) else ""
        problems.append(
            f"{spool['count']} completed raw spool hours unpacked over 2 h "
            f"({', '.join(cities) or 'unknown cities'}{hours})"
        )
    units = snapshot.get("failed_units")
    if not isinstance(units, list):
        problems.append("failed units unavailable")
    else:
        names = sorted(u if isinstance(u, str) and FAILED_UNIT.fullmatch(u) else "?" for u in units)
        if names and not (len(names) == 1 and TRANSIENT_UNIT.fullmatch(names[0])):
            problems.append(f"failed units: {', '.join(names)}")
    return problems


def _archive_day(value: object) -> tuple[str, date] | None:
    if not isinstance(value, dict):
        return None
    try:
        return str(value["city"]), date.fromisoformat(str(value["utc_date"]))
    except (KeyError, ValueError):
        return None


def _raw_archive_problems(status: dict[str, Any], now: datetime) -> list[str]:
    problems = []
    try:
        checked = datetime.fromisoformat(str(status.get("checked_at_utc")))
        age = now - checked
    except (TypeError, ValueError):
        age = None
    if age is None:
        problems.append("the archive status has no valid check time")
    elif age > RAW_ARCHIVE_STALE:
        problems.append(f"no archive run has finished for {age.total_seconds() / 3600:.0f} h")
    for field, count_field, limit, what in (
        ("oldest_missing", "days_missing", RAW_ARCHIVE_LAG, "closed days are not archived"),
        (
            "oldest_before_first_day",
            "days_before_first_day",
            RAW_ARCHIVE_WAITING_LIMIT,
            "older days wait for the backfill",
        ),
    ):
        oldest = status.get(field)
        if oldest is None:
            continue
        found = _archive_day(oldest)
        if found is None:
            problems.append(f"the archive status names an unreadable day in {field}")
            continue
        city, day = found
        closed = datetime.combine(day + timedelta(days=1), datetime.min.time(), UTC)
        if now - closed > limit:
            count = status.get(count_field)
            problems.append(
                f"{count if isinstance(count, int) else 'some'} {what}; "
                f"the oldest, {city} {day}, closed {(now - closed).days} days ago "
                "(R2 deletes raw captures after 90 days)"
            )
    conflicts = status.get("conflict_count")
    if not isinstance(conflicts, int):
        problems.append("the archive status has no conflict count")
    elif conflicts:
        first = _archive_day((status.get("conflicts") or [None])[0])
        where = f" (first: {first[0]} {first[1]})" if first else ""
        problems.append(
            f"{conflicts} days differ between R2 and the archive{where}; "
            "they are not replaced, so check them by hand"
        )
    return problems


def raw_archive_decision(health: dict[str, Any] | None, now: datetime) -> Decision:
    """Fire when the raw archive is behind, stale, in conflict or has never run.

    It holds when the snapshot does not report the archive: the VM is unreachable
    (the host-health alert covers that) or the archive is not installed there.
    """
    title = "[alert] Raw capture archive is behind"

    def decision(action: Literal["fire", "resolve", "hold"], body: str) -> Decision:
        return Decision("raw-archive", action, title, body, RAW_ARCHIVE_COOLDOWN_SECONDS)

    snapshot = health.get("host_snapshot") if health is not None else None
    if not isinstance(snapshot, dict) or "raw_archive" not in snapshot:
        return decision("hold", "raw archive not reported")
    status = snapshot["raw_archive"]
    if not isinstance(status, dict):
        reason = snapshot.get("raw_archive_error")
        return decision(
            "fire",
            "The raw archive to Google Drive has no readable status "
            f"({reason if isinstance(reason, str) else 'unknown'}): "
            "its timer is installed but no run has finished.",
        )
    problems = _raw_archive_problems(status, now)
    if not problems:
        return decision("resolve", "recovered: every closed day is archived on time")
    notes = []
    failed = status.get("failed_day_count")
    if isinstance(failed, int) and failed:
        notes.append(f"the last run could not archive {failed} days")
    body = "The raw archive check found:\n\n" + "\n".join(f"- {p}" for p in problems)
    if notes:
        body += "\n\nAlso:\n\n" + "\n".join(f"- {n}" for n in notes)
    return decision("fire", body)


def _count(value: object) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def engine_busy_decision(health: dict[str, Any] | None) -> Decision:
    """Fire when the Engine turns a share of people's questions away as busy.

    It holds when the Engine does not report its counts: the VM is unreachable (the
    host-health alert covers that) or the Engine predates the count.
    """
    title = "[alert] Record Engine is turning visitors away (busy)"

    def decision(action: Literal["fire", "resolve", "hold"], body: str) -> Decision:
        return Decision("engine-busy", action, title, body, ENGINE_BUSY_COOLDOWN_SECONDS)

    busy = health.get("busy") if health is not None else None
    if not isinstance(busy, dict):
        return decision("hold", "busy counts not reported")
    admitted = _count(busy.get("admitted"))
    refused = _count(busy.get("refused"))
    window = _count(busy.get("window_seconds"))
    if admitted is None or refused is None or window is None:
        return decision("hold", "busy counts unreadable")
    asked = admitted + refused
    share = refused / asked if asked else 0.0
    span = f"{window // 60} min" if window >= 60 else f"{window} s"
    summary = f"{refused} of {asked} questions from people turned away as busy in the last {span}"
    if refused >= ENGINE_BUSY_FIRE_REFUSED and share >= ENGINE_BUSY_FIRE_SHARE:
        return decision(
            "fire",
            f"The Record Engine is overloaded: {summary} ({share:.0%}).\n\n"
            "Recognised crawlers are not counted. Look for a request surge on transitstats.ca and "
            "data.yesid.dev in the Cloudflare dashboard, and at the Engine's CPU on the VM.",
        )
    if refused < ENGINE_BUSY_RESOLVE_REFUSED or share < ENGINE_BUSY_RESOLVE_SHARE:
        return decision("resolve", f"recovered: {summary}")
    return decision("hold", summary)


def decide(
    health: dict[str, Any] | None, now: datetime, *, failure: str | None = None
) -> list[Decision]:
    """Every VM alert's decision for one probe result (None when unreachable)."""
    free_bytes = None
    if health is not None:
        disk = health.get("disk")
        if isinstance(disk, dict) and isinstance(disk.get("free_bytes"), int):
            free_bytes = disk["free_bytes"]
    decisions = [_disk_decision(alert, free_bytes) for alert in DISK_ALERTS]
    if health is None:
        problems = [f"/ops-healthz unreachable after {ATTEMPTS} attempts ({failure or 'unknown'})"]
    else:
        problems = _snapshot_problems(health, now)
        if free_bytes is None:
            problems.append("disk usage unknown")
    title = "[alert] VM host health"
    if problems:
        body = "The VM host-health probe found:\n\n" + "\n".join(f"- {p}" for p in problems)
        decisions.append(
            Decision("vm-host-health", "fire", title, body, HOST_HEALTH_COOLDOWN_SECONDS)
        )
    else:
        decisions.append(
            Decision(
                "vm-host-health",
                "resolve",
                title,
                "recovered: the VM host-health snapshot is current and clean",
                HOST_HEALTH_COOLDOWN_SECONDS,
            )
        )
    decisions.append(raw_archive_decision(health, now))
    decisions.append(engine_busy_decision(health))
    return decisions


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--decisions", type=Path, required=True)
    args = parser.parse_args(argv)
    origin = os.environ.get("ENGINE_ORIGIN", "").strip().rstrip("/")
    if not origin:
        print("::notice::TRANSIT1_ENGINE_ORIGIN is not set; the VM health probe was skipped.")
        args.decisions.write_text("[]", encoding="utf-8")
        return 0
    health, failure = probe(
        f"{origin}/ops-healthz", os.environ.get("ENGINE_ACCESS_TOKEN", ""), fetch=fetch_health
    )
    decisions = decide(health, datetime.now(UTC), failure=failure)
    for decision in decisions:
        print(f"{decision.slug}: {decision.action} ({decision.body.splitlines()[-1]})")
    args.decisions.write_text(
        json.dumps([asdict(decision) for decision in decisions]), encoding="utf-8"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
