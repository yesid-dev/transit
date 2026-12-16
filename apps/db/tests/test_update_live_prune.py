from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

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


def _run_prune(
    tmp_path: Path,
    setup_bash: str,
    *,
    unit_states: dict[str, str] | None = None,
    rm_fail_name: str | None = None,
) -> tuple[subprocess.CompletedProcess[str], list[str]]:
    script_text = SCRIPT.read_text(encoding="utf-8")
    prune_fn = _extract_function(script_text, "prune_releases")
    states = unit_states or {}
    case_lines = "\n".join(
        f'    {unit}) printf "%s\\n" "{state}"; exit {0 if state == "active" else 3} ;;'
        for unit, state in states.items()
    )
    systemctl_stub = (
        "#!/usr/bin/env bash\n"
        'if [[ ${1:-} == "is-active" ]]; then\n'
        '  case "${2:-}" in\n'
        f"{case_lines}\n"
        '    *) printf "inactive\\n"; exit 3 ;;\n'
        "  esac\n"
        "fi\n"
        "exit 0\n"
    )
    rm_wrapper = ""
    if rm_fail_name is not None:
        rm_wrapper = (
            "real_rm=$(command -v rm)\n"
            'cat >"$bin_dir/rm" <<EOF\n'
            "#!/usr/bin/env bash\n"
            'for arg in "\\$@"; do\n'
            f'  if [[ \\$arg == *"/{rm_fail_name}" ]]; then\n'
            "    exit 1\n"
            "  fi\n"
            "done\n"
            'exec "$real_rm" "\\$@"\n'
            "EOF\n"
            'chmod +x "$bin_dir/rm"\n'
        )
    harness = (
        "set -euo pipefail\n"
        'if command -v cygpath >/dev/null 2>&1; then\n'
        '  work=$(cygpath -u "$WORK_DIR")\n'
        "else\n"
        '  work=$WORK_DIR\n'
        "fi\n"
        'bin_dir="$work/bin"\n'
        'mkdir -p "$bin_dir"\n'
        'cat >"$bin_dir/systemctl" <<\'EOF\'\n'
        f"{systemctl_stub}"
        "EOF\n"
        'chmod +x "$bin_dir/systemctl"\n'
        f"{rm_wrapper}"
        'export PATH="$bin_dir:$PATH"\n'
        'root="$work/root"\n'
        'current="$root/current"\n'
        'mkdir -p "$root/releases"\n'
        'previous=""\n'
        'release=""\n'
        f"{setup_bash}\n"
        f"{prune_fn}\n"
        "prune_releases\n"
        "shopt -s nullglob\n"
        'for item in "$root/releases"/*; do\n'
        '  printf "REMAINING:%s\\n" "${item##*/}"\n'
        "done | LC_ALL=C sort\n"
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
    remaining = [
        line.removeprefix("REMAINING:")
        for line in result.stdout.splitlines()
        if line.startswith("REMAINING:")
    ]
    return result, remaining


def test_update_live_script_passes_bash_syntax_check() -> None:
    result = subprocess.run(
        [_find_bash(), "-n", str(SCRIPT)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr


def test_update_live_prunes_only_after_verified_switch_and_never_in_cleanup() -> None:
    text = SCRIPT.read_text(encoding="utf-8")
    cleanup_fn = _extract_function(text, "cleanup")
    assert "prune_releases" not in cleanup_fn
    assert 'if (( result == 0 )); then rm -rf -- "$unit_backup"; return; fi' in cleanup_fn

    playback_pos = text.index("-m transit_ops.live.playback")
    switch_done_pos = text.index("switch_attempted=false", playback_pos)
    units_done_pos = text.index("systemctl daemon-reload", switch_done_pos)
    prune_call_pos = text.index("prune_releases ||", units_done_pos)
    assert playback_pos < switch_done_pos < units_done_pos < prune_call_pos


def test_update_live_cleanup_removes_unit_backup_on_zero_exit(tmp_path: Path) -> None:
    text = SCRIPT.read_text(encoding="utf-8")
    cleanup_fn = _extract_function(text, "cleanup")
    harness = (
        "set -euo pipefail\n"
        'if command -v cygpath >/dev/null 2>&1; then\n'
        '  work=$(cygpath -u "$WORK_DIR")\n'
        "else\n"
        '  work=$WORK_DIR\n'
        "fi\n"
        'unit_backup="$work/unit_backup"\n'
        'mkdir -p "$unit_backup"\n'
        'printf "backup\\n" >"$unit_backup/transit-live@.service"\n'
        "switch_attempted=false\n"
        'previous=""\n'
        'release=""\n'
        'next=""\n'
        f"{cleanup_fn}\n"
        "trap cleanup EXIT\n"
        "exit 0\n"
    )
    result = subprocess.run(
        [_find_bash(), "-c", harness],
        env={**os.environ, "WORK_DIR": str(tmp_path)},
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert not (tmp_path / "unit_backup").exists()


def test_host_hygiene_dropins_set_bounded_journald_and_transit_tmpfiles() -> None:
    ops_dir = SCRIPT.parent
    journald = (ops_dir / "journald-transit.conf").read_text(encoding="utf-8")
    assert "/etc/systemd/journald.conf.d/transit.conf" in journald
    for line in (
        "[Journal]",
        "SystemMaxUse=1G",
        "SystemKeepFree=4G",
        "MaxRetentionSec=30day",
    ):
        assert line in journald.splitlines()

    tmpfiles = (ops_dir / "tmpfiles-transit.conf").read_text(encoding="utf-8")
    assert "/etc/tmpfiles.d/transit.conf" in tmpfiles
    assert "e /tmp/transit-* - - - 3d" in tmpfiles.splitlines()


def test_update_live_prune_keeps_three_newest_releases(tmp_path: Path) -> None:
    setup = """
for i in 1 2 3 4 5; do
  mkdir "$root/releases/commit000${i}.aaaaaa"
  touch -d "2026-01-0${i} 00:00:00 UTC" "$root/releases/commit000${i}.aaaaaa"
done
previous="$root/releases/commit0004.aaaaaa"
release="$root/releases/commit0005.aaaaaa"
ln -sfn -- "$release" "$current"
"""
    result, remaining = _run_prune(tmp_path, setup)
    assert result.returncode == 0, result.stderr
    assert remaining == [
        "commit0003.aaaaaa",
        "commit0004.aaaaaa",
        "commit0005.aaaaaa",
    ]


def test_update_live_prune_protects_older_previous_release_after_rollback(tmp_path: Path) -> None:
    setup = """
for i in 1 2 3 4 5; do
  mkdir "$root/releases/commit000${i}.bbbbbb"
  touch -d "2026-01-0${i} 00:00:00 UTC" "$root/releases/commit000${i}.bbbbbb"
done
previous="$root/releases/commit0001.bbbbbb"
release="$root/releases/commit0005.bbbbbb"
ln -sfn -- "$release" "$current"
"""
    result, remaining = _run_prune(tmp_path, setup)
    assert result.returncode == 0, result.stderr
    assert remaining == [
        "commit0001.bbbbbb",
        "commit0004.bbbbbb",
        "commit0005.bbbbbb",
    ]


def test_update_live_prune_handles_empty_previous_and_protects_current_target(
    tmp_path: Path,
) -> None:
    setup = """
for i in 1 2 3 4 5; do
  mkdir "$root/releases/commit000${i}.cccccc"
  touch -d "2026-01-0${i} 00:00:00 UTC" "$root/releases/commit000${i}.cccccc"
done
previous=""
release="$root/releases/commit0005.cccccc"
ln -sfn -- "$root/releases/commit0001.cccccc" "$current"
"""
    result, remaining = _run_prune(tmp_path, setup)
    assert result.returncode == 0, result.stderr
    assert remaining == [
        "commit0001.cccccc",
        "commit0004.cccccc",
        "commit0005.cccccc",
    ]


def test_update_live_prune_ignores_symlinks_files_and_non_release_dirs(tmp_path: Path) -> None:
    setup = """
for i in 1 2 3 4; do
  mkdir "$root/releases/commit000${i}.dddddd"
  touch -d "2026-01-0${i} 00:00:00 UTC" "$root/releases/commit000${i}.dddddd"
done
mkdir "$root/releases/manual"
printf 'keep\\n' >"$root/releases/notes.txt"
ln -sfn -- "$root/releases/commit0004.dddddd" "$root/releases/alias.symlink"
previous="$root/releases/commit0003.dddddd"
release="$root/releases/commit0004.dddddd"
ln -sfn -- "$release" "$current"
"""
    result, remaining = _run_prune(tmp_path, setup)
    assert result.returncode == 0, result.stderr
    assert remaining == [
        "alias.symlink",
        "commit0002.dddddd",
        "commit0003.dddddd",
        "commit0004.dddddd",
        "manual",
        "notes.txt",
    ]


@pytest.mark.parametrize(
    ("unit", "state"),
    [
        ("transit-clean-days.service", "activating"),
        ("transit-clean-days.service", "active"),
        ("transit-clean-days.service", "deactivating"),
        ("transit-clean-days.service", "unknown"),
        ("transit-stretch-days.service", "activating"),
        ("transit-stretch-days.service", "active"),
        ("transit-raw-archive.service", "active"),
    ],
)
def test_update_live_prune_skips_while_clean_or_stretch_units_run(
    tmp_path: Path, unit: str, state: str
) -> None:
    setup = """
for i in 1 2 3 4; do
  mkdir "$root/releases/commit000${i}.eeeeee"
  touch -d "2026-01-0${i} 00:00:00 UTC" "$root/releases/commit000${i}.eeeeee"
done
previous="$root/releases/commit0003.eeeeee"
release="$root/releases/commit0004.eeeeee"
ln -sfn -- "$release" "$current"
"""
    result, remaining = _run_prune(tmp_path, setup, unit_states={unit: state})
    assert result.returncode == 0, result.stderr
    assert f"Skipping release pruning while {unit} is {state}" in result.stderr
    assert remaining == [
        "commit0001.eeeeee",
        "commit0002.eeeeee",
        "commit0003.eeeeee",
        "commit0004.eeeeee",
    ]


def test_update_live_prune_runs_when_clean_and_stretch_units_are_inactive_or_failed(
    tmp_path: Path,
) -> None:
    setup = """
for i in 1 2 3 4; do
  mkdir "$root/releases/commit000${i}.ffffff"
  touch -d "2026-01-0${i} 00:00:00 UTC" "$root/releases/commit000${i}.ffffff"
done
previous="$root/releases/commit0003.ffffff"
release="$root/releases/commit0004.ffffff"
ln -sfn -- "$release" "$current"
"""
    result, remaining = _run_prune(
        tmp_path,
        setup,
        unit_states={
            "transit-clean-days.service": "failed",
            "transit-stretch-days.service": "inactive",
        },
    )
    assert result.returncode == 0, result.stderr
    assert remaining == [
        "commit0002.ffffff",
        "commit0003.ffffff",
        "commit0004.ffffff",
    ]


def test_update_live_prune_fails_closed_if_current_is_broken(tmp_path: Path) -> None:
    setup = """
for i in 1 2 3 4; do
  mkdir "$root/releases/commit000${i}.gggggg"
  touch -d "2026-01-0${i} 00:00:00 UTC" "$root/releases/commit000${i}.gggggg"
done
release="$root/releases/commit0004.gggggg"
ln -sfn -- "$root/releases/missing.000000" "$current"
"""
    result, remaining = _run_prune(tmp_path, setup)
    assert result.returncode == 0, result.stderr
    assert "Skipping release pruning" in result.stderr
    assert len(remaining) == 4


def test_update_live_prune_warns_and_continues_if_one_removal_fails(tmp_path: Path) -> None:
    setup = """
for i in 1 2 3 4 5; do
  mkdir "$root/releases/commit000${i}.hhhhhh"
  touch -d "2026-01-0${i} 00:00:00 UTC" "$root/releases/commit000${i}.hhhhhh"
done
previous="$root/releases/commit0004.hhhhhh"
release="$root/releases/commit0005.hhhhhh"
ln -sfn -- "$release" "$current"
"""
    result, remaining = _run_prune(tmp_path, setup, rm_fail_name="commit0002.hhhhhh")
    assert result.returncode == 0, result.stderr
    assert "Warning: could not remove old release" in result.stderr
    assert remaining == [
        "commit0002.hhhhhh",
        "commit0003.hhhhhh",
        "commit0004.hhhhhh",
        "commit0005.hhhhhh",
    ]


CAPTURE_SCRIPT = Path(__file__).parents[1] / "ops" / "linux" / "update-capture.sh"


def _run_capture_prune(
    tmp_path: Path,
    setup_bash: str,
    *,
    cities: tuple[str, ...] = ("stm", "octranspo"),
    unit_states: dict[str, str] | None = None,
) -> tuple[subprocess.CompletedProcess[str], list[str]]:
    script_text = CAPTURE_SCRIPT.read_text(encoding="utf-8")
    prune_fn = _extract_function(script_text, "prune_releases")
    states = unit_states or {}
    case_lines = "\n".join(
        f'    {unit}) printf "%s\\n" "{state}"; exit {0 if state == "active" else 3} ;;'
        for unit, state in states.items()
    )
    systemctl_stub = (
        "#!/usr/bin/env bash\n"
        'if [[ ${1:-} == "is-active" ]]; then\n'
        '  case "${2:-}" in\n'
        f"{case_lines}\n"
        '    *) printf "inactive\\n"; exit 3 ;;\n'
        "  esac\n"
        "fi\n"
        "exit 0\n"
    )
    cities_literal = " ".join(cities)
    harness = (
        "set -euo pipefail\n"
        'if command -v cygpath >/dev/null 2>&1; then\n'
        '  work=$(cygpath -u "$WORK_DIR")\n'
        "else\n"
        '  work=$WORK_DIR\n'
        "fi\n"
        'bin_dir="$work/bin"\n'
        'mkdir -p "$bin_dir"\n'
        'cat >"$bin_dir/systemctl" <<\'EOF\'\n'
        f"{systemctl_stub}"
        "EOF\n"
        'chmod +x "$bin_dir/systemctl"\n'
        'export PATH="$bin_dir:$PATH"\n'
        'root="$work/root"\n'
        'current="$root/current"\n'
        'mkdir -p "$root/releases"\n'
        'previous=""\n'
        'release=""\n'
        f"cities=({cities_literal})\n"
        f"{setup_bash}\n"
        f"{prune_fn}\n"
        "prune_releases\n"
        "shopt -s nullglob\n"
        'for item in "$root/releases"/*; do\n'
        '  printf "REMAINING:%s\\n" "${item##*/}"\n'
        "done | LC_ALL=C sort\n"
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
    remaining = [
        line.removeprefix("REMAINING:")
        for line in result.stdout.splitlines()
        if line.startswith("REMAINING:")
    ]
    return result, remaining


def test_update_capture_script_passes_bash_syntax_and_prune_placement() -> None:
    result = subprocess.run(
        [_find_bash(), "-n", str(CAPTURE_SCRIPT)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    text = CAPTURE_SCRIPT.read_text(encoding="utf-8")
    assert "prune_releases" not in _extract_function(text, "cleanup")
    switch_done = text.index("switch_attempted=false")
    prune_call = text.index("prune_releases ||", switch_done)
    assert switch_done < prune_call


def test_update_capture_prune_keeps_three_newest_and_skips_active_schedule_unit(
    tmp_path: Path,
) -> None:
    setup = """
for i in 1 2 3 4 5; do
  mkdir "$root/releases/commit000${i}.aaaaaa"
  touch -d "2026-01-0${i} 00:00:00 UTC" "$root/releases/commit000${i}.aaaaaa"
done
previous="$root/releases/commit0004.aaaaaa"
release="$root/releases/commit0005.aaaaaa"
ln -sfn -- "$release" "$current"
"""
    active_result, active_remaining = _run_capture_prune(
        tmp_path / "active",
        setup,
        unit_states={"transit-schedule-capture@octranspo.service": "active"},
    )
    assert active_result.returncode == 0, active_result.stderr
    expected_skip = (
        "Skipping release pruning while transit-schedule-capture@octranspo.service is active"
    )
    assert expected_skip in active_result.stderr
    assert len(active_remaining) == 5

    idle_result, idle_remaining = _run_capture_prune(tmp_path / "idle", setup)
    assert idle_result.returncode == 0, idle_result.stderr
    assert idle_remaining == [
        "commit0003.aaaaaa",
        "commit0004.aaaaaa",
        "commit0005.aaaaaa",
    ]
