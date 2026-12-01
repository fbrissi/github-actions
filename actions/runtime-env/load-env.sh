#!/usr/bin/env bash
# Exports the NAME=value lines of RUNTIME_ENV to the following steps through GITHUB_ENV, masking every value first.
# Values are never printed; errors name the line number only.
set -euo pipefail

RUNTIME_ENV="${RUNTIME_ENV:-}"
if [ -z "${RUNTIME_ENV//[[:space:]]/}" ]; then
  echo 'No runtime environment to load.'
  exit 0
fi
: "${GITHUB_ENV:?GITHUB_ENV is required}"

reserved_exact=' PATH HOME CI SHELL ENV BASH_ENV NODE_OPTIONS OPEN_AI_TOKEN '
reserved_prefixes=(GITHUB_ RUNNER_ ACTIONS_ INPUT_ STATE_ LD_ AI_ OPENCODE_ CLAUDE_ ANTHROPIC_ OPENAI_ GH_ JIRA_ SENTRY_)

reserved() {
  local prefix
  if [[ "$reserved_exact" == *" $1 "* ]]; then return 0; fi
  for prefix in "${reserved_prefixes[@]}"; do
    if [[ "$1" == "$prefix"* ]]; then return 0; fi
  done
  return 1
}

names=()
values=()
errors=0
number=0
while IFS= read -r line || [ -n "$line" ]; do
  number=$((number + 1))
  line="${line%$'\r'}"
  trimmed="${line#"${line%%[![:space:]]*}"}"
  if [ -z "$trimmed" ] || [[ "$trimmed" == '#'* ]]; then continue; fi
  if [[ "$line" != *=* ]]; then
    echo "::error::RUNTIME_ENV line ${number} is not a NAME=value line."
    errors=$((errors + 1))
    continue
  fi
  name="${line%%=*}"
  value="${line#*=}"
  if ! [[ "$name" =~ ^[A-Z_][A-Z0-9_]*$ ]]; then
    echo "::error::RUNTIME_ENV line ${number} has an invalid name; names must match ^[A-Z_][A-Z0-9_]*\$."
    errors=$((errors + 1))
    continue
  fi
  if reserved "$name"; then
    echo "::error::RUNTIME_ENV line ${number} sets the reserved variable ${name}."
    errors=$((errors + 1))
    continue
  fi
  # One pair of matching outer quotes is dropped, as in dotenv files.
  if [ "${#value}" -ge 2 ] && { [[ "$value" == \"*\" ]] || [[ "$value" == \'*\' ]]; }; then
    value="${value:1:${#value}-2}"
  fi
  names+=("$name")
  values+=("$value")
done <<< "$RUNTIME_ENV"

if [ "$errors" -gt 0 ]; then
  echo "::error::RUNTIME_ENV has ${errors} invalid line(s); nothing was exported."
  exit 1
fi
if [ "${#names[@]}" -eq 0 ]; then
  echo 'No runtime environment to load.'
  exit 0
fi

for value in "${values[@]}"; do
  if [ -n "$value" ]; then echo "::add-mask::${value}"; fi
done

for index in "${!names[@]}"; do
  value="${values[$index]}"
  delimiter="ghadelimiter_$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  if [[ "$value" == *"$delimiter"* ]]; then
    echo "::error::Could not pick a GITHUB_ENV delimiter for ${names[$index]}."
    exit 1
  fi
  printf '%s<<%s\n%s\n%s\n' "${names[$index]}" "$delimiter" "$value" "$delimiter" >> "$GITHUB_ENV"
done

echo "Loaded runtime variables: ${names[*]}"
