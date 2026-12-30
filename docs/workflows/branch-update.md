# Branch Update

`.github/workflows/branch-update.yml` brings one branch up to date with another when a person asks for it, for example
a `release/*` branch that missed a hotfix merged into `main`, or a task branch whose base moved. It never runs on its
own: the caller is a `workflow_dispatch` with the target branch, and the source defaults to `main`. To update several
branches, run it once per branch. A target in `protected-targets` (default `main develop`) or the repository's
default branch is refused with an error before any agent runs or any write.

1. **Inspect** (read-only job): git measures the update. `up-to-date` and `conflict` stop here: nothing is applied
   and no agent runs; a conflict lists the conflicting files and needs a person to merge.
2. **Decide** (same read-only job): for a `fast-forward` or a clean `merge`, an AI agent reads the incoming commits and
   the files both sides changed (dependency manifests, lock files, migrations, CI) and answers
   `branch-update-result: safe` or `unsafe`. The agent has no token that can write.
3. **Apply** (separate job): only a `safe` verdict updates the target, and only if neither branch moved since the
   inspection (`stale` otherwise). A fast-forward updates the ref with `force: false`; otherwise GitHub creates the
   merge commit `chore: merge <source> into <target>`. The result, with the agent report, is in the run summary and in a
   comment on every open pull request whose head is the target; when the target is not updated, the comment mentions
   the person who ran it and `mention`, and the run fails.
   With `resolve-conflicts: true`, a `conflict` or `unsafe` update does not stop here: see
   [Resolving conflicts](#resolving-conflicts).
4. **Pull request fallback**: when GitHub refuses the update because of a repository rule or branch protection (a 403
   or 422 that names a rule, a protected branch, or a pull request, such as a `release/*` ruleset that requires pull
   requests and has no bypass for the App), `apply` opens a pull request `source` → `target` whose head is the source
   branch itself (no new branch, nothing forced), or reuses the open one with that head and base. Its body has the
   agent report, the inspected SHAs, a `<!-- branch-update-pull-request ... -->` marker, and the mentions. The result
   is `pull-request`, with `pull-request-url`, and the run succeeds: the update is handed to review. Merge that pull
   request with a merge commit so the target keeps the source's commits. If GitHub also refuses the pull request, or
   refuses the update for another reason, the result stays `blocked`.

```mermaid
flowchart TD
  run["Run Branch Update<br/>target, source = main"] --> prot{"Target protected?<br/>protected-targets<br/>or default branch"}
  prot -- "yes" --> refused["Error: refused<br/>no agent, no write"]
  prot -- "no" --> inspect{"git inspection"}
  inspect -- "target contains source" --> up["up-to-date"]
  inspect -- "conflicts" --> conflict["conflict<br/>a person merges"]
  inspect -- "fast-forward or clean merge" --> agent["AI safety review<br/>read-only"]
  agent -- "unsafe or no verdict" --> stop["unsafe / undecided<br/>nothing changes"]
  agent -- "safe" --> moved{"Branches moved<br/>since inspection?"}
  moved -- "yes" --> stale["stale<br/>run again"]
  moved -- "no" --> apply["Fast-forward or merge commit<br/>never forced"]
  apply -- "ruleset or protection<br/>requires a pull request" --> pr["Open or reuse PR<br/>source → target<br/>result pull-request"]
  pr -- "PR refused" --> blocked
  apply -- "other refusal" --> blocked["blocked"]
```

```yaml
# .github/workflows/branch-update.yml
name: Branch Update

on:
  workflow_dispatch:
    inputs:
      target:
        description: Branch to bring up to date, for example release/jira-dev-1.
        required: true
        type: string
      source:
        description: Branch brought into the target.
        required: false
        type: string
        default: main
      dry_run:
        description: Inspect and decide, but do not update the target.
        required: false
        type: boolean
        default: false
      instructions:
        description: Extra instructions for the safety review of this run.
        required: false
        type: string

permissions: {}

jobs:
  update:
    uses: fbrissi/github-actions/.github/workflows/branch-update.yml@v4
    permissions:
      contents: write
      id-token: write
      pull-requests: write
    with:
      target: ${{ inputs.target }}
      source: ${{ inputs.source }}
      dry-run: ${{ inputs.dry_run }}
      instructions: ${{ inputs.instructions }}
    secrets:
      AGENT_APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}
      OPEN_AI_TOKEN: ${{ secrets.OPEN_AI_TOKEN }}
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

With a GitHub App (`AGENT_APP_CLIENT_ID` and `AGENT_APP_PRIVATE_KEY`, with `Contents` and `Pull requests` read and
write and allowed to push to the target), the update triggers the target's workflows, such as the Quality Checks of a
task pull request; without one it falls back to `GITHUB_TOKEN`, whose pushes trigger no workflows. The App does not
need to be a bypass actor of the target's rulesets: a rule that requires pull requests ends in the pull request
fallback. With `GITHUB_TOKEN`, that fallback needs the repository setting that allows GitHub Actions to create pull
requests (otherwise `blocked`), and the pull request it opens triggers no workflows.

To let safe updates land directly on a branch whose ruleset requires pull requests, give `apply` its own GitHub App
(`apply-client-id` or the `APPLY_APP_CLIENT_ID` variable, and the `APPLY_APP_PRIVATE_KEY` secret) and make that App
the only bypass actor (`Always allow`) of the `release/*` rulesets, never of the default branch's. Only the `apply`
job uses it, after a `safe` verdict, so the Apps of the other agents (implement, fix, review) stay blocked by the rules.
It needs `Contents` and `Pull requests` read and write (plus `Workflows` with `app-token-permission-workflows: write`)
and no webhook. Without the bypass the update still ends in the pull request fallback. Set both or neither: one
without the other fails `apply`; with neither, `apply` uses the agent App as before.

| Input | Default | Description |
|---|---|---|
| `target` | required | Branch brought up to date. |
| `source` | `main` | Branch brought into the target. |
| `dry-run` | `false` | Inspect and decide without updating the target (`dry-run` result). |
| `resolve-conflicts` | `false` | Let an agent resolve a `conflict` or `unsafe` update ([below](#resolving-conflicts)). |
| `resolve-human-min-risk` | `4` | Integer 1-5. A resolution rated at or above it opens a pull request for a person instead of updating the target. |
| `instructions` | `""` | Appended to the agent prompt (also of the resolving agent); they cannot let the safety review write. |
| `mention` | `""` | Logins also mentioned when the target is not updated directly (bots are never mentioned). |
| `protected-targets` | `main develop` | Whitespace-separated branches never updated; a target in the list, or the repository's default branch, fails the inspection before any agent runs or any write. Empty protects only the default branch. |
| `harness`, `opencode-model`, `opencode-variant`, `claude-model`, `claude-effort` | the `AI_HARNESS`, `OPENCODE_*`, and `CLAUDE_*` variables | Agent settings, as in [Merge Decision](merge-decision.md). |
| `environment` | `""` | GitHub environment of both jobs, when the harness or App keys live in one (for example `code-review`). |
| `agent-client-id` | `AGENT_APP_CLIENT_ID` | Client ID of the App that updates the target. |
| `app-token-permission-workflows` | `""` | Set to `write` when the App has `Workflows: Read and write`, so updates that bring in `.github/workflows/**` changes are accepted. |
| `runs-on` | `CI_RUNNER_BRANCH_UPDATE`, then `CI_RUNNER`, then `ubuntu-latest` | Runner label, or a JSON `runs-on` value (`{"group":"..."}`). |
| `timeout-minutes`, `job-timeout-minutes` | `15`, `25` | Agent run time and inspect job timeout. |
| `aws-role-to-assume` | `""` | IAM role ARN assumed through GitHub OIDC to read `secrets-id`; the caller job needs `id-token: write`. See [Secrets from AWS Secrets Manager](../configuration.md#secrets-from-aws-secrets-manager). |
| `aws-region` | `us-east-1` | Region of the role session and of `secrets-id`. |
| `secrets-id` | `""` | Secrets Manager secret (ID or ARN, a JSON object) whose keys stand in for the secrets the caller does not pass. Empty uses only GitHub secrets. |
| `secrets-map` | `""` | `TARGET=SOURCE` lines: which key of the JSON secret feeds each workflow secret; unmapped secrets use their own name. See [Secrets from AWS Secrets Manager](../configuration.md#one-secret-per-organization-and-secrets-map). |
| `app-role-to-assume` | `""` | IAM role ARN that reads `app-secrets-id`, the GitHub App private keys. With it, only jobs in `publish-environment` that never run the agent or pull request code assume it, and the agent's jobs read only `secrets-id`. Required with `aws-role-to-assume`: the run is refused without it. See [Keep the App keys away from the agent](../configuration.md#keep-the-app-keys-away-from-the-agent-app-role-to-assume). |
| `app-secrets-id` | `""` | Secrets Manager secret with the App private keys, read with `app-role-to-assume`. |
| `app-secrets-map` | `""` | `TARGET=SOURCE` lines for `app-secrets-id`, like `secrets-map`. |
| `publish-environment` | `ai-publish` | GitHub environment of the jobs that read `app-secrets-id` when `app-role-to-assume` is set. |

Secrets: `AGENT_APP_PRIVATE_KEY` and `APPLY_APP_PRIVATE_KEY` (optional) and the harness keys (`ANTHROPIC_API_KEY` or
`CLAUDE_CODE_OAUTH_TOKEN` for `claude`, `OPEN_AI_TOKEN` for `opencode`). Outputs: `status`, `decision`, `result` (`up-to-date`,
`fast-forwarded`, `merged`, `resolved`, `dry-run`, `pull-request`, `conflict`, `unsafe`, `undecided`, `stale`, or `blocked`; the
first five, `resolved`, and `pull-request` succeed), and `pull-request-url` (the pull request of a `pull-request` result). Runs are serialized
per target branch. Wrappers that load secrets at run time can use the [`branch-update`](../../actions/branch-update/README.md)
action directly.

### Resolving conflicts

By default a `conflict` (the branches conflict) or an `unsafe` verdict stops the update for a person. With
`resolve-conflicts: true` the apply job no longer fails on them and a **Resolve Conflicts** job runs instead (never on
`dry-run`, and never for a target in `protected-targets` or the default branch, which are refused before any agent
runs: `main` stays with a person):

1. The agent runs with a read-only token on a checkout of the inspected target commit, with no persisted credentials.
   It merges the inspected source with `git merge --no-ff` (a merge commit, never a rebase, squash, amend, or
   force-push), resolves the conflicts keeping the changes of both sides (regenerating migrations, lock files, and
   generated files), runs the narrow checks, and rates the risk of the resolution from 1 to 5 (conflicted files, size of
   the diff added over a plain merge, the path floors of `docs/ai/merge-risk.md`). It ends with
   `branch-update-resolution: resolved | failed` and `branch-update-risk: <1-5>`. The instructions of the run
   (for `/branch-update`, the lines after the command) are added to its prompt.
2. Only then is the App token created (`contents` write, `pull-requests` write, and `workflows` write only when
   `app-token-permission-workflows` is `write`; otherwise the agent is told to report a merge that touches
   `.github/workflows/**` as failed). The workflow checks that `HEAD` is a merge commit of exactly the inspected target
   and source commits, with a clean tree and no conflict marker left in the conflicted files, and that the target did not
   move (`stale` otherwise).
3. A resolved merge rated **below** `resolve-human-min-risk` fast-forwards the target (the result is `resolved`, and
   the open pull requests whose head is the target get a comment); if a repository rule requires a pull request it
   goes to review as below. A resolution rated **at or above** it, without a risk, or that the checks do not support,
   is pushed to a new branch `branch-update/<target>-<source>-<sha>` and opened as a pull request for a person (the
   result is `pull-request`, with `pull-request-url`, and the run succeeds); the target is never touched. A resolution
   the agent reports as failed leaves the original `conflict` or `unsafe` result, and the run fails as before.

`/branch-update` has the same behavior through `branch-update-command.yml` (`resolve-conflicts`,
`resolve-human-min-risk`). Its first line is exactly `/branch-update`; **every following line, including blank lines
and CRLF endings, up to 2000 characters, is passed as `instructions` to both steps**: the safety review and, when
`resolve-conflicts` is on, the resolving agent. For example:

```text
/branch-update
Keep both sides of ApiComposition.ts and renumber the migration to the next free number.
Run the unit tests of the touched modules before you finish.
```


## Suggestion and branch update command

A task pull request (`feature/*` into `release/*`) can fail its checks only because its branches are behind: a hotfix
merged into `main` never reached the release branch, or the release moved after the task branch was cut. Nothing
updates branches on its own; two reusable workflows suggest the update and let a person run it:

- **`branch-update-suggest.yml`** runs on `workflow_run` (`completed`) of the repository's quality workflow. When the
  run concluded `failure` and was triggered by `pull_request`, it plans each pull request of the run and, when
  something is behind, comments once per state (head, base, and source SHAs in the marker
  `<!-- branch-update-suggest ... -->`). The comment mentions the responsible people (logins in `Requested by @login`
  lines of the pull request body, its requested reviewers, and `mention`, never bots; else the author when a person),
  says how many commits each branch is behind, that the failing checks may come from that, that commenting
  `/branch-update` runs the update, and that a step that opens a pull request waits for it to be merged.
- **`branch-update-command.yml`** runs on `issue_comment` (`created`). The `command` job accepts only a pull request
  comment whose first line is exactly `/branch-update`, by a person with `write`, `maintain`, or `admin`, reacts
  `eyes`, plans again, and replies with the steps and the run link (or with why nothing runs). Then each planned step is
  one call to [`branch-update.yml`](#), with the comment's next lines as its `instructions` and the
  commenter plus the responsible people as `mention`:
  1. **`base`**: `base-source` (`main`) into the pull request's base, only when the base matches `base-prefixes`
     (`release/`) and lacks commits of the source. The default branch and `protected-targets` (`main develop`) are
     never updated: a matching base that is protected skips step 1, and the reply and the suggestion say why. When a
     repository rule requires a pull request for the base, step 1 opens (or reuses) the pull request `main` → base and
     ends `pull-request`.
  2. **`head`**: the base into the pull request's head, when the head lacks commits of the base or step 1 ran. The
     `handoff` job decides: step 2 runs only when step 1 was not needed or succeeded without opening a pull request. A
     step 1 that ends `conflict`, `unsafe`, `undecided`, `stale`, or `blocked` fails and stops it; a step 1 that ends
     `pull-request` also stops it, and the task pull request gets a comment that step 1 opened #n and that someone
     comments `/branch-update` again after #n is merged.

Closed pull requests, pull requests from forks, and pull requests whose head is protected are never planned. Each Branch Update comments its result on the
open pull requests whose head is its target (step 2 on the task pull request); the run summary has both.

```mermaid
flowchart TD
  fail["Quality workflow fails<br/>on a pull request"] --> plan1{"Behind?<br/>base vs main, head vs base"}
  plan1 -- "no, or closed or fork" --> quiet["No comment"]
  plan1 -- "yes, new state" --> suggest["Suggestion comment<br/>mentions the responsible people"]
  suggest --> cmd["Person comments /branch-update<br/>optional instructions"]
  cmd --> perm{"write, maintain,<br/>or admin?"}
  perm -- "no" --> deny["Reply: permission needed"]
  perm -- "yes" --> plan2{"Plan again"}
  plan2 -- "nothing behind" --> none["Reply: nothing to update"]
  plan2 -- "base protected" --> skip1["Step 1 skipped<br/>reason in the reply"]
  skip1 --> step2
  plan2 -- "base behind main" --> step1["Step 1: Branch Update<br/>main → release base<br/>AI safety review"]
  plan2 -- "only head behind" --> step2["Step 2: Branch Update<br/>base → head<br/>AI safety review"]
  step1 -- "updated or up to date" --> step2
  step1 -- "ruleset requires a PR" --> prstep["PR main → base opened<br/>step 2 skipped<br/>comment: merge it, then<br/>/branch-update again"]
  step1 -- "conflict, unsafe, undecided,<br/>stale, or blocked" --> stop["Stop: step 2 skipped<br/>a person decides"]
  step2 -- "updated" --> rerun["The push re-runs<br/>the pull request checks"]
  step2 -- "not updated" --> stop2["Result comment<br/>mentions the people"]
```

One caller handles both events; its jobs are gated by `github.event_name`, and the workflow name in `workflow_run`
must be the exact `name:` of the quality workflow:

```yaml
# .github/workflows/branch-update-command.yml
name: Branch Update Command

on:
  workflow_run:
    workflows: [Quality Checks]
    types: [completed]
  issue_comment:
    types: [created]

permissions: {}

jobs:
  suggest:
    if: ${{ github.event_name == 'workflow_run' }}
    uses: fbrissi/github-actions/.github/workflows/branch-update-suggest.yml@v4
    permissions:
      contents: read
      id-token: write
      pull-requests: write
    secrets:
      AGENT_APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}

  command:
    if: ${{ github.event_name == 'issue_comment' && github.event.issue.pull_request && startsWith(github.event.comment.body, '/branch-update') }}
    uses: fbrissi/github-actions/.github/workflows/branch-update-command.yml@v4
    permissions:
      contents: write
      id-token: write
      pull-requests: write
    secrets:
      AGENT_APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}
      OPEN_AI_TOKEN: ${{ secrets.OPEN_AI_TOKEN }}
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

`workflow_run` and `issue_comment` always run the caller from the default branch, so a pull request cannot change it.
With a GitHub App (`AGENT_APP_CLIENT_ID` and `AGENT_APP_PRIVATE_KEY`), the comments come from the App and the updates
trigger the updated branches' workflows; without one, `GITHUB_TOKEN` comments and updates, and its pushes trigger no
workflows.

Inputs of `branch-update-suggest.yml`:

| Input | Default | Description |
|---|---|---|
| `base-source` | `main` | Branch brought into the pull request's base in step 1. |
| `base-prefixes` | `release/` | Whitespace-separated prefixes of the bases step 1 may update; the default branch never is. |
| `protected-targets` | `main develop` | Whitespace-separated branches never updated, besides the default branch: a protected base skips step 1 (the suggestion says why), a protected head gets no suggestion. Empty protects only the default branch. |
| `mention` | `""` | Logins always mentioned besides the responsible people (bots are never mentioned). |
| `agent-client-id` | `AGENT_APP_CLIENT_ID` | Client ID of the App that comments; `GITHUB_TOKEN` without the App key. |
| `environment` | `""` | GitHub environment of the job, when the App key lives in one. |
| `runs-on` | `CI_RUNNER`, then `ubuntu-latest` | Runner label, or a JSON `runs-on` value (`{"group":"..."}`). |
| `aws-role-to-assume` | `""` | IAM role ARN assumed through GitHub OIDC to read `secrets-id`; the caller job needs `id-token: write`. See [Secrets from AWS Secrets Manager](../configuration.md#secrets-from-aws-secrets-manager). |
| `aws-region` | `us-east-1` | Region of the role session and of `secrets-id`. |
| `secrets-id` | `""` | Secrets Manager secret (ID or ARN, a JSON object) whose keys stand in for the secrets the caller does not pass. Empty uses only GitHub secrets. |
| `secrets-map` | `""` | `TARGET=SOURCE` lines: which key of the JSON secret feeds each workflow secret; unmapped secrets use their own name. See [Secrets from AWS Secrets Manager](../configuration.md#one-secret-per-organization-and-secrets-map). |

Secrets: `AGENT_APP_PRIVATE_KEY` (optional). Output: `suggested`, the numbers of the pull requests commented.

Inputs of `branch-update-command.yml`:

| Input | Default | Description |
|---|---|---|
| `base-source`, `base-prefixes`, `protected-targets` | `main`, `release/`, `main develop` | As in `branch-update-suggest.yml`; `protected-targets` is also passed to each Branch Update step. |
| `mention` | `""` | Logins also mentioned when a step does not update its branch, besides the commenter and the responsible people. |
| `harness`, `opencode-model`, `opencode-variant`, `claude-model`, `claude-effort` | the `AI_HARNESS`, `OPENCODE_*`, and `CLAUDE_*` variables | Agent settings of each safety review, passed to `branch-update.yml`. |
| `agent-client-id` | `AGENT_APP_CLIENT_ID` | Client ID of the App that replies and updates the branches. |
| `apply-client-id` | `APPLY_APP_CLIENT_ID` | Client ID of a dedicated App that only updates the branches (with `APPLY_APP_PRIVATE_KEY`), passed to each Branch Update step; the replies stay with the agent App. |
| `resolve-conflicts`, `resolve-human-min-risk` | `false`, `4` | Passed to each Branch Update step: an agent resolves a `conflict` or `unsafe` step ([below](#resolving-conflicts)). The instructions after `/branch-update` reach the resolving agent too. |
| `app-token-permission-workflows` | `""` | `write` when the App has `Workflows: Read and write`, so updates that bring in `.github/workflows/**` changes are accepted. |
| `environment` | `""` | GitHub environment of every job, when the harness or App keys live in one. |
| `runs-on` | `CI_RUNNER`, then `ubuntu-latest` | Runner label, or a JSON `runs-on` value (`{"group":"..."}`). |
| `timeout-minutes`, `job-timeout-minutes` | `15`, `25` | Agent run time and inspect job timeout of each step. |
| `aws-role-to-assume` | `""` | IAM role ARN assumed through GitHub OIDC to read `secrets-id`; the caller job needs `id-token: write`. See [Secrets from AWS Secrets Manager](../configuration.md#secrets-from-aws-secrets-manager). |
| `aws-region` | `us-east-1` | Region of the role session and of `secrets-id`. |
| `secrets-id` | `""` | Secrets Manager secret (ID or ARN, a JSON object) whose keys stand in for the secrets the caller does not pass. Empty uses only GitHub secrets. |
| `secrets-map` | `""` | `TARGET=SOURCE` lines: which key of the JSON secret feeds each workflow secret; unmapped secrets use their own name. See [Secrets from AWS Secrets Manager](../configuration.md#one-secret-per-organization-and-secrets-map). |
| `app-role-to-assume` | `""` | IAM role ARN that reads `app-secrets-id`, the GitHub App private keys. With it, only jobs in `publish-environment` that never run the agent or pull request code assume it, and the agent's jobs read only `secrets-id`. Required with `aws-role-to-assume`: the run is refused without it. See [Keep the App keys away from the agent](../configuration.md#keep-the-app-keys-away-from-the-agent-app-role-to-assume). |
| `app-secrets-id` | `""` | Secrets Manager secret with the App private keys, read with `app-role-to-assume`. |
| `app-secrets-map` | `""` | `TARGET=SOURCE` lines for `app-secrets-id`, like `secrets-map`. |
| `publish-environment` | `ai-publish` | GitHub environment of the jobs that read `app-secrets-id` when `app-role-to-assume` is set. |

Secrets: `AGENT_APP_PRIVATE_KEY` and `APPLY_APP_PRIVATE_KEY` (optional) and the harness keys (`ANTHROPIC_API_KEY` or
`CLAUDE_CODE_OAUTH_TOKEN` for `claude`, `OPEN_AI_TOKEN` for `opencode`). Outputs: `run` (`true` when the command was accepted and something was
behind), `base-result`, and `head-result` (the Branch Update `result` of each step, empty when it did not run;
`base-result` `pull-request` stops step 2), and `base-pull-request-url` (the pull request step 1 opened or reused). The
caller job needs `contents: write` and `pull-requests: write`, because the nested Branch Update jobs need them.
