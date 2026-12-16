from __future__ import annotations

import json
import time
from dataclasses import asdict
from datetime import date, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated
from zoneinfo import ZoneInfo

import typer

from transit_ops.providers import ProviderRegistry
from transit_ops.settings import Settings, get_settings

app = typer.Typer(
    help="Transit Ops CLI for provider registry, clean-day builds, and stretch passes."
)


def _project_root() -> Path:
    return Path(__file__).resolve().parents[2]


def _provider_registry(settings: Settings) -> ProviderRegistry:
    return ProviderRegistry.from_project_root(project_root=_project_root(), settings=settings)


@app.command("clean-day")
def clean_day_command(
    provider: Annotated[str, typer.Option("--provider")],
    day: Annotated[str, typer.Option("--date", help="Service date, YYYY-MM-DD.")],
    out: Annotated[Path, typer.Option("--out", help="Local Parquet output root.")],
    bronze: Annotated[Path, typer.Option("--bronze", help="Local Bronze capture root.")],
    editions: Annotated[Path, typer.Option("--editions", help="Local GTFS edition index JSON.")],
    capture_manifest: Annotated[
        list[Path] | None,
        typer.Option(
            "--capture-manifest", help="Selected local archive manifest. Repeat as needed."
        ),
    ] = None,
) -> None:
    """Build stop_events and trip_days for one provider service day."""
    from google.protobuf.message import DecodeError  # type: ignore[import-untyped]

    from transit_ops.clean_day import capture_window
    from transit_ops.clean_day_inputs import (
        archived_captures,
        clean_from_inputs,
        declaration_for,
        loose_captures,
        schedule_contexts,
    )
    from transit_ops.clean_day_output import write_clean_day

    try:
        service_date = date.fromisoformat(day)
        if service_date.isoformat() != day:
            raise ValueError("Expected a service date in YYYY-MM-DD form")
        declaration = declaration_for(provider)
        schedules = schedule_contexts(declaration, service_date, editions)
        start, end = capture_window(schedules[service_date], service_date)
        captures = (
            archived_captures(declaration, bronze, capture_manifest, start, end)
            if capture_manifest
            else loose_captures(declaration, bronze, start, end)
        )
        cleaned = clean_from_inputs(declaration, service_date, schedules, captures)
        destination = write_clean_day(cleaned, out)
    except (ValueError, OSError, DecodeError) as error:
        typer.echo(str(error), err=True)
        raise typer.Exit(1) from None
    typer.echo(str(destination))


@app.command("stretch-passes")
def stretch_passes_command(
    provider: Annotated[str, typer.Option("--provider")],
    day: Annotated[str, typer.Option("--date", help="Service date, YYYY-MM-DD.")],
    clean_day: Annotated[
        Path, typer.Option("--clean-day", help="Local copy of the measured v13 clean day.")
    ],
    schedule: Annotated[
        Path, typer.Option("--schedule", help="The schedule ZIP the clean day pins.")
    ],
    out: Annotated[
        Path, typer.Option("--out", help="Local root; the day goes under stretch/v13/.")
    ],
) -> None:
    """Build one day's stretch passes, summary and stretches from a local v13 day."""
    from transit_ops.clean_day_inputs import declaration_for
    from transit_ops.ingestion.storage import LocalBronzeStorage
    from transit_ops.stretch_day import build_from_clean_dir, publish_stretch_day

    try:
        service_date = date.fromisoformat(day)
        if service_date.isoformat() != day:
            raise ValueError("Expected a service date in YYYY-MM-DD form")
        declaration = declaration_for(provider)
        zone = ZoneInfo(declaration.provider.timezone)
        started = time.perf_counter()
        with TemporaryDirectory(prefix="stretch-") as temporary:
            built = build_from_clean_dir(
                provider,
                service_date,
                clean_day,
                schedule.read_bytes(),
                Path(temporary),
                schedule_id_prefix_pattern=declaration.schedule_id_prefix_pattern,
            )
        placed = time.perf_counter()
        out.mkdir(parents=True, exist_ok=True)
        storage = LocalBronzeStorage(storage_backend="local", root=out)
        manifest = (clean_day / "manifest.json").read_bytes()
        files = publish_stretch_day(built, manifest, zone, storage, "")
        written = time.perf_counter()
    except (ValueError, OSError) as error:
        typer.echo(str(error), err=True)
        raise typer.Exit(1) from None
    timings = {
        "place_seconds": round(placed - started, 2),
        "write_seconds": round(written - placed, 2),
    }
    typer.echo(json.dumps({"files": files, "facts": asdict(built.facts), **timings}))


@app.command("clean-days")
def clean_days_command(
    provider: Annotated[str, typer.Option("--provider")],
    source: Annotated[str, typer.Option("--source", help="Raw archive directory or s3:// URL.")],
    dest: Annotated[str, typer.Option("--dest", help="Clean output directory or s3:// URL.")],
    first: Annotated[
        str | None, typer.Option("--from", help="First service date, inclusive.")
    ] = None,
    last: Annotated[str | None, typer.Option("--to", help="Last service date, inclusive.")] = None,
    scheduled_at: Annotated[
        str | None,
        typer.Option(
            "--scheduled-at",
            help="Catch up the last 14 days as of this ISO timestamp instead of --from/--to.",
        ),
    ] = None,
    summary: Annotated[
        Path | None, typer.Option("--summary", help="Append a Markdown summary to this file.")
    ] = None,
) -> None:
    """Build clean Parquet tables for an inclusive range of provider service days."""
    from transit_ops.clean_days import run_clean_days

    # Stretch timing is built on the VM by transit-stretch-days.service only, so it never
    # delays a v13 day here and a private city's failure stays diagnosable there.

    selection: tuple[str, str] | datetime
    if scheduled_at is not None:
        if first is not None or last is not None:
            raise typer.BadParameter("Use either --scheduled-at or --from/--to")
        try:
            selection = datetime.fromisoformat(scheduled_at)
        except ValueError:
            raise typer.BadParameter("--scheduled-at must be an ISO timestamp") from None
        if selection.utcoffset() is None:
            raise typer.BadParameter("--scheduled-at needs a UTC offset")
    elif first is None or last is None:
        raise typer.BadParameter("Give --from and --to, or --scheduled-at")
    else:
        selection = (first, last)
    if summary is None:
        run_clean_days(provider, source, dest, selection=selection, stretch_tables=False)
        return
    with summary.open("a", encoding="utf-8") as output:
        run_clean_days(
            provider, source, dest, selection=selection, summary=output, stretch_tables=False
        )


@app.command("rebuild-clean-days")
def rebuild_clean_days_command(
    provider: Annotated[str, typer.Option("--provider", help="Single provider id to replace.")],
    source: Annotated[str, typer.Option("--source", help="Raw archive directory or s3:// URL.")],
    dest: Annotated[str, typer.Option("--dest", help="Clean output directory or s3:// URL.")],
    first: Annotated[
        str, typer.Option("--from", help="First service date, inclusive (YYYY-MM-DD).")
    ],
    last: Annotated[str, typer.Option("--to", help="Last service date, inclusive (YYYY-MM-DD).")],
    dry_run: Annotated[
        bool,
        typer.Option(
            "--dry-run",
            help="Print exact clean-day keys and counts without deleting or rebuilding.",
        ),
    ] = False,
    keep_stretch: Annotated[
        bool,
        typer.Option("--keep-stretch", help="Leave stretch/v13 objects untouched."),
    ] = False,
    summary: Annotated[
        Path | None, typer.Option("--summary", help="Append a Markdown rebuild summary.")
    ] = None,
) -> None:
    """Deliberately delete one city's clean-day objects for a date range and rebuild them."""
    from botocore.exceptions import BotoCoreError, ClientError

    from transit_ops.clean_days_rebuild import RebuildFailed, rebuild_clean_days
    from transit_ops.s3 import format_storage_error

    try:
        if summary is None:
            plan = rebuild_clean_days(
                provider,
                source,
                dest,
                first=first,
                last=last,
                dry_run=dry_run,
                include_stretch=not keep_stretch,
            )
        else:
            with summary.open("a", encoding="utf-8") as output:
                plan = rebuild_clean_days(
                    provider,
                    source,
                    dest,
                    first=first,
                    last=last,
                    dry_run=dry_run,
                    include_stretch=not keep_stretch,
                    summary=output,
                )
    except RebuildFailed as error:
        typer.echo(json.dumps(error.plan.as_dict(), indent=2, sort_keys=True))
        typer.echo(str(error), err=True)
        raise typer.Exit(1) from None
    except typer.Exit:
        raise
    except (ValueError, OSError, RuntimeError, BotoCoreError, ClientError) as error:
        typer.echo(format_storage_error(error), err=True)
        raise typer.Exit(1) from None
    typer.echo(json.dumps(plan.as_dict(), indent=2, sort_keys=True))


@app.command("publish-schedule-index")
def publish_schedule_index_command(
    source: Annotated[str, typer.Option("--source", help="Raw archive directory or s3:// URL.")],
    dest: Annotated[str, typer.Option("--dest", help="Clean output directory or s3:// URL.")],
    provider: Annotated[
        list[str] | None,
        typer.Option(
            "--provider", help="Provider id. Repeat as needed; omit for every public city."
        ),
    ] = None,
) -> None:
    """Publish today's schedule index for cities with none in the last 7 service days."""
    from datetime import UTC

    from botocore.exceptions import BotoCoreError, ClientError

    from transit_ops.clean_day_inputs import declaration_for
    from transit_ops.clean_days import publish_schedule_index
    from transit_ops.ingestion.storage import storage_for_location
    from transit_ops.s3 import format_storage_error

    try:
        raw, raw_prefix = storage_for_location(source, "SOURCE")
        clean, clean_prefix = storage_for_location(dest, "DEST")
        if provider:
            selected = list(provider)
        else:
            registry = _provider_registry(get_settings())
            selected = [
                item
                for item in registry.list_active_provider_ids()
                if registry.get_public_config(item).enabled
            ]
    except (ValueError, OSError, BotoCoreError, ClientError) as error:
        typer.echo(format_storage_error(error), err=True)
        raise typer.Exit(1) from None
    now = datetime.now(UTC)
    outcomes: dict[str, str] = {}
    for item in selected:
        try:
            outcomes[item] = publish_schedule_index(
                declaration_for(item), raw, raw_prefix, clean, clean_prefix, now
            )
        except Exception as error:
            # One city's unreadable schedule never withholds another city's index.
            outcomes[item] = f"failed: {format_storage_error(error)}"
    typer.echo(json.dumps(outcomes, indent=2, sort_keys=True))
    if any(outcome.startswith("failed") for outcome in outcomes.values()):
        raise typer.Exit(1)


@app.command("pack-raw-spool")
def pack_raw_spool_command(
    city: str,
    spool_dir: Annotated[Path, typer.Option("--spool-dir", help="Capture spool directory.")],
    provider_dir: Annotated[Path | None, typer.Option("--provider-dir")] = None,
    spool_max_mib: Annotated[
        int | None,
        typer.Option(
            "--spool-max-mib", help="Spool limit in MiB (default: TRANSIT_CAPTURE_SPOOL_MAX_MIB)."
        ),
    ] = None,
    spool_max_hours: Annotated[
        int | None,
        typer.Option(
            "--spool-max-hours",
            help="UTC hours kept, 0 for no age limit (default: TRANSIT_CAPTURE_SPOOL_MAX_HOURS).",
        ),
    ] = None,
    include_current_hour: Annotated[
        bool,
        typer.Option(
            "--include-current-hour",
            help=(
                "Also pack the hour in progress. Only while the capture worker is stopped; "
                "do not restart it in the same UTC hour."
            ),
        ),
    ] = False,
) -> None:
    """Ship completed raw spool hours to raw storage as hourly packs, then prune."""
    from transit_ops.raw_spool import main as pack_main

    # Unset limits fall through to raw_spool, which reads the environment and its defaults.
    argv = [city, "--spool-dir", str(spool_dir)]
    if spool_max_mib is not None:
        argv += ["--spool-max-mib", str(spool_max_mib)]
    if spool_max_hours is not None:
        argv += ["--spool-max-hours", str(spool_max_hours)]
    if provider_dir is not None:
        argv += ["--provider-dir", str(provider_dir)]
    if include_current_hour:
        argv.append("--include-current-hour")
    raise typer.Exit(pack_main(argv))


@app.command(
    "raw-archive",
    context_settings={
        "allow_extra_args": True,
        "ignore_unknown_options": True,
        "help_option_names": [],
    },
)
def raw_archive_command(ctx: typer.Context) -> None:
    """Copy closed raw capture days to Google Drive, verify and restore them."""
    from transit_ops.raw_archive.__main__ import main as raw_archive_main

    raise typer.Exit(raw_archive_main(list(ctx.args)))


@app.command("publish-open-data")
def publish_open_data_command(
    clean: Annotated[
        str, typer.Option("--clean", help="Clean Parquet root directory or s3:// URL.")
    ],
    dest: Annotated[
        str | None,
        typer.Option("--dest", help="Output root directory or s3:// URL (defaults to --clean)."),
    ] = None,
    public_base_url: Annotated[
        str,
        typer.Option(
            "--public-base-url",
            help="Public HTTPS base URL serving the Frozen DuckLake catalog and Parquet files.",
        ),
    ] = "https://data.yesid.dev/v2/open-data",
    cleaning_version: Annotated[
        str | None,
        typer.Option("--cleaning-version", help="Clean schema version (defaults to current)."),
    ] = None,
    local_mirror: Annotated[
        Path | None,
        typer.Option(
            "--local-mirror",
            help="Optional local clean Parquet mirror to read footers from instead of S3.",
        ),
    ] = None,
) -> None:
    """Build and publish the read-only Frozen DuckLake catalog and catalog.json."""
    from transit_ops.clean_day import CLEANING_VERSION
    from transit_ops.open_data_catalog import publish_open_data_catalog

    try:
        result = publish_open_data_catalog(
            clean,
            dest,
            cleaning_version=cleaning_version or CLEANING_VERSION,
            public_base_url=public_base_url,
            local_mirror=local_mirror,
        )
    except (ValueError, OSError, RuntimeError) as error:
        typer.echo(str(error), err=True)
        raise typer.Exit(1) from None
    typer.echo(json.dumps(result, indent=2, sort_keys=True))


@app.command("backfill-rollups")
def backfill_rollups_command(
    clean_root: Annotated[
        str, typer.Option("--clean-root", help="Clean Parquet root directory or s3:// URL.")
    ],
    provider: Annotated[
        str | None,
        typer.Option(
            "--provider",
            help="Single provider id; omit to backfill all public and capturing providers.",
        ),
    ] = None,
    local_mirror: Annotated[
        Path | None,
        typer.Option(
            "--local-mirror",
            help="Optional local clean Parquet mirror to compute rollups without downloading.",
        ),
    ] = None,
    cleaning_version: Annotated[
        str | None,
        typer.Option("--cleaning-version", help="Clean schema version (defaults to current)."),
    ] = None,
    dry_run: Annotated[
        bool,
        typer.Option("--dry-run", help="Report missing rollups without computing or publishing."),
    ] = False,
) -> None:
    """Backfill missing rollups/v1 diagnostic summaries for measured clean days."""
    from botocore.exceptions import BotoCoreError, ClientError

    from transit_ops.clean_day import CLEANING_VERSION
    from transit_ops.rollups import backfill_rollups
    from transit_ops.s3 import format_storage_error

    try:
        summary = backfill_rollups(
            clean_root,
            provider=provider,
            local_mirror=local_mirror,
            cleaning_version=cleaning_version or CLEANING_VERSION,
            dry_run=dry_run,
        )
    except (ValueError, OSError, RuntimeError, BotoCoreError, ClientError) as error:
        typer.echo(format_storage_error(error), err=True)
        raise typer.Exit(1) from None
    typer.echo(json.dumps(summary.as_dict(), indent=2, sort_keys=True))
    if summary.failed:
        raise typer.Exit(1)


@app.command("backfill-vehicle-labels")
def backfill_vehicle_labels_command(
    source: Annotated[str, typer.Option("--source", help="Raw archive directory or s3:// URL.")],
    dest: Annotated[str, typer.Option("--dest", help="Clean output directory or s3:// URL.")],
    first: Annotated[
        str, typer.Option("--from", help="First service date, inclusive (YYYY-MM-DD).")
    ],
    last: Annotated[str, typer.Option("--to", help="Last service date, inclusive (YYYY-MM-DD).")],
    provider: Annotated[
        list[str] | None,
        typer.Option(
            "--provider",
            help="Provider id. Repeat as needed; omit to run for all labelled providers.",
        ),
    ] = None,
    dry_run: Annotated[
        bool,
        typer.Option("--dry-run", help="Report missing side files without writing to storage."),
    ] = False,
) -> None:
    """Backfill missing vehicle_labels/v1 side files without touching Parquet or manifests."""
    from botocore.exceptions import BotoCoreError, ClientError

    from transit_ops.s3 import format_storage_error
    from transit_ops.vehicle_labels_backfill import backfill_vehicle_labels

    try:
        summary = backfill_vehicle_labels(
            source,
            dest,
            first=first,
            last=last,
            providers=provider,
            dry_run=dry_run,
        )
    except (ValueError, OSError, RuntimeError, BotoCoreError, ClientError) as error:
        typer.echo(format_storage_error(error), err=True)
        raise typer.Exit(1) from None
    typer.echo(json.dumps(summary.as_dict(), indent=2, sort_keys=True))
    if summary.failed:
        raise typer.Exit(1)


@app.command("validate-feeds")
def validate_feeds_command(
    source: Annotated[str, typer.Option("--source", help="Raw archive directory or s3:// URL.")],
    city: Annotated[
        list[str] | None, typer.Option("--city", help="City to audit. Repeat as needed.")
    ] = None,
    all_public: Annotated[
        bool, typer.Option("--all-public", help="Audit every public city, one at a time.")
    ] = False,
    dest: Annotated[
        str | None, typer.Option("--dest", help="Clean output directory or s3:// URL.")
    ] = None,
    dry_run: Annotated[
        bool, typer.Option("--dry-run", help="Print each document instead of publishing it.")
    ] = False,
    day: Annotated[
        str | None,
        typer.Option(
            "--date",
            help="Service date of the schedule audit, YYYY-MM-DD (defaults to each city's "
            "today). Realtime always audits the newest polls.",
        ),
    ] = None,
    spool_root: Annotated[
        Path | None,
        typer.Option("--spool-root", help="Local capture spool; raw storage is used without it."),
    ] = None,
    rt_polls: Annotated[
        int, typer.Option("--rt-polls", help="Consecutive polls per realtime endpoint.")
    ] = 3,
    max_heap_mb: Annotated[int, typer.Option("--max-heap-mb")] = 2048,
    timeout_seconds: Annotated[
        int, typer.Option("--timeout-seconds", help="Limit for each validator run.")
    ] = 240,
    skip_schedule: Annotated[bool, typer.Option("--skip-schedule")] = False,
    skip_realtime: Annotated[bool, typer.Option("--skip-realtime")] = False,
    country_code: Annotated[
        str | None,
        typer.Option("--country-code", help="ISO country (defaults to the city's timezone)."),
    ] = None,
) -> None:
    """Audit schedule and realtime feeds against the GTFS specifications."""
    from transit_ops.feed_validation import public_cities, run_feed_validation

    if bool(city) == all_public:
        raise typer.BadParameter("Give --city or --all-public")
    if (dest is None) != dry_run:
        raise typer.BadParameter("Give --dest, or --dry-run to print without publishing")
    try:
        result = run_feed_validation(
            public_cities() if all_public else list(city or ()),
            source=source,
            dest=dest,
            day=day,
            spool_root=spool_root,
            rt_polls=rt_polls,
            max_heap_mb=max_heap_mb,
            timeout_seconds=timeout_seconds,
            skip_schedule=skip_schedule,
            skip_realtime=skip_realtime,
            country_code=country_code,
            echo=typer.echo,
        )
    except (ValueError, OSError) as error:
        typer.echo(str(error), err=True)
        raise typer.Exit(1) from None
    if result.run_errors:
        typer.echo(f"Failed: {', '.join(result.run_errors)}", err=True)
        raise typer.Exit(1)


@app.command("show-config")
def show_config() -> None:
    """Print the current configuration with secrets redacted."""

    typer.echo(json.dumps(get_settings().display_dict(), indent=2, sort_keys=True))


@app.command("list-providers")
def list_providers() -> None:
    """List active provider manifest ids."""

    registry = _provider_registry(get_settings())
    for provider_id in registry.list_active_provider_ids():
        typer.echo(provider_id)


@app.command("show-provider")
def show_provider(provider_id: str) -> None:
    """Print a validated provider manifest."""

    settings = get_settings()
    registry = _provider_registry(settings)
    try:
        provider = registry.get_provider(provider_id)
    except KeyError as exc:
        raise typer.BadParameter(str(exc)) from exc
    typer.echo(json.dumps(provider.to_display_dict(settings), indent=2))


if __name__ == "__main__":
    app()
