#!/usr/bin/env bash
set -euo pipefail
umask 022

enable_clean_days=false
if [[ ${1:-} == --with-clean-days ]]; then
  enable_clean_days=true
  shift
fi
if [[ $# -lt 2 || $EUID != 0 || $(uname -s) != Linux ]]; then
  echo "Usage on the Linux VM, from a clean Git checkout: sudo bash update-live.sh [--with-clean-days] <git ref> <city> [<city> ...]" >&2
  exit 2
fi

root=/opt/transit-live
current=$root/current
uv=${TRANSIT_LIVE_UV:-/opt/transit-engine/bin/uv}
ref=$1
shift
for city in "$@"; do
  if [[ ! $city =~ ^[a-z0-9][a-z0-9_-]{0,63}$ ]]; then
    echo "Invalid live city identifier" >&2
    exit 2
  fi
done
if [[ ! -x $uv || -n $(git status --porcelain) ]]; then
  echo "A clean checkout and the VM's pinned uv executable are required" >&2
  exit 1
fi

install -d -m 0755 "$root" "$root/releases"
exec 9>"$root/.update.lock"
flock -n 9 || { echo "A live publisher update is already running" >&2; exit 1; }
commit=$(git rev-parse --verify --end-of-options "$ref^{commit}")
previous=
if [[ -L $current ]]; then
  previous=$(readlink -e -- "$current")
  [[ $previous == "$root/releases/"* ]] || { echo "Invalid current live release" >&2; exit 1; }
elif [[ -e $current ]]; then
  echo "$current must be a symlink" >&2
  exit 1
fi

release=$(mktemp -d "$root/releases/$commit.XXXXXX")
next=$root/.current.${release##*/}
switch_attempted=false
running=()
for city in "$@"; do
  service="transit-live@$city.service"
  if systemctl is-active --quiet "$service"; then
    running+=("$service")
  fi
done

activate() {
  ln -sfn -- "$1" "$next"
  mv -Tf -- "$next" "$current"
}

prune_releases() {
  local keep=3
  local releases_dir=$root/releases
  local active_unit state
  for active_unit in transit-clean-days.service transit-stretch-days.service; do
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
  if (( result == 0 )); then return; fi
  if $switch_attempted; then
    if [[ -n $previous ]]; then
      if activate "$previous"; then
        if (( ${#running[@]} )) && ! systemctl restart "${running[@]}"; then
          echo "Could not restart the previous live publishers" >&2
        fi
      else
        echo "Could not restore the previous live release pointer" >&2
      fi
    elif [[ -L $current && $(readlink -- "$current") == "$release" ]]; then
      rm -f -- "$current"
    fi
  fi
  rm -f -- "$next"
  echo "Live publisher candidate remains at $release" >&2
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

git archive "$commit" .python-version apps/db |
  tar --extract --directory "$release" --no-same-owner --no-same-permissions
UV_PYTHON_INSTALL_DIR="$root/python" UV_LINK_MODE=copy "$uv" sync \
  --directory "$release/apps/db" --managed-python --locked --no-dev --no-editable
printf '%s\n' "$commit" >"$release/.revision"
chmod 0755 "$release"

unit_dir=/etc/systemd/system
clean_units=(transit-clean-days.service transit-clean-days.timer transit-stretch-days.service)
update_clean_days=false
if $enable_clean_days || [[ -e $unit_dir/transit-clean-days.timer ]]; then
  update_clean_days=true
  ops=$release/apps/db/ops/linux
  systemd-analyze verify "${clean_units[@]/#/$ops/}"
  install -d -m 0755 "$release/duckdb-home"
  HOME="$release/duckdb-home" "$release/apps/db/.venv/bin/python" \
    -c 'import duckdb; conn = duckdb.connect(); conn.install_extension("icu"); conn.install_extension("ducklake"); conn.install_extension("httpfs")'
  chmod -R a+rX "$release/duckdb-home"
fi

for city in "$@"; do
  unit="transit-live-check-$$-$city"
  systemd-run --quiet --pipe --wait --collect --unit="$unit" \
    -p EnvironmentFile=/etc/transit-live/r2-read.env \
    -p DynamicUser=yes -p ProtectHome=yes -p ProtectSystem=strict \
    -p MemoryMax=512M -p CPUWeight=25 -p RuntimeMaxSec=180 \
    -p RuntimeDirectory="$unit" \
    "$release/apps/db/.venv/bin/python" -m transit_ops.live.playback "$city" \
    --provider-dir "$release/apps/db/config/providers" --source s3://transit-raw \
    --dest "/run/$unit" --once --require-captures
done

switch_attempted=true
activate "$release"
if (( ${#running[@]} )); then systemctl restart "${running[@]}"; fi
printf 'Installed Transit1 live publisher commit %s\n' "$commit"
switch_attempted=false

if $update_clean_days; then
  install -m 0644 "${clean_units[@]/#/$ops/}" "$unit_dir/"
  systemctl daemon-reload
  if $enable_clean_days; then
    systemctl enable --now transit-clean-days.timer
  fi
fi

prune_releases || echo "Warning: could not prune old releases" >&2
