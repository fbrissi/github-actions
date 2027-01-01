# ai-delivery

Deterministic steps of the AI task delivery flow, with no AI involved. The reusable workflows
[`ai-task.yml`](../../docs/delivery/stages.md), [`ai-resume.yml`](../../docs/delivery/pause-resume.md#resume),
[`pr-fix.yml`](../../docs/workflows/pr-fix.md), and [`merge-decision.yml`](../../docs/workflows/merge-decision.md) run it; call it
directly only to build your own variant of them.

| Command | Used by | What it does |
|---|---|---|
| `follow-up` | `ai-task.yml` | After an issue or dependency task (`issue-intake`, `issue-resolve`, `dependency-update`) it hands off a failed run, and an `issue-resolve` run that succeeded but left its issue open with no open pull request referencing it and no `ai-delivery blocker` comment since the run was created (`no-pr`). After a stage run, reads the `status:*` labels of the milestone's open issues (or of `issue`, plus its open sub-issues in the same milestone after a refinement or readiness run), posts a handoff for each blocked issue (one on the parent for blocked sub-issues), and dispatches the next stage for the others (orchestration only for a ready issue that does not depend on a blocked one; milestone-wide when a scoped run's next stage is for sub-issues). After `orchestrate`, when nothing is `in-progress`, `in-review`, or blocked, it dispatches the refinement stage an issue still waits for, or else posts one `idle` handoff on the tracking issue naming the open issues it could not start. After a successful `implement` run with no open PR for `branch`, an issue that is already delivered (closed as completed, `status:done`, or `status:in-review` while `branch` has no commit `base-branch` lacks) is set `status:done` and closed, and the orchestrate stage is dispatched for its milestone once per run (an `<!-- ai-delivery delivered run=<id> -->` comment on the issue guards re-runs; the dispatch counters do not apply); any other issue left `in-progress` or `in-review` without a PR is handed off (`no-pr`) and moved back to `status:ready`. On `failure` or `cancelled` it hands off the same stage with the run link and moves an `implement` issue stuck in `status:in-progress` without a PR back to `status:ready`. Stores the requester in the milestone description and enforces the loop guard. |
| `handoff` | `pr-fix.yml`, `merge-decision.yml`, `quality-join.yml`, `quality-failure.yml`, `code-review.yml`, `qa.yml` | Posts one handoff comment for `task` on `pr` (or `issue`), unless an open one for the same stage with the same markers is already there; an open one with other markers is superseded. With `head-marker`, the same failure on the same head commit updates its one comment instead, and the reply line names the stage. |
| `resume` | `ai-resume.yml` | On an `issue_comment` `created` event whose first line is `/ai-resume [stage] [instructions]`, written by a person with write permission, resumes the named stage or the newest open handoff, in the current milestone of the issue or pull request when the handoff names another (on an issue with neither, the stage its labels name, see `resume-label-stages`; on a sub-issue without one, its parent's handoff that lists it, scoped to that sub-issue; on a parent, all its listed sub-issues): marks it `state=resumed`, dispatches the stage with the instructions, replaces the reply line with `Resumed by @<login> -> <run link>`, reacts, and replies. |
| `request-review` | `merge-decision.yml` | Requests a review on `pr` from the requester and mentions them once; `blocker` replaces the default explanation (the risk-based approval of `human-approval-min-risk` uses it). |
| `pause-check` | `ai-task.yml` | For `business-refinement`, `technical-refinement`, `readiness-review`, and `orchestrate`, finds the milestone (from `milestone`, the milestone of `issue`, or `source` through `milestone-template`) and sets the `paused` output to `true` when its description has the pause marker. Other tasks get `false`. Fails open: a GitHub error is retried once, then `false` with a warning. |
| `dispatch-requests` | `ai-task.yml` (task mode) | After an `orchestrate` run with `task-role-to-assume`, whose token cannot dispatch, reads the agent's `request-file`, checks every request with the rules in [Dispatch requests](#dispatch-requests), and dispatches the implement runs that pass; nothing when `result` is not `success`. Moves the issue of a rejected request or failed dispatch from `status:in-progress` back to `status:ready`, hands implement off on an issue that reached the loop guard, and fails the step when anything was rejected. |

## Markers

| Marker | Where | Purpose |
|---|---|---|
| `<!-- ai-delivery requested-by=<login> -->` | milestone description | Person who started the flow; never a bot. |
| `<!-- ai-delivery-dispatches <stage>=<n> ... send-backs=<n> implement#<issue>=<n> -->` | milestone description | Automatic dispatches per stage, send-backs to an earlier refinement stage, and implement runs dispatched per issue from orchestrate's requests (loop guards); a resume removes it. |
| `<!-- ai-delivery dispatch-requests=<id> -->` | milestone description | The request file `<id>` was already handled: a re-run of the follow-up dispatches nothing from it again. |
| `<!-- ai-resume stage=... milestone=... issue=... pr=... requested-by=... branch=... base=... jira=... label=... workflow=... issues=... state=open -->` | handoff comment, after the ``Reply `/ai-resume` ...`` line | What to dispatch on resume; `state` turns `resumed` when a command resumes it, and `resolved` when its refinement stage ran again and left the issue unblocked. `issues` lists the blocked sub-issues of a parent's handoff. Values are percent-encoded. |
| `<!-- ai-delivery paused since=<time> by=<login> reason=<text> -->` | milestone description | No new work starts for the milestone: `pause-check` skips the refinement, readiness, and orchestrate runs, `follow-up` does not dispatch them (nor count them), and `resume` refuses them. Remove the line to resume. |
| `<!-- ai-delivery delivered run=<id> -->` | issue comment | The follow-up of this implement run already dispatched orchestrate after the issue was found delivered. |
| `<!-- merge-decision review-requested=<login> -->` | pull request comment | Deduplicates the review request. |

## Dispatch requests

With `task-role-to-assume`, the `orchestrate` agent's token has `actions: read` only. The agent writes the implement
runs it wants to `AI_TASK_DISPATCH_REQUEST_FILE`, `ai-task.yml` uploads that file as an artifact, and the follow-up job
(in `publish-environment`, which never runs the agent or pull request code) runs `dispatch-requests` on it:

```json
{
  "version": 1,
  "dispatches": [
    {
      "workflow": "ai-implement.yml",
      "ref": "main",
      "inputs": { "issue": "12", "branch": "feature/m1-12-login", "base_branch": "release/m1", "requested_by": "octocat" }
    }
  ]
}
```

The file is untrusted input and is never passed to a shell. It is rejected whole when it is over 64 KiB, not JSON, has
other top-level keys, a `version` other than `1`, or more than 20 requests. Each request is rejected unless:

- it has only `workflow`, `ref`, and `inputs`, and its inputs are only `issue`, `branch`, `base_branch`, and
  `requested_by` (the first three required), all single-line strings (`issue` may be an integer);
- `workflow` is the implement workflow (`implement-workflow`, else the profile's `Implement workflow`, else
  `ai-implement.yml`) and `ref` is the repository's default branch, where that workflow lives;
- `base_branch` starts like the profile's `Release branch template` (default `release/`), `branch` like its
  `Feature branch template` (default `feature/`) and names the issue (`-<n>-`) when the template has `{n}`; both are
  valid branch names, differ from each other and from the default branch, and exist; every request has the same
  `base_branch`;
- `issue` is an open issue (not a pull request) of the milestone, labeled `status:in-progress` (orchestrate moves it
  there before it asks), and not already requested above in the file;
- `requested_by`, when given, is a user login (the dispatch sends the flow's requester when it knows one);
- the issue has fewer than `max-auto-dispatches` implement runs dispatched from requests (`implement#<issue>`
  counter); at the limit it gets an `implement` handoff instead;
- the milestone is not paused, and a slot is free: `max-parallel` (else the profile's `Max parallel`, else `3`, at most
  `20`) minus the other `in-progress` issues of the milestone, in the order of the file.

Summary lines name a request by its position and repeat only values that passed their checks.

## Stage callers

`stage-workflows` takes `stage=file` lines on top of these defaults. The follow-up and the resume send only the
inputs below, on the default branch; an input the caller does not declare is dropped with a warning.

| Stage | Default file | Inputs |
|---|---|---|
| `business-refinement` | `ai-business-refinement.yml` | `milestone`, `jira_key`, `requested_by` |
| `technical-refinement` | `ai-technical-refinement.yml` | `milestone`, `issue`, `requested_by` |
| `readiness-review` | `ai-readiness-review.yml` | `milestone`, `issue`, `requested_by` |
| `orchestrate` | `ai-orchestrate.yml` | `milestone`, `requested_by` |
| `implement` | `ai-implement.yml` | `issue`, `branch`, `base_branch`, `requested_by` |
| `pr-fix` | `pr-fix.yml` | `pr_number` (a resume first removes the escalation label and posts `<!-- pr-fix resumed -->`, so the fix rounds start again) |
| `merge-decision` | `merge-decision.yml` | `pr_number` (a resume first posts `<!-- merge-decision redecide -->`, so the current head is decided again once) |
| `issue-intake` | `ai-issue-intake.yml` | `requested_by` |
| `issue-resolve` | `ai-issue-resolve.yml` | `issue`, `requested_by` |
| `dependency-update` | `ai-dependency-update.yml` | `requested_by` |

The command's stage may also be a skill or agent alias (`delivery-orchestration`, `dev`, `quality-cycle`,
`task-implementer`, `issue-resolver`, and the other task agents). A resume also sends `instructions` (the text after the stage on the command line, plus the following lines) to
every stage; chained dispatches never send it.

A handoff for the stage of the running workflow names that caller's own file (from `GITHUB_WORKFLOW_REF`) unless
`stage-workflows` overrides it, and the resume dispatches the file named in the marker.

## Usage

```yaml
- uses: fbrissi/github-actions/actions/ai-delivery@v4
  with:
    command: handoff
    github-token: ${{ steps.app-token.outputs.token }}
    task: pr-fix
    pr: ${{ inputs.pr_number }}
    blocker: Automatic fixes stopped after 3 rounds.
```

## Inputs

| Input | Default | Description |
|---|---|---|
| `command` | – (required) | `follow-up`, `handoff`, `resume`, `request-review`, `pause-check`, or `dispatch-requests`. |
| `github-token` | – (required) | GitHub App token. `follow-up`: `actions` and `issues` write, `contents` and `pull-requests` read (`contents` reads the delivery profile and compares an `implement` task branch with its base; `issues` also reads the parent of a sub-issue). `handoff` and `request-review`: `pull-requests` write. `resume`: `actions`, `issues`, and `pull-requests` write. `dispatch-requests`: `actions` and `issues` write, `contents` read. |
| `task` | `""` | Stage of `follow-up` (an `ai-task` task) or `handoff` (any stage, including `pr-fix`). |
| `result` | `success` | `follow-up`: result of the stage job, `success`, `failure`, or `cancelled`. |
| `milestone` | `""` | Milestone title. |
| `result-milestone` | `""` | Milestone the stage reported, used when `milestone` is empty. |
| `issue`, `pr` | `""` | Issue or pull request number. |
| `branch`, `base-branch` | `""` | Task and milestone branch of `implement`. |
| `source` | `""` | Source ticket; its Jira key finds the milestone through `milestone-template`. |
| `milestone-template` | `""` | Milestone title template, for example `JIRA:{key}`. |
| `requested-by` | `""` | Requester; bots are ignored and the milestone marker is used instead. |
| `blocker` | `""` | `handoff` blocker text, up to three lines. |
| `marker` | `""` | HTML comment lines a `handoff` starts with, for example `<!-- pr-fix escalated -->`. |
| `head-marker` | `""` | `handoff` on `pr`: lowercase words naming a failure, for example `pr-fix gate-failed`. The handoff starts with `<!-- <words> head=<sha> -->`; the same failure on that commit updates the comment (and opens it again) instead of posting another. Nothing is posted on a pull request that is not open. |
| `status-labels` | `""` | `state=label` overrides (default `status:<state>`). |
| `stage-workflows` | `""` | `stage=file` overrides of the stage callers. |
| `max-auto-dispatches` | `3` | Automatic dispatches of one stage per milestone before `follow-up` hands off instead. |
| `max-send-backs` | `3` | Send-backs per milestone to an earlier refinement stage (readiness review or technical refinement back to a refinement) before `follow-up` hands off to the requester instead. |
| `project` | `""` | Project (`owner/number`) to which `follow-up` adds the issues the run created and whose status field it sets from each issue's final status label (or, without one, its lifecycle: see [Created issues on the Project](../../docs/delivery/stages.md)). Empty uses the profile's `Project` line, else skips it. |
| `project-status-field` | `Status` | Single-select status field; empty uses the profile's `Project status field`. |
| `project-status-options` | `""` | `state=Option name` lines; empty uses the profile's `Project status options`, else the state in sentence case. |
| `profile` | `docs/ai/delivery.md` | Delivery profile on the default branch read for the Project lines. |
| `chain` | `true` | `follow-up` dispatches the next stage; `false` only hands off. |
| `escalation-label` | `ai:needs-human` | Escalation label; a `pr-fix` resume removes it. |
| `bot-login`, `trusted-bots` | `""` | `resume`: bot logins whose handoff comments may be resumed. `follow-up`: the only bots whose open handoffs it edits, when it adds sub-issues to a parent's handoff or resolves the handoffs of issues a refinement no longer leaves blocked (empty: any bot). |
| `issue-author-login` | `""` | `follow-up`: the bot whose issues created during the run it adds to `project` (empty: `bot-login`, and without both, any bot's). |
| `jira-base-url` | `""` | Links the Jira ticket in business refinement handoffs. |
| `required-approvals` | `1` | `request-review`: approvals the pull request needs. |
| `resume-label-stages` | `""` | `resume`: `label=stage` lines, for example `nfse:aguardando-resposta=business-refinement`. On an issue with no open handoff and no named stage, `/ai-resume` resumes the stage of the label the issue has and removes that label; `status:needs-business-refinement`, `status:needs-technical-refinement`, and the blocked statuses always name their stage. Labels naming different stages are ambiguous and ask for the stage. |
| `request-file` | `""` | `dispatch-requests`: the request file of a task-mode `orchestrate` run. |
| `request-id` | `""` | `dispatch-requests`: identity of the request file (the artifact name), stored on the milestone so a re-run never dispatches it twice; empty uses the run ID. |
| `implement-workflow` | `""` | `dispatch-requests`: the only workflow a request may name; empty uses the profile, then `ai-implement.yml`. |
| `max-parallel` | `""` | `dispatch-requests`: implement runs in progress per milestone; empty uses the profile, then `3`. |

The scripts use Node.js (installed with actions/setup-node when the runner has none) and no dependencies. Run the
tests with `node --test actions/ai-delivery/*.test.mjs`.
