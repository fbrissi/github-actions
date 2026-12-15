#!/usr/bin/env bash
# ai-outbox <POST|PATCH|PUT|DELETE> <API path> [<JSON body file> | -]
#
# Queues one GitHub API request in AI_OUTBOX_DIR for a later job (ai-publish) that sends it with a token the agent never
# has. Not a security boundary: the publish job validates every request again.
set -euo pipefail

: "${AI_OUTBOX_DIR:?AI_OUTBOX_DIR is not set}"

usage() {
  echo 'usage: ai-outbox <POST|PATCH|PUT|DELETE> <API path> [<JSON body file> | -]' >&2
  exit 2
}

[ "$#" -ge 2 ] && [ "$#" -le 3 ] || usage
method="$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')"
case "$method" in
  POST | PATCH | PUT | DELETE) ;;
  *) usage ;;
esac
path="${2#https://api.github.com}"
path="${path#/}"
if ! [[ "$path" =~ ^[A-Za-z0-9._~%/-]+$ ]]; then
  echo "ai-outbox: '${2}' is not an API path such as repos/OWNER/REPO/issues/1/comments (no query string)." >&2
  exit 2
fi

body='null'
if [ "$#" -eq 3 ]; then
  if [ "$3" = '-' ]; then
    body="$(cat)"
  else
    body="$(cat -- "$3")"
  fi
  if command -v jq >/dev/null 2>&1; then
    if ! printf '%s' "$body" | jq -e 'type == "object"' >/dev/null 2>&1; then
      echo 'ai-outbox: the body must be one JSON object.' >&2
      exit 2
    fi
  elif command -v node >/dev/null 2>&1; then
    if ! printf '%s' "$body" | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{const v=JSON.parse(s);if(!v||typeof v!=="object"||Array.isArray(v))process.exit(1)})' 2>/dev/null; then
      echo 'ai-outbox: the body must be one JSON object.' >&2
      exit 2
    fi
  fi
fi

mkdir -p "$AI_OUTBOX_DIR"
count="$(find "$AI_OUTBOX_DIR" -maxdepth 1 -type f -name '*.json' | wc -l | tr -d ' ')"
file="$AI_OUTBOX_DIR/$(printf '%04d' "$((count + 1))").json"
printf '{"method":"%s","path":"%s","body":%s}\n' "$method" "$path" "$body" > "$file"
echo "Queued ${method} ${path} (request $((count + 1))); it is sent after this run if the workflow allows it."
