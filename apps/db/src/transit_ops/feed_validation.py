"""Audit a city's schedule and realtime feeds against the published specifications.

Two MobilityData validators run as Java programs: the GTFS Schedule validator on
the schedule archive in force on the service date, and the GTFS Realtime
validator on the newest captured polls of each realtime endpoint. Their reports
are reduced to one bounded JSON document per city and service date.

A missing Java runtime or validator JAR stops the run before any city is
audited, so an audit that did not run never reads as a clean feed. A validator
that times out or exits with an error is recorded as ``failed`` and carries no
counts.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import subprocess
from collections import deque
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from functools import lru_cache
from importlib.resources import files
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any
from urllib.parse import quote
from zoneinfo import ZoneInfo

from google.protobuf.message import DecodeError  # type: ignore[import-untyped]
from google.transit.gtfs_realtime_pb2 import FeedMessage

from transit_ops.clean_day_inputs import (
    CALENDAR_LOOKBACK_EDITIONS,
    Edition,
    archive_span_reader,
    declaration_for,
    edition_bytes,
    find_hour_packs,
    merged_captures,
    resolve_merged,
)
from transit_ops.clean_day_realtime import DayCapture
from transit_ops.clean_days import discover_editions, parse_date
from transit_ops.core.models import ProviderManifest, SourceFormat
from transit_ops.ingestion.storage import BronzeStorage, storage_for_location
from transit_ops.providers.registry import ProviderRegistry
from transit_ops.providers.schedule import InvalidScheduleEdition
from transit_ops.raw_spool import capture_time
from transit_ops.s3 import ObjectStorageError, format_storage_error

LOGGER = logging.getLogger(__name__)

SCHEMA_VERSION = 1
VALIDATION_PREFIX = "validation/v1"
JAVA_ENV = "TRANSIT_VALIDATOR_JAVA"
SCHEDULE_JAR_ENV = "TRANSIT_GTFS_VALIDATOR_JAR"
REALTIME_JAR_ENV = "TRANSIT_GTFS_RT_VALIDATOR_JAR"
SCHEDULE_VALIDATOR = {
    "name": "MobilityData GTFS Schedule Validator",
    "source_url": "https://github.com/MobilityData/gtfs-validator",
}
REALTIME_VALIDATOR = {
    "name": "MobilityData GTFS Realtime Validator",
    "source_url": "https://github.com/MobilityData/gtfs-realtime-validator",
}
SCHEDULE_RULES_URL = "https://gtfs-validator.mobilitydata.org/rules.html#{code}-rule"
REALTIME_RULES_URL = (
    "https://github.com/MobilityData/gtfs-realtime-validator/blob/master/RULES.md#{code}"
)
MAX_SAMPLES = 3
MAX_SAMPLE_CHARS = 160
MAX_SAMPLE_FIELDS = 12
# The realtime validator reports a refresh interval above 35 seconds between two
# consecutive polls. Polls captured further apart than that trigger it by themselves.
REFRESH_RULE = "W007"
REFRESH_LIMIT_SECONDS = 35
# Polls older than this say nothing about the feed as it is published today.
REALTIME_MAX_AGE = timedelta(hours=24)
# Hour packs reach raw storage after their hour ends, so the fallback looks back further.
ARCHIVE_LOOKBACK = timedelta(hours=3)
_SEVERITY_RANK = {"ERROR": 0, "WARNING": 1, "INFO": 2}
_REALTIME_FORMATS = frozenset(
    {
        SourceFormat.GTFS_RT_TRIP_UPDATES,
        SourceFormat.GTFS_RT_VEHICLE_POSITIONS,
        SourceFormat.GTFS_RT_SERVICE_ALERTS,
    }
)
_CAPTURE_STAMP = re.compile(r"([0-9]{8}T[0-9]{12}Z)__")
_JAR_VERSION = re.compile(r"gtfs-(?:realtime-)?validator-(?:lib-)?(.+?)(?:-cli)?\.jar")


class FeedValidationError(ValueError):
    """The audit cannot run as requested."""


@dataclass(frozen=True)
class ValidatorTools:
    java: str
    schedule_jar: Path | None
    realtime_jar: Path | None
    max_heap_mb: int = 2048
    timeout_seconds: int = 240


@dataclass(frozen=True)
class Poll:
    captured_at_utc: datetime
    payload: bytes


@dataclass(frozen=True)
class RealtimeEndpoint:
    endpoint: str
    family: str
    polling_interval_seconds: int


@dataclass(frozen=True)
class ScheduleEdition:
    """The schedule archive staged for the validators, without its bytes."""

    path: Path
    effective_date: date
    captured_at_utc: datetime | None
    sha256: str
    merged_parts: int


def resolve_tools(
    *,
    skip_schedule: bool = False,
    skip_realtime: bool = False,
    max_heap_mb: int = 2048,
    timeout_seconds: int = 240,
    environ: Mapping[str, str] | None = None,
) -> ValidatorTools:
    """Find Java and the validator JARs, or refuse to run without them."""
    env = os.environ if environ is None else environ
    if skip_schedule and skip_realtime:
        raise FeedValidationError("Nothing to validate: both validators are skipped")
    if max_heap_mb <= 0 or timeout_seconds <= 0:
        raise FeedValidationError("--max-heap-mb and --timeout-seconds must be positive")
    java = env.get(JAVA_ENV) or shutil.which("java")
    if not java:
        raise FeedValidationError(f"Java runtime not found: set {JAVA_ENV} or put java on PATH")
    if not Path(java).is_file():
        raise FeedValidationError(f"Java runtime is not a readable file: {java}")

    def jar(name: str, skip_option: str) -> Path:
        value = env.get(name)
        if not value:
            raise FeedValidationError(f"{name} is not set; set it or pass {skip_option}")
        path = Path(value)
        if not path.is_file() or not os.access(path, os.R_OK):
            raise FeedValidationError(f"{name} is not a readable file: {value}")
        return path

    return ValidatorTools(
        java,
        None if skip_schedule else jar(SCHEDULE_JAR_ENV, "--skip-schedule"),
        None if skip_realtime else jar(REALTIME_JAR_ENV, "--skip-realtime"),
        max_heap_mb,
        timeout_seconds,
    )


def _run(tools: ValidatorTools, jar: Path, arguments: Sequence[str]) -> str | None:
    """Run one validator to completion; None, or the reason it did not complete."""
    command = [tools.java, f"-Xmx{tools.max_heap_mb}m", "-jar", str(jar), *arguments]
    try:
        done = subprocess.run(
            command,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            timeout=tools.timeout_seconds,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return "validator_timeout"
    except OSError as error:
        LOGGER.warning("%s did not start (%s)", jar.name, type(error).__name__)
        return "validator_not_started"
    if done.returncode:
        tail = (done.stderr or b"").decode("utf-8", "replace").strip()[-600:]
        LOGGER.warning("%s exited with %d: %s", jar.name, done.returncode, tail)
        return f"validator_exit_{done.returncode}"
    return None


def _clip(text: str) -> str:
    return text if len(text) <= MAX_SAMPLE_CHARS else text[: MAX_SAMPLE_CHARS - 1] + "…"


def _jar_version(jar: Path | None) -> str | None:
    if jar is None:
        return None
    match = _JAR_VERSION.fullmatch(jar.name)
    return match[1] if match else jar.stem


def _stamp(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def _unavailable(validator: Mapping[str, str], jar: Path | None, reason: str) -> dict[str, Any]:
    return {
        "status": "unavailable",
        "validator": {**validator, "version": _jar_version(jar)},
        "counts": None,
        "notices": [],
        "error": reason,
    }


# Schedule


def _compact_sample(sample: object) -> dict[str, object]:
    if not isinstance(sample, dict):
        return {"value": _clip(json.dumps(sample, ensure_ascii=False))}
    compact: dict[str, object] = {}
    for key, value in list(sample.items())[:MAX_SAMPLE_FIELDS]:
        if isinstance(value, str):
            compact[_clip(str(key))] = _clip(value)
        elif value is None or isinstance(value, bool | int | float):
            compact[_clip(str(key))] = value
        else:
            compact[_clip(str(key))] = _clip(json.dumps(value, ensure_ascii=False))
    return compact


def schedule_findings(report: object) -> tuple[dict[str, int], list[dict[str, Any]]]:
    """Counts and sorted notices of a schedule validator ``report.json``."""
    if not isinstance(report, dict) or not isinstance(report.get("notices"), list):
        raise ValueError("Schedule report has no notices list")
    notices = []
    for entry in report["notices"]:
        if not isinstance(entry, dict):
            raise ValueError("Schedule report holds an unreadable notice")
        code, severity, total = entry.get("code"), entry.get("severity"), entry.get("totalNotices")
        if (
            not isinstance(code, str)
            or not code.strip()
            or severity not in _SEVERITY_RANK
            or not isinstance(total, int)
            or isinstance(total, bool)
            or total < 0
        ):
            raise ValueError("Schedule report holds an unreadable notice")
        code = code.strip()
        samples = entry.get("sampleNotices")
        notices.append(
            {
                "code": code,
                "severity": severity,
                "total_notices": total,
                "rules_url": SCHEDULE_RULES_URL.format(code=quote(code, safe="")),
                "samples": [
                    _compact_sample(sample)
                    for sample in (samples if isinstance(samples, list) else [])[:MAX_SAMPLES]
                ],
            }
        )
    notices.sort(key=lambda n: (_SEVERITY_RANK[n["severity"]], -n["total_notices"], n["code"]))
    counts = {}
    for severity, name in (("ERROR", "error"), ("WARNING", "warning"), ("INFO", "info")):
        matching = [n["total_notices"] for n in notices if n["severity"] == severity]
        counts[f"{name}_types"] = len(matching)
        counts[f"{name}s"] = sum(matching)
    return counts, notices


def _system_error_count(payload: object) -> int:
    entries = payload.get("notices") if isinstance(payload, dict) else payload
    if not isinstance(entries, list):
        raise ValueError("System errors file is unreadable")
    return sum(
        total
        if isinstance(entry, dict) and isinstance(total := entry.get("totalNotices"), int)
        else 1
        for entry in entries
    )


def validate_schedule(
    tools: ValidatorTools,
    archive: Path,
    workdir: Path,
    *,
    service_date: date,
    country_code: str | None,
) -> dict[str, Any]:
    """Run the schedule validator on one archive and reduce its report."""
    assert tools.schedule_jar is not None
    output = workdir / "schedule-report"
    output.mkdir()
    section: dict[str, Any] = {
        "status": "failed",
        "validator": {**SCHEDULE_VALIDATOR, "version": _jar_version(tools.schedule_jar)},
        "counts": None,
        "notices": [],
        "system_error_count": None,
    }
    arguments = ["-i", str(archive), "-o", str(output), "-d", service_date.isoformat()]
    if country_code:
        arguments += ["-c", country_code]
    section["error"] = _run(
        tools, tools.schedule_jar, [*arguments, "--skip_validator_update", "-q"]
    )
    if section["error"] is not None:
        return section
    try:
        report = json.loads((output / "report.json").read_bytes())
        counts, notices = schedule_findings(report)
        errors_file = output / "system_errors.json"
        system_errors = (
            _system_error_count(json.loads(errors_file.read_bytes()))
            if errors_file.is_file()
            else 0
        )
    except FileNotFoundError:
        section["error"] = "report_missing"
        return section
    except (OSError, ValueError):
        section["error"] = "report_unreadable"
        return section
    summary = report.get("summary")
    version = summary.get("validatorVersion") if isinstance(summary, dict) else None
    if isinstance(version, str) and version:
        section["validator"]["version"] = version
    section.update(status="ok", counts=counts, notices=notices, system_error_count=system_errors)
    return section


def _edition_in_force(
    editions: Mapping[date, tuple[Edition, ...]], day: date, read: Callable[[str], bytes]
) -> tuple[date, Edition] | None:
    """The edition the cleaner would use on ``day``: the newest whose calendar reaches it."""
    candidates = [
        (effective, edition)
        for effective in sorted(editions, reverse=True)
        if effective <= day
        for edition in editions[effective]
    ]
    if not candidates:
        return None
    span_of = archive_span_reader(read)
    effective, newest = candidates[0]
    if newest.history:
        return effective, resolve_merged(newest, day, span_of)
    for examined, (candidate_day, candidate) in enumerate(candidates):
        span = span_of(candidate)
        if span is not None and span[0] <= day <= span[1]:
            return candidate_day, candidate
        if examined >= CALENDAR_LOOKBACK_EDITIONS:
            break
    return effective, newest


def stage_schedule(
    raw: BronzeStorage, prefix: str, declaration: ProviderManifest, day: date, target: Path
) -> ScheduleEdition | None:
    """Write the schedule archive in force on ``day`` to ``target``; None without one.

    A city with one archive per schedule endpoint gets the merged archive of its parts.
    """
    try:
        editions = discover_editions(raw, prefix, declaration)
    except ObjectStorageError:
        raise
    except ValueError as error:
        LOGGER.warning(
            "No usable schedule editions for %s: %s", declaration.provider.provider_id, error
        )
        return None
    # Choosing an edition reads its calendar, so keep those archives for the copy below.
    read = lru_cache(maxsize=4)(raw.read_bytes)
    chosen = _edition_in_force(editions, day, read)
    if chosen is None:
        return None
    effective, edition = chosen
    payload = edition_bytes(edition, read)
    read.cache_clear()
    checksum = hashlib.sha256(payload).hexdigest()
    if not edition.parts and not checksum.startswith(edition.sha256):
        raise InvalidScheduleEdition(0, "checksum_mismatch")
    target.write_bytes(payload)
    captured = _CAPTURE_STAMP.match((edition.original_key or edition.key).rsplit("/", 1)[-1])
    return ScheduleEdition(
        target,
        effective,
        datetime.strptime(captured[1], "%Y%m%dT%H%M%S%fZ").replace(tzinfo=UTC)
        if captured
        else None,
        checksum,
        max(1, len(edition.parts)),
    )


# Realtime


def realtime_endpoints(declaration: ProviderManifest) -> list[RealtimeEndpoint]:
    """The enabled endpoints that publish GTFS Realtime, in declared order."""
    return [
        RealtimeEndpoint(endpoint, feed.feed_kind.value, feed.refresh_interval_seconds)
        for endpoint, feed in declaration.feeds.items()
        if feed.is_enabled and feed.source_format in _REALTIME_FORMATS
    ]


def spool_polls(spool_root: Path, city: str, endpoint: str, count: int) -> list[Poll]:
    """The newest ``count`` captures of one endpoint in the local spool, oldest first."""
    found: list[tuple[datetime, Path]] = []
    for day in sorted((spool_root / city / endpoint).glob("captured_at_utc=*"), reverse=True):
        if not day.is_dir():
            continue
        for path in sorted(day.iterdir(), reverse=True):
            captured = capture_time(path.name)
            if captured is not None and path.name.endswith(".pb") and path.is_file():
                found.append((captured, path))
                if len(found) == count:
                    break
        if len(found) == count:
            break
    return [Poll(captured, path.read_bytes()) for captured, path in sorted(found)]


def archived_polls(
    raw: BronzeStorage,
    prefix: str,
    declaration: ProviderManifest,
    endpoints: Sequence[str],
    count: int,
    now: datetime,
) -> dict[str, list[Poll]]:
    """The newest ``count`` captures per endpoint from recent hour packs in raw storage."""
    start = now - ARCHIVE_LOOKBACK
    hours = [
        item
        for item in find_hour_packs(raw, prefix, declaration, start, now)
        if item[0].endpoint_key in endpoints
        and any(start <= capture.captured_at_utc <= now for capture in item[0].captures)
    ]
    polls: dict[str, deque[Poll]] = {}
    if hours:
        for capture in merged_captures(raw, prefix, (), start, now, hours=hours):
            if isinstance(capture, DayCapture):
                polls.setdefault(capture.feed, deque(maxlen=count)).append(
                    Poll(capture.captured_at_utc, capture.payload)
                )
    return {endpoint: list(found) for endpoint, found in polls.items()}


def _header_timestamp(payload: bytes) -> str | None:
    message = FeedMessage()
    try:
        message.ParseFromString(payload)
        if not message.header.HasField("timestamp") or message.header.timestamp <= 0:
            return None
        return _stamp(datetime.fromtimestamp(message.header.timestamp, UTC))
    except (DecodeError, ValueError, OverflowError, OSError):
        return None


def realtime_findings(results: object) -> list[dict[str, Any]]:
    """The rules one poll's ``.results.json`` reports, with bounded sample lines."""
    if not isinstance(results, list):
        raise ValueError("Realtime results are not a list")
    findings = []
    for entry in results:
        message = entry.get("errorMessage") if isinstance(entry, dict) else None
        rule = message.get("validationRule") if isinstance(message, dict) else None
        occurrences = entry.get("occurrenceList") if isinstance(entry, dict) else None
        if not isinstance(rule, dict) or not isinstance(occurrences, list):
            raise ValueError("Realtime results hold an unreadable rule")
        code, severity = rule.get("errorId"), rule.get("severity")
        if not isinstance(code, str) or not code.strip() or severity not in ("ERROR", "WARNING"):
            raise ValueError("Realtime results hold an unreadable rule")
        code = code.strip()
        if not occurrences:
            continue
        suffix = rule.get("occurrenceSuffix")
        samples: list[str] = []
        for occurrence in occurrences:
            head = occurrence.get("prefix") if isinstance(occurrence, dict) else None
            line = _clip(
                f"{head if isinstance(head, str) else ''} "
                f"{suffix if isinstance(suffix, str) else ''}".strip()
            )
            if line and line not in samples:
                samples.append(line)
                if len(samples) == MAX_SAMPLES:
                    break
        findings.append(
            {
                "code": code,
                "severity": severity,
                "title": str(rule.get("title") or ""),
                "description": str(rule.get("errorDescription") or ""),
                "total_occurrences": len(occurrences),
                "samples": samples,
            }
        )
    return findings


def validate_endpoint(
    tools: ValidatorTools,
    schedule: Path,
    workdir: Path,
    endpoint: RealtimeEndpoint,
    polls: Sequence[Poll],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Validate one endpoint's consecutive polls in a folder of its own.

    Polls of different feeds in one folder are compared with each other and produce
    false findings, so every endpoint has its own folder. Only the newest poll's
    results are kept: rules that compare polls still see the earlier ones, and
    rules that judge one poll are not counted once per poll.
    """
    assert tools.realtime_jar is not None
    record: dict[str, Any] = {
        "endpoint": endpoint.endpoint,
        "family": endpoint.family,
        "poll_count": len(polls),
        "polling_interval_seconds": endpoint.polling_interval_seconds,
        "latest_captured_at_utc": _stamp(polls[-1].captured_at_utc) if polls else None,
        "latest_header_timestamp": _header_timestamp(polls[-1].payload) if polls else None,
        "status": "unavailable",
        "error": "no_recent_polls",
    }
    if not polls:
        return record, []
    folder = workdir / "realtime" / endpoint.endpoint
    folder.mkdir(parents=True)
    width = max(2, len(str(len(polls))))
    for index, poll in enumerate(polls, 1):
        # The validator reads each file's time from its name or modification time.
        latest = folder / f"{index:0{width}d}-{poll.captured_at_utc:%Y-%m-%dT%H-%M-%SZ}.pb"
        latest.write_bytes(poll.payload)
        seconds = poll.captured_at_utc.timestamp()
        os.utime(latest, (seconds, seconds))
    record["status"] = "failed"
    record["error"] = _run(
        tools, tools.realtime_jar, ["-gtfs", str(schedule), "-gtfsRealtimePath", str(folder)]
    )
    if record["error"] is not None:
        return record, []
    try:
        findings = realtime_findings(
            json.loads(latest.with_name(latest.name + ".results.json").read_bytes())
        )
    except FileNotFoundError:
        record["error"] = "results_missing"
        return record, []
    except (OSError, ValueError):
        record["error"] = "results_unreadable"
        return record, []
    record["status"] = "ok"
    return record, findings


def merge_findings(
    by_endpoint: Sequence[tuple[RealtimeEndpoint, Sequence[Mapping[str, Any]]]],
) -> list[dict[str, Any]]:
    """One notice per rule across endpoints, most severe and most frequent first."""
    merged: dict[str, dict[str, Any]] = {}
    intervals: dict[str, list[int]] = {}
    for endpoint, findings in by_endpoint:
        for finding in findings:
            code = finding["code"]
            notice = merged.setdefault(
                code,
                {
                    "code": code,
                    "severity": finding["severity"],
                    "title": finding["title"],
                    "description": finding["description"],
                    "total_occurrences": 0,
                    "families": set(),
                    "endpoints": set(),
                    "rules_url": REALTIME_RULES_URL.format(code=quote(code, safe="")),
                    "samples": [],
                },
            )
            notice["total_occurrences"] += finding["total_occurrences"]
            notice["families"].add(endpoint.family)
            notice["endpoints"].add(endpoint.endpoint)
            notice["samples"] += [
                line for line in finding["samples"] if line not in notice["samples"]
            ]
            intervals.setdefault(code, []).append(endpoint.polling_interval_seconds)
    notices = []
    for code, notice in merged.items():
        notices.append(
            {
                **notice,
                "families": sorted(notice["families"]),
                "endpoints": sorted(notice["endpoints"]),
                "samples": notice["samples"][:MAX_SAMPLES],
                # Our own polling is slower than the rule's limit on every endpoint that
                # reported it, so the finding does not show how often the agency refreshes.
                "capture_interval_note": code == REFRESH_RULE
                and all(seconds > REFRESH_LIMIT_SECONDS for seconds in intervals[code]),
            }
        )
    notices.sort(key=lambda n: (_SEVERITY_RANK[n["severity"]], -n["total_occurrences"], n["code"]))
    return notices


def validate_realtime(
    tools: ValidatorTools,
    schedule: Path,
    workdir: Path,
    polls: Sequence[tuple[RealtimeEndpoint, Sequence[Poll]]],
) -> dict[str, Any]:
    """Validate every realtime endpoint, one at a time, and merge what they report."""
    section = _unavailable(REALTIME_VALIDATOR, tools.realtime_jar, "no_recent_polls")
    records = []
    reported = []
    for endpoint, endpoint_polls in polls:
        record, findings = validate_endpoint(tools, schedule, workdir, endpoint, endpoint_polls)
        records.append(record)
        if record["status"] == "ok":
            reported.append((endpoint, findings))
    section["endpoints"] = records
    if reported:
        notices = merge_findings(reported)
        section.update(status="ok", error=None, notices=notices)
        section["counts"] = {
            f"{name}{suffix}": value
            for severity, name in (("ERROR", "error"), ("WARNING", "warning"))
            for suffix, value in (
                ("_types", sum(n["severity"] == severity for n in notices)),
                ("s", sum(n["total_occurrences"] for n in notices if n["severity"] == severity)),
            )
        }
    elif any(record["status"] == "failed" for record in records):
        section.update(status="failed", error="validator_failed")
    return section


# One city


def country_for_timezone(timezone: str) -> str | None:
    """The ISO 3166 country of an IANA timezone, read from the tz database tables."""
    try:
        tables = files("tzdata").joinpath("zoneinfo")
        zones = {
            fields[2]: fields[0].split(",")[0]
            for line in tables.joinpath("zone1970.tab").read_text(encoding="utf-8").splitlines()
            if not line.startswith("#") and len(fields := line.split("\t")) >= 3
        }
        if timezone not in zones:
            for line in tables.joinpath("tzdata.zi").read_text(encoding="utf-8").splitlines():
                link = line.split()
                if len(link) == 3 and link[0] == "L" and link[2] == timezone:
                    return zones.get(link[1])
        return zones.get(timezone)
    except (OSError, ModuleNotFoundError):
        return None


def audit_city(
    declaration: ProviderManifest,
    service_date: date,
    tools: ValidatorTools,
    raw: BronzeStorage,
    raw_prefix: str,
    *,
    spool_root: Path | None = None,
    rt_polls: int = 3,
    country_code: str | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Audit one city's schedule and realtime feeds and return its document."""
    city = declaration.provider.provider_id
    now = now or datetime.now(UTC)
    country = country_code or country_for_timezone(declaration.provider.timezone)
    schedule = _unavailable(SCHEDULE_VALIDATOR, tools.schedule_jar, "skipped")
    schedule.update(edition=None, system_error_count=None)
    realtime = _unavailable(REALTIME_VALIDATOR, tools.realtime_jar, "skipped")
    realtime["endpoints"] = []
    endpoints = realtime_endpoints(declaration)
    with TemporaryDirectory(prefix="feed-validation-") as temporary:
        workdir = Path(temporary)
        edition_error = "no_schedule_edition"
        try:
            edition = stage_schedule(
                raw, raw_prefix, declaration, service_date, workdir / "schedule.zip"
            )
        except InvalidScheduleEdition as error:
            edition, edition_error = None, f"schedule_archive_{error.reason}"
        if edition is not None:
            schedule["edition"] = {
                "effective_date": edition.effective_date.isoformat(),
                "captured_at_utc": (
                    _stamp(edition.captured_at_utc) if edition.captured_at_utc else None
                ),
                "sha256": edition.sha256,
                "merged_parts": edition.merged_parts,
            }
        if tools.schedule_jar is not None:
            if edition is None:
                schedule.update(
                    status="unavailable" if edition_error == "no_schedule_edition" else "failed",
                    error=edition_error,
                )
            else:
                schedule.update(
                    validate_schedule(
                        tools,
                        edition.path,
                        workdir,
                        service_date=service_date,
                        country_code=country,
                    )
                )
        if tools.realtime_jar is not None:
            if not endpoints:
                realtime["error"] = "no_realtime_feeds"
            elif edition is None:
                realtime.update(
                    status="unavailable" if edition_error == "no_schedule_edition" else "failed",
                    error=edition_error,
                )
            else:
                polls = {
                    endpoint.endpoint: spool_polls(spool_root, city, endpoint.endpoint, rt_polls)
                    if spool_root is not None
                    else []
                    for endpoint in endpoints
                }
                missing = [endpoint for endpoint, found in polls.items() if not found]
                if missing:
                    polls.update(
                        archived_polls(raw, raw_prefix, declaration, missing, rt_polls, now)
                    )
                recent = [
                    (
                        endpoint,
                        found
                        if (found := polls.get(endpoint.endpoint, []))
                        and now - found[-1].captured_at_utc <= REALTIME_MAX_AGE
                        else [],
                    )
                    for endpoint in endpoints
                ]
                realtime = validate_realtime(tools, edition.path, workdir, recent)
    return {
        "schema_version": SCHEMA_VERSION,
        "city": city,
        "service_date": service_date.isoformat(),
        "audited_at_utc": _stamp(now),
        "country_code": country,
        "schedule": schedule,
        "realtime": realtime,
    }


def publish_validation(storage: BronzeStorage, prefix: str, document: Mapping[str, Any]) -> None:
    """Write the dated document, then ``latest.json``; a re-audit replaces both."""
    body = json.dumps(document, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode()
    folder = f"{prefix}{VALIDATION_PREFIX}/{document['city']}"
    storage.ensure_ready()
    storage.put_overwrite(f"{folder}/{document['service_date']}.json", body)
    storage.put_overwrite(f"{folder}/latest.json", body)


def _summary(document: Mapping[str, Any]) -> str:
    parts = []
    for name in ("schedule", "realtime"):
        section = document[name]
        counts = section["counts"]
        detail = (
            f"{counts['errors']} errors, {counts['warnings']} warnings"
            if counts is not None
            else section["error"]
        )
        parts.append(f"{name} {section['status']} ({detail})")
    return f"{document['city']} {document['service_date']}: {', '.join(parts)}"


def _failed(document: Mapping[str, Any]) -> bool:
    return (
        document["schedule"]["status"] == "failed"
        or document["realtime"]["status"] == "failed"
        or any(record["status"] == "failed" for record in document["realtime"]["endpoints"])
    )


def public_cities() -> list[str]:
    registry = ProviderRegistry.from_project_root()
    return [
        city
        for city in registry.list_active_provider_ids()
        if registry.get_public_config(city).enabled
    ]


def run_feed_validation(
    cities: Sequence[str],
    *,
    source: str,
    dest: str | None,
    day: str | None = None,
    spool_root: Path | None = None,
    rt_polls: int = 3,
    max_heap_mb: int = 2048,
    timeout_seconds: int = 240,
    skip_schedule: bool = False,
    skip_realtime: bool = False,
    country_code: str | None = None,
    echo: Callable[[str], None] = print,
) -> list[str]:
    """Audit each city in turn and publish its document; return the cities that failed.

    Without ``dest`` nothing is published and each document is printed instead.
    One city's failure never stops the others.
    """
    from botocore.exceptions import BotoCoreError, ClientError

    if not cities:
        raise FeedValidationError("Give --city or --all-public")
    if rt_polls < 1:
        raise FeedValidationError("--rt-polls must be at least 1")
    tools = resolve_tools(
        skip_schedule=skip_schedule,
        skip_realtime=skip_realtime,
        max_heap_mb=max_heap_mb,
        timeout_seconds=timeout_seconds,
    )
    requested = parse_date(day) if day is not None else None
    raw, raw_prefix = storage_for_location(source, "SOURCE")
    clean, clean_prefix = storage_for_location(dest, "DEST") if dest is not None else (None, "")
    failed: list[str] = []
    for city in cities:
        try:
            declaration = declaration_for(city)
            now = datetime.now(UTC)
            service_date = (
                requested or now.astimezone(ZoneInfo(declaration.provider.timezone)).date()
            )
            document = audit_city(
                declaration,
                service_date,
                tools,
                raw,
                raw_prefix,
                spool_root=spool_root,
                rt_polls=rt_polls,
                country_code=country_code,
                now=now,
            )
            if clean is None:
                echo(json.dumps(document, ensure_ascii=False, indent=2, sort_keys=True))
            else:
                publish_validation(clean, clean_prefix, document)
        except (ValueError, OSError, BotoCoreError, ClientError) as error:
            echo(f"{city}: audit failed ({format_storage_error(error)})")
            failed.append(city)
            continue
        echo(_summary(document))
        if _failed(document):
            failed.append(city)
    return failed
