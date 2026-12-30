# PR Feedback Dispatch

`.github/workflows/pr-feedback-dispatch.yml` needs no secrets and never checks out code. It skips fork pull
requests, whose `GITHUB_TOKEN` is read-only. When the dispatch fails, a second job comments on the pull request with the
reason and how to resume (`pull-requests: write`).

```yaml
# .github/workflows/pr-feedback.yml
name: PR Feedback

on:
  pull_request_review:
    types: [submitted]
  check_run:
    types: [completed]

permissions: {}

jobs:
  dispatch:
    name: PR Feedback
    uses: fbrissi/github-actions/.github/workflows/pr-feedback-dispatch.yml@v4
    permissions:
      actions: write
      pull-requests: write
    with:
      ignore-authors: my-fixer-app[bot]
```

| Input | Default | Description |
|---|---|---|
| `fix-workflow` | `pr-fix.yml` | Dispatched with `pr_number` on a `changes_requested` review, a `commented` one by a person with a body or inline comments, or a `commented` one by a bot with a new inline comment. Empty disables it. |
| `merge-workflow` | `merge-decision.yml` | Dispatched with `pr_number` on an `approved` review, a `commented` review by a bot with a body and no new inline comment (the merge gate reads its [verdict](review-verdict.md), not its text), or a successful `merge-check-name` check run. Empty disables it. The merge gates, human approvals included, still apply. |
| `ignore-authors` | `""` | Logins whose reviews never dispatch a fix, for example the fixer App bot, whose thread replies also emit review events. |
| `ignore-reply-authors` | `""` | Logins whose reply-only reviews (no body, every inline comment a reply) never dispatch a fix. Use it instead of `ignore-authors` when one App both reviews and fixes, so its new reviews still dispatch fixes. |
| `merge-check-name` | `Code Review` | Successful check run that dispatches `merge-workflow` for each pull request in `check_run.pull_requests` (same repository only). Empty disables it. |
| `runs-on` | `CI_RUNNER`, then `ubuntu-latest` | Runner label, or a JSON `runs-on` value (`{"group":"..."}`). |

GitHub never starts `check_run` workflows for check runs whose suite was created by GitHub Actions, and events caused
by `GITHUB_TOKEN` never start workflows (except `workflow_dispatch` and `repository_dispatch`). The `Code Review`
check run of [`code-review.yml`](code-review.md) is one of those, so `merge-check-name` only fires for check runs that
another GitHub App creates. The review arrives before its check completes, and the merge gate waits for that check, so
without the [quality join](review-and-qa.md) dispatch the merge workflow from the Code Review caller once the review
succeeds. A repository that dispatches it this way has no QA check: set `qa-check-name: ""` in the callers of
[`merge-decision.yml` and `pr-fix.yml`](review-verdict.md#repositories-without-qa). Without this job, a review whose verdict asks for changes only in its text waits for the next event:

```yaml
  merge-decision:
    name: Dispatch Merge Decision
    needs: code-review
    runs-on: ubuntu-latest
    permissions:
      actions: write
    steps:
      - uses: actions/github-script@v9
        env:
          PR_NUMBER: ${{ inputs.pr_number }}
        with:
          script: |
            await github.rest.actions.createWorkflowDispatch({
              owner: context.repo.owner,
              repo: context.repo.repo,
              workflow_id: 'merge-decision.yml',
              ref: context.payload.repository.default_branch,
              inputs: { pr_number: process.env.PR_NUMBER },
            });
```
