# Merge Decision

`.github/workflows/merge-decision.yml` decides on one pull request:

1. **Check Merge Gates** skips (successfully, with `skipped: <reason>`) unless the pull request is open, not a draft,
   on a head branch matching `branch-prefixes` (when set), without `hold-labels`, free of conflicts, with every check
   run and commit status on the head commit completed and
   successful (`neutral` and `skipped` count; runs started by review or check events, such as the dispatcher, are
   ignored), with a merge decision by the [verdict of the code review](review-verdict.md) (no standing
   `CHANGES_REQUESTED`, comment, or finding without an answer), at least `required-human-approvals` approvals on the head commit by
   users (not bots or Apps; none when the base branch matches `human-approval-exempt-base-prefixes` and the author
   matches `human-approval-exempt-authors`, unless the pull request has one of the `approval-labels`; with
   `human-approval-min-risk`, see [Risk-based human approval](#risk-based-human-approval) below), no unresolved review threads, and no decision recorded for the head
   commit yet. Of several check runs with one name from the same App and workflow file (for example a cancelled run
   and the newer run that replaced it), only the newest counts; same-named jobs of different workflows stay separate. When only unresolved threads remain and no `fix-workflow` run is queued that this pull request could get (opted in, not
   escalated, rounds left, review feedback newer than its last fix round), **Hand Off
   Unresolved Threads** posts one `merge-decision` [handoff](../delivery/stages.md) to the requester
   (`<!-- merge-decision unresolved-threads -->`, kept while it is open) instead of waiting silently; resume after
   resolving them. A queued fix run only skips, since its follow-up dispatches the decision again.
   A blocked pull request that nothing else moves gets **Unblock Pull Request** instead of a silent skip. Conflicts,
   failed CI checks, and failed commit statuses get a `fix-workflow` pass (which merges the base and repairs CI) when
   one could run on the head (opted in, not escalated, rounds left, no pass on this head yet): the job dispatches it
   with the App token (which needs Actions write) and records a `repair-dispatched` marker of the head, so later
   decisions on that head wait for the pass. Changes the review, a person, or failed QA ask for on this head get one
   too, unless the join or the review event already dispatched it. A failed AI check (Code Review, PR Fix), a partial or
   missing verdict, a pass that left a finding open or did not report, a person's request for changes on an earlier
   commit, a pass that cannot run, or a failed dispatch posts one `merge-decision` handoff to the requester instead. A request for changes by a bot counts only on the head it reviewed. A decision that holds the
   pull request (merge-risk above the base's maximum or a path floor) also hands off, and so do a failed code review
   (stage `code-review`) and QA without a verdict (stage `qa`); `/ai-resume` reruns those stages. For `/ai-resume` to
   find the review and QA handoffs, list their App in the resume caller's `trusted-bots`.
2. **Request Human Review** runs only when the approvals are missing (and `request-human-review` is on): it requests
   a review from the person who started the flow (the `requested-by` marker of the PR's milestone, or of the issues
   it closes) and mentions them once per pull request (`<!-- merge-decision review-requested=<login> -->`). Their
   approval dispatches the decision again through [PR Feedback Dispatch](pr-feedback-dispatch.md).
3. **Run Merge Decision** checks out the current tip of the base branch (never the pull request, and not the pull
   request's `base.sha`, which only moves when the head is pushed) so the `merge-risk` profile cannot be changed by the
   change it rates and a profile change on the base applies to pull requests opened before it, runs the skill in decide mode with the base branch, the required approvals, and
   the approval rule (with 0 required approvals an empty `reviewDecision` passes and only `CHANGES_REQUESTED`, or
   `REVIEW_REQUIRED` from branch protection, fails; otherwise it counts human approvals on the head commit from the
   reviews, never `reviewDecision` alone). It reads the skill's last line, `merge-risk-result: merged | held |
   not-evaluated` (older skills: the `PR #<n>: MERGE | HOLD` line). A real decision (`merged`, or `held` for a gate or
   the rating) records a `<!-- merge-decision head=<sha> -->` comment, so each head commit is decided once. When the
   skill could not evaluate the pull request (for example `gh` failed or the API errored) or the harness failed
   without a result, it records nothing and posts a `merge-decision` [handoff](../delivery/stages.md) that mentions the
   requester with the run link. Push a commit, or reply `/ai-resume merge-decision` (it leaves a `<!-- merge-decision
   redecide -->` comment that allows one new decision on the current head), to decide again. `instructions` (for example
   from `/ai-resume merge-decision <text>`) can only make the decision stricter: the prompt says they never raise the
   max risk, add base branches, lower approvals, remove hold labels, or turn auto-merge on. Agents get `gh` from
   [`setup-gh`](../../actions/setup-gh/README.md) when the runner lacks it.

When the gate itself fails, **Hand Off Failed Gate** posts one handoff per commit; see
[When a gate fails](pr-feedback-loop.md#when-a-gate-fails).

### Risk-based human approval

By default the approval gate runs before the decision: a pull request that needs a human approval waits for it, and
only then does the agent rate the risk. With `human-approval-min-risk` (an integer 1-5) the order is reversed for the
bases in `human-approval-exempt-base-prefixes`, such as `release/`:

- The gate lets the decision run with no approval, **whoever the author is**: a pull request opened by a person is
  treated like one opened by the agent App (so a task pull request recreated by a person no longer waits for an
  approval its own author cannot give). `human-approval-exempt-authors` does not apply to such a base.
- The agent rates the risk first. A human approval of the head commit (`required-human-approvals`, at least one) is
  needed only when the rating is `human-approval-min-risk` or higher. Then it holds, and the decision ends with
  `merge-risk-human-approval: required`: the **Request Human Review For Risk** job asks the requester once, and the
  decision is not recorded, so the approval (dispatched through [PR Feedback Dispatch](pr-feedback-dispatch.md)) decides
  the same head again and merges when the rating is within the profile limit. Below the limit the agent decides as
  usual and never asks for an approval.
- Any other base, such as `main`, keeps `required-human-approvals` before the decision: a human always approves it.
- `approval-labels` (a human approval before the decision) and `hold-labels` keep working on every base.
- Empty `human-approval-min-risk` (the default) keeps today's behavior.

A pull request whose conflicts a [PR Fix](pr-fix.md#conflict-rounds) conflict pass resolved is rated with the
resolution: the prompt asks the agent to weigh the conflicted files listed in the `<!-- pr-fix conflict-round=N ... -->`
comments, the size of the diff the resolution added, and the path floors of the `merge-risk` profile. Only a rating at
or above `human-approval-min-risk` (always, on `main`) asks for a human.

```mermaid
flowchart TD
  start["merge-decision.yml<br/>pr_number"] --> g1{"Open, not a draft,<br/>branch-prefixes match,<br/>no hold label, no conflicts?"}
  g1 -- "no" --> skip["Skip with the reason"]
  g1 -- "conflicts" --> conf["Unblock Pull Request<br/>fix pass, or handoff"]
  g1 -- "yes" --> g2{"Every check green,<br/>no changes requested,<br/>no unresolved thread?"}
  g2 -- "no" --> skip
  g2 -- "yes" --> ex{"Base matches exempt base prefixes<br/>AND author is an exempt author?"}
  ex -- "yes" --> g4{"Head commit<br/>already decided?"}
  ex -- "no" --> appr{"Enough human approvals<br/>on the head commit?"}
  appr -- "no" --> req["Request Human Review<br/>review request and one mention<br/>for the requested-by login"]
  req -. "approval dispatches again" .-> start
  appr -- "yes" --> g4
  g4 -- "yes" --> skip
  g4 -- "no" --> risk["Run merge-risk on a<br/>checkout of the base branch tip"]
  risk -- "auto-merge true<br/>and rating allows" --> merged["Merge with the App token"]
  risk -- "otherwise" --> hold["Hold"]
  merged --> rec["Record the head decision marker"]
  hold --> rec
```

The App token only gets `contents: write` with `auto-merge: true`, so with the default the harness cannot merge. A
merge made with the App token, unlike one made with `GITHUB_TOKEN`, triggers the release workflows of the merged
commit.

```yaml
# .github/workflows/merge-decision.yml
name: Merge Decision

on:
  workflow_dispatch:
    inputs:
      pr_number:
        description: Pull request number to decide on
        required: true
        type: string

permissions: {}

jobs:
  merge-decision:
    name: Merge Decision
    uses: fbrissi/github-actions/.github/workflows/merge-decision.yml@v4
    permissions:
      actions: read
      checks: read
      contents: read
      id-token: write
      issues: read
      pull-requests: read
      statuses: read
    with:
      pr-number: ${{ inputs.pr_number }}
      auto-merge: false
      # qa-check-name: "" # without qa.yml
    secrets: inherit
```

The merge GitHub App needs `Contents: Read and write` (`Read` is enough while `auto-merge` is off),
`Pull requests: Read and write`, `Issues: Read`, `Checks: Read`, and `Commit statuses: Read`, and must be allowed to
merge by the branch rules. Without `Workflows`, it cannot merge a pull request that changes `.github/workflows/**`.
The review request uses the same App with `pull-requests: write`.

| Input | Default | Description |
|---|---|---|
| `pr-number` | – (required) | Pull request to decide on. |
| `auto-merge` | `false` | Let the AI merge; when false it only rates the risk and holds. |
| `required-human-approvals` | `1` | Human approvals required on the head commit. |
| `human-approval-exempt-base-prefixes` | `""` | Base branch prefixes whose pull requests need no human approval when the author is exempt too, for example `release/` for task PRs into release branches. |
| `human-approval-exempt-authors` | `""` (any GitHub App bot) | Authors that may skip human approval into an exempt base, for example the agent App bot `my-agent[bot]`. Pull requests by people always need `required-human-approvals`. |
| `human-approval-min-risk` | `""` | Integer 1-5. Empty keeps the approval gate before the decision. With a value, a pull request into a `human-approval-exempt-base-prefixes` base (for example `release/`) needs no human approval before the decision, whoever its author is; the decision rates the risk first and asks for the approval only at that rating or higher. Other bases (`main`) keep `required-human-approvals` before the decision. See [Risk-based human approval](#risk-based-human-approval). |
| `request-human-review` | `true` | Request a review from the flow's requester and mention them once while approvals are missing. |
| `approval-labels` | `ai:needs-approval` | Labels that cancel the exemption: the pull request needs a human approval of its head commit (at least one) before a decision, for example a sign-off on legal text. Unlike the PR Fix `escalation-label`, they never stop a fix pass, so review findings keep being fixed while the sign-off is pending. |
| `hold-labels` | `do-not-merge hold` | Labels that block a decision. |
| `fix-workflow` | `pr-fix.yml` | PR Fix caller; while a run of it is queued, the pull request could get a pass, and it has review feedback newer than its last fix round, unresolved threads only skip, otherwise they hand off to the requester. Empty always hands off. |
| `fix-opt-in-label`, `fix-branch-prefixes`, `fix-max-rounds`, `fix-escalation-label` | `ai:auto-fix`, `""`, `3`, `ai:needs-human` | Set them as the `opt-in-label`, `branch-prefixes`, `max-rounds`, and `escalation-label` of the PR Fix caller, so the gate only waits for a pass the pull request could get. |
| `fix-max-conflict-rounds` | `2` | The `max-conflict-rounds` of the PR Fix caller. A conflict is sent to a conflict pass while it has rounds left, whatever the other fix rounds used; after them, a person gets the handoff. |
| `fix-ignore-authors` | `""` | The `ignore-authors` of the PR Feedback Dispatch caller; their feedback never waits for a queued fix run. |
| `review-check-name` | `Code Review` | Check run of the code review whose [verdict](review-verdict.md) the gate reads. Set it to `""` only when the repository has no AI code review. |
| `review-workflow` | `code-review.yml` | File name of the code review caller. |
| `qa-check-name` | `AI QA` | Check run of the QA workflow. The gate waits until it reported on the head commit. Set it to `""` only when [no QA workflow reports one](review-verdict.md#repositories-without-qa). |
| `branch-prefixes` | `""` | Head branch prefixes a pull request must match (`startsWith`), for example `feature/ release/ hotfix/ bugfix/`; empty decides on every pull request. |
| `skills` | `merge-risk` | Skills installed for the harness. |
| `agents` | `""` | Agents installed for the harness (Claude Code or OpenCode agents of the same name). |
| `prompt` | `""` | Overrides the generated prompt. |
| `instructions` | `""` | Per-run instructions appended to the prompt under `Additional instructions for this run:`. |
| `skill-source` | `ai-skills` | `ai-skills` (at `ai-skills-ref`), `base` (the base branch tip), or `none`. |
| `ai-skills-ref` | `v2` | `fbrissi/ai-skills` tag or SHA used with `ai-skills`. |
| `base-skills-path` | `.rulesync/skills` | Skills directory read from the base branch tip with `base`. |
| `environment` | `merge-decision` | Environment of the decision job; its secrets are visible to the job. |
| `agent-client-id` | `AGENT_APP_CLIENT_ID` | Client ID of the merge GitHub App. |
| `timeout-minutes` | `15` | Harness run timeout. |
| `job-timeout-minutes` | `20` | Decision job timeout. |
| `aws-role-to-assume` | `""` | IAM role ARN assumed through GitHub OIDC to read `secrets-id`; the caller job needs `id-token: write`. See [Secrets from AWS Secrets Manager](../configuration.md#secrets-from-aws-secrets-manager). |
| `aws-region` | `us-east-1` | Region of the role session and of `secrets-id`. |
| `secrets-id` | `""` | Secrets Manager secret (ID or ARN, a JSON object) whose keys stand in for the secrets the caller does not pass. Empty uses only GitHub secrets. |
| `secrets-map` | `""` | `TARGET=SOURCE` lines: which key of the JSON secret feeds each workflow secret; unmapped secrets use their own name. See [Secrets from AWS Secrets Manager](../configuration.md#one-secret-per-organization-and-secrets-map). |
| `app-role-to-assume` | `""` | IAM role ARN that reads `app-secrets-id`, the GitHub App private keys. With it, only jobs in `publish-environment` that never run the agent or pull request code assume it, and the agent's jobs read only `secrets-id`. Required with `aws-role-to-assume`: the run is refused without it. See [Keep the App keys away from the agent](../configuration.md#keep-the-app-keys-away-from-the-agent-app-role-to-assume). |
| `app-secrets-id` | `""` | Secrets Manager secret with the App private keys, read with `app-role-to-assume`. |
| `app-secrets-map` | `""` | `TARGET=SOURCE` lines for `app-secrets-id`, like `secrets-map`. |
| `publish-environment` | `ai-publish` | GitHub environment of the jobs that read `app-secrets-id` when `app-role-to-assume` is set. |

`harness`, `opencode-plugins` (default `""`), `opencode-model`, `opencode-variant`, `claude-model`, `claude-effort`,
and `runs-on` (`CI_RUNNER_MERGE_DECISION`, then `CI_RUNNER`) work as in [Code Review](code-review.md#inputs). Secrets are the same as [Code Review](code-review.md#secrets). Output: `result`
(`decide` or `skip`).
