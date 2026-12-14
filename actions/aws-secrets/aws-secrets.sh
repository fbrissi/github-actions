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

# TARGET=SOURCE lines: exporting TARGET reads the JSON key SOURCE. One map can serve every load step of a workflow, so
# lines for keys this step does not export are validated but not used. Errors name the line number only.
map_targets=()
map_sources=()
number=0
while IFS= read -r line || [ -n "$line" ]; do
  number=$((number + 1))
  line="${line%$'\r'}"
  [ -n "${line//[[:space:]]/}" ] || continue
  if [[ "$line" != *=* ]]; then
    echo "::error::Map line $number is not a TARGET=SOURCE line."
    invalid=$((invalid + 1))
    continue
  fi
  target="${line%%=*}"
  source="${line#*=}"
  target="${target#"${target%%[![:space:]]*}"}"
  target="${target%"${target##*[![:space:]]}"}"
  source="${source#"${source%%[![:space:]]*}"}"
  source="${source%"${source##*[![:space:]]}"}"
  if ! [[ "$target" =~ ^[A-Z][A-Z0-9_]*$ ]] || ! [[ "$source" =~ ^[A-Z][A-Z0-9_]*$ ]]; then
    echo "::error::Map line $number has an invalid name; TARGET and SOURCE must match ^[A-Z][A-Z0-9_]*\$."
    invalid=$((invalid + 1))
    continue
  fi
  for existing in ${map_targets[@]+"${map_targets[@]}"}; do
    if [ "$existing" = "$target" ]; then
      echo "::error::Map line $number repeats the target $target."
      invalid=$((invalid + 1))
      continue 2
    fi
  done
  map_targets+=("$target")
  map_sources+=("$source")
done <<<"${AWS_SECRETS_MAP:-}"

if [ "$invalid" -gt 0 ]; then
  echo "::error::$invalid invalid map line(s); nothing was exported."
  exit 1
fi

source_of() {
  local index
  for index in ${map_targets[@]+"${!map_targets[@]}"}; do
    if [ "${map_targets[$index]}" = "$1" ]; then
      printf '%s' "${map_sources[$index]}"
      return
    fi
  done
  printf '%s' "$1"
}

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
mapped=()
for key in "${keys[@]}"; do
  source=$(source_of "$key")
  [ "$source" = "$key" ] || mapped+=("$key<-$source")
  if ! jq -e --arg key "$source" 'has($key) and .[$key] != null' >/dev/null 2>&1 <<<"$secret"; then
    missing+=("$source")
    continue
  fi
  # A trailing newline marks the end, so command substitution keeps the value's own trailing newlines.
  value=$(jq -r --arg key "$source" '(.[$key] | if type == "string" then . else tojson end) + "\n."' <<<"$secret")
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
if [ "${#mapped[@]}" -gt 0 ]; then
  echo "Mapped (target<-source): ${mapped[*]}"
fi
if [ "${#missing[@]}" -gt 0 ]; then
  echo "Not in the secret (skipped): ${missing[*]}"
fi
