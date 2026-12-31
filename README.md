# github-actions

Reusable GitHub Actions workflows and composite actions for my personal projects: AI code review with a
switchable harness (OpenCode or Claude Code), changelog-driven releases, HCP Terraform helpers, and a Terraform
credential permission check.

Everything here is generic enough to be shared across repositories. Project-specific logic (build matrices,
deploys, credential rotation) stays in each project.

## Catalog

Comments that run a command are listed in [Comment commands](#comment-commands); how the workflows chain into the
delivery, issue, dependency, social content, and release flows is in [docs/flows.md](docs/flows.md).

| Component | Type | Purpose |
|---|---|---|
| [`code-review.yml`](docs/workflows/code-review.md) | Reusable workflow | AI review of a pull request, reported as a `Code Review` check run. |
| [`pr-feedback-dispatch.yml`](docs/workflows/pr-feedback-dispatch.md) | Reusable workflow | Turns review and check events into fix and merge-decision dispatches on the default branch. |
| [`pr-fix.yml`](docs/workflows/pr-fix.md) | Reusable workflow | One AI pass that fixes review feedback and failing CI on an opted-in pull request. |
| [`qa.yml`](docs/workflows/review-and-qa.md) | Reusable workflow | AI QA of a pull request in its own job, reported as an `AI QA` check run with the report, then joined with the code review. |
| [`quality-failure.yml`](docs/workflows/quality-failure.md) | Reusable workflow | On a failed quality workflow run (`workflow_run`) of an opted-in pull request, dispatches one fix pass with the failed jobs, or hands off what a pass cannot fix. |
| [`quality-join.yml`](docs/workflows/review-and-qa.md) | Reusable workflow | Joins each review with the QA check of the same head: dispatches the merge decision when both approve, otherwise one fix pass. |
| [`pr-recheck.yml`](docs/workflows/pr-recheck.md) | Reusable workflow | `/recheck` on a pull request, a schedule, or a dispatch: reruns cancelled and draft-skipped runs and dispatches missing or stuck review and QA checks, so every required check of a head ends in a final state without an admin bypass. |
| [`merge-decision.yml`](docs/workflows/merge-decision.md) | Reusable workflow | Deterministic merge gates, then an AI risk rating that holds or (opt-in) merges. |
| [`ai-task.yml`](docs/workflows/ai-task.md) | Reusable workflow | Runs one AI task delivery task (refinement, readiness, orchestration, implementation) or issue task (intake, resolve) with its agent, then chains the next stage or hands off to a human. |
| [`ai-resume.yml`](docs/delivery/pause-resume.md#resume) | Reusable workflow | Resumes a stopped delivery stage when someone with write permission replies `/ai-resume [stage] [instructions]`. |
| [`ai-complement.yml`](docs/delivery/complement.md) | Reusable workflow | Runs an AI agent on an issue or pull request when someone with write permission comments `/ai-complement <request>`: edits, commits pushed to the PR head branch, and validated stage dispatches. |
| [`branch-sync.yml`](docs/workflows/branch-sync.md) | Reusable workflow | Fast-forwards a branch (`develop`) to another (`main`) on every push; opens one issue when it cannot. |
| [`branch-update.yml`](docs/workflows/branch-update.md) | Reusable workflow | Run by hand: brings one branch (a release or a task branch) up to date with another (`main` by default) after an AI safety review; fast-forward or merge commit, never a force. With `resolve-conflicts`, an agent also resolves a conflict with a merge commit and rates its risk 1-5; only a high risk goes to a person. |
| [`branch-update-suggest.yml`](docs/workflows/branch-update.md#suggestion-and-branch-update-command) | Reusable workflow | On a failed pull request run (`workflow_run`), comments once per state when the base is behind `main` or the head behind its base, mentioning the responsible people and how to run `/branch-update`. |
| [`branch-update-command.yml`](docs/workflows/branch-update.md#suggestion-and-branch-update-command) | Reusable workflow | `/branch-update` on a pull request by someone with write permission: Branch Update of the base from `main` (release bases), then of the head from the base; a step that does not update, or that opens a pull request because a rule requires one, stops the next. |
| [`release-note.yml`](docs/workflows/release-note.md) | Reusable workflow | Requires each pull request to add one changelog release. |
| [`release.yml`](docs/workflows/release.md) | Reusable workflow | Tags and publishes the changelog release, then optionally deploys it. |
| [`terraform.yml`](docs/workflows/terraform.md) | Reusable workflow | Terraform from pull requests with an S3 backend: plan comment per changed root, `/apply` of the saved plan, native S3 lock, GitHub OIDC, no secrets in GitHub. |
| [`terraform-permissions.yml`](docs/workflows/terraform-permissions.md) | Reusable workflow | Fails before merge when the Cloudflare Terraform token lacks a permission. |
| [`social-content-generate.yml`](docs/workflows/social-content.md#generate) | Reusable workflow | Generates a Facebook, Instagram, YouTube, LinkedIn, X, or Threads content batch per platform with its fbrissi/ai-skills agent and opens the review issue (deterministic fallback when the agent does not). |
| [`social-competitor-watch.yml`](docs/workflows/social-content.md#competitor-watch) | Reusable workflow | Runs the weekly competitor watch agent of fbrissi/ai-skills without any Drive credential, then saves the brief, the learnings, and the competitor list to the social memory in Drive. Optional Slack summary. |
| [`social-results.yml`](docs/workflows/social-content.md#results) | Reusable workflow | Reads the results of our own published posts from the platforms' official APIs, without an agent, and saves them to the social memory in Drive. Optional Slack summary. |
| [`social-content-adjust.yml`](docs/workflows/social-content.md#adjust) | Reusable workflow | Reworks the items a writer's `/adjust` comment names on a review issue with the platform agent. |
| [`social-content-publish.yml`](docs/workflows/social-content.md#publish) | Reusable workflow | Deterministic publishing of an approved batch: `/aprove` schedules Facebook and YouTube natively; scheduled runs publish Instagram, LinkedIn, X, and Threads items, confirm that scheduled items went live, or hand manual-mode items to Slack. Optional Slack notifications. |
| [`nfse-watch.yml`](docs/workflows/nfse-watch.md) | Reusable workflow | Watches every official NFS-e Nacional (SEFIN/CGNFS-e) page on gov.br, tracks each change in one issue per official item (never a duplicate), and hands each pending issue to the `nfse-compliance` agent with the caller's milestone policy, labels, owner, merge limit, and rollout strategy. |
| [`ai-harness`](actions/ai-harness/README.md) | Composite action | Installs OpenCode or Claude Code (pinned) and runs one prompt. |
| [`ai-publish`](actions/ai-publish/README.md) | Composite action | Hands an agent that runs without App keys what it cannot read, and publishes what it produced (queued GitHub requests, commits) from a separate job after validating it; the AI workflows run it with `app-role-to-assume`. |
| [`review-parts`](actions/review-parts/README.md) | Composite action | The scripted side of `code-review.yml` with `review-in-parts`: plans the parts, checks their coverage, and decides what may be published. |
| [`ai-task`](actions/ai-task/README.md) | Composite action | Validates an AI delivery task, installs its agents and skills, and runs it with `ai-harness`. |
| [`ai-delivery`](actions/ai-delivery/README.md) | Composite action | Deterministic delivery steps: chain or hand off after a stage, handoff comments, resume, review requests. |
| [`ai-complement`](actions/ai-complement/README.md) | Composite action | Deterministic `/ai-complement` steps: command and permission check, agent prompt, dispatch validation, and the reply. |
| [`social-content`](actions/social-content/README.md) | Composite action | Deterministic social content steps: comment gate, prompt, review issue fallback, publisher runs, state, and reports. |
| [`nfse-watch`](actions/nfse-watch/README.md) | Composite action | Deterministic steps of `nfse-watch.yml`: gov.br crawl, item identity, issue tracking without duplicates, and the agent prompt. |
| [`qa-evidence`](actions/qa-evidence/README.md) | Composite action | Publishes the screenshots and recordings an AI QA run saved as a validated artifact of the run, and links it in a comment on the pull request and on the issues it closes. |
| [`aws-secrets`](actions/aws-secrets/README.md) | Composite action | Assumes an AWS role through GitHub OIDC and exports the listed keys of one Secrets Manager JSON secret, masked, to the next steps; the AI workflows run it when `aws-role-to-assume` and `secrets-id` are set. |
| [`runtime-env`](actions/runtime-env/README.md) | Composite action | Exports a masked dotenv blob of development-only runtime variables (`RUNTIME_ENV`) to the setup command and the agent of a job. |
| [`setup-gh`](actions/setup-gh/README.md) | Composite action | Makes `gh` available on any Linux runner: keeps the installed one, else installs a pinned, checksum-verified release without root. |
| [`branch-update`](actions/branch-update/README.md) | Composite action | Deterministic steps of the Branch Update workflows: inspect the update with git, read the agent verdict, apply it without force (or open a pull request when a repository rule requires one), refuse protected targets, plan a pull request's update, suggest it, read `/branch-update`, and decide whether step 2 runs, for wrappers that load secrets at run time. |
| [`pr-gate`](actions/pr-gate/README.md) | Composite action | Deterministic PR follow-up gates and markers of `pr-fix.yml` and `merge-decision.yml`, for wrappers that load secrets at run time. |
| [`review-scope`](actions/review-scope/README.md) | Composite action | Decides which files of a pull request must be reviewed: lists them from the local diff, excludes lockfiles, binaries, generated files, and already reviewed content with a reason each, and splits the rest into parts. |
| [`terraform-pr`](actions/terraform-pr/README.md) | Composite action | Pull request side of `terraform.yml`: root selection, command gates, redacted comments, and statuses. |
| [`terraform-run`](actions/terraform-run/README.md) | Composite action | Plans, applies a saved plan, or unlocks one root with an S3 backend after assuming an AWS role through OIDC. |
| [`terraform-cloud-wait`](actions/terraform-cloud-wait/README.md) | Composite action | Waits for the HCP Terraform apply of a commit. |
| [`terraform-permissions`](actions/terraform-permissions/README.md) | Composite action | Checks a Cloudflare permission manifest and the real token. |
| [`workflow-permissions`](actions/workflow-permissions/README.md) | Composite action | Fails when a job grants a reusable workflow less than its jobs request, through nested workflows; GitHub would refuse the whole run without a word on the pull request. |
| [`actions-runner`](images/actions-runner/README.md) | Container image | Public self-hosted runner image for ARC scale sets with the common CI tools preinstalled and pinned. |

How the pieces fit: each caller in your repository calls one reusable workflow, which runs the composite actions. Dashed arrows are `workflow_dispatch` events that start the next run.

```mermaid
flowchart LR
  C1["Stage callers<br/>ai-*.yml"] --> W1["ai-task.yml"]
  C2["ai-resume.yml caller"] --> W2["ai-resume.yml"]
  C8["ai-complement.yml caller"] --> W9["ai-complement.yml"]
  C3["pr-feedback.yml caller"] --> W3["pr-feedback-dispatch.yml"]
  C4["pr-fix.yml and<br/>merge-decision.yml callers"] --> W4["pr-fix.yml<br/>merge-decision.yml"]
  C10["quality-failure.yml caller<br/>workflow_run"] --> W12["quality-failure.yml"]
  W12 --> A3
  W12 --> A2
  W12 -. "dispatch pr_number<br/>and instructions" .-> C4
  C5["code-review.yml caller"] --> W6["code-review.yml"]
  C6["branch-sync.yml caller"] --> W7["branch-sync.yml"]
  C7["social content callers"] --> W8["social-content-*.yml"]
  C9["branch-update-command.yml caller<br/>workflow_run and issue_comment"] --> W10["branch-update-suggest.yml<br/>branch-update-command.yml"]
  W10 --> A7["branch-update action"]
  W10 -- "one call per step" --> W11["branch-update.yml"]
  W11 --> A7
  W11 --> A4
  W8 --> A5["social-content action"]
  W8 --> A4
  W1 --> A1["ai-task action"]
  W1 --> A2["ai-delivery action"]
  W2 --> A2
  W9 --> A6["ai-complement action"]
  W9 --> A4
  A6 -. "dispatch requested stage" .-> C1
  W4 --> A2
  W4 --> A3["pr-gate action"]
  W4 --> A4["ai-harness action"]
  W6 --> A4
  A1 --> A4
  A4 --> H["OpenCode or Claude Code<br/>with fbrissi/ai-skills<br/>agents and skills"]
  W3 -. "dispatch pr_number" .-> C4
  A2 -. "dispatch next<br/>or resumed stage" .-> C1
```

## Comment commands

People steer the AI flows by commenting on issues and pull requests. Each command is matched on the first line of a
new comment (`issue_comment` `created`); edited comments and comments written by bots never run a command, so an agent
cannot trigger one. Every command checks the commenter's real permission with
`GET /repos/{owner}/{repo}/collaborators/{user}/permission`: `write`, `maintain`, or `admin` (the API's `role_name`,
else `permission`). The AI callers also prefilter on `OWNER`, `MEMBER`, or `COLLABORATOR`. A rejected command gets a
reply with the reason. [docs/flows.md](docs/flows.md) shows where each command enters the flows.

| Command | Where | Who may run it | What it does | Workflow |
|---|---|---|---|---|
| `/ai-resume` | An issue or pull request with an open handoff (`<!-- ai-resume ... state=open -->`) of the agent App or a `trusted-bots` bot; on a sub-issue, also its parent's open handoff that lists it. | Write, maintain, or admin; not a bot. | Resumes the stage of the newest open handoff (the stage the handoff names, with its issue, branch, or pull request, and the **current** milestone of the issue or pull request), marks the handoff `state=resumed`, resets the milestone's dispatch counters, and replies with the run link. With no open handoff, on an issue it infers the stage from its labels (`status:needs-business-refinement`, `status:needs-technical-refinement`, a blocked status, or a `resume-label-stages` label); when the labels are ambiguous it dispatches nothing and replies asking for a stage. | [`ai-resume.yml`](docs/delivery/pause-resume.md#resume) (`ai-delivery` `resume`) |
| `/ai-resume <stage> [<instructions>]`, more instructions on the next lines | Issue or pull request. Without a handoff of that stage the target is the item itself, so the stage needs what it runs on: `pr-fix`, `merge-decision`, `code-review`, and `qa` a pull request; `technical-refinement` and `readiness-review` an issue or a milestone; `business-refinement` and `orchestrate` a milestone; `issue-resolve` an issue; `implement` only from its handoff (it needs the issue and the branch); `issue-intake` and `dependency-update` anywhere. | Write, maintain, or admin; not a bot. | Runs that stage again (from its newest handoff here when there is one) with `<instructions>` appended to that run's prompt. `pr-fix` also removes `ai:needs-human` and posts `<!-- pr-fix resumed -->`, so the fix rounds start again; `merge-decision` posts `<!-- merge-decision redecide -->`, so the current head is decided again. Stages: `business-refinement`, `technical-refinement`, `readiness-review`, `orchestrate`, `implement`, `pr-fix`, `merge-decision`, `issue-intake`, `issue-resolve`, `dependency-update`, `code-review`, `qa`. Agent and skill names are accepted as aliases (`business-analyst`, `tech-lead`, `readiness-reviewer`, `delivery-orchestration`, `delivery-orchestrator`, `dev`, `quality-cycle`, `task-implementer`, `issue-resolver`, `dependency-updater`, `dependency-updates`); an unknown hyphenated word gets a reply with the valid stages. | [`ai-resume.yml`](docs/delivery/pause-resume.md#resume) (`ai-delivery` `resume`) |
| `/ai-complement <request>` (or `/ai-complemente`), more of the request on the next lines | Issue or pull request; not a pull request from a fork. Commits are pushed only to an open pull request's head branch that is not the default branch (and matches `branch-prefixes` when set), never to `.github/workflows/`. | Write, maintain, or admin; not a bot. | Runs an AI agent on the request in the item's context: comments, issue and pull request edits, and commits pushed fast-forward to the pull request head branch. It may dispatch up to three issue- or pull-request-scoped stages (`dispatch-stages`: `technical-refinement`, `readiness-review`, `issue-resolve`, `pr-fix`, `merge-decision`, `code-review`, `qa`), only for the issue it runs on, the issues its pull request closes, issues the agent created in that run (open, written by the same App after its reply, in the command's milestone), or that pull request; never `implement`, a milestone, or a repository-wide task. | [`ai-complement.yml`](docs/delivery/complement.md) (`ai-complement` action) |
| `/branch-update`, optional instructions for the safety review (and the resolving agent) on the next lines | Open pull request whose head is in the same repository and is not the default branch. Suggested by [`branch-update-suggest.yml`](docs/workflows/branch-update.md#suggestion-and-branch-update-command) when a failed run finds the branches behind. | Write, maintain, or admin; not a bot. | Plans and runs up to two [Branch Update](docs/workflows/branch-update.md) steps, each with an AI safety review and never forced: step 1 brings `main` into the base when the base is a `release/` branch behind it (never the default branch or a `protected-targets` branch); step 2 brings the base into the head when the head is behind or step 1 runs. A step that does not update its branch (conflict, unsafe, undecided, stale, blocked) stops the next; with `resolve-conflicts`, an agent resolves a conflict or unsafe step with a merge commit and a risk rating, and only a risk at or above `resolve-human-min-risk` opens a pull request for a person. Every line after the command, blank lines included, is passed as instructions. When a repository rule requires a pull request for the base, step 1 opens one instead and step 2 waits: comment `/branch-update` again after that pull request is merged. Replies with the steps and the run link, or with why nothing runs (no permission, nothing behind, closed or fork pull request). The first line must be exactly `/branch-update`. | [`branch-update-command.yml`](docs/workflows/branch-update.md#suggestion-and-branch-update-command) (`branch-update` `command`) |
| `/adjust <id>: <request>` (`command` input, default `/adjust`, equal to the profile's `review.commands.adjust`) | Open social content review issue (not a pull request) with the review `label` (default `marketing-content`), the batch header, and the manifest marker; refused once the batch is approved or an item is `scheduled`, `published`, or `unknown`. | Write, maintain, or admin; not a bot. | The platform agent regenerates only the items the `/adjust` comments since the last revision name, bumps the revision, uploads to Drive, and edits the issue. | [`social-content-adjust.yml`](docs/workflows/social-content.md#adjust) |
| `/aprove` (`command` input, default `/aprove`, equal to the profile's `review.commands.approve`) | The same review issue, at the latest revision: the comment must be newer than the last revision comment. | Write, maintain, or admin; not a bot. | Approves the batch: Facebook and YouTube are scheduled natively at once; Instagram, LinkedIn, X, Threads, and platforms in manual mode are recorded as approved and published (or handed to Slack) by the scheduled runs. | [`social-content-publish.yml`](docs/workflows/social-content.md#publish) |
| `/publicar <id>` (`publish-command` input, default `/publicar`, equal to the profile's `review.commands.publish`) | A review issue (open or closed) whose batch is approved at its current revision; the item must exist, not be out yet (published, handed out, or natively scheduled with its time passed), and not be `unknown`. | Write, maintain, or admin; not a bot. | Publishes that item now, outside its date or cadence (an extra publication): on every platform, including X, Threads, and manual mode (handed to the Slack manual channel). The issue comment and the published Slack message mark it as extra. A refused command gets a reply on the issue. | [`social-content-publish.yml`](docs/workflows/social-content.md#publish) |
| `/republicar <id>` (`republish-command` input, default `/republicar`, equal to the profile's `review.commands.republish`); `/republicar <id> retry` after checking that an unconfirmed repetition is not live | The same, for an item already out (`published`, handed out in manual mode, or natively scheduled with its time passed). | Write, maintain, or admin; not a bot. | Publishes the item again as a new post; the original link stays and the repetition is added to the item history. The issue comment and the published Slack message show both links and mark it as repeated; a repetition that got no response is reported as needing a check, and `retry` posts it again. | [`social-content-publish.yml`](docs/workflows/social-content.md#publish) |
| `/recheck` | Open, ready pull request whose head is in the same repository. | Write, maintain, or admin; not a bot. | Brings the required checks of the head to a final state: reruns its cancelled and failed `pull_request` runs (failed jobs only) and a quality run that skipped while the pull request was a draft, and once the quality check passed dispatches the review and QA callers whose check is missing, stuck, or did not pass. Replies with what it did, or with what only a push can fix. The first line must be exactly `/recheck`. | [`pr-recheck.yml`](docs/workflows/pr-recheck.md) (`pr-gate` `recheck`) |
| `/plan [root...]`, `/apply [root...] [--force <reason>]`, `/unlock <root> <lock-id>` | Pull request of a repository that calls `terraform.yml`. | Write, maintain, or admin; not a bot; not a fork pull request. | Plans the named or changed roots; applies the saved plans of the current head (each needs a successful plan status on it, plus `required-approvals` and the head's other checks green), in the root's environment; force-unlocks a state lock. With `apply-approvers` or `apply-without-approval` set, `/apply` and `/unlock` by someone not in `apply-without-approval` need an `apply-approvers` approval of the head by someone else. | [`terraform.yml`](docs/workflows/terraform.md) (`terraform-pr` `context`) |

Examples:

```text
/ai-resume
```

```text
/ai-resume technical-refinement
```

```text
/ai-resume code-review focus on the tenant checks of the new endpoint
and on the migration rollback
```

```text
/ai-complement change the color of the Send button from gray to green
```

```text
/branch-update
keep the lock file of the release; say unsafe if a migration comes in
```

```text
/adjust <item id>: shorter caption, keep the call to action
```

Everything after the stage, on the first line and the next ones, is the instructions; there is no separator. Pull
request reviews and check runs are not commands: they drive [PR Feedback Dispatch](docs/workflows/pr-feedback-dispatch.md) and the
[quality join](docs/workflows/review-and-qa.md) on their own.

## Guides

- [PR feedback loop](docs/workflows/pr-feedback-loop.md): review, fix, and merge a pull request event by event, with [QA in its own job](docs/workflows/review-and-qa.md).
- [AI delivery flow](docs/delivery/README.md): refine, plan, implement, and merge a milestone with AI agents, starting with [setup from zero](docs/delivery/setup.md).
- [Issue intake and resolve](docs/delivery/issue-intake-resolve.md) and [dependency updates](docs/delivery/dependency-updates.md): production errors and bot PRs into issues and fix PRs.
- [Social content](docs/workflows/social-content.md): generate, adjust, and publish content batches.
- [Workflow flows](docs/flows.md) and [model per stage](docs/models.md).

## Reference

- [Configuration](docs/configuration.md): versioning, variables, model per stage, caller permissions, and
  [secrets from AWS Secrets Manager](docs/configuration.md#secrets-from-aws-secrets-manager).
- [Security](docs/security.md): safeguards and what not to do.
- [Documentation index](docs/README.md): every page.

Releases follow [Semantic Versioning](https://semver.org/) from [CHANGELOG.md](CHANGELOG.md). `@v4` follows every compatible release; pin `@v4.0.0` or a commit SHA to freeze it. `@v3` is frozen and gets security fixes only; see the [v4.0.0 migration](CHANGELOG.md#v400).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Licensed under the [MIT License](LICENSE).
