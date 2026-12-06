from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

from transit_ops.live.playback import NO_CAPTURES_EXIT_CODE

SCRIPT = Path(__file__).parents[1] / "ops" / "linux" / "update-live.sh"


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


def _extract_function(text: str, name: str) -> str:
    pattern = re.compile(rf"(?ms)^{re.escape(name)}\(\) \{{.*?^\}}")
    match = pattern.search(text)
    assert match, f"function {name}() not found in {SCRIPT}"
    return match.group(0)


def _extract_release_switch_block(text: str) -> str:
    start = text.index('run_live_checks "$@"')
    end = text.index('rm -rf -- "$unit_backup"', start) + len('rm -rf -- "$unit_backup"')
    return text[start:end]


def _run_release_flow(
    tmp_path: Path,
    city_statuses: dict[str, int],
    *,
    running_cities: tuple[str, ...] | None = None,
) -> tuple[subprocess.CompletedProcess[str], list[str], list[str], str]:
    script_text = SCRIPT.read_text(encoding="utf-8")
    code_match = re.search(r"^no_capture_exit_code=(\d+)$", script_text, re.MULTILINE)
    assert code_match, "no_capture_exit_code not defined in update-live.sh"
    no_capture_decl = code_match.group(0)

    functions = "\n\n".join(
        _extract_function(script_text, name)
        for name in (
            "activate",
            "install_live_units",
            "restore_live_units",
            "run_live_checks",
            "cleanup",
        )
    )
    release_block = _extract_release_switch_block(script_text)

    status_cases = "\n".join(
        f"    {city}) exit {status} ;;" for city, status in city_statuses.items()
    )
    systemd_run_stub = (
        "#!/usr/bin/env bash\n"
        'city=""\n'
        'prev=""\n'
        'for arg in "$@"; do\n'
        '  if [[ $prev == "transit_ops.live.playback" ]]; then\n'
        '    city="$arg"\n'
        "    break\n"
        "  fi\n"
        '  prev="$arg"\n'
        "done\n"
        'printf "%s\\n" "$city" >>"$WORK_UNIX/checked.log"\n'
        'case "$city" in\n'
        f"{status_cases}\n"
        "  *) exit 99 ;;\n"
        "esac\n"
    )
    systemctl_stub = (
        "#!/usr/bin/env bash\n"
        'if [[ ${1:-} == "restart" ]]; then\n'
        "  shift\n"
        '  for unit in "$@"; do\n'
        '    printf "%s\\n" "$unit" >>"$WORK_UNIX/restarted.log"\n'
        "  done\n"
        "fi\n"
        "exit 0\n"
    )
    python_stub = "#!/usr/bin/env bash\nexit 0\n"

    cities = tuple(city_statuses.keys())
    active_cities = cities if running_cities is None else running_cities
    running_literal = " ".join(f"transit-live@{city}.service" for city in active_cities)
    args_literal = " ".join(cities)

    harness = (
        "set -euo pipefail\n"
        "if command -v cygpath >/dev/null 2>&1; then\n"
        '  work=$(cygpath -u "$WORK_DIR")\n'
        "else\n"
        '  work=$WORK_DIR\n'
        "fi\n"
        'export WORK_UNIX="$work"\n'
        'bin_dir="$work/bin"\n'
        'mkdir -p "$bin_dir"\n'
        'cat >"$bin_dir/systemd-run" <<\'EOF\'\n'
        f"{systemd_run_stub}"
        "EOF\n"
        'chmod +x "$bin_dir/systemd-run"\n'
        'cat >"$bin_dir/systemctl" <<\'EOF\'\n'
        f"{systemctl_stub}"
        "EOF\n"
        'chmod +x "$bin_dir/systemctl"\n'
        'export PATH="$bin_dir:$PATH"\n'
        'root="$work/root"\n'
        'current="$root/current"\n'
        'unit_dir="$work/units"\n'
        'unit_backup="$work/unit_backup"\n'
        'mkdir -p "$root/releases/old.000000" "$root/releases/new.111111/apps/db/.venv/bin" '
        '"$root/releases/new.111111/apps/db/ops/linux" "$unit_dir" "$unit_backup"\n'
        'cat >"$root/releases/new.111111/apps/db/.venv/bin/python" <<\'EOF\'\n'
        f"{python_stub}"
        "EOF\n"
        'chmod +x "$root/releases/new.111111/apps/db/.venv/bin/python"\n'
        'ops_dir="$root/releases/new.111111/apps/db/ops/linux"\n'
        'printf "unit-live\\n" >"$ops_dir/transit-live@.service"\n'
        'printf "unit-origin\\n" >"$ops_dir/transit-live-origin.service"\n'
        'previous="$root/releases/old.000000"\n'
        'release="$root/releases/new.111111"\n'
        'next="$root/.current.new.111111"\n'
        'commit="deadbeef"\n'
        'ln -sfn -- "$previous" "$current"\n'
        'live_units=(transit-live@.service transit-live-origin.service)\n'
        f"{no_capture_decl}\n"
        'units_installed=false\n'
        'switch_attempted=false\n'
        'no_capture_cities=()\n'
        f"running=({running_literal})\n"
        'origin_was_active=false\n'
        'provision_public_dir() { :; }\n'
        f"{functions}\n"
        'trap cleanup EXIT\n'
        f"set -- {args_literal}\n"
        f"{release_block}\n"
    )

    env = {**os.environ, "WORK_DIR": str(tmp_path)}
    if sys.platform == "win32":
        env["MSYS"] = "winsymlinks:native"
    result = subprocess.run(
        [_find_bash(), "-c", harness],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    checked_log = tmp_path / "checked.log"
    checked = checked_log.read_text(encoding="utf-8").splitlines() if checked_log.exists() else []
    restarted_log = tmp_path / "restarted.log"
    restarted = (
        restarted_log.read_text(encoding="utf-8").splitlines() if restarted_log.exists() else []
    )
    current_link = tmp_path / "root" / "current"
    target_name = current_link.resolve().name if current_link.exists() else ""
    return result, checked, restarted, target_name


def test_update_live_no_capture_exit_code_matches_playback_and_keeps_strict_mode() -> None:
    text = SCRIPT.read_text(encoding="utf-8")
    assert f"no_capture_exit_code={NO_CAPTURES_EXIT_CODE}" in text
    assert "set -euo pipefail" in text
    assert "set +e" not in text


def test_update_live_switches_when_all_city_checks_pass(tmp_path: Path) -> None:
    result, checked, restarted, current_target = _run_release_flow(
        tmp_path, {"alpha": 0, "beta": 0, "gamma": 0}
    )
    assert result.returncode == 0, result.stderr
    assert checked == ["alpha", "beta", "gamma"]
    assert "Live check summary: 3 passed; no capture: none; failed: none" in result.stdout
    assert "Released without a passing check" not in result.stdout
    assert current_target == "new.111111"
    assert restarted == [
        "transit-live@alpha.service",
        "transit-live@beta.service",
        "transit-live@gamma.service",
    ]


def test_update_live_proceeds_when_one_city_has_no_capture_and_restarts_it(tmp_path: Path) -> None:
    result, checked, restarted, current_target = _run_release_flow(
        tmp_path, {"alpha": 0, "beta": NO_CAPTURES_EXIT_CODE, "gamma": 0}
    )
    assert result.returncode == 0, result.stderr
    assert checked == ["alpha", "beta", "gamma"]
    assert "Live check summary: 2 passed; no capture: beta; failed: none" in result.stdout
    assert (
        "Released without a passing check (no agency capture at release time): beta"
        in result.stdout
    )
    assert current_target == "new.111111"
    assert restarted == [
        "transit-live@alpha.service",
        "transit-live@beta.service",
        "transit-live@gamma.service",
    ]


def test_update_live_checks_every_city_and_aborts_on_general_failure(tmp_path: Path) -> None:
    result, checked, restarted, current_target = _run_release_flow(
        tmp_path, {"alpha": 1, "beta": 0, "gamma": NO_CAPTURES_EXIT_CODE}
    )
    assert result.returncode != 0
    assert checked == ["alpha", "beta", "gamma"]
    assert "Live check summary: 1 passed; no capture: gamma; failed: alpha" in result.stdout
    assert "Aborting live release: check failed for alpha" in result.stderr
    assert "Released without a passing check" not in result.stdout
    assert current_target == "old.000000"
    assert restarted == []


def test_update_live_treats_timeout_or_signal_status_as_failure(tmp_path: Path) -> None:
    result, checked, restarted, current_target = _run_release_flow(
        tmp_path, {"alpha": 0, "beta": 143}
    )
    assert result.returncode != 0
    assert checked == ["alpha", "beta"]
    assert "Live check summary: 1 passed; no capture: none; failed: beta" in result.stdout
    assert "Aborting live release: check failed for beta" in result.stderr
    assert current_target == "old.000000"
    assert restarted == []


def test_update_live_aborts_when_every_city_has_no_capture(tmp_path: Path) -> None:
    result, checked, restarted, current_target = _run_release_flow(
        tmp_path, {"alpha": NO_CAPTURES_EXIT_CODE, "beta": NO_CAPTURES_EXIT_CODE}
    )
    assert result.returncode != 0
    assert checked == ["alpha", "beta"]
    assert "Live check summary: 0 passed; no capture: alpha beta; failed: none" in result.stdout
    assert "every listed city had no usable capture" in result.stderr
    assert current_target == "old.000000"
    assert restarted == []
