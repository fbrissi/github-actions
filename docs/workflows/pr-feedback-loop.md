# PR Feedback Loop

Three workflows follow a pull request up event by event instead of one agent that blocks on CI:

1. A review arrives. [`pr-feedback-dispatch.yml`](pr-feedback-dispatch.md) dispatches the fix workflow for
   `changes_requested`, a comment by a person, or a new inline comment by a bot, and the merge workflow for `approved`,
   or for a bot's comment without a new inline comment. Star grades are not read: the merge gate reads the recorded
   [verdict](review-verdict.md), and sends the pull request to a fix pass or a person when it is not an approval.
2. [`pr-fix.yml`](pr-fix.md) runs one fix pass and pushes with a GitHub App token. Unlike `GITHUB_TOKEN` pushes, App
   pushes trigger CI, so the code review runs again and its review closes the loop.
3. [`merge-decision.yml`](merge-decision.md) checks the merge gates without AI and, when they pass, rates the risk
   with the `merge-risk` skill. It holds by default and merges only with `auto-merge: true`.

When CI itself fails, no review or QA runs, so nothing above would move the pull request:
[`quality-failure.yml`](quality-failure.md) dispatches the fix pass from the failed run instead, or hands it off. When a
gate itself fails, a handoff says so: see [When a gate fails](#when-a-gate-fails).

```mermaid
flowchart TD
  push["Push to the PR branch"] --> cr["Code Review<br/>AI review by the review App"]
  push --> ci["CI checks"]
  ci -- "failed" --> qf{"quality-failure.yml"}
  qf -- "project failure" --> fix
  qf -- "cancelled, timed out, runner,<br/>failing on the base" --> qh["Handoff to the requester"]
  cr --> disp{"pr-feedback-dispatch.yml<br/>review state"}
  disp -- "changes_requested<br/>or commented" --> fix["pr-fix.yml"]
  disp -- "approved, or a bot comment<br/>without a new inline comment" --> merge["merge-decision.yml"]
  fix --> fgate{"pr-gate<br/>fix gate"}
  fgate -- "skip" --> idle["No pass"]
  fgate -- "fix" --> pass["One pr-fix pass<br/>push with the fix App token"]
  pass --> push
  pass -. "merge-workflow set" .-> merge
  pass -- "failed" --> failed["Handoff to the requester<br/>with the run link"]
  fgate -- "escalate<br/>after max-rounds" --> esc["Label ai:needs-human<br/>handoff to the requester"]
  esc -. "/ai-resume pr-fix<br/>or label removed" .-> fix
  merge --> mgate{"pr-gate<br/>merge gate"}
  mgate -- "approval missing" --> ask["Request review<br/>from the requester"]
  mgate -- "only unresolved threads,<br/>no fix run queued" --> threads["Handoff to the requester"]
  ask -. "their approval" .-> disp
  mgate -- "decide" --> risk["merge-risk rating"]
  risk -- "auto-merge and low risk" --> merged["Merged by the merge App"]
  risk -- "otherwise" --> hold["Hold with the rating"]
```

Both targets are dispatched on the default branch, so a pull request can never change its own fixer or merger. Use
separate GitHub Apps (one `environment` each, with its own `AGENT_APP_CLIENT_ID` and `AGENT_APP_PRIVATE_KEY`) for
review, fix, and merge, so the fixer's replies are never mistaken for review feedback and the reviewer can never
merge.
When one App does both, set `ignore-reply-authors` to its bot instead of `ignore-authors`: its fix replies are
ignored and its new reviews still dispatch fixes.

The gates and markers of both workflows live in the [`pr-gate`](../../actions/pr-gate/README.md) action. Callers that load
the App key and AI keys at run time (for example from a cloud secret store), which a reusable workflow cannot receive
as `secrets`, can build their own wrapper from `pr-gate`, [`ai-harness`](../../actions/ai-harness/README.md), and
[`ai-delivery`](../../actions/ai-delivery/README.md) with the same behavior.

## When a gate fails

A gate that fails decides nothing and starts no other job, so each one has a job that hands the pull request to a person:

| What failed | Job | Handoff stage | Marker | Token |
|---|---|---|---|---|
| Gate of `pr-fix.yml` | **Hand Off Failed Gate** | `pr-fix` | `<!-- pr-fix gate-failed head=<sha> -->` | GitHub App |
| Dispatch of the merge decision in `pr-fix.yml`, for a clean head or after a pass | **Hand Off Failed Gate** | `merge-decision` | `<!-- pr-fix merge-dispatch-failed head=<sha> -->` | GitHub App |
| Gate of `merge-decision.yml` | **Hand Off Failed Gate** | `merge-decision` | `<!-- merge-decision gate-failed head=<sha> -->` | GitHub App |
| Dispatch of `pr-feedback-dispatch.yml` | **Hand Off Failed Dispatch** | `merge-decision`; `pr-fix` without a `merge-workflow` | `<!-- feedback-dispatch failed head=<sha> -->` | `GITHUB_TOKEN` |
| Join of `quality-join.yml` or `qa.yml` | **Hand Off Failed Join** | `qa` | `<!-- quality-join failed head=<sha> -->` | `GITHUB_TOKEN` |

- **One comment per commit.** The comment links the run and mentions the requester. The same failure on the same commit
  updates it with the newest run (and opens it again if it was resumed), which sends no new notification. A new commit
  gets its own handoff, which supersedes the open one.
- **Continue** by re-running the failed job of the linked run, or by replying with the command the handoff names:
  - `/ai-resume pr-fix` runs the gate again and, like any `pr-fix` resume, starts the fix rounds again. Re-running the
    job keeps them.
  - `/ai-resume merge-decision` decides the current head again.
  - `/ai-resume qa` runs QA again, which joins when it ends. Re-running the join costs no QA run.

  Keep the stage in the command for a failed join or feedback dispatch: `github-actions[bot]` posts that handoff, and `/ai-resume` without a
  stage finds only the handoffs of the agent App and `trusted-bots`. Do not add `github-actions[bot]` to
  `trusted-bots`: any workflow of the repository, one on a pull request branch included, can post as it.
- **No new permission for the handoff,** except in `pr-feedback-dispatch.yml`, whose caller must grant
  `pull-requests: write` since v4. The App jobs use the `id-token: write` and App key the callers already give; the App needs
  `Issues: Read` and `Pull requests: Read and write`, as for the other handoffs. The join jobs use the join's
  `pull-requests: write`. Without `issues: read`, they may find no requester behind a pull request a bot opened, and
  then mention nobody.
- **No loop.** A handoff dispatches nothing, and no gate reads its markers. The failed run is not a pull request run,
  so `quality-failure.yml` ignores it. Only a person starts the next run.

Not covered, because GitHub then starts no job that could post, or stops it:

- A **startup failure**: the workflow file is invalid, a caller does not grant a permission a job asks for, or the called
  version does not exist. The run has no job at all. Check the Actions tab after changing a caller.
- A **cancelled run**, on purpose: it posts nothing. So does a run or join its concurrency group dropped, and a job
  GitHub cancelled at its time limit.
- **No runner**: the handoff uses the same `runs-on` as the gate. When a runner is lost during the gate, the handoff
  still needs another one; when none is available, both wait.
- **Missing or refused App credentials** in `pr-fix.yml` and `merge-decision.yml`: the handoff job fails too, and only the
  run shows it.
- A pull request that is not open, or a join of a fork's pull request (its token cannot write).
- The jobs of a caller of its own: the join after the code review needs its own handoff job (see
  [Review and QA in separate jobs](review-and-qa.md)).
