# GitHub App

The App the agent acts as needs the permissions in [Setup from zero](setup.md). The token handed to the
agent is scoped per task:

| Task | Token permissions |
|---|---|
| `business-refinement`, `technical-refinement`, `readiness-review` | `contents: read`, `issues: write`, `pull-requests: read` |
| `orchestrate` | `contents: write`, `issues: write`, `pull-requests: write`, `actions: write` |
| `implement`, `issue-resolve`, `dependency-update` | `contents: write`, `issues: write`, `pull-requests: write` |
| `issue-intake` | `contents: read`, `issues: write`, `pull-requests: read` |
| any, with `project` | adds `organization-projects: write` |
| any, with `app-token-permission-issue-fields: write` | adds `issue-fields: write` |
| `implement`, `issue-resolve`, with `app-token-permission-workflows: write` | adds `workflows: write` |
| any, with `app-token-repositories` | the same permissions in the listed repositories too |
| follow-up job | `actions: write`, `contents: read` (the delivery profile), `issues: write`, `pull-requests: read`; with `project`, `organization-projects: write` |

Organization issue field values (for example Priority, Effort, Start date, Target date) need the `issue-fields:
write` token permission. Set `app-token-permission-issue-fields: write` when the profile uses issue fields and the
agent App has the Issue fields permission; without it the agent cannot set them and readiness review sends the
issues back.

A task that creates or changes files under `.github/workflows/` needs the `workflows: write` token permission, or
GitHub refuses the push. Set `app-token-permission-workflows: write` on the caller only when the profile allows it and
the agent App has the Workflows permission; only `implement` and `issue-resolve` honor it, and the default (empty)
keeps the token without it. Review every workflow change the agent opens: it can alter CI and the secrets its jobs read.

The token reaches only the repository the workflow runs in, even when the App is installed on more. A task that
must read another repository of the same owner (shared Terraform modules or libraries, for example) gets a 404
there unless the caller lists it in `app-token-repositories` (comma-separated names, without the owner). The App must
be installed on those repositories, and the token gets the same permissions there as here, so `implement` can also
push to them: list only repositories the profile lets the agent work with.

Set `project` as a workflow input, not only in the profile, so the token gets the projects permission. Projects
must belong to the organization that owns the repository: App installation tokens cannot reach projects of
a user account or of another organization. The token expires after one hour, so keep `timeout-minutes` under it. It
has no `workflows` permission, so the agent cannot push changes to `.github/workflows/`.

## One App per role

Keep the private keys only in AWS Secrets Manager and give each job only the App its role needs. Five Apps per
organization, each with the smallest permissions (`metadata: read` is always granted):

| App | Used by | Repository permissions | Key in |
|---|---|---|---|
| Reviewer | `code-review.yml`, `qa.yml` publish jobs | `contents: read`, `issues: write`, `pull-requests: write`, `checks: read` | apps secret |
| Publisher | `pr-fix.yml` push, `merge-decision.yml` merge, stage dispatches, the gate, finish, follow-up, and handoff jobs | `contents: write`, `pull-requests: write`, `issues: write`, `actions: write` | apps secret |
| Task | the agent job of `ai-task.yml` and `ai-complement.yml` (with `task-role-to-assume`) | `contents: write`, `issues: write`, `pull-requests: write`, `issue-fields: write`; organization `projects: write`. No `workflows`, no `actions` | task secret |
| Branch updater | `branch-sync.yml`, `branch-update.yml` apply and resolve, release promotion | `contents: write`, `pull-requests: write`, `workflows: write` (the only App with it) | apps secret |
| Secrets | `social-content-publish.yml` token rotation | `secrets: write` only | apps secret |

Three secrets per organization (names are examples): `<prefix>/<org>/models` with the model and API tokens, read by
the agent jobs (`aws-role-to-assume`, `secrets-id`); `<prefix>/<org>/apps` with the reviewer, publisher, branch updater,
and secrets App keys, read only by publish jobs in `publish-environment` (`app-role-to-assume`, `app-secrets-id`); and
`<prefix>/<org>/task` with only `TASK_APP_PRIVATE_KEY`, read only by the agent job of `ai-task.yml` and
`ai-complement.yml` in `task-environment` (`task-role-to-assume`, `task-secrets-id`). Point `agent-client-id` at the
App the workflow's publish jobs act as, and `task-client-id` (or the `TASK_APP_CLIENT_ID` variable) at the task App.
Roles and trust: [Task App for the agents that write](../configuration.md#task-app-for-the-agents-that-write-task-role-to-assume).

With the task App, the task token never asks for `actions` or `workflows`: `orchestrate` cannot dispatch the
implementation runs itself, and `app-token-permission-workflows` is ignored for the agent. An agent misled by what it
read can still use the task token (one hour, this repository) to write issues, pull requests, and branches; it can
never merge, change workflows, dispatch runs, or reach another App's key.
