# AI Task

`.github/workflows/ai-task.yml` runs one task of the AI task delivery flow with the
[`ai-task`](../../actions/ai-task/README.md) action: it creates a GitHub App token scoped to the task, checks out the
calling ref with full history and the token as push credentials, sets the git identity to the App bot, installs
dependencies, runs the optional `setup-command`, and runs the task's
[fbrissi/ai-skills](https://github.com/fbrissi/ai-skills) agent with OpenCode or Claude Code (`AI_HARNESS`). A follow-up job then chains the
next stage or hands off to a human (see [How stages chain](../delivery/stages.md)).

| Task | Agent | Input | What it does |
|---|---|---|---|
| `business-refinement` | `business-analyst` | `source` | Turns a source ticket (Jira, GitHub issue, or milestone) into a GitHub milestone and business-level issues, or asks the source what is unclear. |
| `technical-refinement` | `tech-lead` | `milestone` or `issue` | Writes the technical plan of each issue so the milestone's issues can be built in parallel. |
| `readiness-review` | `readiness-reviewer` | `milestone` or `issue` | Marks each issue ready or sends it back to refinement. |
| `orchestrate` | `delivery-orchestrator` | `milestone` | Creates the milestone and task branches and dispatches `implement` for each ready issue whose dependencies are done (with `task-role-to-assume` it requests the runs, and the follow-up job checks and dispatches them: [dispatch requests](../delivery/github-app.md#task-mode-dispatch-requests)); opens the milestone PR when every issue is done. Never codes. |
| `implement` | `task-implementer` | `issue`, `branch`, `base-branch` | Implements the issue, runs the review and QA cycle, and opens a PR into the milestone (release) branch. |
| `issue-intake`, `issue-resolve` | `issue-resolver` | –, `issue` | See [Issue intake and resolve](../delivery/issue-intake-resolve.md). |
| `dependency-update` | `dependency-updater` | – | See [Dependency updates](../delivery/dependency-updates.md). |

Runs never wait for input: blocked tasks leave their questions on the ticket or issue and stop. Inputs left empty
are not sent, so the repository profile (`docs/ai/delivery.md`) and then the skill defaults apply.

Runs are serialized per repository, task, and issue (or milestone, or source) without cancelling: a new run waits
for the current one, and only the newest waiting run is kept.


## Inputs

Task parameters are the [`ai-task` action inputs](../../actions/ai-task/README.md#inputs) under the same names: `task`,
`source`, `source-tracker`, `source-language`, `milestone`, `issue`, `branch`, `base-branch`, `milestone-template`,
`output-language`, `status-labels`, `project`, `project-status-field`, `project-status-options`, `research-sources`, `instructions`, `profile`,
`implement-workflow`, `max-parallel`, `skills`, `agents`, and `ai-skills-ref` (default `v2`). The workflow adds:

| Input | Default | Description |
|---|---|---|
| `requested-by` | `github.triggering_actor` | Person mentioned when the flow needs a human, stored in the milestone and passed on to every chained stage. Bots fall back to the milestone marker. |
| `chain` | `true` | Dispatch the next stage after the run. When false the follow-up only hands off. |
| `stage-workflows` | `""` | Multiline `stage=file` overrides of the stage callers. Defaults: `business-refinement=ai-business-refinement.yml`, `technical-refinement=ai-technical-refinement.yml`, `readiness-review=ai-readiness-review.yml`, `orchestrate=ai-orchestrate.yml`, `implement=ai-implement.yml`, `pr-fix=pr-fix.yml`, `merge-decision=merge-decision.yml`, `issue-intake=ai-issue-intake.yml`, `issue-resolve=ai-issue-resolve.yml`, `dependency-update=ai-dependency-update.yml`, `code-review=code-review.yml`, `qa=qa.yml`. |
| `max-auto-dispatches` | `3` | Automatic dispatches of one stage per milestone before the follow-up hands off instead. |
| `max-send-backs` | `3` | Send-backs per milestone to an earlier refinement stage (readiness review or technical refinement back to a refinement) before the follow-up hands off to the requester instead. |
| `app-token-permission-issue-fields` | `""` | Set to `write` so the agent can set organization issue fields (Priority, Effort, dates). The agent App must have the Issue fields permission. |
| `app-token-permission-workflows` | `""` | Set to `write` so `implement` and `issue-resolve` can push changes under `.github/workflows/`; other tasks ignore it. The agent App must have the Workflows permission. |
| `app-token-repositories` | `""` | Comma-separated names of other repositories of the same owner the agent token also reaches (for example `platform`), with the same permissions as in this repository. The agent App must be installed on them. Empty scopes the token to this repository. |
| `setup-command` | `""` | Runs after `install-command` and before the agent, for example to install browsers and start the test environment. |
| `quality-mode` | `cycle` | `implement`, `issue-resolve`, and `dependency-update`: `cycle` runs the reviewer and QA in the task; `separate` only develops and opens the pull request for [Review and QA in separate jobs](review-and-qa.md). Leave `setup-command` empty with `separate`. |
| `harness`, `opencode-model`, `opencode-variant`, `claude-model`, `claude-effort` | see [Variables](../configuration.md#variables) | Harness and model, like every AI workflow. |
| `jira-base-url` | `JIRA_BASE_URL` | Jira base URL; Jira is used only with the `JIRA_EMAIL` and `JIRA_API_TOKEN` secrets. |
| `sentry-org`, `sentry-base-url` | `SENTRY_ORG`, `SENTRY_BASE_URL` | Sentry organization and base URL (self-hosted), exported to the agent. |
| `agent-client-id` | `AGENT_APP_CLIENT_ID` | Client ID of the GitHub App the agent acts as. |
| `environment` | `""` | Environment of the task and follow-up jobs; empty runs without one. |
| `runs-on` | `CI_RUNNER_<TASK>` (task and follow-up jobs), then `CI_RUNNER`, then `ubuntu-latest` | Runner label, or a JSON `runs-on` value (`{"group":"..."}`). |
| `timeout-minutes` | `50` | Harness run timeout; keep it under the one-hour App token lifetime. |
| `job-timeout-minutes` | `60` | Task job timeout. |
| `node-version` | `""` | Node.js version for actions/setup-node; empty skips it. |
| `node-cache` | `""` | `npm`, `yarn`, or `pnpm` cache for actions/setup-node. Only used with `save-dependency-cache`. |
| `install-command` | `""` | Dependency install command; empty skips it. A failure is retried twice, 15 seconds apart, before the job fails. |
| `dependency-cache-path` | `""` | Paths cached around `install-command`. |
| `dependency-cache-prefix` | `ai-task-deps-v1` | Cache key prefix; the key is `<prefix>-<os>-<arch>-<hash>`. |
| `dependency-cache-files` | `**/package-lock.json`, `**/yarn.lock`, and `**/pnpm-lock.yaml` | Files hashed into the cache key, one pattern per line; braces are not expanded. |
| `save-dependency-cache` | `false` | Save the cache after installing. |
| `aws-role-to-assume` | `""` | IAM role ARN assumed through GitHub OIDC to read `secrets-id`; the caller job needs `id-token: write`. See [Secrets from AWS Secrets Manager](../configuration.md#secrets-from-aws-secrets-manager). |
| `aws-region` | `us-east-1` | Region of the role session and of `secrets-id`. |
| `secrets-id` | `""` | Secrets Manager secret (ID or ARN, a JSON object) whose keys stand in for the secrets the caller does not pass. Empty uses only GitHub secrets. |
| `secrets-map` | `""` | `TARGET=SOURCE` lines: which key of the JSON secret feeds each workflow secret; unmapped secrets use their own name. See [Secrets from AWS Secrets Manager](../configuration.md#one-secret-per-organization-and-secrets-map). |
| `repo-secrets-id` | `""` | Secrets Manager secret with only this repository's keys, read in the agent's job with `aws-role-to-assume`: `SENTRY_AUTH_TOKEN` for the issue tasks (over `secrets-id`) and the `runtime-env-keys`. With it, `secrets-id` is no longer read for `RUNTIME_ENV`. See [Repository secrets](../configuration.md#repository-secrets-repo-secrets-id-runtime-env-keys). |
| `runtime-env-keys` | `""` | Comma-, space-, or newline-separated keys of `repo-secrets-id` composed into the [runtime environment](../delivery/runtime-environment.md) (`KEY=value` lines); a non-empty `RUNTIME_ENV` secret wins. Missing keys are skipped; never for `dependency-update`. Pass `''` when the run must not get them. |
| `app-role-to-assume` | `""` | IAM role ARN that reads `app-secrets-id`, the GitHub App private keys. With it, only jobs in `publish-environment` that never run the agent or pull request code assume it, and the agent's jobs read only `secrets-id`. Required with `aws-role-to-assume`: the run is refused without it. See [Keep the App keys away from the agent](../configuration.md#keep-the-app-keys-away-from-the-agent-app-role-to-assume). |
| `app-secrets-id` | `""` | Secrets Manager secret with the App private keys, read with `app-role-to-assume`. |
| `app-secrets-map` | `""` | `TARGET=SOURCE` lines for `app-secrets-id`, like `secrets-map`. |
| `publish-environment` | `ai-publish` | GitHub environment of the jobs that read `app-secrets-id` when `app-role-to-assume` is set. |
| `task-role-to-assume` | `""` | IAM role ARN that reads `task-secrets-id`, the task App key, so the agent's job mints its token from it in `task-environment` and never reads the apps secret. Required with AWS secrets: the run is refused without it. Empty, with no AWS role, uses the `AGENT_APP_PRIVATE_KEY` GitHub secret, which is less isolated. See [Task App for the agents that write](../configuration.md#task-app-for-the-agents-that-write-task-role-to-assume). |
| `task-secrets-id` | `""` | Secrets Manager secret with only `TASK_APP_PRIVATE_KEY`, read with `task-role-to-assume`. |
| `task-secrets-map` | `""` | `TARGET=SOURCE` lines for `task-secrets-id`, like `secrets-map`. |
| `task-environment` | `ai-task` | GitHub environment of the agent's job with `task-role-to-assume`; must differ from `publish-environment`. |
| `task-client-id` | `TASK_APP_CLIENT_ID` | Client ID of the task App, used with `task-role-to-assume`. |

## Secrets

| Secret | Required | Description |
|---|---|---|
| `AGENT_APP_PRIVATE_KEY` | yes | Private key of the GitHub App the agent acts as. With `task-role-to-assume`, the agent's token comes from `TASK_APP_PRIVATE_KEY` in `task-secrets-id` instead, and this key only reaches the gate and follow-up jobs (from `app-secrets-id`). With GitHub secrets only, the agent's job uses this key too. |
| `OPEN_AI_TOKEN` | `opencode` with an `openai/` model | OpenAI API key. |
| `ANTHROPIC_API_KEY` | `claude`: this or the next | Anthropic API key. |
| `CLAUDE_CODE_OAUTH_TOKEN` | `claude`: this or the previous | Claude Code OAuth token (claude.ai plan), tried first; `ANTHROPIC_API_KEY` is the [fallback](../../actions/ai-harness/README.md#plan-first-api-key-fallback) when the plan limit is reached. |
| `JIRA_EMAIL`, `JIRA_API_TOKEN` | Jira sources | Jira credentials, masked and exported to the agent as `JIRA_EMAIL` and `JIRA_API_TOKEN`. |
| `SENTRY_AUTH_TOKEN` | Sentry sources | Sentry auth token, masked and exported to the agent as `SENTRY_AUTH_TOKEN` (with `SENTRY_ORG` and `SENTRY_BASE_URL`). Without it, the key of `repo-secrets-id`, then of `secrets-id`. |
| `RUNTIME_ENV` | no | Optional [runtime environment](../delivery/runtime-environment.md) dotenv blob; wins over `runtime-env-keys`. |

With `opencode`, the task's agents are the OpenCode agents of the same names from `fbrissi/ai-skills`
(`plugins/ai-skills/opencode/agent`). Outputs: `agent`, the agent that ran the task, and `milestone`, the milestone the agent reported it created or
worked on.
