#!/usr/bin/env bash
set -euo pipefail
umask 022

# Releases /opt/transit-live/current (live publishers and transit-clean-days).
# After releasing clean-days on the VM, pin the GitHub backup builder (.github/workflows/clean-days.yml):
#   gh variable set BACKEND_RELEASE_SHA -R yesid-dev/transit --body <sha>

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
public=/var/lib/transit-live/public
unit_dir=/etc/systemd/system
live_units=(transit-live@.service transit-live-origin.service)
# Matches transit_ops.live.playback.NO_CAPTURES_EXIT_CODE (EX_TEMPFAIL).
no_capture_exit_code=75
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
unit_backup=$(mktemp -d)
units_installed=false
switch_attempted=false
no_capture_cities=()
running=()
for city in "$@"; do
  service="transit-live@$city.service"
  if systemctl is-active --quiet "$service"; then
    running+=("$service")
  fi
done
origin_was_active=false
if systemctl is-active --quiet transit-live-origin.service; then
  origin_was_active=true
fi

activate() {
  ln -sfn -- "$1" "$next"
  mv -Tf -- "$next" "$current"
}

# The publishers write the origin's files under a fixed account; the origin only reads them.
# Query only local passwd/group files so an active DynamicUser unit cannot mask a missing account.
provision_public_dir() {
  getent -s files group transit-live >/dev/null || groupadd --system transit-live
  if ! getent -s files passwd transit-live >/dev/null; then
    useradd --system --gid transit-live --no-create-home --home-dir /nonexistent \
      --shell /usr/sbin/nologin transit-live
  fi
  install -d -m 0755 /var/lib/transit-live
  install -d -m 0755 -o transit-live -g transit-live "$public"
}

install_live_units() {
  local unit
  for unit in "${live_units[@]}"; do
    if [[ -e $unit_dir/$unit ]]; then cp -p -- "$unit_dir/$unit" "$unit_backup/"; fi
  done
  units_installed=true
  install -m 0644 "${live_units[@]/#/$release/apps/db/ops/linux/}" "$unit_dir/"
  systemctl daemon-reload
}

restore_live_units() {
  local unit
  $units_installed || return 0
  for unit in "${live_units[@]}"; do
    if [[ -e $unit_backup/$unit ]]; then
      cp -p -- "$unit_backup/$unit" "$unit_dir/$unit"
    else
      rm -f -- "$unit_dir/$unit"
    fi
  done
  systemctl daemon-reload
}

run_live_checks() {
  local city unit status
  local passed=0
  local failed=()
  no_capture_cities=()
  for city in "$@"; do
    unit="transit-live-check-$$-$city"
    status=0
    systemd-run --quiet --pipe --wait --collect --unit="$unit" \
      -p EnvironmentFile=/etc/transit-live/r2-read.env \
      -p EnvironmentFile=-/etc/transit-live/live-publisher.env \
      -p ReadOnlyPaths=-/var/lib/transit-capture/spool \
      -p DynamicUser=yes -p ProtectHome=yes -p ProtectSystem=strict \
      -p MemoryMax=512M -p CPUWeight=25 -p RuntimeMaxSec=180 \
      -p RuntimeDirectory="$unit" \
      "$release/apps/db/.venv/bin/python" -m transit_ops.live.playback "$city" \
      --provider-dir "$release/apps/db/config/providers" --source s3://transit-raw \
      --dest "/run/$unit" --once --require-captures || status=$?
    if (( status == 0 )); then
      passed=$((passed + 1))
    elif (( status == no_capture_exit_code )); then
      no_capture_cities+=("$city")
    else
      failed+=("$city")
    fi
  done
  local no_capture_list="none"
  if (( ${#no_capture_cities[@]} )); then
    no_capture_list="${no_capture_cities[*]}"
  fi
  local failed_list="none"
  if (( ${#failed[@]} )); then
    failed_list="${failed[*]}"
  fi
  printf 'Live check summary: %d passed; no capture: %s; failed: %s\n' \
    "$passed" "$no_capture_list" "$failed_list"
  if (( ${#failed[@]} )); then
    echo "Aborting live release: check failed for ${failed[*]}" >&2
    return 1
  fi
  if (( passed == 0 )); then
    echo "Aborting live release: every listed city had no usable capture (capture appears down)" >&2
    return 1
  fi
}

prune_releases() {
  local keep=3
  local releases_dir=$root/releases
  local active_unit state
  for active_unit in transit-clean-days.service transit-stretch-days.service \
    transit-raw-archive.service; do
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
  if (( result == 0 )); then rm -rf -- "$unit_backup"; return; fi
  if $switch_attempted; then
    restore_live_units || echo "Could not restore the previous live units" >&2
    if [[ -n $previous ]]; then
      if activate "$previous"; then
        if (( ${#running[@]} )) && ! systemctl restart "${running[@]}"; then
          echo "Could not restart the previous live publishers" >&2
        fi
        if $origin_was_active && ! systemctl restart transit-live-origin.service; then
          echo "Could not restart the previous live origin" >&2
        fi
      else
        echo "Could not restore the previous live release pointer" >&2
      fi
    elif [[ -L $current && $(readlink -- "$current") == "$release" ]]; then
      rm -f -- "$current"
    fi
  fi
  rm -f -- "$next"
  rm -rf -- "$unit_backup"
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

run_live_checks "$@"

"$release/apps/db/.venv/bin/python" -m transit_ops.live.origin_server --help >/dev/null
provision_public_dir

switch_attempted=true
activate "$release"
install_live_units
if (( ${#running[@]} )); then systemctl restart "${running[@]}"; fi
# The origin starts only once its token exists, so it is never exposed without one.
if [[ -f /etc/transit-live/live-origin.env ]]; then
  systemctl enable --quiet transit-live-origin.service
  systemctl restart transit-live-origin.service
else
  echo "Live origin not started: /etc/transit-live/live-origin.env is missing" >&2
fi
printf 'Installed Transit1 live publisher commit %s\n' "$commit"
if (( ${#no_capture_cities[@]} )); then
  printf 'Released without a passing check (no agency capture at release time): %s\n' \
    "${no_capture_cities[*]}"
fi
switch_attempted=false
rm -rf -- "$unit_backup"

if $update_clean_days; then
  install -m 0644 "${clean_units[@]/#/$ops/}" "$unit_dir/"
  systemctl daemon-reload
  if $enable_clean_days; then
    systemctl enable --now transit-clean-days.timer
  fi
  printf 'Pin GitHub backup clean-day builder: gh variable set BACKEND_RELEASE_SHA -R yesid-dev/transit --body %s\n' "$commit"
fi

# The host-health snapshot runs from this release; the Engine serves it on /ops-healthz.
host_units=(transit-host-health.service transit-host-health.timer)
host_ops=$release/apps/db/ops/linux
if ! { systemd-analyze verify "${host_units[@]/#/$host_ops/}" &&
  install -m 0644 "${host_units[@]/#/$host_ops/}" "$unit_dir/" &&
  systemctl daemon-reload &&
  systemctl enable --quiet --now transit-host-health.timer; }; then
  echo "Warning: could not install the host-health snapshot units" >&2
fi

# The raw archive to Google Drive runs from this release once its root-only
# credentials file exists.
archive_units=(transit-raw-archive.service transit-raw-archive.timer)
if [[ -f /etc/transit-raw-archive/archive.env ]]; then
  if ! { systemd-analyze verify "${archive_units[@]/#/$host_ops/}" &&
    install -m 0644 "${archive_units[@]/#/$host_ops/}" "$unit_dir/" &&
    systemctl daemon-reload &&
    systemctl enable --quiet --now transit-raw-archive.timer; }; then
    echo "Warning: could not install the raw archive units" >&2
  fi
else
  echo "Raw archive not installed: /etc/transit-raw-archive/archive.env is missing" >&2
fi

prune_releases || echo "Warning: could not prune old releases" >&2
