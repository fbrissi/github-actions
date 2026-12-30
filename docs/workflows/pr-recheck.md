# PR Recheck

`.github/workflows/pr-recheck.yml` brings the required checks of a same-repository pull request head to a final state
without an admin bypass. It needs no secrets, never checks out code, and never pushes, merges, or bypasses a rule: it
reruns workflow runs and dispatches the review and QA callers on the default branch, as the quality workflow does.

It runs on a `/recheck` comment (one pull request; failed runs and failed checks are retried too, and it replies with
what it did), on a schedule (every open, ready, same-repository pull request, newest first, up to 50), or dispatched
with `pr-number`.

## Why checks get stuck

| Situation | What is left | What `recheck` does |
|---|---|---|
| The head is pushed while the pull request is a draft and it is marked ready seconds later. GitHub can start a single run for both events, with the draft payload, and no run for `ready_for_review`. | The quality job `skipped` (a skipped required check passes), and the review and QA callers were never dispatched. | Reruns that quality run once. A rerun keeps the payload of the first attempt (`draft: true`), so gate the quality jobs on the live state with [`pr-gate` `pr-ready`](#gate-on-the-live-draft-state); otherwise it says so and asks for a draft and ready toggle. |
| A run is cancelled (by hand, or by a concurrency group with no newer run of the head). | The run's checks `cancelled`; a check run created by the review or QA workflow stays `in_progress`, since their finish job does not run on a cancel. | Reruns the newest cancelled `pull_request` run of each workflow on the head, and dispatches the review or QA caller whose check is stuck behind a finished run (it reuses the stuck check run and completes it). |
| The quality checks passed but the dispatch did not happen or the dispatched run failed before reporting its check. | `Code Review` or `AI QA` never reported. | Dispatches the caller of each missing required check, unless a run of it started after the quality job is still queued or running. |
| A required check ended without a verdict (`cancelled`, `timed_out`, `stale`, `action_required`). | A check that blocks the merge. | Dispatches its caller again. With `/recheck`, a `failure` too. |
| The `Code Review` check succeeded, but its [verdict](review-verdict.md) is partial or missing. | The pull request waits for a person. | Names it. With `/recheck`, dispatches the review again. |
| A required check was added, or its workflow reached the base, after the last push of the head. | The check is never reported (no run to retry). | Names it: update the branch or push a commit. |
| The head was pushed with the job's `GITHUB_TOKEN` (for example a branch update with no App configured). | No `pull_request` run at all. | Names it: push a commit, or convert the pull request to draft and mark it ready again. |

A quality failure is a final state: fix it and push. `/recheck` reruns only the failed jobs of failed runs, for a
flaky job. A draft is left alone. Fork pull requests are not supported.

A scheduled sweep leaves a quality job that finished in the last 10 minutes alone, so it never races the quality
workflow's own dispatch. Runs are rerun only while their attempt is below `max-attempts`, and a draft-skipped quality
run only once. Each dispatch is recorded on the pull request with a `<!-- pr-recheck dispatch head=<sha>
workflow=<file> -->` bot comment (a sweep comments only when it dispatched something), and a caller is dispatched at
most `max-attempts` times per head, so a review or QA that never reaches a verdict is not dispatched again every
hour.

## Caller

```yaml
# .github/workflows/pr-recheck.yml
name: PR Recheck

on:
  issue_comment:
    types: [created]
  schedule:
    - cron: '17 * * * *'
  workflow_dispatch:
    inputs:
      pr_number:
        description: Pull request to recheck; empty rechecks every open pull request.
        required: false
        type: string

permissions: {}

jobs:
  recheck:
    name: PR Recheck
    uses: fbrissi/github-actions/.github/workflows/pr-recheck.yml@v3
    permissions:
      actions: write
      checks: read
      contents: read
      pull-requests: write
      statuses: read
    with:
      pr-number: ${{ inputs.pr_number }}
```

| Input | Default | Description |
|---|---|---|
| `pr-number` | `""` | Pull request to recheck. Empty rechecks the pull request of an `issue_comment` event, otherwise every open pull request. |
| `quality-workflow` | `quality-checks.yml` | File name of the quality workflow that runs on `pull_request`. |
| `quality-check-name` | `Quality Checks` | Job of `quality-workflow` whose success lets `dispatch-checks` run. |
| `dispatch-checks` | `code-review.yml=Code Review` and `qa.yml=AI QA` (one per line) | `workflow=check name` lines. Each workflow is dispatched with `pr_number` on the default branch when its check is missing, stuck, or ended without a verdict, and only when the check is required on the base (every line counts when the base has no readable required checks, for example classic branch protection). Empty dispatches nothing. |
| `max-attempts` | `3` | A run is rerun only while its attempts are below this number, and each `dispatch-checks` workflow is dispatched at most this many times per head. |
| `runs-on` | `CI_RUNNER`, then `ubuntu-latest` | Runner label, or a JSON `runs-on` value (`{"group":"..."}`). |

The job's `GITHUB_TOKEN` is enough: reruns and `workflow_dispatch` start runs even from `GITHUB_TOKEN`. `/recheck`
must be the first line of a new comment by a person with write, maintain, or admin permission; others get a reply.

## Gate on the live draft state

A quality workflow that skips its jobs on drafts with `github.event.pull_request.draft == false` reads the payload of
the run's first attempt, so neither a rerun nor `recheck` can run it after the pull request was marked ready. Read the
state at run time instead:

```yaml
jobs:
  pr-state:
    name: Pull request state
    runs-on: ubuntu-latest
    permissions:
      pull-requests: read
    outputs:
      ready: ${{ steps.state.outputs.ready }}
    steps:
      - id: state
        uses: fbrissi/github-actions/actions/pr-gate@v3
        with:
          command: pr-ready

  quality:
    needs: pr-state
    if: ${{ needs.pr-state.outputs.ready == 'true' }}
    # ...

  quality-checks:
    name: Quality Checks
    needs: [pr-state, quality]
    if: ${{ always() && !cancelled() && needs.pr-state.outputs.ready == 'true' }}
    # ... and gate the Code Review and QA dispatch step on the same output, not on the payload.
```

`ready` is `true` outside a pull request, so pushes and scheduled runs are not gated. A quality workflow that also
runs on drafts (and only dispatches the review on ready pull requests) needs no change: `recheck` then dispatches the
review and QA that a lost `ready_for_review` run never did.
