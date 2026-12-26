import json
import os
import re
import subprocess
import sys
import time
from datetime import UTC, date, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
import typer
import yaml

from transit_ops import clean_days_plan
from transit_ops.clean_days_plan import (
    DEFAULT_PROVIDER_TIMEOUT_SECONDS,
    PROVIDER_TIMEOUT_ENV,
    plan_entries,
    run_scheduled,
)
from transit_ops.providers.registry import ProviderRegistry

PROVIDERS = Path(__file__).parents[1] / "config" / "providers"


def _declare(directory: Path, name: str, *, public: bool, capture: bool) -> None:
    # Synthetic cities built from a public declaration: 2 file.
    template: dict[str, Any] = yaml.safe_load((PROVIDERS / "sto.yaml").read_text(encoding="utf-8"))
    template["id"] = name
    template["stage"] = "public" if public else ("capturing" if capture else "candidate")
    template["capture_enabled"] = capture
    (directory / f"{name}.yaml").write_text(yaml.safe_dump(template), encoding="utf-8")


@pytest.fixture
def registry(tmp_path: Path) -> ProviderRegistry:
    _declare(tmp_path, "alpha", public=True, capture=True)
    _declare(tmp_path, "beta", public=False, capture=True)
    _declare(tmp_path, "gamma", public=False, capture=False)
    return ProviderRegistry(tmp_path)


def _fake_child_script(
    log_path: Path,
    *,
    hang: set[str] | None = None,
    fail: dict[str, int] | None = None,
    built: dict[str, int] | None = None,
) -> str:
    return (
        "import json, os, pathlib, sys, time\n"
        "provider, scheduled_at, stretch_flag = sys.argv[1], sys.argv[2], sys.argv[3]\n"
        f"log_path = pathlib.Path({str(log_path)!r})\n"
        "tmp_dir = os.environ.get('TMPDIR', '')\n"
        "if tmp_dir:\n"
        "    (pathlib.Path(tmp_dir) / f'{provider}.spill').write_text('x', encoding='utf-8')\n"
        "entry = {\n"
        "    'provider': provider,\n"
        "    'pid': os.getpid(),\n"
        "    'scheduled_at': scheduled_at,\n"
        "    'stretch': stretch_flag == '1',\n"
        "    'tmpdir': tmp_dir,\n"
        "}\n"
        "with log_path.open('a', encoding='utf-8') as out:\n"
        "    out.write(json.dumps(entry) + '\\n')\n"
        f"if provider in {sorted(hang or set())!r}:\n"
        "    time.sleep(30)\n"
        f"fail_codes = {dict(fail or {})!r}\n"
        "if provider in fail_codes:\n"
        "    sys.exit(fail_codes[provider])\n"
        f"built_counts = {dict(built or {})!r}\n"
        f"report = os.environ.get({clean_days_plan.BUILT_REPORT_ENV!r}, '')\n"
        "if report and provider in built_counts:\n"
        "    pathlib.Path(report).write_text(json.dumps({'built': built_counts[provider]}))\n"
    )


def _read_child_log(log_path: Path) -> list[dict[str, Any]]:
    return [
        json.loads(line)
        for line in log_path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]


def _count_the_limit_from_the_first_sign_of_life(
    monkeypatch: pytest.MonkeyPatch, log_path: Path
) -> None:
    """A busy computer can need longer than the limit just to start a child."""
    wait_for_child = clean_days_plan._wait_for_child
    children: set[int] = set()

    def wait_once_started(
        proc: subprocess.Popen[Any], *, timeout: float | None
    ) -> tuple[int, int | None]:
        children.add(proc.pid)
        while proc.poll() is None and (
            not log_path.exists() or log_path.read_text("utf-8").count("\n") < len(children)
        ):
            time.sleep(0.01)
        return wait_for_child(proc, timeout=timeout)

    monkeypatch.setattr(clean_days_plan, "_wait_for_child", wait_once_started)


def test_scheduled_runs_add_capturing_private_cities_as_private(
    registry: ProviderRegistry,
) -> None:
    assert plan_entries(registry) == [
        {"provider": "alpha", "private": False},
        {"provider": "beta", "private": True},
    ]


def test_manual_backfill_marks_a_private_city(registry: ProviderRegistry) -> None:
    entries = plan_entries(
        registry, requested="beta", manual=True, first=date(2026, 6, 1), last=date(2026, 6, 2)
    )
    assert entries == [
        {"provider": "beta", "day": "2026-06-01", "private": True},
        {"provider": "beta", "day": "2026-06-02", "private": True},
    ]
    blank = plan_entries(registry, manual=True, first=date(2026, 6, 1), last=date(2026, 6, 1))
    assert blank == [{"provider": "alpha", "day": "2026-06-01", "private": False}]


def test_provider_exceeding_deadline_is_terminated_and_later_providers_still_run(
    registry: ProviderRegistry,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    log_path = tmp_path / "children.jsonl"
    script = _fake_child_script(log_path, hang={"alpha"})
    monkeypatch.setenv(PROVIDER_TIMEOUT_ENV, "0.4")
    _count_the_limit_from_the_first_sign_of_life(monkeypatch, log_path)

    started = time.monotonic()
    result = run_scheduled(
        registry=registry,
        provider_command=lambda provider, scheduled_at, stretch: [
            sys.executable,
            "-c",
            script,
            provider,
            scheduled_at.isoformat(),
            "1" if stretch else "0",
        ],
    )
    elapsed = time.monotonic() - started

    # Well under the 30 s that alpha would sleep.
    assert elapsed < 25.0
    assert result.exit_code == 1
    assert result.succeeded == ("beta",)
    assert len(result.failed) == 1
    assert result.failed[0].provider == "alpha"
    assert "timed out" in result.failed[0].reason

    records = _read_child_log(log_path)
    assert [row["provider"] for row in records] == ["alpha", "beta"]
    assert records[0]["pid"] != records[1]["pid"]
    assert records[0]["pid"] != os.getpid()
    # Both children's isolated scratch directories are cleaned up, even after timeout kill.
    assert all(row["tmpdir"] and not Path(row["tmpdir"]).exists() for row in records)

    err = capsys.readouterr().err
    assert "Failed alpha:" in err
    assert "timed out" in err
    assert "alpha (timed out" in err


def test_nonzero_child_exit_is_recorded_and_later_providers_still_run(
    registry: ProviderRegistry,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    log_path = tmp_path / "children.jsonl"
    script = _fake_child_script(log_path, fail={"alpha": 1})
    open_data_called = False

    def record_open_data() -> None:
        nonlocal open_data_called
        open_data_called = True

    monkeypatch.setenv("TRANSIT_PUBLISH_OPEN_DATA", "1")
    monkeypatch.setattr(clean_days_plan, "_run_open_data", record_open_data)

    result = run_scheduled(
        registry=registry,
        deadline_seconds=10.0,
        provider_command=lambda provider, scheduled_at, stretch: [
            sys.executable,
            "-c",
            script,
            provider,
            scheduled_at.isoformat(),
            "1" if stretch else "0",
        ],
    )

    assert result.exit_code == 1
    assert result.succeeded == ("beta",)
    assert len(result.failed) == 1
    assert result.failed[0].provider == "alpha"
    assert result.failed[0].returncode == 1
    assert "status 1" in result.failed[0].reason
    assert not open_data_called

    records = _read_child_log(log_path)
    assert [row["provider"] for row in records] == ["alpha", "beta"]
    assert records[0]["scheduled_at"] == records[1]["scheduled_at"]

    err = capsys.readouterr().err
    assert "Failed alpha:" in err
    assert "1 failed provider(s) out of 2" in err


@pytest.mark.parametrize(("flag", "stretch"), [("--run-scheduled", False), ("--run-stretch", True)])
def test_all_success_scheduled_run_exits_zero_and_preserves_open_data_behavior(
    registry: ProviderRegistry,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    flag: str,
    stretch: bool,
) -> None:
    log_path = tmp_path / "children.jsonl"
    script = _fake_child_script(log_path)
    open_data_calls = 0

    def record_open_data() -> None:
        nonlocal open_data_calls
        open_data_calls += 1

    monkeypatch.setenv("TRANSIT_PUBLISH_OPEN_DATA", "1")
    monkeypatch.setattr(ProviderRegistry, "from_project_root", lambda: registry)
    monkeypatch.setattr(clean_days_plan, "_run_open_data", record_open_data)
    monkeypatch.setattr(
        clean_days_plan,
        "_default_provider_command",
        lambda provider, scheduled_at, is_stretch: [
            sys.executable,
            "-c",
            script,
            provider,
            scheduled_at.isoformat(),
            "1" if is_stretch else "0",
        ],
    )
    monkeypatch.setattr(sys, "argv", ["clean_days_plan", flag])

    # Returns cleanly (exit code 0) without raising SystemExit.
    clean_days_plan.main()

    records = _read_child_log(log_path)
    assert [row["provider"] for row in records] == ["alpha", "beta"]
    assert records[0]["pid"] != records[1]["pid"]
    assert records[0]["scheduled_at"] == records[1]["scheduled_at"]
    assert datetime.fromisoformat(records[0]["scheduled_at"]).tzinfo is not None
    assert all(row["stretch"] is stretch for row in records)
    assert open_data_calls == (0 if stretch else 1)


@pytest.mark.parametrize(
    ("extra_args", "expected_tables"),
    [([], (True, False)), (["--stretch"], (False, True))],
)
def test_run_provider_cli_dispatches_single_provider_and_exits_nonzero_on_typer_exit(
    monkeypatch: pytest.MonkeyPatch,
    extra_args: list[str],
    expected_tables: tuple[bool, bool],
) -> None:
    runs: list[tuple[str, str, str, datetime, tuple[bool, bool]]] = []
    stamp = datetime(2026, 6, 1, 16, 17, tzinfo=UTC)

    def fake_run(
        provider: str,
        source: str,
        dest: str,
        *,
        selection: datetime,
        clean_tables: bool,
        stretch_tables: bool,
    ) -> None:
        runs.append((provider, source, dest, selection, (clean_tables, stretch_tables)))
        raise typer.Exit(1)

    monkeypatch.setattr(clean_days_plan, "run_clean_days", fake_run)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "clean_days_plan",
            "--run-provider",
            "alpha",
            "--scheduled-at",
            stamp.isoformat(),
            *extra_args,
        ],
    )

    with pytest.raises(SystemExit) as error:
        clean_days_plan.main()

    assert error.value.code == 1
    assert runs == [("alpha", "s3://transit-raw", "s3://transit-clean", stamp, expected_tables)]


@pytest.mark.parametrize("raw", ["0", "-5", "nan", "inf", "not-a-number"])
def test_invalid_provider_timeout_env_fails_closed(
    registry: ProviderRegistry,
    monkeypatch: pytest.MonkeyPatch,
    raw: str,
) -> None:
    monkeypatch.setenv(PROVIDER_TIMEOUT_ENV, raw)
    with pytest.raises(ValueError, match=PROVIDER_TIMEOUT_ENV):
        run_scheduled(registry=registry)


def test_default_provider_timeout_is_90_minutes(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(PROVIDER_TIMEOUT_ENV, raising=False)
    assert DEFAULT_PROVIDER_TIMEOUT_SECONDS == 5400
    assert clean_days_plan._provider_timeout_seconds() == 5400.0


@pytest.mark.parametrize(
    ("requested", "first", "last", "message"),
    [
        ("delta", date(2026, 6, 1), date(2026, 6, 1), "unknown"),
        ("beta", date(2026, 6, 2), date(2026, 6, 1), "on or before"),
        ("beta", date(2026, 1, 1), date(2026, 12, 31), "256"),
    ],
)
def test_manual_backfill_rejects_bad_requests(
    registry: ProviderRegistry, requested: str, first: date, last: date, message: str
) -> None:
    with pytest.raises(ValueError, match=message):
        plan_entries(registry, requested=requested, manual=True, first=first, last=last)


def test_logs_each_childs_own_peak_memory_from_wait4_including_lower_later_city(
    registry: ProviderRegistry,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    next_pid = 4100
    pid_to_provider: dict[int, str] = {}
    polls_left: dict[int, int] = {}
    rss_kib = {"alpha": 8123 * 1024, "beta": 512 * 1024}

    class FakePopen:
        def __init__(self, command: list[str], **_kwargs: Any) -> None:
            nonlocal next_pid
            next_pid += 1
            self.pid = next_pid
            self.args = command
            self.returncode: int | None = None
            provider = command[-1]
            pid_to_provider[self.pid] = provider
            polls_left[self.pid] = 1

    def fake_wait4(pid: int, options: int) -> tuple[int, int, SimpleNamespace]:
        if options != 0 and polls_left[pid] > 0:
            polls_left[pid] -= 1
            return 0, 0, SimpleNamespace(ru_maxrss=0)
        provider = pid_to_provider[pid]
        return pid, 0, SimpleNamespace(ru_maxrss=rss_kib[provider])

    monkeypatch.setattr(clean_days_plan.subprocess, "Popen", FakePopen)
    monkeypatch.setattr(clean_days_plan.sys, "platform", "linux")
    monkeypatch.setattr(os, "wait4", fake_wait4, raising=False)
    monkeypatch.setattr(os, "WNOHANG", 1, raising=False)
    monkeypatch.setattr(os, "waitstatus_to_exitcode", lambda status: status, raising=False)

    result = run_scheduled(
        registry=registry,
        deadline_seconds=5.0,
        provider_command=lambda provider, _scheduled_at, _stretch: ["fake", provider],
    )

    assert result.exit_code == 0
    assert result.succeeded == ("alpha", "beta")
    lines = capsys.readouterr().out.splitlines()
    assert lines == [
        "Cleaning alpha",
        "Peak memory for alpha: 8123 MiB",
        "Cleaning beta",
        "Peak memory for beta: 512 MiB",
    ]


def test_logs_peak_memory_when_child_fails_or_times_out_under_wait4(
    registry: ProviderRegistry,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    next_pid = 5100
    procs: dict[int, Any] = {}
    rss_kib = {"alpha": 9216 * 1024, "beta": 2048 * 1024}

    class FakePopen:
        def __init__(self, command: list[str], **_kwargs: Any) -> None:
            nonlocal next_pid
            next_pid += 1
            self.pid = next_pid
            self.args = command
            self.provider = command[-1]
            self.returncode: int | None = None
            self.terminated = False
            procs[self.pid] = self

        def terminate(self) -> None:
            self.terminated = True

        def kill(self) -> None:
            self.terminated = True

    def fake_killpg(pid: int, _signum: int) -> None:
        procs[pid].terminated = True

    def fake_wait4(pid: int, options: int) -> tuple[int, int, SimpleNamespace]:
        proc = procs[pid]
        if proc.provider == "alpha":
            return pid, -9, SimpleNamespace(ru_maxrss=rss_kib["alpha"])
        if not proc.terminated and options != 0:
            return 0, 0, SimpleNamespace(ru_maxrss=0)
        return pid, -15, SimpleNamespace(ru_maxrss=rss_kib["beta"])

    monkeypatch.setattr(clean_days_plan.subprocess, "Popen", FakePopen)
    monkeypatch.setattr(clean_days_plan.sys, "platform", "linux")
    monkeypatch.setattr(os, "killpg", fake_killpg, raising=False)
    monkeypatch.setattr(os, "wait4", fake_wait4, raising=False)
    monkeypatch.setattr(os, "WNOHANG", 1, raising=False)
    monkeypatch.setattr(os, "waitstatus_to_exitcode", lambda status: status, raising=False)

    result = run_scheduled(
        registry=registry,
        deadline_seconds=0.05,
        provider_command=lambda provider, _scheduled_at, _stretch: ["fake", provider],
    )

    assert result.exit_code == 1
    assert [failure.provider for failure in result.failed] == ["alpha", "beta"]
    assert result.failed[0].returncode == -9
    assert "timed out" in result.failed[1].reason
    lines = capsys.readouterr().out.splitlines()
    assert lines == [
        "Cleaning alpha",
        "Peak memory for alpha: 9216 MiB",
        "Cleaning beta",
        "Peak memory for beta: 2048 MiB",
    ]


def test_skips_peak_memory_line_when_wait4_is_absent(
    registry: ProviderRegistry,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    log_path = tmp_path / "children.jsonl"
    script = _fake_child_script(log_path)
    monkeypatch.setattr(os, "wait4", None, raising=False)

    result = run_scheduled(
        registry=registry,
        deadline_seconds=10.0,
        provider_command=lambda provider, scheduled_at, stretch: [
            sys.executable,
            "-c",
            script,
            provider,
            scheduled_at.isoformat(),
            "1" if stretch else "0",
        ],
    )

    assert result.exit_code == 0
    assert result.succeeded == ("alpha", "beta")
    out = capsys.readouterr().out
    assert "Peak memory for" not in out


@pytest.mark.skipif(not hasattr(os, "wait4"), reason="os.wait4 is POSIX-only")
def test_real_wait4_logs_per_city_peak_memory_when_available(
    registry: ProviderRegistry,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    log_path = tmp_path / "children.jsonl"
    script = _fake_child_script(log_path)

    result = run_scheduled(
        registry=registry,
        deadline_seconds=10.0,
        provider_command=lambda provider, scheduled_at, stretch: [
            sys.executable,
            "-c",
            script,
            provider,
            scheduled_at.isoformat(),
            "1" if stretch else "0",
        ],
    )

    assert result.exit_code == 0
    out = capsys.readouterr().out
    for provider in ("alpha", "beta"):
        match = re.search(rf"^Peak memory for {provider}: (\d+) MiB$", out, re.MULTILINE)
        assert match, out
        assert int(match.group(1)) > 0


@pytest.mark.parametrize("timeout", [None, 5.0])
def test_wait_for_child_falls_back_to_popen_wait_on_child_process_error(
    monkeypatch: pytest.MonkeyPatch,
    timeout: float | None,
) -> None:
    wait_calls: list[float | None] = []

    class FakePopen:
        pid = 6100
        args = ["fake"]
        returncode: int | None = None

        def wait(self, *, timeout: float | None = None) -> int:
            wait_calls.append(timeout)
            self.returncode = 0
            return 0

    def raise_echild(_pid: int, _options: int) -> tuple[int, int, SimpleNamespace]:
        raise ChildProcessError("No child processes")

    monkeypatch.setattr(os, "wait4", raise_echild, raising=False)
    monkeypatch.setattr(os, "WNOHANG", 1, raising=False)
    monkeypatch.setattr(os, "waitstatus_to_exitcode", lambda status: status, raising=False)

    proc: Any = FakePopen()
    returncode, peak_mib = clean_days_plan._wait_for_child(proc, timeout=timeout)

    assert returncode == 0
    assert peak_mib is None
    assert wait_calls == [timeout]


def _scheduled_with_reports(
    registry: ProviderRegistry,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    built: dict[str, int],
    catalog_exists: bool,
) -> tuple[int, list[str]]:
    log_path = tmp_path / "children.jsonl"
    script = _fake_child_script(log_path, built=built)
    open_data_calls = 0
    catalog_checks: list[bool] = []

    def record_open_data() -> None:
        nonlocal open_data_calls
        open_data_calls += 1

    def fake_catalog_exists() -> bool:
        catalog_checks.append(catalog_exists)
        return catalog_exists

    monkeypatch.setenv("TRANSIT_PUBLISH_OPEN_DATA", "1")
    monkeypatch.setattr(clean_days_plan, "_run_open_data", record_open_data)
    monkeypatch.setattr(clean_days_plan, "_open_data_catalog_exists", fake_catalog_exists)
    result = run_scheduled(
        registry=registry,
        deadline_seconds=10.0,
        provider_command=lambda provider, scheduled_at, stretch: [
            sys.executable,
            "-c",
            script,
            provider,
            scheduled_at.isoformat(),
            "1" if stretch else "0",
        ],
    )
    assert result.exit_code == 0
    return open_data_calls, [str(check) for check in catalog_checks]


def test_scheduled_run_that_built_no_day_skips_the_open_data_rebuild(
    registry: ProviderRegistry,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    calls, checks = _scheduled_with_reports(
        registry, tmp_path, monkeypatch, built={"alpha": 0, "beta": 0}, catalog_exists=True
    )
    assert calls == 0
    assert checks == ["True"]
    assert "Skipped the open data catalog" in capsys.readouterr().out


def test_scheduled_run_rebuilds_open_data_when_the_catalog_is_missing(
    registry: ProviderRegistry, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls, checks = _scheduled_with_reports(
        registry, tmp_path, monkeypatch, built={"alpha": 0, "beta": 0}, catalog_exists=False
    )
    assert calls == 1
    assert checks == ["False"]


def test_scheduled_run_rebuilds_open_data_when_any_provider_built_a_day(
    registry: ProviderRegistry, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls, checks = _scheduled_with_reports(
        registry, tmp_path, monkeypatch, built={"alpha": 0, "beta": 2}, catalog_exists=True
    )
    assert calls == 1
    # A built day settles it without asking R2 about the catalog.
    assert checks == []


def test_scheduled_run_rebuilds_open_data_when_a_provider_did_not_report(
    registry: ProviderRegistry, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls, checks = _scheduled_with_reports(
        registry, tmp_path, monkeypatch, built={"alpha": 0}, catalog_exists=True
    )
    assert calls == 1
    assert checks == []


def test_explicit_run_open_data_rebuilds_unconditionally(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls = 0

    def record_open_data() -> None:
        nonlocal calls
        calls += 1

    def refuse_check() -> bool:
        raise AssertionError("a forced rebuild must not consult the catalog")

    monkeypatch.setattr(clean_days_plan, "_run_open_data", record_open_data)
    monkeypatch.setattr(clean_days_plan, "_open_data_catalog_exists", refuse_check)
    monkeypatch.setattr(sys, "argv", ["clean_days_plan", "--run-open-data"])
    clean_days_plan.main()
    assert calls == 1


@pytest.mark.parametrize(("returned", "expected"), [(0, {"built": 0}), (3, {"built": 3})])
def test_run_provider_writes_its_built_count_for_the_parent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, returned: int, expected: dict[str, int]
) -> None:
    report = tmp_path / "report.json"
    monkeypatch.setenv(clean_days_plan.BUILT_REPORT_ENV, str(report))
    monkeypatch.setattr(clean_days_plan, "run_clean_days", lambda *_a, **_k: returned)
    clean_days_plan._run_provider("alpha", scheduled_at=datetime(2026, 6, 1, tzinfo=UTC))
    assert json.loads(report.read_text(encoding="utf-8")) == expected
    assert clean_days_plan._read_built_report(report) == returned


@pytest.mark.parametrize("payload", ["", "{}", '{"built": -1}', '{"built": true}', "[1]"])
def test_unreadable_built_report_counts_as_unknown(tmp_path: Path, payload: str) -> None:
    report = tmp_path / "report.json"
    report.write_text(payload, encoding="utf-8")
    assert clean_days_plan._read_built_report(report) is None
    assert clean_days_plan._read_built_report(tmp_path / "missing.json") is None
