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
