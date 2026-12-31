# Flows

How the reusable workflows of this repository chain into end-to-end flows. Each workflow is a "worker": it does one
job, records its state on GitHub (labels, markers in comments and descriptions, check runs), and starts the next
worker with a `workflow_dispatch` on the default branch, or leaves the next move to an event (a push, a review, a
label, a merge) or to a person's [comment command](../README.md#comment-commands). The [documentation index](README.md) lists the
reference for every input, secret, and permission; this page is the map.

- [Building blocks](#building-blocks)
- [AI delivery pipeline](#ai-delivery-pipeline)
- [Stage chaining and handoffs](#stage-chaining-and-handoffs)
- [Pull request loop](#pull-request-loop)
- [Issue intake and resolve](#issue-intake-and-resolve)
- [Dependency updates](#dependency-updates)
- [Complement](#complement)
- [Branch update](#branch-update)
- [Social content](#social-content)
- [Release](#release)
- [State on GitHub](#state-on-github)

## Building blocks

- **Callers** live in the calling repository, on its default branch: one small workflow per stage (for example
  `ai-technical-refinement.yml`) that calls a reusable workflow here. Dispatches always target the default branch, so a
  pull request can never change the worker that reviews, fixes, or merges it.
- **Reusable workflows** (`.github/workflows/*.yml` with `workflow_call`) create a GitHub App token scoped to the job
  and run the composite actions.
- **Composite actions** under [`actions/`](../actions): `ai-task` validates and runs a task's agent through
  `ai-harness` (OpenCode or Claude Code with the fbrissi/ai-skills agents and skills); `ai-delivery` makes the
  deterministic decisions (chain, hand off, resume); `pr-gate` holds the PR follow-up gates and markers;
  `ai-complement` and `social-content` hold the deterministic steps of their flows.
- **Chaining** is a `workflow_dispatch` sent with the App token: `GITHUB_TOKEN` events do not start other workflows,
  App events do.

## AI delivery pipeline

A delivery starts from a source ticket (Jira, GitHub issue, or milestone) with a manual run of the business refinement
caller. From there every stage chains on its own until a stage needs a person.

```mermaid
flowchart TD
  src["Source ticket<br/>Jira, GitHub issue, or milestone"] -->|"manual run"| br["business-refinement<br/>business-analyst"]
  br -->|"status:needs-technical-refinement"| tr["technical-refinement<br/>tech-lead"]
  tr -->|"status:needs-review"| rr["readiness-review<br/>readiness-reviewer"]
  rr -->|"status:ready"| orc["orchestrate<br/>delivery-orchestrator"]
  orc -->|"one implement dispatch<br/>per ready issue"| im["implement<br/>task-implementer<br/>feature/* branch"]
  im -->|"already delivered:<br/>issue done, follow-up dispatch"| orc
  im -->|"task PR into release/*"| loop["Pull request loop<br/>code review, QA, quality join,<br/>PR fix, merge decision"]
  loop -->|"task PR merged"| oom["AI Orchestrate on Merge caller"]
  oom -->|"dispatch with the milestone"| orc
  orc -->|"every issue done"| mpr["Milestone PR<br/>release/* into main"]
  mpr --> loop2["Pull request loop<br/>one human approval on main"]
  loop2 -->|"merged into main"| rel["Release Orchestrator<br/>release.yml"]
  loop2 -->|"push to main"| sync["Branch Sync<br/>develop fast-forward"]
  loop2 -->|"release PR merged"| oom
```

| Stage | Agent | Caller (default) | Typical label moves |
|---|---|---|---|
| `business-refinement` | `business-analyst` | `ai-business-refinement.yml` | `status:needs-technical-refinement`, or `status:business-blocked` |
| `technical-refinement` | `tech-lead` | `ai-technical-refinement.yml` | `status:needs-review`, `status:needs-business-refinement`, or `status:technical-blocked` |
| `readiness-review` | `readiness-reviewer` | `ai-readiness-review.yml` | `status:ready`, or back to a refinement state |
| `orchestrate` | `delivery-orchestrator` | `ai-orchestrate.yml` | Starts `status:ready` issues (`status:in-progress`); an issue is `status:done` once its task PR merges |
| `implement` | `task-implementer` | `ai-implement.yml` | `status:in-review` with its PR, `status:done` and closed when the work was already delivered, or a blocked state |

Labels can be renamed with `status-labels`; with `project` set, the follow-up mirrors each issue's final status on the
Project's `Status` field and adds every work issue the run created (intake issues included) to the Project. See
[How stages chain](delivery/stages.md).

## Stage chaining and handoffs

Every `ai-task.yml` run has two jobs: `task` runs the agent, and `follow-up` (always, with a fresh App token) decides
what comes next from the `status:*` labels of the milestone's open issues (or of the scoped issue).

```mermaid
sequenceDiagram
  participant C as Stage caller
  participant T as ai-task.yml task job
  participant F as ai-task.yml follow-up job
  participant G as Issues and milestone
  participant N as Next stage caller
  participant P as Person
  C->>T: workflow_call with milestone, issue, requested_by
  T->>G: Agent refines, plans, or implements, sets status labels
  T-->>F: Task result
  F->>G: Read status labels of the milestone issues
  alt An issue is blocked, escalated, or the run failed
    F->>G: Handoff comment with an ai-resume marker, state=open
    G-->>P: Mention of the requester
    P->>G: Answer, then comment /ai-resume
    G->>N: ai-resume.yml dispatches the stage with instructions
  end
  alt Other issues can move on and the guards allow it
    F->>G: Count the dispatch in the milestone description
    F->>N: workflow_dispatch on the default branch
  end
```

- The next stage follows the labels: technical refinement when an issue needs it, else readiness review, else
  orchestrate for `ready` issues that do not depend on a blocked one. `orchestrate` dispatches `implement` itself, and
  `implement` stops at its pull request.
- When `implement` finds the issue already delivered (no diff against the base branch), it opens no pull request and
  the issue ends `status:done` and closed. No task PR merge follows, so the follow-up dispatches orchestrate for the
  milestone itself, once per implement run, so the issues that depend on it start.
- A refinement or readiness run scoped to one issue also reads that issue's open sub-issues in the same milestone, so the sub-issues a
  refinement splits off chain on; when the next stage is for them it runs for the whole milestone.
- An `orchestrate` run that leaves nothing `in-progress` or `in-review` (and nothing blocked) sends issues still in a
  refinement state back to that stage; when none is, it posts one `idle` handoff on the milestone tracking issue
  naming the open issues with a status label it could not start (never a parent issue), instead of stopping silently.
  The next orchestrate run that finds work again resolves it. A `ready` issue that depends on one readiness leaves in
  `needs-review` can bounce between the two stages until `max-auto-dispatches` hands off.
- A parent issue (one with sub-issues, never started, often without a status label) counts as `done` once all its
  sub-issues are `done`: the orchestrate prompt asks the run to set it `status:done`, so the milestone pull request can
  leave draft instead of waiting on an issue that has nothing left to do.
- A stage that sends an issue back (for example `technical-refinement` labeling it `needs-business-refinement`) chains
  to that stage through the follow-up of its own run. A label set any other way (a person, or a run that ended
  without a follow-up) starts nothing; `/ai-resume` with no handoff now infers the stage from the label.
- A blocked issue only stops itself: it gets one handoff (sub-issues share one on their parent) and the other issues
  chain on.
- Guards: `max-auto-dispatches` per stage and `max-send-backs` to an earlier refinement (both default `3`) hand off
  instead of looping; `chain: false` keeps only the handoffs.
- A milestone with the `<!-- ai-delivery paused ... -->` marker in its description starts no new work: refinement,
  readiness, and orchestrate runs for it skip, and the follow-up does not dispatch them, while implement, review, QA,
  PR Fix, and merge decision finish ([Pause a milestone](delivery/pause-resume.md#pause-a-milestone)).
- A failed, timed-out, or cancelled run hands off with the run link and resumes the same stage (`pr-fix` when the
  implement PR already exists).
- When a refinement runs again and an issue is no longer blocked, its open handoff is marked `state=resolved`.

Resuming, from the person's side:

```mermaid
flowchart LR
  h["Open handoff<br/>ai-resume marker, state=open"] --> a["Person answers<br/>the questions"]
  a --> c["Comment /ai-resume<br/>optionally a stage and instructions"]
  c --> r["ai-resume.yml<br/>permission check"]
  r -->|"open handoff or named stage"| m["Mark state=resumed,<br/>reset dispatch counters"]
  m --> d["Dispatch the stage caller<br/>with instructions"]
  r -->|"no handoff and no stage"| q["Reply asking for a stage"]
```

## Pull request loop

Task, release, hotfix, bugfix, issue, and dependency pull requests all end in the same event-driven loop. With
`quality-mode: cycle` (default) the implementing agent already ran its review and QA cycle; with `separate`, the code
review and QA run as their own workflows and are joined.

```mermaid
flowchart TD
  push["Push to the PR branch"] --> ci["CI checks"]
  ci -->|"CI dispatches on the default branch"| cr["code-review.yml<br/>Code Review check run"]
  ci -->|"quality-mode separate"| qa["qa.yml<br/>AI QA check run"]
  ci -->|"failed, workflow_run"| qf{"quality-failure.yml"}
  qf -->|"project failure,<br/>dispatch with the failed jobs"| fix
  qf -->|"cancelled, timed out, runner,<br/>or failing on the base"| qh["Handoff to the requester"]
  cr --> rev["Pull request review"]
  rev --> disp{"pr-feedback-dispatch.yml<br/>or quality-join.yml"}
  qa --> disp
  qa -.->|"evidence artifact"| ev["Attach QA evidence job<br/>validated artifact, download link<br/>on the PR and its closed issues"]
  disp -->|"verdict changes, new findings,<br/>or QA failed"| fix["pr-fix.yml<br/>one fix pass"]
  disp -->|"verdict approve and QA passed,<br/>or only a person can decide"| md["merge-decision.yml"]
  fix -->|"App push"| push
  fix -->|"after max-rounds"| esc["ai:needs-human<br/>handoff to the requester"]
  esc -.->|"/ai-resume pr-fix"| fix
  md --> gates{"Deterministic gates"}
  gates -->|"approval missing"| ask["Request a review<br/>from the requester"]
  gates -->|"pass"| risk["merge-risk rating"]
  risk -->|"auto-merge and low risk"| merged["Merged by the merge App"]
  risk -->|"otherwise"| hold["Hold with the rating"]
```

- `pr-fix.yml` pushes with an App token, so CI and the code review run again and their review closes the loop.
- A failed quality workflow dispatches no review or QA, so `quality-failure.yml` (on its `workflow_run`) dispatches
  `pr-fix.yml` with the failed jobs as instructions, counted in the same fix rounds, and hands off instead of fixing a
  cancelled, timed-out, or runner failure, a failure the base branch already has, or a head a pass already ran on. A
  cancelled run (a newer push) dispatches nothing.
- The join, the fix and merge gates, and the recheck read the recorded verdict of the code review with one function: see
  [Review Verdict](workflows/review-verdict.md).
- `quality-join` decides only once both the `Code Review` and `AI QA` check runs of the head completed, and records
  each decision in a `<!-- quality-join head=... -->` comment so it is dispatched once.
- GitHub runs no checks on a conflicting head. After a merge into a release branch, the orchestrate-on-merge caller
  runs `pr-gate` `sibling-conflicts`, which dispatches `merge-decision.yml` for each open sibling that now conflicts; its
  gate sends it to a fix pass that merges the base. A fix pass on a conflicting pull request must merge the base, or it
  fails and hands off.
- QA screenshots and recordings in `$QA_EVIDENCE_DIR` leave the QA job as an artifact; a separate job on a fresh runner
  validates them, uploads them as their own artifact, and links it on the pull request and the issues it closes;
  nothing is committed.
- A head whose required checks never started, were cancelled, or were left behind by a cancelled run (for example a
  draft push marked ready seconds later) is brought to a final state by `pr-recheck.yml`: `/recheck` on the pull
  request, or its scheduled sweep. See [PR Recheck](workflows/pr-recheck.md).
- A gate or join that fails hands the pull request to a person, once per commit. A startup failure or a cancelled run
  posts nothing. See [When a gate fails](workflows/pr-feedback-loop.md#when-a-gate-fails).
- `/ai-resume merge-decision` posts `<!-- merge-decision redecide -->`, so the current head is decided again.
- `/ai-resume pr-fix` posts `<!-- pr-fix resumed -->`, so the fix rounds start again even when the last round ended
  without an escalation.

Details: [PR Feedback Loop](workflows/pr-feedback-loop.md).

## Issue intake and resolve

The `issue-resolver` agent turns source issues (by default Sentry, through the `sentry-issues` skill) into GitHub
issues and fixes them one at a time.

```mermaid
flowchart LR
  cron["Schedule or manual run"] --> intake["ai-issue-intake.yml<br/>task issue-intake"]
  intake --> gi["Create or update one issue per source issue<br/>severity and ai:resolve label"]
  person["Person adds ai:resolve"] --> lab
  gi --> lab["issues labeled ai:resolve"]
  lab --> resolve["ai-issue-resolve.yml<br/>task issue-resolve"]
  resolve -->|"critical"| hf["hotfix/* PR<br/>into the default branch"]
  resolve -->|"otherwise"| bf["bugfix/* PR<br/>into the open release/*"]
  hf --> loop["Pull request loop"]
  bf --> loop
  resolve -.->|"failed, or no PR and no blocker"| ho["Handoff with an issue-resolve resume"]
```

The `ai:resolve` label added with the App token starts the resolve caller (App events trigger workflows). With no open
release branch, `issue-resolve` opens one (milestone, `release/*` branch). Details:
[Issue intake and resolve](delivery/issue-intake-resolve.md).

## Dependency updates

```mermaid
flowchart LR
  bots["Dependabot or Renovate PRs,<br/>advisories"] --> run["ai-dependency-update.yml<br/>task dependency-update"]
  cron["Schedule after the bots<br/>or manual run"] --> run
  run -->|"high or critical advisory"| hf["hotfix/dependency-updates-date<br/>PR into the base branch"]
  run -->|"other updates"| bf["bugfix/dependency-updates-date<br/>PR into the release branch"]
  run -.->|"no release branch"| open["Open a release:<br/>milestone, branch, tracking issue"]
  open --> bf
  hf --> loop["Pull request loop"]
  bf --> loop
  loop -->|"bugfix PR merged into release/*"| oom["AI Orchestrate on Merge"]
```

The bot pull requests are never touched; they close once the updates reach the base branch. Details:
[Dependency updates](delivery/dependency-updates.md).

## Complement

`/ai-complement <request>` runs an agent on one issue or pull request and can re-enter the flows above.

```mermaid
sequenceDiagram
  actor P as Person with write access
  participant GH as Issue or PR
  participant Ga as gate job
  participant A as agent job
  participant Pu as push job
  participant Fi as finish job
  participant S as Stage caller
  P->>GH: /ai-complement request
  GH->>Ga: issue_comment created
  Ga->>GH: Check permission and fork, react eyes, reply with the run link
  Ga->>A: Request and context
  A->>GH: Comments and edits with the App token
  A->>Pu: Local commits
  Pu->>GH: Fast-forward push to the PR head branch only
  A->>Fi: Result with ai-complement-dispatch lines
  Fi->>S: Up to three validated, scoped stage dispatches<br/>(this issue, issues its PR closes, or issues the agent created)
  Fi->>GH: Edit the reply with summary, commit, and runs
```

The push starts the pull request loop like any other push. Details: [Complement](delivery/complement.md).

## Branch update

Branches are never updated on their own. When a pull request's checks fail and its base is behind `main` (a `release/`
base) or its head behind its base, the suggestion asks a person to run `/branch-update`. A branch in
`protected-targets` (default `main develop`) or the default branch is never a target. When a ruleset requires pull
requests for the release base, step 1 opens a pull request `main` → base instead, and step 2 waits until a person merges
it and comments `/branch-update` again.

```mermaid
sequenceDiagram
  participant Q as Quality workflow
  participant Su as branch-update-suggest.yml
  participant GH as Pull request
  actor P as Person with write access
  participant Co as branch-update-command.yml
  participant BU as branch-update.yml
  Q->>Su: workflow_run completed (failure, pull_request)
  Su->>GH: Suggestion comment once per state, mentions the responsible people
  P->>GH: /branch-update [instructions]
  GH->>Co: issue_comment created
  Co->>GH: Check permission, react eyes, reply with the steps
  Co->>BU: Step 1: main into the release base (when behind and not protected)
  BU->>BU: Refuse a protected target, inspect, AI safety review, apply without force
  alt Ruleset requires a pull request
    BU->>GH: Open or reuse the pull request main → base (result pull-request)
    Co->>GH: Handoff comment: step 1 opened #n, comment /branch-update after it is merged
  else Base updated or step 1 not needed
    Co->>BU: Step 2: base into the head
    BU->>GH: Result comment; the push re-runs the checks
  end
```

Details: [Suggestion and branch update command](workflows/branch-update.md#suggestion-and-branch-update-command).

## Social content

```mermaid
flowchart LR
  cron["Weekly schedule"] --> gen["social-content-generate.yml<br/>one job per platform"]
  results["social-results.yml<br/>weekly, first"] --> memory
  watch["social-competitor-watch.yml<br/>weekly, before the generation"] --> memory[("Social memory<br/>in Drive")]
  memory -. "brief and learnings" .-> gen
  gen -. "new ideas" .-> memory
  gen --> issue{"Review issue<br/>marketing-content label,<br/>batch header and manifest"}
  issue -->|"/adjust id: change"| adj["social-content-adjust.yml<br/>platform agent, new revision"]
  adj --> issue
  issue -->|"/aprove"| pub["social-content-publish.yml"]
  pub -->|"Facebook, YouTube"| sch["Scheduled natively"]
  pub -->|"Instagram, LinkedIn, X, Threads,<br/>manual mode"| appr["Recorded as approved"]
  sweep["Scheduled publish runs"] --> due["Publish due items (manual mode:<br/>send them to Slack), save state"]
  appr --> due
  issue -->|"/publicar id, /republicar id<br/>(approved batch)"| now["Publish one item now<br/>or again as a new post"]
  sch --> live["Scheduled live check:<br/>mark published"]
```

The review issue body is the batch's durable state; adjust and approve runs of one issue share a concurrency group, and
an approved or partly published batch can no longer be adjusted. Optional Slack messages follow the flow (review,
published, and manual channels), and X runs save the rotated refresh token through a secrets-only GitHub App, or to its own AWS secret with `x-token-secret-id`. With `social_memory` in the profile, the generation plans with what the weekly results and competitor watch learned. Details: [Social Content](workflows/social-content.md).

## Release

```mermaid
flowchart TD
  pr["PR into main"] --> rn["release-note.yml<br/>one new CHANGELOG release heading"]
  rn --> merge["Merge into main"]
  merge --> orch["Release Orchestrator caller<br/>pull_request closed and merged"]
  orch --> prep["release.yml: Prepare Release<br/>version, notes, commit"]
  prep --> wait{"terraform-path changed?"}
  wait -->|"yes"| tfc["Wait for Infrastructure<br/>HCP Terraform apply"]
  wait -->|"no"| create
  tfc --> create["Create Release<br/>tag, GitHub release,<br/>optional major tag"]
  create -->|"deploy-workflow set"| deploy["Deploy workflow<br/>dispatched on the tag"]
  merge --> sync["branch-sync.yml<br/>develop fast-forward to main"]
  sync -->|"cannot fast-forward"| issue["One tracking issue"]
```

This repository releases itself the same way: [`release-orchestrator.yml`](../.github/workflows/release-orchestrator.yml)
calls `release.yml` with `update-major-tag: true`. Details: [Release Note](workflows/release-note.md),
[Release](workflows/release.md), and [Branch Sync](workflows/branch-sync.md).

## State on GitHub

| Where | Marker or label | Written by | Read by |
|---|---|---|---|
| Issue labels | `status:needs-business-refinement`, `status:business-blocked`, `status:needs-technical-refinement`, `status:technical-blocked`, `status:needs-review`, `status:ready`, `status:in-progress`, `status:in-review`, `status:done` | Agents and the follow-up | The follow-up, to pick the next stage |
| Issue label | `ai:resolve` | Issue intake or a person | The issue resolve caller |
| PR labels | `ai:auto-fix`, `ai:needs-human`, `ai:needs-approval`, `do-not-merge`, `hold` | People and the PR follow-up | PR Fix and Merge Decision |
| Milestone description | `<!-- ai-delivery requested-by=<login> -->`, `<!-- ai-delivery-dispatches stage=N send-backs=N -->` | The follow-up | Every stage, PR Fix, Merge Decision, Code Review, QA |
| Handoff comment | `<!-- ai-resume stage=... state=open -->` (`resumed`, `resolved`), `<!-- ai-delivery blocked -->` | The follow-up, PR Fix, Merge Decision | `/ai-resume` |
| PR comment | `<!-- quality-join head=<sha> ... -->`, `<!-- merge-decision redecide -->` | Quality join, `/ai-resume merge-decision` | Quality join, Merge Decision |
| PR comment | `<!-- pr-fix round=N head=<sha> -->`, `<!-- pr-fix resumed -->` | PR Fix, `/ai-resume pr-fix` | PR Fix, Merge Decision, Quality failure |
| PR comment | `<!-- quality-failure dispatched head=<sha> -->`, `<!-- quality-failure handoff head=<sha> -->` | Quality failure | Quality failure, Merge Decision (a dispatched pass is waited for) |
| PR comment | `<!-- pr-fix gate-failed head=<sha> -->`, `<!-- pr-fix merge-dispatch-failed head=<sha> -->`, `<!-- merge-decision gate-failed head=<sha> -->`, `<!-- quality-join failed head=<sha> -->` | The handoff of a failed gate or join | The same handoff, to update its comment |
| Review issue body | `<!-- social-content:batch platform=<p> batch=<id> revision=<n> -->` and the manifest marker | Social content agents and publishers | `/adjust`, `/aprove`, `/publicar`, `/republicar`, scheduled publish runs |
