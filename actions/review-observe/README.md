# review-observe

Records what the [v4 review rules](../../docs/workflows/review-verdict.md) would decide next to what a v3 gate decided,
and reports on the records. The reusable workflows run it when the `AI_REVIEW_OBSERVE` variable is `true`. How to use it
and read the report: [Review Observation](../../docs/workflows/review-observation.md).

| File | What it holds |
|---|---|
| `decide.mjs` | What v3 decided, and the v4 decision: `decideReview` and the v4 fact readers of `pr-gate`, unchanged, with the steps the v4 gates put around them. Removed when v4 replaces the v3 gates. |
| `records.mjs` | The only fields and values a record may have. The writer and the report both check it. |
| `main.mjs` | The commands. The work runs in a child process with a limit of 20 seconds, and the action always succeeds. |
| `report.mjs` | The report a maintainer runs. |

## Commands

| Command | Runs after | Record |
|---|---|---|
| `gate` | `pr-gate` `quality-join`, `feedback-dispatch` with `qa-check-name`, `fix-gate`, or `merge-gate`, with the same `decision-file` | The v3 and the v4 decision |
| `agent` | an agent run of the code review | Time, cost, tokens, and the size of the change |
| `coverage` | `review-parts` `conclude` | None: the `causes` output says why the review is partial, and `coverage` counts the files not seen being opened |
| `review` | the end of the code review | Verdict, causes, parts, and time, and the artifact that proves the verdict |
| `fix` | `pr-gate` `fix-record` | Whether the pass settled every finding |

The inputs of each command are described in [`action.yml`](action.yml).

Outputs: `verdict` (`agent`), `causes` (`agent`, `coverage`), and `coverage` (`coverage`). Only later steps of the observation read them.

It needs no permission of its own. `gate` reads the pull request, its reviews, comments, checks, statuses, and Actions
runs with `github-token`; what the token cannot read is recorded as unknown.

## Example

A workflow that calls `pr-gate` itself can be observed too:

```yaml
      - uses: fbrissi/github-actions/actions/pr-gate@v3
        with:
          command: quality-join
          # ...
          decision-file: ${{ vars.AI_REVIEW_OBSERVE == 'true' && format('{0}/pr-gate-decision.json', runner.temp) || '' }}

      - if: ${{ vars.AI_REVIEW_OBSERVE == 'true' }}
        continue-on-error: true
        timeout-minutes: 1
        uses: fbrissi/github-actions/actions/review-observe@v3
        with:
          command: gate
          decision-file: ${{ format('{0}/pr-gate-decision.json', runner.temp) }}
```
