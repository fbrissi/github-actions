# runtime-env

Exports a dotenv blob of development-only runtime variables to the following steps of the job. Every value is
registered with `::add-mask::` first, then each line is written to `GITHUB_ENV` with a random heredoc delimiter, so
values with `=`, quotes, or JSON stay intact. Values are never printed: the step logs the exported names only, and
errors name the line number only. Empty or blank input does nothing.

`ai-task.yml`, `qa.yml`, and `pr-fix.yml` run it with their optional `RUNTIME_ENV` secret right before `setup-command`
or the agent; see [Runtime environment](../../docs/delivery/runtime-environment.md) for the caller contract. Pass it only from
development and task-QA callers, never from full test suites or other mass, automated runs: provider sandboxes may
block an account that floods them.

## Usage

```yaml
steps:
  - uses: fbrissi/github-actions/actions/runtime-env@v1
    with:
      env: ${{ secrets.RUNTIME_ENV }}
  - run: ./scripts/start-stack.sh   # sees the exported variables
```

## Inputs

| Input | Default | Description |
|---|---|---|
| `env` | `""` | Dotenv blob, one `NAME=value` per line. Blank lines and `#` comments are skipped; one pair of matching outer quotes around a value is dropped. Empty does nothing. |

## Rules

- Names must match `^[A-Z_][A-Z0-9_]*$`.
- Reserved names are refused: `PATH`, `HOME`, `CI`, `SHELL`, `ENV`, `BASH_ENV`, `NODE_OPTIONS`, `OPEN_AI_TOKEN`, and
  any name starting with `GITHUB_`, `RUNNER_`, `ACTIONS_`, `INPUT_`, `STATE_`, `LD_`, `AI_`, `OPENCODE_`, `CLAUDE_`,
  `ANTHROPIC_`, `OPENAI_`, `GH_`, `JIRA_`, or `SENTRY_`.
- Any invalid line fails the step and nothing is exported.
- One variable per line: a value cannot span lines (encode it, for example as base64 or single-line JSON).

Run the tests with `node --test actions/runtime-env/*.test.mjs`.
