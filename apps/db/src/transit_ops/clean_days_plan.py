"""Select the provider days that the VM timer and GitHub workflow build.

Scheduled runs build every public provider and every capture-enabled private one.
Private entries publish to the same clean storage, which only the proxy and the
engine read, and both refuse a private city. The workflow keeps their output out of
public logs.
"""

import argparse
import json
import math
import os
import signal
import subprocess
import sys
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

import typer

from transit_ops.clean_days import parse_date, run_clean_days
from transit_ops.providers.registry import ProviderRegistry

MAX_PROVIDER_DAYS = 256
PROVIDER_TIMEOUT_ENV = "TRANSIT_CLEAN_PROVIDER_TIMEOUT_SECONDS"
# The largest provider took 23 to 24 minutes per day on the production host on
# 2026-12-03 and 2026-12-04. 90 minutes bounds a stuck agency while leaving room for a
# three-day catch-up; days already published stay published when a child is stopped.
DEFAULT_PROVIDER_TIMEOUT_SECONDS = 90 * 60
_TERMINATE_GRACE_SECONDS = 5.0
# The parent names a file where each provider child writes how many days it built, so a
# scheduled run that built nothing new can skip the open data catalog rebuild.
BUILT_REPORT_ENV = "TRANSIT_CLEAN_BUILT_REPORT"

ProviderCommandBuilder = Callable[[str, datetime, bool], Sequence[str]]


@dataclass(frozen=True)
class ProviderFailure:
    provider: str
    reason: str
    returncode: int | None = None


@dataclass(frozen=True)
class ScheduledRunResult:
    succeeded: tuple[str, ...]
    failed: tuple[ProviderFailure, ...]

    @property
    def exit_code(self) -> int:
        return 1 if self.failed else 0


def plan_entries(
    registry: ProviderRegistry,
    *,
    requested: str = "",
    manual: bool = False,
    first: date | None = None,
    last: date | None = None,
) -> list[dict[str, object]]:
    providers = registry.list_provider_ids()
    public = [
        provider
        for provider in registry.list_active_provider_ids()
        if registry.get_public_config(provider).enabled
    ]
    if requested and requested not in providers:
        raise ValueError("Requested provider is unknown")
    if manual:
        selected = [requested] if requested else public
        if first is None or last is None:
            raise ValueError("A manual run needs from and to dates")
        if last < first:
            raise ValueError("From date must be on or before to date")
        days = (last - first).days + 1
        if days * len(selected) > MAX_PROVIDER_DAYS:
            raise ValueError("GitHub Actions allows at most 256 provider-days per backfill")
        entries: list[dict[str, object]] = [
            {
                "provider": provider,
                "day": (first + timedelta(days=offset)).isoformat(),
                "private": provider not in public,
            }
            for provider in selected
            for offset in range(days)
        ]
    else:
        private = [
            provider
            for provider in providers
            if provider not in public and registry.get_provider(provider).capture_enabled
        ]
        entries = [{"provider": provider, "private": False} for provider in public]
        entries += [{"provider": provider, "private": True} for provider in private]
    if not entries:
        raise ValueError("No eligible providers declared")
    return entries


def _provider_timeout_seconds(explicit: float | None = None) -> float:
    if explicit is not None:
        if not math.isfinite(explicit) or explicit <= 0:
            raise ValueError("Provider deadline must be a positive finite number of seconds")
        return float(explicit)
    raw = os.environ.get(PROVIDER_TIMEOUT_ENV, "").strip()
    if not raw:
        return float(DEFAULT_PROVIDER_TIMEOUT_SECONDS)
    try:
        parsed = float(raw)
    except ValueError as error:
        raise ValueError(
            f"{PROVIDER_TIMEOUT_ENV} must be a positive finite number of seconds"
        ) from error
    if not math.isfinite(parsed) or parsed <= 0:
        raise ValueError(f"{PROVIDER_TIMEOUT_ENV} must be a positive finite number of seconds")
    return parsed


def _default_provider_command(provider: str, scheduled_at: datetime, stretch: bool) -> list[str]:
    command = [
        sys.executable,
        "-m",
        "transit_ops.clean_days_plan",
        "--run-provider",
        provider,
        "--scheduled-at",
        scheduled_at.isoformat(),
    ]
    if stretch:
        command.append("--stretch")
    return command


def _signal_process_group(pid: int, signum: int) -> None:
    killpg = getattr(os, "killpg", None)
    if killpg is None:
        return
    try:
        killpg(pid, signum)
    except ProcessLookupError:
        pass


def _peak_memory_mib(rusage: object) -> int | None:
    # On Linux a child's ru_maxrss starts at the parent's resident memory at fork, so small
    # cities report at least the driver's own memory (about 70 MiB); it is not a running maximum.
    maxrss = getattr(rusage, "ru_maxrss", None)
    if not isinstance(maxrss, int) or isinstance(maxrss, bool) or maxrss <= 0:
        return None
    divisor = 1024 * 1024 if sys.platform == "darwin" else 1024
    return round(maxrss / divisor)


def _wait_for_child(
    proc: subprocess.Popen[bytes],
    *,
    timeout: float | None,
) -> tuple[int, int | None]:
    """Wait for one child process, returning (returncode, peak_memory_mib).

    Uses os.wait4 when present so each provider reports its own ru_maxrss instead of the
    process-wide running maximum from resource.getrusage(RUSAGE_CHILDREN). Falls back to
    Popen.wait without a memory figure on platforms without wait4 or if the child was
    already reaped elsewhere.
    """
    if proc.returncode is not None:
        return proc.returncode, None
    wait4 = getattr(os, "wait4", None)
    wnohang = getattr(os, "WNOHANG", None)
    to_exitcode = getattr(os, "waitstatus_to_exitcode", None)
    if wait4 is None or wnohang is None or to_exitcode is None:
        return proc.wait(timeout=timeout), None
    if timeout is None:
        try:
            _, status, rusage = wait4(proc.pid, 0)
        except ChildProcessError:
            return proc.wait(timeout=None), None
        returncode = int(to_exitcode(status))
        proc.returncode = returncode
        return returncode, _peak_memory_mib(rusage)
    deadline = time.monotonic() + timeout
    delay = 0.0005
    while True:
        try:
            pid, status, rusage = wait4(proc.pid, wnohang)
        except ChildProcessError:
            return proc.wait(timeout=timeout), None
        if pid != 0:
            returncode = int(to_exitcode(status))
            proc.returncode = returncode
            return returncode, _peak_memory_mib(rusage)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise subprocess.TimeoutExpired(proc.args, timeout)
        delay = min(delay * 2, remaining, 0.05)
        time.sleep(delay)


def _terminate_process(proc: subprocess.Popen[bytes], *, grace_seconds: float) -> int | None:
    if os.name == "posix":
        _signal_process_group(proc.pid, int(signal.SIGTERM))
    else:
        try:
            proc.terminate()
        except OSError:
            pass
    try:
        _, peak_mib = _wait_for_child(proc, timeout=grace_seconds)
        return peak_mib
    except subprocess.TimeoutExpired:
        pass
    if os.name == "posix":
        _signal_process_group(proc.pid, int(getattr(signal, "SIGKILL", 9)))
    else:
        try:
            proc.kill()
        except OSError:
            pass
    _, peak_mib = _wait_for_child(proc, timeout=None)
    return peak_mib


def _format_exit_failure(returncode: int) -> str:
    if returncode < 0:
        signum = -returncode
        try:
            name = signal.Signals(signum).name
        except ValueError:
            name = f"signal {signum}"
        return f"killed by {name} (exit {returncode})"
    return f"exited with status {returncode}"


def _run_provider_child(
    provider: str,
    command: Sequence[str],
    *,
    deadline_seconds: float,
    grace_seconds: float = _TERMINATE_GRACE_SECONDS,
    report_path: Path | None = None,
) -> ProviderFailure | None:
    sys.stdout.flush()
    sys.stderr.flush()
    with TemporaryDirectory(prefix=f"clean-provider-{provider}-") as scratch_dir:
        env = os.environ.copy()
        env["TMPDIR"] = scratch_dir
        if report_path is not None:
            env[BUILT_REPORT_ENV] = str(report_path)
        else:
            env.pop(BUILT_REPORT_ENV, None)
        if os.name == "nt":
            env["TEMP"] = scratch_dir
            env["TMP"] = scratch_dir
        try:
            proc = subprocess.Popen(
                list(command),
                env=env,
                start_new_session=(os.name == "posix"),
            )
        except OSError as error:
            return ProviderFailure(provider=provider, reason=f"failed to start: {error}")
        try:
            returncode, peak_mib = _wait_for_child(proc, timeout=deadline_seconds)
        except subprocess.TimeoutExpired:
            peak_mib = _terminate_process(proc, grace_seconds=grace_seconds)
            if peak_mib is not None:
                typer.echo(f"Peak memory for {provider}: {peak_mib} MiB")
            return ProviderFailure(
                provider=provider,
                reason=f"timed out after {deadline_seconds:g}s",
                returncode=proc.returncode,
            )
        except BaseException:
            _terminate_process(proc, grace_seconds=grace_seconds)
            raise
        if peak_mib is not None:
            typer.echo(f"Peak memory for {provider}: {peak_mib} MiB")
        if returncode != 0:
            return ProviderFailure(
                provider=provider,
                reason=_format_exit_failure(returncode),
                returncode=returncode,
            )
        return None


def run_scheduled(
    *,
    stretch: bool = False,
    registry: ProviderRegistry | None = None,
    deadline_seconds: float | None = None,
    provider_command: ProviderCommandBuilder | None = None,
) -> ScheduledRunResult:
    """Build missing v13 days, or with ``stretch`` only the stretch timing of built days.

    Runs each provider in its own child process with a per-provider deadline so heap
    memory and scratch files return to the host between providers and one hung,
    OOM-killed, or failing city does not block the rest.
    """
    timeout = _provider_timeout_seconds(deadline_seconds)
    active_registry = registry if registry is not None else ProviderRegistry.from_project_root()
    build_command = provider_command if provider_command is not None else _default_provider_command
    scheduled_at = datetime.now(UTC)
    entries = plan_entries(active_registry)
    succeeded: list[str] = []
    failures: list[ProviderFailure] = []
    # None means at least one provider did not report, so the total is unknown.
    built_total: int | None = 0
    with TemporaryDirectory(prefix="clean-reports-") as reports_dir:
        for index, entry in enumerate(entries):
            provider = str(entry["provider"])
            typer.echo(f"{'Timing stretches for' if stretch else 'Cleaning'} {provider}")
            command = build_command(provider, scheduled_at, stretch)
            report_path = Path(reports_dir) / f"{index}.json"
            failure = _run_provider_child(
                provider, command, deadline_seconds=timeout, report_path=report_path
            )
            if failure is None:
                succeeded.append(provider)
                built = _read_built_report(report_path)
                built_total = None if built is None or built_total is None else built_total + built
            else:
                failures.append(failure)
                typer.echo(f"Failed {provider}: {failure.reason}", err=True)
    if failures:
        mode_label = "stretch-days" if stretch else "clean-days"
        summary = ", ".join(f"{item.provider} ({item.reason})" for item in failures)
        typer.echo(
            f"Scheduled {mode_label} finished with {len(failures)} failed "
            f"provider(s) out of {len(entries)}: {summary}",
            err=True,
        )
    elif not stretch and os.environ.get("TRANSIT_PUBLISH_OPEN_DATA") == "1":
        if built_total == 0 and _open_data_catalog_exists():
            # The catalog lists measured days only, so with no new day it would come out the
            # same; rebuilding it reads every published day from R2 for about 20 minutes.
            typer.echo(
                "Skipped the open data catalog: no provider built a new day and the "
                "published catalog is present (--run-open-data rebuilds it on demand)"
            )
        else:
            _run_open_data()
    return ScheduledRunResult(succeeded=tuple(succeeded), failed=tuple(failures))


def _read_built_report(path: Path) -> int | None:
    """Return the days a provider child reported building, or None when unknown."""
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    built = payload.get("built") if isinstance(payload, dict) else None
    if not isinstance(built, int) or isinstance(built, bool) or built < 0:
        return None
    return built


def _write_built_report(built: int) -> None:
    target = os.environ.get(BUILT_REPORT_ENV, "").strip()
    if not target:
        return
    Path(target).write_text(json.dumps({"built": built}), encoding="utf-8")


def _open_data_catalog_exists() -> bool:
    """Whether the published catalog is present; any doubt answers False so it rebuilds."""
    from transit_ops.ingestion.storage import storage_for_location
    from transit_ops.open_data_catalog import OPEN_DATA_PREFIX

    try:
        storage, prefix = storage_for_location("s3://transit-clean", "DEST")
        return bool(storage.exists(f"{prefix}{OPEN_DATA_PREFIX}/catalog.json"))
    except Exception as error:
        typer.echo(f"Could not check the open data catalog, rebuilding it: {error}", err=True)
        return False


def _parse_scheduled_at(value: str | None) -> datetime:
    if value is None:
        return datetime.now(UTC)
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError as error:
        raise ValueError("--scheduled-at must be an ISO timestamp") from error
    if parsed.utcoffset() is None:
        raise ValueError("--scheduled-at needs a UTC offset")
    return parsed


def _run_provider(provider: str, *, scheduled_at: datetime, stretch: bool = False) -> None:
    try:
        built = run_clean_days(
            provider,
            "s3://transit-raw",
            "s3://transit-clean",
            selection=scheduled_at,
            clean_tables=not stretch,
            stretch_tables=stretch,
        )
    except typer.Exit as error:
        if error.exit_code:
            raise SystemExit(error.exit_code) from None
        return
    if isinstance(built, int) and not isinstance(built, bool):
        _write_built_report(built)


def _run_open_data() -> None:
    from transit_ops.open_data_catalog import publish_open_data_catalog

    mirror_env = os.environ.get("TRANSIT_OPEN_DATA_LOCAL_MIRROR", "").strip()
    local_mirror = Path(mirror_env) if mirror_env else None
    result = publish_open_data_catalog(
        "s3://transit-clean",
        local_mirror=local_mirror if local_mirror and local_mirror.is_dir() else None,
    )
    typer.echo(json.dumps(result, sort_keys=True))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--run-scheduled", action="store_true")
    mode.add_argument("--run-stretch", action="store_true")
    mode.add_argument("--run-open-data", action="store_true")
    mode.add_argument("--run-provider")
    parser.add_argument("--scheduled-at")
    parser.add_argument("--stretch", action="store_true")
    arguments = parser.parse_args()
    if (arguments.scheduled_at is not None or arguments.stretch) and not arguments.run_provider:
        parser.error("--scheduled-at and --stretch require --run-provider")
    if arguments.run_open_data:
        _run_open_data()
        return
    if arguments.run_provider:
        try:
            scheduled_at = _parse_scheduled_at(arguments.scheduled_at)
        except ValueError as error:
            raise SystemExit(str(error)) from None
        _run_provider(
            arguments.run_provider,
            scheduled_at=scheduled_at,
            stretch=arguments.stretch,
        )
        return
    if arguments.run_scheduled or arguments.run_stretch:
        try:
            result = run_scheduled(stretch=arguments.run_stretch)
        except ValueError as error:
            raise SystemExit(str(error)) from None
        if result.exit_code:
            raise SystemExit(result.exit_code)
        return
    manual = os.environ["GITHUB_EVENT_NAME"] == "workflow_dispatch"
    try:
        entries = plan_entries(
            ProviderRegistry.from_project_root(),
            requested=os.environ.get("CLEAN_PROVIDER", ""),
            manual=manual,
            first=parse_date(os.environ["CLEAN_FROM"]) if manual else None,
            last=parse_date(os.environ["CLEAN_TO"]) if manual else None,
        )
    except ValueError as error:
        raise SystemExit(str(error)) from None
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        print("matrix=" + json.dumps({"include": entries}), file=output)
        if not manual:
            print("scheduled_at=" + datetime.now(UTC).isoformat(), file=output)


if __name__ == "__main__":
    main()
