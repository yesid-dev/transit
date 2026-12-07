#!/usr/bin/env bash

set -euo pipefail

GITLEAKS_VERSION="8.30.1"
GITLEAKS_ARCHIVE_SHA256="551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb"

if [ "$#" -eq 1 ] && [ "$1" = "--cache-key" ]; then
  printf 'gitleaks-archive-%s-%s\n' "$GITLEAKS_VERSION" "$GITLEAKS_ARCHIVE_SHA256"
  exit 0
fi

if [ "$#" -ne 2 ] || [ -z "$1" ] || [ -z "$2" ]; then
  echo "usage: install-gitleaks.sh DESTINATION_DIRECTORY ARCHIVE_CACHE_DIRECTORY | --cache-key" >&2
  exit 2
fi

case "$(uname -m)" in
  x86_64 | amd64)
    archive_platform="linux_x64"
    ;;
  *)
    echo "unsupported architecture for pinned gitleaks archive: $(uname -m)" >&2
    exit 2
    ;;
esac

destination_dir="$1"
cache_dir="$2"
work_dir="$(mktemp -d "${TMPDIR:-/tmp}/transit-gitleaks.XXXXXX")"
cleanup() {
  find -P "$work_dir" -depth -delete
}
trap cleanup EXIT

fail() {
  echo "gitleaks install failed: $1" >&2
  exit 1
}

asset="gitleaks_${GITLEAKS_VERSION}_${archive_platform}.tar.gz"
cached_archive="$cache_dir/$asset"
if [ -f "$cached_archive" ]; then
  archive="$cached_archive"
else
  # Anonymous release downloads are rate limited; gh authenticates with GH_TOKEN.
  archive="$work_dir/$asset"
  gh release download "v${GITLEAKS_VERSION}" --repo gitleaks/gitleaks --pattern "$asset" --output "$archive" ||
    fail "could not download ${asset} from the gitleaks/gitleaks release"
fi
printf '%s  %s\n' "$GITLEAKS_ARCHIVE_SHA256" "$archive" | sha256sum -c - >/dev/null ||
  fail "sha256 mismatch for ${archive}"
if [ "$archive" != "$cached_archive" ]; then
  install -d -m 0755 "$cache_dir"
  install -m 0644 "$archive" "$cached_archive"
fi
tar -xzf "$archive" -C "$work_dir" gitleaks

actual_version="$("$work_dir/gitleaks" version)"
if [ "$actual_version" != "$GITLEAKS_VERSION" ]; then
  echo "unexpected gitleaks version: expected ${GITLEAKS_VERSION}, got ${actual_version}" >&2
  exit 1
fi

install -d -m 0755 "$destination_dir"
install -m 0755 "$work_dir/gitleaks" "$destination_dir/gitleaks"
printf '%s\n' "$destination_dir/gitleaks"
