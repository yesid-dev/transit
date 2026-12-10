from __future__ import annotations

import os
import shutil
import stat
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]
GH_SCRIPTS_DIR = REPO_ROOT / ".github" / "scripts"
ALERT_ISSUE = GH_SCRIPTS_DIR / "alert-issue.sh"


def _make_executable(path: Path, body: str) -> None:
    path.write_text(body, encoding="utf-8", newline="\n")
    path.chmod(path.stat().st_mode | stat.S_IXUSR)


def _stubbed_env(tmp_path: Path) -> tuple[dict[str, str], Path]:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(exist_ok=True)

    _make_executable(
        bin_dir / "gh",
        "#!/usr/bin/env bash\n"
        'if [[ -n "${COMMAND_LOG:-}" ]]; then\n'
        '  printf \'gh|%s\\n\' "$*" >> "$COMMAND_LOG"\n'
        "fi\n"
        'if [[ -n "${GH_FAIL_PATTERN:-}" && "$*" == *"${GH_FAIL_PATTERN}"* ]]; then\n'
        "  printf 'gh forced failure for %s\\n' \"$*\" >&2\n"
        "  exit 1\n"
        "fi\n"
        'if [[ "$1" == "issue" && "$2" == "list" && "$*" == *"--state closed"* ]]; then\n'
        "  printf '%s' \"${GH_CLOSED_LIST_OUTPUT:-}\"\n"
        "  exit 0\n"
        "fi\n"
        'if [[ "$1" == "issue" && "$2" == "list" ]]; then\n'
        "  printf '%s' \"${GH_ISSUE_LIST_OUTPUT:-}\"\n"
        "  exit 0\n"
        "fi\n"
        'if [[ "$1" == "issue" && "$2" == "create" ]]; then\n'
        '  echo "https://github.com/yesid-dev/transit/issues/456"\n'
        "  exit 0\n"
        "fi\n"
        "printf 'gh %s\\n' \"$*\"\n",
    )

    env = os.environ.copy()
    env["PATH"] = f"{bin_dir}{os.pathsep}{env['PATH']}"
    env["TEST_BIN_DIR"] = bin_dir.as_posix()
    return env, bin_dir


def _read_log(path: Path) -> list[str]:
    return [line for line in path.read_text(encoding="utf-8").splitlines() if line]


def _run(script: Path, args: list[str], env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    env = env.copy()
    if "COMMAND_LOG" in env:
        env["COMMAND_LOG"] = env["COMMAND_LOG"].replace("\\", "/")
    bash = shutil.which("bash")
    if os.name == "nt":
        # Windows' system bash launches WSL. Keep execution on the native host.
        git_bash = Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "Git/bin/bash.exe"
        bash = str(git_bash) if git_bash.is_file() else None
    if not bash:
        pytest.skip("native Bash is unavailable")
    bin_path = '$(cygpath -u "$TEST_BIN_DIR")' if os.name == "nt" else "$TEST_BIN_DIR"
    return subprocess.run(
        [
            bash,
            "-c",
            f'export PATH="{bin_path}:$PATH"; source "$@"',
            "alerting-test",
            script.as_posix(),
            *args,
        ],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


def test_alert_issue_fire_creates_labeled_issue_when_none_open(tmp_path) -> None:
    env, _bin = _stubbed_env(tmp_path)
    log = tmp_path / "cmd.log"
    log.write_text("", encoding="utf-8")
    env.update(
        COMMAND_LOG=str(log),
        GH_TOKEN="t",
        GH_REPO="yesid-dev/transit",
        GH_ISSUE_LIST_OUTPUT="",
    )

    result = _run(ALERT_ISSUE, ["fire", "freshness", "[alert] stm stale", "details"], env)

    assert result.returncode == 0, result.stderr
    lines = _read_log(log)
    create = [ln for ln in lines if ln.startswith("gh|issue create")]
    assert len(create) == 1
    assert "pipeline-alert" in create[0]
    assert "alert:freshness" in create[0]


@pytest.mark.parametrize("body", ["details", "", "details\nwith a second line"])
def test_alert_issue_notifies_owner_before_attempting_assignment(tmp_path, body) -> None:
    env, _bin = _stubbed_env(tmp_path)
    log = tmp_path / "cmd.log"
    log.write_text("", encoding="utf-8")
    env.update(
        COMMAND_LOG=str(log),
        GH_TOKEN="t",
        GH_REPO="yesid-dev/transit",
        GH_ISSUE_LIST_OUTPUT="",
    )

    result = _run(ALERT_ISSUE, ["fire", "freshness", "[alert] stale", body], env)

    assert result.returncode == 0, result.stderr
    lines = _read_log(log)
    create = next(line for line in lines if line.startswith("gh|issue create"))
    assert "--body @mgkdante" in create
    assert body in log.read_text(encoding="utf-8")
    assignment = next(line for line in lines if line.startswith("gh|issue edit"))
    assert "https://github.com/yesid-dev/transit/issues/456" in assignment
    assert "--add-assignee mgkdante" in assignment
    assert lines.index(create) < lines.index(assignment)
    assert "https://github.com/yesid-dev/transit/issues/456" in result.stdout


def test_alert_issue_assignment_failure_preserves_created_alert_and_mention(tmp_path) -> None:
    env, _bin = _stubbed_env(tmp_path)
    log = tmp_path / "cmd.log"
    log.write_text("", encoding="utf-8")
    env.update(
        COMMAND_LOG=str(log),
        GH_TOKEN="t",
        GH_REPO="yesid-dev/transit",
        GH_ISSUE_LIST_OUTPUT="",
        GH_FAIL_PATTERN="issue edit",
    )

    result = _run(ALERT_ISSUE, ["fire", "freshness", "[alert] stale", "details"], env)

    assert result.returncode == 0, result.stderr
    lines = _read_log(log)
    assert sum(line.startswith("gh|issue create") for line in lines) == 1
    assert "--body @mgkdante" in log.read_text(encoding="utf-8")
    assert "could not assign" in result.stderr
    assert "https://github.com/yesid-dev/transit/issues/456" in result.stdout
    assert not any(line.startswith("gh|issue close") for line in lines)


def test_alert_issue_fire_is_noop_when_issue_already_open(tmp_path) -> None:
    env, _bin = _stubbed_env(tmp_path)
    log = tmp_path / "cmd.log"
    log.write_text("", encoding="utf-8")
    env.update(
        COMMAND_LOG=str(log),
        GH_TOKEN="t",
        GH_REPO="yesid-dev/transit",
        GH_ISSUE_LIST_OUTPUT="123",
    )

    result = _run(ALERT_ISSUE, ["fire", "freshness", "[alert] stm stale", "details"], env)

    assert result.returncode == 0, result.stderr
    lines = _read_log(log)
    assert not any(ln.startswith("gh|issue create") for ln in lines)
    assert not any(ln.startswith("gh|issue edit") for ln in lines)


def test_alert_issue_resolve_comments_and_closes(tmp_path) -> None:
    env, _bin = _stubbed_env(tmp_path)
    log = tmp_path / "cmd.log"
    log.write_text("", encoding="utf-8")
    env.update(
        COMMAND_LOG=str(log),
        GH_TOKEN="t",
        GH_REPO="yesid-dev/transit",
        GH_ISSUE_LIST_OUTPUT="123",
    )

    result = _run(ALERT_ISSUE, ["resolve", "freshness", "recovered"], env)

    assert result.returncode == 0, result.stderr
    lines = _read_log(log)
    assert any(ln.startswith("gh|issue comment 123") for ln in lines)
    assert any(ln.startswith("gh|issue close 123") for ln in lines)


def test_alert_issue_resolve_noop_without_open_issue(tmp_path) -> None:
    env, _bin = _stubbed_env(tmp_path)
    log = tmp_path / "cmd.log"
    log.write_text("", encoding="utf-8")
    env.update(
        COMMAND_LOG=str(log),
        GH_TOKEN="t",
        GH_REPO="yesid-dev/transit",
        GH_ISSUE_LIST_OUTPUT="",
    )

    result = _run(ALERT_ISSUE, ["resolve", "freshness", "recovered"], env)

    assert result.returncode == 0, result.stderr
    lines = _read_log(log)
    assert not any(ln.startswith("gh|issue close") for ln in lines)
    assert not any(ln.startswith("gh|issue comment") for ln in lines)


def test_alert_issue_propagates_gh_failure(tmp_path) -> None:
    env, _bin = _stubbed_env(tmp_path)
    log = tmp_path / "cmd.log"
    log.write_text("", encoding="utf-8")
    env.update(
        COMMAND_LOG=str(log),
        GH_TOKEN="t",
        GH_REPO="yesid-dev/transit",
        GH_ISSUE_LIST_OUTPUT="",
        GH_FAIL_PATTERN="issue create",
    )

    result = _run(ALERT_ISSUE, ["fire", "freshness", "[alert] stm stale", "details"], env)

    assert result.returncode != 0
    assert not any(ln.startswith("gh|issue edit") for ln in _read_log(log))


def _closed_ago(seconds: int) -> str:
    return (datetime.now(UTC) - timedelta(seconds=seconds)).strftime("%Y-%m-%dT%H:%M:%SZ")


@pytest.mark.parametrize(
    ("closed", "opens"),
    [("", True), (_closed_ago(600), False), (_closed_ago(7200), True), ("not-a-date", True)],
)
def test_alert_issue_cooldown_holds_back_a_reopen_soon_after_a_close(
    tmp_path, closed: str, opens: bool
) -> None:
    env, _bin = _stubbed_env(tmp_path)
    log = tmp_path / "cmd.log"
    log.write_text("", encoding="utf-8")
    env.update(
        COMMAND_LOG=str(log),
        GH_TOKEN="t",
        GH_REPO="yesid-dev/transit",
        GH_ISSUE_LIST_OUTPUT="",
        GH_CLOSED_LIST_OUTPUT=closed,
    )

    result = _run(
        ALERT_ISSUE,
        ["--cooldown-seconds", "3600", "fire", "vm-disk-warn", "[alert] disk", "details"],
        env,
    )

    assert result.returncode == 0, result.stderr
    lines = _read_log(log)
    closed_query = [ln for ln in lines if ln.startswith("gh|issue list") and "--state closed" in ln]
    assert len(closed_query) == 1
    assert "--label alert:vm-disk-warn" in closed_query[0]
    assert "--limit 20" in closed_query[0] and "closedAt" in closed_query[0]
    assert any(ln.startswith("gh|issue create") for ln in lines) is opens
    if not opens:
        assert "inside its 3600s cooldown" in result.stdout


def test_alert_issue_without_cooldown_never_reads_closed_issues(tmp_path) -> None:
    env, _bin = _stubbed_env(tmp_path)
    log = tmp_path / "cmd.log"
    log.write_text("", encoding="utf-8")
    env.update(
        COMMAND_LOG=str(log),
        GH_TOKEN="t",
        GH_REPO="yesid-dev/transit",
        GH_ISSUE_LIST_OUTPUT="",
        GH_CLOSED_LIST_OUTPUT=_closed_ago(10),
    )

    result = _run(
        ALERT_ISSUE, ["--cooldown-seconds", "0", "fire", "vm-disk-critical", "t", "b"], env
    )

    assert result.returncode == 0, result.stderr
    lines = _read_log(log)
    assert not any("--state closed" in ln for ln in lines)
    assert sum(ln.startswith("gh|issue create") for ln in lines) == 1


    result = _run(
        ALERT_ISSUE,
        ["--cooldown-seconds", "08", "fire", "vm-disk-warn", "[alert] disk", "details"],
        env,
    )
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize("args", [["--cooldown-seconds", "soon"], ["--cooldown-seconds"], ["--x"]])
def test_alert_issue_rejects_a_bad_option(tmp_path, args: list[str]) -> None:
    env, _bin = _stubbed_env(tmp_path)
    env.update(GH_TOKEN="t", GH_REPO="yesid-dev/transit")

    result = _run(ALERT_ISSUE, [*args, "fire", "slug", "t", "b"], env)

    assert result.returncode == 2
