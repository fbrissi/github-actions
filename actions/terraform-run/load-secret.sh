#!/usr/bin/env bash
# Exports the keys of one AWS Secrets Manager JSON secret as environment variables for the next steps, masking every
# value first. Used for provider credentials that a Terraform root cannot read through an ephemeral resource.
set -euo pipefail

: "${TF_RUN_ENV_SECRET_ID:?}" "${TF_RUN_STATE_REGION:?}"

secret=$(aws secretsmanager get-secret-value --region "$TF_RUN_STATE_REGION" --secret-id "$TF_RUN_ENV_SECRET_ID" \
  --query SecretString --output text)
if ! jq -e 'type == "object"' >/dev/null <<<"$secret"; then
  echo "::error::Secret $TF_RUN_ENV_SECRET_ID is not a JSON object."
  exit 1
fi

while IFS= read -r key; do
  if [[ ! "$key" =~ ^[A-Z_][A-Z0-9_]*$ ]] || [[ "$key" =~ ^(GITHUB_|RUNNER_|ACTIONS_|AWS_|PATH$|HOME$) ]]; then
    echo "::error::Secret key '$key' is not an allowed environment variable name."
    exit 1
  fi
  value=$(jq -r --arg key "$key" '.[$key] | if type == "string" then . else tojson end' <<<"$secret")
  while IFS= read -r line; do
    [ -n "$line" ] && echo "::add-mask::$line"
  done <<<"$value"
  delimiter="EOF_$(openssl rand -hex 16)"
  printf '%s<<%s\n%s\n%s\n' "$key" "$delimiter" "$value" "$delimiter" >>"$GITHUB_ENV"
done < <(jq -r 'keys[]' <<<"$secret")
