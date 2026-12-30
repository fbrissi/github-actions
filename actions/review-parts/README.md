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

## Inputs

| Input | Required | Default | Description |
|---|---|---|---|
| `command` | yes |  | `read-record`, `fetch`, `plan`, `pack-sources`, `prepare`, `stage`, `coverage`, or `conclude`. |
| `github-token` | no |  | `read-record`, `prepare`, `coverage`, `conclude`: token that reads the pull request (and the check runs for `read-record`). |
| `app-private-key` | no |  | `read-record`, `conclude`: private key of the review App, which signs the review record. Only for jobs that never run an agent or pull request code. |
| `pr-number` | no |  | Pull request number. |
| `head-sha` | no |  | Head commit under review. When the pull request has another head, the `stale` output is `true` and nothing else is done. |
| `head-ref` | no |  | `fetch`, `prepare`: head branch name. |
| `base-ref` | no |  | `fetch`, `prepare`, `coverage`, `conclude`: base branch name. A pull request that has another one is `stale` too. |
| `base-sha` | no |  | `fetch`, `prepare`: base commit. |
| `check-name` | no | `Code Review` | `read-record`: name of the check run that holds the record. |
| `record` | no |  | `fetch`: the `record` output of `read-record`. |
| `sources` | no |  | `fetch`: the `sources` output of `read-record`. |
| `scope-path` | no |  | `plan`: `scope-path` of review-scope. |
| `record-path` | no |  | `plan`: `record-path` of review-scope. |
| `mode` | no |  | `prepare`, `coverage`: the `mode` output of `plan`. |
| `prefix` | no |  | `prepare`, `stage`, `coverage`, `conclude`: the `prefix` output of `plan`, which starts the name of every part result. |
| `scope-artifact-id` | no |  | `prepare`, `coverage`, `conclude`: the `scope-artifact-id` output of `plan`. |
| `agent` | no | `part` | `prepare`: `part`, `missing` (the second pass), or `consolidate`. |
| `part` | no |  | `prepare`, `stage`: part id; `missing` for the second pass. |
| `harness` | no |  | `prepare`: harness of the agent. |
| `opencode-model` | no |  | `prepare`: model of the `opencode` harness, which needs one. |
| `instructions` | no |  | `prepare`: per-run instructions of the caller. |
| `base-skills-path` | no |  | `prepare`: skills directory read from the base commit. Empty extracts none. |
| `source-paths` | no |  | `pack-sources`, `prepare`: directories with dependency sources, one per line, relative to the checkout or starting with `~/`. |
| `sources-artifact-id` | no |  | `prepare`: the `sources-artifact-id` output of `pack-sources`. Empty when there are no sources. |
| `sources-status` | no |  | `prepare`: `installed`, `cached`, `fork`, `none`, or `failed`. |
| `outcome` | no |  | `stage`: outcome of the harness step. |
| `result-file` | no |  | `stage`: the `result-file` output of `prepare`. |
| `output-file` | no |  | `stage`: output file of the harness. |
| `opened-files-file` | no |  | `stage`: opened files file of the harness. |
| `agent-artifact` | no |  | `conclude`: artifact `ai-publish` `collect` uploaded for the agent that concluded the review. |
| `artifact` | no |  | `conclude`: name of the artifact with what may be published, for `ai-publish` `publish`. |

## Outputs

| Output | Description |
|---|---|
| `stale` | `true` when the pull request has another head or base branch: discard the review and start nothing else. |
| `record` | `read-record`: the record of the last complete review (JSON), or empty. `conclude`: the signed text for the check run, or empty. |
| `sources` | `read-record`: the reviews of the pull requests merged into this one's branch (JSON), or empty. |
| `previous-review-path` | `fetch`: file with the record, for review-scope. |
| `source-reviews-path` | `fetch`: file with the source reviews, for review-scope. |
| `mode` | `plan`: `single`, `parts`, or `person`. |
| `reason` | `plan`: why a person has to decide, with `person`. |
| `parts` | `plan`: JSON array of the part ids, for a job matrix. |
| `prefix` | `plan`: start of the name of every part result. |
| `started-at` | `plan`: when the review started. |
| `scope-artifact-id` | `plan`: artifact with the scope and its record. |
| `sources-artifact-id` | `pack-sources`: artifact with the sources. |
| `prompt` | `prepare`: prompt of the agent. |
| `instructions` | `prepare`: instructions of the agent. |
| `result-file` | `prepare`: file the agent writes its part result to. |
| `skills-dir` | `prepare`: skills directory of the base commit, with `base-skills-path`. |
| `second-pass` | `coverage`: `true` when files need one more pass. |
| `consolidate` | `coverage`: `true` when a consolidating agent must conclude the review. |
| `verdict` | `conclude`: `approve`, `changes`, or `partial`, after the coverage check. |

`stale` is `true` when the pull request has another head or base branch. The caller then discards the review and starts nothing else.

## Permissions

What `github-token` needs. The other commands call no GitHub API with it.

| Command | Permissions |
|---|---|
| `read-record` | `checks: read`, `contents: read`, `pull-requests: read` |
| `prepare`, `coverage` | `pull-requests: read` |
| `conclude` | `pull-requests: read` |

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
