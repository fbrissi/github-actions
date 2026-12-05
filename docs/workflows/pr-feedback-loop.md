# PR Feedback Loop

Three workflows follow a pull request up event by event instead of one agent that blocks on CI:

1. A review arrives. [`pr-feedback-dispatch.yml`](pr-feedback-dispatch.md) dispatches the fix workflow for
   `changes_requested` (or `commented` with a body or inline comments) and the merge workflow for `approved`, or for a
   `commented` review that is only a clean `★★★★★` grade with no inline comments (a reviewer that cannot approve, for
   example on its own pull request, leaves its approval that way). A clean grade never dispatches a fix, even while
   threads are open: the merge gate hands those to a person.
2. [`pr-fix.yml`](pr-fix.md) runs one fix pass and pushes with a GitHub App token. Unlike `GITHUB_TOKEN` pushes, App
   pushes trigger CI, so the code review runs again and its review closes the loop.
3. [`merge-decision.yml`](merge-decision.md) checks the merge gates without AI and, when they pass, rates the risk
   with the `merge-risk` skill. It holds by default and merges only with `auto-merge: true`.

When CI itself fails, no review or QA runs, so nothing above would move the pull request:
[`quality-failure.yml`](quality-failure.md) dispatches the fix pass from the failed run instead, or hands it off.

```mermaid
flowchart TD
  push["Push to the PR branch"] --> cr["Code Review<br/>AI review by the review App"]
  push --> ci["CI checks"]
  ci -- "failed" --> qf{"quality-failure.yml"}
  qf -- "project failure" --> fix
  qf -- "cancelled, timed out, runner,<br/>failing on the base" --> qh["Handoff to the requester"]
  cr --> disp{"pr-feedback-dispatch.yml<br/>review state"}
  disp -- "changes_requested<br/>or commented" --> fix["pr-fix.yml"]
  disp -- "approved<br/>or clean ★★★★★ comment" --> merge["merge-decision.yml"]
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
