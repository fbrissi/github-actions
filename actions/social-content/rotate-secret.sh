#!/usr/bin/env bash
# Saves a rotated credential back to a repository Actions secret, outside any agent: the publisher wrote the new value
# to SOCIAL_SECRET_FILE (X rotates its OAuth 2.0 refresh token on every refresh), and this step masks it and stores it
# with `gh secret set`, which encrypts it with the repository public key (libsodium sealed box). GH_TOKEN must be a
# GitHub App token with the "Secrets: write" repository permission. No file: nothing was refreshed, nothing to do.
set -euo pipefail

name="${SOCIAL_SECRET_NAME:?SOCIAL_SECRET_NAME is required}"
file="${SOCIAL_SECRET_FILE:?SOCIAL_SECRET_FILE is required}"
repo="${GH_REPO:?GH_REPO is required}"

if ! [[ "$name" =~ ^[A-Z_][A-Z0-9_]*$ ]]; then
  echo "::error::Invalid secret name '${name}'."
  exit 1
fi
output() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "rotated=$1" >> "$GITHUB_OUTPUT"
  fi
}
if [ ! -s "$file" ]; then
  echo "No new ${name} was written; nothing to save."
  output false
  exit 0
fi

value="$(tr -d '\r\n' < "$file")"
rm -f "$file"
if [ -z "$value" ]; then
  echo "No new ${name} was written; nothing to save."
  output false
  exit 0
fi
echo "::add-mask::${value}"

if [ -z "${GH_TOKEN:-}" ]; then
  echo "::error::${name} was rotated but no GitHub App token with Secrets write is available, so the new value was not saved and the stored one no longer works. Authorize again and update the ${name} secret, and set secrets-app-client-id and SECRETS_APP_PRIVATE_KEY."
  output failed
  exit 1
fi
if ! printf '%s' "$value" | gh secret set "$name" --repo "$repo" > /dev/null 2> "${RUNNER_TEMP:-/tmp}/rotate-secret.err"; then
  # gh never prints the value, and the runner masks it anyway.
  cat "${RUNNER_TEMP:-/tmp}/rotate-secret.err" >&2 || true
  rm -f "${RUNNER_TEMP:-/tmp}/rotate-secret.err"
  echo "::error::${name} was rotated but could not be saved to the repository secret, so the stored one no longer works. Authorize again and update the ${name} secret."
  output failed
  exit 1
fi
rm -f "${RUNNER_TEMP:-/tmp}/rotate-secret.err"
echo "Saved the new ${name}."
output true
