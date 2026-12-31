# Complement

To ask the agent for something on an issue or pull request, comment with a first line that starts with
`/ai-complement` (or `/ai-complemente`); the rest of that line and the following lines are the request:

```text
/ai-complement change the color of the Send button from gray to green
```

```text
/ai-complemente The WhatsApp number is fine, but add a complement to the issue asking for the default WhatsApp icon
in green before the number, then send the issue through refinement so it gets implemented.
```

`.github/workflows/ai-complement.yml` runs on the `issue_comment` `created` event. Like the resume, it only starts for
comments that are not written by a bot and come from an `OWNER`, `MEMBER`, or `COLLABORATOR`; the script then checks
that the author has write, maintain, or admin permission and rejects pull requests from forks. Then:

1. the gate reacts with `eyes` and replies `working on it: <run link>`,
2. the agent runs with the request and its context (repository, issue or pull request, the pull request head and base
   branches, the issues it closes, the milestone) on the pull request head branch, or on the default branch for an
   issue. It can comment on and edit issues and pull requests (`gh` with the App token), and commit code locally,
3. a separate push job pushes the agent's commits to the pull request head branch, and only there: never for an issue,
   a closed pull request, or a head branch that is the default branch; never a force-push, never a change to
   `.github/workflows/`. The push runs the normal loop (Quality Checks, Code Review and QA, quality join, PR Fix or
   Merge Decision),
4. to re-enter the delivery flow the agent never comments `/ai-resume` (bot comments are ignored): it writes
   `ai-complement-dispatch: <stage> [issue=<n> | pr=<n>] [-- <note>]` lines to its result file. The finish job
   dispatches up to three of them on the default branch, each validated: one of the issue- or pull-request-scoped
   stages in `dispatch-stages` (`technical-refinement`, `readiness-review`, `issue-resolve`, `pr-fix`,
   `merge-decision`, `code-review`, `qa`; never `implement`, a whole milestone, or a repository-wide task), its
   configured caller (`stage-workflows`, never a file the agent names), the issue the command ran on or one its pull
   request closes (the default when there is one), an issue the agent created in this run (open, written by the same
   App after the reply, and in the command's milestone, or in none when it has none, for example a split of the
   request; never the default), or this pull request. The milestone comes from the issue,
   `requested_by` is the commenter, and the run's `instructions` are the person's request, with the agent's note
   (capped) marked as data. A run that failed or whose commits were refused dispatches nothing,
5. the finish job edits the reply with the agent's summary, the pushed commit, the dispatched runs (or why a line was
   ignored), and reacts with `rocket` (or `confused` when something failed).

Runs are serialized per issue or pull request and time-boxed by `timeout-minutes` (harness) and `job-timeout-minutes`.
GitHub keeps one pending run per concurrency group, so a third command posted while one runs and one waits replaces
the waiting one, which gets no reply. Set `branch-prefixes` to push only to task branches (for example `feature/
release/`), like PR Fix.

| Job | App token permissions |
|---|---|
| gate | `issues: write`, `pull-requests: write` |
| agent | `contents: read`, `issues: write`, `pull-requests: write`, `actions: read`, `checks: read` (the checkout keeps no credentials) |
| push | `contents: write` only, and only when there are commits to push |
| finish | `issues: write`, `pull-requests: write`; `actions: write` only when the agent asked for a dispatch and its run finished cleanly |

No token has `workflows`, so the App needs `Contents`, `Issues`, `Pull requests`, and `Actions` read and write, and
`Checks` read. The harness gets the same AI credentials as PR Fix and nothing else.

```yaml
# .github/workflows/ai-complement.yml
name: AI Complement

on:
  issue_comment:
    types: [created]

permissions: {}

jobs:
  complement:
    if: ${{ startsWith(github.event.comment.body, '/ai-complement') }}
    uses: fbrissi/github-actions/.github/workflows/ai-complement.yml@v4
    permissions:
      id-token: write # Secrets Manager through OIDC, when aws-role-to-assume is set
    with:
      node-version: 24
      install-command: npm ci
    secrets:
      AGENT_APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
      OPEN_AI_TOKEN: ${{ secrets.OPEN_AI_TOKEN }}
```

| Input | Default | Description |
|---|---|---|
| `instructions` | `""` | Project instructions appended to every complement prompt. |
| `stage-workflows` | `""` | `stage=file` overrides of the stage callers the agent may start (defaults as in [Resume](pause-resume.md#resume)). |
| `dispatch-stages` | all scoped stages | Stages the agent may start, a subset of `technical-refinement readiness-review issue-resolve pr-fix merge-decision code-review qa`. |
| `branch-prefixes` | `""` | Head branch prefixes the agent's commits may be pushed to; empty allows any head branch but the default branch. |
| `harness` | `AI_HARNESS`, then `claude` | `opencode` or `claude`. |
| `skills` | `dev pr-checks` | Skills installed for the harness. |
| `agents` | `""` | Agents installed for the harness. |
| `opencode-plugins`, `opencode-model`, `opencode-variant` | `""`, `OPENCODE_MODEL`, `OPENCODE_VARIANT` | OpenCode settings. |
| `claude-model`, `claude-effort` | `CLAUDE_MODEL_COMPLEMENT`, `CLAUDE_EFFORT_COMPLEMENT`, then `CLAUDE_MODEL`, `CLAUDE_EFFORT` | Claude Code settings. |
| `skill-source` | `ai-skills` | `ai-skills` (at `ai-skills-ref`), `base` (the pull request base, else the default branch), or `none`. |
| `ai-skills-ref` | `v2` | fbrissi/ai-skills tag or SHA. |
| `base-skills-path` | `.rulesync/skills` | Skills directory for `skill-source: base`. |
| `agent-client-id` | `AGENT_APP_CLIENT_ID` | Client ID of the App. |
| `environment` | `""` | Environment of every job (where the App key and AI credentials live, for example `pr-fix`). |
| `runs-on` | `CI_RUNNER_COMPLEMENT`, then `CI_RUNNER`, then `ubuntu-latest` | Runner label, or a JSON `runs-on` value (`{"group":"..."}`). |
| `timeout-minutes` | `25` | Harness time limit. |
| `job-timeout-minutes` | `30` | Agent job time limit. |
| `node-version` | `""` | Node.js installed before `install-command`. |
| `install-command` | `""` | Installs the dependencies the agent may run. |
| `dependency-cache-path`, `dependency-cache-prefix`, `dependency-cache-files` | `""`, `pr-fix-deps-v1`, lock files | Restore-only dependency cache, shared with PR Fix by default. |
| `aws-role-to-assume` | `""` | IAM role ARN assumed through GitHub OIDC to read `secrets-id`; the caller job needs `id-token: write`. See [Secrets from AWS Secrets Manager](../configuration.md#secrets-from-aws-secrets-manager). |
| `aws-region` | `us-east-1` | Region of the role session and of `secrets-id`. |
| `secrets-id` | `""` | Secrets Manager secret (ID or ARN, a JSON object) whose keys stand in for the secrets the caller does not pass. Empty uses only GitHub secrets. |
| `secrets-map` | `""` | `TARGET=SOURCE` lines: which key of the JSON secret feeds each workflow secret; unmapped secrets use their own name. See [Secrets from AWS Secrets Manager](../configuration.md#one-secret-per-organization-and-secrets-map). |
| `app-role-to-assume` | `""` | IAM role ARN that reads `app-secrets-id`, the GitHub App private keys, for the gate, push, and finish jobs (in `publish-environment`). Required with `aws-role-to-assume`. Empty, with no AWS role, uses only GitHub secrets. See [Keep the App keys away from the agent](../configuration.md#keep-the-app-keys-away-from-the-agent-app-role-to-assume). |
| `app-secrets-id` | `""` | Secrets Manager secret with the App private keys, read with `app-role-to-assume`. |
| `app-secrets-map` | `""` | `TARGET=SOURCE` lines for `app-secrets-id`, like `secrets-map`. |
| `publish-environment` | `ai-publish` | GitHub environment of the jobs that read `app-secrets-id` when `app-role-to-assume` is set. |
| `task-role-to-assume` | `""` | IAM role ARN that reads `task-secrets-id`, the task App key, so the agent's job mints its token from it in `task-environment` and never reads the apps secret. Required with AWS secrets: the run is refused without it. Empty, with no AWS role, uses the `AGENT_APP_PRIVATE_KEY` GitHub secret, which is less isolated. See [Task App for the agents that write](../configuration.md#task-app-for-the-agents-that-write-task-role-to-assume). |
| `task-secrets-id` | `""` | Secrets Manager secret with only `TASK_APP_PRIVATE_KEY`, read with `task-role-to-assume`. |
| `task-secrets-map` | `""` | `TARGET=SOURCE` lines for `task-secrets-id`, like `secrets-map`. |
| `task-environment` | `ai-task` | GitHub environment of the agent's job with `task-role-to-assume`; must differ from `publish-environment`. |
| `task-client-id` | `TASK_APP_CLIENT_ID` | Client ID of the task App, used with `task-role-to-assume`. |

Secrets: `AGENT_APP_PRIVATE_KEY`, plus `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` (`claude`) or `OPEN_AI_TOKEN`
(`opencode`). Output: `result`, `run` when the command was accepted, else `skip`. The caller needs no `GITHUB_TOKEN`
permissions.
