#!/usr/bin/env bash
# Gives the checked-out pull request head the base branch, the local branch names a reviewer expects, and any commit of
# an earlier review (EXTRA_SHAS, whitespace-separated), which a force push can leave out of the clone.
set -euo pipefail

: "${BASE_REF:?}" "${BASE_SHA:?}" "${HEAD_REF:?}" "${HEAD_SHA:?}" "${GITHUB_REPOSITORY:?}"
url="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY}.git"

if [ "$(git rev-parse --is-shallow-repository)" = 'true' ]; then
  git fetch --no-tags --unshallow origin
fi

git remote add review-base "$url"
git fetch --no-tags --force review-base "refs/heads/${BASE_REF}:refs/remotes/origin/${BASE_REF}"
missing=()
for sha in ${EXTRA_SHAS:-}; do
  if ! git cat-file -e "${sha}^{commit}" 2>/dev/null; then missing+=("$sha"); fi
done
# One fetch for all of them. It fails as a whole when a single commit is gone, so then each one is tried alone.
if [ "${#missing[@]}" -gt 0 ] && ! git fetch --no-tags review-base "${missing[@]}"; then
  for sha in "${missing[@]}"; do
    if ! git fetch --no-tags review-base "$sha"; then
      echo "::warning::Commit ${sha} of an earlier review could not be fetched, so that review excludes nothing."
    fi
  done
fi
git update-ref "refs/remotes/origin/${BASE_REF}" "$BASE_SHA"
git update-ref "refs/remotes/origin/${HEAD_REF}" "$HEAD_SHA"
git update-ref "refs/heads/${BASE_REF}" "$BASE_SHA"
git update-ref "refs/heads/${HEAD_REF}" "$HEAD_SHA"
git remote remove review-base
git remote set-url origin "$url"

if ! git merge-base "$BASE_SHA" "$HEAD_SHA" >/dev/null; then
  echo "::error::No merge base between ${BASE_REF} (${BASE_SHA}) and ${HEAD_REF} (${HEAD_SHA})."
  exit 1
fi

# The skill comes from the base commit, so a pull request cannot rewrite its own reviewer.
if [ -n "${BASE_SKILLS_PATH:-}" ]; then
  skill_path="${BASE_SKILLS_PATH%/}/review-changes"
  if ! git cat-file -e "${BASE_SHA}:${skill_path}/SKILL.md" 2>/dev/null; then
    echo "::error::${skill_path}/SKILL.md does not exist on the base commit ${BASE_SHA}."
    exit 1
  fi
  skills_dir="$RUNNER_TEMP/base-skills"
  rm -rf "$skills_dir"
  mkdir -p "$skills_dir"
  git archive "$BASE_SHA" "$skill_path" | tar -x -C "$skills_dir"
  echo "skills-dir=$skills_dir/${BASE_SKILLS_PATH%/}" >> "$GITHUB_OUTPUT"
fi
