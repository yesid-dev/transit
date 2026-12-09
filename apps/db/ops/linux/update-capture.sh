#!/usr/bin/env bash
set -euo pipefail
umask 022

if [[ $# -lt 2 || $EUID != 0 || $(uname -s) != Linux ]]; then
  echo "Usage on the Linux VM, from a clean Git checkout: sudo bash update-capture.sh <git ref> <city> [<city> ...]" >&2
  exit 2
fi

root=/opt/transit-capture
current=$root/current
spool=/var/lib/transit-capture/spool
state_root=/var/lib
unit_dir=/etc/systemd/system
capture_units=(transit-capture@.service)
uv=${TRANSIT_CAPTURE_UV:-/opt/transit-engine/bin/uv}
ref=$1
shift
cities=("$@")
for city in "${cities[@]}"; do
  if [[ ! $city =~ ^[a-z0-9][a-z0-9_-]{0,63}$ ]]; then
    echo "Invalid capture city identifier" >&2
    exit 2
  fi
done
if [[ ! -x $uv || -n $(git status --porcelain) ]]; then
  echo "A clean checkout and the VM's pinned uv executable are required" >&2
  exit 1
fi

install -d -m 0755 "$root" "$root/releases"
exec 9>"$root/.update.lock"
flock -n 9 || { echo "A capture worker update is already running" >&2; exit 1; }
commit=$(git rev-parse --verify --end-of-options "$ref^{commit}")
previous=
if [[ -L $current ]]; then
  previous=$(readlink -e -- "$current")
  [[ $previous == "$root/releases/"* ]] || { echo "Invalid current capture release" >&2; exit 1; }
elif [[ -e $current ]]; then
  echo "$current must be a symlink" >&2
  exit 1
fi

release=$(mktemp -d "$root/releases/$commit.XXXXXX")
next=$root/.current.${release##*/}
unit_backup=$(mktemp -d)
units_installed=false
migrated=()
switch_attempted=false
running=()
for city in "$@"; do
  service="transit-capture@$city.service"
  if systemctl is-active --quiet "$service"; then
    running+=("$service")
  fi
done

activate() {
  ln -sfn -- "$1" "$next"
  mv -Tf -- "$next" "$current"
}

# The capture worker runs as a fixed account so the raw spool it writes stays
# readable to the live publisher and clean days. Look only in the local account
# files: while a DynamicUser capture unit is still active, nss-systemd answers
# getent for its transient transit-capture name, the static account would never
# be created, and the restarted unit would fail with 217/USER.
provision_capture_account() {
  getent -s files group transit-capture >/dev/null || groupadd --system transit-capture
  if ! getent -s files passwd transit-capture >/dev/null; then
    useradd --system --gid transit-capture --no-create-home --home-dir /nonexistent \
      --shell /usr/sbin/nologin transit-capture
  fi
  install -d -m 0755 /var/lib/transit-capture
  install -d -m 0755 -o transit-capture -g transit-capture "$spool"
}

install_capture_units() {
  local unit
  for unit in "${capture_units[@]}"; do
    if [[ -e $unit_dir/$unit ]]; then cp -p -- "$unit_dir/$unit" "$unit_backup/"; fi
  done
  units_installed=true
  install -m 0644 "${capture_units[@]/#/$release/apps/db/ops/linux/}" "$unit_dir/"
  systemctl daemon-reload
}

restore_capture_units() {
  local unit
  $units_installed || return 0
  for unit in "${capture_units[@]}"; do
    if [[ -e $unit_backup/$unit ]]; then
      cp -p -- "$unit_backup/$unit" "$unit_dir/$unit"
    else
      rm -f -- "$unit_dir/$unit"
    fi
  done
  systemctl daemon-reload
}

# A DynamicUser unit keeps its state in $state_root/private/<dir> behind a
# symlink. The static account can neither traverse that 0700 root directory nor
# have systemd create its StateDirectory over the symlink (238/STATE_DIRECTORY),
# so each city's state, including rate.json, moves into place before the restart.
migrate_state_dirs() {
  local city state private
  for city in "${cities[@]}"; do
    state=$state_root/transit-capture-$city
    private=$state_root/private/transit-capture-$city
    [[ -L $state && -d $private && ! -L $private ]] || continue
    [[ $(readlink -f -- "$state") == "$(readlink -f -- "$private")" ]] || continue
    systemctl stop "transit-capture@$city.service"
    migrated+=("$city")
    rm -f -- "$state"
    mv -T -- "$private" "$state"
    chown -R transit-capture:transit-capture "$state"
    chmod 0700 "$state"
  done
}

# Put migrated state back where the previous DynamicUser unit expects it.
restore_state_dirs() {
  local city state private
  for city in "${migrated[@]}"; do
    state=$state_root/transit-capture-$city
    private=$state_root/private/transit-capture-$city
    if [[ -d $state && ! -L $state && ! -e $private ]]; then
      systemctl stop "transit-capture@$city.service" || true
      mv -T -- "$state" "$private" && ln -s -- "private/transit-capture-$city" "$state"
    else
      echo "Could not restore the DynamicUser state of $city" >&2
    fi
  done
}

prune_releases() {
  local keep=3
  local releases_dir=$root/releases
  local city active_unit state
  for city in "${cities[@]}"; do
    active_unit="transit-schedule-capture@$city.service"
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
    restore_capture_units || echo "Could not restore the previous capture units" >&2
    restore_state_dirs || echo "Could not restore the previous capture state" >&2
    if [[ -n $previous ]]; then
      if activate "$previous"; then
        if (( ${#running[@]} )) && ! systemctl restart "${running[@]}"; then
          echo "Could not restart the previous capture workers" >&2
        fi
      else
        echo "Could not restore the previous capture release pointer" >&2
      fi
    elif [[ -L $current && $(readlink -- "$current") == "$release" ]]; then
      rm -f -- "$current"
    fi
  fi
  rm -f -- "$next"
  rm -rf -- "$unit_backup"
  echo "Capture worker candidate remains at $release" >&2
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

provision_capture_account

for city in "$@"; do
  unit="transit-capture-check-$$-$city"
  systemd-run --quiet --pipe --wait --collect --unit="$unit" \
    -p EnvironmentFile=/etc/transit-capture/r2-write.env \
    -p EnvironmentFile="/etc/transit-capture/$city.env" \
    -p EnvironmentFile=-/etc/transit-capture/spool.env \
    -p User=transit-capture -p Group=transit-capture \
    -p ProtectHome=yes -p ProtectSystem=strict \
    -p NoNewPrivileges=yes -p PrivateTmp=yes -p MemoryMax=512M -p CPUWeight=25 \
    "$release/apps/db/.venv/bin/python" -m transit_ops.raw_capture "$city" \
    --provider-dir "$release/apps/db/config/providers" --check-config
done

switch_attempted=true
activate "$release"
install_capture_units
migrate_state_dirs
if (( ${#running[@]} )); then systemctl restart "${running[@]}"; fi
printf 'Installed Transit capture worker commit %s\n' "$commit"
switch_attempted=false

prune_releases || echo "Warning: could not prune old releases" >&2
