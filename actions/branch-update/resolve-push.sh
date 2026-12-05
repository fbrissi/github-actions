#!/usr/bin/env bash
# Verifies the merge commit the resolving agent made locally and publishes it: a direct fast-forward push of the target
# when the risk is low, a pull request from a new branch otherwise (or when a repository rule requires one). Never
# forces a ref. Inputs come from the environment: GH_TOKEN, GITHUB_REPOSITORY, SOURCE, TARGET, SOURCE_SHA, TARGET_SHA,
# CONFLICTS, HUMAN (`true` always opens a pull request), RISK, MENTION, REPORT_FILE, RUN_URL.
set -euo pipefail

: "${GH_TOKEN:?}" "${GITHUB_REPOSITORY:?}" "${SOURCE:?}" "${TARGET:?}" "${SOURCE_SHA:?}" "${TARGET_SHA:?}"
HUMAN="${HUMAN:-true}"
RISK="${RISK:-}"
CONFLICTS="${CONFLICTS:-}"
MENTION="${MENTION:-}"
REPORT_FILE="${REPORT_FILE:-}"
RUN_URL="${RUN_URL:-}"
OUTPUT="${GITHUB_OUTPUT:-/dev/null}"

emit() {
  echo "result=$1" >> "$OUTPUT"
  echo "pull-request-url=${2:-}" >> "$OUTPUT"
  echo "$3"
}

# The merge commit must be exactly target + source, with a clean tree and no conflict markers left in the conflicted files.
read -r _ first second extra <<< "$(git rev-list --parents -n 1 HEAD)"
if [ "$first" != "$TARGET_SHA" ] || [ "$second" != "$SOURCE_SHA" ] || [ -n "${extra:-}" ]; then
  emit failed '' "The agent's HEAD is not a merge commit of ${TARGET_SHA} and ${SOURCE_SHA}; nothing was pushed."
  exit 0
fi
if [ -n "$(git status --porcelain)" ]; then
  emit failed '' 'The work tree is not clean after the merge commit; nothing was pushed.'
  exit 0
fi
if [ -n "$CONFLICTS" ]; then
  # shellcheck disable=SC2086
  if git grep -lE '^(<<<<<<<|>>>>>>>) ' HEAD -- $CONFLICTS > /dev/null 2>&1; then
    emit failed '' 'A conflict marker is still in a conflicted file; nothing was pushed.'
    exit 0
  fi
fi

auth="$(printf 'x-access-token:%s' "$GH_TOKEN" | base64 | tr -d '\n')"
push() { git -c "http.https://github.com/.extraheader=AUTHORIZATION: basic ${auth}" push origin "$@" 2>&1; }

# The target must not have moved since the inspection.
current="$(git -c "http.https://github.com/.extraheader=AUTHORIZATION: basic ${auth}" ls-remote origin "refs/heads/${TARGET}" | cut -f1)"
if [ "$current" != "$TARGET_SHA" ]; then
  emit stale '' "${TARGET} moved to ${current:-nothing} since it was inspected (${TARGET_SHA}); run it again."
  exit 0
fi

report=''
if [ -n "$REPORT_FILE" ] && [ -f "$REPORT_FILE" ]; then
  report="$(head -c 6000 "$REPORT_FILE")"
fi
head_sha="$(git rev-parse HEAD)"
files="${CONFLICTS:-none}"

notify() {
  # The result also goes to the open pull requests whose head is the target, where their authors look.
  local body="$1" number
  for number in $(gh pr list --repo "$GITHUB_REPOSITORY" --head "$TARGET" --state open --json number --jq '.[].number'); do
    gh api "repos/${GITHUB_REPOSITORY}/issues/${number}/comments" -f body="$body" > /dev/null || echo "::warning::Could not comment on pull request #${number}."
  done
}

if [ "$HUMAN" != 'true' ]; then
  if out="$(push "HEAD:refs/heads/${TARGET}")"; then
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
if ! out="$(push "HEAD:refs/heads/${branch}")"; then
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
