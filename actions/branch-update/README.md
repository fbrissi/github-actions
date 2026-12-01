# branch-update

Brings one branch up to date with another, on demand. The reusable workflow
[`branch-update.yml`](../../README.md#branch-update) runs it; call it directly to build your own variant, for example a
wrapper that loads the App key and the AI keys at run time from a secret store instead of GitHub secrets.

| Command | Token | What it does |
|---|---|---|
| `inspect` | none (git only; the checkout needs `fetch-depth: 0` and an `origin` it can fetch) | Fetches `source` and `target` and outputs `status`: `up-to-date` (the target already contains the source), `fast-forward` (the target has no commits of its own), `merge` (both have commits and `git merge-tree` merges them cleanly), or `conflict` (with the conflicting paths in `conflicts`). Writes the commits and files of each side, and the files both changed, to `facts-file`, and outputs the agent `prompt` for `fast-forward` and `merge`. Needs git 2.38 or later. |
| `decide` | none | Reads the harness output (`output-file`) and outputs `decision` from its last `branch-update-result: safe` or `branch-update-result: unsafe` line (`undecided` without one) and `reason`, the report without that line. |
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
