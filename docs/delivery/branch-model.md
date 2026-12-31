# Branch model

The examples use this model; the concrete names (templates, the release of a bugfix) live in the repository profiles
of fbrissi/ai-skills.

| Branch | From | Pull request into | Purpose |
|---|---|---|---|
| `feature/*` | a `release/*` | that `release/*` | New work: one task of a milestone. |
| `release/*` | `main` | `main` | A release being prepared; in the delivery flow, the milestone (aggregating) branch. |
| `hotfix/*` | `main` | `main` | Urgent production fix. |
| `bugfix/*` | the open `release/*` | that `release/*` | Non-urgent production bug; with no open release, the flow opens one. |
| `develop` | `main` | – | Optional backup of `main`, fast-forwarded by [Branch Sync](../workflows/branch-sync.md). |

`main` is the default branch. Prefixes are plain `startsWith` matches and the inputs take any list, so callers that
still have open branches with older prefixes (for example `feat/`) can keep them next to the new ones until those
branches are merged.


## PR follow-up for task branches

Task PRs (`feature/*` into `release/*`), release PRs (`release/*` into `main`), and fix PRs (`hotfix/*` into `main`,
`bugfix/*` into a `release/*`) go through the [PR Feedback Loop](../workflows/pr-feedback-loop.md):

```yaml
# .github/workflows/pr-fix.yml
jobs:
  pr-fix:
    uses: fbrissi/github-actions/.github/workflows/pr-fix.yml@v4
    permissions:
      actions: read
      checks: write
      id-token: write
      issues: read
      pull-requests: read
    with:
      pr-number: ${{ inputs.pr_number }}
      branch-prefixes: feature/ release/ hotfix/ bugfix/
      instructions: ${{ inputs.instructions }}
    secrets: inherit
```

```yaml
# .github/workflows/merge-decision.yml
jobs:
  merge-decision:
    uses: fbrissi/github-actions/.github/workflows/merge-decision.yml@v4
    permissions:
      actions: read
      checks: read
      contents: read
      id-token: write
      issues: read
      pull-requests: read
      statuses: read
    with:
      pr-number: ${{ inputs.pr_number }}
      branch-prefixes: feature/ release/ hotfix/ bugfix/
      # PRs into a release branch opened by the agent App merge on the AI review, green CI, and a low merge-risk
      # rating; PRs by people, and every PR into main (release and hotfix), still need one human approval.
      human-approval-exempt-base-prefixes: release/
      human-approval-exempt-authors: my-agent[bot]
      auto-merge: true
      instructions: ${{ inputs.instructions }}
    secrets: inherit
```

Without a [QA workflow](../workflows/review-and-qa.md), add `qa-check-name: ""` to both callers.

Keep the [PR Feedback Dispatch](../workflows/pr-feedback-dispatch.md) caller and the Code Review caller as they are. When a
release or hotfix PR waits for its approval, Merge Decision requests a review from the requester and mentions them once;
their approval dispatches the decision again. When PR Fix escalates, its handoff offers a `pr-fix` resume.
