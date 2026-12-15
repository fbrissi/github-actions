#!/usr/bin/env bash
# `checkout`: when `prepare` bundled branches, replaces the workspace with a clone of AI_PUBLISH_DIR/repo.bundle and
# checks out AI_PUBLISH_REF (the first bundled branch when empty), with every bundled branch under refs/remotes/origin/
# and origin pointing at the repository, like actions/checkout with fetch-depth 0. Without a bundle, it does nothing:
# the context files were downloaded.
set -euo pipefail

: "${AI_PUBLISH_DIR:?}" "${GITHUB_WORKSPACE:?}" "${GITHUB_REPOSITORY:?}"
bundle="$AI_PUBLISH_DIR/repo.bundle"
if [ ! -f "$AI_PUBLISH_DIR/refs.txt" ]; then
  echo 'The agent context has no repository; only its files were downloaded.'
  exit 0
fi
[ -f "$bundle" ] || { echo '::error::The agent context has no repository bundle.'; exit 1; }
ref="${AI_PUBLISH_REF:-}"
if [ -z "$ref" ]; then
  ref="$(head -n 1 "$AI_PUBLISH_DIR/refs.txt" | cut -d' ' -f1)"
fi
sha="$(awk -v ref="$ref" '$1 == ref { print $2 }' "$AI_PUBLISH_DIR/refs.txt")"
if [ -z "$sha" ]; then
  echo "::error::${ref} is not in the agent context."
  exit 1
fi

cd "$GITHUB_WORKSPACE"
find . -mindepth 1 -maxdepth 1 -exec rm -rf {} +
git init -q
git fetch -q --no-tags "$bundle" '+refs/heads/*:refs/remotes/origin/*'
git remote add origin "${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY}.git"
git checkout -q -B "$ref" "$sha"
git branch -q --set-upstream-to "origin/${ref}" "$ref"
echo "Checked out ${ref} at ${sha} from the agent context."
