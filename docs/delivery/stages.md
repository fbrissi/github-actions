# How stages chain

After every run, the `follow-up` job takes a fresh App token (the task's token may have expired) and reads the
`status:*` labels of the milestone's open issues (or of `issue` when the run was scoped to one; a refinement or
readiness run scoped to one issue also reads its open sub-issues in the same milestone, so a split chains on, and the
next stage covers the whole milestone when it is for those sub-issues):

| Finished stage | Hands off | Also dispatches |
|---|---|---|
| `business-refinement` | each `business-blocked` issue | `technical-refinement` when an issue `needs-technical-refinement`, else `readiness-review` when one `needs-review` |
| `technical-refinement` | each `technical-blocked` issue | `business-refinement` when an issue `needs-business-refinement`, else `readiness-review` when one `needs-review` |
| `readiness-review` | each `business-blocked` or `technical-blocked` issue | `business-refinement`, else `technical-refinement`, else `orchestrate` when a `ready` issue does not depend on a blocked one |
| `orchestrate` | when it left no issue `in-progress` or `in-review`, none blocked, none waiting for refinement, and some open issues with a status label that are not `done` and not parents: one `idle` handoff on the milestone tracking issue naming them, resolved by the next run that finds work | `business-refinement`, else `technical-refinement`, else `readiness-review` for the milestone when nothing runs or is in review and an issue waits in that state; otherwise nothing: it dispatches `implement` itself, and the orchestrate-on-merge caller re-runs it |
| `implement` | the issue, when it is blocked, its PR or issue has `ai:needs-human`, or the run ended without a PR and the issue is not already delivered | nothing: the [PR follow-up](branch-model.md#pr-follow-up-for-task-branches) takes the PR from here; `orchestrate` once when the issue was [already delivered](#) |
| `issue-resolve` | the run failed, or it left the issue open with no open pull request referencing it and no `ai-delivery blocker` comment since the run was created | nothing: the PR follow-up takes the PR from here |

A blocked issue only stops itself: it gets its handoff and waits, while the other issues chain on. Orchestration is not
dispatched for a `ready` issue that depends (`Depends on #<n>` or `blocked by #<n>` in its body, directly or through
other issues) on a blocked one; the follow-up summary lists it as held, and `delivery-orchestration` never starts it.

The stages and the labels that move a milestone between them:

```mermaid
stateDiagram-v2
  direction LR
  BR: business-refinement
  TR: technical-refinement
  RR: readiness-review
  OR: orchestrate
  IM: implement
  PF: PR follow-up
  HO: Handoff to the requester
  [*] --> BR: source ticket
  BR --> TR: needs-technical-refinement
  TR --> BR: needs-business-refinement
  TR --> RR: needs-review
  RR --> BR: needs-business-refinement
  RR --> TR: needs-technical-refinement
  RR --> OR: ready
  OR --> IM: one run per ready issue
  IM --> PF: task PR opened
  IM --> OR: already delivered, issue done
  PF --> OR: task PR merged, orchestrate-on-merge
  OR --> [*]: every issue done, milestone PR ready
  BR --> HO: business-blocked
  TR --> HO: technical-blocked
  RR --> HO: an issue is blocked
  IM --> HO: blocked, escalated, or no PR
  HO --> [*]: only the blocked issues wait for /ai-resume
```

- **Failed, timed-out, or cancelled runs** hand off with `run failed: <run URL>` and resume the same stage
  (`pr-fix` when the implement PR already exists). An `implement` issue left in `status:in-progress` or
  `status:in-review` without a PR moves back to `status:ready`, so it does not hold an orchestration slot.
- **Already delivered issues.** When `implement` finds the issue's work already
  on the base branch, it opens no PR, comments where it was delivered, sets the issue `status:done`, and closes it.
  The follow-up then treats the issue as delivered when it has no open PR for the task branch and is closed as
  completed, is `status:done`, or is `status:in-review` while the task branch has no commit the base branch lacks
  (this compare needs `contents: read` on the follow-up token). It finishes the move whatever the agent left (removes
  the other status labels, adds `status:done`, closes the issue, mirrors `Done` on the Project), and dispatches
  `ai-orchestrate.yml` for the milestone, since no task PR merge will fire the orchestrate-on-merge caller. It
  dispatches once per implement run, guarded by an `<!-- ai-delivery delivered run=<id> -->` comment on the issue (a
  re-run of the job does not dispatch again), and outside the `max-auto-dispatches` counter: each dispatch follows an
  issue that just closed, so it cannot loop. `chain: false` skips it; a failed dispatch hands off orchestrate.
- **Dispatches** go to the default branch with the stage caller's `workflow_dispatch` inputs: `milestone`,
  `issue` (technical refinement and readiness review, when the run was scoped to one issue), `jira_key` (business
  refinement), `branch` and `base_branch` (implement), and `requested_by`. File names come from `stage-workflows`.
  An input a caller does not declare is dropped with a warning, so older callers keep working.
- **Loop guard.** Each automatic dispatch of a stage increments a counter in the milestone description
  (`<!-- ai-delivery-dispatches stage=N -->`). Past `max-auto-dispatches` (default `3`) the follow-up hands off
  instead; a resume resets the counters.
- **Send-back limit.** A dispatch to an earlier refinement stage (readiness review back to business or technical
  refinement, or technical refinement back to business refinement) is a send-back, counted as `send-backs=N` in the
  same marker. Past `max-send-backs` (default `3`) the follow-up hands off to the requester to investigate why the
  refinement did not fix it; a resume resets the counter.
- **Requester.** `requested-by` (default `github.triggering_actor`) is stored in the milestone description as
  `<!-- ai-delivery requested-by=<login> -->` and passed on as `requested_by` to every dispatch. Runs started by the
  App (whose triggering actor is the bot) use the marker instead, and bots are never mentioned. PR Fix, Merge
  Decision, Code Review, and QA read the same marker from the PR's milestone, else the milestone of the issues it closes
  (linked by GitHub, or named by `Closes #<n>` in its body: a PR into a release branch gets no linked closing issues),
  else mention a person assigned to or opening one of those issues, else the PR's author when a person. A handoff with
  nobody to mention starts with `The AI delivery flow stopped at ...`.
- **Project status.** With `project` set, the follow-up mirrors each issue's final status label on the Project's
  status field (`project-status-field`, default `Status`), adding the issue to the Project when needed. The field and
  the `state=Option name` map come from the inputs, else from the `Project status field` and `Project status options`
  lines of the delivery profile (`profile`, default `docs/ai/delivery.md`) on the default branch. Status moves made
  through labels, by the follow-up or by an agent, then show on the board. Problems are warnings, never failures.
- **Created issues on the Project.** With `project` set, the follow-up of every task also adds the issues the run
  created, with or without a status label: issues opened since the run started by the task App, `issue-author-login` (without it, by `bot-login`, and without both, by any bot),
  such as refinement sub-issues outside the milestone and `issue-intake` issues, plus the issue of an `issue-resolve`
  run (so issues intake created before this was in place reach the board on their resolve). An issue with one status
  label gets its option; one without a status label gets the state its lifecycle maps to:

  | Issue | State (option from `project-status-options`) |
  |---|---|
  | closed | `done` |
  | has the escalation label (`ai:needs-human`), or its `issue-resolve` run left a blocker comment | `technical-blocked` |
  | its `issue-resolve` run left an open pull request | `in-review` |
  | has `ai:resolve` (waiting for, or in, its resolve run) | `ready` |
  | anything else | added with an empty status |

  `in-progress` is never set for these issues: the follow-up only runs after the agent. The flow's bookkeeping issues
  stay off the board: the follow-up's tracking issues (`<milestone or source> - <task>`) and Branch Sync's
  `Branch sync: ...` issues. Later moves (a merged pull request closing the issue) are left to the Project's built-in
  workflows, for example *Item closed* sets `Done`.
- `chain: false` keeps the handoffs and only stops the dispatches.

What the `follow-up` job decides after each run:

```mermaid
flowchart TD
  task["task job<br/>ai-task action runs the agent"] --> fu["follow-up job, always runs<br/>fresh App token, ai-delivery follow-up"]
  fu --> res{"Task result"}
  res -- "failed, timed out,<br/>or cancelled" --> fail["Handoff with the run URL<br/>implement issue without PR<br/>back to status:ready"]
  res -- "success" --> labels["Read the status labels of the<br/>milestone issues or the scoped issue"]
  labels --> blocked{"Blocked issue, escalated PR,<br/>or implement without PR?"}
  blocked -- "yes" --> hand["One handoff per blocked issue,<br/>or per parent for its sub-issues<br/>mentions requested-by"]
  blocked -- "no" --> next{"Next stage for the<br/>other issues?"}
  hand --> next
  next -- "none" --> stop["Done"]
  next -- "yes" --> chain{"chain true?"}
  chain -- "no" --> stop
  chain -- "yes" --> back{"Send-back to an earlier refinement<br/>past max-send-backs?"}
  back -- "yes" --> hand
  back -- "no" --> guard{"Stage dispatched more than<br/>max-auto-dispatches times?"}
  guard -- "yes" --> hand
  guard -- "no" --> disp["Count it in the milestone<br/>dispatch the stage caller<br/>on the default branch"]
```

Each handoff is one comment per blocked issue (or a tracking issue `<milestone or source> - <stage>` when there is
none). Blocked [sub-issues](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/adding-sub-issues)
share one handoff per stage on their parent, where refinement asks their questions once: its marker lists them
(`issues=4,5`), and a sub-issue blocked later is added to the open one. A handoff mentions the requester, gives the
blocker in up to three lines, quotes the questions under **Questions** (the text of the newest `ai-delivery blocker`
comment of the stage, or of the run that blocked it, on the issue or parent: without its HTML comments and resume line,
with mentions defused, and cut at a line boundary past 6000 characters), links them as the secondary evidence (that
comment, else the issue's last comment, which is only linked, and the Jira ticket for business and technical refinement
of a Jira source), and ends with:

```markdown
Answer where the questions are, then resume.
Reply `/ai-resume` (optionally with instructions on the next lines) to continue: technical-refinement -> readiness-review.
<!-- ai-resume stage=technical-refinement milestone=JIRA:DEV-1 issue=12 pr= requested-by=alice ... workflow=ai-technical-refinement.yml state=open -->
```

plus a collapsed `gh workflow run ...` fallback. An open handoff (`state=open`) for the same stage is never posted
twice. Without access to sub-issues (the parent cannot be read), each blocked issue gets its own handoff.

When business or technical refinement runs again successfully (for example after one `/ai-resume` answered a question
that several per-issue handoffs of a Jira milestone share), the follow-up resolves that stage's open handoffs for
blocked issues (they start with `<!-- ai-delivery blocked -->`), posted by `bot-login` or `trusted-bots`, on the issues it
no longer leaves blocked: `state=resolved`, with `Resolved: <stage> ran again (<run link>) and this issue is no longer
blocked.` in place of the reply line. A parent's handoff drops its unblocked sub-issues (and, in a milestone-wide run,
closed ones), rewording the lines that name them, and is resolved once none is left and the parent itself is not
blocked. Handoffs of other stages, of issues still blocked, and of failed runs, loops, or dispatch problems stay open; a
resolved handoff is closed like a resumed one. Resolution is best effort: the comment is read again right before each
edit, but GitHub has no conditional edit, and a failed edit is only a warning. Only issues the run loaded are checked,
so a parent outside the milestone (or outside a scoped run) keeps its handoff until it is resumed. Handoffs posted before
`v1.26.0` have no marker and are never resolved this way; resume or close them by hand. A sub-issue listed on a parent
outside the run's issues (for example a parent in another milestone) is not dropped while it stays open.
