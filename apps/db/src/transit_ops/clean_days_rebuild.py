"""Deliberate delete-and-rebuild path for one city's clean-day objects over a date range."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import Any, TextIO

import typer
from botocore.exceptions import BotoCoreError, ClientError

from transit_ops.clean_day import CLEANING_VERSION, capture_window
from transit_ops.clean_day_inputs import declaration_for, load_contexts, realtime_feeds
from transit_ops.clean_day_lock import claim_clean_day
from transit_ops.clean_day_output import version_key
from transit_ops.clean_days import day_captures, parse_date, run_clean_days
from transit_ops.core.models import ProviderManifest
from transit_ops.edition_in_force import Edition, discover_editions
from transit_ops.ingestion.storage import BronzeStorage, storage_for_location
from transit_ops.providers.schedule_archive import ArchiveScheduleContext
from transit_ops.rollups import rollup_key
from transit_ops.s3 import format_storage_error
from transit_ops.stretch_day import CleanDayNotMeasured, source_receipt, stretch_key_prefix


@dataclass
class RebuildPlan:
    """Exact clean-day objects selected for deletion (and rebuilt when not dry_run)."""

    provider: str
    first: str
    last: str
    cleaning_version: str
    dry_run: bool
    keys_by_day: dict[str, list[str]] = field(default_factory=dict)
    deleted_by_day: dict[str, list[str]] = field(default_factory=dict)
    busy_days: list[str] = field(default_factory=list)
    preflight_errors: list[str] = field(default_factory=list)
    missing_after_rebuild: list[str] = field(default_factory=list)
    missing_stretch_after_rebuild: list[str] = field(default_factory=list)
    rebuilt: bool = False

    @property
    def all_keys(self) -> list[str]:
        return [key for day in sorted(self.keys_by_day) for key in self.keys_by_day[day]]

    @property
    def deleted_keys(self) -> list[str]:
        return [key for day in sorted(self.deleted_by_day) for key in self.deleted_by_day[day]]

    def as_dict(self) -> dict[str, Any]:
        return {
            "provider": self.provider,
            "from": self.first,
            "to": self.last,
            "cleaning_version": self.cleaning_version,
            "dry_run": self.dry_run,
            "days": sorted(self.keys_by_day),
            "delete_count": len(self.all_keys),
            "keys_by_day": self.keys_by_day,
            "deleted_count": len(self.deleted_keys),
            "deleted_by_day": self.deleted_by_day,
            "busy_days": self.busy_days,
            "preflight_errors": self.preflight_errors,
            "missing_after_rebuild": self.missing_after_rebuild,
            "missing_stretch_after_rebuild": self.missing_stretch_after_rebuild,
            "rebuilt": self.rebuilt,
        }


class RebuildFailed(RuntimeError):
    """Raised when preflight, rebuild, or post-rebuild verification fails; carries the plan."""

    def __init__(self, plan: RebuildPlan, message: str) -> None:
        super().__init__(message)
        self.plan = plan


def _day_clean_keys(
    clean: BronzeStorage,
    clean_prefix: str,
    provider: str,
    day: date,
    *,
    include_stretch: bool = True,
) -> list[str]:
    """List exact clean-day objects for one city and day, ordered manifest-first."""
    day_prefix = f"{clean_prefix}{version_key(provider, day)}/"
    manifest_key = f"{day_prefix}manifest.json"
    day_keys = sorted(clean.list_keys(day_prefix))
    # Delete manifest.json first so no reader sees partial tables under an old manifest.
    ordered: list[str] = []
    if manifest_key in day_keys:
        ordered.append(manifest_key)
    ordered.extend(key for key in day_keys if key != manifest_key)

    r_key = f"{clean_prefix}{rollup_key(provider, day, cleaning_version=CLEANING_VERSION)}"
    if clean.exists(r_key):
        ordered.append(r_key)

    if include_stretch:
        s_prefix = f"{clean_prefix}{stretch_key_prefix(provider, day)}/"
        s_manifest = f"{s_prefix}manifest.json"
        s_keys = sorted(clean.list_keys(s_prefix))
        if s_manifest in s_keys:
            ordered.append(s_manifest)
        ordered.extend(key for key in s_keys if key != s_manifest)
    return ordered


def _assert_distinct_locations(source: str, dest: str) -> None:
    if source.rstrip("/") == dest.rstrip("/"):
        raise ValueError("--source and --dest must refer to different storage locations")
    if not source.startswith("s3://") and not dest.startswith("s3://"):
        if Path(source).resolve() == Path(dest).resolve():
            raise ValueError("--source and --dest must refer to different storage locations")


def plan_clean_day_deletes(
    provider: str,
    dest: str,
    *,
    first: str,
    last: str,
    include_stretch: bool = True,
) -> RebuildPlan:
    """List exact clean-day keys for one city and inclusive date range without modifying storage."""
    declaration = declaration_for(provider)
    start_day = parse_date(first)
    end_day = parse_date(last)
    if start_day > end_day:
        raise ValueError("--from must be on or before --to")
    clean, clean_prefix = storage_for_location(dest, "DEST")
    plan = RebuildPlan(
        provider=declaration.provider.provider_id,
        first=start_day.isoformat(),
        last=end_day.isoformat(),
        cleaning_version=CLEANING_VERSION,
        dry_run=True,
    )
    for ordinal in range(start_day.toordinal(), end_day.toordinal() + 1):
        day = date.fromordinal(ordinal)
        plan.keys_by_day[day.isoformat()] = _day_clean_keys(
            clean,
            clean_prefix,
            declaration.provider.provider_id,
            day,
            include_stretch=include_stretch,
        )
    return plan


def _preflight_rebuild_days(
    declaration: ProviderManifest,
    raw: BronzeStorage,
    raw_prefix: str,
    start_day: date,
    end_day: date,
) -> list[str]:
    """Verify every day in the range can be rebuilt before deleting anything."""
    errors: list[str] = []
    eligible: list[date] = []
    for ordinal in range(start_day.toordinal(), end_day.toordinal() + 1):
        day = date.fromordinal(ordinal)
        if declaration.clean_days_from is not None and day < declaration.clean_days_from:
            errors.append(
                f"{day.isoformat()}: before clean_days_from "
                f"({declaration.clean_days_from.isoformat()})"
            )
        else:
            eligible.append(day)
    if not eligible:
        return errors

    try:
        editions = discover_editions(raw, raw_prefix, declaration)
    except (ValueError, OSError, BotoCoreError, ClientError) as error:
        errors.append(f"schedule archive unavailable: {format_storage_error(error)}")
        return errors

    schedule_cache: dict[Edition, ArchiveScheduleContext | None] = {}
    ignored_cache: dict[Edition, dict[str, str]] = {}
    archive_cache: dict[str, bytes] = {}
    span_cache: dict[Edition, tuple[date, date] | None] = {}
    needs_realtime = bool(realtime_feeds(declaration))

    for day in eligible:
        if day < min(editions):
            errors.append(f"{day.isoformat()}: no schedule edition on or before this day")
            continue
        try:
            schedules, _ = load_contexts(
                declaration,
                day,
                editions,
                raw.read_bytes,
                cache=schedule_cache,
                ignored_cache=ignored_cache,
                archive_cache=archive_cache,
                span_cache=span_cache,
            )
        except (ValueError, OSError, BotoCoreError, ClientError) as error:
            errors.append(
                f"{day.isoformat()}: schedule context failed ({format_storage_error(error)})"
            )
            continue
        if day not in schedules:
            errors.append(f"{day.isoformat()}: schedule archive unreadable")
            continue
        if needs_realtime:
            start, end = capture_window(schedules[day], day)
            try:
                realtime_present, _ = day_captures(raw, raw_prefix, declaration, start, end)
            except (ValueError, OSError, BotoCoreError, ClientError) as error:
                errors.append(
                    f"{day.isoformat()}: raw capture check failed ({format_storage_error(error)})"
                )
                continue
            if not realtime_present:
                errors.append(f"{day.isoformat()}: no raw realtime captures in service-day window")
    return errors


def rebuild_clean_days(
    provider: str,
    source: str,
    dest: str,
    *,
    first: str,
    last: str,
    dry_run: bool = False,
    include_stretch: bool = True,
    summary: TextIO | None = None,
) -> RebuildPlan:
    """Delete one city's clean-day objects for an inclusive date range and rebuild them.

    Never touches raw captures (`--source`), other cities, or dates outside `[--from, --to]`.
    Preflights every day before deleting anything. With `dry_run=True`, checks preflight and
    lists the exact keys and counts without deleting or rebuilding.
    """
    _assert_distinct_locations(source, dest)
    plan = plan_clean_day_deletes(
        provider,
        dest,
        first=first,
        last=last,
        include_stretch=include_stretch,
    )
    plan.dry_run = dry_run
    declaration = declaration_for(provider)
    raw, raw_prefix = storage_for_location(source, "SOURCE")
    start_day = parse_date(plan.first)
    end_day = parse_date(plan.last)
    preflight_errors = _preflight_rebuild_days(declaration, raw, raw_prefix, start_day, end_day)
    if preflight_errors:
        plan.preflight_errors = preflight_errors
        raise RebuildFailed(
            plan, f"Refusing rebuild before any delete: {'; '.join(preflight_errors)}"
        )
    if dry_run:
        return plan

    clean, clean_prefix = storage_for_location(dest, "DEST")
    for day_iso, keys in plan.keys_by_day.items():
        if not keys:
            continue
        with claim_clean_day(clean, f"{clean_prefix}{plan.provider}/{day_iso}") as acquired:
            if not acquired:
                plan.busy_days.append(day_iso)
                continue
            deleted: list[str] = []
            for key in keys:
                clean.delete_clean_day_object(key)
                deleted.append(key)
            plan.deleted_by_day[day_iso] = deleted

    build_exit_code = 0
    build_error: str | None = None
    try:
        run_clean_days(
            plan.provider,
            source,
            dest,
            selection=(plan.first, plan.last),
            summary=summary,
            stretch_tables=include_stretch,
        )
    except typer.Exit as exc:
        build_exit_code = exc.exit_code
    except Exception as error:
        build_error = format_storage_error(error)

    for day_iso, deleted_keys in sorted(plan.deleted_by_day.items()):
        day = parse_date(day_iso)
        manifest_key = f"{clean_prefix}{version_key(plan.provider, day)}/manifest.json"
        if not clean.exists(manifest_key):
            plan.missing_after_rebuild.append(day_iso)
            continue
        if include_stretch:
            stretch_manifest_key = (
                f"{clean_prefix}{stretch_key_prefix(plan.provider, day)}/manifest.json"
            )
            if stretch_manifest_key in deleted_keys and not clean.exists(stretch_manifest_key):
                try:
                    source_receipt(clean.read_bytes(manifest_key), plan.provider, day)
                except CleanDayNotMeasured:
                    pass
                else:
                    plan.missing_stretch_after_rebuild.append(day_iso)

    reasons: list[str] = []
    if plan.busy_days:
        reasons.append(f"busy days skipped during delete: {', '.join(plan.busy_days)}")
    if plan.missing_after_rebuild:
        reasons.append(
            f"deleted days missing manifest after rebuild: {', '.join(plan.missing_after_rebuild)}"
        )
    if plan.missing_stretch_after_rebuild:
        reasons.append(
            "deleted days missing stretch manifest after rebuild: "
            f"{', '.join(plan.missing_stretch_after_rebuild)}"
        )
    if build_error is not None:
        reasons.append(f"rebuild failed: {build_error}")
    elif build_exit_code != 0:
        reasons.append(f"run_clean_days exited with code {build_exit_code}")
    if reasons:
        raise RebuildFailed(plan, "; ".join(reasons))

    plan.rebuilt = True
    return plan
