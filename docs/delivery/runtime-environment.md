# Runtime environment

`ai-task.yml`, `qa.yml`, and `pr-fix.yml` take an optional `RUNTIME_ENV` secret: a dotenv blob, one `NAME=value` per
line, of development-only runtime variables such as a provider sandbox credential that the local stack or the agent
needs. The [`runtime-env`](../../actions/runtime-env/README.md) action masks every value, then exports the lines through
`GITHUB_ENV` right before `setup-command` (`ai-task.yml`, `qa.yml`) or the fix agent (`pr-fix.yml`), so the test
environment and the agent see them; `install-command` runs before and never does, and the `dependency-update` task never
gets them. Empty or absent changes nothing.

```yaml
    secrets:
      AGENT_APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
      RUNTIME_ENV: |
        PROVIDER_SANDBOX_CREDENTIALS=${{ secrets.PROVIDER_SANDBOX_CREDENTIALS }}
```

Blank lines and `#` comments are skipped, and one pair of matching outer quotes around a value is dropped. Names must
match `^[A-Z_][A-Z0-9_]*$`, and names the runner or the harness owns are refused: `PATH`, `HOME`, `CI`, `SHELL`, `ENV`,
`BASH_ENV`, `NODE_OPTIONS`, `OPEN_AI_TOKEN`, and anything starting with `GITHUB_`, `RUNNER_`, `ACTIONS_`, `INPUT_`,
`STATE_`, `LD_`, `AI_`, `OPENCODE_`, `CLAUDE_`, `ANTHROPIC_`, `OPENAI_`, `GH_`, `JIRA_`, or `SENTRY_`. Any invalid line
fails the step and exports nothing; errors name the line number, never a value.

Pass it only from development callers (implement, issue resolve, PR fix) and the QA of one task, never from full test
suites or other mass, automated runs: provider sandboxes are for development use and may block an account that floods
them. Those pipelines should use a mock instead. Build it explicitly in the caller as above rather than storing a
secret named `RUNTIME_ENV`, because `secrets: inherit` forwards a secret of that name to every one of these workflows.
Every value is a secret of the run: the agent can read it, so only pass sandbox or development credentials.
