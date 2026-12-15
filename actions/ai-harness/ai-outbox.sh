#!/usr/bin/env bash
# ai-outbox <POST|PATCH|PUT|DELETE> <API path> [<JSON body file> | -]
# ai-outbox resolve-thread <review thread node id>
# ai-outbox reply-thread <review thread node id> <reply body file | ->
#
# Queues one GitHub API request in AI_OUTBOX_DIR for a later job (ai-publish) that sends it with a token the agent never
# has. GraphQL requests are only the canonical documents of AI_OUTBOX_MUTATIONS (ai-publish/mutations.json), the only
# ones publish accepts. Not a security boundary: the publish job validates every request again.
set -euo pipefail

: "${AI_OUTBOX_DIR:?AI_OUTBOX_DIR is not set}"

usage() {
  {
    echo 'usage: ai-outbox <POST|PATCH|PUT|DELETE> <API path> [<JSON body file> | -]'
    echo '       ai-outbox resolve-thread <review thread node id>'
    echo '       ai-outbox reply-thread <review thread node id> <reply body file | ->'
  } >&2
  exit 2
}

next_file() {
  mkdir -p "$AI_OUTBOX_DIR"
  count="$(find "$AI_OUTBOX_DIR" -maxdepth 1 -type f -name '*.json' | wc -l | tr -d ' ')"
  file="$AI_OUTBOX_DIR/$(printf '%04d' "$((count + 1))").json"
}

# A canonical GraphQL mutation with its variables, built by jq or node so every value is escaped.
graphql() {
  local name="$1" thread="$2" body="${3-}"
  : "${AI_OUTBOX_MUTATIONS:?AI_OUTBOX_MUTATIONS is not set}"
  [ -n "$thread" ] || usage
  next_file
  if command -v jq >/dev/null 2>&1; then
    jq -cn --arg name "$name" --arg thread "$thread" --arg body "$body" --slurpfile all "$AI_OUTBOX_MUTATIONS" \
      '{method: "POST", path: "graphql", body: {query: $all[0][$name].query, variables: ({threadId: $thread} + (if $name == "addPullRequestReviewThreadReply" then {body: $body} else {} end))}}' > "$file"
  elif command -v node >/dev/null 2>&1; then
    node -e 'const [file, name, thread, body] = process.argv.slice(1); const all = JSON.parse(require("fs").readFileSync(process.env.AI_OUTBOX_MUTATIONS, "utf8")); const variables = { threadId: thread, ...(name === "addPullRequestReviewThreadReply" ? { body } : {}) }; require("fs").writeFileSync(file, JSON.stringify({ method: "POST", path: "graphql", body: { query: all[name].query, variables } }) + "\n");' "$file" "$name" "$thread" "$body"
  else
    echo 'ai-outbox: a GraphQL request needs jq or node.' >&2
    exit 2
  fi
  echo "Queued ${name} (request $((count + 1))); it is sent after this run if the workflow allows it."
}

case "${1:-}" in
  resolve-thread)
    [ "$#" -eq 2 ] || usage
    graphql resolveReviewThread "$2"
    exit 0
    ;;
  reply-thread)
    [ "$#" -eq 3 ] || usage
    if [ "$3" = '-' ]; then reply="$(cat)"; else reply="$(cat -- "$3")"; fi
    [ -n "$reply" ] || usage
    graphql addPullRequestReviewThreadReply "$2" "$reply"
    exit 0
    ;;
esac

[ "$#" -ge 2 ] && [ "$#" -le 3 ] || usage
method="$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')"
case "$method" in
  POST | PATCH | PUT | DELETE) ;;
  *) usage ;;
esac
path="${2#https://api.github.com}"
path="${path#/}"
if [ "$path" = 'graphql' ]; then
  echo 'ai-outbox: queue GraphQL with ai-outbox resolve-thread or reply-thread; other GraphQL requests are never sent.' >&2
  exit 2
fi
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

next_file
printf '{"method":"%s","path":"%s","body":%s}\n' "$method" "$path" "$body" > "$file"
echo "Queued ${method} ${path} (request $((count + 1))); it is sent after this run if the workflow allows it."
