# QA in CI

The implement agent runs browser QA (Playwright, or Selenium if the project uses it) when the profile's test
environment is reachable. Install the browsers and start the environment with `setup-command`, which runs after
`install-command` and before the agent; background processes and `docker compose up -d` services stay up for the
agent:

```yaml
      setup-command: |
        npx playwright install --with-deps chromium
        docker compose up -d --wait
```

The workflow passes the `setup-command` to the agent as `test-environment`, so the `implement`, `issue-resolve`, and
`dependency-update` prompts say the environment is already running and QA uses it instead of starting it. Without a `setup-command` and
without a reachable environment, QA runs in tests-only mode: it relies on the automated tests that already run as PR
checks, reports `browser QA skipped: no CI environment`, and never escalates for that reason. Either way the agent runs
the reviewer and QA for every change, documentation included. With `quality-mode: separate` the task runs neither, and
[QA runs in its own workflow](../workflows/review-and-qa.md) with the `setup-command` there instead.
