from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import yaml

REPO_ROOT = Path(__file__).parents[3]
WORKFLOW = REPO_ROOT / ".github" / "workflows" / "clean-days.yml"
UPDATE_LIVE = REPO_ROOT / "apps" / "db" / "ops" / "linux" / "update-live.sh"
TIMER = REPO_ROOT / "apps" / "engine" / "ops" / "linux" / "transit-engine-sync.timer"
CLEAN_TIMER = REPO_ROOT / "apps" / "db" / "ops" / "linux" / "transit-clean-days.timer"

# The deployment no-merge window keeps 05:55 to 08:30 UTC clear of scheduled work.
WINDOW_START = 5 * 60 + 55
WINDOW_END = 8 * 60 + 30
DAILY_CRON = re.compile(r"([0-9]{1,2}) ([0-9]{1,2}) \* \* \*")
ON_CALENDAR = re.compile(r"OnCalendar=\*-\*-\* ([0-9]{1,2}):([0-9]{1,2}):[0-9]{2} UTC")


def _minutes_of_day(minute: str, hour: str) -> int:
    hours, minutes = int(hour), int(minute)
    assert 0 <= hours < 24 and 0 <= minutes < 60
    return hours * 60 + minutes


def _cleaning_times() -> list[int]:
    document = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    triggers = document.get("on", document.get(True))
    times = []
    for entry in triggers["schedule"]:
        match = DAILY_CRON.fullmatch(entry["cron"])
        assert match, f"Expected a plain daily cron, got {entry['cron']!r}"
        times.append(_minutes_of_day(match[1], match[2]))
    assert times, "The clean-days workflow needs at least one schedule"
    return times


def _timer_times(timer: Path) -> list[int]:
    times = []
    for line in timer.read_text(encoding="utf-8").splitlines():
        if line.startswith("OnCalendar="):
            match = ON_CALENDAR.fullmatch(line)
            assert match, f"Expected a daily UTC calendar for {line!r}"
            times.append(_minutes_of_day(match[2], match[1]))
    assert times, f"{timer.name} needs at least one OnCalendar time"
    return times


def test_cleaning_stays_outside_the_no_merge_window() -> None:
    for cleaning in [*_cleaning_times(), *_timer_times(CLEAN_TIMER)]:
        assert not WINDOW_START <= cleaning <= WINDOW_END, (
            f"Cleaning at {cleaning // 60:02d}:{cleaning % 60:02d} UTC falls inside "
            f"the 05:55 to 08:30 UTC window"
        )


def test_every_cleaning_has_a_later_copy_before_the_next_days_first_cleaning() -> None:
    cleanings = [*_cleaning_times(), *_timer_times(CLEAN_TIMER)]
    copies = _timer_times(TIMER)
    deadline = min(cleanings) + 24 * 60
    for cleaning in sorted(cleanings):
        assert any(
            cleaning < copy < deadline or cleaning < copy + 24 * 60 < deadline
            for copy in copies
        ), (
            f"No VM copy lands after the {cleaning // 60:02d}:{cleaning % 60:02d} UTC "
            "cleaning before the next day's first cleaning"
        )


def _find_bash() -> str:
    if sys.platform == "win32":
        git = shutil.which("git")
        if git:
            root = Path(git).resolve().parents[1]
            for candidate in (root / "bin" / "bash.exe", root / "usr" / "bin" / "bash.exe"):
                if candidate.is_file():
                    return str(candidate)
    bash = shutil.which("bash")
    assert bash, "bash executable not found"
    return bash


def test_clean_days_checks_out_only_the_released_backend_sha() -> None:
    source = WORKFLOW.read_text(encoding="utf-8")
    for forbidden in (
        "refs/heads/main",
        "github.sha",
        "github.ref",
        "GITHUB_SHA",
        "GITHUB_REF",
        "github.event.before",
        "github.event.after",
    ):
        assert forbidden not in source, f"clean-days.yml must not reference {forbidden}"

    document = yaml.safe_load(source)
    jobs = document["jobs"]
    assert set(jobs) == {"plan", "clean"}
    assert jobs["plan"]["outputs"]["release_sha"] == "${{ steps.release.outputs.sha }}"

    for job_name, job in jobs.items():
        steps = job["steps"]
        validate = steps[0]
        checkout = steps[1]
        assert validate["name"] == "Validate released back-end commit", job_name
        assert validate["working-directory"] == "${{ github.workspace }}", job_name
        assert "if" not in validate and "continue-on-error" not in validate, job_name
        assert validate["env"]["BACKEND_RELEASE_SHA"] == "${{ vars.BACKEND_RELEASE_SHA }}"
        if job_name == "clean":
            assert (
                validate["env"]["PLANNED_RELEASE_SHA"]
                == "${{ needs.plan.outputs.release_sha }}"
            )
        checkouts = [
            step for step in steps if str(step.get("uses", "")).startswith("actions/checkout@")
        ]
        assert checkouts == [checkout], f"{job_name} must have exactly one checkout step"
        assert checkout.get("with") == {"ref": "${{ vars.BACKEND_RELEASE_SHA }}"}

    release_script = UPDATE_LIVE.read_text(encoding="utf-8")
    assert "gh variable set BACKEND_RELEASE_SHA -R yesid-dev/transit --body" in release_script


def test_clean_days_release_sha_guard_fails_closed(tmp_path: Path) -> None:
    document = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    plan_guard = document["jobs"]["plan"]["steps"][0]["run"]
    clean_guard = document["jobs"]["clean"]["steps"][0]["run"]
    bash = _find_bash()
    valid_sha = "0123456789abcdef0123456789abcdef01234567"
    other_sha = "fedcba9876543210fedcba9876543210fedcba98"
    invalid_values = (
        "",
        "main",
        "HEAD",
        "refs/heads/main",
        "a" * 7,
        "a" * 39,
        "a" * 41,
        "A" * 40,
        "g" * 40,
        f" {valid_sha}",
        f"{valid_sha} ",
        f"{valid_sha}\n",
        f"{valid_sha}\nx",
        "--help",
    )

    for index, bad in enumerate(invalid_values):
        out_file = tmp_path / f"plan-bad-{index}.out"
        out_file.write_text("", encoding="utf-8")
        result = subprocess.run(
            [bash, "-eo", "pipefail", "-c", plan_guard],
            env={
                **os.environ,
                "BACKEND_RELEASE_SHA": bad,
                "GITHUB_OUTPUT": str(out_file),
            },
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode != 0, f"plan guard accepted {bad!r}"
        assert "BACKEND_RELEASE_SHA" in result.stderr
        assert out_file.read_text(encoding="utf-8") == ""

        clean_result = subprocess.run(
            [bash, "-eo", "pipefail", "-c", clean_guard],
            env={
                **os.environ,
                "BACKEND_RELEASE_SHA": bad,
                "PLANNED_RELEASE_SHA": valid_sha,
            },
            capture_output=True,
            text=True,
            check=False,
        )
        assert clean_result.returncode != 0, f"clean guard accepted {bad!r}"
        assert "BACKEND_RELEASE_SHA" in clean_result.stderr

    good_out = tmp_path / "plan-good.out"
    good_out.write_text("", encoding="utf-8")
    good_plan = subprocess.run(
        [bash, "-eo", "pipefail", "-c", plan_guard],
        env={
            **os.environ,
            "BACKEND_RELEASE_SHA": valid_sha,
            "GITHUB_OUTPUT": str(good_out),
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert good_plan.returncode == 0, good_plan.stderr
    assert good_out.read_text(encoding="utf-8") == f"sha={valid_sha}\n"

    drift_clean = subprocess.run(
        [bash, "-eo", "pipefail", "-c", clean_guard],
        env={
            **os.environ,
            "BACKEND_RELEASE_SHA": other_sha,
            "PLANNED_RELEASE_SHA": valid_sha,
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert drift_clean.returncode != 0
    assert "changed during the workflow run" in drift_clean.stderr

    good_clean = subprocess.run(
        [bash, "-eo", "pipefail", "-c", clean_guard],
        env={
            **os.environ,
            "BACKEND_RELEASE_SHA": valid_sha,
            "PLANNED_RELEASE_SHA": valid_sha,
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert good_clean.returncode == 0, good_clean.stderr


def test_private_cities_publish_nothing_but_an_exit_status() -> None:
    document = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    clean = document["jobs"]["clean"]
    assert "'private city'" in clean["name"] and "matrix.private" in clean["name"]
    validate, step = [step for step in clean["steps"] if "run" in step]
    assert validate["name"] == "Validate released back-end commit"
    rendered_validate = yaml.safe_dump(validate)
    assert "matrix" not in rendered_validate and "CLEAN_" not in rendered_validate
    assert step["env"]["CLEAN_PRIVATE"] == "${{ matrix.private }}"
    script = step["run"]
    private, public = script.split('if [[ "$CLEAN_PRIVATE" == "true" ]]; then', 1)[1].split(
        "else", 1
    )
    assert "exec > /dev/null 2>&1" in private
    assert "GITHUB_STEP_SUMMARY" not in private
    assert "--summary" in public.split("fi", 1)[0]
    assert script.count("GITHUB_STEP_SUMMARY") == 1
    assert "upload-artifact" not in WORKFLOW.read_text(encoding="utf-8")


def test_cleaning_and_sync_timers_catch_up_after_a_vm_restart() -> None:
    for timer in (CLEAN_TIMER, TIMER):
        assert re.search(r"^Persistent=true$", timer.read_text(encoding="utf-8"), re.MULTILINE)


def test_each_vm_slot_has_a_backup_before_the_next_vm_slot() -> None:
    vm = sorted(_timer_times(CLEAN_TIMER))
    backup = sorted(_cleaning_times())
    assert len(backup) == len(vm)
    for primary, fallback, next_primary in zip(vm, backup, [*vm[1:], vm[0] + 1440], strict=True):
        assert primary < fallback < next_primary


def test_timers_have_staggering_jitter_outside_no_merge_window() -> None:
    delay_pattern = re.compile(r"^RandomizedDelaySec=(\d+)min$", re.MULTILINE)
    for timer in (CLEAN_TIMER, TIMER):
        text = timer.read_text(encoding="utf-8")
        match = delay_pattern.search(text)
        assert match, f"{timer.name} must define RandomizedDelaySec=<N>min"
        delay_minutes = int(match.group(1))
        assert 1 <= delay_minutes <= 15
        for slot in _timer_times(timer):
            jittered = slot + delay_minutes
            assert not WINDOW_START <= jittered <= WINDOW_END, (
                f"{timer.name} slot {slot // 60:02d}:{slot % 60:02d} + {delay_minutes}m "
                "reaches the 05:55 to 08:30 UTC window"
            )


def test_clean_and_stretch_services_protect_live_and_engine_workloads() -> None:
    ops = REPO_ROOT / "apps" / "db" / "ops" / "linux"
    clean_unit = (ops / "transit-clean-days.service").read_text(encoding="utf-8")
    stretch_unit = (ops / "transit-stretch-days.service").read_text(encoding="utf-8")
    for line in (
        "OnSuccess=transit-engine-sync.service transit-stretch-days.service",
        "OnFailure=transit-engine-sync.service transit-stretch-days.service",
        "TimeoutStartSec=8h",
        "OOMPolicy=continue",
        "OOMScoreAdjust=500",
        "MemoryAccounting=yes",
        "MemoryMax=10G",
        "Nice=15",
        "CPUWeight=10",
        "CPUQuota=150%",
        "IOWeight=10",
    ):
        assert line in clean_unit
    for line in (
        "TimeoutStartSec=8h",
        "OOMPolicy=continue",
        "OOMScoreAdjust=500",
        "MemoryAccounting=yes",
        "MemoryMax=4G",
        "Nice=19",
        "CPUWeight=5",
        "CPUQuota=100%",
        "IOWeight=5",
    ):
        assert line in stretch_unit
    # Type=oneshot ignores RuntimeMaxSec; MemoryHigh throttles batch heaps into hangs.
    for unit in (clean_unit, stretch_unit):
        assert "RuntimeMaxSec=" not in unit
        assert "MemoryHigh=" not in unit
    # Live and capture workers stay at default OOM score (0): small caps keep them far below +500.
    for worker_name in ("transit-live@.service", "transit-capture@.service"):
        worker_unit = (ops / worker_name).read_text(encoding="utf-8")
        assert "OOMScoreAdjust=" not in worker_unit
