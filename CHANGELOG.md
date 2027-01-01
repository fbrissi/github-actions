# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Release headings use the `## vMAJOR.MINOR.PATCH` form;
merging a pull request that adds one tags the release and moves the major tag.

## v4.1.2

### Fixed

- `code-review.yml`, `qa.yml`, `pr-fix.yml`, `ai-task.yml`, and `ai-complement.yml`: the default of `dependency-cache-files`
  matched no file, because `hashFiles` does not expand braces. The cache key never changed with the lock files, so the agents
  could read outdated dependencies. The default is now one pattern per line. A caller that passes its own braces must do the
  same; the first run after the update misses the old cache.

## v4.1.1

### Fixed

- **`ai-complement.yml`**: with a separate task App (`task-role-to-assume`), the stage runs that the agent requests for the
  issues it just created are dispatched again. The check expected the App that posts the reply as their author and ignored
  every one.
- **`ai-task.yml`**: with a separate task App, the issues that the agent creates, such as those of `issue-intake`, are added
  to the GitHub Project again.
- `ai-complement` and `ai-delivery` actions: optional input `issue-author-login`, the bot that creates the issues. Empty keeps
  the previous check.

## v4.1.0

Weekly social learning: two new reusable workflows read the results of our own posts and watch the competition, and the
generation plans with what they learned. Existing callers need no change.

### Added

- **`social-results.yml`**: collects the metrics of the published posts 7 and 28 days after publication into the social
  memory (Google Drive). It runs no agent, only reads the platforms, and never refreshes or stores a platform token. A
  platform without a credential or scope is skipped and named in the optional Slack summary.
- **`social-competitor-watch.yml`**: runs the competitor watch agent every week and saves the brief, the ranking, and the
  competitor registry in the social memory, with no commit. The agent reads public pages, so its job holds no Drive,
  Slack, or publishing credential: a separate job with a fresh checkout checks three data files and saves them. With AWS,
  the agent needs an environment, role, and secret of its own; see "Trust policies" in
  `docs/workflows/social-content.md` before enabling it.
- Both need `fbrissi/ai-skills` v2.1.0 or newer and `social_memory` in the social profile, and take
  `slack-insights-channel` (or the variable `SLACK_INSIGHTS_CHANNEL`). Run results, then the watch, then the generation.
- **`social-content-generate.yml`**: with `social_memory` in the profile, reads the brief and the learnings before the
  agent and records the new ideas of each batch after it. Neither can fail the generation.
- **`social-content-generate.yml`**: with an approval channel and `SLACK_BOT_TOKEN`, a platform job that fails, reaches its
  time limit, or opens no review issue posts one Slack message with the platform, the week, a short classified reason, and
  the run link. A notice that cannot be sent never changes the result of the job.
- `social-content` action: commands `notify-failure`, `memory-pull`, `memory-experiments`, `watch-pull`, `watch-collect`,
  `watch-restore`, `memory-write`, `results-collect`, and `notify-weekly`; `ai-harness`: output `failure` (`timeout`,
  `plan-limit`, or `error`) of a failed run.

### Changed

- **`social-content-generate.yml`** reads the optional `copy-guard.json` of a batch: `failed`, `correcting`, or a guard that
  could not run fails the job and opens no review issue. The Slack review message says how many items the copy guard left
  out. A batch already in review is never failed by a later report.
- **`social-content-generate.yml`** and **`social-content-adjust.yml`** no longer use the Actions cache for the media tools:
  every workflow on the branch shares it, and one of them now runs an agent that reads public pages. Each run downloads
  Playwright, the Piper voice, and Remotion again, which takes some minutes.

### Fixed

- **`social-content-generate.yml`** and **`social-content-adjust.yml`**: with a GitHub App, the steps after the agent use an
  App token created after it. The first one expires after one hour, so a longer run could end in a 401 with no review
  issue. Runs without an App keep using `GITHUB_TOKEN`.

## v4.0.0

**Breaking: PR Fix callers must grant `actions: read`, Terraform callers `actions: read` and `checks: read`, and PR
Feedback Dispatch callers `pull-requests: write`; the gates decide by the recorded review verdict, reviews run in parts, a single AWS role is refused, the deprecated inputs are gone, and the internal references moved to `@v4` and to
`fbrissi/ai-skills` `v2`.** Nothing changes for a caller that stays on `@v3`, which is frozen and gets security fixes
only.

### Breaking

- **`pr-fix.yml` requests `actions: read` in its gate.** A caller job that does not grant it fails to start, with no job
  and no comment. Before, a missing permission made the gate treat a clean head as not clean.
- **The review verdict decides, not the stars.** The code review ends with `review-verdict: approve`, `changes`, or
  `partial`; the workflow records it with the reviewed commit, and the quality join, PR Fix, Merge Decision, and PR
  Recheck read only that. A partial or missing verdict goes to a person. An approval by a person with write access, on
  the same commit and after the review, overrides the verdict and bot comments, but never a request for changes, failed
  QA, a red or pending check, an open thread, or a hold. After a change of the base branch, the verdict no
  longer counts, nor does an approval in its place, until a new review. See
  [Review verdict](docs/workflows/review-verdict.md).
- **The merge decision waits for QA** when no `AI QA` check has reported on the commit; before, a missing check counted as
  no QA. A repository without a QA workflow sets `qa-check-name: ""`. The input of `pr-fix.yml` now defaults to `AI QA`
  instead of empty, so its passes also fix failed QA.
- **A fix pass that pushes nothing** reaches the merge decision only when its report marks every finding as fixed, or
  refused with a reason. A custom prompt or skill must print the `pr-fix-findings:` lines.
- **`code-review.yml` reviews in parts by default** (`review-in-parts: true`). A script decides which files must be
  reviewed; up to 3000 lines and 100 files go to one agent, and above that they are split, with one agent per part. A
  script checks that every file was covered, one second pass reads what is missing, and one review is published. Files
  still missing end in a comment, never an approval, and so do files no agent can read in full (binary content, a very
  long line, more than 1 MiB of changes) until the [scope
  configuration](actions/review-scope/README.md#files-that-cannot-be-read-in-full) of the base branch excludes them. A
  dense file counts one line for every 100 bytes, and an approval cannot pass over a confirmed critical or high finding
  without a reason. The next push leaves out files unchanged since the last complete review, and a release pull request
  leaves out files already approved in their source pull request. It refuses a custom `prompt` and ignores
  `opencode-command` and `opencode-plugins`; `review-in-parts: false` keeps the single review. New inputs
  `max-parallel-parts` and `part-timeout-minutes`. See [Review in parts](docs/workflows/code-review.md#review-in-parts).
- **The agents of `code-review.yml` load no configuration from the pull request:** settings, hooks, plugins, skills,
  agents, commands, and guides of the checkout are off, also with `review-in-parts: false`. They read `AGENTS.md` and
  `CLAUDE.md` as data. A review that used a project skill or command sets `review-skill-source: base` or
  `opencode-plugins`.
- **Skills come from `fbrissi/ai-skills` `v2` by default** (`ai-skills-ref`, `skills-ref`), which prints the lines above.
- **A single AWS role is refused.** `aws-role-to-assume` without `app-role-to-assume` fails the first job of
  `ai-complement.yml`, `ai-task.yml`, `branch-update.yml`, `branch-update-command.yml`, `code-review.yml`,
  `merge-decision.yml`, `pr-fix.yml`, `qa.yml`, `social-content-generate.yml`, and `social-content-adjust.yml`, before
  any key, checkout, or agent. They never read a GitHub App key from `secrets-id`. The two modes left are GitHub secrets
  only and AWS with split roles. Workflows without an agent, `social-content-publish.yml` included, keep one role.
- **With AWS secrets, `task-role-to-assume` is required** in `ai-task.yml`, `ai-complement.yml`, and `nfse-watch.yml`.
  With GitHub secrets only, `AGENT_APP_PRIVATE_KEY` still works, now without a warning.
- **`terraform.yml` and the `terraform-pr` action refuse `/apply` while another check of the head is not green**
  (`require-green-checks` is `true` by default). Their own checks never count; `ignored-checks` leaves out others.
- **`terraform.yml` requests `actions: read` and `checks: read`.** A caller job that does not grant them fails to start. Before, the gate could
  not see the check runs of a private repository and applied over red ones, with only a note in the reply. A token that
  cannot read them is now refused. Only the newest run of each job counts, so a cancelled run that a newer one replaced
  no longer blocks `/apply`.
- **`pr-feedback-dispatch.yml` requests `pull-requests: write`,** to comment when the dispatch fails. A caller job that
  grants only `read` fails to start.
- **Removed inputs and outputs:** `prompt-append` (`pr-fix.yml`, `merge-decision.yml`), `context` (`ai-task.yml` and the
  `ai-task` action), `agent-app-id` with the `AGENT_APP_ID` variable (`code-review.yml`), and the `attached` output of
  the `qa-evidence` action. A caller that still passes a removed workflow input fails to start.

### Added

- **`/apply [root...] --force <reason>` in `terraform.yml`:** for emergencies, repository admins listed in the
  `TF_APPLY_FORCE_USERS` variable (or the `apply-force-users` input) skip the checks gate, and only that gate. The reply
  records who, why, and which checks. An empty list, the default, turns it off. See [Forced apply](docs/workflows/terraform.md#forced-apply).
- **Handoff when a gate, join, feedback dispatch, or the dispatch after a fix pass fails:** the pull request gets a comment that says why and how to resume, instead of
  stopping in silence.
- `merge-decision.yml` and `pr-fix.yml`: optional `review-check-name` and `review-workflow`, and `qa-check-name` in
  `merge-decision.yml`, for callers with other names or without an AI review or QA.
- `pr-fix.yml`: optional `ignore-authors`, with the logins of the PR Feedback Dispatch caller, so its gate reads the same
  comments as the others.
- **Dependency sources for the reviewer in `code-review.yml`:** `install-policy: optional` reviews even when
  `install-command` fails or times out (`install-timeout-minutes`), tells the agent which sources are unavailable, and
  never installs the dependencies of a pull request from a fork. `dependency-source-paths` names the directories to
  read, in any language. The default policy, `required`, still fails the review when the install fails.
- **`review-scope` and `review-parts` actions:** the scripts behind `review-in-parts`. `review-scope` lists the files to
  review from the local git diff, and excludes lockfiles, binaries, generated files, and already reviewed content with a
  reason each.
- **`workflow-permissions` action:** fails in CI when a job grants a reusable workflow less than its jobs request,
  through nested workflows, before GitHub refuses the run. Quality Checks runs it here.
- **`ai-harness`:** optional `opened-files` input, which lists the repository files the agent opened with its read tool,
  and `project-settings: false`, which keeps the harness from loading the configuration in the checkout.

### Changed

- Dependabot no longer proposes a new major of this repository to itself.
- Contract tests freeze the hidden comment markers that count fix rounds, merge decisions, and quality joins.

### Fixed

- `code-review.yml`: the publish job can resolve the threads of fixed findings. Its token could not, so a review was
  published and its check still failed with `Resource not accessible by integration`. The token of the agent stays
  read-only for contents.

### Security

- `code-review.yml` loads the review App key and token after `install-command`, so an install script can no longer read
  them from the runner's step files. A missing App key is now reported after the install instead of before it. An
  install of a fork's dependencies with the default policy gets a warning.

### Migrating from v3

1. Add `actions: read` to the `permissions` of the caller job of `pr-fix.yml`, and change `pull-requests` to `write` in
   the one of `pr-feedback-dispatch.yml`. It can be merged while still on v3.
2. Change every `fbrissi/github-actions/...@v3` reference to `@v4` (or pin `@v4.0.0`) in one commit, and remove any
   `ai-skills-ref` or `skills-ref` pinned to `v1`.
3. Code Review with a custom `prompt` or its own `opencode-command`: set `review-in-parts: false`.
4. A code review caller not named `code-review.yml` sets `review-workflow`; a repository without an AI review sets
   `review-check-name: ""`. The code review caller must start with `workflow_dispatch` on the default branch: a review
   started by another event, such as `pull_request`, always goes to a person. A repository where no workflow reports an
   `AI QA` check (`qa.yml`) sets `qa-check-name: ""` in the callers of `merge-decision.yml` and `pr-fix.yml`, or no pull
   request is decided; one whose QA has another `check-name` sets that name there.
5. With AWS secrets and one role: move the GitHub App keys to their own secret, and set `app-role-to-assume` and
   `app-secrets-id`; for `ai-task.yml`, `ai-complement.yml`, and `nfse-watch.yml`, also `task-role-to-assume` and
   `task-secrets-id`. See
   [Keep the App keys away from the agent](docs/configuration.md#keep-the-app-keys-away-from-the-agent-app-role-to-assume).
   It can be done while still on v3.
6. Replace `prompt-append` and `context` with `instructions`, `agent-app-id` and `AGENT_APP_ID` with `agent-client-id` or
   the `AGENT_APP_CLIENT_ID` variable, and `attached` with `count`.
7. Terraform: add `actions: read` and `checks: read` to the `permissions` of the caller job (it can be merged while still on v3), and list in the
   `TF_APPLY_FORCE_USERS` variable the admins who can bypass the merge rules. Add to `ignored-checks` every check that waits for the apply, or set `require-green-checks: "false"`.
8. Review the open pull requests again: a review made on v3 has no verdict, so a person would have to decide.

To go back, return the references to `@v3`. The extra permission has no effect there.

## v3.14.0

### Added

- **Approver gate for `/apply` and `/unlock` in `terraform.yml`:** new inputs `apply-approvers` and
  `apply-without-approval` (on the workflow and on `terraform-pr` `context`), lists of GitHub logins. A commenter in
  `apply-without-approval` runs the command directly; anyone else needs the latest review of a login in
  `apply-approvers`, other than the commenter and with write access, to approve the current head commit, otherwise the
  command is refused with a reply naming the approvers. Approvals of older commits, bots, and unlisted people never
  count. Both empty (the default) keep the current behavior; `required-approvals` still applies. See
  [Approver gate](docs/workflows/terraform.md#approver-gate).

## v3.13.0

### Added

- **Terraform apply fallback runner:** `terraform.yml` gains `apply-fallback-runs-on` and `apply-fallback-pattern`.
  `apply-check` reads each root's saved plan and, when it changes a resource whose address matches the pattern, that
  root's apply runs on the fallback runner (for example `ubuntu-latest`) instead of `runs-on`. This lets plans and
  applies run on a self-hosted runner inside the cluster they manage, without an apply replacing the nodes, the cluster
  or the runner controller under its own job. Off by default.

## v3.12.0

### Added

- **`nfse-watch.yml` and the `nfse-watch` action:** a generic watcher of every official NFS-e Nacional (SEFIN/CGNFS-e)
  page on gov.br (technical documentation and its subpages, the cronograma of any technical note, the APIs page, NFS-e
  Via documentation, CGNFS-e regulations, and news). It reads the pages' Plone `++api++` JSON (folder items, HTML and
  slate blocks, tables), so a new note, version, annex, XSD package, schedule row, or page is found without a list of
  notes. Each official item (a technical note with its files, an XSD package per environment, a schedule row by note
  and release, ...) is tracked in one issue identified by a hidden marker: an open issue is updated, a closed one gets
  one linked follow-up with only the delta, the same bytes under another URL and cosmetic republications open no
  work, removals are noted and never close anything, and each unreadable page has one failure issue that closes when
  the page is read again. The state lives in an issue, never in the caller's repository. Pending issues go to the
  `nfse-compliance` agent with the caller's milestone policy, labels, owner, delivery label, merge limit, and rollout
  strategy.

## v3.11.2

### Changed

- **This repository's own AI runs read their credentials from AWS Secrets Manager:** `ai-dependency-update.yml` and
  `pr-code-review.yml` pass the split-mode inputs (`AI_MODELS_*`, `AI_APPS_*`, `AI_TASK_*` variables) to the local
  `ai-task.yml` and `code-review.yml` instead of the repository secrets `AGENT_APP_PRIVATE_KEY`, `OPEN_AI_TOKEN`,
  `ANTHROPIC_API_KEY`, and `CLAUDE_CODE_OAUTH_TOKEN`. The reusable workflows' inputs and secrets are unchanged.

## v3.11.1

### Fixed

- **AI publish keeps a review whose inline comment is outside the diff:** before sending a review, `ai-publish` reads
  the pull request's files and moves every inline comment whose file, line, or range is not in the diff into the review
  body (`` `path:line`: comment ``), instead of letting GitHub refuse the whole review with 422 and failing the Code
  Review publish job (for example a comment on line 137 of an 88-line workflow).

## v3.11.0

### Added

- **Runner per stage:** every AI stage workflow now reads its own runner variable, `CI_RUNNER_<STAGE>`, before
  `CI_RUNNER`, with the same suffixes as the model variables: `CI_RUNNER_QA`, `CI_RUNNER_CODE_REVIEW`,
  `CI_RUNNER_PR_FIX`, `CI_RUNNER_MERGE_DECISION`, `CI_RUNNER_COMPLEMENT`, `CI_RUNNER_BRANCH_UPDATE`,
  `CI_RUNNER_SOCIAL_CONTENT_GENERATE`, `CI_RUNNER_SOCIAL_CONTENT_ADJUST`, and, in `ai-task.yml`, `CI_RUNNER_<TASK>`
  (for example `CI_RUNNER_IMPLEMENT`) for the task and follow-up jobs. A heavy stage such as QA can run on a larger
  runner without moving every other job. The `runs-on` input still wins; an unset stage variable changes nothing. See
  [Runner per stage](docs/configuration.md#runner-per-stage).
## v3.10.2

### Fixed

- **pr-fix:** Past `max-rounds`, `fix-gate` no longer fails when its token cannot list the Actions runs of the head
  (`403 Resource not accessible by integration`; the gate job has no `actions: read`). The head is then not treated as
  clean, so the round limit decides: an extra round or an escalation with its handoff, instead of a failed job that
  left the pull request with no fix, no merge decision, and no human notified.

## v3.10.1

### Changed

- **actions-runner image:** The runner base moves to `ghcr.io/actions/actions-runner:2.339.1`, so the published tag is
  `ghcr.io/fbrissi/actions-runner:2.339.1`. Node.js LTS 26.15.1, AWS CLI 2.44.2, yq 4.55.1, GitHub CLI 2.108.0, and
  Kool 3.11.0, each with its SHA-256 per architecture from the vendor's published checksums (the AWS CLI ones from the
  PGP-verified downloads); the Docker Compose plugin stays at 5.8.1, its latest release. Pin the new digest from the
  **Actions Runner Image** run summary.

## v3.10.0

### Added

- **social-content-generate, social-content-adjust, social-content-publish:** New optional `repo-secrets-id` input, a
  second Secrets Manager JSON secret with the keys of one repository (`GOOGLE_DRIVE_CLIENT_ID`,
  `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REFRESH_TOKEN`, `GOOGLE_API_KEY`, `AZURE_SPEECH_KEY`, `SLACK_BOT_TOKEN`),
  read with the same `aws-role-to-assume` right after the same keys of `secrets-id`: a key in either secret works, the
  repository one wins, and a GitHub secret still wins over both. The model tokens stay in `secrets-id`. Each step still
  loads only the keys it uses and clears them after. The role needs `secretsmanager:GetSecretValue` on it too.
- **social-content-publish:** New optional `app-role-to-assume`, `app-secrets-id`, and `app-secrets-map` inputs: with
  them, `AGENT_APP_PRIVATE_KEY` and `SECRETS_APP_PRIVATE_KEY` come from `app-secrets-id` through the App role, never
  from `secrets-id`. Both roles are assumed in the publish job, which runs in `environment` (it runs no agent).
- **social-content-publish:** New optional `x-token-secret-id` and `threads-token-secret-id` inputs: the rotating
  `X_REFRESH_TOKEN` or `THREADS_ACCESS_TOKEN` lives in its own Secrets Manager secret, read and written with
  `aws-role-to-assume`. The token is read from it (over `secrets-id` and the GitHub secret, since that is where the
  rotated value goes; a missing key falls back to them once, so a migration needs no manual copy), the rotated or
  refreshed token is saved with `put-secret-value` (masked, through private temporary files, other keys kept) instead
  of a GitHub secret through the secrets App, which that platform then no longer needs, and the Threads token age comes
  from the secret's `LastChangedDate`. X still saves after a failed publisher and keeps its concurrency group; Threads
  keeps the 24-hour rule. The role needs `secretsmanager:GetSecretValue` and `secretsmanager:PutSecretValue` on each,
  and `secretsmanager:DescribeSecret` on the Threads one. See
  [Tokens in AWS](docs/workflows/social-content.md#tokens-in-aws).
- **social-content action:** New optional `aws-secret-id`, `aws-role-to-assume`, and `aws-region` inputs for
  `rotate-secret` (save to a Secrets Manager key) and `secret-age` (read the secret's `LastChangedDate`).

Empty inputs change nothing. Generate and Adjust keep opening and updating the review issue with `GITHUB_TOKEN` when
`app-role-to-assume` is set: their agent writes to the issue itself, so it cannot use an App token minted outside its
job.

## v3.9.0

### Added

- **ai-task, pr-fix, qa:** New optional `repo-secrets-id` and `runtime-env-keys` inputs, for credentials of one
  repository that must not go into the organization-wide `secrets-id`. `repo-secrets-id` is a second Secrets Manager
  JSON secret, read in the agent's job with the same `aws-role-to-assume`; the job exports from it only
  `SENTRY_AUTH_TOKEN` (ai-task issue tasks, over `secrets-id`) and the `runtime-env-keys`, composed into the runtime
  environment (`KEY=value` lines) and used exactly where the `RUNTIME_ENV` secret is: masked, reserved names refused,
  never for `install-command` or `dependency-update`, cleared after use. Gate the keys in the caller with an expression
  that yields `''`. A GitHub secret of the same name still wins (a non-empty `RUNTIME_ENV` replaces the keys). With
  `repo-secrets-id` set, `secrets-id` is no longer read for `RUNTIME_ENV`. Empty inputs change nothing. The role needs
  `secretsmanager:GetSecretValue` on the repository secret too. See
  [Repository secrets](docs/configuration.md#repository-secrets-repo-secrets-id-runtime-env-keys).
- **aws-secrets:** New optional `dotenv` input: export the keys as `KEY='value'` lines of one variable (a dotenv blob
  for `runtime-env`) instead of one variable per key; an empty key list then exports nothing. `keys` now also accepts
  spaces as separators.

## v3.8.0

### Added

- **branch-sync:** New optional `environment` input, the GitHub environment of the sync job. With
  `environment: ai-publish` (or your `publish-environment`), the job's OIDC `sub` is the one the apps role trusts, so
  `aws-role-to-assume` and `secrets-id` can point at the apps role and secret and the caller no longer needs the
  `AGENT_APP_PRIVATE_KEY` GitHub secret, like `ai-resume`, `branch-update-suggest`, and `quality-failure`. A GitHub
  secret, when passed, still wins. Empty keeps the job without an environment, as before. See
  [Branch Sync](docs/workflows/branch-sync.md).

## v3.7.0

### Added

- **pr-recheck:** New reusable workflow `pr-recheck.yml` and `pr-gate` command `recheck`, run by a `/recheck` comment,
  a schedule, or a dispatch. They bring every required check of a same-repository pull request head to a final state
  without an admin bypass. They rerun the newest cancelled `pull_request` run of each workflow on the head, and rerun
  a quality run that skipped while the pull request was a draft, once. After the quality check passes, they dispatch
  the review and QA callers whose required check is missing, stuck `in_progress` behind a finished run, or ended
  without a verdict. They name what only a push can fix: a required check added after the last push, or a head with
  no run at all. `/recheck` also retries failed runs (failed jobs) and failed checks, and replies with what it did.
  Reruns and dispatches are capped per head by `max-attempts`; each dispatch is recorded in a bot comment.
  This repository runs it from `recheck.yml`.
- **pr-gate:** New command `pr-ready` outputs whether the pull request is a draft *now*. A rerun keeps the payload of
  its first attempt, so a quality workflow that gates its jobs on `github.event.pull_request.draft` never runs them on
  a rerun of a draft-time run; gating on `pr-ready` does. GitHub can start one run with the draft payload for a draft
  push and a `ready_for_review` seconds later, with no run for the second event. That run skips the quality job,
  which counts as passing, and never dispatches the review and QA. See
  [PR Recheck](docs/workflows/pr-recheck.md#gate-on-the-live-draft-state).

## v3.6.0

### Changed

- **terraform:** Terraform runs without `-no-color`, so the job log shows the plan, check, and apply output with the
  same colors as a terminal; the comment text still has no ANSI codes (they are stripped before the comment, and the
  `diff` fence keeps coloring the change markers). Plan and apply comments link to the colored output in the run log.

## v3.5.1

### Fixed

- **terraform:** plan comments no longer color `terraform init` lines such as "- Reusing version ..." as removals: only
  Terraform's indented `+`, `-`, and `~` markers (and `-/+`, `+/-` at column 0) are moved to column 0; any other line
  that starts with a diff marker character is shifted one column so it stays uncolored.

## v3.5.0

### Added

- **terraform:** a `terraform` merge-gate commit status on every same-repository pull request head, so a pull request
  merges only after its Terraform changes are applied: `success` "No Terraform root changed" when no root changed,
  `pending` "Planning" while plans run, then (new `Terraform / gate plan` job) `failure` "Plan failed: <roots>",
  `success` "No changes", or `pending` "Apply required: comment /apply"; after `/apply` (new `Terraform / gate apply`
  job) `success` "Applied: <roots>" once every root with changes is applied after its latest plan, `failure` "Apply
  failed: <roots>", or `pending` with the roots left. A new push starts over. The per-root `terraform/plan/<root>` and
  `terraform/apply/<root>` statuses are unchanged. New `gate` command of `terraform-pr` computes it from the head's
  statuses. See [Merge gate](docs/workflows/terraform.md#merge-gate).
- **terraform:** `/apply` waits for the other checks of the head: it is refused, with the names (up to ten), while a
  check run is queued, in progress, or concluded `failure`, `timed_out`, `cancelled`, `action_required`,
  `startup_failure`, or `stale`, or while a commit status is `pending`, `failure`, or `error`. This workflow's own
  checks and statuses never count. Opt-in: new input `require-green-checks: "true"` (default `"false"` in v3, so
  callers keep the v3.4.0 behavior until they turn it on; it becomes the default in the next major), and
  `ignored-checks` (regular expressions of check run names and status contexts to skip). Without read access to
  check runs (private repositories; the workflow does not ask for `checks: read`), only statuses are checked and the
  reply says so. `/plan` and `/unlock` are not gated. See [Checks gate](docs/workflows/terraform.md#checks-gate).

### Changed

- **terraform:** plan and "Plan to apply" comments show the output in a `diff` fence with Terraform's change markers
  moved to column 0 (`~`, `-/+`, and `+/-` as `!`), so GitHub colors additions, deletions, and changes. Apply and
  unlock output stays `text`. Redaction still runs first and the fence still cannot be closed by the output.

### Migrating

No caller change is needed: permissions are the same. To block merges until applied, require the `terraform` status
in the branch ruleset (fork pull requests never get it). Set `require-green-checks: "true"` to make
`/apply` wait for green checks, and list checks that must not block it in `ignored-checks`.

## v3.4.0

### Security

- **A task App for the agents that write, with its key only in AWS.** In v3.3.0 the `ai-task` and `ai-complement`
  agents, which create issues, branches, and pull requests as they work, still minted their App token from the
  `AGENT_APP_PRIVATE_KEY` GitHub secret. New inputs `task-role-to-assume`, `task-secrets-id`, `task-secrets-map`,
  `task-environment` (default `ai-task`), and `task-client-id` (default the `TASK_APP_CLIENT_ID` variable). With
  `task-role-to-assume`, the agent's job runs in `task-environment`, loads `TASK_APP_PRIVATE_KEY` from a secret that
  holds only that key for the settings check and the token step and clears it right after, loads the model tokens from
  `secrets-id` as before, and never reads `app-secrets-id`. It fails before any key or agent when `task-environment` is
  empty or equals `publish-environment` (case-insensitive). The other jobs of these workflows keep the apps role.
- The task token never asks for `actions` write or `workflows`: give the task App `contents`, `issues`,
  `pull-requests`, and `issue-fields` write, `actions` and `checks` read, and organization `projects` write only, so an
  agent misled by what it read cannot merge, change workflows, or dispatch runs. `app-token-permission-workflows` does
  not reach the agent. The `ai-complement` agent keeps `actions` and `checks` read for the CI runs, logs, and checks of
  the pull request, and `orchestrate` reads runs and checks with them.
- **Dispatch requests instead of dispatches.** With `task-role-to-assume`, the `orchestrate` agent no longer dispatches
  the implement runs: it writes them to a request file (`{"version":1,"dispatches":[{"workflow","ref","inputs":{"issue",
  "branch","base_branch","requested_by"}}]}`), the task job uploads it as an artifact, and the follow-up job, which runs
  in `publish-environment` with the publisher App's `actions` write and never runs the agent or pull request code,
  checks every request with deterministic code before it dispatches it (new `dispatch-requests` command of
  `ai-delivery`). It dispatches nothing when the task job did not succeed; rejects the whole file when it is over 64 KiB,
  not the schema, or has more than 20 requests; and rejects a request whose workflow is not the implement workflow
  (`implement-workflow`, the profile, then `ai-implement.yml`), whose `ref` is not the default branch, that has other
  keys or inputs, whose `branch` and `base_branch` do not follow the profile's feature and release branch templates
  (default `feature/`, naming the issue, and `release/`, the same milestone branch for every request) or do not exist,
  whose issue is not an open `status:in-progress` issue of the milestone, that repeats an issue, that exceeds the
  `max-parallel` slots, or whose issue already had `max-auto-dispatches` implement runs from requests (then it hands
  implement off). Rejected requests are listed in the job summary by position, never with their raw values, their
  issues go back to `status:ready`, and the step fails so the run shows it; the file never reaches a shell. A re-run of
  the follow-up never dispatches the same file twice. Without `task-role-to-assume`, `orchestrate` keeps dispatching
  itself as before. New `ai-task` action input `dispatch-mode` (`dispatch` or `request`) and output
  `dispatch-request-file`; new `ai-delivery` inputs `request-file`, `request-id`, `implement-workflow`, and
  `max-parallel`.
- **Deprecated:** an agent token from the `AGENT_APP_PRIVATE_KEY` GitHub secret (no `task-role-to-assume`) keeps
  working and prints a warning.

### Changed

- **Docs:** [Dispatch requests](actions/ai-delivery/README.md#dispatch-requests) documents the request schema and the
  checks; [GitHub App](docs/delivery/github-app.md#task-mode-dispatch-requests) the trust boundary between the task
  App, which only requests, and the publisher App, which dispatches.
- **Docs:** [GitHub App](docs/delivery/github-app.md#one-app-per-role) describes one App per role (reviewer, publisher,
  task, branch updater, secrets) with their minimal permissions and the three secrets per organization (models, apps,
  task); [configuration](docs/configuration.md#task-app-for-the-agents-that-write-task-role-to-assume) the inputs and
  the trust of each role.

### Migrating

1. Create a task GitHub App per organization with only `contents`, `issues`, `pull-requests`, and `issue-fields`
   write, `actions` and `checks` read (and organization `projects` write if you use projects), install it, and set its
   client ID in the `TASK_APP_CLIENT_ID` variable (or `task-client-id`). Keep `actions` write on the publisher App
   (`agent-client-id`): the follow-up job dispatches the implement runs that `orchestrate` requests.
2. Store its private key as `TASK_APP_PRIVATE_KEY` in a new secret that holds nothing else.
3. Create a task role that reads only that secret and trusts only `repo:<owner>/<repo>:environment:ai-task` (or its
   immutable-ID form); add `environment:ai-task` to the models role's trust.
4. Create the `ai-task` environment (default branch only, no reviewers), and add to the `ai-task` and `ai-complement`
   callers `task-role-to-assume: ${{ vars.<TASK_ROLE_VARIABLE> }}` and `task-secrets-id: ${{ vars.<TASK_SECRET_VARIABLE> }}`.
5. Remove the `AGENT_APP_PRIVATE_KEY` GitHub secret once no caller uses it.

## v3.3.0

### Security

- **GitHub App private keys were readable by the agent and pull request code with AWS secrets (since v3.0.0).** A job
  with `id-token: write` gives every step the OIDC token request variables, so in a job that loads keys from AWS any
  code can mint the job's OIDC token, assume `aws-role-to-assume`, and read the **whole** `secrets-id` secret. The jobs
  that run the agent also check out and run untrusted code (the pull request's dependencies through `install-command`,
  `setup-command`, the code under test) and an agent with permission prompts off that reads pull request and issue
  text (prompt injection). With one secret for everything, that included the GitHub App private keys, which are
  long-lived and valid on every repository the App is installed on. With GitHub secrets (v2 style) the key only ever
  reached the token step, so this was a v3 regression. Affected: `code-review`, `pr-fix`, `qa`, `merge-decision`,
  `branch-update` (conflict resolution), `branch-update-command`, `ai-task`, `ai-complement`,
  `social-content-generate`, and `social-content-adjust` called with `aws-role-to-assume` and a secret that holds App
  keys. Callers that pass the App keys as GitHub secrets only, or use no AWS secrets, were not affected.
- **New `app-role-to-assume`, `app-secrets-id`, `app-secrets-map`, and `publish-environment` (default `ai-publish`)
  inputs** split the keys by job. `aws-role-to-assume` and `secrets-id` become the models role and secret, read by the
  jobs that run the agent (their model and API tokens are an accepted risk). The App keys go to `app-secrets-id`, read
  with `app-role-to-assume` only by jobs in `publish-environment`, which never check out or run the pull request or
  the agent; the role tells them apart by the environment in the OIDC `sub`, which code in the agent's job cannot
  change. That trust is the boundary: the apps role must trust only `environment:<publish-environment>`, never
  `ref:refs/heads/<branch>`, `pull_request`, or an agent environment. With `app-role-to-assume`:
  - Every job that runs the agent or reads App keys fails first when `publish-environment` is empty or equals
    `environment` (case-insensitive), and a publish job never falls back to `environment`.
  - The agent's job loads no App key and gets no App token: it reads with `GITHUB_TOKEN` (read scopes within what
    callers already grant) and queues its GitHub changes with `ai-outbox`; code changes stay local commits.
  - New publish jobs validate and publish what the agent produced: `code-review` `publish-review`, `merge-decision`
    `publish-decision`, `pr-fix` `prepare` and `fix-publish`, `qa` `prepare-qa`, and `branch-update`
    `resolve-publish`. A queued request the workflow does not allow, a review not on the reviewed head, a merge not on
    the decided head (or without `auto-merge`), a commit that changes `.github/workflows/**` or does not build on the
    head the agent started from, a pull request head that moved, an edit of a comment that is not the App's own on
    the pull request, a GraphQL request that is not one of the fixed documents (`ai-outbox resolve-thread` and
    `reply-thread`) or names a review thread of another pull request, or a link or special file in the artifact:
    nothing is published.
  - The existing trusted jobs that use App keys (gates, finish, follow-up, handoff, push, apply) run in
    `publish-environment` and read the App keys secret.
  - `ai-task` and `ai-complement` agents write to GitHub while they work, which a later job cannot replay: their agent
    jobs never read App keys from AWS, and take `AGENT_APP_PRIVATE_KEY` only as a GitHub secret (reaching only the
    token step, as in v2). `social-content-generate` and `social-content-adjust` take only `app-role-to-assume`: their
    agent job then never loads an App key from AWS and opens the review issue with `GITHUB_TOKEN`.
- **Deprecated: `aws-role-to-assume` without `app-role-to-assume`** where the agent's job can load an App key. It keeps
  working as in v3.2.0, but the job prints a warning; it will be removed in the next major release.
- **Defense in depth only:** the install and setup commands and the agent run without `ACTIONS_ID_TOKEN_REQUEST_URL`
  and `ACTIONS_ID_TOKEN_REQUEST_TOKEN`. That is not a boundary (a child process can read its parent's environment
  through `/proc`, and hosted runners allow `sudo`); the boundary is the trust of the apps role.
- **ai-harness:** the OpenCode session (the full transcript, including what the agent read) is no longer printed to the
  job log, which is public on a public repository. New `export-session` input (default `false`) turns it back on.
- **ai-complement:** the push job pushes from a bare repository instead of a checkout of the pull request branch.

### Added

- **ai-publish:** new composite action. `prepare` bundles branches (from a bare fetch), closing issues, and failed
  check logs for an agent whose token cannot read them; `checkout` checks the bundle out; `collect` uploads the
  agent's queued requests, commits, and output; `publish` validates them against an `allow` list and publishes them
  with a GitHub App token. See [ai-publish](actions/ai-publish/README.md).
- **ai-harness:** new `github-outbox` input: the agent gets the `ai-outbox` command and is told GitHub is read-only.
- **branch-update:** new `agent-repository` input of `resolve-push`, a repository whose `HEAD` is the agent's merge
  commit.

### Migrating to the split (recommended for every caller that uses AWS secrets)

1. Create a second Secrets Manager secret, the apps secret, and move the GitHub App private keys
   (`AGENT_APP_PRIVATE_KEY`, `APPLY_APP_PRIVATE_KEY`, `SECRETS_APP_PRIVATE_KEY`, ...) into it; keep the model and API
   tokens in `secrets-id`. Remove the App keys from `secrets-id`.
2. Create a second IAM role, the apps role, that can read only the apps secret and whose trust allows only
   `repo:<owner>/<repo>:environment:ai-publish` (or your `publish-environment`). Keep the existing role for the
   models secret and make sure it trusts only the agent environments and cannot read the apps secret.
3. Create the `ai-publish` environment in each calling repository: a deployment branch rule for the branch the
   callers run on (the default branch), no required reviewers, no wait timer.
4. Add to each caller of `code-review`, `pr-fix`, `qa`, `merge-decision`, `branch-update`, `branch-update-command`,
   `ai-task`, and `ai-complement`:

   ```yaml
   with:
     app-role-to-assume: ${{ vars.AI_APPS_ROLE_ARN }}
     app-secrets-id: ${{ vars.AI_APPS_SECRET_ID }}
     # app-secrets-map: |            # when the apps secret names keys differently
     #   AGENT_APP_PRIVATE_KEY=<KEY>
     # publish-environment: ai-publish
   ```

   and `app-role-to-assume` alone to the `social-content-generate` and `social-content-adjust` callers. For `ai-task`
   and `ai-complement`, also pass `AGENT_APP_PRIVATE_KEY` as a GitHub secret (an environment secret of their
   `environment` works). The caller permissions do not change.
5. `ai-resume`, `branch-update-suggest`, `quality-failure`, and `social-content-publish` never run the agent or pull
   request code: to read App keys from AWS, point their `aws-role-to-assume` and `secrets-id` at the apps role and
   secret and call them with `environment: ai-publish`. `branch-sync` and `terraform-permissions` have no
   `environment` input, so their `sub` is `ref:` or `pull_request`: never give them the apps role (see the docs).

See [Keep the App keys away from the agent](docs/configuration.md#keep-the-app-keys-away-from-the-agent-app-role-to-assume).

## v3.2.0

- **ai-task:** new optional `app-token-repositories` input, comma-separated names of other repositories of the same
  owner. The agent token of the task job then also reaches them (`owner` plus this repository and the listed ones),
  with the same permissions, so an agent can read shared code such as Terraform modules in another repository.
  Before, the token was always scoped to the calling repository and any other one answered 404 even when the App was
  installed on it. The App must be installed on the listed repositories. Empty keeps v3.1.0 behavior. See
  [GitHub App](docs/delivery/github-app.md).

## v3.1.0

- **aws-secrets:** new optional `map` input, newline-separated `TARGET=SOURCE` lines. Exporting key TARGET reads the
  JSON key SOURCE, so the exported name stays the one the workflow reads (`env.TARGET`) while the value comes from
  another key; keys without a line read their own name, and lines for keys the step does not export are ignored. Both
  names must match `^[A-Z][A-Z0-9_]*$` and a TARGET can appear once; an invalid line fails the step before the secret
  is read and is reported by line number only. A SOURCE missing from the secret is skipped like a missing key.
- **Secrets from AWS Secrets Manager:** every workflow with `secrets-id` takes `secrets-map` (default `""`) and passes
  it to each of its `aws-secrets` steps; `branch-update-command` passes it on to `branch-update`. One JSON secret per
  organization can now mirror that organization's GitHub secret names, and a caller that feeds another secret into a
  workflow secret (`AGENT_APP_PRIVATE_KEY: ${{ secrets.AUTO_MERGE_APP_PRIVATE_KEY }}`) says the same with
  `AGENT_APP_PRIVATE_KEY=AUTO_MERGE_APP_PRIVATE_KEY`. Empty keeps v3.0.0 behavior. See
  [One secret per organization and `secrets-map`](docs/configuration.md#one-secret-per-organization-and-secrets-map).

## v3.0.0

**Breaking: callers must grant `id-token: write`, and the internal references moved to `@v3`.** Every reusable
workflow that takes secrets now has jobs that request `id-token: write`, so they can read AWS Secrets Manager through
GitHub OIDC; a reusable workflow cannot get more than its caller grants, so a caller job that does not grant it fails
to start, even when it keeps passing GitHub secrets. Affected: `ai-task`, `ai-resume`, `ai-complement`, `code-review`,
`qa`, `pr-fix`, `merge-decision`, `quality-failure`, `branch-sync`, `branch-update`, `branch-update-suggest`,
`branch-update-command`, `social-content-generate`, `social-content-adjust`, `social-content-publish`, and
`terraform-permissions`. The workflows and actions now call this repository at `@v3`, and releases move the `v3` tag;
`@v2` stays on the last v2 release. With the new inputs empty, nothing else changes.

- **aws-secrets:** new composite action. Assumes an IAM role through GitHub OIDC
  (`aws-actions/configure-aws-credentials`, account ID masked), reads one Secrets Manager JSON secret, and exports only
  the listed keys that exist in it to the next steps: every value line is masked first and each key goes to
  `GITHUB_ENV` with a random heredoc delimiter. It refuses a secret that is not one JSON object and key names outside
  `^[A-Z][A-Z0-9_]*$`, never prints a value, and skips a listed key the secret does not have.
- **Secrets from AWS Secrets Manager:** the workflows above take `aws-role-to-assume`, `aws-region` (default
  `us-east-1`), and `secrets-id`. With the role and the secret set, each key (named like the workflow secret) is
  loaded right before the step or back-to-back steps that use it and cleared right after, so it is in the environment
  exactly for the steps that would get it as a GitHub secret, never for a checkout, install, or setup step. Each
  credential becomes `secrets.<NAME>` or, when the caller does not pass that secret, the key of the same name, so
  GitHub can hold only variables.
  `branch-update-command` passes the inputs on to `branch-update`. `GOOGLE_DRIVE_CLIENT_SECRET` and
  `GOOGLE_DRIVE_REFRESH_TOKEN` are no longer `required` in `social-content-generate` and `social-content-adjust`, so
  they can come from the secret instead. `release.yml` (`TFC_API_TOKEN`) is unchanged. See
  [Secrets from AWS Secrets Manager](docs/configuration.md#secrets-from-aws-secrets-manager) for the keys, the IAM
  trust (`sub` per event and environment), and the minimal policy.

### Migrating from v2

1. Change every `fbrissi/github-actions/...@v2` reference to `@v3` (or pin `@v3.0.0`).
2. Add `id-token: write` to the `permissions` of each caller job of the workflows listed above, next to the
   permissions it already grants (callers with no `permissions` block grant only `id-token: write`).
3. Optional: create an IAM role trusted by GitHub OIDC for the repository, store the secrets as keys of one JSON
   secret, set `aws-role-to-assume` and `secrets-id` on the callers, and drop the GitHub secrets. Keep
   `X_REFRESH_TOKEN` and `THREADS_ACCESS_TOKEN` as GitHub secrets: they rotate and are saved back to GitHub.

## v2.4.0

- **terraform:** new `terraform.yml` reusable workflow and `terraform-pr` and `terraform-run` actions that run
  Terraform from pull requests with an S3 backend, in place of HCP Terraform. Each pull request that changes a root
  gets one plan comment per root (counts, redacted output, the planned commit) and a `terraform/plan/<root>` status;
  `/apply [root...]` applies the saved plan of the current head in the `terraform-<root>` environment, `/plan` plans
  again, and `/unlock <root> <lock-id>` force-unlocks. Commands need write permission, never run for bots or fork pull
  requests, and `/apply` can require approvals. State uses the S3 native lock file and SSE-KMS; saved plans go only
  to S3, never to GitHub; AWS access is GitHub OIDC with separate plan and apply roles, and provider credentials can
  come from a Secrets Manager secret (`TF_VAR_*` keys declared `ephemeral`, values replaced in comments), so no
  secret is stored in GitHub. `/apply` first posts `terraform show` of the saved plan after checking its SHA-256
  against the plan status, then applies only that file; it counts only approvals of the head
  commit by people with write access, refuses a head behind its base branch, and checks the head again before
  applying. The `terraform-<root>` environments must allow only the default branch. Documented in
  `docs/workflows/terraform.md`.

## v2.3.0

- **ai-task:** new `app-token-permission-workflows` input (default empty). With `write`, the `implement` and
  `issue-resolve` tasks get the `workflows: write` token permission, so an agent can push new or changed files under
  `.github/workflows/`; before, GitHub refused that push even when the agent App was installed with the permission,
  because the token is scoped per job and never requested it. Other tasks ignore the input and callers that do not set
  it are unchanged. Documented in `docs/workflows/ai-task.md` and `docs/delivery/github-app.md`.

## v2.2.0

- **social-content-publish:** publish one approved item now or again (#71). New review-issue commands
  `/publicar <id>` and `/republicar <id>` (new `publish-command` and `republish-command` inputs, equal to the profile's
  `review.commands.publish` and `review.commands.republish`), with the same permission rule as `/aprove`, and new
  manual-run inputs `item` and `repeat` (with `issue`). Publishing now is an extra publication outside the item's date
  or cadence (Facebook and YouTube publish at once instead of scheduling); publishing again makes a new post, keeps the
  original link, and adds the repetition to the item history. The batch must be approved at its current revision, the
  item must exist and not be `unknown` (an item natively scheduled whose time passed counts as published), and a
  closed review issue is accepted; a refused command gets a reply on the issue. A repetition that got no response is
  reported as needing a check and continues with `/republicar <id> retry` (or `retry` set to the item in a manual run);
  a duplicate-copy refusal says to put the new copy in a new batch. Works on every platform, X (its concurrency group and token rotation) and Threads included, and in manual
  mode (the package goes to the Slack manual channel, marked extra or repeat). The issue comment and the published
  Slack message mark the item as an extra or repeated publication, with the new and the original link. Needs
  fbrissi/ai-skills v1.1.0 (`--item`, `--repeat`; fbrissi/ai-skills#56). **Callers:** add the two commands to the
  `issue_comment` filter of the publish caller (it usually checks only `startsWith(github.event.comment.body,
  '/aprove')`) and, optionally, the `item` and `repeat` `workflow_dispatch` inputs; see
  [docs/workflows/social-content.md](docs/workflows/social-content.md#publish).
- **social-content-generate, social-content-adjust, social-content-publish:** the Slack review and published messages
  carry the items' images and videos in the message itself instead of only in the thread: `chat.postMessage`, private
  uploads, then `chat.update` with `file_ids`, so the message `ts` stays the bot's own and the approval mark still
  edits it (keeping the files); files that cannot be attached go to the thread (the private copies are deleted). New `slack-media-max-mb` input (or
  `SLACK_MEDIA_MAX_MB` variable, default 50): a larger file gets a Drive link in the message. Scopes stay
  `chat:write` and `files:write`.

## v2.1.0

- **Changed (`ai-skills-ref`, `skills-ref`):** the default is the moving major tag `v1` of fbrissi/ai-skills (was `v0.25.0`), which fbrissi/ai-skills moves to every compatible release from v1.0.0, so callers that keep the default or pin `v1` no longer bump the ref per release. Release fbrissi/ai-skills v1.0.0 before this version. The input descriptions now allow a release tag such as `v1` or a commit SHA, never a branch. `docs/security.md`, the `skill-source` descriptions, and the `social-content` and `ai-harness` descriptions no longer call the default a pin; set an exact release such as `v1.0.0` or a SHA to freeze the skills.
- **social-content-generate, social-content-adjust, social-content-publish:** optional Slack notifications (#67). With
  the `SLACK_BOT_TOKEN` secret (`chat:write`, `files:write`) and channel IDs in the new `slack-approval-channel`,
  `slack-published-channel`, and `slack-manual-channel` inputs (or the `SLACK_APPROVAL_CHANNEL`,
  `SLACK_PUBLISHED_CHANNEL`, and `SLACK_MANUAL_CHANNEL` variables): one review message per issue when a batch or a new
  `/adjust` revision is ready (batch week, captions, thumbnails in the thread, Drive and issue links), edited to show
  the approval after `/aprove`; one published-channel message per item that goes live, fails, may be live, or did not
  go live, and per run that fails without an item error. Without the secret or a channel nothing changes.
- **social-content-publish:** manual publishing mode (#67). A platform whose profile sets
  `platforms.<name>.publishing: "manual"` is never sent to its API: the approval only records the batch, and that
  platform's scheduled caller runs the ai-skills publisher with `--manual --package-dir`, which writes a ready-to-paste
  package per due item (text, X self-reply, link, media, AI label) and records it as `manual`; the workflow sends each
  new package to the Slack manual channel with the media in the thread (an undelivered package is handed out again).
  `scheduled-platform` now also accepts `facebook` and `youtube`:
  in API mode the run checks that natively scheduled items went live (YouTube oEmbed, Facebook Graph API), marks them
  `published` with their link, and reports items still not live an hour later. The `select` job now checks out the
  profile (`contents: read`, already granted by the documented callers), and each publish job fetches only its
  platform's publisher skill.
- **social-content-generate, social-content-adjust, social-content-publish:** X and Threads platforms (#68). `x` and
  `threads` are accepted in `platforms` and `scheduled-platform`; they have no scheduling API, so approval records the
  batch and their scheduled callers publish up to `x-max` or `threads-max` (1) due items per batch and run with the
  `x-publish` and `threads-publish` skills of `skills-ref` (needs an ai-skills release with those skills and the
  `x-content` and `threads-content` agents). New optional secrets `X_CLIENT_ID`, `X_CLIENT_SECRET`, `X_REFRESH_TOKEN`
  (OAuth 2.0 user context), `THREADS_ACCESS_TOKEN`, `THREADS_USER_ID` (also the `threads-user-id` input or variable),
  and `SECRETS_APP_PRIVATE_KEY` with the `secrets-app-client-id` input (or `SECRETS_APP_CLIENT_ID` variable). X rotates
  the refresh token on every refresh: a step outside any agent masks the new token and saves it to the `X_REFRESH_TOKEN`
  repository secret through a GitHub App with only Secrets read and write; every X run shares one concurrency group per
  repository; a token that cannot be saved fails the run, comments on the issue, and tells the published Slack channel
  that X needs a new authorization. X publishing refuses to run without that App. With the same App, Threads runs pass
  the `THREADS_ACCESS_TOKEN` secret's update time as `THREADS_TOKEN_REFRESHED_AT`, and the publisher's refreshed token
  (`THREADS_ACCESS_TOKEN_OUT`) is saved back to the secret; a failed save only warns and notifies Slack, and a token
  with 7 days or less left that was not renewed gets a published-channel reminder.
- **social-content action:** new commands `notify-review`, `rotate-secret`, and `secret-age`; new inputs `issues`,
  `run-mode`, `publishing`, `x-max`, `threads-max`, `secrets-writer`, `secret-name`, `secret-file`, `secret-optional`,
  `secret-outcome`, `threads-token-saved`, `threads-token-days-left`, and the three Slack channels; new outputs
  `recorded`, `publishing`, `mode`, `tracked`, `notified`, `rotated`, `updated-at`, and `days-left`. `manual` counts as
  a done item status (pending, completion, and the adjust lock).
- **Fix (`ai-delivery`):** a handoff for a blocked issue (or for blocked sub-issues on their parent) and the handoff of
  an escalated `implement` run now quote the questions of the agent's `ai-delivery blocker` comment under
  **Questions**, so the person answers from the notification instead of opening the comment or the run. The quote drops
  the comment's HTML markers and resume line, defuses its mentions, and is cut at a line boundary past 6000 characters
  with a `Truncated; the full questions and details: <link>` pointer; the link to the comment (and the Jira ticket) stays
  as secondary evidence. A question comment without the blocker marker is still only linked.

## v2.0.1

- **Chore:** the default `ai-skills-ref` of the reusable workflows and actions (and the pinned examples in the docs and action READMEs) moves from `v0.24.0` to `v0.25.0`: `pr-fix` verifies before pushing and has a diagnostic round, `dev` and `task-implementer` do not reduce coverage, review can use the local diff, and QA reports an environment-only failure as a known gap.

## v2.0.0

**Breaking behavior and output changes for `pr-fix` and `pr-gate`.** Callers on `@v1` keep the previous behavior; moving
to `@v2` brings these defaults without any input: `max-rounds-hard` defaults to 6, so up to 3 extra AI rounds run past
`max-rounds` where the pull request used to escalate at once; a clean head gets the merge decision dispatched
(`pr-gate` `action` gains the value `merge`, which a caller that switches on `fix`, `escalate`, and `skip` must handle);
`timeout-minutes` goes 25 -> 40 and `job-timeout-minutes` 30 -> 45; the fixer prompt is longer and always keeps the
ledger comment. Set `max-rounds-hard` equal to `max-rounds` and the old timeouts for the previous budget. Every other
new input is optional and keeps today's behavior when absent.

- **pr-fix, pr-gate:** rounds with a progress budget. New `max-rounds-hard` (default 6), `fix-escalation-model`, and
  `fix-escalation-effort`. Past `max-rounds` a pull request is no longer escalated at once: a head whose checks, code
  review, and QA are all green and with no open thread gets the merge decision dispatched instead (new gate `action`
  `merge`, needs `merge-workflow`); otherwise a first extra round runs in diagnostic mode (stronger model and effort,
  reads the round ledger, classifies why it does not converge, may refuse a finding with a reason or propose a split,
  and ends with a closed question with options and a recommendation, which the escalation handoff then shows), and
  each further round needs the previous one to have changed the head or reduced the open findings. A finding open in
  two rounds in a row stops them (it triggers the diagnostic round first). Each round comment now carries
  `<!-- pr-fix progress round=N start=<sha> end=<sha> mode=<mode> open=<ids> -->` plus the fixed and open findings,
  from the `pr-fix-fixed:` and `pr-fix-unfixed:` lines of the report. The prompt asks the fixer to run what failed
  (the scenario with its own filter, the coverage command on touched files) before pushing and to say what it could
  not run, and to keep an `<!-- ai-pr-fix-ledger v1 -->` comment. Default `timeout-minutes` 25 -> 40 and
  `job-timeout-minutes` 30 -> 45 (two runs exited 124). Set `max-rounds-hard` equal to `max-rounds` for the old budget.
- **merge-decision, pr-gate, ai-delivery:** risk-based human approval. New `human-approval-min-risk` (1-5). With it, a
  pull request into a `human-approval-exempt-base-prefixes` base is decided with no approval first, whoever its author
  is (a person's pull request is treated like the agent App's); the agent rates the risk and the human approval of the
  head (`required-human-approvals`, at least 1) is asked only at that rating or higher, through a new **Request Human
  Review For Risk** job. Such a held decision is not recorded, so the approval decides the same head again. `main` and
  other bases keep the approval before the decision; `approval-labels` and `hold-labels` keep working. New
  `merge-outcome` output `human_approval`, `merge-gate` outputs `risk_min` and `risk_approvals`, and a `blocker` input
  text for `ai-delivery` `request-review`.
- **pr-fix, pr-gate:** a pass that ends `success` without pushing while a check is still red now posts
  `<!-- pr-fix no-change -->` with the red checks and an `environment`, `defect`, `mixed`, or `unclassified`
  classification (the prompt asks for `pr-fix-unfixed:` lines), new `pr-gate` command `fix-no-change`; the follow-up
  then dispatches the merge decision, which decides or hands off.
- **pr-fix, merge-decision, pr-gate:** conflict rounds. New `max-conflict-rounds` (default 2, `fix-max-conflict-rounds`
  in `merge-decision`): a pass on a conflicting pull request is counted with
  `<!-- pr-fix conflict-round=N head=<sha> -->` apart from `max-rounds`, and never uses it up; at the limit it escalates
  with a handoff that lists the conflicted files. The merge decision dispatches a conflict pass while conflict rounds
  are left and rates the risk of the resolution (conflicted files, diff size, path floors).
- **branch-update:** new `resolve-conflicts` and `resolve-human-min-risk` (also in `branch-update-command.yml`). A
  `conflict` or `unsafe` update goes to a resolving agent that merges locally (merge commit, never a rebase or a
  force-push) with a read-only token, rates the risk 1-5, and a new `resolve-push` step verifies the merge commit (fetched into a
  fresh repository: git never runs in the agent's `.git`, where it could plant config or hooks) and
  fast-forwards the target, or opens a pull request for a person at a risk at or above the threshold. Protected targets
  and the default branch are never resolved. New `branch-update` commands `resolve-prompt`, `resolve-decide`, and
  `resolve-push`, new result `resolved`. The lines after `/branch-update` (CRLF and blank lines included) reach both
  agents, now covered by tests and documented.
- **ai-resume, ai-delivery:** `/ai-resume` resumes in the current milestone of the issue or pull request and ignores a
  handoff's `milestone=` when it differs (a renamed milestone left stale handoffs). With no handoff and no stage named,
  on an issue it infers the stage from `status:needs-business-refinement`, `status:needs-technical-refinement`, a
  blocked status, or the new `resume-label-stages` input (`label=stage` lines, the label is removed); ambiguous labels
  still ask for the stage. `ai-resume.yml` also takes `status-labels`.
- **ai-task:** the `orchestrate` prompt tells the run that a parent issue counts as `done` once all of its sub-issues
  are, and to set it `status:done`, so parent issues without a status stop holding the milestone pull request in draft.

## v1.46.2

- **Chore:** the default `ai-skills-ref` of the reusable workflows and the `ai-task`, `ai-harness`, and `social-content` actions (and the pinned examples in the docs and action READMEs) moves from `v0.22.0` to `v0.24.0`, which adds the milestone pause, resume, watch, and report skills; the other skills are unchanged.

## v1.46.1

- **Docs:** the README is now a short entry point (catalog, comment commands, and links). The per-workflow reference,
  the AI delivery guides, configuration, and security moved to `docs/`, and the action READMEs, `docs/flows.md`, and
  older changelog entries link to the new pages. No workflow or action behavior changes.

## v1.46.0

- **ai-task, ai-delivery:** per-milestone pause. A milestone whose description has
  `<!-- ai-delivery paused since=<time> by=<login> reason=<text> -->` starts no new AI work: `ai-task.yml` runs of
  `business-refinement`, `technical-refinement`, `readiness-review`, and `orchestrate` for it skip the task and its
  follow-up after a new pause check job (new `pause-check` command of `ai-delivery`, with `paused` and `milestone`
  outputs), the follow-up of any stage does not dispatch those stages for it (nor count the dispatch), and
  `/ai-resume` of those stages is refused with a reply. Implement, code review, QA, PR Fix, merge decision, and other
  milestones keep running. The check fails open after one retry. Callers need no change; the pause check job uses the
  agent App token with `issues: read`. See [Pause a milestone](docs/delivery/pause-resume.md#pause-a-milestone).

## v1.45.1

- **pr-gate, ai-delivery:** `/ai-resume pr-fix` now always gives the pull request `max-rounds` new fix rounds. The
  resume posts a bot `<!-- pr-fix resumed -->` comment, and `fix-gate` (and the merge and quality-failure gates that
  share its standing) counts only rounds newer than the latest bot escalation or resume comment. Before, when the last
  allowed round ended without a new escalation comment, the resume removed `ai:needs-human` but the next pass escalated
  again at once. A resume comment posted by a person does not count. Without an `escalation-label`, a resume now also
  lifts an earlier escalation.

## v1.45.0

- **ai-delivery:** the follow-up now adds every work issue a run created to the configured Project, not only issues
  whose `status:*` label it mirrors. With `project` set, it adds the issues the flow's App (`bot-login`, else any bot)
  opened since the run started (refinement sub-issues, `issue-intake` issues such as Sentry ones) and the issue of an
  `issue-resolve` run, so intake issues created before this release reach the board on their resolve. An issue with a
  status label gets its option as before; one without gets its lifecycle state: closed `done`, escalation label
  (`ai:needs-human`) or a resolve blocker `technical-blocked`, an open resolve pull request `in-review`, `ai:resolve`
  `ready`, otherwise an empty status. The flow's tracking issues (`<milestone or source> - <task>`) and Branch Sync's
  issues stay off the board. An issue whose state has no Project option is now still added (with a warning), and one
  failing issue no longer stops the others. Project problems stay warnings.

## v1.44.0

- **ai-harness:** plan first, API key fallback. With both `claude-code-oauth-token` and `anthropic-api-key`, the
  `claude` harness now runs with the OAuth token alone (print mode otherwise always picks the API key). Only when that
  run stops on the claude.ai plan usage limit (`You've hit your session|weekly|Opus|Sonnet limit · resets …`,
  `You've reached your … limit`, `You're out of extra usage`, in the result, its `errors`, or stderr) does it run the
  same prompt again with the API key alone. Timeouts, `(not your usage limit)` throttling, API key 429s,
  authentication and agent errors never fall back. New input `credential-fallback` (default `true`) turns the fallback
  off for a stage that is not safe to repeat. The job summary lists the credential name and outcome of each attempt.
  Without an OAuth token the API key is used directly, as before.

## v1.43.0

- **ai-harness:** every AI stage now runs with [rtk](https://github.com/rtk-ai/rtk) 1.3.0, which rewrites the agent's
  shell commands (`git status` to `rtk git status`) and returns condensed output, so the agent reads fewer tokens. The
  action installs the Apache-2.0 edition (`rtk-oss`, no compression engine or proxy) for linux-x64 and linux-arm64,
  checks it against a pinned SHA-256 (a mismatch fails the step), and runs `rtk init --global --auto-patch
  --no-trust-filters` (`--opencode` too for OpenCode) without a terminal, so the optional RTK Proxy and telemetry stay
  off. rtk's databases live in a per-run directory under `RUNNER_TEMP` and are deleted after the run. The job summary
  gets the run's `rtk gain --all --format json` (aggregate counts only), also exposed as the new `rtk-gain-file`
  output. rtk keeps exit codes, and a failed download or setup only warns. New input `rtk` (default `true`) turns it
  off; `ai-task` passes it through.
- **AI workflows:** new repository or organization variable `AI_RTK`; `false` runs the agents of `ai-task.yml`,
  `code-review.yml`, `qa.yml`, `pr-fix.yml`, `merge-decision.yml`, `ai-complement.yml`, `branch-update.yml`, and the
  social content workflows without rtk.
- **AI workflows:** model per stage. Each stage reads `CLAUDE_MODEL_<STAGE>`, `CLAUDE_EFFORT_<STAGE>`,
  `OPENCODE_MODEL_<STAGE>`, and `OPENCODE_VARIANT_<STAGE>` (for example `CLAUDE_MODEL_MERGE_DECISION`, or
  `CLAUDE_MODEL_IMPLEMENT` for `ai-task.yml` with `task: implement`) before the variable without the suffix. Inputs
  still win, and unset stage variables change nothing. The stages, their suffixes, and the recommended model and
  effort of each are in the README (Model per stage) and `docs/models.md`.

## v1.42.0

- **ai-task / ai-delivery:** an `implement` run that finds its issue already delivered no longer stalls the milestone.
  The prompt tells the agent to open no pull request, comment where the work was delivered, set the issue `done`, and
  close it. The `follow-up` job (which already has the App token with `actions: write`; the task job still never gets
  it) treats the issue as delivered when the task branch has no open pull request and the issue is closed as completed,
  is `status:done`, or is `status:in-review` while the task branch has no commit the base branch lacks. It then
  finishes the move (other status labels removed, `status:done` added, issue closed, `Done` mirrored on the Project)
  and dispatches the orchestrate caller (`ai-orchestrate.yml`, or the `stage-workflows` override) for the milestone,
  as the orchestrate-on-merge caller would after a task PR merge. The dispatch happens once per implement run, guarded
  by an `<!-- ai-delivery delivered run=<id> -->` comment on the issue, and does not count toward
  `max-auto-dispatches`. `chain: false` skips it, and a failed dispatch hands off orchestrate.
- **ai-delivery:** an `implement` issue left `status:in-review` without a pull request and not delivered is now handed
  off (`no-pr`) and moved back to `status:ready`, like one left `status:in-progress`. Before, it stayed in review with
  no handoff. The in-review check compares the branches, so the follow-up token needs `contents: read`; without it the
  issue gets the handoff instead of being closed.

## v1.41.1

- **merge-decision:** the decision now reads the `merge-risk` profile (and the skills with `skill-source: base`) from
  the current tip of the base branch, resolved when the decision runs, instead of the pull request's `base.sha`.
  GitHub only moves `base.sha` when the head is pushed, so a pull request opened before a profile change on its base
  kept being rated under the old limits. The pull request head is still never checked out.

## v1.41.0

- **qa:** new optional inputs `run-paths` and `skip-synced-from-default` limit AI QA to pull requests with runtime
  changes. With `run-paths` (whitespace- or newline-separated globs; `**`, `*`, `?`, `{a,b}`, `[...]`, and `!` to take
  paths out again, last match wins), a pull request none of whose changed files (either name of a rename, all pages of
  the files API) matches gets a passing `AI QA skipped: no runtime changes` check without starting the test
  environment or the agent, like `skip-head-prefixes`, so the quality join and the merge decision keep working. With
  `skip-synced-from-default: true`, a pull request whose commits are all already on the default branch (a sync of
  `main` into a release branch) passes the same way. The new pr-gate `qa-scope` command decides it in the `Start QA`
  job and logs why; an unreadable files list or comparison, or a list cut at the API's 3000 files, runs QA. Both
  default to the previous behavior (QA on every pull request). The `Start QA` job now asks for `contents: read`, which
  the documented caller already grants.

## v1.40.0

- **AI workflows and actions:** the `fbrissi/ai-skills` ref default is now `v0.22.0` in `ai-task.yml`,
  `ai-complement.yml`, `code-review.yml`, `merge-decision.yml`, `pr-fix.yml`, `qa.yml`, the three `social-content-*.yml`
  workflows, and the `ai-task`, `ai-harness`, and `social-content` actions (was `v0.11.0`; `v0.15.0` in `qa.yml`,
  `v0.18.0` in `ai-complement.yml` and social content), so callers that do not pin it get the skill fixes since then,
  including the QA runtime evidence gate of `v0.22.0` that `v1.39.0` added to the default prompt. No input or output
  changes; callers that pin `ai-skills-ref` or `skills-ref` keep their ref.

## v1.39.0

- **qa:** the default prompt now enforces a runtime evidence gate, so the same situation no longer gives `approved` on
  one pull request and `changes-required` on another. A change that can alter runtime behavior (application code,
  configuration or data the app loads, dependencies, migrations, seeders, scripts, the build, or the test and E2E
  harness) is approved only when the scenarios covering it ran in the environment `setup-command` started, or, without
  `setup-command`, when its focused tests ran and passed. When the environment blocks them (the stack is not reachable,
  no browser can be driven, a service or the test toolchain is missing), QA reports a `high` environment finding and
  answers `changes-required`; it no longer approves on static checks or "with a limitation", and a failed environment
  no longer falls back to targeted validation for the verdict. Only documentation, agent guidance or CI workflow
  changes and pull requests that only bring commits already QA'd on their source branch (a Branch Update pull request
  with the `<!-- branch-update-pull-request` marker) pass on targeted static checks. The `qa-e2e` skill carries the same
  rule from `fbrissi/ai-skills` v0.22.0; the `ai-skills-ref` default is unchanged, so callers bump it themselves.
  A custom `prompt` is used as is.

## v1.38.0

- **Quality Failure:** new reusable workflow `quality-failure.yml` and `pr-gate` command `quality-failure`. Called
  from a `workflow_run` workflow on the quality workflow's `completed` event, it keeps an opted-in pull request moving
  when its quality checks fail: before, only a green run dispatched the code review and QA whose join dispatches PR
  Fix, so a red run left the pull request waiting until a person dispatched PR Fix by hand. A failed run now
  dispatches `fix-workflow` (`pr-fix.yml`) with the failed jobs and steps as `instructions`, as one more PR Fix round
  (PR Fix escalates with `ai:needs-human` after `max-rounds`), and records a
  `<!-- quality-failure dispatched head=<sha> -->` comment. It never loops on what a pass cannot fix: a cancelled run
  dispatches nothing, and a cancelled, timed-out, or runner job, a failure in an `infrastructure-steps` step, a job
  that already fails on the base branch, or a head a fix pass already ran on gets one PR Fix handoff to the requester
  instead. `ignore-jobs` leaves out aggregate jobs.
- **Merge Decision:** `merge-gate` waits for a pass that `quality-failure` dispatched for the head, as for its own
  repair dispatch, so a red pull request never gets two passes for one failure.

## v1.37.0

- **branch-update:** new optional input `apply-client-id` (default: the `APPLY_APP_CLIENT_ID` variable) and secret
  `APPLY_APP_PRIVATE_KEY` on `branch-update.yml` and `branch-update-command.yml`. When both are set, only the `apply`
  job uses this dedicated GitHub App instead of the agent App, so a repository can make it the sole bypass actor of its
  `release/*` rulesets and safe updates fast-forward or merge directly instead of opening a pull request, while the
  Apps of the other agents stay blocked by the rules. The `/branch-update` replies keep using the agent App. Setting
  only one of the two fails `apply`; with neither, nothing changes. Without the bypass the pull request fallback still
  applies.

## v1.36.2

- **branch-update:** when the target needs a merge commit and a repository rule requires a pull request, the GitHub
  merges API answers `409 Repository rule violations found`, the same status it uses for a merge conflict, so `apply`
  reported `conflict` and opened no pull request (seen bringing `main` into a ruleset-protected `release/*` branch).
  A 409 whose message names a rule, a protected branch, or a pull request now takes the pull request fallback like a
  403 or 422 does; a real merge conflict stays `conflict`.

## v1.36.1

- **branch-update:** `actions/branch-update/action.yml` declared the `reason` output twice (the `decide` report and
  the `plan`/`command` no-plan reason), so GitHub refused to load the action ("'reason' is already defined") and every
  Branch Update, suggestion, and `/branch-update` run failed before doing anything since v1.35.0. There is now one
  `reason` output documented for both commands. A new test, `tests/yaml-keys.test.mjs`, fails when an action or
  workflow repeats a key in the same mapping, which the Node tests did not catch before.

## v1.36.0

- **branch-update:** an update refused by a repository rule or branch protection (a 403 or 422 that names a rule, a
  protected branch, or a pull request, such as a `release/*` ruleset that requires pull requests and has no bypass for
  the App) no longer ends `blocked`: `apply` opens a pull request from the source branch itself into the target (no new
  branch, nothing forced), or reuses the open one, with the agent report, the inspected SHAs, a marker, and the
  mentions. The new result `pull-request` succeeds and sets the new `pull-request-url` output (also on
  `branch-update.yml`, and `base-pull-request-url` on `branch-update-command.yml`). Other refusals, and a refused pull
  request, stay `blocked`. In `/branch-update`, a step 1 that ends `pull-request` stops step 2, and the new `handoff`
  command tells the task pull request which pull request to merge before commenting `/branch-update` again; the
  suggestion and the command reply say so.
- **branch-update:** new input `protected-targets` (default `main develop`) on the action and on `branch-update.yml`,
  `branch-update-suggest.yml`, and `branch-update-command.yml`. `inspect` and `apply` refuse a target in the list, and
  always the repository's default branch, with a clear error before any agent runs or any write; `plan` never plans a
  step into one, and a protected base skips step 1 with the reason in the new `base-skipped` output, the reply, and the
  suggestion. A dispatch with `target: develop` can no longer push unreviewed commits into a branch that mirrors `main`.
  Callers where `develop` is a working branch pass `protected-targets: main`.

## v1.35.0

- **branch-update:** new reusable workflows `branch-update-suggest.yml` and `branch-update-command.yml`, and new
  `plan`, `suggest`, and `command` commands in `actions/branch-update`, so a pull request that fails because its
  branches are behind gets a suggestion instead of silence, and a person decides the update. On a failed
  `pull_request` run of the quality workflow (`workflow_run`), the suggestion comment (once per head, base, and source
  state) mentions the responsible people (`Requested by @login`, requested reviewers, never bots; else the author),
  says how many commits the `release/` base is behind `main` and the head behind its base, and explains
  `/branch-update`. A `/branch-update` comment (first line exact, optional instructions on the next lines) by someone
  with write, maintain, or admin permission runs Branch Update for `main` into the base, then for the base into the
  head; a step that does not update its branch stops the next. The default branch, closed pull requests, and forks are
  never updated, and nothing is forced.

## v1.34.0

- **branch-update:** new reusable workflow `branch-update.yml` and composite action `actions/branch-update`, run by
  hand to bring one branch up to date with another (`main` by default), for example a `release/*` branch that missed a
  hotfix or a task branch whose base moved. git inspects the update (`up-to-date`, `fast-forward`, clean `merge`, or
  `conflict`); for a fast-forward or clean merge a read-only AI review answers `safe` or `unsafe`; only a `safe` verdict
  updates the target, in a separate job, with a non-forced ref update or a GitHub merge commit, and only when neither
  branch moved since the inspection. Conflicts are never resolved and nothing is force-pushed. The result and the agent
  report go to the run summary and to the open pull requests whose head is the target.

## v1.33.0

- **Runtime environment:** `ai-task.yml`, `qa.yml`, and `pr-fix.yml` take an optional `RUNTIME_ENV` secret, a dotenv
  blob (`NAME=value` lines) of development-only runtime variables such as a provider sandbox credential. The new
  [`runtime-env`](actions/runtime-env/README.md) action masks every value and exports the lines through `GITHUB_ENV`
  right before `setup-command` (or the fix agent), so the local stack and the agent see them; `install-command` and the
  `dependency-update` task never do. Invalid names and reserved runner and harness names (`GITHUB_*`, `RUNNER_*`,
  `ACTIONS_*`, `PATH`, `HOME`, the AI credentials, and others) fail the step without exporting anything, and values are
  never printed. Callers should pass it only from development and task-QA workflows, never from mass test pipelines.
  Empty or absent changes nothing.

## v1.32.1

- **ai-harness:** Claude Code is installed into a job-local npm prefix (`$RUNNER_TEMP/claude-code`) added to `PATH`,
  instead of the global npm prefix. Self-hosted runners such as the `actions-runner` image install Node.js as root and
  run jobs as a non-root user, so `npm install --global` failed with `EACCES` before the agent started. GitHub-hosted
  runners keep working the same way.

## v1.32.0

- **actions-runner image:** new public image `ghcr.io/fbrissi/actions-runner` (`images/actions-runner/`) for
  actions-runner-controller scale sets: the official `ghcr.io/actions/actions-runner` plus Ruby, Python 3, jq, xz, zip,
  unzip, build-essential, ShellCheck, Node.js LTS, AWS CLI v2, yq, the GitHub CLI, Kool, and the Docker Compose plugin,
  each pinned with a SHA-256 per architecture (`linux/amd64`, `linux/arm64`). The official image only ships the runner,
  so jobs that move off GitHub-hosted runners failed on missing tools. `actions-runner-image.yml` builds it on pull
  requests and publishes it on `main`; the image installs packages only and never receives files or secrets.

## v1.31.0

- **Runner groups:** every job that takes its runner from the `runs-on` input or the `CI_RUNNER` variable now also
  accepts a JSON `runs-on` value, such as `{"group":"my-runners"}`, so callers can target a self-hosted runner group
  instead of a single label. A plain label still works as before, and both stay empty by default (`ubuntu-latest`).
  Setting the organization variable `CI_RUNNER` to a JSON group moves every job of these workflows off GitHub-hosted
  runners at once.

## v1.30.0

- **QA evidence as a download link:** GitHub's inline attachment upload (`gh ... --attach`) refuses GitHub App
  installation tokens (its endpoint answers 404 even with `contents: write`; only the `gh auth login` OAuth token and
  classic personal access tokens are supported), so `qa-evidence` no longer uploads inline. Its `prepare` step validates
  the files into a private directory, the action uploads them as the `artifact-name` artifact (`retention-days`, 7; one per run attempt),
  and `publish` comments on the pull request and the open issues it closes with the download link and a caption per
  file. The raw artifact of the QA job is kept 1 day. The attach token is back to `contents: read`; the agent App needs
  `Issues` and `Pull requests: Read and write` only. New inputs `artifact-name` (default
  `qa-evidence-validated-<pr>-<run id>-<attempt>`) and `retention-days`, and each rerun attempt uploads its own artifact; new outputs `count` and `artifact-url`
  (`attached` stays as an alias). Rerun a failed `Attach QA evidence` job within a day, while the raw artifact lasts.

## v1.29.1

- **QA evidence:** the `Attach QA evidence` job's App token now has `contents: write`. GitHub's attachment upload
  (`gh pr comment --attach`) refuses a token without repository write access ("attaching files requires write access to
  the repository"), so the first real runs posted nothing. The job runs no repository code; the agent App needs
  `Contents: Read and write`, which it already has when it pushes fixes.

## v1.29.0

- **Conflicting sibling pull requests:** new `pr-gate` command `sibling-conflicts`. After a pull request merges into a
  release branch it lists the other open `branch-prefixes` pull requests into it, waits for GitHub to compute whether
  each merges, and dispatches `merge-workflow` for each conflicting one, whose gate sends it to a fix pass that merges
  the base (or hands it off). GitHub runs no `pull_request` checks on a conflicting head, so such a pull request used to
  wait silently with no review, QA, or decision. The orchestrate-on-merge caller example in the README runs it.
- **PR Fix on a conflicting pull request:** `fix-gate` outputs `conflicting` and `base_ref`; when the pull request
  conflicts with its base, `pr-fix.yml` asks the pass to merge the base first, and a new `Verify the base was merged`
  step fails the pass (so Follow Up hands it off) when the pushed head does not contain the base commit. A pass that
  only fixed the review used to push a head GitHub never tested.
- **Merge decision on a conflicting head:** `merge-gate` no longer routes a conflict to a second fix pass while a
  `PR Fix` check run is still running on the head; that pass merges the base. A sibling whose mergeability GitHub has
  not computed yet also gets the decision dispatched, so it cannot be left waiting.

## v1.28.0

- **QA evidence:** `qa.yml` gives the QA agent an evidence directory (`$QA_EVIDENCE_DIR`) and asks it to save there
  the screenshots and recordings the issue, its acceptance criteria, or the pull request asks for, with captions in
  `captions.txt`; a criterion that asks for a screenshot fails when the agent could not save it. The QA job uploads
  the regular files there as an artifact; a new `Attach QA evidence` job, on a fresh runner, creates the App token with
  `issues` and `pull-requests` write and runs the new `qa-evidence` action, which accepts only real image and video
  bytes, attaches them to the pull request with the official `gh pr comment --attach` upload, and puts the same comment,
  with the uploaded links, on the open issues the pull request closes (updated on later runs). Nothing is committed, and
  the write token never exists in the job the agent ran in; the agent App now needs `Issues` and
  `Pull requests: Read and write`. A failed attach keeps the verdict and is noted in the check run.

## v1.27.1

- **Fix (`ai-complement`):** a dispatch line may now target an issue the agent created in the same run (open, written
  by the same App after the `working on it` reply, in the command's milestone), so a request split into new issues
  can be sent through refinement instead of being ignored as `not this issue`.
- **Fix (`ai-delivery` `follow-up`):** a refinement or readiness run scoped to one issue also reads its open
  sub-issues in the same milestone: blocked ones get their handoff on the parent, and when the next stage is for the
  sub-issues it is dispatched for the whole milestone instead of for the parent only, which left them waiting in
  `needs-review`.
- **Fix (`ai-delivery` `follow-up`):** after `orchestrate`, when nothing is `in-progress`, `in-review`, or blocked,
  issues still waiting in a refinement state are sent back to that stage, and otherwise one `idle` handoff on the
  milestone tracking issue names the open issues it could not start (never a parent issue), instead of ending silently;
  the next orchestrate run that finds work again resolves it.
- **Docs:** new `Comment commands` section in the README, a table of every comment that runs a command
  (`/ai-resume`, `/ai-resume <stage>`, `/ai-complement`, `/adjust`, `/aprove`) with where it runs, who may run it,
  what it does, and its workflow; the Resume section points to it instead of repeating the stage list.
- **Docs:** new `docs/flows.md` with Mermaid diagrams of how the workflows chain: AI delivery pipeline, stage chaining
  and handoffs, pull request loop, issue intake and resolve, dependency updates, complement, social content, and
  release, plus the labels and markers each flow keeps on GitHub. Linked from the README and `AGENTS.md`.
- **Docs:** the README stage caller tables and the `stage-workflows` descriptions of `ai-task.yml` and `ai-resume.yml`
  now list the `merge-decision`, `code-review`, and `qa` callers; the `issue-resolve` row is back inside the
  How stages chain table; the catalog says LinkedIn batches are also published by the scheduled runs.

## v1.27.0

- **`/ai-complement` command:** new `ai-complement.yml` reusable workflow and `ai-complement` action. A person with
  write, maintain, or admin permission comments `/ai-complement <request>` (or `/ai-complemente`) on an issue or pull
  request and an AI agent does it in that context: comments, issue edits, and code changes on the pull request head
  branch. The agent only commits; a separate job with the only `contents: write` token pushes its commits
  fast-forward to that branch (never the default branch, a fork, or `.github/workflows/`), which runs the normal
  review loop (`branch-prefixes` limits which head branches it pushes to). To re-enter the delivery flow the agent
  writes `ai-complement-dispatch: <stage> issue=<n>|pr=<n>` lines; the workflow dispatches only issue- or pull-request-
  scoped stages (`dispatch-stages`), through their configured callers, for the issue or pull request the command ran
  on or an issue it closes, with the person's request as the run's instructions. The reply links the run, the pushed
  commit, and the dispatched stages.

## v1.26.0

- **A blocked issue no longer stalls its milestone:** after business refinement, technical refinement, or readiness
  review, the AI Task follow-up hands off each blocked issue and still dispatches the next stage for the others (business
  refinement now also goes on to readiness review when nothing waits for technical refinement). Orchestration is
  dispatched only for a `ready` issue that does not depend (`Depends on #<n>` or `blocked by #<n>`, directly or through
  other issues) on a blocked one; the summary lists the held issues. The loop guard and the send-back limit are unchanged.
- **Questions and handoffs on the parent:** blocked sub-issues share one handoff per stage on their parent issue, which
  links the parent's `ai-delivery blocker` comment and lists them in its marker (`issues=4,5`); a sub-issue blocked later
  joins the open handoff. `/ai-resume` on the parent resumes the stage once for the milestone with an instruction line
  naming those sub-issues; on a sub-issue it resumes only that one, scoped to it, and the parent's handoff stays open for
  the rest. Issues without a parent keep their own handoff, and technical-refinement handoffs of a Jira source now link
  the Jira ticket too. When business or technical refinement runs again, the follow-up resolves its own open handoffs for
  blocked issues (`<!-- ai-delivery blocked -->`) on the issues it no longer leaves blocked (`state=resolved`), and a
  parent's handoff drops its unblocked or closed sub-issues, so one resume of a shared question leaves no stale handoff
  behind. Handoffs of failed runs, loops, and dispatch problems stay open. Pair with fbrissi/ai-skills `v0.19.0`, whose refinement keeps the original issue as the parent
  and asks the questions there.

- **PR handoffs find the requester:** Code Review, QA, PR Fix, and Merge Decision handoffs read the requester from the
  milestone of an issue the pull request body closes (`Closes #<n>`) when GitHub links none, as for every task pull
  request into a release branch, then fall back to a person assigned to or opening that issue and to the pull request's
  author, so the handoff mentions someone. A handoff without anyone to mention starts with a capital letter.
- **Install retries:** the `install-command` step of AI Task, Code Review, PR Fix, and QA reruns the same command up to two
  more times, 15 seconds apart, with a warning per retry, so a transient registry error (`EHOSTUNREACH`) no longer fails
  the run and hands it off to a person. A command that fails three times still fails the job.

- **Transient GitHub errors no longer stall the loop:** the shared API client of `ai-delivery`, `pr-gate`, and
  `social-content` retries reads (GET and GraphQL queries) twice, after 2 s and 5 s, on a 500, 502, 503, or 504 response
  or a network error. Writes and mutations are not retried, so a comment or dispatch is never posted twice. Before, one
  502 in the QA join meant the Merge Decision was never dispatched for an approved pull request.

## v1.25.0

- **Campaign assets in social content:** the social workflows default `skills-ref` to fbrissi/ai-skills `v0.18.0`. A profile
  can now set `campaign_brief`, a brief whose `## Assets` lists stock music, sound effects, photos, and clips already in
  Google Drive with license evidence and SHA-256; the agents read it first, download the assets with
  `drive.mjs download-assets` (hash-checked), and fall back to the profile library and real screens. Nothing changes for
  a profile without `campaign_brief`.

## v1.24.1

- **Resume never lets another bot pick the workflow:** `/ai-resume` dispatches the `workflow=` named in a handoff marker
  only when the resume App posted that handoff; a handoff of another `trusted-bots` App (such as the App behind an AI
  review, whose comments an LLM writes) resumes its stage's configured workflow. Before, trusting the review App for the
  v1.24.0 `code-review` and `qa` handoffs would have let such a comment choose any workflow file for the resume token.

## v1.24.0

- **No silent stops in the merge gate:** a blocked pull request that nothing else would move now gets the new
  **Unblock Pull Request** job (it replaces v1.23.0's Resolve Merge Conflicts, and the gate's `conflicts` output becomes
  `repair` and `repair_reason`). Conflicts, failed CI checks, and failed commit statuses get a fix pass when one can run
  on the head; a failed AI check (Code Review, AI QA, PR Fix), a person's standing request for changes, or a pass that
  cannot run hands off to the requester. A bot's request for changes counts only on the head it reviewed, so a stale
  AI review no longer blocks the merge after its fix.
- **Held decisions hand off:** a merge decision that holds the pull request posts a `merge-decision` handoff, so the
  requester knows the milestone waits on them.
- **Failed review and QA hand off:** `code-review.yml` posts a `code-review` handoff when the review fails, and `qa.yml`
  a `qa` handoff (instead of a plain comment) when QA ends without a verdict. `code-review` and `qa` are new
  `/ai-resume` stages; list the review and QA App in the resume caller's `trusted-bots` so a bare `/ai-resume` finds
  them.

## v1.23.0

- **Merge conflicts no longer stall the loop:** `merge-decision.yml` used to skip a pull request with conflicts and
  stop. Its new **Resolve Merge Conflicts** job dispatches the `fix-workflow` pass, which merges the base, when that
  pass could run on the head (opted in, not escalated, rounds left, no pass on the head yet), and records a marker of
  the head so later decisions on it wait for that pass; otherwise, or when the App cannot dispatch it (it needs
  Actions write), it posts one `merge-decision` handoff to the requester. Callers whose PR Fix qualifies by branch
  prefix should pass the same `fix-branch-prefixes`.

## v1.22.0

Pairs with `fbrissi/ai-skills` `v0.17.0` (one Drive folder per run with a `README.md` schedule, configurable Shorts
music volume, and the "Custos de geração" comment on each review issue).

- **Skills:** the default `skills-ref` of the social workflows and the `social-content` action is now `v0.17.0`.
- **Run folder README after publishing:** `social-content` `save-state` refreshes the run folder `README.md`
  (`review-batch.mjs readme`) after it saves the state, so the schedule shows each item as published or failed. A failed
  refresh only warns. The publish workflow's Save state step gets the Drive credentials for it.

## v1.21.1

- **Quality join trusts the real checks:** GitHub replaces the `details_url` of a check run created with the Actions
  token by the check's own page, so `quality-join` never found the run behind the `Code Review` and `AI QA` checks and
  waited forever. `code-review.yml` and `qa.yml` now record their run id in the check's `external_id`, and the join
  reads it first, keeping a `details_url` that points at a run as the fallback.

## v1.21.0

Pairs with `fbrissi/ai-skills` `v0.16.0` (Azure AI Speech as a second TTS engine of `video-shorts`).

- **Azure narration in the social workflows:** `social-content-generate.yml` and `social-content-adjust.yml` accept an
  optional `AZURE_SPEECH_KEY` secret and an `azure-speech-region` input (default: the `AZURE_SPEECH_REGION`
  variable) and pass both to the content agent, for profiles that narrate with the `azure` engine. Piper stays
  installed and remains the default.
- **Skills:** the default `skills-ref` of the social workflows and the `social-content` action is now `v0.16.0`.

## v1.20.0

Pairs with `fbrissi/ai-skills` `v0.15.0` (the task implementer honors `quality-mode: separate`, and the default
`ai-skills-ref` of `qa.yml`).

- **Review and QA in separate jobs:** the new `qa.yml` runs AI QA of a pull request in its own job and reports an
  `AI QA` check run with the report, and the new `quality-join.yml` joins each review with that check. The new pr-gate
  `quality-join` command decides once the `Code Review` and `AI QA` check runs of the head have completed (it runs
  after each check and on every review): the merge decision when no substantive review asks for changes and QA
  passed, otherwise one fix pass. It trusts only check runs of the QA and review callers dispatched on the default
  branch, ignores replies to existing threads, and records each decision after the dispatch. A QA run without a
  verdict comments on the pull request; `skip-head-prefixes` passes QA for aggregating branches such as `release/`.
- **`quality-mode` for the change tasks:** `ai-task.yml` and the `ai-task` action take `quality-mode` (default
  `cycle`). With `separate`, `implement`, `issue-resolve`, and `dependency-update` only develop, run the narrow checks,
  and open the pull request; the reviewer and QA agents and skills are not installed.
- **PR Fix fixes QA findings:** `pr-fix.yml` takes `qa-check-name`; the pass then also fixes the report of the newest
  failing QA check run on the head commit and answers it in one pull request comment.
- pr-gate `feedback-dispatch` takes `qa-check-name`; without it, reviews still dispatch directly as before.

## v1.19.0

Pairs with `fbrissi/ai-skills` `v0.14.1` (the task implementer labels a pull request that needs a person's sign-off with
`ai:needs-approval` instead of `ai:needs-human`); not required.

- **Approval labels for a sign-off without stopping the fixes:** `merge-decision.yml` and `pr-gate` (`merge-gate`) take
  `approval-labels` (default `ai:needs-approval`). A pull request with one of them needs a human approval of its head
  commit (at least one) before a decision, even when it is exempt by base and author. Unlike the PR Fix
  `escalation-label` (`ai:needs-human`), the label never stops a fix pass, so review findings keep being fixed while a
  sign-off (for example on legal text) is pending, and the person's approval of the final head lets the decision run.
- **A stale approval asks again:** Merge Decision mentions the requester once per pull request; it now mentions them
  again when a person approved after that mention and a later commit made the approval stale, so a pull request whose
  fix passes kept pushing after the sign-off no longer waits silently.

## v1.18.0

Requires `fbrissi/ai-skills` `v0.14.0`.

- **Social content:** the default `skills-ref` of `social-content-generate.yml`, `social-content-adjust.yml`,
  `social-content-publish.yml` and the `social-content` action moves to `v0.14.0`: a creative brief per item before the
  copy and a `## Brand` profile section, `copy-guard` warns on a template repeated across a batch, `image-cards`
  composes cards without an image and crops screenshots to a legible region, `video-shorts` refuses frame edges that
  cut UI text, and the review issue shows the text drawn in stories, slides and video scenes. Non-breaking: profiles
  without `## Brand` keep working.

## v1.17.0

Pairs with `fbrissi/ai-skills` `v0.13.2` (agents wait for delegated work before ending a non-interactive run); not
required: the harness check and the prompt rule below apply with any `ai-skills-ref`.

- **Claude Code runs that lose their work now fail:** print mode stops background work (subagents, shells, Monitor
  watches) still running at its wait ceiling after the last turn, drops it, and can still exit 0, so an agent that
  handed its work to a background subagent and ended its turn passed with nothing done (an `issue-resolve` run ended
  green without a branch or pull request). The `claude` harness of `ai-harness` now sets
  `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, removes the `Monitor` tool, runs with `--output-format json`, and fails the
  step on a non-zero exit, a missing JSON result, a result other than `success` or with `is_error`, or a report of
  stopped background tasks. `output-file` keeps the result text, so `pr-gate` and the review readers are unchanged; the
  CLI's stderr goes to the log only. Claude Code moves from 2.1.319 to 2.1.332. This applies to every workflow and
  action that runs `ai-harness` with the `claude` harness.
- **`issue-resolve` without an outcome hands off:** after a successful `issue-resolve` run, the follow-up hands off on
  the issue (`no-pr`) when the issue is still open, no open pull request references it, and no `ai-delivery blocker`
  comment was posted since the run was created (a resume reply or a person's comment does not count).
- **Every task prompt** of `ai-task` tells the agent to run subagents and commands in the foreground, never end its turn
  while one is still running, and end only with the task's outcome.
- **Follow-up profile:** the follow-up job's App token adds `contents: read`, so it reads the delivery profile (status
  labels, Project status field and options) instead of failing with 403 and falling back to the defaults.

## v1.16.1

Requires `fbrissi/ai-skills` `v0.13.1`.

- **Social content:** the default `skills-ref` of `social-content-generate.yml`, `social-content-adjust.yml`,
  `social-content-publish.yml` and the `social-content` action moves to `v0.13.1`: `copy-guard` rejects unsourced
  numbers and relative days in cron-published items and reads the text drawn in media, `video-shorts` draws the
  profile's `video.screen_disclaimer` under product screens and refuses focus boxes that cut UI text, and the review
  issue shows each item's link. Non-breaking: `video.screen_disclaimer` is optional, and profiles without it keep
  rendering with a warning.

## v1.16.0

Requires `fbrissi/ai-skills` `v0.13.0` (platform-policy fixes and the LinkedIn publisher).

- **LinkedIn:** `linkedin` joins the social content platforms. `social-content-generate.yml` and
  `social-content-adjust.yml` run the `linkedin-content` agent when `platforms` names it (not in the default list). In
  `social-content-publish.yml` an `/aprove` on a LinkedIn batch only validates and records it, like Instagram, and a
  scheduled caller with `scheduled-platform: linkedin` publishes up to `linkedin-max` (1) due items per batch and run
  with `linkedin-publish`. New inputs `linkedin-max`, `linkedin-organization-id`, `linkedin-client-id`,
  `linkedin-api-version`, `linkedin-daily-calls`; new optional secrets `LINKEDIN_ORGANIZATION_ID`, `LINKEDIN_CLIENT_ID`,
  `LINKEDIN_CLIENT_SECRET`, `LINKEDIN_REFRESH_TOKEN`; the `social-content` action takes `linkedin-max`.
- **Expired OAuth tokens:** a publisher failure with `invalid_grant` adds a workflow error and an issue-report line
  that the refresh token expired or was revoked (Google consent screens in Testing mode issue 7-day tokens) and must be
  renewed.
- `skills-ref` defaults to `v0.13.0` in the three social content workflows and the action. The publisher notes in the
  issue report also show LinkedIn's call budget, a pending YouTube thumbnail, and a LinkedIn refresh token rotation.

## v1.15.0

Requires `fbrissi/ai-skills` `v0.12.0` (social content agents and skills), already released.

- **Social content workflows:** three new reusable workflows run the `facebook-content`, `instagram-content`, and
  `youtube-content` agents and the deterministic publishers of `fbrissi/ai-skills` (`skills-ref`, default `v0.12.0`).
  - `social-content-generate.yml`: one job per platform (`platforms`, optional `start`, `profile`, `drive-root`,
    `label`), with Node.js 24, ffmpeg, Piper TTS (`piper-tts==1.8.0`), and a media cache, runs the agent in `generate`
    mode through `ai-harness`. The agent step has `continue-on-error`; when it does not open the review issue, a
    deterministic step opens it for each new batch, only after the copy guard and validation pass.
  - `social-content-adjust.yml`: on an `issue_comment` starting with `/adjust`, checks the commenter's real
    permission (`write`, `maintain`, or `admin`, never bots), the label, and the batch markers, runs the platform agent
    in `adjust <issue>` mode, and comments the result.
  - `social-content-publish.yml` (no LLM): `/aprove` approves the current revision; Facebook and YouTube schedule
    natively at once, Instagram is recorded for the scheduled runs, which publish due items of every approved
    Instagram batch. Manual runs (`issue`, `retry`) publish an approved issue again. The state is written back to the
    issue body after every run, the outcome is commented, and the issue is closed when every item is done or stale.
  - Adjust, approve, and manual runs of one issue share the `fbrissi-social-content-<repo>-<issue>` concurrency
    group; scheduled sweeps use `fbrissi-social-content-sweep-<repo>-<issue>`, so they never cancel a waiting command.
    The state write re-reads the issue body, merges per item on the same revision, and writes nothing (commenting the
    run's results instead) when an adjust moved the batch to another revision. `/adjust` is refused, with a reply, on
    an approved batch or one with a scheduled, published, or unknown item, so an adjust never overlaps publishing. The GitHub App is optional (`agent-client-id`, `AGENT_APP_PRIVATE_KEY`); without it the jobs use
    `GITHUB_TOKEN`. Callers grant `contents: read` and `issues: write`.
- **New `social-content` composite action** with the deterministic steps of those workflows (`fetch-skills`,
  `setup-media-tools`, `matrix`, `prompt`, `gate`, `target`, `pending`, `publish`, `save-state`, `report`,
  `adjust-report`, `open-review`), covered by Node tests.

## v1.14.0

Release order: `fbrissi/ai-skills` `v0.11.0` first, then this release.

- **Merge gate counts only the newest run of each check** (`pr-gate` `merge-gate`, used by `merge-decision.yml`):
  `check-runs?filter=latest` is per check suite and each workflow run has its own suite, so a cancelled run that a
  newer run of the same workflow replaced still blocked the merge (`checks not successful ... (cancelled)`). Check runs
  are now grouped by App, workflow file (from the run that owns the suite), and name, and only the newest (latest
  `started_at`, then highest id) is judged; same-named jobs of different workflows stay separate.
- **Unresolved review threads no longer stall a merge silently:** when they are the only gate left and no
  `fix-workflow` run is queued, `merge-gate` sets the new `handoff` output and `merge-decision.yml` runs **Hand Off
  Unresolved Threads**, one `merge-decision` handoff to the requester (`<!-- merge-decision unresolved-threads -->`,
  not repeated while it is open). New `merge-decision.yml` and `pr-gate` input `fix-workflow` (default `pr-fix.yml` in
  the workflow); while a run of it is queued, the pull request could get a pass (new inputs `fix-opt-in-label`,
  `fix-branch-prefixes`, `fix-max-rounds`, `fix-escalation-label`, `fix-ignore-authors`, set like the PR Fix and PR
  Feedback Dispatch callers), and it has review feedback newer than its last fix round, the decision only skips, since
  that pass dispatches it again.
- **Clean grades never dispatch PR Fix** (`pr-gate` `feedback-dispatch`, used by `pr-feedback-dispatch.yml`): a
  `commented` review that is only a clean `★★★★★` grade with no inline comments now always goes to `merge-workflow`,
  even with unresolved threads (the merge gate hands those off). Before, two clean reviews of one head with a thread
  still open dispatched two fix passes at the same moment.
- **Release Note `exempt-paths`** (`release-note.yml`, default empty, so nothing changes until set): a pull request
  that only changes matching paths, for example `*.md docs/* .ai/* .github/*` (documentation, agent configuration,
  CI), and adds no release heading passes with an empty `version`. A file renamed out of a non-exempt path is not
  exempt. Covered by the new `tests/release-note.test.mjs`, which runs the workflow's inline script in scratch
  repositories (CI runs `node --test actions/*/*.test.mjs tests/*.test.mjs`).
- **`ai-skills-ref` default `v0.11.0`** everywhere skills are loaded: `ai-task.yml` and the `ai-task` action (from
  `v0.10.1`), `merge-decision.yml` (from `v0.9.0`), `pr-fix.yml` (from `v0.4.0`), `code-review.yml` (from `v0.2.0`),
  and the `ai-harness` action's `skills-ref` (from `v0.2.0`). Every stage opens the issue's images itself, and the
  milestone pull request is marked ready only with its required checks green. Pin the old ref to keep the old behavior.
  Callers of `pr-fix.yml` (`v0.4.0` -> `v0.11.0`) will notice that the `pr-fix` skill:
  - resolves a review thread that a bot (or its own review) started once its pushed commit fixes the finding; threads
    people started stay open for them;
  - downloads and opens images the feedback points at (ticket attachments, inline images, private GitHub
    `user-attachments` with the job's token) and says so when one cannot be downloaded;
  - runs in `auto` mode when the run is non-interactive (`CI` or `GITHUB_ACTIONS` set), and posts a blocker comment
    on the pull request where it used to ask (for example uncommitted changes).

  Callers of `code-review.yml` (`v0.2.0` -> `v0.11.0`) will notice that the `review-changes` skill:
  - resolves its own earlier threads whose finding the current head fixes (people's threads stay open);
  - reviews large pull requests across several passes: a partial pass publishes a `COMMENT` review with `Covered:` and
    `Not covered:` lines and never approves, even at 5 stars; the review body gains a `Coverage:` line, and approval
    comes once the passes together cover every changed file;
  - adds a security and privacy pass when a change touches authentication, sessions, tokens, permissions, tenancy,
    personal data, secrets, storage, or retention, so such changes can get new findings;
  - downloads and opens the ticket's attachments and inline images instead of skipping them, and compares the change
    against them.

## v1.13.1

Release order: `fbrissi/ai-skills` `v0.10.1` first, then this release.

- **AI Task `ai-skills-ref` default `v0.10.0` -> `v0.10.1`** (the `ai-task.yml` workflow and the `ai-task` action):
  orchestration now checks that the milestone pull request merges cleanly before marking it ready, and leaves a
  conflicting one in draft with a blocker that names the files.

## v1.13.0

Release order: `fbrissi/ai-skills` `v0.10.0` first (its `dependency-updates` and `issue-resolver` open a release when
a bugfix has none), then this release.

- **AI Task `ai-skills-ref` default `v0.9.0` -> `v0.10.0`** (the `ai-task.yml` workflow and the `ai-task` action). The `dependency-update` prompt rule no longer tells the
  agent to wait when there is no release branch: it opens one as the skill says (a milestone named after the next
  version, its release branch from the base branch, and a tracking issue the bugfix pull request closes), and waits
  only when the release branch cannot be created. `issue-resolve` does the same through its agent.
- **Docs:** the orchestrate-on-merge caller example also re-runs the orchestrator for `bugfix/*` pull requests merged
  into `release/*` (a release opened for a bugfix has no other work; the milestone comes from the pull request), and
  the branch model, `issue-resolve`, and `dependency-update` sections describe the new rule. Callers that copied the
  example should add the `bugfix/` head prefix.

## v1.12.0

Release order: `fbrissi/ai-skills` `v0.9.0` first (its `merge-risk` prints the `merge-risk-result:` line this release
reads), then this release.

- **setup-gh:** new composite action that makes `gh` available on any Linux runner. It keeps an installed `gh` (at
  least `min-version` when set, compared part by part), otherwise downloads the pinned official release (2.103.3) for `linux_amd64` or
  `linux_arm64` into `RUNNER_TEMP`, checks its SHA-256, and adds it to the `PATH`, without root. `ai-harness` runs it
  whenever it gets a `github-token`, so agents and skills in `ai-task`, `pr-fix.yml`, `merge-decision.yml`, and
  `code-review.yml` always have `gh` (before, a self-hosted runner without it made the merge decision hold with
  `gh: command not found`). `ai-task.yml` and `pr-fix.yml` run it before their own `gh` steps, and `code-review.yml`
  with `min-version: 2.48.0` for `gh api --slurp`. `release.yml` is unchanged: it would need this release's tag to
  exist before it runs.
- **Merge Decision:** a tooling failure is no longer a permanent HOLD. The new `pr-gate` `merge-outcome` command reads
  the skill's `merge-risk-result: merged | held | not-evaluated` line (older skills: the `PR #<n>: MERGE / HOLD`
  line). Only `merged` or `held` records the `<!-- merge-decision head=<sha> -->` marker; `not-evaluated`, or a failed
  harness without a result, posts a `merge-decision` handoff that mentions the requester with the run link and
  leaves the head undecided. The prompt states that per-run `instructions` (for example from `/ai-resume
  merge-decision <text>`) can only make the decision stricter: never a higher max risk, more base branches, fewer
  approvals, fewer hold labels, or auto-merge.
- **Merge Decision `ai-skills-ref` default `v0.4.0` -> `v0.9.0`.** Callers that keep the default get these
  `merge-risk` changes:
  - Base branches are a list of names or patterns (`release/*`, `release/`) instead of one base branch.
  - The profile may set `Max risk to merge` and `Required human approvals` per base pattern; the first matching row
    wins over the general values.
  - With `Required human approvals: 0` (or the workflow passing 0 for exempt bases and authors), an empty
    `reviewDecision` passes; only `CHANGES_REQUESTED`, or `REVIEW_REQUIRED` from branch protection, holds. Otherwise
    it counts human approvals on the head commit from the reviews, never `reviewDecision` alone.
  - A tooling failure is `NOT EVALUATED` (no HOLD posted), and the output ends with `merge-risk-result:`.
  Pin `ai-skills-ref: v0.4.0` to keep the old behavior (and the old HOLD on tooling failures).
- **AI Delivery:** `merge-decision` is a stage: handoffs and `/ai-resume merge-decision` dispatch `merge-decision.yml`
  with `pr_number`. The resume first posts `<!-- merge-decision redecide -->`; `merge-gate` then allows one new
  decision on a head that already has a decision marker older than that comment (the new record is newer, so it is
  bounded; only bot comments count).
- **AI Task:** `ai-skills-ref` defaults to `v0.9.0` (release notes merge the base branch and pick a version above
  existing tags; bugfix branches start from their release branch).

## v1.11.0

Release order: `fbrissi/ai-skills` `v0.8.1` first, then this release.

- **Portable heredoc delimiters:** `pr-fix.yml`, `merge-decision.yml`, `code-review.yml`, and `release.yml` built
  their `GITHUB_OUTPUT` delimiters with `uuidgen`, which self-hosted runners without util-linux lack (`uuidgen: command
  not found` failed the step). They now read 16 random bytes with `od` from `/dev/urandom`.
- **PR Fix:** a failed pass posts a `pr-fix` handoff on the pull request (marker `<!-- pr-fix failed -->`) that
  mentions the requester and links the run, instead of only failing the check run. New input `merge-workflow`
  (default empty): after a successful pass, it is dispatched with `pr_number` once the check run is complete, so a
  merge decision skipped with `checks still running: PR Fix` is decided again. It needs `Actions: Read and write` on
  the fixer App; one dispatch per pass, so `max-rounds` bounds it. Both run in a new **Follow Up PR Fix** job that uses
  `environment` (for the App key) and mints only what its path needs; **Finish PR Fix** stays without an environment,
  so environment protection never holds the check run open.
- **AI Delivery:** `handoff` supersedes an open handoff of the same stage that has other markers (state
  `superseded`) instead of skipping, so a max-rounds escalation after a failed-pass handoff is still posted with its
  `<!-- pr-fix escalated -->` marker. An open handoff with the same markers is still not repeated.
- **pr-gate:** new `merge-dispatch` command, and `feedback-dispatch`, which holds the routing of PR Feedback Dispatch
  (moved from an inline script, now covered by tests).
- **PR Feedback Dispatch:** a `commented` review that is only a clean `★★★★★` grade (plus `Ticket:` lines), with no
  inline comments and no unresolved thread on the pull request, dispatches `merge-workflow` instead of
  `fix-workflow`. A reviewer that cannot approve its own pull request leaves its approval that way, and the fix pass
  it used to start had nothing to do. Such a review now gets no PR Fix pass: with failing CI, the pull request waits
  like an approved one (the merge gate skips it) until CI or a new review changes. Merge gates and human approval
  rules are unchanged.
- **AI Task:** `app-token-permission-issue-fields` reaches create-github-app-token through the step environment
  (`INPUT_PERMISSION-ISSUE-FIELDS`, which the action reads for every permission) instead of an undeclared input, so
  the runner no longer warns `Unexpected input(s) 'permission-issue-fields'`. `ai-skills-ref` defaults to `v0.8.1`,
  whose refinement skills fill empty Start and Target dates.

## v1.10.0

- **AI Task:** new `dependency-update` task, run by the ai-skills `dependency-updater` agent with the
  `dependency-updates` skill (plus `developer`, `code-reviewer`, and `qa-tester`). It takes the open dependency-bot
  pull requests (and outdated packages when the profile asks), reads release notes and upgrade guides,
  adapts the code, runs the checks and the review and QA cycle, and opens or updates pull requests that supersede the
  bot pull requests, branched like `issue-resolve`: updates that fix a high or critical advisory go to a `hotfix/`
  pull request into the base branch, the rest to a `bugfix/` pull request into the open release branch (or wait for a
  later run when there is none), then stops; the PR Feedback Loop takes over. It needs no `issue` or `milestone`, reads
  `docs/ai/dependency-updates.md` by default, gets `contents` and `pull-requests` write on the App token, and is told
  about the `setup-command` test environment like `implement`. Default caller `ai-dependency-update.yml` (dispatch
  input `requested_by`); `/ai-resume dependency-update` (or `dependency-updater`) resumes it, and the follow-up hands
  off a failed run on a tracking issue.
- **AI Task:** Jira and Sentry credentials reach only the tasks that use them: Jira the delivery and issue tasks,
  Sentry only `issue-intake` and `issue-resolve` (the `ai-task.yml` workflow and the action both filter them), and
  `dependency-update` gets neither, since it installs and runs new third-party package versions. Before, every task
  had them in its environment. The `dependency-update` prompt reuses an earlier pull request only when it is from this
  repository, authored by the run's own App, on a branch with the template's prefix, installs with lifecycle scripts
  off where possible, and never closes, merges, approves, comments on, or pushes to the bot pull requests.
- **Repository:** `.github/workflows/ai-dependency-update.yml` runs the `dependency-update` task on this repository every Tuesday 06:00 UTC (after Dependabot's weekly run) and on demand, with the profile `docs/ai/dependency-updates.md` (`Bugfix release branch: base`: no release branches here, so every update goes to `main`); it is skipped while the `AGENT_APP_CLIENT_ID` variable is empty (a missing private key fails the run), passes only the agent App key and harness keys, and stops at the PR. New `AGENTS.md` (with `CLAUDE.md`) with the commands and rules agents need.
- **AI Task:** `ai-skills-ref` defaults to `v0.8.0`, the ai-skills release with the `dependency-updater` agent.

## v1.9.0

- **AI Task:** the `implement` and `issue-resolve` prompts say when the test environment is already running. The
  workflow passes its `setup-command` to the `ai-task` action as the new `test-environment` input; before, the prompt
  only described the no-environment case, and the agent reported `browser QA skipped: no CI environment` with the
  stack up. Both prompts also ask for the reviewer and QA on every change, documentation-only ones included.
- **AI Task follow-up:** mirrors each issue's final status label on the GitHub Project status field when `project`
  is set, so label moves made by the follow-up (an implement issue back to `ready`) or by an agent that skipped the
  Project show on the board. The field and option map come from the inputs or, when empty, from the delivery
  profile's `Project status field` and `Project status options` lines. The follow-up token gets
  `organization-projects: write` with `project`. New `project`, `project-status-field`, `project-status-options`, and
  `profile` inputs on the `ai-delivery` action. Problems are warnings.

## v1.8.1

- **AI Task:** new `max-send-backs` input (default `3`). The follow-up may send a milestone's issues back to an
  earlier refinement stage (for example readiness review back to technical refinement) only that many times in the
  whole milestone; after that it hands off to the requester to investigate. Counted as `send-backs=N` in the
  dispatch marker; a resume resets it. Also on the `ai-delivery` action.
- **AI Task:** new `app-token-permission-issue-fields` input. Set it to `write` so refinement can set organization
  issue fields (Priority, Effort, Start date, Target date); the narrowed token did not include that permission, so
  readiness review kept sending issues back. The README no longer says `issues: write` is enough.

## v1.8.0

### Added

- `ai-task` action: runs one AI task delivery task (`business-refinement`, `technical-refinement`, `readiness-review`,
  `orchestrate`, or `implement`) with its fbrissi/ai-skills agent. It validates the task and the inputs it requires,
  installs the task's agents and skills (default `ai-skills-ref` `v0.6.0`) plus any extra `skills` and `agents`,
  passes every non-empty parameter explicitly in a non-interactive prompt so the repository profile fills the rest,
  and exports masked Jira credentials only to the harness step. It runs `ai-harness@v1`.
- `ai-task.yml` reusable workflow: creates a GitHub App token scoped per task (`actions: write` only for
  `orchestrate`, `contents` and `pull-requests` write only for `orchestrate` and `implement`,
  `organization-projects: write` only with `project`), checks out with full history and push credentials, commits as
  the App bot, installs dependencies, and runs `ai-task`. Runs are serialized per task and issue, milestone, or source.
- Delivery chaining in `ai-task.yml`: a `follow-up` job with a fresh App token (`actions: write`) reads the issues'
  `status:*` labels after each run and dispatches the next stage (business refinement -> technical refinement ->
  readiness review -> orchestrate) or hands off to a human. Failed, timed-out, or cancelled runs hand off with the run
  link and move an issue stuck in `status:in-progress` back to `status:ready`. New inputs `chain` (default `true`),
  `stage-workflows` (`stage=file` overrides), and `max-auto-dispatches` (loop guard, default `3`); new output
  `milestone`.
- `requested-by` input on `ai-task.yml` and the `ai-task` action (default `github.triggering_actor`, bots ignored):
  the agent and every handoff mention that person, it is stored in the milestone description as
  `<!-- ai-delivery requested-by=<login> -->`, and every chained dispatch passes it on as `requested_by`.
- Handoff comments: mention the requester, explain the blocker, link the questions, and end with
  ``Reply `/ai-resume` (optionally with instructions on the next lines) to continue: <stage> -> <next stage>.``, a
  `<!-- ai-resume ... state=open -->` marker, and a `gh workflow run` fallback.
- `ai-resume.yml` reusable workflow: on `issue_comment` `created`, a comment whose first line is
  `/ai-resume [stage] [instructions]` (the stage may also be a skill or agent alias such as `quality-cycle` or
  `issue-resolver`; by an `OWNER`, `MEMBER`, or `COLLABORATOR` with write, maintain, or admin
  permission; bots are ignored) resumes the named stage, else the newest open handoff of the agent App (or
  `trusted-bots`) on that issue or pull request. It reacts with `eyes`, marks the handoff `state=resumed` before
  dispatching (so a second command cannot run it twice; runs are serialized per issue or pull request), removes
  `ai:needs-human` for `pr-fix`, resets the loop guard, dispatches the stage with the command's `instructions`, then
  reacts with `rocket` and replies with the run link. Without an open handoff or a stage, or without permission, it
  replies with the reason and dispatches nothing. Handoffs with the earlier checkbox still resume.
- `ai-delivery` action: the deterministic `follow-up`, `handoff`, `resume`, and `request-review` steps, with tests.
- `setup-command` input on `ai-task.yml` to install browsers and start the test environment before the agent; the
  `implement` prompt falls back to tests-only QA (PR checks) when no environment is reachable and never escalates for
  that.
- `merge-decision.yml`: `human-approval-exempt-base-prefixes` and `human-approval-exempt-authors` (pull requests
  into a matching base branch, such as a `release/` branch, that are also authored by an exempt author need no human
  approval; the author list defaults to any GitHub App bot, so pull requests by people always need approval) and
  `request-human-review` (default `true`: while approvals are missing, request a review from the flow's requester
  and mention them once). The decision prompt now passes the base branch, the required approvals, and the approval
  rule: with 0 required approvals an empty `reviewDecision` passes and only `CHANGES_REQUESTED` (or
  `REVIEW_REQUIRED` from branch protection) fails; otherwise human approvals on the head commit are counted from the
  reviews, never from `reviewDecision` alone.
- `pr-gate` action: the deterministic `fix-gate`, `fix-record`, `fix-finish`, `merge-gate`, and `merge-record` steps
  of `pr-fix.yml` and `merge-decision.yml`, with tests, so wrappers that load secrets at run time get the same gates
  and markers.
- `pr-feedback-dispatch.yml`: `ignore-reply-authors` skips reply-only reviews (no body, every inline comment a reply)
  by those logins, for setups where one App both reviews and fixes.
- `ai-harness` action: `agents` and `agent` work with OpenCode too. OpenCode agents come from the new
  `opencode-agents-path` (default `plugins/ai-skills/opencode/agent`) or `opencode-agents-local-dir`, are installed
  into `~/.config/opencode/agents`, and the prompt runs with `opencode run --agent <agent>`. The action fails when the
  agent is missing, has `mode: subagent`, or is overridden by the checkout's `.opencode/agent(s)/`, because OpenCode
  would silently fall back to its default agent.
- `branch-sync.yml` reusable workflow: fast-forwards `target` (default `develop`) to `source` (default `main`), with an
  optional GitHub App so the update triggers the target's workflows. It never force-pushes: when the target has
  commits the source does not, it opens or comments on one issue that mentions the pusher and `mention`, and closes it
  after the next successful sync.
  Input `app-token-permission-workflows` (default empty) requests `Workflows` for commits that change
  `.github/workflows/**`; a refused update returns `blocked` and is reported in the sync issue.
- Issue tasks on `ai-task.yml` and the `ai-task` action, run by the `issue-resolver` agent of fbrissi/ai-skills:
  `issue-intake` (reads a source such as Sentry with the `sentry-issues` skill and creates or updates GitHub issues
  labeled `ai:resolve`) and `issue-resolve` (`issue` required: branch, change, quality cycle, pull request, then
  stop; the PR Feedback Loop follows up). New optional `SENTRY_AUTH_TOKEN` secret and `sentry-org` and
  `sentry-base-url` inputs (variables `SENTRY_ORG` and `SENTRY_BASE_URL`); `issue-resolve` gets `contents` and
  `pull-requests` write. A failed run hands off with an `issue-intake` or `issue-resolve` resume (default callers
  `ai-issue-intake.yml` and `ai-issue-resolve.yml`).
- `instructions` input for per-run instructions, appended to the prompt as `Additional instructions for this run:`
  on `ai-task.yml` and the `ai-task` action (`context` stays as a deprecated alias), `pr-fix.yml` and
  `merge-decision.yml` (`prompt-append` stays as a deprecated alias), `code-review.yml` (both harnesses, including
  the OpenCode command form), and the `ai-harness` action. Chained dispatches never pass it on.
- `pr-feedback-dispatch.yml` reusable workflow: on `pull_request_review` and `check_run` events, dispatches the fix
  workflow for `changes_requested` or commented reviews (except from `ignore-authors`) and the merge decision workflow
  for approvals or a successful `merge-check-name` check run, always on the default branch and never for forks.
- `pr-fix.yml` reusable workflow: one AI pass of the `pr-fix` skill on an opted-in (`opt-in-label` or
  `branch-prefixes`) same-repository pull request, pushed with a GitHub App token so CI runs again. Deterministic
  gates skip drafts, forks, and repeated passes on the same head without new feedback; after `max-rounds` it adds
  `escalation-label` and stops. Reports a `PR Fix` check run.
- `merge-decision.yml` reusable workflow: deterministic merge gates (state, `branch-prefixes`, hold labels, conflicts, checks, human
  approvals on the head commit, unresolved threads, one decision per head commit), then the `merge-risk` skill in
  decide mode on the base branch checkout. Holds unless `auto-merge` is on; merges with the App token.

### Changed

- The README examples follow the branch model `feature/*` (into a `release/*`), `release/*` (the milestone branch,
  into `main`), `hotfix/*` (into `main`), and `bugfix/*` (into the open `release/*`), with `main` as the default
  branch: `branch-prefixes: feature/ release/ hotfix/ bugfix/`, `human-approval-exempt-base-prefixes: release/`, and an
  orchestrate-on-merge caller for `feature/*` into `release/*` and `release/*` into `main`. Prefix inputs are free
  lists, so callers can keep older prefixes such as `feat/` while those branches are open.
- The default harness is now `claude` everywhere: `code-review.yml`, `pr-fix.yml`, `merge-decision.yml`, `ai-task.yml`, and the `ai-harness` and `ai-task` actions use Claude Code when the input and `AI_HARNESS` are empty. Set `AI_HARNESS=opencode` to keep OpenCode.
- `ai-task` action and `ai-task.yml` run with `opencode` or `claude`, resolved like every AI workflow: the input, then
  the `AI_HARNESS` variable, then `claude` (and `OPENCODE_MODEL`, `OPENCODE_VARIANT`, `CLAUDE_MODEL`,
  `CLAUDE_EFFORT` the same way). `opencode` requires `opencode-model` in `provider/model` form, plus `openai-api-key`
  for an `openai/` model; `claude` requires `anthropic-api-key` or `claude-code-oauth-token`. New `harness` output.
- `pr-fix.yml` and `merge-decision.yml`: `agents` installs the OpenCode agents of the same names with `opencode`.
- `pr-fix.yml` and `merge-decision.yml` run their gates and markers through `pr-gate` instead of inline scripts; the
  behavior is unchanged.
- `pr-fix.yml` escalation posts a handoff that mentions the requester and offers a `pr-fix` resume instead of only
  asking to remove the label.
- README: setup from zero (App permissions, secrets, variables, labels, project status options, release order), how
  stages chain, resume, QA in CI, stage callers with their dispatch inputs, and PR follow-up for task branches. Issue
  field values only need `issues: write`.
- Documentation: Mermaid diagrams of how the workflows and actions fit together, the PR feedback loop, merge
  decision gates, stage chaining and the follow-up job, resume, issue intake and resolve, and branch sync.

## v1.6.1

### Fixed

- `ai-harness` action: the checkout agent guard also matches the `name:` frontmatter of every `.claude/agents/**/*.md`
  file, because Claude Code identifies agents by that name, not by file name. A checkout file such as
  `.claude/agents/x.md` with `name: nfse-compliance` no longer overrides the installed agent silently.

## v1.6.0

### Added

- `ai-harness` action: `agents`, `agents-path`, and `agents-local-dir` inputs install Claude Code agents (default
  `plugins/ai-skills/agents` from the pinned `skills-repository`) into `~/.claude/agents`, and the `agent` input runs
  the prompt with that agent as the main agent (`claude --agent`), so orchestrator agents can delegate to worker
  agents. Both are Claude-only and fail early with `opencode`. The action also fails when the checkout defines a
  same-named `.claude/agents/<agent>.md` (Claude Code would prefer it) or when `agent` is not installed.

## v1.5.1

### Fixed

- `terraform-permissions` action: quote the `change-pattern` description, whose `mode: auto` text made `action.yml` invalid YAML so every caller failed to load the action.
- `Quality / node-tests` now parses every `actions/*/action.yml`, because actionlint does not check composite action metadata.

## v1.5.0

### Added

- `terraform-permissions.yml` reusable workflow and `terraform-permissions` composite action. They check a repository's Cloudflare permission manifest against its Terraform files and against the real Terraform token, so a missing token permission fails before merge instead of in the HCP Terraform apply.
- `Quality / node-tests` job that runs the action scripts' Node tests.

## v1.4.0

### Changed

- Pin the shared skills to fbrissi/ai-skills `v0.2.0`: the `ai-harness` action's `skills-ref` and `code-review.yml`'s `ai-skills-ref` defaults move from `v0.1.0`, so the review-changes skill resolves linked tickets from any supported provider.

## v1.3.0

### Added

- `code-review.yml` input `save-dependency-cache` (default `false`) to opt back into saving the dependency cache from a review.

### Security

- `code-review.yml` only restores the dependency cache by default and no longer saves it after installing a pull request's dependencies, whose install scripts could otherwise poison the cache that later reviews restore. `node-cache` now applies only with `save-dependency-cache`, because actions/setup-node also saves its cache. Warm the cache from the default branch instead.

## v1.2.1

### Fixed

- Document that callers outside the `fbrissi` account must pass secrets explicitly: `secrets: inherit` does not cross owners, so organization secrets would arrive empty.

## v1.2.0

### Added

- `code-review.yml` accepts the review GitHub App's client ID through the `agent-client-id` input or the `AGENT_APP_CLIENT_ID` variable.

### Changed

- `code-review.yml` scopes the review App token to `contents: read`, `issues: read`, and `pull-requests: write`, so the harness never receives the App's other permissions.

### Deprecated

- The `agent-app-id` input and the `AGENT_APP_ID` variable. They still work when no client ID is set.

## v1.1.0

### Added

- Reusable workflows fall back to the calling repository's configuration variables when an input is empty: `CI_RUNNER` for `runs-on` in every workflow, and `AI_HARNESS`, `OPENCODE_MODEL`, `OPENCODE_VARIANT`, `CLAUDE_MODEL`, `CLAUDE_EFFORT`, and `AGENT_APP_ID` in `code-review.yml`. The review job resolves them inside its `environment`, so environment-level variables work too.

### Changed

- `code-review.yml` no longer requires the `agent-app-id` input when the `AGENT_APP_ID` variable is set.

## v1.0.0

### Added

- `code-review.yml` reusable workflow: reviews a pull request with an AI harness and reports a `Code Review` check run on the PR head commit. Supports OpenCode (Kompass `pr/review` by default) and Claude Code with the `review-changes` skill from a pinned `fbrissi/ai-skills` tag or from the PR base commit, publishes the review through a GitHub App, and verifies that a review was published for the head commit.
- `release-note.yml` reusable workflow: requires a pull request to add exactly one `## vX.Y.Z` heading as the first changelog release, with notes and no existing tag, optionally matching `package.json`.
- `release.yml` reusable workflow: releases the first changelog version of a merged pull request (or a given version), idempotently creates the tag and the GitHub release, optionally waits for the HCP Terraform apply of the commit, dispatches a deploy workflow on the tag, and moves the major tag.
- `ai-harness` action: installs pinned OpenCode 1.19.5 (SHA-256 verified) or Claude Code 2.1.319, installs skills from a pinned repository ref or a local directory, and runs one non-interactive prompt.
- `terraform-cloud-wait` action: waits for the newest HCP Terraform run of a commit to apply.
- Repository quality checks (actionlint, shellcheck, release note), AI code review of its own pull requests, and release orchestration for this repository.
