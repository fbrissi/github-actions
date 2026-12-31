# ai-harness

Installs a pinned coding-agent harness, optionally installs agent skills from a chosen ref, and runs one
non-interactive prompt in the current checkout.

| Harness | What is installed |
|---|---|
| `opencode` | OpenCode 1.19.5 (linux-x64, SHA-256 verified) plus `opencode-plugins` (default `@kompassdev/opencode`). The OpenCode session (the full transcript) is printed to the log after the run only with `export-session: true`. |
| `claude` (default) | Claude Code 2.1.332 from npm into the job-local prefix `$RUNNER_TEMP/claude-code`, so non-root self-hosted runners work (Node.js 24 is installed only when `npm` is missing). Runs with `--strict-mcp-config`, so project MCP servers from `.mcp.json` never start, and without background work (see [Claude Code run result](#claude-code-run-result)). |

Both harnesses also get [rtk](#rtk), which condenses the output of the agent's shell commands, unless `rtk` is `false`.

Both harnesses run with permission prompts disabled, so only run them on trusted runners and give them the
narrowest tokens that work.

## Usage

```yaml
- uses: fbrissi/github-actions/actions/ai-harness@v4
  id: harness
  with:
    harness: ${{ vars.AI_HARNESS }}
    prompt: Use the nfse-technical-note-analysis skill with the profile docs/ai/nfse.md.
    opencode-model: ${{ vars.OPENCODE_MODEL }}
    claude-model: ${{ vars.CLAUDE_MODEL }}
    claude-effort: ${{ vars.CLAUDE_EFFORT }}
    skills: nfse-technical-note-analysis
    skills-ref: v2
    openai-api-key: ${{ secrets.OPEN_AI_TOKEN }}
    anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
    claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
    github-token: ${{ steps.app-token.outputs.token }}

- run: cat "${{ steps.harness.outputs.output-file }}"
```

## Inputs

| Input | Default | Description |
|---|---|---|
| `harness` | `claude` | `opencode` or `claude`. Empty falls back to `claude`. |
| `prompt` | – (required) | Prompt sent to the harness. With `opencode-command`, it is passed as the command arguments. |
| `instructions` | `""` | Per-run instructions appended to `prompt` under `Additional instructions for this run:`. With `opencode-command`, they become part of the command arguments. |
| `opencode-command` | `""` | OpenCode command, for example `pr/review`. Ignored by Claude Code. |
| `opencode-model` | `""` | OpenCode model in `provider/model` form. |
| `opencode-variant` | `""` | OpenCode model variant. |
| `opencode-plugins` | `@kompassdev/opencode` | Whitespace-separated OpenCode plugins. Empty installs none. |
| `claude-model` | `""` | Claude Code model alias or full model ID. |
| `claude-effort` | `""` | Claude Code effort level. |
| `skills` | `""` | Whitespace-separated skill names to install. Empty installs none. |
| `skills-repository` | `fbrissi/ai-skills` | Repository the skills are downloaded from. |
| `skills-ref` | `v2` | Tag or commit SHA of `skills-repository`. Use a release tag, such as the moving major tag `v2`, or a commit SHA; never a branch. |
| `skills-path` | `.rulesync/skills` | Directory in `skills-repository` with one folder per skill. |
| `skills-local-dir` | `""` | Local directory with one folder per skill; replaces the download when set. |
| `agents` | `""` | Whitespace-separated agent names to install at `skills-ref`: from `agents-path` for Claude Code, from `opencode-agents-path` for OpenCode. |
| `agents-path` | `plugins/ai-skills/agents` | Directory in `skills-repository` with one Claude Code `<agent>.md` per agent. |
| `agents-local-dir` | `""` | Local directory with one Claude Code `<agent>.md` per agent; replaces the download when set. |
| `opencode-agents-path` | `plugins/ai-skills/opencode/agent` | Directory in `skills-repository` with one OpenCode `<agent>.md` per agent. |
| `opencode-agents-local-dir` | `""` | Local directory with one OpenCode `<agent>.md` per agent; replaces the download when set. |
| `agent` | `""` | Runs the prompt with that agent as the main agent (`claude --agent` or `opencode run --agent`). |
| `rtk` | `true` | Install [rtk](#rtk) and register its hook; `false` skips it. |
| `timeout-minutes` | `25` | Maximum harness run time. |
| `output-file` | `$RUNNER_TEMP/ai-harness-output` | File that receives the harness output. |
| `openai-api-key` | `""` | OpenAI key for OpenCode. |
| `anthropic-api-key` | `""` | Anthropic API key for Claude Code: used alone, or as the [fallback](#plan-first-api-key-fallback) when the plan limit is reached. |
| `claude-code-oauth-token` | `""` | Claude Code OAuth token (claude.ai plan). Tried first when set. |
| `credential-fallback` | `true` | With both credentials, rerun with `anthropic-api-key` when the plan run hits the plan usage limit. `false` never falls back; set it for a stage that is not safe to repeat. |
| `github-token` | `""` | Exposed as `GITHUB_TOKEN`/`GH_TOKEN` (with `GH_REPO` set to the current repository); with it, [`setup-gh`](../setup-gh/README.md) installs `gh` first when the runner lacks it. Omit it when the task must not reach GitHub. |
| `github-outbox` | `""` | Directory for the GitHub changes the agent queues instead of making them. When set, the agent gets the [`ai-outbox`](#github-outbox) command and the prompt says GitHub is read-only in this run; [`ai-publish`](../ai-publish/README.md) sends the queued requests from a later job. |
| `opened-files` | `false` | `true` lists the repository files the agent opened with the harness's read tool in `opened-files-file` (see [Opened files](#opened-files)). `false` changes nothing in how the harness runs. |
| `project-settings` | `true` | `false` keeps the harness from loading the configuration in the checkout (see [Project settings](#project-settings)). |
| `export-session` | `false` | `true` prints the OpenCode session to the job log after the run. Off by default: the transcript holds what the agent read, and the log of a public repository is public. |

## OIDC and the GitHub outbox

The harness runs without `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, so the agent does not
inherit what it needs to mint the job's GitHub OIDC token. This is defense in depth only: a process can still read its
parent's environment through `/proc`, and hosted runners allow `sudo`. What keeps a key from the agent is the trust of
the AWS role that reads it.

### GitHub outbox

With `github-outbox`, the agent works with a read-only token and queues each GitHub change with
`ai-outbox <POST|PATCH|PUT|DELETE> <API path> [<JSON body file> | -]` (for example
`ai-outbox POST repos/<owner>/<repo>/issues/12/comments body.json`), which writes one numbered JSON request to the
directory. GraphQL is only `ai-outbox resolve-thread <thread node id>` and
`ai-outbox reply-thread <thread node id> <body file | ->`, which write the fixed documents of
[`mutations.json`](../ai-publish/mutations.json), the only GraphQL `ai-publish` sends. Commits stay local. [`ai-publish`](../ai-publish/README.md) `collect` uploads them, and `publish`, in a job
that never runs the agent or the repository code, validates every request against the workflow's allowed list and
sends it with a GitHub App token. The agent never sees a response, so it suits work whose writes come at the end (a
review, replies, a decision), not agents that read back what they create.

## Running an agent

Orchestrator agents (for example `nfse-compliance` from `fbrissi/ai-skills`) delegate to worker agents, which only
works when the orchestrator is the main agent. Install the orchestrator, its workers, and the skills they use, then
name the orchestrator in `agent`:

```yaml
- uses: fbrissi/github-actions/actions/ai-harness@v4
  with:
    harness: ${{ vars.AI_HARNESS }}
    opencode-model: ${{ vars.OPENCODE_MODEL }}
    agent: nfse-compliance
    agents: nfse-compliance developer code-reviewer qa-tester ci-investigator pr-shepherd
    skills: nfse-technical-note-analysis merge-risk quality-cycle review-changes dev pr-create pr-fix pr-checks ticket-create
    skills-ref: v2
    prompt: scan
    openai-api-key: ${{ secrets.OPEN_AI_TOKEN }}
    anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
    github-token: ${{ steps.app-token.outputs.token }}
```

Claude Code agents are installed into `~/.claude/agents`. Claude Code ranks project agents (`.claude/agents/` in the checkout)
above user agents, so the action fails when an agent file in the checkout's `.claude/agents/` has the same file name
or the same `name:` frontmatter as one in `agents` or `agent`, and when `agent` names an agent that is not installed.
Project skills and settings in the checkout still load, so only run agents on a trusted checkout.

OpenCode agents are installed into `~/.config/opencode/agents` and the prompt runs with `opencode run --agent <agent>`.
OpenCode names an agent by its file name and ranks project agents (`.opencode/agent/` and `.opencode/agents/` in the
checkout) above global ones, so the action fails when the checkout has a file with the same name. OpenCode silently
falls back to its default agent when `--agent` names a missing agent or one with `mode: subagent`, so the action fails
first in both cases: the main agent must be `primary` or `all`. Agents defined in the checkout's `opencode.json` are
not checked.

Skills are installed into `~/.claude/skills` for Claude Code and `~/.config/opencode/skills` for OpenCode, so they
never come from the checked-out (possibly untrusted) working tree. Empty credentials are unset before the run, so
they do not shadow another authentication method. The `claude` harness fails early without `anthropic-api-key` or
`claude-code-oauth-token`, and tries them [plan first](#plan-first-api-key-fallback).

## Claude Code run result

Print mode stops background work (subagents, shells, Monitor watches) still running when its wait ceiling after the
last turn is reached, drops that work, and can still exit 0. An agent that hands its work to a background subagent and
ends its turn would then lose the work while the step passed. The `claude` harness prevents and detects that:

- it sets `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, so subagents and shell commands run in the foreground and the agent
  waits for them, and removes the `Monitor` tool (`--disallowedTools Monitor`), which that variable does not cover;
- it runs with `--output-format json` (`stream-json` with [`opened-files`](#opened-files)) and writes the result text to `output-file`, so readers of the file see the same
  text as before;
- the step fails when Claude Code exits non-zero, prints no JSON result, ends with a result other than `success` or
  with `is_error`, or reports that it stopped background tasks still running.

## Project settings

A harness loads configuration from the directory it runs in, and some of it runs commands (hooks, plugins). Set
`project-settings: "false"` for an agent that judges a change it must not take instructions from, such as a reviewer:

- Claude Code runs with `--setting-sources user`: no `.claude/` of the checkout (settings, hooks, skills, agents,
  commands) and no `CLAUDE.md`.
- OpenCode runs with `OPENCODE_DISABLE_PROJECT_CONFIG` and `OPENCODE_DISABLE_EXTERNAL_SKILLS`: no `opencode.json`, no
  `.opencode/`, no `AGENTS.md` or `CLAUDE.md`, and no `.claude/` or `.agents/` skills. `opencode-plugins` are installed in
  the user configuration instead of the checkout.

Skills, agents, plugins, and rtk that this action installs still work. The agent can still read every file, so name the
guides in the prompt when it needs them. Other values than `true` and `false` fail the step.

## Opened files

With `opened-files: true`, the action writes the files the agent opened, so a caller can compare them with what the
agent declares:

```json
{ "schema": 1, "harness": "claude", "available": true, "files": ["src/app.js", "src/lib/util.js"] }
```

| Harness | Source | Change in the run |
|---|---|---|
| `claude` | The `Read` calls in the [event stream](https://code.claude.com/docs/en/headless.md), subagents included. | `--output-format stream-json --verbose` replaces `--output-format json`; the last `result` event is judged like the JSON result. |
| `opencode` | The `read` calls in `opencode export` of the run's session and, through its `task` calls, its subagents' sessions. | `--title` gives the session a unique title to find it by; the export adds up to 2 minutes after the run. |

**A listed file was opened.** The read tool returned without an error for that path. It may have returned only part of
the file (both tools cut long files and take a line range), and it says nothing about how well the agent reviewed it.

**A file that is not listed may still have been read.** The list leaves out:

- content the agent got through shell commands (`cat`, `git show`, `git diff`), searches (`grep`), MCP or plugin tools,
  an edit, or files the harness loads by itself, such as `CLAUDE.md` or `AGENTS.md`;
- reads in a subagent whose session could not be exported (OpenCode; the step warns);
- reads that did not finish before the run was stopped;
- after an [API key fallback](#plan-first-api-key-fallback), what only the first attempt read;
- files outside the checkout, in another worktree, or under `.git`.

So use the list to confirm what an agent declares, never as proof that it skipped a file. With `"available": false`,
or no file at `opened-files-file`, nothing is known and the coverage is only what the agent declares. The list is
evidence from a cooperating agent, not a security control: the agent runs as the same user as the action.

Paths are relative to the root of the git repository the harness runs in (or to the working directory outside one),
with symbolic links resolved. The file holds nothing else: no contents, commands, prompts, or outside paths. The
transcript it comes from stays in temporary files under `RUNNER_TEMP` that are removed after the run, and never goes to
the log or `output-file`. A list that cannot be made only warns; it never changes the result of the step.

## Plan first, API key fallback

Claude Code in print mode always uses `ANTHROPIC_API_KEY` when it is set, so with both credentials the plan would never
be used. The `claude` harness instead runs with `claude-code-oauth-token` alone first (the API key is removed from that
run's environment). Only when that run stops because the claude.ai plan usage limit was reached does it run the same
prompt again with `anthropic-api-key` alone. Without an OAuth token it uses the API key directly.

A run counts as a plan-limit stop when it ended with an error (or no result) and its result, its `errors`, or the
CLI's stderr carries the message documented in [costs](https://code.claude.com/docs/en/costs.md) and
[errors](https://code.claude.com/docs/en/errors.md): `You've hit your session limit · resets …` (also `weekly`,
`Opus`, `Sonnet`), `You've reached your … limit`, or `You're out of extra usage`. Print mode returns at once on that
limit instead of waiting for the reset. It never falls back on anything else: a timeout (exit 124 or 137), the
transient `Server is temporarily limiting requests (not your usage limit)`, an API key `Request rejected (429)`, an
authentication error, or an agent error.

The second run starts from the same prompt, so work the first run already pushed or posted stays and the stage picks
it up (the stages are idempotent). Set `credential-fallback: false` for a stage that is not safe to repeat; the
plan-limit run then fails and the stage hands off as on any failure. The second run gets its own
`timeout-minutes`, so leave room in the job timeout. The job summary gets an "AI harness credentials" table with the
credential name of each attempt (never its value) and whether it fell back. When the API key's workspace spend limit
is reached, that run fails like any other.

## rtk

[rtk](https://github.com/rtk-ai/rtk) rewrites the agent's shell commands (`git status` becomes `rtk git status`) and
returns condensed output, which cuts the tokens the agent reads. Its filters work per command, so they save on a fresh
runner too. With `rtk: true` (the default) the action:

- downloads rtk 1.3.0, the Apache-2.0 edition (`rtk-oss`, no compression engine, pipelines, or proxy), for
  linux-x64 or linux-arm64, checks it against a pinned SHA-256, and fails the step on a mismatch;
- runs `rtk init --global --auto-patch --no-trust-filters` (`--opencode` too for OpenCode), which registers the
  `rtk hook claude` PreToolUse hook in `~/.claude/settings.json` (the OpenCode plugin in
  `~/.config/opencode/plugins/rtk.ts`) and adds a short `RTK.md` on reading condensed output. Nothing answers its
  prompts, so the optional RTK Proxy and telemetry stay off; `RTK_TELEMETRY_DISABLED=1` is set as well, and filter
  files in the checkout stay untrusted;
- keeps rtk's history and recall databases (the recall database holds raw command output) in a per-run directory under
  `RUNNER_TEMP`, never under `HOME`, and deletes them after the run;
- writes `rtk gain --all --format json` to the job summary, with a table of commands, input, output, and saved tokens,
  and exposes the file as `rtk-gain-file`. That report holds aggregate counts only, no command text or output.

rtk keeps the exit code of the command it wraps, and the hook passes the command through unchanged on any failure.
The agent can run `rtk bypass <command>` to get the raw output. When rtk cannot be downloaded or set up on the runner
(no network, an unsupported platform), the step warns and the harness runs without it.

## Outputs

| Output | Description |
|---|---|
| `harness` | The resolved harness. |
| `output-file` | File that holds the harness output, for verification steps. |
| `failure` | Why a failed run failed: `timeout` (it reached `timeout-minutes`; a run killed earlier, for example for lack of memory, is `error`), `plan-limit` (the claude.ai plan usage limit, with no fallback), or `error`. Empty after a success or when the run did not start. Set also when the step fails, so a later step can read it. |
| `opened-files-file` | JSON file with the repository-relative paths the agent opened, `<output-file>.opened-files.json`. Empty unless `opened-files` is `true`. |
| `rtk-gain-file` | File with `rtk gain --all --format json` for the run (aggregate token counts only). Empty when rtk did not run. |
