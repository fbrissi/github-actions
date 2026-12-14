# Configuration

Versioning, the variables every workflow reads from the calling repository, the model per stage, and the permissions each caller job grants.

## Versioning

Releases follow [Semantic Versioning](https://semver.org/) and are cut from [CHANGELOG.md](../CHANGELOG.md): every
pull request adds a `## vX.Y.Z` heading, and merging it creates the `vX.Y.Z` tag and GitHub release and moves the
major tag (`v3` for 3.x) to it.

- `@v3` follows every compatible release. This is what the examples use; `@v2` and `@v1` stay on their last releases.
- `@v3.0.0` or a full commit SHA freezes the version; Dependabot (`github-actions` ecosystem) can bump it.

Breaking input, secret, or behavior changes only ship in a new major version. The reusable workflows (which also
run `ai-delivery`), and the `ai-task` action (which runs `ai-harness`), call this repository's own actions at the same major tag (`@v3`): a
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
| `AI_HARNESS` | AI workflows | `claude` (default) or `opencode`. |
| `OPENCODE_MODEL` | AI workflows | OpenCode model in `provider/model` form; required with `opencode`. |
| `OPENCODE_VARIANT` | AI workflows | OpenCode model variant (provider-specific reasoning effort). |
| `CLAUDE_MODEL`, `CLAUDE_EFFORT` | AI workflows | Claude Code model and effort. |
| `CLAUDE_MODEL_<STAGE>`, `CLAUDE_EFFORT_<STAGE>`, `OPENCODE_MODEL_<STAGE>`, `OPENCODE_VARIANT_<STAGE>` | AI workflows | Per-stage override of the variable without the suffix; see [Model per stage](#model-per-stage). |
| `AI_RTK` | AI workflows | `false` runs the agents without [rtk](../actions/ai-harness/README.md#rtk); anything else (or unset) keeps it on. |
| `AGENT_APP_CLIENT_ID` | AI workflows, `ai-resume.yml`, `ai-complement.yml`, social content workflows (optional) | Client ID of the GitHub App the workflow acts as (set it per `environment` to use one App per role). |
| `JIRA_BASE_URL` | `ai-task.yml` | Jira base URL. |
| `SENTRY_ORG`, `SENTRY_BASE_URL` | `ai-task.yml` | Sentry organization and base URL for the issue tasks. |
| `AGENT_APP_ID` | `code-review.yml` | Deprecated fallback for `AGENT_APP_CLIENT_ID`. |
| `GOOGLE_DRIVE_CLIENT_ID` | social content workflows | Google OAuth client ID of the Drive app. |
| `FACEBOOK_PAGE_ID`, `FACEBOOK_GRAPH_VERSION`, `INSTAGRAM_USER_ID` | `social-content-publish.yml` | Facebook Page, Graph API version, Instagram account. |
| `YOUTUBE_CLIENT_ID`, `YOUTUBE_DAILY_UPLOAD_LIMIT` | `social-content-publish.yml` | YouTube OAuth client ID and upload limit. |
| `R2_ACCOUNT_ID`, `R2_ENDPOINT`, `R2_BUCKET`, `R2_PUBLIC_BASE_URL` | `social-content-publish.yml` | Public bucket of the Instagram media, when not kept as secrets. |
| `LINKEDIN_ORGANIZATION_ID`, `LINKEDIN_CLIENT_ID`, `LINKEDIN_API_VERSION`, `LINKEDIN_DAILY_CALLS` | `social-content-publish.yml` | LinkedIn Page, app client ID, API version, and daily call budget. |
| `THREADS_USER_ID` | `social-content-publish.yml` | Threads user ID of the publishing account, when not kept as a secret. |
| `SECRETS_APP_CLIENT_ID` | `social-content-publish.yml` | Client ID of the GitHub App with only Secrets read and write, which saves the rotated `X_REFRESH_TOKEN`. |
| `SLACK_APPROVAL_CHANNEL`, `SLACK_PUBLISHED_CHANNEL`, `SLACK_MANUAL_CHANNEL` | social content workflows | Slack channel IDs of the optional notifications (with the `SLACK_BOT_TOKEN` secret). |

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

For example `CLAUDE_MODEL_MERGE_DECISION=claude-haiku-5-5` with `CLAUDE_MODEL=claude-opus-5-5` runs only the merge
decision on Haiku. Callers that pass `claude-model: ${{ vars.CLAUDE_MODEL }}` explicitly bypass the stage variables;
drop those inputs (the workflow reads the variables itself) or pass the stage variable first.
`ai-resume.yml` runs no agent, so it has no model. See [docs/models.md](models.md) for the recommended model and
effort of each stage and why.


## Permissions

Reusable workflows can only use the permissions the calling job grants. Set `permissions: {}` at the top of callers
and grant per job. Since v3, every workflow that takes secrets has jobs that request `id-token: write` (for
[Secrets from AWS Secrets Manager](#secrets-from-aws-secrets-manager)), so the caller job must grant it even when it
keeps passing GitHub secrets; GitHub refuses to start the run otherwise:

| Workflow | Caller job permissions |
|---|---|
| `code-review.yml` | `checks: write`, `contents: read`, `id-token: write`, `pull-requests: read` |
| `pr-feedback-dispatch.yml` | `actions: write`, `pull-requests: read` |
| `qa.yml` | `actions: write`, `checks: write`, `contents: read`, `id-token: write`, `pull-requests: write` |
| `pr-fix.yml` | `checks: write`, `id-token: write`, `issues: read`, `pull-requests: read` |
| `merge-decision.yml` | `actions: read`, `checks: read`, `contents: read`, `id-token: write`, `issues: read`, `pull-requests: read`, `statuses: read` |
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
| `terraform.yml` | `contents: read`, `id-token: write`, `pull-requests: write`, `statuses: write` |
| `terraform-permissions.yml` | `contents: read`, `id-token: write` |
| `social-content-generate.yml`, `social-content-adjust.yml`, `social-content-publish.yml` | `contents: read`, `id-token: write`, `issues: write` |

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
With either input empty, nothing changes: no AWS call is made and only GitHub secrets are used.

```yaml
jobs:
  fix:
    uses: fbrissi/github-actions/.github/workflows/pr-fix.yml@v3
    permissions:
      checks: write
      id-token: write
      issues: read
      pull-requests: read
    with:
      pr-number: ${{ inputs.pr_number }}
      aws-role-to-assume: ${{ vars.AI_SECRETS_ROLE_ARN }}
      secrets-id: ${{ vars.AI_SECRETS_ID }}
    # No secrets: block; any GitHub secret still passed here wins over the AWS key of the same name.
```

### One secret per organization and `secrets-map`

Keep one JSON secret per organization (or per repository), with keys named exactly like that organization's GitHub
secrets, for example:

- `ci/fbrissi`: `AGENT_APP_PRIVATE_KEY`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPEN_AI_TOKEN`.
- `ci/oliblish-dev`: `AGENT_APP_PRIVATE_KEY`, `AUTO_MERGE_APP_PRIVATE_KEY`, `BRANCH_UPDATE_APP_PRIVATE_KEY`,
  `SECRETS_APP_PRIVATE_KEY`, and the model tokens.

A caller that feeds a different organization secret into a workflow secret today, such as
`AGENT_APP_PRIVATE_KEY: ${{ secrets.AUTO_MERGE_APP_PRIVATE_KEY }}`, says the same in AWS mode with `secrets-map`:
newline-separated `TARGET=SOURCE` lines, where TARGET is the workflow secret (the name the workflow reads) and SOURCE
the JSON key that feeds it. Secrets without a line read the key of their own name. Each load step uses only the lines
of the keys it exports, so one map serves the whole workflow; every line is still validated (both names
`^[A-Z][A-Z0-9_]*$`, one line per TARGET), and a missing SOURCE is skipped like a missing key.

```yaml
jobs:
  fix:
    uses: fbrissi/github-actions/.github/workflows/pr-fix.yml@v3
    permissions:
      checks: write
      id-token: write
      issues: read
      pull-requests: read
    with:
      pr-number: ${{ inputs.pr_number }}
      aws-role-to-assume: ${{ vars.AI_SECRETS_ROLE_ARN }}
      secrets-id: ci/oliblish-dev
      secrets-map: |
        AGENT_APP_PRIVATE_KEY=AUTO_MERGE_APP_PRIVATE_KEY

  update:
    uses: fbrissi/github-actions/.github/workflows/branch-update.yml@v3
    permissions:
      contents: write
      id-token: write
      pull-requests: write
    with:
      target: release/1.2
      aws-role-to-assume: ${{ vars.AI_SECRETS_ROLE_ARN }}
      secrets-id: ci/oliblish-dev
      secrets-map: |
        APPLY_APP_PRIVATE_KEY=BRANCH_UPDATE_APP_PRIVATE_KEY
```

`branch-update-command.yml` passes `secrets-map` on to `branch-update.yml`.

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
| `terraform-permissions.yml` | `CLOUDFLARE_API_TOKEN` |

`X_REFRESH_TOKEN` and `THREADS_ACCESS_TOKEN` rotate: `social-content-publish.yml` saves the new value back to the
GitHub secret of the same name (through the secrets App), never to AWS. Keep those two as GitHub secrets passed by the
caller, since the GitHub secret wins; a rotated X token kept only in AWS stops working after the next refresh.

`release.yml` keeps `TFC_API_TOKEN` as a GitHub secret, and `terraform.yml` already reads provider credentials from
its own Secrets Manager secrets.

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
