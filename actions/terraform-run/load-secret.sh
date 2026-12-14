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

# Every value line also goes to a private file that terraform-pr redacts from comments: masks cover only the log.
values_file="$RUNNER_TEMP/terraform-secret-values"
(umask 077 && touch "$values_file")

while IFS= read -r key; do
  # Only Terraform input variables: names such as TF_LOG, TF_CLI_ARGS, BASH_ENV, or NODE_OPTIONS change how later
  # steps run or what they print. Declare credential variables `ephemeral = true`: a saved plan then neither stores
  # them nor reuses the plan's value at apply, so the apply reads its own secret.
  if [[ ! "$key" =~ ^TF_VAR_[A-Za-z0-9_]+$ ]]; then
    echo "::error::Secret key '$key' is not allowed; keys must be Terraform variables (TF_VAR_<name>)."
    exit 1
  fi
  value=$(jq -r --arg key "$key" '.[$key] | if type == "string" then . else tojson end' <<<"$secret")
  while IFS= read -r line; do
    if [ -n "$line" ]; then
      echo "::add-mask::$line"
      printf '%s\n' "$line" >>"$values_file"
    fi
  done <<<"$value"
  delimiter="EOF_$(openssl rand -hex 16)"
  printf '%s<<%s\n%s\n%s\n' "$key" "$delimiter" "$value" "$delimiter" >>"$GITHUB_ENV"
done < <(jq -r 'keys[]' <<<"$secret")
