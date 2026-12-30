# PR Fix

`.github/workflows/pr-fix.yml` runs one pass of the `pr-fix` skill in auto mode on one pull request:

1. **Check PR Fix Gates** skips (successfully, with `skipped: <reason>` in the step summary) unless the pull request
   is open, not a draft, from this repository, opted in (`opt-in-label` or a `branch-prefixes` match), and without
   `escalation-label`. Each pass leaves a `<!-- pr-fix round=N head=<sha> -->` comment; a pass is skipped when one
   exists for the current head and nobody but the fixer has commented or reviewed since. After `max-rounds` passes it
   adds `escalation-label` and posts one [handoff](../delivery/stages.md) that mentions the person who started the flow
   (the `requested-by` marker of the PR's milestone, or of the issues it closes), explains the blocker, and offers a
   `pr-fix` resume (conflicts have their own rounds, see [Conflict rounds](#conflict-rounds)); replying `/ai-resume` (with the [resume caller](../delivery/pause-resume.md#resume)) allows `max-rounds` more: it removes the
   label and posts a `<!-- pr-fix resumed -->` comment, and only rounds after the newest bot escalation or resume
   comment count. Removing the label by hand allows `max-rounds` more only after an escalation comment. Otherwise it creates a `PR Fix` check run on the head commit.
2. **Run PR Fix** checks out the head branch with the App token, commits as the App bot, installs dependencies, and
   runs the harness. It never watches CI or waits for comments: the next review dispatches the next pass. It then
   records the round and fails if the branch was rewritten. When the pull request conflicts with its base (GitHub runs
   no `pull_request` checks on a conflicting head), the prompt asks the pass to merge the base first, and the pass
   fails, so Follow Up hands it off with a merge-the-base blocker, when the pushed head does not contain the base
   commit. A merge decision on a conflicting head leaves it to a `PR Fix` pass already running there.
   When a pass ends `success` without pushing and a check on the head is still red, **Record a pass without a push**
   posts `<!-- pr-fix no-change -->` with the red checks and a classification of what the pass left unfixed:
   `environment` (a limit outside the repository, such as a test environment that cannot run the scenario), `defect`,
   `mixed`, or `unclassified`. The prompt asks the agent to end with one `pr-fix-unfixed: environment|defect: <id>:
   <reason>` line per finding it did not fix. The follow-up below then dispatches the merge decision, which decides on
   the checks or hands the pull request to a person, so a pass that changes nothing is never silent.
3. **Finish PR Fix** completes the check run.
4. **Follow Up PR Fix** (in `environment`, for the App key; after the check run is complete) posts a `pr-fix`
   [handoff](../delivery/stages.md) when the pass failed (for example a runner or credential problem), mentioning the
   requester and linking the run, so the pull request does not wait silently; `/ai-resume` runs the pass again. A
   later escalation supersedes that handoff, so the escalation is still posted. After a successful pass with
   `merge-workflow` set, it dispatches that workflow, so a merge decision skipped while the pass was running
   (`checks still running: PR Fix`) is decided again, also when the pass pushed nothing. Each pass dispatches it at most once, so
   `max-rounds` and `max-conflict-rounds` bound it, and a merge decision never dispatches a fix. The dispatch needs
   `merge-workflow` (for example `merge-decision.yml`) in the caller and `Actions: Read and write` on the fixer App;
   without them a pass that pushes nothing leaves the pull request waiting for the next event.

When the gate itself fails, or the merge decision of a clean head or after a pass cannot be dispatched, **Hand Off Failed Gate** posts one
handoff per commit; see [When a gate fails](pr-feedback-loop.md#when-a-gate-fails).

### Extra rounds and diagnostic mode

`max-rounds` is no longer a wall. When the rounds are used up (or a finding stays open in two rounds in a row), the gate
decides before it escalates:

1. **Clean head**: when the [review verdict](review-verdict.md) decides for the merge decision (every check of the head
   green, QA included, nothing pending, and no review thread open), it outputs `merge` and the **Dispatch Merge Decision** job dispatches `merge-workflow`
   instead of escalating (needs `merge-workflow`). A partial or missing verdict escalates at once: no fix pass completes
   a review.
2. **Diagnostic round**: otherwise one extra round runs with `fix-escalation-model` and `fix-escalation-effort` (Claude
   Code only). It does not start by fixing: it reads the ledger (`<!-- ai-pr-fix-ledger v1 -->`, one comment edited in
   place by the fixer, a table of finding, attempts, and status) and the `<!-- pr-fix progress ... -->` round comments,
   classifies why the pull request does not converge (environment, false positive, conflicting review requirements, or
   a scope too large), and acts: refuses a finding with a reasoned reply, asks for a new review of only the open
   findings, proposes splitting or reverting, or fixes a real defect. It ends with `pr-fix-diagnosis: <class>` and,
   when still stuck, `pr-fix-question: <closed question with options A and B and a recommendation>`.
3. **More rounds** need progress: the previous round changed the head or left fewer open findings than the one
   before. A finding open in two consecutive rounds, or `max-rounds-hard` (default `6`, counting every round), stops
   them. Escalation then shows the `pr-fix-question` of the last diagnostic round in its handoff, not just "read the
   threads". `max-rounds-hard` equal to `max-rounds` keeps the old fixed budget.

Each round comment ends with `<!-- pr-fix progress round=N start=<sha> end=<sha> mode=normal|diagnostic open=<ids> -->`
a `pr-fix-state: settled|open|missing|invalid|failed findings=<n>` line, and `- fixed <id>: ...` / `- refused <id>: ...` /
`- open (environment|defect) <id>: ...` lines, written from the report lines `pr-fix-findings: <id>, <id>` (or `none`),
`pr-fix-fixed: <id>: <what>`, `pr-fix-refused: <id>: <reason>`, and `pr-fix-unfixed: environment|defect: <id>: <reason>`; ids
are compared without case. After a pass that pushes nothing, only a `settled` report reaches the merge decision; a custom
`prompt` or skill that does not print these lines hands the pull request to a person. See
[After a fix pass without a push](review-verdict.md#after-a-fix-pass-without-a-push).
Conflict passes keep their own rounds and never take part in this budget. Before pushing, the fixer runs what failed on
the head (a single scenario with its own filter, the coverage command on the touched files) and says what it could not
run; the default `timeout-minutes` is `40`.

### Conflict rounds

A pass on a pull request that conflicts with its base is a **conflict pass**: it merges the base into the head
(`git merge`, never a rebase or a force-push), resolves every conflict keeping the changes of both sides, and fixes the
rest. Conflict passes are counted apart, with `<!-- pr-fix conflict-round=N head=<sha> -->` (it lists the conflicted
files), against `max-conflict-rounds` (default `2`), and never use up `max-rounds`: conflicts that arrive after the
review, QA, and CI rounds are spent are still repaired. After `max-conflict-rounds` conflict passes the pull request is
escalated like at `max-rounds` (the `escalation-label` and a [handoff](../delivery/stages.md)), but the handoff lists
the conflicted files and asks for the merge of the base. A resume (`/ai-resume`) restarts both counters. The merge
decision dispatches a conflict pass while conflict rounds are left (its `fix-max-conflict-rounds` input), and rates the
risk of the resolution, see [Risk-based human approval](merge-decision.md#risk-based-human-approval).

```yaml
# .github/workflows/pr-fix.yml
name: PR Fix

on:
  workflow_dispatch:
    inputs:
      pr_number:
        description: Pull request number to fix
        required: true
        type: string
      instructions:
        description: Extra instructions for this run only
        required: false
        type: string

permissions: {}

jobs:
  pr-fix:
    name: PR Fix
    uses: fbrissi/github-actions/.github/workflows/pr-fix.yml@v4
    permissions:
      actions: read
      checks: write
      id-token: write
      issues: read
      pull-requests: read
    with:
      pr-number: ${{ inputs.pr_number }}
      branch-prefixes: ai/
      # qa-check-name: "" # without qa.yml
      instructions: ${{ inputs.instructions }}
      node-version: "24"
      install-command: npm ci
    secrets: inherit
```

The caller job must grant `actions: read`: past `max-rounds` the gate lists the Actions runs of the head to tell
whether it is [clean](#extra-rounds-and-diagnostic-mode). A caller that does not grant it gets a startup failure on every
run, with no job and no handoff. The permission is new in v4; granting it while still on v3 changes nothing.

The fixer GitHub App needs `Contents: Read and write`, `Pull requests: Read and write`, `Issues: Read`,
`Actions: Read` (`Read and write` with `merge-workflow`), and `Checks: Read`. When it is not the agent App, add its bot to `trusted-bots` of the
[resume caller](../delivery/pause-resume.md#resume) so its handoffs can be resumed. Do not grant it `Workflows`: GitHub then rejects any push that changes
`.github/workflows/**`.

| Input | Default | Description |
|---|---|---|
| `pr-number` | – (required) | Pull request to fix. |
| `opt-in-label` | `ai:auto-fix` | Label that opts a pull request in. |
| `branch-prefixes` | `""` | Head branch prefixes that also opt a pull request in (`startsWith`), for example `feature/ release/ hotfix/ bugfix/`. |
| `max-rounds` | `3` | Review, QA, and CI fix passes before escalation. |
| `max-rounds-hard` | `6` | Hard cap of rounds, the extra ones past `max-rounds` included (see [Extra rounds](#extra-rounds-and-diagnostic-mode)). |
| `fix-escalation-model`, `fix-escalation-effort` | `""` | Claude Code model and effort of the diagnostic rounds; empty uses the normal ones. |
| `max-conflict-rounds` | `2` | Conflict passes (on a pull request that conflicts with its base) before escalation; counted apart from `max-rounds`. |
| `escalation-label` | `ai:needs-human` | Added at `max-rounds`; blocks further passes while present. |
| `skills` | `pr-fix pr-checks` | Skills installed for the harness. |
| `agents` | `""` | Agents installed for the harness (Claude Code or OpenCode agents of the same name). |
| `prompt` | `""` | Overrides the generated prompt. |
| `instructions` | `""` | Per-run instructions appended to the prompt under `Additional instructions for this run:`. |
| `skill-source` | `ai-skills` | `ai-skills` (at `ai-skills-ref`), `base` (the PR base commit), or `none`. |
| `ai-skills-ref` | `v2` | `fbrissi/ai-skills` tag or SHA used with `ai-skills`. |
| `base-skills-path` | `.rulesync/skills` | Skills directory read from the base commit with `base`. |
| `check-name` | `PR Fix` | Check run name. |
| `merge-workflow` | `""` | Workflow dispatched with `pr_number` after a successful pass, for example `merge-decision.yml`. Needs `Actions: Read and write` on the fixer App. Empty disables it. |
| `qa-check-name` | `AI QA` | QA check run of [`qa.yml`](review-and-qa.md): the pass also fixes the findings in the report of its newest failing run on the head commit and answers them in one pull request comment. Past `max-rounds`, the gate waits for it before a merge decision. Set it to `""` only when [no QA workflow reports one](review-verdict.md#repositories-without-qa). |
| `ignore-authors` | `""` | The `ignore-authors` of the PR Feedback Dispatch caller: past `max-rounds`, their comments never ask for a fix. |
| `review-check-name` | `Code Review` | Check run of the code review whose [verdict](review-verdict.md) the gate reads. Set it to `""` only when the repository has no AI code review. |
| `review-workflow` | `code-review.yml` | File name of the code review caller. |
| `environment` | `pr-fix` | Environment of the fix and follow-up jobs; its secrets are visible to them. |
| `agent-client-id` | `AGENT_APP_CLIENT_ID` | Client ID of the fixer GitHub App. |
| `aws-role-to-assume` | `""` | IAM role ARN assumed through GitHub OIDC to read `secrets-id`; the caller job needs `id-token: write`. See [Secrets from AWS Secrets Manager](../configuration.md#secrets-from-aws-secrets-manager). |
| `aws-region` | `us-east-1` | Region of the role session and of `secrets-id`. |
| `secrets-id` | `""` | Secrets Manager secret (ID or ARN, a JSON object) whose keys stand in for the secrets the caller does not pass. Empty uses only GitHub secrets. |
| `secrets-map` | `""` | `TARGET=SOURCE` lines: which key of the JSON secret feeds each workflow secret; unmapped secrets use their own name. See [Secrets from AWS Secrets Manager](../configuration.md#one-secret-per-organization-and-secrets-map). |
| `repo-secrets-id` | `""` | Secrets Manager secret with only this repository's keys, read in the agent's job with `aws-role-to-assume` for the `runtime-env-keys`. With it, `secrets-id` is no longer read for `RUNTIME_ENV`. See [Repository secrets](../configuration.md#repository-secrets-repo-secrets-id-runtime-env-keys). |
| `runtime-env-keys` | `""` | Comma-, space-, or newline-separated keys of `repo-secrets-id` composed into the [runtime environment](../delivery/runtime-environment.md) (`KEY=value` lines); a non-empty `RUNTIME_ENV` secret wins. Missing keys are skipped. Pass `''` when the run must not get them. |
| `app-role-to-assume` | `""` | IAM role ARN that reads `app-secrets-id`, the GitHub App private keys. With it, only jobs in `publish-environment` that never run the agent or pull request code assume it, and the agent's jobs read only `secrets-id`. Required with `aws-role-to-assume`: the run is refused without it. See [Keep the App keys away from the agent](../configuration.md#keep-the-app-keys-away-from-the-agent-app-role-to-assume). |
| `app-secrets-id` | `""` | Secrets Manager secret with the App private keys, read with `app-role-to-assume`. |
| `app-secrets-map` | `""` | `TARGET=SOURCE` lines for `app-secrets-id`, like `secrets-map`. |
| `publish-environment` | `ai-publish` | GitHub environment of the jobs that read `app-secrets-id` when `app-role-to-assume` is set. |

`harness`, `opencode-plugins` (default `""`), `opencode-model`, `opencode-variant`, `claude-model`, `claude-effort`,
`runs-on` (`CI_RUNNER_PR_FIX`, then `CI_RUNNER`), `timeout-minutes` (`40`), `job-timeout-minutes` (`45`), `node-version`, `node-cache`, `install-command`,
`dependency-cache-path`, `dependency-cache-prefix` (`pr-fix-deps-v1`), `dependency-cache-files`, and
`save-dependency-cache` work as in [Code Review](code-review.md#inputs). Secrets are the same as [Code Review](code-review.md#secrets), plus the
optional [`RUNTIME_ENV`](../delivery/runtime-environment.md). Output: `result` (`fix`, `escalate`, or `skip`).
