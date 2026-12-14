# Configuration

Versioning, the variables every workflow reads from the calling repository, the model per stage, and the permissions each caller job grants.

## Versioning

Releases follow [Semantic Versioning](https://semver.org/) and are cut from [CHANGELOG.md](../CHANGELOG.md): every
pull request adds a `## vX.Y.Z` heading, and merging it creates the `vX.Y.Z` tag and GitHub release and moves the
major tag (`v2` for 2.x) to it.

- `@v2` follows every compatible release. This is what the examples use; `@v1` stays on the last v1 release.
- `@v2.0.0` or a full commit SHA freezes the version; Dependabot (`github-actions` ecosystem) can bump it.

Breaking input, secret, or behavior changes only ship in a new major version. The reusable workflows (which also
run `ai-delivery`), and the `ai-task` action (which runs `ai-harness`), call this repository's own actions at the same major tag (`@v2`): a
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
and grant per job:

| Workflow | Caller job permissions |
|---|---|
| `code-review.yml` | `checks: write`, `contents: read`, `pull-requests: read` |
| `pr-feedback-dispatch.yml` | `actions: write`, `pull-requests: read` |
| `pr-fix.yml` | `checks: write`, `issues: read`, `pull-requests: read` |
| `merge-decision.yml` | `actions: read`, `checks: read`, `contents: read`, `issues: read`, `pull-requests: read`, `statuses: read` |
| `ai-task.yml` | `contents: read` |
| `ai-resume.yml` | none (`{}`); it acts through the App token |
| `ai-complement.yml` | none (`{}`); it acts through the App token |
| `branch-sync.yml` | `contents: write`, `issues: write` |
| `branch-update.yml` | `contents: write`, `pull-requests: write` |
| `branch-update-suggest.yml` | `contents: read`, `pull-requests: write` |
| `branch-update-command.yml` | `contents: write`, `pull-requests: write` |
| `release-note.yml` | `contents: read` |
| `release.yml` | `actions: write`, `contents: write` |
| `terraform.yml` | `contents: read`, `id-token: write`, `pull-requests: write`, `statuses: write` |
| `terraform-permissions.yml` | `contents: read` |
| `social-content-generate.yml`, `social-content-adjust.yml`, `social-content-publish.yml` | `contents: read`, `issues: write` |
