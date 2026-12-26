#!/usr/bin/env bash
set -euo pipefail
umask 022

if [[ $# != 1 || $EUID != 0 || $(uname -s) != Linux ]]; then
  echo "Usage on the Linux VM, from a clean Git checkout: sudo bash update-engine.sh <git ref>" >&2
  exit 2
fi

root=/opt/transit-engine
current=$root/current
service=transit-engine.service
unit_dir=/etc/systemd/system
engine_units=(
  transit-engine.service
  transit-engine-sync.service
  transit-engine-sync.timer
  transit-engine-warm.service
  transit-engine-tunnel.service
)

exec 9>"$root/.update.lock"
flock -n 9 || { echo "An engine update is already running" >&2; exit 1; }

status=$(git status --porcelain)
if [[ -n $status ]]; then
  echo "The deployment checkout must be clean" >&2
  exit 1
fi
commit=$(git rev-parse --verify --end-of-options "$1^{commit}")
previous=
if [[ -L $current ]]; then
  previous=$(readlink -e -- "$current")
elif [[ -e $current ]]; then
  echo "$current must be a symlink" >&2
  exit 1
fi

healthy() {
  python3 - "${1:-15}" <<'PY'
from http.client import HTTPConnection, HTTPException
from pathlib import Path
from sys import argv
from time import monotonic, sleep

token = Path("/etc/transit-engine/engine-token").read_text().strip()
deadline = monotonic() + int(argv[1])
while True:
    connection = HTTPConnection("127.0.0.1", 8081, timeout=1)
    try:
        connection.request("GET", "/healthz", headers={"Authorization": f"Bearer {token}"})
        response = connection.getresponse()
        if response.status == 200:
            print(response.getheader("X-Transit-Answer-Revision", ""))
            raise SystemExit(0)
    except (OSError, HTTPException):
        pass
    finally:
        connection.close()
    if monotonic() >= deadline:
        break
    sleep(0.5)
raise SystemExit("Engine did not pass its authenticated health check")
PY
}

install -d -m 0755 "$root/releases"
release=$(mktemp -d "$root/releases/$commit.XXXXXX")
next=$root/.current.${release##*/}
unit_backup=$(mktemp -d)
installed_engine_units=()
skipped_engine_units=()
units_installed=false
switch_attempted=false

activate() {
  ln -sfn -- "$1" "$next"
  mv -Tf -- "$next" "$current"
}

select_installed_engine_units() {
  local unit ops=$release/apps/engine/ops/linux
  installed_engine_units=()
  skipped_engine_units=()
  for unit in "${engine_units[@]}"; do
    # Update only regular files already installed in /etc/systemd/system; skip missing or
    # masked/symlinked units and never touch *.d/ drop-in directories.
    if [[ -L $unit_dir/$unit ]]; then
      if [[ $(readlink -- "$unit_dir/$unit" 2>/dev/null || true) == /dev/null ]]; then
        skipped_engine_units+=("$unit (masked)")
      else
        skipped_engine_units+=("$unit (symlink)")
      fi
    elif [[ ! -e $unit_dir/$unit ]]; then
      skipped_engine_units+=("$unit (absent)")
    elif [[ ! -f $unit_dir/$unit ]]; then
      skipped_engine_units+=("$unit (not a regular file)")
    elif [[ ! -f $ops/$unit ]]; then
      skipped_engine_units+=("$unit (not in release)")
    else
      installed_engine_units+=("$unit")
    fi
  done
}

# systemd lets engine.env win over the unit, so a setting in both would silently keep the old value.
warn_overridden_settings() {
  local name
  while read -r name; do
    if grep -qs "^$name=" "$2"; then
      echo "Warning: $2 overrides $name of the unit" >&2
    fi
  done < <(grep '^Environment=' "$1" | grep -oE '[A-Z][A-Z0-9_]*=' | tr -d = | sort -u)
}

verify_engine_units() {
  local ops=$release/apps/engine/ops/linux
  (( ${#installed_engine_units[@]} )) || return 0
  systemd-analyze verify "${installed_engine_units[@]/#/$ops/}"
}

install_engine_units() {
  local unit ops=$release/apps/engine/ops/linux
  local updated_summary="none" skipped_summary="none"
  if (( ${#skipped_engine_units[@]} )); then
    skipped_summary=$(printf '%s, ' "${skipped_engine_units[@]}")
    skipped_summary=${skipped_summary%, }
  fi
  if (( ${#installed_engine_units[@]} )); then
    for unit in "${installed_engine_units[@]}"; do
      cp -p -- "$unit_dir/$unit" "$unit_backup/$unit"
    done
    units_installed=true
    install -m 0644 "${installed_engine_units[@]/#/$ops/}" "$unit_dir/"
    systemctl daemon-reload
    updated_summary=$(printf '%s, ' "${installed_engine_units[@]}")
    updated_summary=${updated_summary%, }
  fi
  printf 'Engine units updated: %s; skipped: %s\n' "$updated_summary" "$skipped_summary"
}

restore_engine_units() {
  local unit
  $units_installed || return 0
  for unit in "${installed_engine_units[@]}"; do
    if [[ -e $unit_backup/$unit ]]; then
      cp -p -- "$unit_backup/$unit" "$unit_dir/$unit"
    fi
  done
  systemctl daemon-reload
}

prune_releases() {
  local keep=3
  local releases_dir=$root/releases
  local active_unit state
  for active_unit in transit-engine-warm.service transit-engine-sync.service; do
    state=$(systemctl is-active "$active_unit" 2>/dev/null || true)
    case $state in
      inactive | failed) ;;
      *)
        echo "Skipping release pruning while $active_unit is ${state:-unknown}" >&2
        return 0
        ;;
    esac
  done
  [[ -d $releases_dir && ! -L $releases_dir ]] || return 0
  local current_target release_target previous_target=
  if ! current_target=$(readlink -e -- "$current") || ! release_target=$(readlink -e -- "$release"); then
    echo "Skipping release pruning: could not resolve active release" >&2
    return 0
  fi
  if [[ -n $previous ]]; then
    previous_target=$(readlink -e -- "$previous" 2>/dev/null || true)
  fi
  local kept=0
  local prunable=()
  local entry resolved
  for entry in "$releases_dir"/*.*; do
    [[ -d $entry && ! -L $entry ]] || continue
    resolved=$(readlink -e -- "$entry" 2>/dev/null || true)
    [[ -n $resolved ]] || continue
    if [[ $resolved == "$current_target" || $resolved == "$release_target" || \
      ( -n $previous_target && $resolved == "$previous_target" ) ]]; then
      kept=$((kept + 1))
    else
      prunable+=("$entry")
    fi
  done
  if (( kept + ${#prunable[@]} <= keep )); then
    return 0
  fi
  local mtime _mtime path
  while IFS=$'\t' read -r -d '' _mtime path; do
    if (( kept < keep )); then
      kept=$((kept + 1))
      continue
    fi
    if ! rm -rf -- "$path"; then
      echo "Warning: could not remove old release $path" >&2
    fi
  done < <(
    for entry in "${prunable[@]}"; do
      mtime=$(stat -c '%.9Y' -- "$entry" 2>/dev/null) || continue
      printf '%s\t%s\0' "$mtime" "$entry"
    done | LC_ALL=C sort -z -t $'\t' -k1,1nr -k2,2r
  )
}

cleanup() {
  local result=$?
  trap - EXIT
  if (( result == 0 )); then
    rm -rf -- "$unit_backup"
    return
  fi
  if $switch_attempted; then
    echo "Activation failed. Restoring the previous engine." >&2
    restore_engine_units || echo "Could not restore the previous engine units" >&2
    if [[ -n $previous ]]; then
      if ! (activate "$previous" && systemctl restart "$service" && healthy >/dev/null); then
        echo "The previous engine could not be restored and verified" >&2
      fi
    else
      rm -f -- "$current"
      systemctl stop "$service" || true
    fi
  fi
  if [[ $(readlink -- "$current" || true) != "$release" ]]; then
    rm -rf -- "$release"
  fi
  rm -f -- "$next"
  rm -rf -- "$unit_backup"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

release_paths=(.python-version apps/engine apps/db/config/providers)
git archive "$commit" "${release_paths[@]}" |
  tar --extract --directory "$release" --no-same-owner --no-same-permissions
warm_runner=apps/web/scripts/warm-default-views.ts
if [[ -f $release/apps/engine/ops/linux/build-warm-runner.sh ]]; then
  # Keep the entry point used by the installed systemd unit across releases.
  bash "$release/apps/engine/ops/linux/build-warm-runner.sh" \
    "$commit" "$root/bin/bun" "$release/$warm_runner"
elif git cat-file -e "$commit:$warm_runner" 2>/dev/null; then
  # Historical releases retain their original layout for rollback.
  git archive "$commit" .bun-version apps/web/package.json "$warm_runner" apps/web/src/lib |
    tar --extract --directory "$release" --no-same-owner --no-same-permissions
fi
# The r2 extra carries the locked httpfs wheel: stretch questions read older days from R2.
UV_PYTHON_INSTALL_DIR="$root/python" UV_LINK_MODE=copy "$root/bin/uv" sync \
  --directory "$release/apps/engine" --managed-python --locked --no-dev --no-editable --extra r2
printf '%s\n' "$commit" >"$release/.revision"
chmod 0755 "$release"

warn_overridden_settings "$release/apps/engine/ops/linux/$service" /etc/transit-engine/engine.env
select_installed_engine_units
if [[ -n $previous ]]; then
  verify_engine_units
fi

previous_revision=
if [[ -n $previous ]]; then
  previous_revision=$(healthy 0 2>/dev/null || true)
fi
switch_attempted=true
activate "$release"
if [[ -z $previous ]]; then
  verify_engine_units
fi
install_engine_units
systemctl restart "$service"
revision=$(healthy)
switch_attempted=false
rm -rf -- "$unit_backup"
printf 'Installed Transit engine commit %s\n' "$commit"
prune_releases || echo "Warning: could not prune old releases" >&2
if [[ -f $release/$warm_runner && ( -f $release/apps/engine/ops/linux/build-warm-runner.sh || \
  ( -n $revision && $revision != "$previous_revision" ) ) ]]; then
  # Let the public proxy's 30-second city catalog expire before warming answers.
  sleep 30
  systemctl restart --no-block transit-engine-warm.service
fi
