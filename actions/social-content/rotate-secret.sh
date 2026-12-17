#!/usr/bin/env bash
# Saves a rotated credential back to a repository Actions secret, outside any agent: the publisher wrote the new value
# to SOCIAL_SECRET_FILE (X rotates its OAuth 2.0 refresh token on every refresh), and this step masks it and stores it
# with `gh secret set`, which encrypts it with the repository public key (libsodium sealed box). GH_TOKEN must be a
# GitHub App token with the "Secrets: write" repository permission. No file: nothing was refreshed, nothing to do.
# SOCIAL_SECRET_OPTIONAL=true (Threads: the stored token keeps working until it expires) turns a failed save into a
# warning and exit 0; the `rotated=failed` output still tells the report.
# With SOCIAL_SECRET_AWS_ID, the value goes instead to the SOCIAL_SECRET_NAME key of that AWS Secrets Manager JSON secret
# (put-secret-value, the other keys kept), with the AWS_* credentials of the step; the value only ever passes through
# stdin and private temporary files, never a command line or the log.
set -euo pipefail

name="${SOCIAL_SECRET_NAME:?SOCIAL_SECRET_NAME is required}"
file="${SOCIAL_SECRET_FILE:?SOCIAL_SECRET_FILE is required}"
repo="${GH_REPO:?GH_REPO is required}"
optional="${SOCIAL_SECRET_OPTIONAL:-false}"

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

# A failed save: loud for a credential the rotation killed (X), a warning when the stored one still works (Threads).
not_saved() {
  output failed
  if [ "$optional" = 'true' ]; then
    echo "::warning::${name} was refreshed but $1, so it was not saved. The stored ${name} keeps working until it expires; fix the secrets GitHub App before then."
    exit 0
  fi
  echo "::error::${name} was rotated but $1, so the new value was not saved and the stored one no longer works. Authorize again and update the ${name} secret."
  exit 1
}

if [ -n "${SOCIAL_SECRET_AWS_ID:-}" ]; then
  region="${SOCIAL_SECRET_AWS_REGION:-us-east-1}"
  if [ -z "${AWS_ACCESS_KEY_ID:-}" ]; then
    not_saved 'the AWS role to write the secret could not be assumed (check aws-role-to-assume and its trust)'
  fi
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  chmod 700 "$work"
  if ! aws secretsmanager get-secret-value --region "$region" --secret-id "$SOCIAL_SECRET_AWS_ID" \
    --query SecretString --output text > "$work/current" 2> "$work/err"; then
    cat "$work/err" >&2 || true
    not_saved 'the AWS secret could not be read'
  fi
  if ! jq -e 'type == "object"' "$work/current" > /dev/null 2>&1; then
    not_saved 'the AWS secret is not a JSON object'
  fi
  if ! printf '%s' "$value" | jq -Rs --arg name "$name" --slurpfile current "$work/current" \
    '$current[0] + {($name): .}' > "$work/next"; then
    not_saved 'the new AWS secret value could not be built'
  fi
  if ! aws secretsmanager put-secret-value --region "$region" --secret-id "$SOCIAL_SECRET_AWS_ID" \
    --secret-string "file://$work/next" > /dev/null 2> "$work/err"; then
    cat "$work/err" >&2 || true
    not_saved 'the AWS secret could not be written'
  fi
  echo "Saved the new ${name} to AWS Secrets Manager."
  output true
  exit 0
fi

if [ -z "${GH_TOKEN:-}" ]; then
  not_saved 'no GitHub App token with Secrets write is available (set secrets-app-client-id and SECRETS_APP_PRIVATE_KEY)'
fi
if ! printf '%s' "$value" | gh secret set "$name" --repo "$repo" > /dev/null 2> "${RUNNER_TEMP:-/tmp}/rotate-secret.err"; then
  # gh never prints the value, and the runner masks it anyway.
  cat "${RUNNER_TEMP:-/tmp}/rotate-secret.err" >&2 || true
  rm -f "${RUNNER_TEMP:-/tmp}/rotate-secret.err"
  not_saved 'the repository secret could not be written'
fi
rm -f "${RUNNER_TEMP:-/tmp}/rotate-secret.err"
echo "Saved the new ${name}."
output true
