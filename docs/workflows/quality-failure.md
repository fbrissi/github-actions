# Quality Failure

`.github/workflows/quality-failure.yml` keeps a pull request moving when its quality workflow fails. A green run
dispatches the code review and QA, whose join dispatches PR Fix; a red one dispatches nothing, so without this the
pull request waits for a person. Call it from a `workflow_run` workflow on the quality workflow's `completed` event.
That caller always runs from the default branch, so a pull request cannot change it. Adding it is the opt-in.

For each failed run with a `pull_request` event, the `pr-gate` [`quality-failure`](../../actions/pr-gate/README.md) command:

1. **Skips** a cancelled or successful run (a cancelled run was superseded by a newer push), a fork, a run whose head is
   no longer the pull request's head, and a pull request that PR Fix would skip: not opted in (`opt-in-label` or
   `branch-prefixes`), or carrying `escalation-label`. It also waits when a fix pass was already dispatched for the
   head (its own marker, or a Merge Decision repair) or the `check-name` pass is running there.
2. **Hands off** to a person, with the [handoff](../delivery/stages.md) of PR Fix (mentions the requester, offers
   `/ai-resume pr-fix`, one per head commit), when a pass cannot repair the failure: a job cancelled (with no other
   failed job; jobs cancelled by a fail-fast matrix next to a real failure do not count), timed out, or failed without
   a failed step or only in an `infrastructure-steps` step; a failed job that also failed in the newest completed run of
   the same workflow on the base branch; a head a fix pass already ran on; or a fix workflow missing from the default
   branch.
3. **Dispatches** `fix-workflow` on the default branch with `pr_number` and `instructions`: the failed jobs and steps,
   the run link, and how to read their logs. A caller without an `instructions` input gets `pr_number` only. It
   records a `<!-- quality-failure dispatched head=<sha> -->` comment, which Merge Decision also waits for. The pass is
   a PR Fix round like any other: after `max-rounds` passes PR Fix escalates with `escalation-label` instead of running.

Jobs matching `ignore-jobs` never count, for example an aggregate job that fails whenever another does: without it,
that job would match the base branch's failures every time.

```yaml
# .github/workflows/quality-failure.yml
name: Quality Failure

on:
  workflow_run:
    workflows: [Quality Checks]
    types: [completed]

permissions: {}

jobs:
  quality-failure:
    uses: fbrissi/github-actions/.github/workflows/quality-failure.yml@v3
    permissions:
      actions: write
      checks: read
      id-token: write
      pull-requests: write
    with:
      branch-prefixes: feature/ release/ hotfix/ bugfix/
      ignore-jobs: ^Quality Checks$
    secrets: inherit
```

The PR Fix caller must accept the `instructions` input (see [PR Fix](pr-fix.md)) for the failed jobs to reach the
prompt. The handoff job runs in `environment` with the agent App (`AGENT_APP_CLIENT_ID`, `AGENT_APP_PRIVATE_KEY`,
`Issues: Read` and `Pull requests: Read and write`); without them the handoff is a warning in the run.

| Input | Default | Description |
|---|---|---|
| `fix-workflow` | `pr-fix.yml` | PR Fix caller dispatched with `pr_number` and `instructions`. |
| `opt-in-label`, `branch-prefixes`, `max-rounds`, `escalation-label`, `check-name` | as in [PR Fix](pr-fix.md) | Use the values of the PR Fix caller. |
| `infrastructure-steps` | `^(Set up job\|Initialize containers\|Complete job\|Post .+)$` | Step names whose failure is the runner's or the infrastructure's; add steps such as credential setup. |
| `ignore-jobs` | `""` | Job names that never count, for example `^Quality Checks$`. |
| `environment` | `pr-fix` | Environment of the handoff job. |
| `agent-client-id` | `AGENT_APP_CLIENT_ID` | Client ID of the App that posts the handoff. |
| `runs-on` | `CI_RUNNER`, then `ubuntu-latest` | Runner label, or a JSON `runs-on` value. |
| `aws-role-to-assume` | `""` | IAM role ARN assumed through GitHub OIDC to read `secrets-id`; the caller job needs `id-token: write`. See [Secrets from AWS Secrets Manager](../configuration.md#secrets-from-aws-secrets-manager). |
| `aws-region` | `us-east-1` | Region of the role session and of `secrets-id`. |
| `secrets-id` | `""` | Secrets Manager secret (ID or ARN, a JSON object) whose keys stand in for the secrets the caller does not pass. Empty uses only GitHub secrets. |
| `secrets-map` | `""` | `TARGET=SOURCE` lines: which key of the JSON secret feeds each workflow secret; unmapped secrets use their own name. See [Secrets from AWS Secrets Manager](../configuration.md#one-secret-per-organization-and-secrets-map). |

Secret: `AGENT_APP_PRIVATE_KEY` (optional). Output: `result` (`fix`, `handoff`, or `skip`).
