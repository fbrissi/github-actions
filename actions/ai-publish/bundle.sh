#!/usr/bin/env bash
# `prepare`: fetches the AI_PUBLISH_REFS branches into a fresh bare repository (no checkout, no hook, no filter, so nothing
# from the branches runs here) and bundles them to AI_PUBLISH_DIR/repo.bundle for the agent's job, whose token cannot
# read the repository. Writes the bundled branches and their commits to AI_PUBLISH_DIR/refs.txt.
set -euo pipefail

: "${AI_PUBLISH_DIR:?}" "${GITHUB_REPOSITORY:?}"
refs="${AI_PUBLISH_REFS:-}"
[ -n "$refs" ] || exit 0
: "${GITHUB_TOKEN:?github-token is required to bundle refs}"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0

url="${AI_PUBLISH_URL:-https://github.com/${GITHUB_REPOSITORY}.git}"
auth="$(printf 'x-access-token:%s' "$GITHUB_TOKEN" | base64 | tr -d '\n')"
repo="$(mktemp -d)"
trap 'rm -rf "$repo"' EXIT
git init -q --bare --template= "$repo"
specs=()
for ref in $refs; do
  if ! git check-ref-format --branch "$ref" >/dev/null 2>&1; then
    echo "::error::Invalid branch name '${ref}'."
    exit 1
  fi
  specs+=("+refs/heads/${ref}:refs/heads/${ref}")
done
git -C "$repo" -c "http.https://github.com/.extraheader=AUTHORIZATION: basic ${auth}" fetch -q --no-tags "$url" "${specs[@]}"
names=()
: > "$AI_PUBLISH_DIR/refs.txt"
for ref in $refs; do
  names+=("refs/heads/${ref}")
  printf '%s %s\n' "$ref" "$(git -C "$repo" rev-parse "refs/heads/${ref}")" >> "$AI_PUBLISH_DIR/refs.txt"
done
git -C "$repo" bundle create -q "$AI_PUBLISH_DIR/repo.bundle" "${names[@]}"
echo "Bundled ${refs} ($(du -h "$AI_PUBLISH_DIR/repo.bundle" | cut -f1))."
