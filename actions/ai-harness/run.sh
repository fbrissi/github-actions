#!/usr/bin/env bash
# Runs one non-interactive prompt with the harness resolved by action.yml.
set -euo pipefail

# shellcheck source=checkout-agent.sh disable=SC1091
source "$(dirname "${BASH_SOURCE[0]}")/checkout-agent.sh"

: "${AI_HARNESS:?AI_HARNESS is required}"
: "${AI_PROMPT:?AI_PROMPT is required}"
: "${AI_OUTPUT_FILE:?AI_OUTPUT_FILE is required}"
timeout_minutes="${AI_TIMEOUT_MINUTES:-25}"

if ! [[ "$timeout_minutes" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::timeout-minutes must be a positive integer, got '${timeout_minutes}'."
  exit 1
fi

# Defense in depth only: the agent does not inherit the OIDC token request variables. It is no boundary (a process can
# read its parent's environment through /proc, and hosted runners allow sudo); the boundary is the trust of the AWS role.
unset ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN

# Empty credentials must not shadow another authentication method.
for name in OPENAI_API_KEY ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN GITHUB_TOKEN GH_TOKEN; do
  if [ -z "${!name:-}" ]; then
    unset "$name"
  fi
done

if [ -n "${AI_OUTBOX_DIR:-}" ]; then
  mkdir -p "$AI_OUTBOX_DIR"
  outbox_bin="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ai-outbox-bin.XXXXXX")"
  install -m 0755 "$(dirname "${BASH_SOURCE[0]}")/ai-outbox.sh" "$outbox_bin/ai-outbox"
  AI_OUTBOX_MUTATIONS="$(cd "$(dirname "${BASH_SOURCE[0]}")/../ai-publish" && pwd)/mutations.json"
  export AI_OUTBOX_DIR AI_OUTBOX_MUTATIONS PATH="$outbox_bin:$PATH"
  AI_PROMPT="${AI_PROMPT}"$'\n\n'"GitHub is read-only in this run: GitHub rejects every change you make with gh, git push, or the API. Queue each change instead, with \`ai-outbox <POST|PATCH|PUT|DELETE> <API path> [<JSON body file> | -]\`: for example \`ai-outbox POST repos/${GH_REPO:-OWNER/REPO}/pulls/12/reviews review.json\` instead of \`gh api -X POST repos/${GH_REPO:-OWNER/REPO}/pulls/12/reviews --input review.json\`, or \`printf '%s' '{\"body\":\"...\"}' | ai-outbox POST repos/${GH_REPO:-OWNER/REPO}/issues/12/comments -\`. To resolve a review thread, run \`ai-outbox resolve-thread <thread node id>\`; to reply in one, \`ai-outbox reply-thread <thread node id> <reply file | ->\`: no other GraphQL request is sent. After you finish, another job sends the queued requests in order, only those this workflow allows: nothing you queue happens before you stop and you get no response, so never wait for it or read it back, and count a queued request as done. Commit code changes locally and never push: the workflow publishes your commits after you finish."
fi

if [ -n "${AI_INSTRUCTIONS:-}" ]; then
  AI_PROMPT="${AI_PROMPT}"$'\n\n'"Additional instructions for this run:"$'\n'"${AI_INSTRUCTIONS}"
fi

mkdir -p "$(dirname "$AI_OUTPUT_FILE")"

# rtk keeps its history and recall databases (the latter holds raw command output) in the per-run directory that the
# report step removes, never under HOME.
export RTK_TELEMETRY_DISABLED=1
if [ -n "${AI_RTK_DIR:-}" ]; then
  export RTK_DB_PATH="$AI_RTK_DIR/history.db" RTK_RECALL_DB="$AI_RTK_DIR/recall.db"
fi

# Opt-in list of the files the agent opened. A list left by an earlier run must never pass for this run's.
opened_files="${AI_OPENED_FILES_FILE:-}"
opened_files_script="$(dirname "${BASH_SOURCE[0]}")/opened-files.mjs"
if [ -n "$opened_files" ]; then
  rm -f "$opened_files"
fi

agent="${AI_AGENT:-}"
if [ -n "$agent" ] && ! [[ "$agent" =~ ^[A-Za-z0-9_.:-]+$ ]]; then
  echo "::error::Invalid agent name '${agent}'."
  exit 1
fi

# The `failure` output. timeout(1) exits 124, or 137 after --kill-after; a run killed for lack of memory also gives 137,
# but before the time limit.
report_failure() {
  local reason="$1" status="${2:-}" elapsed="${3:-0}"
  if [ "$status" = 124 ] || { [ "$status" = 137 ] && [ "$elapsed" -ge $((timeout_minutes * 60)) ]; }; then
    reason=timeout
  fi
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "failure=$reason" >> "$GITHUB_OUTPUT"
  fi
}

case "$AI_HARNESS" in
  opencode)
    command=(opencode run --thinking --dangerously-skip-permissions)
    if [ "${AI_PROJECT_SETTINGS:-true}" = 'false' ]; then
      # The first leaves out opencode.json, .opencode/, and the guides of the checkout; the second .claude/ and .agents/
      # skills, also those of the home directory. install-assets.sh uses neither.
      export OPENCODE_DISABLE_PROJECT_CONFIG=1 OPENCODE_DISABLE_EXTERNAL_SKILLS=1
    fi
    if [ -n "${OPENCODE_MODEL:-}" ]; then
      command+=("--model=${OPENCODE_MODEL}")
    fi
    if [ -n "${OPENCODE_VARIANT:-}" ]; then
      command+=("--variant=${OPENCODE_VARIANT}")
    fi
    if [ -n "${OPENCODE_COMMAND:-}" ]; then
      command+=("--command=${OPENCODE_COMMAND}")
    fi
    if [ -n "$agent" ]; then
      # OpenCode silently falls back to its default agent when the agent is missing or is a subagent.
      agent_file="$HOME/.config/opencode/agents/$agent.md"
      if [ ! -f "$agent_file" ]; then
        echo "::error::Agent '${agent}' is not installed in ~/.config/opencode/agents; add it to the agents input."
        exit 1
      fi
      if [ "$(agent_mode "$agent_file")" = 'subagent' ]; then
        echo "::error::Agent '${agent}' has mode 'subagent'; OpenCode can run only a primary agent as the main agent."
        exit 1
      fi
      if override="$(checkout_opencode_agent_override "$PWD" "$agent")"; then
        echo "::error::The checkout defines ${override}, which would override the installed agent '${agent}'."
        exit 1
      fi
      command+=("--agent=${agent}")
    fi
    if [ -n "$opened_files" ]; then
      # The export holds the full transcript: keep it under RUNNER_TEMP and remove it afterwards.
      export_dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/opencode-export.XXXXXX")"
      trap 'rm -rf "$export_dir"' EXIT
      # A title of its own finds this run's session among others in the same OpenCode data directory.
      session_title="ai-harness-$(basename "$export_dir")"
      command+=("--title=${session_title}")
    fi
    command+=("$AI_PROMPT")
    status=0
    started="$(date +%s)"
    timeout --foreground --kill-after=30s "${timeout_minutes}m" "${command[@]}" 2>&1 | tee "$AI_OUTPUT_FILE" || status=$?
    elapsed=$(($(date +%s) - started))
    if [ -n "$opened_files" ]; then
      node "$opened_files_script" opencode "$session_title" "$export_dir" "$opened_files" || true
    fi
    if [ "$status" -ne 0 ]; then
      report_failure error "$status" "$elapsed"
    fi
    exit "$status"
    ;;
  claude)
    if [ -z "${ANTHROPIC_API_KEY:-}" ] && [ -z "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
      echo '::error::The claude harness requires an anthropic-api-key or claude-code-oauth-token credential.'
      exit 1
    fi
    # Print mode stops background work still running at its wait ceiling and can still exit 0, losing the work: run
    # subagents and shells in the foreground, drop Monitor (not covered by the variable), and judge the JSON result.
    export CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1
    # --strict-mcp-config without --mcp-config keeps project MCP servers (.mcp.json) from starting.
    output_format=(--output-format json)
    if [ -n "$opened_files" ]; then
      # The event stream shows the tool calls and ends with the same result object; print mode requires --verbose for it.
      output_format=(--output-format stream-json --verbose)
    fi
    command=(claude --print "${output_format[@]}" --dangerously-skip-permissions --strict-mcp-config --disallowedTools Monitor)
    if [ "${AI_PROJECT_SETTINGS:-true}" = 'false' ]; then
      # Leaves out .claude/ (settings, hooks, skills, agents, commands) and CLAUDE.md of the checkout.
      command+=(--setting-sources user)
    fi
    if [ -n "${CLAUDE_MODEL:-}" ]; then
      command+=(--model "$CLAUDE_MODEL")
    fi
    if [ -n "${CLAUDE_EFFORT:-}" ]; then
      command+=(--effort "$CLAUDE_EFFORT")
    fi
    if [ -n "$agent" ]; then
      if [[ "$agent" != *:* ]]; then
        if [ ! -f "$HOME/.claude/agents/$agent.md" ]; then
          echo "::error::Agent '${agent}' is not installed in ~/.claude/agents; add it to the agents input."
          exit 1
        fi
        if override="$(checkout_agent_override "$PWD" "$agent")"; then
          echo "::error::The checkout defines ${override}, which would override the installed agent '${agent}'."
          exit 1
        fi
      fi
      command+=(--agent "$agent")
    fi
    # Credentials in the order they are tried: the claude.ai plan first, then the API key. Print mode always uses
    # ANTHROPIC_API_KEY when it is set, so each attempt runs with only its own credential.
    credentials=()
    if [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
      credentials+=(CLAUDE_CODE_OAUTH_TOKEN)
    fi
    if [ -n "${ANTHROPIC_API_KEY:-}" ] && { [ "${AI_CREDENTIAL_FALLBACK:-true}" = 'true' ] || [ "${#credentials[@]}" -eq 0 ]; }; then
      credentials+=(ANTHROPIC_API_KEY)
    fi
    result_script="$(dirname "${BASH_SOURCE[0]}")/claude-result.mjs"
    # The run output can hold the agent's full answer: keep it under RUNNER_TEMP and remove it afterwards.
    stdout_file="$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/claude-stdout.XXXXXX")"
    stderr_file="$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/claude-stderr.XXXXXX")"
    stream_file=''
    trap 'rm -f "$stdout_file" "$stderr_file" ${stream_file:+"$stream_file"}' EXIT
    run_file="$stdout_file"
    if [ -n "$opened_files" ]; then
      # The stream is the full transcript, so it never reaches the log or the output file.
      stream_file="$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/claude-stream.XXXXXX")"
      run_file="$stream_file"
    fi
    summary_rows=()
    write_summary() {
      [ -n "${GITHUB_STEP_SUMMARY:-}" ] || return 0
      {
        echo "### AI harness credentials${GITHUB_JOB:+ (${GITHUB_JOB})}"
        echo
        echo '| Attempt | Credential | Outcome |'
        echo '|---:|---|---|'
        printf '%s\n' "${summary_rows[@]}"
        echo
      } >> "$GITHUB_STEP_SUMMARY"
    }
    for index in "${!credentials[@]}"; do
      credential="${credentials[$index]}"
      if [ "$credential" = 'CLAUDE_CODE_OAUTH_TOKEN' ]; then
        unset_other=ANTHROPIC_API_KEY
      else
        unset_other=CLAUDE_CODE_OAUTH_TOKEN
      fi
      echo "Claude Code attempt $((index + 1)) uses ${credential}."
      : >"$stdout_file"
      : >"$run_file"
      : >"$stderr_file"
      status=0
      # stdout (the JSON result) goes to a file; stderr streams to the log as it comes (a killed step still shows it)
      # and is kept for the result check. With pipefail the status is the CLI's (or timeout's) when it fails.
      started="$(date +%s)"
      printf '%s' "$AI_PROMPT" |
        env -u "$unset_other" timeout --foreground --kill-after=30s "${timeout_minutes}m" "${command[@]}" 2>&1 >"$run_file" |
        tee "$stderr_file" >&2 ||
        status=$?
      elapsed=$(($(date +%s) - started))
      if [ -n "$opened_files" ]; then
        # Leaves in stdout_file what `--output-format json` would have printed. After a fallback the list is of the last
        # attempt only, the one that gave the answer.
        node "$opened_files_script" claude "$stream_file" "$stdout_file" "$opened_files" || true
      fi
      if [ $((index + 1)) -lt "${#credentials[@]}" ] &&
        node "$result_script" --plan-limit "$stdout_file" "$stderr_file" "$status"; then
        echo "::warning::The claude.ai plan usage limit was reached; running the same prompt again with ${credentials[$((index + 1))]}. Work the first attempt already pushed or posted stays; the stage is expected to pick it up."
        summary_rows+=("| $((index + 1)) | \`${credential}\` | plan usage limit reached, fell back |")
        continue
      fi
      result_status=0
      node "$result_script" "$stdout_file" "$stderr_file" "$AI_OUTPUT_FILE" "$status" || result_status=$?
      if [ "$result_status" -eq 0 ]; then
        summary_rows+=("| $((index + 1)) | \`${credential}\` | success |")
      elif node "$result_script" --plan-limit "$stdout_file" "$stderr_file" "$status"; then
        summary_rows+=("| $((index + 1)) | \`${credential}\` | plan usage limit reached, no fallback |")
        report_failure plan-limit
      else
        summary_rows+=("| $((index + 1)) | \`${credential}\` | failed |")
        report_failure error "$status" "$elapsed"
      fi
      write_summary
      exit "$result_status"
    done
    ;;
  *)
    echo "::error::Unsupported AI harness '${AI_HARNESS}'."
    exit 1
    ;;
esac
