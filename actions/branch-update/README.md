# branch-update

Brings one branch up to date with another, on demand. The reusable workflow
[`branch-update.yml`](../../docs/workflows/branch-update.md) runs it, and [`branch-update-suggest.yml`](../../docs/workflows/branch-update.md#suggestion-and-branch-update-command)
and [`branch-update-command.yml`](../../docs/workflows/branch-update.md#suggestion-and-branch-update-command) use it to suggest an update on
a failing pull request and to run one when someone comments `/branch-update`. Call it directly to build your own
variant, for example a wrapper that loads the App key and the AI keys at run time from a secret store instead of GitHub
secrets.

| Command | Token | What it does |
|---|---|---|
| `inspect` | none (git only; the checkout needs `fetch-depth: 0` and an `origin` it can fetch) | Fetches `source` and `target` and outputs `status`: `up-to-date` (the target already contains the source), `fast-forward` (the target has no commits of its own), `merge` (both have commits and `git merge-tree` merges them cleanly), or `conflict` (with the conflicting paths in `conflicts`). Writes the commits and files of each side, and the files both changed, to `facts-file`, and outputs the agent `prompt` for `fast-forward` and `merge`. Fails before fetching when the target is protected (see below); reads the default branch from `git ls-remote --symref origin HEAD`. Needs git 2.38 or later. |
| `decide` | none | Reads the harness output (`output-file`) and outputs `decision` from its last `branch-update-result: safe` or `branch-update-result: unsafe` line (`undecided` without one) and `reason`, the report without that line. |
| `plan` | `contents: read`, `pull-requests: read` | For the pull request `pull-request`, plans up to two steps with the compare API. Step 1 (`base`): `base-source` (default `main`) into the pull request's base, only when the base matches `base-prefixes` (default `release/`), is not a protected target, and lacks commits of the source; a base that matches but is protected skips step 1 and says why in `base-skipped`. Step 2 (`head`): the base into the head, when the head lacks commits of the base or step 1 is planned. Closed pull requests, heads in a fork, and a protected head get no plan (`reason`). Outputs `planned`, `base-update`, `base-source`, `base-target`, `base-behind`, `head-update`, `head-source`, `head-target`, `head-behind`, `source-sha`, `base-sha`, `head-sha`, `base-skipped`, and `mentions`: the logins in `Requested by @login` lines of the body, the requested reviewers, and `mention`, never bots, else the author when a person. |
| `suggest` | `contents: read`, `pull-requests: write` | On a `workflow_run` event (read from `GITHUB_EVENT_PATH`) that concluded `failure` and was triggered by `pull_request`, runs `plan` for each pull request of the run and, when something is behind, comments once per state (marker `<!-- branch-update-suggest head=<sha> base=<sha> source=<sha or none> -->`, skipped when a bot already posted it): it mentions `mentions`, says how many commits each branch is behind, that the failing checks may come from that, and how to run `/branch-update`, including that a step that opens a pull request stops the next one until it is merged. Other runs are ignored. Outputs `suggested`, the numbers of the pull requests commented. |
| `command` | `contents: read`, `pull-requests: write` | On an `issue_comment` event: only a new comment on a pull request whose first line is exactly `/branch-update` (trailing spaces allowed), not written by a bot. Reacts `eyes`, checks the commenter has `write`, `maintain`, or `admin`, and runs `plan`. Replies when the permission is missing, the pull request cannot be updated, or nothing is behind; otherwise replies with the steps, the run link, and `base-skipped` when set, and outputs `run=true`, the `plan` outputs, `instructions` (the comment lines after the first), and `mentions` (the commenter first). It never updates a branch: the workflow runs Branch Update for each step. |
| `handoff` | `contents: read`, `pull-requests: write` | After step 1 of a command: reads `base-job` (the step 1 job result), `base-result`, and `base-pull-request-url`, and outputs `run-head=true` only when step 1 succeeded or was skipped and its result is not `pull-request`. When step 1 opened a pull request, comments on the command's pull request (`pull-request`), mentioning `mention`, that step 1 opened #n and step 2 did not run, and to comment `/branch-update` again after #n is merged. |
| `resolve-prompt` | none | Outputs `prompt`, the agent prompt that resolves a `conflict` (from `conflicts`) or an `unsafe` update (from `reason`) with a local `git merge --no-ff`, no rebase and no push, and rates the risk 1-5. `workflows-permission: write` lets it resolve `.github/workflows/**`. |
| `resolve-decide` | none | Reads the harness output (`output-file`): outputs `resolution` (`resolved`, `failed`, or `undecided`, from the last `branch-update-resolution:` line), `risk` (the last `branch-update-risk: 1-5` line), `human` (`true` unless it resolved and the risk is below `human-min-risk`, default 4), and `reason`. |
| `resolve-push` | `contents: write`, `pull-requests: write` (a GitHub App token, created after the agent ran) | In the checkout where the agent merged (or the `agent-repository` path, a repository whose `HEAD` is the agent's merge commit): verifies that `HEAD` is a merge commit of exactly `target-sha` and `source-sha` with a clean tree and no conflict marker in `conflicts`, that the target did not move, then fast-forwards the target (`human: false`, never forced) or pushes `branch-update/<target>-<source>-<sha>` and opens a pull request (`human: true`, or when a repository rule requires one). Outputs `result` (`resolved`, `pull-request`, `stale`, `blocked`, or `failed`) and `pull-request-url`; it also comments on the open pull requests whose head is the target. |
| `apply` | `contents: write`, and `pull-requests: write` to open the rule-required pull request and to comment (a GitHub App token, so the update and the pull request trigger workflows) | Refuses a protected target before any write. Updates the target only when the status is `fast-forward` or `merge`, the decision is `safe`, `dry-run` is not `true`, and neither branch moved since `inspect` (`source-sha`, `target-sha`). A fast-forward updates the ref with `force: false`; a merge uses the merges API with the inspected source SHA (`chore: merge <source> into <target>`). When GitHub refuses the update with a 403 or 422 that names a rule, a protected branch, or a pull request (a ruleset that requires pull requests, for example), opens a pull request `source` → `target` whose head is the source branch itself (no new branch, nothing forced), or reuses the open one with that head and base: its body has the agent report, the inspected SHAs, a `<!-- branch-update-pull-request source=<source> target=<target> -->` marker, and the mentions; the result is `pull-request` and `pull-request-url` its URL. If GitHub also refuses the pull request, or refuses the update for another reason, the result is `blocked`. Outputs `result` and comments it on every open pull request whose head is the target, mentioning the actor and `mention` when nothing was updated directly. The step fails unless the result is `up-to-date`, `fast-forwarded`, `merged`, `dry-run`, or `pull-request`. |

Nothing is ever force-pushed and the safety-review agent never gets a token that can write; the optional resolving agent (`resolve-*` commands, see [Resolving conflicts](../../docs/workflows/branch-update.md#resolving-conflicts)) merges locally with a read-only token, and only `resolve-push` publishes its merge commit: run
`inspect` and `decide` in a read-only job and `apply` in a separate job.

## Protected targets

`protected-targets` (default `main develop`, whitespace-separated) lists branches Branch Update never updates; the
repository's default branch is always refused too, and an empty value protects only the default branch. `inspect` and
`apply` fail with a clear error on such a target before any agent runs or any write, and `plan` (so `suggest` and
`command`) never plans a step into one. Pass the same list to every command. Set it to the branches that must only
change through review, for example a `develop` that mirrors `main`; a repository where `develop` is a working branch
that Branch Update should update passes `main` alone.

## Repository rules

A ruleset or branch protection that requires pull requests refuses the direct update even for a GitHub App that is not
a bypass actor. `apply` then opens (or reuses) the pull request `source` → `target` and ends `pull-request`, a successful
handoff to review. Merge that pull request with a merge commit, so the target keeps the source's commits. With
`GITHUB_TOKEN` instead of an App token, the repository must allow GitHub Actions to create pull requests, and the pull
request does not trigger workflows.

To let safe updates land directly, run `apply` with a token of a dedicated GitHub App that is the only bypass actor
of the rule (for example of the `release/*` ruleset, never of the default branch's) and that no other agent uses.
`branch-update.yml` and `branch-update-command.yml` take it as `apply-client-id` and `APPLY_APP_PRIVATE_KEY`.

## Usage

```yaml
jobs:
  inspect:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    outputs:
      status: ${{ steps.inspect.outputs.status }}
      source-sha: ${{ steps.inspect.outputs.source-sha }}
      target-sha: ${{ steps.inspect.outputs.target-sha }}
      conflicts: ${{ steps.inspect.outputs.conflicts }}
      decision: ${{ steps.decide.outputs.decision }}
      reason: ${{ steps.decide.outputs.reason }}
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - id: inspect
        uses: fbrissi/github-actions/actions/branch-update@v3
        with:
          command: inspect
          source: main
          target: release/x
      - id: review
        if: ${{ steps.inspect.outputs.status == 'fast-forward' || steps.inspect.outputs.status == 'merge' }}
        uses: fbrissi/github-actions/actions/ai-harness@v3
        with:
          prompt: ${{ steps.inspect.outputs.prompt }}
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
      - id: decide
        if: ${{ steps.review.outcome == 'success' }}
        uses: fbrissi/github-actions/actions/branch-update@v3
        with:
          command: decide
          output-file: ${{ steps.review.outputs.output-file }}

  apply:
    needs: inspect
    runs-on: ubuntu-latest
    permissions:
      contents: write
      pull-requests: write
    steps:
      - uses: fbrissi/github-actions/actions/branch-update@v3
        with:
          command: apply
          source: main
          target: release/x
          status: ${{ needs.inspect.outputs.status }}
          source-sha: ${{ needs.inspect.outputs.source-sha }}
          target-sha: ${{ needs.inspect.outputs.target-sha }}
          conflicts: ${{ needs.inspect.outputs.conflicts }}
          decision: ${{ needs.inspect.outputs.decision }}
          reason: ${{ needs.inspect.outputs.reason }}
```

### Suggest and command

`suggest` and `command` only read and comment; the updates are separate Branch Update runs, one per planned step, in
order (`base`, then `head`), each with its own read-only safety review. See
[`branch-update-command.yml`](../../.github/workflows/branch-update-command.yml) for the full chain.

```yaml
jobs:
  command:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    outputs:
      run: ${{ steps.command.outputs.run }}
      base-update: ${{ steps.command.outputs.base-update }}
      base-target: ${{ steps.command.outputs.base-target }}
      head-update: ${{ steps.command.outputs.head-update }}
      head-target: ${{ steps.command.outputs.head-target }}
    steps:
      - id: command
        uses: fbrissi/github-actions/actions/branch-update@v3
        with:
          command: command
          base-source: main
          base-prefixes: release/
```
