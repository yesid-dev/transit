#!/usr/bin/env bash
#
# alert-issue.sh: the shared alert CHANNEL for the transit pipeline.
# Zero new SaaS, zero new secrets: a labeled GitHub issue IS
# the alert. New issues mention mgkdante, then attempt assignment to mgkdante.
# GitHub routes these notifications (and recovery updates) using the recipient's
# notification settings; email delivery and destination are not guaranteed here.
# Assignment is best-effort after creation, so failure cannot discard the alert.
# An open issue is the "alerting" state; closing it is the "recovered" state.
#
# Usage:
#   alert-issue.sh [--cooldown-seconds N] fire <slug> <title> <body>
#   alert-issue.sh resolve <slug> <body>
#
# fire:    create a labeled issue ONLY if none is open for this slug. An issue
#          already open is left untouched (no comment spam during an outage).
#          With --cooldown-seconds N (default 0, off), an issue for this slug
#          closed less than N seconds ago also holds the new one back, so a
#          flapping check does not open an issue at every recovery. A cooldown
#          that cannot be read never holds an alert back.
# resolve: comment + close the open issue for this slug, if any. No-op when
#          nothing is open.
#
# Requires GH_TOKEN (gh auth) and GH_REPO (owner/name) in the environment; the
# workflows pass ${{ github.token }} (issues: write) and ${{ github.repository }}.
set -euo pipefail

: "${GH_TOKEN:?GH_TOKEN must be set}"
: "${GH_REPO:?GH_REPO must be set}"
export GH_TOKEN GH_REPO

ALERT_LABEL="${ALERT_LABEL:-pipeline-alert}"

cooldown_seconds=0
while [[ "${1:-}" == --* ]]; do
  case "$1" in
    --cooldown-seconds)
      cooldown_seconds="${2:-}"
      shift 2 || shift
      ;;
    --cooldown-seconds=*)
      cooldown_seconds="${1#*=}"
      shift
      ;;
    *)
      echo "alert-issue: unknown option '$1'" >&2
      exit 2
      ;;
  esac
done
if [[ ! "$cooldown_seconds" =~ ^[0-9]+$ ]]; then
  echo "alert-issue: --cooldown-seconds needs a whole number of seconds" >&2
  exit 2
fi
cooldown_seconds=$((10#$cooldown_seconds))

action="${1:-}"
slug="${2:-}"

if [[ -z "$action" || -z "$slug" ]]; then
  echo "usage: alert-issue.sh fire|resolve <slug> ..." >&2
  exit 2
fi

slug_label="alert:${slug}"

# Idempotent label setup; --force makes re-creates a no-op success.
gh label create "$ALERT_LABEL" --repo "$GH_REPO" --force >/dev/null 2>&1 || true
gh label create "$slug_label" --repo "$GH_REPO" --force >/dev/null 2>&1 || true

open_issue_number() {
  gh issue list \
    --repo "$GH_REPO" \
    --label "$slug_label" \
    --state open \
    --json number \
    --jq '.[0].number // empty'
}

# Seconds since the most recently closed issue for this slug closed; empty when unknown.
seconds_since_last_close() {
  local closed_at closed_epoch
  closed_at="$(gh issue list \
    --repo "$GH_REPO" \
    --label "$slug_label" \
    --state closed \
    --limit 20 \
    --json closedAt \
    --jq '[.[] | select(.closedAt != null) | .closedAt] | max // empty' 2>/dev/null)" || return 0
  [[ -n "$closed_at" ]] || return 0
  closed_epoch="$(date -u -d "$closed_at" +%s 2>/dev/null || date -ju -f "%Y-%m-%dT%H:%M:%SZ" "$closed_at" +%s 2>/dev/null)" || return 0
  printf '%s\n' "$(( $(date -u +%s) - closed_epoch ))"
}

case "$action" in
  fire)
    title="${3:?fire requires a title}"
    body="${4:-}"
    existing="$(open_issue_number)"
    if [[ -n "$existing" ]]; then
      echo "alert-issue: issue #${existing} already open for ${slug_label}; leaving as-is."
      exit 0
    fi
    if (( cooldown_seconds > 0 )); then
      since="$(seconds_since_last_close)"
      if [[ -n "$since" ]] && (( since < cooldown_seconds )); then
        echo "alert-issue: ${slug_label} closed ${since}s ago, inside its ${cooldown_seconds}s cooldown; not opening a new issue."
        exit 0
      fi
    fi
    # Keep the mention in the initial body, independent of assignment success.
    body="@mgkdante"$'\n\n'"${body}"
    created="$(gh issue create \
      --repo "$GH_REPO" \
      --title "$title" \
      --label "${ALERT_LABEL},${slug_label}" \
      --body "$body")"
    printf '%s\n' "$created"
    if ! gh issue edit "$created" --repo "$GH_REPO" --add-assignee mgkdante; then
      echo "alert-issue: could not assign ${created} to mgkdante; alert exists with owner mention." >&2
    fi
    ;;
  resolve)
    body="${3:-recovered}"
    existing="$(open_issue_number)"
    if [[ -z "$existing" ]]; then
      echo "alert-issue: no open issue for ${slug_label}; nothing to resolve."
      exit 0
    fi
    gh issue comment "$existing" --repo "$GH_REPO" --body "$body"
    gh issue close "$existing" --repo "$GH_REPO"
    ;;
  *)
    echo "alert-issue: unknown action '${action}'" >&2
    exit 2
    ;;
esac
