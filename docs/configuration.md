# Configuration

Versioning, the variables every workflow reads from the calling repository, the model per stage, and the permissions each caller job grants.

## Versioning

Releases follow [Semantic Versioning](https://semver.org/) and are cut from [CHANGELOG.md](../CHANGELOG.md): every
pull request adds a `## vX.Y.Z` heading, and merging it creates the `vX.Y.Z` tag and GitHub release and moves the
major tag (`v4` for 4.x) to it.

- `@v4` follows every compatible release. This is what the examples use. `@v3` is frozen and gets security fixes only;
  `@v2` and `@v1` stay on their last releases.
- `@v4.0.0` or a full commit SHA freezes the version; Dependabot (`github-actions` ecosystem) can bump it.

Breaking input, secret, or behavior changes only ship in a new major version. The reusable workflows (which also
run `ai-delivery`), and the `ai-task` action (which runs `ai-harness`), call this repository's own actions at the same major tag (`@v4`): a
composite action cannot reference a sibling action by a relative path once it is called from a remote ref.


## Variables

Reusable workflows read the `vars` context of the calling repository, so these configuration variables (repository,
organization, or, for the review job, its `environment`) are used whenever the matching input is empty.

The AI workflows (`code-review.yml`, `qa.yml`, `pr-fix.yml`, `merge-decision.yml`, `ai-task.yml`, `ai-complement.yml`,
`branch-update.yml`, and the social content generate and adjust workflows) all take the inputs `harness`,
`opencode-model`, `opencode-variant`, `claude-model`, and `claude-effort`, and resolve each one as the input, then the
[stage variable](#model-per-stage), then the variable below, then the default (`claude` for the harness). Agents run with both harnesses. The
`ai-harness` and `ai-task` actions take the same values as inputs only. Credentials: `opencode` needs
`OPENCODE_MODEL` (and `OPEN_AI_TOKEN` for an `openai/` model); `claude` needs `ANTHROPIC_API_KEY` or
`CLAUDE_CODE_OAUTH_TOKEN`.

| Variable | Used by | Purpose |
|---|---|---|
| `CI_RUNNER` | all | Runner label, or a JSON `runs-on` value such as `{"group":"my-runners"}` for a runner group; defaults to `ubuntu-latest`. |
| `CI_RUNNER_<STAGE>` | AI workflows | Per-stage override of `CI_RUNNER` (same forms); see [Runner per stage](#runner-per-stage). |
| `AI_HARNESS` | AI workflows | `claude` (default) or `opencode`. |
| `OPENCODE_MODEL` | AI workflows | OpenCode model in `provider/model` form; required with `opencode`. |
| `OPENCODE_VARIANT` | AI workflows | OpenCode model variant (provider-specific reasoning effort). |
| `CLAUDE_MODEL`, `CLAUDE_EFFORT` | AI workflows | Claude Code model and effort. |
| `CLAUDE_MODEL_<STAGE>`, `CLAUDE_EFFORT_<STAGE>`, `OPENCODE_MODEL_<STAGE>`, `OPENCODE_VARIANT_<STAGE>` | AI workflows | Per-stage override of the variable without the suffix; see [Model per stage](#model-per-stage). |
| `AI_RTK` | AI workflows | `false` runs the agents without [rtk](../actions/ai-harness/README.md#rtk); anything else (or unset) keeps it on. |
| `AGENT_APP_CLIENT_ID` | AI workflows, `ai-resume.yml`, `ai-complement.yml`, social content workflows (optional) | Client ID of the GitHub App the workflow acts as (set it per `environment` to use one App per role). |
| `JIRA_BASE_URL` | `ai-task.yml` | Jira base URL. |
| `SENTRY_ORG`, `SENTRY_BASE_URL` | `ai-task.yml` | Sentry organization and base URL for the issue tasks. |
| `GOOGLE_DRIVE_CLIENT_ID` | social content workflows | Google OAuth client ID of the Drive app. |
| `FACEBOOK_PAGE_ID`, `FACEBOOK_GRAPH_VERSION`, `INSTAGRAM_USER_ID` | `social-content-publish.yml`; the first two also `social-results.yml`, the last two `social-competitor-watch.yml` | Facebook Page, Graph API version, Instagram account. |
| `YOUTUBE_CLIENT_ID`, `YOUTUBE_DAILY_UPLOAD_LIMIT` | `social-content-publish.yml` | YouTube OAuth client ID and upload limit. |
| `R2_ACCOUNT_ID`, `R2_ENDPOINT`, `R2_BUCKET`, `R2_PUBLIC_BASE_URL` | `social-content-publish.yml` | Public bucket of the Instagram media, when not kept as secrets. |
| `LINKEDIN_ORGANIZATION_ID`, `LINKEDIN_CLIENT_ID`, `LINKEDIN_API_VERSION`, `LINKEDIN_DAILY_CALLS` | `social-content-publish.yml`; the Page and API version also `social-results.yml` | LinkedIn Page, app client ID, API version, and daily call budget. |
| `THREADS_USER_ID` | `social-content-publish.yml` | Threads user ID of the publishing account, when not kept as a secret. |
| `SECRETS_APP_CLIENT_ID` | `social-content-publish.yml` | Client ID of the GitHub App with only Secrets read and write, which saves the rotated `X_REFRESH_TOKEN`. |
| `SLACK_APPROVAL_CHANNEL`, `SLACK_PUBLISHED_CHANNEL`, `SLACK_MANUAL_CHANNEL`, `SLACK_INSIGHTS_CHANNEL` | social content workflows | Slack channel IDs of the optional notifications (with the `SLACK_BOT_TOKEN` secret). |

### Model per stage

Each stage first reads its own variable, so one repository or organization can run a cheaper model where the work is
mechanical and keep the strongest model for implementation. An explicit input still wins, and an unset stage variable
falls back to the generic one, so nothing changes until a stage variable is set.

| Stage | Workflow | `<STAGE>` suffix |
|---|---|---|
| Business refinement | `ai-task.yml` (`task: business-refinement`) | `BUSINESS_REFINEMENT` |
| Technical refinement | `ai-task.yml` (`task: technical-refinement`) | `TECHNICAL_REFINEMENT` |
| Readiness review | `ai-task.yml` (`task: readiness-review`) | `READINESS_REVIEW` |
| Orchestrate | `ai-task.yml` (`task: orchestrate`) | `ORCHESTRATE` |
| Implement | `ai-task.yml` (`task: implement`) | `IMPLEMENT` |
| Issue intake | `ai-task.yml` (`task: issue-intake`) | `ISSUE_INTAKE` |
| Issue resolve | `ai-task.yml` (`task: issue-resolve`) | `ISSUE_RESOLVE` |
| Dependency update | `ai-task.yml` (`task: dependency-update`) | `DEPENDENCY_UPDATE` |
| Code review | `code-review.yml` | `CODE_REVIEW` |
| QA | `qa.yml` | `QA` |
| PR fix | `pr-fix.yml` | `PR_FIX` |
| Merge decision | `merge-decision.yml` | `MERGE_DECISION` |
| Complement | `ai-complement.yml` | `COMPLEMENT` |
| Branch update safety review | `branch-update.yml` (also through `branch-update-command.yml`) | `BRANCH_UPDATE` |
| Social content | `social-content-generate.yml`, `social-content-adjust.yml` | `SOCIAL_CONTENT_GENERATE`, `SOCIAL_CONTENT_ADJUST` |
| Competitor watch | `social-competitor-watch.yml` | `SOCIAL_COMPETITOR_WATCH` |

For example `CLAUDE_MODEL_MERGE_DECISION=claude-haiku-5-5` with `CLAUDE_MODEL=claude-opus-5-5` runs only the merge
decision on Haiku. Callers that pass `claude-model: ${{ vars.CLAUDE_MODEL }}` explicitly bypass the stage variables;
drop those inputs (the workflow reads the variables itself) or pass the stage variable first.
`ai-resume.yml` runs no agent, so it has no model. See [docs/models.md](models.md) for the recommended model and
effort of each stage and why.

### Runner per stage

Each stage also reads its own runner variable, `CI_RUNNER_<STAGE>` with the same suffixes as the model variables
above, so a heavy stage gets a larger runner without moving every other job. For example
`CI_RUNNER_QA=ubicloud-standard-4` runs the QA workflow, whose job starts the application stack and a browser, on a
runner with more disk and memory while the gates and the code review stay on `CI_RUNNER`. The order is the `runs-on`
input, then the stage variable, then `CI_RUNNER`, then `ubuntu-latest`; each accepts a label or a JSON `runs-on` value.
The stage variable applies to every job of the stage's workflow, except in `ai-task.yml`, where it applies to the task
and its follow-up job and the pause check keeps `CI_RUNNER`. Workflows that are not a stage (`ai-resume.yml`,
`quality-join.yml`, `release.yml`, `terraform.yml`, and the other coordination workflows) and
`social-content-publish.yml` and `social-results.yml` read only `CI_RUNNER`.


## Permissions

Reusable workflows can only use the permissions the calling job grants. Set `permissions: {}` at the top of callers
and grant per job. Since v3, every workflow that takes secrets has jobs that request `id-token: write` (for
[Secrets from AWS Secrets Manager](#secrets-from-aws-secrets-manager)), so the caller job must grant it even when it
keeps passing GitHub secrets; GitHub refuses to start the run otherwise. The
[`workflow-permissions`](../actions/workflow-permissions/README.md) action checks your callers for this in CI:

| Workflow | Caller job permissions |
|---|---|
| `code-review.yml` | `checks: write`, `contents: read`, `id-token: write`, `pull-requests: read` |
| `pr-feedback-dispatch.yml` | `actions: write`, `pull-requests: write` |
| `qa.yml` | `actions: write`, `checks: write`, `contents: read`, `id-token: write`, `pull-requests: write` |
| `pr-fix.yml` | `actions: read`, `checks: write`, `id-token: write`, `issues: read`, `pull-requests: read` |
| `merge-decision.yml` | `actions: read`, `checks: read`, `contents: read`, `id-token: write`, `issues: read`, `pull-requests: read`, `statuses: read` |
| `quality-join.yml` | `actions: write`, `checks: read`, `pull-requests: write` |
| `quality-failure.yml` | `actions: write`, `checks: read`, `id-token: write`, `pull-requests: write` |
| `ai-task.yml` | `contents: read`, `id-token: write` |
| `ai-resume.yml` | `id-token: write` only; it acts through the App token |
| `ai-complement.yml` | `id-token: write` only; it acts through the App token |
| `branch-sync.yml` | `contents: write`, `id-token: write`, `issues: write` |
| `branch-update.yml` | `contents: write`, `id-token: write`, `pull-requests: write` |
| `branch-update-suggest.yml` | `contents: read`, `id-token: write`, `pull-requests: write` |
| `branch-update-command.yml` | `contents: write`, `id-token: write`, `pull-requests: write` |
| `release-note.yml` | `contents: read` |
| `release.yml` | `actions: write`, `contents: write` |
| `terraform.yml` | `actions: read`, `checks: read`, `contents: read`, `id-token: write`, `pull-requests: write`, `statuses: write` |
| `terraform-permissions.yml` | `contents: read`, `id-token: write` |
| `social-content-generate.yml`, `social-content-adjust.yml`, `social-content-publish.yml` | `contents: read`, `id-token: write`, `issues: write` |
| `social-competitor-watch.yml` | `contents: read`, `id-token: write` |
| `social-results.yml` | `contents: read`, `id-token: write`, `issues: read` |

## Secrets from AWS Secrets Manager

GitHub can hold only the non-sensitive configuration (variables and inputs) while every secret lives in one AWS
Secrets Manager JSON secret, read at run time through GitHub OIDC. Every reusable workflow that takes `secrets:`
accepts these inputs:

| Input | Default | Description |
|---|---|---|
| `aws-role-to-assume` | `""` | IAM role ARN assumed through GitHub OIDC. |
| `aws-region` | `us-east-1` | Region of the role session and of the secret. |
| `secrets-id` | `""` | Secrets Manager secret ID or ARN; its value is one JSON object. |
| `secrets-map` | `""` | `TARGET=SOURCE` lines: which key of the JSON secret feeds each workflow secret; unmapped secrets use their own name. |

With both `aws-role-to-assume` and `secrets-id` set, a key is in the job environment exactly for the steps that would
get it as a GitHub secret: [`aws-secrets`](../actions/aws-secrets/README.md) exports it (masked) right before the step,
or the back-to-back steps, that use it, and a `Clear secrets from AWS` step (`always()`) empties it right after. So the
harness keys reach only the agent step, the App private key only the settings check and the token step, and no key is
in the environment of a checkout, install, setup, or other step that does not use it. Each credential is then
`secrets.<NAME>` when the caller passes that GitHub secret, otherwise the key of the same name from the JSON secret,
so a caller can move one secret at a time. A job can therefore assume the role more than once.
With both inputs empty, no AWS call is made and only GitHub secrets are used. The workflows that run an agent also need
the App keys in a secret and role of their own, or they refuse to run
([Keep the App keys away from the agent](#keep-the-app-keys-away-from-the-agent-app-role-to-assume)).

```yaml
jobs:
  fix:
    uses: fbrissi/github-actions/.github/workflows/pr-fix.yml@v4
    permissions:
      actions: read
      checks: write
      id-token: write
      issues: read
      pull-requests: read
    with:
      pr-number: ${{ inputs.pr_number }}
      aws-role-to-assume: ${{ vars.AI_MODELS_ROLE_ARN }}
      secrets-id: ${{ vars.AI_MODELS_SECRET_ID }}
      app-role-to-assume: ${{ vars.AI_APPS_ROLE_ARN }}
      app-secrets-id: ${{ vars.AI_APPS_SECRET_ID }}
    # No secrets: block; any GitHub secret still passed here wins over the AWS key of the same name.
```

### One secret per organization and `secrets-map`

Keep one pair of JSON secrets per organization (or per repository), with keys named exactly like that organization's
GitHub secrets, for example:

- `ci/<organization>/models`: `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPEN_AI_TOKEN`.
- `ci/<organization>/apps`: `AGENT_APP_PRIVATE_KEY`, `AUTO_MERGE_APP_PRIVATE_KEY`, `BRANCH_UPDATE_APP_PRIVATE_KEY`,
  `SECRETS_APP_PRIVATE_KEY`.

A caller that feeds a different organization secret into a workflow secret today, such as
`AGENT_APP_PRIVATE_KEY: ${{ secrets.AUTO_MERGE_APP_PRIVATE_KEY }}`, says the same in AWS mode with `secrets-map`
(`app-secrets-map` for the keys of `app-secrets-id`): newline-separated `TARGET=SOURCE` lines, where TARGET is the workflow secret (the name the workflow reads) and SOURCE
the JSON key that feeds it. Secrets without a line read the key of their own name. Each load step uses only the lines
of the keys it exports, so one map serves the whole workflow; every line is still validated (both names
`^[A-Z][A-Z0-9_]*$`, one line per TARGET), and a missing SOURCE is skipped like a missing key.

```yaml
jobs:
  fix:
    uses: fbrissi/github-actions/.github/workflows/pr-fix.yml@v4
    permissions:
      actions: read
      checks: write
      id-token: write
      issues: read
      pull-requests: read
    with:
      pr-number: ${{ inputs.pr_number }}
      aws-role-to-assume: ${{ vars.AI_MODELS_ROLE_ARN }}
      secrets-id: ci/<organization>/models
      app-role-to-assume: ${{ vars.AI_APPS_ROLE_ARN }}
      app-secrets-id: ci/<organization>/apps
      app-secrets-map: |
        AGENT_APP_PRIVATE_KEY=AUTO_MERGE_APP_PRIVATE_KEY

  update:
    uses: fbrissi/github-actions/.github/workflows/branch-update.yml@v4
    permissions:
      contents: write
      id-token: write
      pull-requests: write
    with:
      target: release/1.2
      aws-role-to-assume: ${{ vars.AI_MODELS_ROLE_ARN }}
      secrets-id: ci/<organization>/models
      app-role-to-assume: ${{ vars.AI_APPS_ROLE_ARN }}
      app-secrets-id: ci/<organization>/apps
      app-secrets-map: |
        APPLY_APP_PRIVATE_KEY=BRANCH_UPDATE_APP_PRIVATE_KEY
```

`branch-update-command.yml` passes `secrets-map` and `app-secrets-map` on to `branch-update.yml`.

### Keys

Name the JSON keys exactly like the workflow secrets; each job exports only the ones it uses, and a key that is
missing is skipped, so the job fails later as it would with a missing GitHub secret. Keys must match
`^[A-Z][A-Z0-9_]*$`; string values are used as they are (multi-line PEM keys included), other JSON values as compact
JSON. Non-secret configuration (App client IDs, models, harness, URLs) stays in variables and inputs.

| Workflow | Keys it reads |
|---|---|
| `ai-task.yml` | `AGENT_APP_PRIVATE_KEY`, `OPEN_AI_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `JIRA_EMAIL`, `JIRA_API_TOKEN`, `SENTRY_AUTH_TOKEN`, `RUNTIME_ENV` |
| `code-review.yml`, `merge-decision.yml`, `ai-complement.yml` | `AGENT_APP_PRIVATE_KEY`, `OPEN_AI_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` |
| `qa.yml`, `pr-fix.yml` | the four above and `RUNTIME_ENV` |
| `branch-update.yml`, `branch-update-command.yml` | the four above and `APPLY_APP_PRIVATE_KEY` (the command passes the inputs on to `branch-update.yml`) |
| `ai-resume.yml`, `branch-sync.yml`, `branch-update-suggest.yml`, `quality-failure.yml` | `AGENT_APP_PRIVATE_KEY` |
| `social-content-generate.yml`, `social-content-adjust.yml` | `AGENT_APP_PRIVATE_KEY`, `OPEN_AI_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REFRESH_TOKEN`, `GOOGLE_API_KEY`, `AZURE_SPEECH_KEY`, `SLACK_BOT_TOKEN` |
| `social-content-publish.yml` | `AGENT_APP_PRIVATE_KEY`, `SECRETS_APP_PRIVATE_KEY`, `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REFRESH_TOKEN`, `FACEBOOK_PAGE_ACCESS_TOKEN`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ACCOUNT_ID`, `R2_ENDPOINT`, `R2_BUCKET`, `R2_PUBLIC_BASE_URL`, `LINKEDIN_ORGANIZATION_ID`, `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET`, `LINKEDIN_REFRESH_TOKEN`, `X_CLIENT_ID`, `X_CLIENT_SECRET`, `X_REFRESH_TOKEN`, `THREADS_ACCESS_TOKEN`, `THREADS_USER_ID`, `SLACK_BOT_TOKEN` |
| `social-competitor-watch.yml` | agent's job: `OPEN_AI_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `BRAVE_SEARCH_API_KEY`, `META_AD_LIBRARY_TOKEN`, `INSTAGRAM_DISCOVERY_TOKEN`, `YOUTUBE_API_KEY`, `X_BEARER_TOKEN`; other jobs, from `memory-secrets-id`: `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REFRESH_TOKEN`, `SLACK_BOT_TOKEN` |
| `social-results.yml` | `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REFRESH_TOKEN`, `FACEBOOK_PAGE_ACCESS_TOKEN`, `YOUTUBE_API_KEY`, `LINKEDIN_ACCESS_TOKEN`, `LINKEDIN_ORGANIZATION_ID`, `X_BEARER_TOKEN`, `THREADS_ACCESS_TOKEN`, `SLACK_BOT_TOKEN` |
| `terraform-permissions.yml` | `CLOUDFLARE_API_TOKEN` |

`X_REFRESH_TOKEN` and `THREADS_ACCESS_TOKEN` rotate: `social-content-publish.yml` saves the new value back to the
GitHub secret of the same name (through the secrets App), never to `secrets-id`. Keep those two as GitHub secrets passed
by the caller, or give each its own AWS secret with `x-token-secret-id` and `threads-token-secret-id`, which the
workflow reads and writes with `aws-role-to-assume` ([Tokens in AWS](workflows/social-content.md#tokens-in-aws)); a
rotated X token kept only in `secrets-id` stops working after the next refresh. The social-content workflows also take
`repo-secrets-id` for the keys of one repository (Drive, Google API, Azure Speech, Slack), and Publish takes
`app-role-to-assume`, `app-secrets-id`, and `app-secrets-map` for its App keys
([All credentials in AWS](workflows/social-content.md#all-credentials-in-aws)).

`release.yml` keeps `TFC_API_TOKEN` as a GitHub secret, and `terraform.yml` already reads provider credentials from
its own Secrets Manager secrets.

### Repository secrets (`repo-secrets-id`, `runtime-env-keys`)

`secrets-id` is often one secret per organization, read by every repository of it. A credential that belongs to one
repository, such as its Sentry token or a provider sandbox credential, should not go there. `ai-task.yml`, `pr-fix.yml`,
and `qa.yml` read it from a second JSON secret instead, in the agent's job and with the same `aws-role-to-assume`:

| Input | Default | Description |
|---|---|---|
| `repo-secrets-id` | `""` | Secrets Manager secret (ID or ARN, a JSON object) with only this repository's keys. |
| `runtime-env-keys` | `""` | Comma-, space-, or newline-separated keys of `repo-secrets-id` (each `^[A-Z][A-Z0-9_]*$`) composed into the [runtime environment](delivery/runtime-environment.md). |

From `repo-secrets-id` the job exports only:

- `SENTRY_AUTH_TOKEN`, for the `ai-task.yml` issue tasks (`issue-*`), loaded right after the keys of `secrets-id` so it
  wins over a `SENTRY_AUTH_TOKEN` there, and cleared after the agent step.
- The `runtime-env-keys`, as one `KEY=value` line each of the runtime environment, used exactly where the `RUNTIME_ENV`
  secret is: masked, checked by [`runtime-env`](../actions/runtime-env/README.md) (reserved names refused), exported
  right before `setup-command` or the agent, never to `install-command` or the `dependency-update` task. Keys missing
  from the secret are skipped; a multi-line value fails the step. Empty `runtime-env-keys` reads nothing, so gate it in
  the caller with an expression that yields `''` when the run must not get them.

A GitHub secret of the same name still wins: a non-empty `RUNTIME_ENV` secret replaces the `runtime-env-keys`, and a
`SENTRY_AUTH_TOKEN` secret the key of either secret. With `repo-secrets-id` set, `secrets-id` is no longer read for
`RUNTIME_ENV`, so a stray `RUNTIME_ENV` key in the organization secret never reaches the job; with it empty, nothing
changes. The role needs `secretsmanager:GetSecretValue` on the repository secret too (and `kms:Decrypt` on its key, as
in [IAM role](#iam-role)). Put only that repository's keys in it: the agent's job of every workflow that reads it can
read all of it through the role.

```yaml
jobs:
  qa:
    uses: fbrissi/github-actions/.github/workflows/qa.yml@v4
    needs: runtime-env
    permissions:
      actions: write
      checks: write
      contents: read
      id-token: write
      pull-requests: write
    with:
      pr-number: ${{ inputs.pr_number }}
      aws-role-to-assume: ${{ vars.AI_MODELS_ROLE_ARN }}
      secrets-id: ci/<organization>/models
      repo-secrets-id: ci/<organization>/<repository>
      app-role-to-assume: ${{ vars.AI_APPS_ROLE_ARN }}
      app-secrets-id: ci/<organization>/apps
      runtime-env-keys: ${{ needs.runtime-env.outputs.allowed == 'true' && 'DIGITALSIGN_CREDENTIALS DIGITALSIGN_SCHEDULING_CREDENTIALS' || '' }}
```

### IAM role

Trust the GitHub OIDC provider (`token.actions.githubusercontent.com`, audience `sts.amazonaws.com`) and limit `sub` to
the calling repository and the events its callers run on. The claims come from the caller's run, not from this
repository:

- `repo:<owner>/<repo>:ref:refs/heads/<default branch>` for `workflow_dispatch`, `issue_comment`, `schedule`, and
  `workflow_run` callers (they run on the default branch).
- `repo:<owner>/<repo>:pull_request` for workflows called from `pull_request` events (`code-review.yml`, `qa.yml`,
  `branch-update-suggest.yml`, `terraform-permissions.yml`, when their callers run on pull requests). Fork pull
  requests get no OIDC token, as they get no secrets.
- `repo:<owner>/<repo>:environment:<name>` instead of the two above for jobs that run in an environment (the
  `environment` input; `code-review.yml`, `merge-decision.yml`, and `pr-fix.yml` default to one).

Optionally also require `job_workflow_ref` to start with `fbrissi/github-actions/.github/workflows/` so only these
workflows can assume the role. The role's only permission is reading that secret:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "secretsmanager:GetSecretValue",
      "Resource": "arn:aws:secretsmanager:<region>:<account>:secret:<name>-*"
    },
    {
      "Effect": "Allow",
      "Action": "kms:Decrypt",
      "Resource": "arn:aws:kms:<region>:<account>:key/<key-id>",
      "Condition": { "StringEquals": { "kms:ViaService": "secretsmanager.<region>.amazonaws.com" } }
    }
  ]
}
```

The `kms:Decrypt` statement is needed only when the secret uses a customer managed KMS key. Each caller job must grant
`id-token: write` (see [Permissions](#permissions)); the runner needs the AWS CLI and `jq`, which GitHub-hosted runners
and the [actions-runner image](../images/actions-runner/README.md) have.

### Keep the App keys away from the agent (`app-role-to-assume`)

With one role and one secret, every job that loads a key can read **all** of it: a job with `id-token: write` gives
every step the OIDC token request variables, so code in that job can assume the role and read the whole secret, GitHub
App private keys included. The jobs that run the agent also run untrusted code (the pull request's dependencies through
`install-command`, its `setup-command`, the code under test, and an agent that reads pull request and issue text). An App
private key is long-lived and valid on every repository the App is installed on, so it must never be in reach there.

These workflows support two modes, and refuse anything between them in their first job, before any key, checkout, or
agent:

- **GitHub secrets only:** no `aws-role-to-assume` and no `app-role-to-assume`. Every key is a GitHub secret.
- **AWS with split roles:** `aws-role-to-assume` with `app-role-to-assume`, and, in `ai-task.yml`, `ai-complement.yml`,
  and `nfse-watch.yml`, with [`task-role-to-assume`](#task-app-for-the-agents-that-write-task-role-to-assume)
  (`nfse-watch.yml` has no `app-role-to-assume`). A GitHub secret still wins over an AWS key of the same name.

Split the keys in two secrets, read by two roles:

| Input | Default | Description |
|---|---|---|
| `aws-role-to-assume`, `secrets-id`, `secrets-map` | `""` | The **models** role and secret: model and API tokens (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPEN_AI_TOKEN`, `RUNTIME_ENV`, `JIRA_*`, `SENTRY_AUTH_TOKEN`, the social-content media and Drive keys). Read by the jobs that run the agent; their keys are an accepted risk. |
| `app-role-to-assume` | `""` | The **apps** role. Required with `aws-role-to-assume`: only jobs in `publish-environment` assume it, and no job that runs the agent or pull request code loads an App key from AWS. |
| `app-secrets-id` | `""` | The **apps** secret: `AGENT_APP_PRIVATE_KEY`, `APPLY_APP_PRIVATE_KEY`, and any other key a publish job uses. |
| `app-secrets-map` | `""` | `TARGET=SOURCE` lines for `app-secrets-id`, like `secrets-map`. |
| `publish-environment` | `ai-publish` | GitHub environment of the jobs that read the apps secret. |

The roles are told apart by the environment in the OIDC `sub`: the agent's jobs keep their `environment` (for example
`code-review`, `pr-fix`, `merge-decision`, `qa`), and the jobs that read App keys run in `publish-environment`. Code in
the agent's job cannot change its job's environment, so it can never get a token the apps role trusts. **That trust is
the boundary**, so the apps role must trust only `repo:<owner>/<repo>:environment:<publish-environment>` (or its
[immutable-ID form](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims), `repo:<owner>@<owner-id>/<repo>@<repo-id>:environment:<publish-environment>`, the default
of repositories created, renamed, or transferred after July 15, 2026): never
`ref:refs/heads/<branch>`, `pull_request`, or an agent environment. With `app-role-to-assume`, every job of these
workflows that runs the agent or reads App keys first fails the run when `publish-environment` is empty or equals
`environment` (case-insensitive), and a publish job never falls back to `environment`. The install and setup commands
and the agent also run without the OIDC token request variables, but that is defense in depth only, not a boundary: a
child process can read its parent's environment through `/proc`, and hosted runners allow `sudo`.

With `app-role-to-assume`, the agent's job gets no App key and no App token: the agent reads GitHub with `GITHUB_TOKEN`
(read scopes only) and, through [`ai-harness`](../actions/ai-harness/README.md) `github-outbox`, queues the changes it
would have made (`ai-outbox POST repos/<owner>/<repo>/pulls/<n>/reviews review.json`); code changes stay local commits.
A publish job then runs [`ai-publish`](../actions/ai-publish/README.md): it never checks out or runs the pull request
or the agent, refuses every queued request its workflow does not allow (each workflow allows only its own pull
request, a review only on the reviewed head, a merge only on the decided head and only with `auto-merge`), refuses
commits that change `.github/workflows/**` or do not build on the head the agent started from, refuses everything when
the pull request head moved, and only then pushes (never forced) and sends the requests with the App token. A job
that must read what `GITHUB_TOKEN` cannot (the repository for `pr-fix`, failed check logs, closing issues) gets it from
a `prepare` job in `publish-environment` that fetches it into a bare repository or through the API and hands it over
as an artifact.

| Workflow | With `app-role-to-assume` |
|---|---|
| `code-review.yml` | The agent queues the review; `publish-review` publishes it on the reviewed head and checks it is there. With `review-in-parts`, `previous-review` also reads the App key, to verify the last review's record. |
| `merge-decision.yml` | The agent queues the assessment comment and the merge; `publish-decision` sends them and records or hands off the decision. |
| `pr-fix.yml` | `prepare` bundles the head and base branches, the failed check logs, and the closing issues, and handles an escalation; the agent commits locally and queues its replies; `fix-publish` pushes and replies, then records the round. |
| `qa.yml` | `prepare-qa` exports the closing issues; the agent reads with `GITHUB_TOKEN`; the existing `qa-evidence` and `finish-qa` publish. |
| `branch-update.yml`, `branch-update-command.yml` | The resolving agent's merge commit goes to `resolve-publish`, which runs `resolve-push` on it in a bare repository. |
| `ai-task.yml`, `ai-complement.yml` | Their agents write to GitHub as they work (issues, milestones, branches, pull requests), which a later job cannot replay. Their agent jobs never read the apps secret: with AWS secrets, `task-role-to-assume` is required, and the agent's job mints its token from a task App key of its own ([below](#task-app-for-the-agents-that-write-task-role-to-assume)). Their other jobs use the apps role. |
| `social-content-generate.yml`, `social-content-adjust.yml` | The agent's job reads only the models secret and never an App key from AWS: the review issue is opened with `GITHUB_TOKEN` (or a GitHub secret `AGENT_APP_PRIVATE_KEY`). |
| `social-competitor-watch.yml` | No App key. Its second role is `memory-role-to-assume`, required with `aws-role-to-assume`, for the Drive and Slack keys ([Competitor watch](workflows/social-content.md#competitor-watch)). |
| `ai-resume.yml`, `branch-sync.yml`, `branch-update-suggest.yml`, `quality-failure.yml`, `social-content-publish.yml`, `social-results.yml` | Unchanged: they never run the agent or pull request code, and they take an `environment` input. To use the apps role and secret as their `aws-role-to-assume` and `secrets-id`, call them with `environment: <publish-environment>`, the only `sub` the apps role trusts. |
| `terraform-permissions.yml` | Unchanged, and it has no `environment` input, so its `sub` is `ref:` or `pull_request`, which the apps role must never trust. Do not give it the apps role: it reads only `CLOUDFLARE_API_TOKEN` and checks out pull request code, so give it a role and secret of its own. |

Every job that reads the apps secret also runs in `publish-environment`, including the existing trusted jobs (gates,
finish, follow-up, handoff, push). Give it a deployment branch rule for the branch the callers run on (the default
branch), no required reviewers, and no wait timer; a job that waits on it holds its check run open. Callers grant the
same permissions as before: the new jobs need only `id-token: write`.

Caller changes, for example for Code Review and PR Fix (the role ARNs and secret names are placeholders, kept in
variables):

```yaml
jobs:
  review:
    uses: fbrissi/github-actions/.github/workflows/code-review.yml@v4
    permissions:
      checks: write
      contents: read
      id-token: write
      pull-requests: read
    with:
      pr-number: ${{ inputs.pr_number }}
      aws-role-to-assume: ${{ vars.AI_MODELS_ROLE_ARN }}
      secrets-id: ${{ vars.AI_MODELS_SECRET_ID }}
      app-role-to-assume: ${{ vars.AI_APPS_ROLE_ARN }}
      app-secrets-id: ${{ vars.AI_APPS_SECRET_ID }}
      publish-environment: ai-publish
```

IAM: two roles, each with the [policy above](#iam-role) on its own secret only.

- Models role: `sub` `repo:<owner>/<repo>:environment:<name>` for each agent environment (`code-review`, `pr-fix`,
  `merge-decision`, `qa`, and the `environment` of the other AI callers). Never `publish-environment`.
- Apps role: `sub` `repo:<owner>/<repo>:environment:ai-publish` (your `publish-environment`) only, or its immutable-ID
  form. Never an agent environment, never `pull_request`, never `ref:refs/heads/<branch>`: a `ref:` subject also matches
  every other job on that branch with `id-token: write`, agent jobs included when they run without an environment.
- The apps secret must not be readable by the models role (a resource policy that denies every other principal makes
  that hold even if a policy is widened later).

### Task App for the agents that write (`task-role-to-assume`)

The `ai-task.yml` and `ai-complement.yml` agents create issues, branches, and pull requests while they work, so their
job needs an App token. With `task-role-to-assume`, that token comes from a separate task App whose key is the only key
of a third secret:

| Input | Default | Description |
|---|---|---|
| `task-role-to-assume` | `""` | The **task** role. Mints the agent's token from `task-secrets-id`. Required with AWS secrets. |
| `task-secrets-id` | `""` | The **task** secret: `TASK_APP_PRIVATE_KEY` only. |
| `task-secrets-map` | `""` | `TARGET=SOURCE` lines for `task-secrets-id`, like `secrets-map`. |
| `task-environment` | `ai-task` | GitHub environment of the agent's job when `task-role-to-assume` is set. |
| `task-client-id` | `""` | Client ID of the task App; empty uses the `TASK_APP_CLIENT_ID` variable. |

With it, the agent's job runs in `task-environment`, loads `TASK_APP_PRIVATE_KEY` right before the settings check and
the token step and clears it right after, loads the model tokens from `secrets-id` as before, and never reads
`app-secrets-id` (nor an App key from `secrets-id`). The job fails before any key or agent when `task-environment` is
empty or equals `publish-environment` (case-insensitive). The other jobs of these workflows keep using the apps role in
`publish-environment`. With GitHub secrets only, the agent's token comes from the `AGENT_APP_PRIVATE_KEY` GitHub
secret, which is less isolated: that key can do everything its App can. Code in the agent's job can read the task key
while the job runs, so give the task App only what [the task App](delivery/github-app.md#one-app-per-role) lists: no `workflows`, no
`actions` write, no merge. In this mode `orchestrate` writes the implement runs it wants to a request file, and the
follow-up job in `publish-environment` checks and dispatches them
([dispatch requests](delivery/github-app.md#task-mode-dispatch-requests)).

Trust, per role (the `sub` claim, or its immutable-ID form, the default of repositories created,
renamed, or transferred after July 15, 2026):

- Task role: only `repo:<owner>/<repo>:environment:<task-environment>`, reading only the task secret. Never
  `publish-environment`, another agent environment, `pull_request`, or `ref:refs/heads/<branch>`; run no other job in
  `task-environment`.
- Models role: the agent environments, now including `task-environment`.
- Apps role: only `publish-environment`, as above.
