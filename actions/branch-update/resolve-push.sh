#!/usr/bin/env bash
# Verifies the merge commit the resolving agent made locally and publishes it: a direct fast-forward push of the target
# when the risk is low, a pull request from a new branch otherwise (or when a repository rule requires one). Never
# forces a ref. Inputs come from the environment: GH_TOKEN, GITHUB_REPOSITORY, SOURCE, TARGET, SOURCE_SHA, TARGET_SHA,
# CONFLICTS, HUMAN (`true` always opens a pull request), RISK, MENTION, REPORT_FILE, RUN_URL, and optionally PUSH_URL
# (default: the repository over HTTPS) and AGENT_REPOSITORY (default: the current directory, the agent's checkout).
#
# The agent controlled the checkout, so its `.git` (config, hooks, filters) is never trusted: git never runs there with
# the token. The agent's HEAD commit is fetched into a fresh repository (no templates, no system or global config) and
# verified and pushed from there. Only committed content is published, so the state of the agent's work tree is not read.
set -euo pipefail

: "${GH_TOKEN:?}" "${GITHUB_REPOSITORY:?}" "${SOURCE:?}" "${TARGET:?}" "${SOURCE_SHA:?}" "${TARGET_SHA:?}"
HUMAN="${HUMAN:-true}"
RISK="${RISK:-}"
CONFLICTS="${CONFLICTS:-}"
MENTION="${MENTION:-}"
REPORT_FILE="${REPORT_FILE:-}"
RUN_URL="${RUN_URL:-}"
OUTPUT="${GITHUB_OUTPUT:-/dev/null}"
PUSH_URL="${PUSH_URL:-https://github.com/${GITHUB_REPOSITORY}.git}"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null

emit() {
  echo "result=$1" >> "$OUTPUT"
  echo "pull-request-url=${2:-}" >> "$OUTPUT"
  echo "$3"
}

# Take the agent's HEAD commit into a fresh repository. Reading the agent's repository here runs no hook or filter: only
# `git-upload-pack` runs there, and it ignores the repository's own `uploadpack.*` command settings.
workspace="${AGENT_REPOSITORY:-$PWD}"
clean="$(mktemp -d)"
trap 'rm -rf "$clean"' EXIT
git init -q --bare --template= "$clean"
if ! git -C "$clean" fetch -q --no-tags "$workspace" HEAD 2> /dev/null; then
  emit failed '' "Could not read the agent's HEAD; nothing was pushed."
  exit 0
fi
head_sha="$(git -C "$clean" rev-parse --verify 'FETCH_HEAD^{commit}')"
clean_git() { git -C "$clean" "$@"; }

# The merge commit must be exactly target + source, with no conflict markers left in the conflicted files.
read -r _ first second extra <<< "$(clean_git rev-list --parents -n 1 "$head_sha")"
if [ "$first" != "$TARGET_SHA" ] || [ "$second" != "$SOURCE_SHA" ] || [ -n "${extra:-}" ]; then
  emit failed '' "The agent's HEAD is not a merge commit of ${TARGET_SHA} and ${SOURCE_SHA}; nothing was pushed."
  exit 0
fi
if [ -n "$CONFLICTS" ]; then
  # shellcheck disable=SC2086
  if clean_git grep -lE '^(<<<<<<<|>>>>>>>) ' "$head_sha" -- $CONFLICTS > /dev/null 2>&1; then
    emit failed '' 'A conflict marker is still in a conflicted file; nothing was pushed.'
    exit 0
  fi
fi

auth="$(printf 'x-access-token:%s' "$GH_TOKEN" | base64 | tr -d '\n')"
push() { clean_git -c "http.https://github.com/.extraheader=AUTHORIZATION: basic ${auth}" push "$PUSH_URL" "$@" 2>&1; }

# The target must not have moved since the inspection.
current="$(clean_git -c "http.https://github.com/.extraheader=AUTHORIZATION: basic ${auth}" ls-remote "$PUSH_URL" "refs/heads/${TARGET}" | cut -f1)"
if [ "$current" != "$TARGET_SHA" ]; then
  emit stale '' "${TARGET} moved to ${current:-nothing} since it was inspected (${TARGET_SHA}); run it again."
  exit 0
fi

report=''
if [ -n "$REPORT_FILE" ] && [ -f "$REPORT_FILE" ]; then
  report="$(head -c 6000 "$REPORT_FILE")"
fi
files="${CONFLICTS:-none}"

notify() {
  # The result also goes to the open pull requests whose head is the target, where their authors look.
  local body="$1" number
  for number in $(gh pr list --repo "$GITHUB_REPOSITORY" --head "$TARGET" --state open --json number --jq '.[].number'); do
    gh api "repos/${GITHUB_REPOSITORY}/issues/${number}/comments" -f body="$body" > /dev/null || echo "::warning::Could not comment on pull request #${number}."
  done
}

if [ "$HUMAN" != 'true' ]; then
  if out="$(push "${head_sha}:refs/heads/${TARGET}")"; then
    emit resolved '' "Resolved the conflicts of ${SOURCE} into ${TARGET} (risk ${RISK}): merge commit ${head_sha}."
    notify "<!-- branch-update source=${SOURCE} target=${TARGET} -->
\`${SOURCE}\` → \`${TARGET}\`: the agent resolved the conflicts (${files}) with a merge commit ${head_sha:0:7}, risk ${RISK} of 5. ${RUN_URL:+Run: ${RUN_URL}}"
    exit 0
  fi
  if ! printf '%s' "$out" | grep -qiE 'rule|protected|pull request'; then
    emit blocked '' "GitHub refused the push to ${TARGET}: ${out}"
    exit 0
  fi
  echo "A repository rule requires a pull request for ${TARGET}; opening one."
fi

branch="branch-update/${TARGET//\//-}-${SOURCE//\//-}-${head_sha:0:7}"
if ! out="$(push "${head_sha}:refs/heads/${branch}")"; then
  emit blocked '' "GitHub refused the push of ${branch}: ${out}"
  exit 0
fi
body_file="$(mktemp)"
{
  echo "<!-- branch-update-pull-request source=${SOURCE} target=${TARGET} -->"
  echo "${MENTION:+${MENTION} }Branch Update could not bring \`${SOURCE}\` into \`${TARGET}\` on its own (conflicts or an unsafe verdict). The agent resolved it with a merge commit; the risk it rated is **${RISK:-not rated}** of 5, so a person reviews it before it lands."
  echo
  echo "Conflicted files: ${files}."
  echo "Merge it with a merge commit (not squash or rebase), so \`${TARGET}\` keeps the commits of \`${SOURCE}\` and is not reported behind again."
  if [ -n "$report" ]; then
    printf '\n<details><summary>Agent report</summary>\n\n%s\n\n</details>\n' "$report"
  fi
  if [ -n "$RUN_URL" ]; then echo; echo "Run: ${RUN_URL}"; fi
} > "$body_file"
url="$(gh pr list --repo "$GITHUB_REPOSITORY" --head "$branch" --base "$TARGET" --state open --json url --jq '.[0].url // empty')"
if [ -z "$url" ]; then
  url="$(gh pr create --repo "$GITHUB_REPOSITORY" --base "$TARGET" --head "$branch" --title "chore: merge ${SOURCE} into ${TARGET}" --body-file "$body_file")"
fi
emit pull-request "$url" "Opened ${url} for the review of the resolution (risk ${RISK:-not rated})."
notify "<!-- branch-update source=${SOURCE} target=${TARGET} -->
${MENTION:+${MENTION} }\`${SOURCE}\` → \`${TARGET}\`: the agent resolved the conflicts (${files}), risk ${RISK:-not rated} of 5, and opened ${url} for review. ${RUN_URL:+Run: ${RUN_URL}}"
