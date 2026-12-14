# Issue intake and resolve

Two more tasks run the `issue-resolver` agent of fbrissi/ai-skills, which resolves issues that come from a source
skill (by default `sentry-issues`). They are `ai-task.yml` tasks rather than a separate workflow, so they get the
same App token, checkout, dependency setup, harness, requester, `instructions`, and failure handoff:

| Task | Mode | Input | What it does |
|---|---|---|---|
| `issue-intake` | `intake` | – | Reads the source (for example unresolved Sentry issues filtered by the profile), deduplicates against existing GitHub issues, creates or updates one GitHub issue per source issue with a severity decision and the `ai:resolve` label, and stops. Never changes code. |
| `issue-resolve` | `resolve` | `issue` | Fixes one issue: branch (`hotfix/*` into the default branch when critical, else `bugfix/*` into the open `release/*`, per the profile; with none, it opens a release: a milestone named after the next version, its `release/*` branch, and the issue moved into it), change, quality cycle, pull request, then stops. |

```mermaid
flowchart LR
  cron["Weekly schedule<br/>or manual run"] --> intake["ai-issue-intake.yml<br/>task issue-intake"]
  intake --> src["Read the source<br/>for example Sentry<br/>dedupe against issues"]
  src --> gi["Create or update one issue<br/>with severity and ai:resolve"]
  gi -- "issues labeled" --> resolve["ai-issue-resolve.yml<br/>task issue-resolve"]
  person["Person adds ai:resolve"] --> resolve
  resolve --> crit{"Critical?"}
  crit -- "yes" --> hf["hotfix/* PR<br/>into the default branch"]
  crit -- "no" --> bf["bugfix/* PR<br/>into the open release/*<br/>(opened when none is open)"]
  hf --> loop["PR Feedback Loop"]
  bf --> loop
  intake -. "failed run" .-> ho["Handoff with a resume"]
  resolve -. "failed run" .-> ho
```

Neither waits for anything: the pull request it opens goes through the [PR Feedback Loop](../workflows/pr-feedback-loop.md)
(`pr-fix.yml` and `merge-decision.yml`, triggered by review and check events). A failed or timed-out run hands off on
the issue (or a tracking issue for the intake) with an `issue-intake` or `issue-resolve` resume, and so does an
`issue-resolve` run that left its issue open with no open pull request referencing it and no `ai-delivery blocker`
comment since it was created. Sentry credentials
are optional: the `SENTRY_AUTH_TOKEN` secret, plus `SENTRY_ORG` and `SENTRY_BASE_URL` (variables or the
`sentry-org` and `sentry-base-url` inputs). Create the `ai:resolve` label once:
`gh label create ai:resolve --force`.

A weekly intake caller:

```yaml
# .github/workflows/ai-issue-intake.yml
name: AI Issue Intake

on:
  schedule:
    - cron: "0 6 * * 1"
  workflow_dispatch:
    inputs:
      requested_by:
        description: Person to mention when the flow needs a human
        required: false
        type: string
      instructions:
        description: Extra instructions for this run only
        required: false
        type: string

permissions: {}

jobs:
  intake:
    uses: fbrissi/github-actions/.github/workflows/ai-task.yml@v3
    permissions:
      contents: read
      id-token: write
    with:
      task: issue-intake
      requested-by: ${{ inputs.requested_by }}
      instructions: ${{ inputs.instructions }}
    secrets:
      AGENT_APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
      SENTRY_AUTH_TOKEN: ${{ secrets.SENTRY_AUTH_TOKEN }}
```

A resolve caller that runs when an issue gets the `ai:resolve` label (from the intake, whose App token does trigger
workflows, or from a person with triage access), and on dispatch for resumes:

```yaml
# .github/workflows/ai-issue-resolve.yml
name: AI Issue Resolve

on:
  issues:
    types: [labeled]
  workflow_dispatch:
    inputs:
      issue:
        description: Issue number
        required: true
        type: string
      requested_by:
        description: Person to mention when the flow needs a human
        required: false
        type: string
      instructions:
        description: Extra instructions for this run only
        required: false
        type: string

permissions: {}

jobs:
  resolve:
    if: ${{ github.event_name == 'workflow_dispatch' || github.event.label.name == 'ai:resolve' }}
    uses: fbrissi/github-actions/.github/workflows/ai-task.yml@v3
    permissions:
      contents: read
      id-token: write
    with:
      task: issue-resolve
      issue: ${{ inputs.issue || github.event.issue.number }}
      requested-by: ${{ inputs.requested_by }}
      instructions: ${{ inputs.instructions }}
      node-version: "24"
      install-command: npm ci
    secrets:
      AGENT_APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
      SENTRY_AUTH_TOKEN: ${{ secrets.SENTRY_AUTH_TOKEN }}
```

Keep `timeout-minutes` at `50` or less (the default): the App token expires after one hour.
