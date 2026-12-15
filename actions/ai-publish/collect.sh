#!/usr/bin/env bash
# `collect`: stages what the agent produced for the publish job: its queued requests (requests/), its commits after
# AI_PUBLISH_START_SHA as a git bundle (commits.bundle, ref refs/heads/ai-publish), and the AI_PUBLISH_FILES (files/).
#
# Not a security boundary: the agent ran in this job and could have changed anything here. The publish job, which starts
# clean, validates everything again before it writes.
set -euo pipefail

: "${AI_PUBLISH_DIR:?}"
output="${GITHUB_OUTPUT:-/dev/null}"
# The agent controlled the checkout: never run its hooks or its fsmonitor.
git() { command git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }

mkdir -p "$AI_PUBLISH_DIR/requests" "$AI_PUBLISH_DIR/files"
# Keeps the artifact non-empty, so the upload never fails for a run that queued nothing.
date -u +%Y-%m-%dT%H:%M:%SZ > "$AI_PUBLISH_DIR/collected-at"

if [ -n "${AI_PUBLISH_OUTBOX:-}" ] && [ -d "$AI_PUBLISH_OUTBOX" ]; then
  # Regular files only (find never follows a link), at most 1 MB each and 100 in all; the publish job checks them again.
  find "$AI_PUBLISH_OUTBOX" -maxdepth 1 -type f -name '*.json' -size -1025k | sort | head -n 100 | while IFS= read -r file; do
    cp -- "$file" "$AI_PUBLISH_DIR/requests/"
  done
fi

while IFS= read -r file; do
  [ -n "$file" ] || continue
  if [ -f "$file" ] && [ ! -L "$file" ]; then
    head -c 1048576 -- "$file" > "$AI_PUBLISH_DIR/files/$(basename -- "$file")"
  fi
done <<< "${AI_PUBLISH_FILES:-}"

commits=0
if [ -n "${AI_PUBLISH_START_SHA:-}" ]; then
  head_sha="$(git rev-parse --verify 'HEAD^{commit}')"
  if [ "$head_sha" != "$AI_PUBLISH_START_SHA" ]; then
    if ! git merge-base --is-ancestor "$AI_PUBLISH_START_SHA" "$head_sha"; then
      echo "::warning::HEAD (${head_sha}) no longer contains ${AI_PUBLISH_START_SHA}: the agent rewrote history, so its commits are not published."
    else
      commits="$(git rev-list --count "${AI_PUBLISH_START_SHA}..${head_sha}")"
      git update-ref refs/heads/ai-publish "$head_sha"
      git bundle create -q "$AI_PUBLISH_DIR/commits.bundle" refs/heads/ai-publish "^${AI_PUBLISH_START_SHA}"
      echo "$head_sha" > "$AI_PUBLISH_DIR/head-sha"
    fi
  fi
  if [ -n "$(git status --porcelain 2>/dev/null)" ]; then
    echo '::warning::The agent left uncommitted changes; only its commits are published.'
  fi
fi

requests="$(find "$AI_PUBLISH_DIR/requests" -type f | wc -l | tr -d ' ')"
echo "commits=$commits" >> "$output"
echo "Collected ${requests} queued request(s) and ${commits} commit(s)."
