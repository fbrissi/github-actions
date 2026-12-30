# Review Observation

v4 decides what happens after a code review with [other rules](review-verdict.md) than v3. This records, on v3, what
those rules would have decided for each pull request, so a maintainer can compare before v4 is released. No v3 decision,
output, check, label, dispatch, or comment changes.

## Turn it on and off

Set the variable in the repository, or in the organization for several repositories:

```bash
gh variable set AI_REVIEW_OBSERVE --repo acme/app --body true
gh variable delete AI_REVIEW_OBSERVE --repo acme/app
```

The callers do not change, and no permission is added. Delete the variable to stop: runs that start later record nothing,
and the records expire on their own.

- When the caller of `code-review.yml` has another file name, or its check another name than `Code Review`, set
  `AI_REVIEW_OBSERVE_WORKFLOW` or `AI_REVIEW_OBSERVE_CHECK_NAME`. Otherwise the merge gate finds no review.
- The reviewer must print the `review-verdict:` line, and the fix pass its `pr-fix-findings:` report. A skill version
  without them makes every review count as missing: update the skills before the days you want to measure.
- A workflow that calls `pr-gate` itself needs [two additions](../../actions/review-observe/README.md#example). Without
  them its decisions are not recorded.

## What is recorded

| Record | When | Content |
|---|---|---|
| Gate | The quality join, the PR Fix gate, or the merge gate decided | Pull request, commit, the v3 decision, the v4 decision and its code, the verdict, and the facts that could not be read |
| Review | The code review ended | Result, verdict, causes of a partial or missing one, parts, and time. In parts also counts: files in scope, files declared as reviewed but not seen being opened after the first and after the second pass, and whether the harness listed the opened files |
| Agent | An agent of the review ended | Time, cost, tokens, and the number of changed files and lines |
| Fix | A fix pass ended | Whether it settled every finding, and how many it listed |

A record holds only numbers, commit SHAs, and fixed words. It has no text of the pull request, no names, and no paths.

Records are artifacts of the run that made them, kept 30 days (or the limit of the repository, when that is lower):

| Place | Why or why not |
|---|---|
| Artifact | Needs no permission to write and only `actions: read` to collect, and it is kept for a chosen time. |
| Check run text | Needs `checks: write`, which the join and the merge gate do not have, and changes what people see on the pull request. |
| Job summary | Nothing can read it back through the API. |

**In a public repository, anyone signed in to GitHub can download the records, with the cost of each review.**

## What it costs

- Each observed gate job reads GitHub again and uploads one artifact, a few seconds. The join has already dispatched by
  then. The PR Fix pass and the merge decision are jobs that wait for the gate job, so they start those seconds later. The
  script stops after 20 seconds, and the step after 1 minute, whatever happens.
- A failed observation is a line in the log. It never fails the job.
- With the variable off, the steps are skipped. GitHub still downloads the actions of skipped steps when a job starts, so
  the gate jobs also fetch `actions/upload-artifact`.

## Read the report

With `gh` signed in as someone who can read the repositories, in a checkout of this one:

```bash
node actions/review-observe/report.mjs --repo acme/app --repo acme/site --days 14
```

It only sends `GET` requests. `--json` prints the records behind the numbers.

- **Decisions.** `merge` is the merge decision run, not a merge: that agent can still hold the pull request. `fix` is a fix
  pass, `person` a handoff, and `wait` that nothing starts. A pull request appears in several gates, and again after each
  push or rerun, so also read the number of pull requests.
- **Reasons** are the codes of `decideReview` ([rules](review-verdict.md)), and: `same-rule` (v4 stops at the same earlier rule as v3),
  `approvals-missing`, `already-decided`, `fix-queued`, `qa-none`, and `no-checks`.
- **Not known** is a decision without one of its facts, never a guess. `actions-403` is a token without `actions: read`,
  which is common in the PR Fix gate of v3. `fix-report` is a fix pass that was not observed.
  `verdict-not-uploaded-yet` is a gate that ran in the seconds between the end of the review and its record.
- **Cost** is what the harness estimates at API prices, also when a claude.ai plan paid. With OpenCode only the
  agents that review a part report one. A review counts in the cost only when each of its agents reported one.
- **Files not seen being opened** shows whether [review in parts](code-review.md#review-in-parts) stops an agent from
  claiming files it did not open, by size of change. Such a file is a signal, not proof: the agent may have read it
  another way, for example in the diff. Reviews not in parts, and those without the harness list, are unknown.
- **Not read** lists what is missing from the numbers. Read it before the rest.

Two limits of the comparison: each decision is compared on the state v3 led to, so what v4 would have done after a
different decision is not simulated. And a workflow run of a branch of the same repository can write records, so the
report shows how many come from one.

## Before v4 is released

Observe one to two weeks in the chosen repositories. These block the release:

- 2% or more of the finished reviews are partial, or a partial review has no real cause in its run.
- A finished review has no verdict although the skills print one.
- A pull request that only v4 would send to the merge decision should not go there.
- The maintainer does not accept the cost by size of change.

The report says `PASS` or `BLOCKS` for the first two, and `PERSON` for what somebody must judge. With fewer than 50
finished reviews, one partial review already exceeds 2%, so collect more.
