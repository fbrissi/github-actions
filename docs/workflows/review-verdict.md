# Review Verdict

What happens to a pull request after its code review is decided by one function, `decideReview` in
[`review-verdict.mjs`](../../actions/pr-gate/review-verdict.mjs). It takes facts and returns a decision and a reason. The
quality join, the PR Fix gate (past `max-rounds`), the merge decision gate, and the recheck all call it, so they cannot
disagree about the same facts. Star grades are for people: no gate reads them.

## Where the verdict comes from

1. The last line of the reviewer's output is `review-verdict: approve`, `review-verdict: changes`, or
   `review-verdict: partial`. The `review-changes` skill prints it. A custom `prompt` or skill must print it too, or
   every review ends at a person.
2. [`code-review.yml`](code-review.md), not the agent, reads that line. Anything else than an exact last line is no
   verdict.
3. When the review succeeded, the job that completes the check, which never runs the agent, uploads an artifact named
   `code-review-verdict-<pr>-<head sha>-<base hash>-<run attempt>-<verdict>` and writes `review-verdict: <verdict>`,
   `reviewed-commit: <head sha>`, and `reviewed-base: <base branch>` in the check output. The base hash is the first 12
   characters of the SHA-256 of the base branch name.

A gate trusts the verdict only when all of this holds:

- The check has the name `review-check-name`, and its run is `review-workflow`, dispatched on the default branch of this
  repository. When several runs reviewed the head, the newest run counts, whatever the dates of the checks say.
- The recorded commit is the current head, and the recorded base branch is the current one. That the base branch moved
  forward does not matter.
- An artifact of the run's latest attempt names the same pull request, commit, base branch, and verdict. Without one
  there is no verdict: after "Re-run failed jobs" of a caller whose review had already ended, run the review again.

Any workflow with `checks: write`, one on a pull request branch included, can create or edit a check run as the same
GitHub Actions App, so neither the name, the App, nor the text of a check proves anything. Only the run itself can upload its artifacts.

What remains: every job of the run can upload artifacts, so code that runs in it (an install script of the pull request,
or a hijacked agent) might name one like a verdict. It counts only when that attempt uploaded no other verdict, and when
somebody also writes the matching text in a check run that succeeded, which takes `checks: write`. The verdict is not
signed: the quality join, the recheck, and the feedback dispatcher have no App key to check a signature with.

The conclusion of the QA check has no such proof: a workflow of the repository with `checks: write` can still edit it.

## Decision table

The first row that matches decides. `Wait` means that something still running, or an event that has not happened yet,
decides again.

| # | Facts on the head | Decision |
|---|---|---|
| 1 | The pull request is closed or a draft, or has a hold label | Wait |
| 2 | A check or commit status is pending | Wait |
| 3 | A check or commit status is red | Fix pass; a person when only AI checks are red |
| 4 | A check has the review's name, but not from `review-workflow` | Person |
| 5 | No code review reported, or it is still running (a second run on the same head included) | Wait |
| 6 | The code review failed | Person |
| 7 | QA is expected (`qa-check-name` is not empty) but has not reported, or is still running | Wait |
| 8 | QA ended without a verdict | Person |
| 9 | Someone asks for something no fix pass on this head has seen yet (see below) | Fix pass |
| 10 | Someone asks for something, and a fix pass already ran on this head without a push | Person |
| 11 | The report of that pass is not settled, and no person approved | Person |
| 12 | A person requested changes on an earlier commit and did not withdraw it | Person |
| 13 | The verdict is `partial`, or missing, and no person approved | Person |
| 14 | A review thread is open | Person |
| 15 | A person approved after the review, the verdict is `approve`, or a pass settled every finding of `changes` | Merge decision |

These ask for something (rows 9 and 10):

- The verdict `changes`, unless a person approved or a later pass settled at least one finding.
- The verdict `approve` with a new inline comment by a bot, posted since the review started, unless a person approved.
  Replies do not count.
- `CHANGES_REQUESTED` on the head, by a person or a bot. An approval by somebody else never overrides it. With a `partial`
  or missing verdict, a bot's request goes to a person (row 13).
- A comment by a person: a review with a text or a new inline comment on the head, until that person approves or a later
  pass settles its findings.
- Failed QA. Nothing overrides it.

The logins in `ignore-authors` lose their comments only. The join leaves rows 1 to 3 and 14 to the merge decision gate, and
the recheck reads only the review. The merge decision gate checks the approvals the base needs between rows 13 and 14,
and its own rules (branch prefixes, conflicts, one decision per commit) still apply.

### An approval by a person

It overrides the verdict and the comments of bots only when it is that person's latest approval or request for changes,
and:

- it is on the current head, so a new push ends it;
- it was submitted after the code review completed, so a new review ends it;
- it was not dismissed;
- the pull request still has the base branch the code review recorded. After a change of the base branch, review again
  and approve after that. Without a code review (`review-check-name: ""`), or when the base branch was changed and
  changed back, a gate cannot tell. Nor can the count of approvals the base needs: after a new review that ends in
  `approve`, an approval from before the change still counts there, unless it was dismissed;
- the person can write to the repository, is not a bot, and is not the author of the pull request.

It never overrides rows 1 to 8 and 14, a request for changes by anyone, failed QA, or a comment by another person.

### After a fix pass without a push

The pass ends its output with the state of every finding, and `fix-record` stores the result in the round comment:

| Report | `pr-fix-state` |
|---|---|
| One `pr-fix-findings: <id>, <id>` (or `none`), and for each id exactly one state: `pr-fix-fixed: <id>: <text>`, or `pr-fix-refused: <id>: <reason>` | `settled` |
| A listed finding is `pr-fix-unfixed`, has no state or several, or is refused without a reason | `open` |
| No `pr-fix-findings` line, for example from a custom prompt or skill | `missing` |
| Several `pr-fix-findings` lines, a malformed id, or a state for an id that is not listed | `invalid` |
| The pass did not succeed | `failed` |

An id matches `[A-Za-z0-9][A-Za-z0-9_.#-]{0,39}` and is compared without case. Only `settled` can go on to the merge
decision. Since the agent can leave a finding out, a settled report also needs: no row `open`, `env`, or `escalated` in
its ledger comment, no open thread, no red check, and, for the verdict `changes`, at least one finding. Round comments of
`github-actions[bot]` do not count, because any workflow can post as it.

## Pull requests in flight

A pull request reviewed before this version has no verdict, so it goes to a person (row 13), who approves the commit or
replies `/ai-resume code-review`. `/recheck` runs the review again too; the scheduled recheck only names it. A fix pass
recorded before this version counts as `missing`.

## Repositories without a code review

Set `review-check-name: ""` in the callers of `merge-decision.yml` and `pr-fix.yml`. Otherwise the merge decision waits for
a review that never comes. When the code review caller has another file name than `code-review.yml`, set
`review-workflow`.

## Repositories without QA

Set `qa-check-name: ""` in the callers of `merge-decision.yml` and `pr-fix.yml` when no workflow reports a QA check on
the pull request, also when QA runs only inside the implement task (`quality-mode: cycle`, the default). Otherwise the
merge decision waits for a check that never comes, and the run says which one is missing. A QA caller with another `check-name` needs that name in both
callers. [`qa.yml`](review-and-qa.md)
always reports its check, also when it skips QA. When its run never started, dispatch it, or comment
[`/recheck`](pr-recheck.md); its end decides again. With an empty name, a check called `AI QA` counts
like any other check. A [PR Recheck](pr-recheck.md) caller without QA leaves `qa.yml=AI QA` out of `dispatch-checks`.
