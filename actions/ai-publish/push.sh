#!/usr/bin/env bash
# `publish`: verifies the agent's commits (AI_PUBLISH_DIR/commits.bundle) and pushes them to AI_PUBLISH_PUSH_BRANCH,
# never forced. Runs in a fresh bare repository (no templates, no system or global config, no checkout), so nothing from
# the branch or the bundle runs here. Writes `pushed-sha=` and `base-merged=` lines to AI_PUBLISH_RESULT.
#
# Refuses, before any write: a branch that moved from AI_PUBLISH_START_SHA, a bundle whose head does not contain it or
# is not the head the agent's job recorded, and commits that change .github/workflows/** (unless
# AI_PUBLISH_ALLOW_WORKFLOW_CHANGES is true, or the file is identical in AI_PUBLISH_BASE_SHA: it came from a base merge).
set -euo pipefail

: "${GITHUB_TOKEN:?}" "${GITHUB_REPOSITORY:?}" "${AI_PUBLISH_DIR:?}" "${AI_PUBLISH_RESULT:?}"
branch="${AI_PUBLISH_PUSH_BRANCH:-}"
start="${AI_PUBLISH_START_SHA:-}"
base="${AI_PUBLISH_BASE_SHA:-}"
bundle="$AI_PUBLISH_DIR/commits.bundle"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0

fail() {
  echo "::error::$1"
  exit 1
}

if [ -z "$branch" ] || ! git check-ref-format --branch "$branch" >/dev/null 2>&1; then
  fail 'The agent made commits, but this workflow pushes none (no valid push branch).'
fi
[[ "$start" =~ ^[0-9a-f]{40}$ ]] || fail "Invalid start commit '${start}'."

url="${AI_PUBLISH_URL:-https://github.com/${GITHUB_REPOSITORY}.git}"
auth="$(printf 'x-access-token:%s' "$GITHUB_TOKEN" | base64 | tr -d '\n')"
repo="$(mktemp -d)"
trap 'rm -rf "$repo"' EXIT
git init -q --bare --template= "$repo"
g() { git -C "$repo" -c "http.https://github.com/.extraheader=AUTHORIZATION: basic ${auth}" "$@"; }

current="$(g ls-remote "$url" "refs/heads/${branch}" | cut -f1)"
if [ "$current" != "$start" ]; then
  fail "${branch} moved to ${current:-nothing} since the agent started from ${start}; nothing was pushed."
fi
g fetch -q --no-tags "$url" "+refs/heads/${branch}:refs/remotes/origin/target"
if [ -n "$base" ]; then
  [[ "$base" =~ ^[0-9a-f]{40}$ ]] || fail "Invalid base commit '${base}'."
  g fetch -q --no-tags "$url" "$base" || fail "Could not fetch the base commit ${base}."
fi

# Regular files only: a link in the artifact could point anywhere on this runner.
for file in "$bundle" "$AI_PUBLISH_DIR/head-sha"; do
  if [ -L "$file" ] || [ ! -f "$file" ]; then
    fail "$(basename "$file") in the agent result is not a regular file."
  fi
done
g bundle verify -q "$bundle" >/dev/null || fail 'The commit bundle is not valid for this branch.'
g fetch -q --no-tags "$bundle" "+refs/heads/ai-publish:refs/heads/ai-publish" || fail 'The commit bundle has no ai-publish branch.'
sha="$(g rev-parse --verify 'refs/heads/ai-publish^{commit}')"
recorded="$(head -c 100 "$AI_PUBLISH_DIR/head-sha" | tr -d '[:space:]')"
[ "$sha" = "$recorded" ] || fail "The bundle holds ${sha}, not the head the agent's job recorded (${#recorded} characters)."
g merge-base --is-ancestor "$start" "$sha" || fail "${sha} does not contain ${start}; refusing to push."

if [ "${AI_PUBLISH_ALLOW_WORKFLOW_CHANGES:-false}" != 'true' ]; then
  while IFS= read -r file; do
    [ -n "$file" ] || continue
    if [ -n "$base" ] && [ "$(g rev-parse -q --verify "${sha}:${file}" 2>/dev/null || echo none)" = "$(g rev-parse -q --verify "${base}:${file}" 2>/dev/null || echo none)" ]; then
      continue
    fi
    fail "The commits change ${file}; changes to .github/workflows are never pushed."
  done < <(g diff --name-only "$start" "$sha" -- .github/workflows)
fi

g push -q "$url" "${sha}:refs/heads/${branch}" 2>&1 || fail "GitHub refused the push of ${sha} to ${branch}."
echo "Pushed $(g rev-list --count "${start}..${sha}") commit(s) to ${branch}: ${sha}."
{
  echo "pushed-sha=$sha"
  if [ -n "$base" ]; then
    if g merge-base --is-ancestor "$base" "$sha"; then echo 'base-merged=true'; else echo 'base-merged=false'; fi
  fi
} >> "$AI_PUBLISH_RESULT"
