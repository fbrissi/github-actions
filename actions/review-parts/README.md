# review-parts

The scripted side of [`code-review.yml`](../../docs/workflows/code-review.md#review-in-parts) with `review-in-parts`. It
is written for that workflow: each command belongs to one of its jobs, and what a job may hold matters as much as what
the command does. [`review-scope`](../review-scope/README.md) decides what is reviewed; this action decides whether it was.

## Commands

| Command | Job | What it does |
|---|---|---|
| `read-record` | trusted, App key | Finds the newest signed record of a complete review of an earlier head. A record that cannot be read only means that every file is reviewed. For a pull request that collects others, it also lists the merged source pull requests and which of them have a signed, approving record of their final head. |
| `fetch` | no secrets | Fetches the base branch and the commits of those reviews, also after a force push or a squash merge. |
| `plan` | no secrets | Chooses `single`, `parts`, or `person`, and uploads the scope. |
| `pack-sources` | install, no secrets | Packs the dependency directories: regular files only. |
| `prepare` | agent | Checks the head, unpacks the sources, and writes the agent's files and prompt. |
| `stage` | agent | Uploads the part result, the outcome of the run, and the opened files. |
| `coverage` | no secrets | Compares the results with the scope: is a second pass or a consolidating agent needed? |
| `conclude` | trusted, App key | Compares them again, checks the queued review against the verdict, and uploads what `ai-publish` may send. |

The inputs of each command are described in [`action.yml`](action.yml).

`stale` is `true` when the pull request has another head or base branch. The caller then discards the review and starts nothing else.

## Part result

```json
{
  "schema": 1,
  "part": "1",
  "filesReviewed": ["src/a.js"],
  "findings": [{ "id": "1-1", "severity": "high", "path": "src/a.js", "line": 3, "title": "...", "body": "...", "evidence": [{ "source": "acme-http", "version": "2.0.0", "path": "lib/client.js", "line": 88 }], "confirmed": true }],
  "notConfirmed": ["..."],
  "failure": null
}
```

The `line` of a finding may be `null` but must be there. `source` is `repository`, or the package name with its
`version`. A result that breaks this contract, or whose run failed, covers nothing. Files that were not assigned to the part are
ignored. The second pass has the part id `missing`.

## What `conclude` publishes

- The concluding agent must end its output with `review-verdict: approve`, `changes`, or `partial`, and queue at most one
  review. An approval with another verdict, or `approve` with another review, publishes nothing.
- With files left after the second pass, the review becomes a comment with one `Not covered:` line, which replaces any
  the agent wrote, the verdict becomes
  `partial`, and no record is signed. Files that the scope marks as `unreadable` always count as left and get no second
  pass.
- The same happens to an approval while a valid part result holds a `confirmed` critical or high finding, unless one line
  of the output or of the review body has the `id` of the finding and at least three words of reason.
- The `verdict` output and the last line of `files/ai-harness-output` in the artifact are the final verdict. The line is
  removed from the review body.

## Tests

```bash
node --test actions/review-parts/*.test.mjs
```
