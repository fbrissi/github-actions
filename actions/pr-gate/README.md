# pr-gate

Deterministic gates and markers of the PR follow-up, with no AI involved. The reusable workflows
[`pr-fix.yml`](../../docs/workflows/pr-fix.md), [`merge-decision.yml`](../../docs/workflows/merge-decision.md), and
[`quality-failure.yml`](../../docs/workflows/quality-failure.md) run it; call it
directly to build your own variant of them, for example a wrapper that loads the App key and the AI keys at run time
from a secret store instead of GitHub secrets (a reusable workflow only accepts secrets from the `secrets` context).

| Command | Token | What it does |
|---|---|---|
| `fix-gate` | `actions: read`, `checks: write`, `issues: read`, `pull-requests: read` (the job's `GITHUB_TOKEN` is enough) | Outputs `action` `fix`, `escalate`, or `skip` with the rules of [PR Fix](../../docs/workflows/pr-fix.md) (past `max-rounds` it outputs `merge` for a clean head, or an extra `mode` `diagnostic` round within `max-rounds-hard` and the progress rules, with the last `question` on `escalate`; a conflicting pull request is a conflict pass, output `kind` `conflict`, counted against `max-conflict-rounds` apart from `max-rounds`), and creates the `check-name` check run for a `fix`. |
| `fix-record` | GitHub App token with `pull-requests: write` | Posts the `<!-- pr-fix round=N head=<sha> -->` comment `fix-gate` counts, with a `<!-- pr-fix progress ... -->` line, the `pr-fix-state` of the report, and the fixed, refused, and open findings from `output-file`; with `kind: conflict`, the `<!-- pr-fix conflict-round=N head=<sha> -->` comment (listing `conflict-files`) that counts against `max-conflict-rounds` instead. |
| `fix-no-change` | `actions: read`, `checks: read`, `pull-requests: write` | After a pass that ended `success`: when the pull request head is still `start-sha` (nothing pushed) and a check on it is red, posts `<!-- pr-fix no-change -->` with the red checks and the classification of what the agent left unfixed (`pr-fix-unfixed: environment\|defect: ...` lines of `output-file`): output `no_change` and `classification` (`environment`, `defect`, `mixed`, or `unclassified`). |
| `fix-finish` | `checks: write` | Completes the check run from `result`. |
| `feedback-dispatch` | `actions: write`, `pull-requests: read` (the job's `GITHUB_TOKEN` is enough) | Routes the `pull_request_review` or `check_run` event to `fix-workflow` or `merge-workflow` with the rules of [PR Feedback Dispatch](../../docs/workflows/pr-feedback-dispatch.md); [`pr-feedback-dispatch.yml`](../../docs/workflows/pr-feedback-dispatch.md) runs it. |
| `quality-join` | `actions: write`, `checks: read`, `pull-requests: write` (the job's `GITHUB_TOKEN` is enough) | Joins the `review-check-name` and `qa-check-name` check runs of the head commit, which separate workflows report, and decides once both have completed: `fix-workflow` or `merge-workflow` by the [Review Verdict](../../docs/workflows/review-verdict.md) table (`merge-workflow` also for what its gate hands to a person). Only check runs of `review-workflow` and `qa-workflow` runs dispatched on the default branch count. It records each decision after the dispatch with a `<!-- quality-join head=<sha> review-check=<id> qa-check=<id> reviews=<id> -->` bot comment, so a decision is dispatched once and a QA rerun or a new review decides again; serialize its jobs per pull request with a concurrency group. A check that ends without `success` or `failure` stops the join with a notice. `feedback-dispatch` runs it for each review when `qa-check-name` is set. |
| `quality-failure` | `actions: write`, `checks: read`, `pull-requests: write` (the job's `GITHUB_TOKEN` is enough) | Reads the `workflow_run` event of a failed quality run and, with the rules of [Quality Failure](../../docs/workflows/quality-failure.md), dispatches `fix-workflow` with `pr_number` and `instructions` (the failed jobs and steps) and posts `<!-- quality-failure dispatched head=<sha> -->` (output `action=fix`, `round`), or outputs `action=handoff`, `handoff=true`, and `repair_reason` for a failure a fix pass cannot repair (cancelled, timed out, runner or `infrastructure-steps` failure, also failing on the base branch, or a head a pass already ran on), or `action=skip`. `merge-gate` treats its marker like its own repair dispatch. |
| `merge-dispatch` | `actions: write` (a GitHub App token, or the job's `GITHUB_TOKEN`) | Dispatches `merge-workflow` with `pr_number` on the default branch, so a merge decision skipped while a fix pass ran is decided again; nothing without `merge-workflow`, a notice when the workflow is not on the default branch. |
| `merge-gate` | `actions`, `checks`, `issues`, `pull-requests`, and `statuses` read | Outputs `action` `decide` or `skip` with the rules of [Merge Decision](../../docs/workflows/merge-decision.md); `request_review` is `true` when human approvals are missing (with `human-approval-min-risk`, a pull request into an exempt base is decided with no approval first: `risk_min` and `risk_approvals` tell the decision when to ask for one), `handoff` is `true` when only unresolved review threads block it and no `fix-workflow` run is queued. Of the check runs of one App, workflow file, and name, only the newest counts. |
| `merge-outcome` | none | Reads the harness output (`output-file`, default the ai-harness file) and the harness `outcome`, and outputs `result`: `merged`, `held`, or `not-evaluated` from the last `merge-risk-result:` line, and `human_approval` (`required` when a held decision's `merge-risk-human-approval: required` line says its risk needs a person's approval) (older skills: the `PR #<n>: MERGE / HOLD` line; a failed harness without a result is `not-evaluated`). |
| `merge-record` | GitHub App token with `pull-requests: write` | Posts the `<!-- merge-decision head=<sha> -->` comment, so each head commit is decided once. |
| `qa-scope` | `contents: read`, `pull-requests: read` (the job's `GITHUB_TOKEN` is enough) | Decides whether [QA](../../docs/workflows/review-and-qa.md) runs on `pr-number`: output `action` `run` or `skip`, `result` `run`, `no-runtime-changes`, or `synced`, and `reason`. With `skip-synced-from-default`, a pull request whose commits are all on the default branch is `synced`. With `run-paths`, it is `no-runtime-changes` when no file it changes (either name of a rename; the files API is paginated) matches. A comparison, a files list it cannot read, or a list cut at the API's 3000 files runs QA. Neither input set always runs QA. |
| `recheck` | `actions: write`, `checks`, `contents`, and `statuses` read, `pull-requests: write` (the job's `GITHUB_TOKEN` is enough) | Brings the required checks of `pr-number` (or of each open, ready, same-repository pull request, up to 50) to a final state with the rules of [PR Recheck](../../docs/workflows/pr-recheck.md): reruns the newest cancelled `pull_request` run of each workflow on the head, and once the `quality-check-name` job of `quality-workflow` skipped (a draft-time run), once; when that job passed, dispatches each `dispatch-checks` workflow whose required check is missing, stuck behind a finished run, or ended without a verdict. With `retry-failed`, also failed runs (failed jobs) and failed checks. Each dispatch is recorded in a `<!-- pr-recheck dispatch head=<sha> workflow=<file> -->` bot comment, and a workflow is dispatched at most `max-attempts` times per head. On an `issue_comment` event it handles the `/recheck` command (first line exact, write permission) and replies with what it did. Output `action` `recheck` or `skip`, and `rechecked`. |
| `pr-ready` | `pull-requests: read` (the job's `GITHUB_TOKEN` is enough) | Outputs `ready` (`true` unless the pull request of `pr-number` or of the event is a draft now) and `draft`, read live: a rerun keeps the draft flag of its first attempt's payload. Outside a pull request, `ready` is `true`. Gate quality jobs on it so a rerun of a draft-time run runs them. |
| `sibling-conflicts` | `actions: write`, `pull-requests: read` (the job's `GITHUB_TOKEN` is enough) | Lists the open, non-draft pull requests of this repository into `base-ref` (all but `pr-number`, the one that just merged; head branches limited by `branch-prefixes`), waits for GitHub to compute whether each merges, and dispatches `merge-workflow` with `pr_number` for each conflicting one, and for each GitHub has not computed yet (the decision reads it again; one that does not conflict gets a normal decision, with every gate). Output `conflicting`: their numbers. Run it after a merge into a release branch: GitHub runs no checks on a conflicting head, so nothing else would move those pull requests. |

`fix-gate`, `quality-join`, `merge-gate`, and `recheck` share one decision: `review-verdict.mjs` (pure, without imports) takes
the facts `review-facts.mjs` reads and returns the decision with its reason. An empty `review-check-name` tells `fix-gate`
and `merge-gate` that the repository has no AI code review, and an empty `qa-check-name` that it has no QA. Left out, `qa-check-name` is
`AI QA` there and in `quality-join`, while `feedback-dispatch` joins only when it is set.

Only comments by bots count as markers, so the record commands need an App token, not a personal one.

## Usage

```yaml
jobs:
  gate:
    runs-on: ubuntu-latest
    permissions:
      checks: write
      issues: read
      pull-requests: read
    outputs:
      action: ${{ steps.gate.outputs.action }}
      round: ${{ steps.gate.outputs.round }}
    steps:
      - id: gate
        uses: fbrissi/github-actions/actions/pr-gate@v4
        with:
          command: fix-gate
          pr-number: ${{ inputs.pr_number }}
          branch-prefixes: feature/ release/ hotfix/ bugfix/
```

## Inputs

| Input | Default | Description |
|---|---|---|
| `command` | – (required) | `feedback-dispatch`, `quality-join`, `quality-failure`, `fix-gate`, `fix-record`, `fix-finish`, `merge-dispatch`, `merge-gate`, `merge-outcome`, `merge-record`, `qa-scope`, `sibling-conflicts`, `recheck`, or `pr-ready`. |
| `github-token` | `github.token` | Token for the GitHub API (see the table above). |
| `pr-number` | `""` | Pull request number. |
| `opt-in-label` | `ai:auto-fix` | `fix-gate`: opt-in label. |
| `branch-prefixes` | `""` | `fix-gate`: head prefixes that also opt in. `merge-gate`: head prefixes a pull request must match (empty matches all). |
| `max-rounds` | `3` | `fix-gate` and `fix-record`: passes before escalation. |
| `escalation-label` | `ai:needs-human` | `fix-gate`: blocks passes while present. |
| `check-name` | `PR Fix` | `fix-gate` and `fix-finish`: check run name. |
| `required-human-approvals` | `1` | `merge-gate`: human approvals on the head commit. |
| `human-approval-exempt-base-prefixes` | `""` | `merge-gate`: base prefixes that need no human approval when the author is exempt too. |
| `human-approval-exempt-authors` | `""` | `merge-gate`: authors exempt into those bases; empty means any GitHub App bot, never a person. |
| `approval-labels` | `ai:needs-approval` | `merge-gate`: labels that require a human approval of the head commit (at least one) even when the pull request is exempt. They never stop a fix pass. |
| `hold-labels` | `do-not-merge hold` | `merge-gate`: labels that block a decision. |
| `round`, `start-sha`, `outcome` | `""` | `fix-record`: round, starting head commit, and harness outcome. |
| `head-sha` | `""` | `merge-record`: decided head commit. |
| `result`, `check-run-id` | `""` | `fix-finish`: fix job result and the check run to complete. |
| `merge-workflow` | `""` | `merge-dispatch`, `sibling-conflicts`, and `feedback-dispatch`: workflow file to dispatch, for example `merge-decision.yml`. |
| `base-ref` | `""` | `sibling-conflicts`: base branch whose open pull requests are checked. |
| `fix-workflow`, `ignore-authors`, `ignore-reply-authors`, `merge-check-name`, `qa-check-name` | `""` (`qa-check-name`: `auto`, see above) | `feedback-dispatch`: as the inputs of the same name of `pr-feedback-dispatch.yml`. `quality-join`: the same `fix-workflow`, `merge-workflow`, `ignore-authors`, and `qa-check-name`, with `review-check-name` (`Code Review`), `qa-workflow` (`qa.yml`), and `review-workflow` (`code-review.yml`). |
| `fix-workflow` | `""` | `merge-gate`: the PR Fix caller; a queued run of it keeps unresolved threads from setting `handoff` while the pull request could get a pass (`opt-in-label` or `fix-branch-prefixes`, no `escalation-label`, under `max-rounds`) and has review feedback, not by `ignore-authors`, newer than its last fix round. A blocked pull request (conflicts, failed CI checks or statuses) sets `repair=fix` when such a pass could run on its head and none was dispatched for that head yet (a bot `repair-dispatched` marker), and `repair=handoff` otherwise or for a failed AI check (`Code Review`, `AI QA`, `PR Fix`) or a person's standing request for changes; `repair_reason` says what blocks it. A bot's request for changes counts only on the head it reviewed. |
| `fix-branch-prefixes` | `""` | `merge-gate`: the `branch-prefixes` of the PR Fix caller. |
| `opt-in-label`, `branch-prefixes`, `max-rounds`, `escalation-label`, `check-name`, `fix-workflow` | as above | `quality-failure`: the values of the PR Fix caller; `fix-workflow` is the PR Fix caller it dispatches. |
| `infrastructure-steps` | `""` | `quality-failure`: regular expression of step names whose failure is handed off; empty uses `^(Set up job\|Initialize containers\|Complete job\|Post .+)$`. |
| `ignore-jobs` | `""` | `quality-failure`: regular expression of job names that never count, such as an aggregate job. |
| `run-paths` | `""` | `qa-scope`: whitespace-separated globs of the runtime paths (`**` crosses directories, `*` and `?` do not, `{a,b}`, `[...]`; a leading `!` takes matches out again, and the last matching pattern decides). |
| `skip-synced-from-default` | `false` | `qa-scope`: `true` skips a pull request whose commits are all on the default branch. |
| `quality-workflow` | `quality-checks.yml` | `recheck`: quality workflow file that runs on `pull_request`. |
| `quality-check-name` | `Quality Checks` | `recheck`: job of `quality-workflow` whose success lets `dispatch-checks` run. |
| `dispatch-checks` | `""` | `recheck`: `workflow=check name` lines dispatched with `pr_number` on the default branch. |
| `retry-failed` | `false` | `recheck`: `true` also retries failed runs and failed checks (always on `/recheck`). |
| `max-attempts` | `3` | `recheck`: a run is rerun only while its attempts are below this number; each `dispatch-checks` workflow is dispatched at most this many times per head. |

Outputs (`quality-failure`: `action`, `pr_number`, `head_sha`, `round`, `handoff`, `repair_reason`; `qa-scope`: `action`, `pr_number`, `result`, `reason`; `recheck`: `action`, `rechecked`; `pr-ready`: `ready`, `draft`, `pr_number`, `head_sha`): `action`, `pr_number`, `round`, `head_ref`, `head_sha`, `base_ref`, `base_sha`, `check_run_id`,
`required_approvals`, `request_review`, `handoff`, `repair`, `repair_reason`, `result`, and `reason`.

The script uses Node.js (installed with actions/setup-node when the runner has none) and no dependencies. Run the
tests with `node --test actions/pr-gate/*.test.mjs`.
