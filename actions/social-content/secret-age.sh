#!/usr/bin/env bash
# Reads when a repository Actions secret was last updated (metadata only, never the value) with a GitHub App token
# that has Secrets read, so a publisher can tell how old a stored token is (Threads: skip the refresh under 24 hours,
# remind before the 60 days run out). Outputs `updated-at` (ISO time) and `days-left` (SOCIAL_SECRET_LIFETIME_DAYS
# minus the age). When the age cannot be read both stay empty and the run goes on with a warning.
# With SOCIAL_SECRET_AWS_ID, the time is the LastChangedDate of that AWS Secrets Manager secret (describe-secret, metadata
# only), read with the AWS_* credentials of the step.
set -euo pipefail

name="${SOCIAL_SECRET_NAME:?SOCIAL_SECRET_NAME is required}"
repo="${GH_REPO:?GH_REPO is required}"
lifetime="${SOCIAL_SECRET_LIFETIME_DAYS:-60}"

if ! [[ "$name" =~ ^[A-Z_][A-Z0-9_]*$ ]]; then
  echo "::error::Invalid secret name '${name}'."
  exit 1
fi
if ! [[ "$lifetime" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::Invalid secret lifetime '${lifetime}'."
  exit 1
fi
output() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    {
      echo "updated-at=$1"
      echo "days-left=$2"
    } >> "$GITHUB_OUTPUT"
  fi
}

if [ -n "${SOCIAL_SECRET_AWS_ID:-}" ]; then
  if [ -z "${AWS_ACCESS_KEY_ID:-}" ]; then
    echo "::warning::The AWS role to read ${name} could not be assumed; its age is unknown."
    output '' ''
    exit 0
  fi
  if ! updated="$(aws secretsmanager describe-secret --region "${SOCIAL_SECRET_AWS_REGION:-us-east-1}" \
    --secret-id "$SOCIAL_SECRET_AWS_ID" --query LastChangedDate --output text 2> /dev/null)" \
    || [ -z "$updated" ] || [ "$updated" = 'None' ]; then
    echo "::warning::Could not read when the AWS secret of ${name} last changed; its age is unknown."
    output '' ''
    exit 0
  fi
elif [ -z "${GH_TOKEN:-}" ]; then
  echo "::warning::No GitHub App token with Secrets read; the age of ${name} is unknown."
  output '' ''
  exit 0
elif ! updated="$(gh api "repos/${repo}/actions/secrets/${name}" --jq .updated_at 2> /dev/null)" || [ -z "$updated" ]; then
  echo "::warning::Could not read when ${name} was last updated; its age is unknown."
  output '' ''
  exit 0
fi
# Normalized to UTC ISO time, since the AWS CLI prints microseconds and an offset.
if ! age="$(node -e '
  const [updated, lifetime] = process.argv.slice(1);
  const at = Date.parse(updated);
  if (Number.isNaN(at)) process.exit(1);
  console.log(new Date(at).toISOString(), Math.floor((at + Number(lifetime) * 86400000 - Date.now()) / 86400000));
' "$updated" "$lifetime")"; then
  echo "::warning::${name} has an unreadable update time '${updated}'; its age is unknown."
  output '' ''
  exit 0
fi
read -r updated days_left <<< "$age"
echo "${name} was updated at ${updated}; about ${days_left} days left."
output "$updated" "$days_left"
