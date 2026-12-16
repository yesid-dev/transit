"""Copy raw capture days from R2 to Google Drive, check them and put them back.

  run        archive every missing closed day, oldest first (the daily timer)
  missing    list the closed days R2 holds that the archive lacks
  archive    archive one city's UTC day
  verify     download archived days and check every byte and R2's keys against them
  restore    write one archived day back under its original keys, create-only
  authorize  sign in to Google Drive once and write the credentials env file

R2 is read from --source with CLEAN_SOURCE_S3_*; restore writes to --dest with
CLEAN_DEST_S3_*. Drive credentials come from TRANSIT_DRIVE_CLIENT_ID,
TRANSIT_DRIVE_CLIENT_SECRET and TRANSIT_DRIVE_REFRESH_TOKEN.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
import time
from datetime import UTC, date, datetime
from pathlib import Path

from transit_ops.ingestion.storage import storage_for_location
from transit_ops.raw_archive.archive import (
    ArchiveError,
    DayKey,
    archive_day,
    failure_reason,
    raw_partitions,
    restore_day,
    run,
    status_document,
    survey,
    verified_day,
    verify_day,
    write_status,
)
from transit_ops.raw_archive.drive import (
    DriveArchiveStore,
    DriveCredentials,
    authorize,
    client_from_json,
    write_credentials,
)
from transit_ops.s3 import format_storage_error

FIRST_DAY_ENV = "TRANSIT_RAW_ARCHIVE_FROM"


def _day(text: str) -> date:
    value = date.fromisoformat(text)
    if value.isoformat() != text:
        raise ValueError("Expected a date in YYYY-MM-DD form")
    return value


def _store(args: argparse.Namespace) -> DriveArchiveStore:
    rate = getattr(args, "upload_mib_per_second", 0)
    return DriveArchiveStore(
        DriveCredentials.from_env(),
        upload_bytes_per_second=int(rate * 1024 * 1024) if rate > 0 else None,
    )


def _print(value: object) -> None:
    print(json.dumps(value, indent=2, sort_keys=True))


def _run(args: argparse.Namespace) -> int:
    raw, prefix = storage_for_location(args.source, "SOURCE")
    started = time.monotonic()
    result = run(
        raw,
        prefix,
        _store(args),
        now=datetime.now(UTC),
        work_dir=args.work_dir,
        first_day=args.first_day,
        deadline=started + args.max_minutes * 60 if args.max_minutes > 0 else None,
        workers=args.workers,
    )
    document = status_document(result)
    if args.status is not None:
        write_status(args.status, document)
    _print(document)
    return 1 if result.failures else 0


def _missing(args: argparse.Namespace) -> int:
    raw, prefix = storage_for_location(args.source, "SOURCE")
    found = survey(raw, prefix, _store(args), now=datetime.now(UTC), first_day=args.first_day)
    _print(
        {
            "checked_at_utc": found.checked_at.isoformat(),
            "first_day": found.first_day.isoformat() if found.first_day else None,
            "days_archived": len(found.archived),
            "missing": [day.as_dict() for day in found.missing],
            "before_first_day": [day.as_dict() for day in found.before_first_day],
            "conflicts": [{**day.as_dict(), "reason": reason} for day, reason in found.conflicts],
            "unverified_copies": found.unverified_copies,
        }
    )
    return 1 if found.missing or found.conflicts else 0


def _archive(args: argparse.Namespace) -> int:
    raw, prefix = storage_for_location(args.source, "SOURCE")
    store = _store(args)
    day = DayKey(args.day, args.city)
    found = survey(raw, prefix, store, now=datetime.now(UTC))
    if day in found.archived:
        _print({**day.as_dict(), "state": "already_archived"})
        return 0
    if day not in found.missing:
        conflicts = dict(found.conflicts)
        raise ArchiveError(conflicts.get(day, "not_closed_or_not_in_raw"), str(args.day))
    stored = archive_day(
        raw,
        prefix,
        store,
        day,
        found.partitions[day],
        args.work_dir,
        workers=args.workers,
    )
    _print({**day.as_dict(), "state": "archived", "name": stored.name, "bytes": stored.size})
    return 0


def _verify(args: argparse.Namespace) -> int:
    raw, prefix = storage_for_location(args.source, "SOURCE")
    store = _store(args)
    partitions = raw_partitions(raw, prefix)
    bundles = sorted(
        (
            (day, bundle)
            for bundle in store.list_bundles()
            if (day := verified_day(bundle)) is not None
            and args.first <= day.utc_date <= args.last
            and (not args.city or day.city in args.city)
        ),
        key=lambda item: (item[0], item[1].file_id),
    )
    failed = 0
    for day, bundle in bundles:
        try:
            report = verify_day(raw, prefix, store, bundle, partitions.get(day, []), args.work_dir)
        except Exception as error:  # report every day, then fail the command
            failed += 1
            print(json.dumps({**day.as_dict(), "ok": False, "reason": failure_reason(error)}))
            continue
        failed += not report.ok
        print(
            json.dumps(
                {
                    **day.as_dict(),
                    "ok": report.ok,
                    "members": report.members,
                    "raw_members": report.raw_members,
                    "not_in_archive": list(report.not_in_archive[:20]),
                }
            )
        )
    print(json.dumps({"verified_bundles": len(bundles), "failed": failed}))
    return 1 if failed else 0


def _restore(args: argparse.Namespace) -> int:
    dest, dest_prefix = storage_for_location(args.dest, "DEST")
    report = restore_day(
        _store(args), DayKey(args.day, args.city), dest, dest_prefix, args.work_dir
    )
    _print(
        {
            **report.day.as_dict(),
            "written": report.written,
            "already_present": report.already_present,
        }
    )
    return 0


def _authorize(args: argparse.Namespace) -> int:
    client_id, client_secret = client_from_json(args.client_json)
    credentials = authorize(client_id, client_secret)
    write_credentials(args.out, credentials)
    print(
        f"Wrote the Drive credentials to {args.out}. Keep them in 1Password, then delete the file."
    )
    return 0


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m transit_ops.raw_archive",
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    commands = parser.add_subparsers(dest="command", required=True)

    def command(name: str, help_text: str, *, source: bool = True) -> argparse.ArgumentParser:
        sub = commands.add_parser(name, help=help_text, description=help_text)
        if source:
            sub.add_argument(
                "--source", default="s3://transit-raw", help="Raw bucket or directory."
            )
        return sub

    def work(sub: argparse.ArgumentParser) -> None:
        sub.add_argument("--work-dir", type=Path, required=True, help="Scratch for bundles.")

    def first_day(sub: argparse.ArgumentParser, default: str | None) -> None:
        sub.add_argument(
            "--from",
            dest="first_day",
            type=_day,
            default=default,
            help="Archive only days from this UTC date; earlier days wait for the backfill.",
        )

    def transfer(sub: argparse.ArgumentParser) -> None:
        sub.add_argument("--upload-mib-per-second", type=float, default=8.0)
        sub.add_argument("--workers", type=int, default=4, help="Parallel R2 reads.")

    sub = command("run", "Archive every missing closed day, oldest first.")
    work(sub)
    # A string default goes through _day too, so a bad value is a usage error.
    first_day(sub, os.environ.get(FIRST_DAY_ENV) or None)
    transfer(sub)
    sub.add_argument("--status", type=Path, help="Write the status file here.")
    sub.add_argument("--max-minutes", type=float, default=120, help="Stop starting new days.")
    sub.set_defaults(handler=_run)

    sub = command("missing", "List the closed days R2 holds that the archive lacks.")
    first_day(sub, None)
    sub.set_defaults(handler=_missing)

    sub = command("archive", "Archive one city's closed UTC day.")
    work(sub)
    transfer(sub)
    sub.add_argument("--city", required=True)
    sub.add_argument("--day", type=_day, required=True)
    sub.set_defaults(handler=_archive)

    sub = command("verify", "Download archived days and check them byte for byte.")
    work(sub)
    sub.add_argument("--from", dest="first", type=_day, required=True)
    sub.add_argument("--to", dest="last", type=_day, required=True)
    sub.add_argument("--city", action="append", help="Repeat to check several cities.")
    sub.set_defaults(handler=_verify)

    sub = command(
        "restore",
        "Write one archived day back under its original keys, create-only.",
        source=False,
    )
    work(sub)
    sub.add_argument("--city", required=True)
    sub.add_argument("--day", type=_day, required=True)
    sub.add_argument(
        "--dest", required=True, help="Directory or s3://bucket[/prefix] (CLEAN_DEST_S3_*)."
    )
    sub.set_defaults(handler=_restore)

    sub = command(
        "authorize", "Sign in to Google Drive and write the credentials env file.", source=False
    )
    sub.add_argument("--client-json", type=Path, required=True, help="Desktop app client JSON.")
    sub.add_argument("--out", type=Path, required=True, help="New env file (never replaced).")
    sub.set_defaults(handler=_authorize)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s %(message)s")
    try:
        code: int = args.handler(args)
    except Exception as error:  # one sanitized line, never a traceback with request details
        print(f"raw-archive {args.command}: {format_storage_error(error)}", file=sys.stderr)
        return 1
    return code


if __name__ == "__main__":
    raise SystemExit(main())
