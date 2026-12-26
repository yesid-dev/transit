from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

SCRIPT = Path(__file__).parents[1] / "ops" / "linux" / "update-engine.sh"

ALL_ENGINE_UNITS = (
    "transit-engine.service",
    "transit-engine-sync.service",
    "transit-engine-sync.timer",
    "transit-engine-warm.service",
    "transit-engine-tunnel.service",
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


def _extract_function(text: str, name: str) -> str:
    pattern = re.compile(rf"(?ms)^{re.escape(name)}\(\) \{{.*?^\}}")
    match = pattern.search(text)
    assert match, f"function {name}() not found in {SCRIPT}"
    return match.group(0)


def _extract_engine_units_decl(text: str) -> str:
    match = re.search(r"(?ms)^engine_units=\(.*?^\)", text)
    assert match, f"engine_units array not found in {SCRIPT}"
    return match.group(0)


def _extract_activation_block(text: str) -> str:
    marker = "\nselect_installed_engine_units\n"
    start = text.index(marker) + 1
    end_marker = 'printf \'Installed Transit engine commit %s\\n\' "$commit"'
    end = text.index(end_marker, start) + len(end_marker)
    return text[start:end]


def _run_activation_flow(
    tmp_path: Path,
    *,
    installed_units: tuple[str, ...],
    release_units: tuple[str, ...] = ALL_ENGINE_UNITS,
    has_previous: bool = True,
    symlink_units: tuple[str, ...] = (),
    masked_units: tuple[str, ...] = (),
    verify_exit: int = 0,
    daemon_reload_fail_first: bool = False,
    restart_fail_first: bool = False,
    healthy_fail_after_switch: bool = False,
) -> tuple[subprocess.CompletedProcess[str], list[str], list[str], str]:
    script_text = SCRIPT.read_text(encoding="utf-8")
    units_decl = _extract_engine_units_decl(script_text)
    functions = "\n\n".join(
        _extract_function(script_text, name)
        for name in (
            "activate",
            "select_installed_engine_units",
            "verify_engine_units",
            "install_engine_units",
            "restore_engine_units",
            "cleanup",
        )
    )
    activation_block = _extract_activation_block(script_text)

    verify_stub = (
        "#!/usr/bin/env bash\n"
        'printf "%s\\n" "$*" >>"$WORK_UNIX/verify.log"\n'
        'if [[ -L "$WORK_UNIX/root/current" ]]; then\n'
        '  readlink -- "$WORK_UNIX/root/current" >"$WORK_UNIX/verify-current.txt"\n'
        "fi\n"
        f"exit {verify_exit}\n"
    )
    systemctl_stub = (
        "#!/usr/bin/env bash\n"
        'printf "%s\\n" "$*" >>"$WORK_UNIX/systemctl.log"\n'
        'if [[ ${1:-} == "daemon-reload" ]]; then\n'
        f"  if {str(daemon_reload_fail_first).lower()}"
        " && [[ ! -e $WORK_UNIX/reload-failed ]]; then\n"
        '    touch "$WORK_UNIX/reload-failed"\n'
        "    exit 1\n"
        "  fi\n"
        "fi\n"
        'if [[ ${1:-} == "restart" ]]; then\n'
        f"  if {str(restart_fail_first).lower()} && [[ ! -e $WORK_UNIX/restart-failed ]]; then\n"
        '    touch "$WORK_UNIX/restart-failed"\n'
        "    exit 1\n"
        "  fi\n"
        "fi\n"
        "exit 0\n"
    )

    setup_lines: list[str] = []
    for unit in release_units:
        setup_lines.append(f'printf "new-{unit}\\n" >"$ops_dir/{unit}"')
    for unit in installed_units:
        setup_lines.append(f'printf "old-{unit}\\n" >"$unit_dir/{unit}"')
    for unit in symlink_units:
        setup_lines.append('printf "symlinked\\n" >"$work/symlink-target"')
        setup_lines.append(f'ln -s -- "$work/symlink-target" "$unit_dir/{unit}"')
    for unit in masked_units:
        setup_lines.append(f'ln -s -- /dev/null "$unit_dir/{unit}"')
    setup_lines.append('mkdir -p "$unit_dir/transit-engine.service.d"')
    setup_lines.append(
        'printf "[Service]\\nEnvironment=CUSTOM=1\\n" '
        '>"$unit_dir/transit-engine.service.d/override.conf"'
    )
    setup_lines.append('mkdir -p "$unit_dir/transit-engine-sync.service.d"')
    setup_lines.append(
        'printf "[Service]\\nEnvironment=SYNC_CUSTOM=1\\n" '
        '>"$unit_dir/transit-engine-sync.service.d/custom.conf"'
    )
    if has_previous:
        setup_lines.append('previous="$root/releases/old.000000"')
        setup_lines.append('ln -sfn -- "$previous" "$current"')
    else:
        setup_lines.append('previous=""')
    setup_bash = "\n".join(setup_lines)

    healthy_fn = (
        "healthy() {\n"
        '  if [[ ${1:-} == "0" ]]; then\n'
        '    printf "rev-old\\n"\n'
        "    return 0\n"
        "  fi\n"
        f"  if {str(healthy_fail_after_switch).lower()}"
        " && [[ ! -e $WORK_UNIX/healthy-failed ]]; then\n"
        '    touch "$WORK_UNIX/healthy-failed"\n'
        "    return 1\n"
        "  fi\n"
        '  printf "rev-new\\n"\n'
        "}\n"
    )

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
        'cat >"$bin_dir/systemd-analyze" <<\'EOF\'\n'
        f"{verify_stub}"
        "EOF\n"
        'chmod +x "$bin_dir/systemd-analyze"\n'
        'cat >"$bin_dir/systemctl" <<\'EOF\'\n'
        f"{systemctl_stub}"
        "EOF\n"
        'chmod +x "$bin_dir/systemctl"\n'
        'export PATH="$bin_dir:$PATH"\n'
        'root="$work/root"\n'
        'current="$root/current"\n'
        'service="transit-engine.service"\n'
        'unit_dir="$work/units"\n'
        'unit_backup="$work/unit_backup"\n'
        'mkdir -p "$root/releases/old.000000" "$root/releases/new.111111/apps/engine/ops/linux" '
        '"$unit_dir" "$unit_backup"\n'
        'ops_dir="$root/releases/new.111111/apps/engine/ops/linux"\n'
        'release="$root/releases/new.111111"\n'
        'next="$root/.current.new.111111"\n'
        'commit="deadbeef"\n'
        'installed_engine_units=()\n'
        'skipped_engine_units=()\n'
        'units_installed=false\n'
        'switch_attempted=false\n'
        f"{units_decl}\n"
        f"{setup_bash}\n"
        f"{healthy_fn}\n"
        f"{functions}\n"
        "trap cleanup EXIT\n"
        f"{activation_block}\n"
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
    verify_log = tmp_path / "verify.log"
    verify_calls = (
        verify_log.read_text(encoding="utf-8").splitlines() if verify_log.exists() else []
    )
    systemctl_log = tmp_path / "systemctl.log"
    systemctl_calls = (
        systemctl_log.read_text(encoding="utf-8").splitlines() if systemctl_log.exists() else []
    )
    current_link = tmp_path / "root" / "current"
    target_name = current_link.resolve().name if current_link.exists() else ""
    return result, verify_calls, systemctl_calls, target_name


def test_update_engine_updates_installed_units_in_place_and_preserves_dropins(
    tmp_path: Path,
) -> None:
    installed = (
        "transit-engine.service",
        "transit-engine-sync.service",
        "transit-engine-sync.timer",
        "transit-engine-warm.service",
    )
    result, verify_calls, systemctl_calls, current_target = _run_activation_flow(
        tmp_path, installed_units=installed
    )

    assert result.returncode == 0, result.stderr
    assert current_target == "new.111111"
    assert len(verify_calls) == 1
    assert verify_calls[0].startswith("verify ")
    for unit in installed:
        assert f"/apps/engine/ops/linux/{unit}" in verify_calls[0]
        assert (tmp_path / "units" / unit).read_text(encoding="utf-8") == f"new-{unit}\n"
    # Uninstalled unit is never verified or added.
    assert "transit-engine-tunnel.service" not in verify_calls[0]
    assert not (tmp_path / "units" / "transit-engine-tunnel.service").exists()
    # Drop-in directories and files survive untouched.
    assert (
        tmp_path / "units" / "transit-engine.service.d" / "override.conf"
    ).read_text(encoding="utf-8") == "[Service]\nEnvironment=CUSTOM=1\n"
    assert (
        tmp_path / "units" / "transit-engine-sync.service.d" / "custom.conf"
    ).read_text(encoding="utf-8") == "[Service]\nEnvironment=SYNC_CUSTOM=1\n"
    # Only daemon-reload and the existing engine restart run; timers are never enabled or started.
    assert systemctl_calls == [
        "daemon-reload",
        "restart transit-engine.service",
    ]
    assert (
        "Engine units updated: transit-engine.service, transit-engine-sync.service, "
        "transit-engine-sync.timer, transit-engine-warm.service; "
        "skipped: transit-engine-tunnel.service (absent)"
    ) in result.stdout.splitlines()
    assert not (tmp_path / "unit_backup").exists()


def test_update_engine_skips_masked_symlink_units(tmp_path: Path) -> None:
    result, verify_calls, systemctl_calls, current_target = _run_activation_flow(
        tmp_path,
        installed_units=("transit-engine.service",),
        symlink_units=("transit-engine-sync.timer",),
        masked_units=("transit-engine-tunnel.service",),
    )

    assert result.returncode == 0, result.stderr
    assert current_target == "new.111111"
    assert len(verify_calls) == 1
    assert "transit-engine.service" in verify_calls[0]
    assert "transit-engine-sync.timer" not in verify_calls[0]
    assert "transit-engine-tunnel.service" not in verify_calls[0]
    timer_path = tmp_path / "units" / "transit-engine-sync.timer"
    assert timer_path.is_symlink()
    assert timer_path.read_text(encoding="utf-8") == "symlinked\n"
    assert (
        "Engine units updated: transit-engine.service; skipped: "
        "transit-engine-sync.service (absent), transit-engine-sync.timer (symlink), "
        "transit-engine-warm.service (absent), transit-engine-tunnel.service (masked)"
    ) in result.stdout.splitlines()
    assert systemctl_calls == ["daemon-reload", "restart transit-engine.service"]


def test_update_engine_aborts_before_switch_when_unit_verification_fails(tmp_path: Path) -> None:
    installed = ("transit-engine.service", "transit-engine-sync.service")
    result, verify_calls, systemctl_calls, current_target = _run_activation_flow(
        tmp_path, installed_units=installed, verify_exit=1
    )

    assert result.returncode == 1
    assert len(verify_calls) == 1
    assert current_target == "old.000000"
    assert systemctl_calls == []
    for unit in installed:
        assert (tmp_path / "units" / unit).read_text(encoding="utf-8") == f"old-{unit}\n"
    assert not (tmp_path / "root" / "releases" / "new.111111").exists()
    assert not (tmp_path / "unit_backup").exists()


def test_update_engine_restores_unit_backups_before_restarting_on_health_failure(
    tmp_path: Path,
) -> None:
    installed = (
        "transit-engine.service",
        "transit-engine-sync.service",
        "transit-engine-sync.timer",
        "transit-engine-warm.service",
    )
    result, _verify_calls, systemctl_calls, current_target = _run_activation_flow(
        tmp_path, installed_units=installed, healthy_fail_after_switch=True
    )

    assert result.returncode != 0
    assert current_target == "old.000000"
    for unit in installed:
        assert (tmp_path / "units" / unit).read_text(encoding="utf-8") == f"old-{unit}\n"
    assert not (tmp_path / "units" / "transit-engine-tunnel.service").exists()
    assert (
        tmp_path / "units" / "transit-engine.service.d" / "override.conf"
    ).read_text(encoding="utf-8") == "[Service]\nEnvironment=CUSTOM=1\n"
    # Restored units are reloaded before the previous engine restarts.
    assert systemctl_calls == [
        "daemon-reload",
        "restart transit-engine.service",
        "daemon-reload",
        "restart transit-engine.service",
    ]
    assert not (tmp_path / "root" / "releases" / "new.111111").exists()
    assert not (tmp_path / "unit_backup").exists()


def test_update_engine_restores_units_when_daemon_reload_or_restart_fails(tmp_path: Path) -> None:
    installed = ("transit-engine.service", "transit-engine-warm.service")
    for label, reload_fail, restart_fail in (
        ("reload", True, False),
        ("restart", False, True),
    ):
        case_dir = tmp_path / label
        case_dir.mkdir()
        result, _verify_calls, systemctl_calls, current_target = _run_activation_flow(
            case_dir,
            installed_units=installed,
            daemon_reload_fail_first=reload_fail,
            restart_fail_first=restart_fail,
        )

        assert result.returncode != 0
        assert current_target == "old.000000"
        for unit in installed:
            assert (case_dir / "units" / unit).read_text(encoding="utf-8") == f"old-{unit}\n"
        assert systemctl_calls[-2:] == ["daemon-reload", "restart transit-engine.service"]
        assert not (case_dir / "unit_backup").exists()


def test_update_engine_handles_zero_installed_units_without_calling_verify_or_reload(
    tmp_path: Path,
) -> None:
    result, verify_calls, systemctl_calls, current_target = _run_activation_flow(
        tmp_path, installed_units=()
    )

    assert result.returncode == 0, result.stderr
    assert current_target == "new.111111"
    assert verify_calls == []
    assert systemctl_calls == ["restart transit-engine.service"]
    assert (
        "Engine units updated: none; skipped: "
        "transit-engine.service (absent), transit-engine-sync.service (absent), "
        "transit-engine-sync.timer (absent), transit-engine-warm.service (absent), "
        "transit-engine-tunnel.service (absent)"
    ) in result.stdout.splitlines()
    for unit in ALL_ENGINE_UNITS:
        assert not (tmp_path / "units" / unit).exists()


def test_update_engine_verifies_after_activate_on_first_install_and_rolls_back_on_verify_failure(
    tmp_path: Path,
) -> None:
    ok_dir = tmp_path / "first-ok"
    ok_dir.mkdir()
    result, verify_calls, systemctl_calls, current_target = _run_activation_flow(
        ok_dir,
        installed_units=("transit-engine.service",),
        has_previous=False,
    )
    assert result.returncode == 0, result.stderr
    assert len(verify_calls) == 1
    assert (ok_dir / "verify-current.txt").read_text(encoding="utf-8").strip().endswith(
        "/releases/new.111111"
    )
    assert current_target == "new.111111"
    assert systemctl_calls == ["daemon-reload", "restart transit-engine.service"]

    fail_dir = tmp_path / "first-fail"
    fail_dir.mkdir()
    fail_result, _fail_verify, fail_systemctl, fail_target = _run_activation_flow(
        fail_dir,
        installed_units=("transit-engine.service",),
        has_previous=False,
        verify_exit=1,
    )
    assert fail_result.returncode == 1
    assert fail_target == ""
    assert (fail_dir / "units" / "transit-engine.service").read_text(
        encoding="utf-8"
    ) == "old-transit-engine.service\n"
    assert fail_systemctl == ["stop transit-engine.service"]
    assert not (fail_dir / "unit_backup").exists()


def test_update_engine_warns_when_engine_env_overrides_a_unit_setting(tmp_path: Path) -> None:
    unit = tmp_path / "transit-engine.service"
    unit.write_text(
        "[Service]\n# Environment=COMMENTED=1\nEnvironment=ENGINE_CONCURRENCY=3 ENGINE_THREADS=1\n"
        "Environment=ENGINE_TEMP_DIR=%C/tmp\n",
        encoding="utf-8",
        newline="\n",
    )
    settings = tmp_path / "engine.env"
    settings.write_text(
        "ENGINE_THREADS=2\nENGINE_QUEUE_SIZE=48\nMY_ENGINE_CONCURRENCY=9\n",
        encoding="utf-8",
        newline="\n",
    )
    function = _extract_function(SCRIPT.read_text(encoding="utf-8"), "warn_overridden_settings")

    script = f'set -euo pipefail\n{function}\nwarn_overridden_settings "$1" "$2"'

    def warnings(path: Path) -> list[str]:
        result = subprocess.run(
            [_find_bash(), "-c", script, "bash", unit.as_posix(), path.as_posix()],
            capture_output=True, text=True, check=True, timeout=30,
        )  # fmt: skip
        assert result.stdout == ""
        return result.stderr.splitlines()

    assert warnings(settings) == [
        f"Warning: {settings.as_posix()} overrides ENGINE_THREADS of the unit"
    ]
    assert warnings(tmp_path / "missing.env") == []
