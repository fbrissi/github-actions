#!/usr/bin/env bash
# Exports the listed keys of one AWS Secrets Manager JSON secret to the following steps through GITHUB_ENV, masking
# every value line first. Keys missing from the secret are skipped. Values are never printed; logs name keys only.
set -euo pipefail

: "${AWS_SECRETS_ID:?AWS_SECRETS_ID is required}"
: "${AWS_SECRETS_REGION:?AWS_SECRETS_REGION is required}"
: "${GITHUB_ENV:?GITHUB_ENV is required}"

for tool in aws jq; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "::error::$tool is required on the runner."
    exit 1
  fi
done

keys=()
invalid=0
while IFS= read -r key; do
  key="${key#"${key%%[![:space:]]*}"}"
  key="${key%"${key##*[![:space:]]}"}"
  [ -n "$key" ] || continue
  if ! [[ "$key" =~ ^[A-Z][A-Z0-9_]*$ ]]; then
    echo "::error::Key '$key' is not allowed; keys must match ^[A-Z][A-Z0-9_]*\$."
    invalid=$((invalid + 1))
    continue
  fi
  keys+=("$key")
done < <(printf '%s\n' "${AWS_SECRETS_KEYS:-}" | tr ',' '\n')

if [ "$invalid" -gt 0 ]; then
  echo "::error::$invalid invalid key name(s); nothing was exported."
  exit 1
fi
if [ "${#keys[@]}" -eq 0 ]; then
  echo '::error::No keys to export; set the keys input.'
  exit 1
fi

if ! secret=$(aws secretsmanager get-secret-value --region "$AWS_SECRETS_REGION" --secret-id "$AWS_SECRETS_ID" \
  --query SecretString --output text); then
  echo '::error::Could not read the secret from AWS Secrets Manager.'
  exit 1
fi
if ! jq -e -s 'length == 1 and (.[0] | type == "object")' >/dev/null 2>&1 <<<"$secret"; then
  echo '::error::The secret is not a JSON object.'
  exit 1
fi

names=()
values=()
missing=()
for key in "${keys[@]}"; do
  if ! jq -e --arg key "$key" 'has($key) and .[$key] != null' >/dev/null 2>&1 <<<"$secret"; then
    missing+=("$key")
    continue
  fi
  # A trailing newline marks the end, so command substitution keeps the value's own trailing newlines.
  value=$(jq -r --arg key "$key" '(.[$key] | if type == "string" then . else tojson end) + "\n."' <<<"$secret")
  value="${value%.}"
  value="${value%$'\n'}"
  names+=("$key")
  values+=("$value")
done

if [ "${#names[@]}" -eq 0 ]; then
  echo 'Exported from AWS Secrets Manager: none'
else
  # Mask every value line before any value reaches GITHUB_ENV. Workflow command data is percent-decoded, so `%` and
  # carriage returns are encoded to mask the literal text.
  for value in "${values[@]}"; do
    while IFS= read -r line || [ -n "$line" ]; do
      line="${line%$'\r'}"
      if [ -n "${line//[[:space:]]/}" ]; then
        line="${line//%/%25}"
        line="${line//$'\r'/%0D}"
        echo "::add-mask::$line"
      fi
    done <<<"$value"
  done

  for index in "${!names[@]}"; do
    value="${values[$index]}"
    delimiter="ghadelimiter_$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
    if [[ "$value" == *"$delimiter"* ]]; then
      echo "::error::Could not pick a GITHUB_ENV delimiter for ${names[$index]}."
      exit 1
    fi
    printf '%s<<%s\n%s\n%s\n' "${names[$index]}" "$delimiter" "$value" "$delimiter" >>"$GITHUB_ENV"
  done
  echo "Exported from AWS Secrets Manager: ${names[*]}"
fi
if [ "${#missing[@]}" -gt 0 ]; then
  echo "Not in the secret (skipped): ${missing[*]}"
fi
