#!/usr/bin/env bash
set -euo pipefail

# Audits every public city's feeds against the GTFS specifications, one city at
# a time. Arguments replace the default selection, for example by hand:
#   run-feed-validation.sh --city <id>
app_dir=$(pwd -P)
export PYTHONPATH="$app_dir/src"
export TMPDIR="${STATE_DIRECTORY:-${TMPDIR:-/tmp}}"
exec "$app_dir/.venv/bin/python" -m transit_ops.cli validate-feeds \
  --source s3://transit-raw --dest s3://transit-clean \
  --spool-root /var/lib/transit-capture/spool "${@:---all-public}"
