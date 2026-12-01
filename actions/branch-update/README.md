# branch-update

Brings one branch up to date with another, on demand. The reusable workflow
[`branch-update.yml`](../../README.md#branch-update) runs it, and [`branch-update-suggest.yml`](../../README.md#suggestion-and-branch-update-command)
and [`branch-update-command.yml`](../../README.md#suggestion-and-branch-update-command) use it to suggest an update on
a failing pull request and to run one when someone comments `/branch-update`. Call it directly to build your own
variant, for example a wrapper that loads the App key and the AI keys at run time from a secret store instead of GitHub
secrets.

| Command | Token | What it does |
|---|---|---|
| `inspect` | none (git only; the checkout needs `fetch-depth: 0` and an `origin` it can fetch) | Fetches `source` and `target` and outputs `status`: `up-to-date` (the target already contains the source), `fast-forward` (the target has no commits of its own), `merge` (both have commits and `git merge-tree` merges them cleanly), or `conflict` (with the conflicting paths in `conflicts`). Writes the commits and files of each side, and the files both changed, to `facts-file`, and outputs the agent `prompt` for `fast-forward` and `merge`. Needs git 2.38 or later. |
| `decide` | none | Reads the harness output (`output-file`) and outputs `decision` from its last `branch-update-result: safe` or `branch-update-result: unsafe` line (`undecided` without one) and `reason`, the report without that line. |
| `plan` | `contents: read`, `pull-requests: read` | For the pull request `pull-request`, plans up to two steps with the compare API. Step 1 (`base`): `base-source` (default `main`) into the pull request's base, only when the base matches `base-prefixes` (default `release/`), is not the default branch or `main`, and lacks commits of the source. Step 2 (`head`): the base into the head, when the head lacks commits of the base or step 1 is planned. Closed pull requests, heads in a fork, and a head that is the default branch get no plan (`reason`). Outputs `planned`, `base-update`, `base-source`, `base-target`, `base-behind`, `head-update`, `head-source`, `head-target`, `head-behind`, `source-sha`, `base-sha`, `head-sha`, and `mentions`: the logins in `Requested by @login` lines of the body, the requested reviewers, and `mention`, never bots, else the author when a person. |
| `suggest` | `contents: read`, `pull-requests: write` | On a `workflow_run` event (read from `GITHUB_EVENT_PATH`) that concluded `failure` and was triggered by `pull_request`, runs `plan` for each pull request of the run and, when something is behind, comments once per state (marker `<!-- branch-update-suggest head=<sha> base=<sha> source=<sha or none> -->`, skipped when a bot already posted it): it mentions `mentions`, says how many commits each branch is behind, that the failing checks may come from that, and how to run `/branch-update`. Other runs are ignored. Outputs `suggested`, the numbers of the pull requests commented. |
| `command` | `contents: read`, `pull-requests: write` | On an `issue_comment` event: only a new comment on a pull request whose first line is exactly `/branch-update` (trailing spaces allowed), not written by a bot. Reacts `eyes`, checks the commenter has `write`, `maintain`, or `admin`, and runs `plan`. Replies when the permission is missing, the pull request cannot be updated, or nothing is behind; otherwise replies with the steps and the run link and outputs `run=true`, the `plan` outputs, `instructions` (the comment lines after the first), and `mentions` (the commenter first). It never updates a branch: the workflow runs Branch Update for each step. |
| `apply` | `contents: write`, and `pull-requests: write` to comment (a GitHub App token, so the update triggers the target's workflows) | Updates the target only when the status is `fast-forward` or `merge`, the decision is `safe`, `dry-run` is not `true`, and neither branch moved since `inspect` (`source-sha`, `target-sha`). A fast-forward updates the ref with `force: false`; a merge uses the merges API with the inspected source SHA (`chore: merge <source> into <target>`). Outputs `result` and comments it on every open pull request whose head is the target, mentioning the actor and `mention` when nothing was updated. The step fails unless the result is `up-to-date`, `fast-forwarded`, `merged`, or `dry-run`. |

Nothing is ever force-pushed, conflicts are never resolved, and the agent never gets a token that can write: run
`inspect` and `decide` in a read-only job and `apply` in a separate job.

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
        uses: fbrissi/github-actions/actions/branch-update@v1
        with:
          command: inspect
          source: main
          target: release/x
      - id: review
        if: ${{ steps.inspect.outputs.status == 'fast-forward' || steps.inspect.outputs.status == 'merge' }}
        uses: fbrissi/github-actions/actions/ai-harness@v1
        with:
          prompt: ${{ steps.inspect.outputs.prompt }}
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
      - id: decide
        if: ${{ steps.review.outcome == 'success' }}
        uses: fbrissi/github-actions/actions/branch-update@v1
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
      - uses: fbrissi/github-actions/actions/branch-update@v1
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
        uses: fbrissi/github-actions/actions/branch-update@v1
        with:
          command: command
          base-source: main
          base-prefixes: release/
```
