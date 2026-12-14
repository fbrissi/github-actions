# Dependency updates

The `dependency-update` task runs the `dependency-updater` agent of fbrissi/ai-skills with the `dependency-updates`
skill: it takes the open Dependabot (or Renovate) pull requests into the base branch, outdated packages when the
profile (`docs/ai/dependency-updates.md`) asks, and the open advisories; reads each package's release notes and upgrade
guide, adapts the code, holds back what cannot be adopted safely, and runs the checks and the review and QA cycle
(with the `setup-command` environment when given). It branches like `issue-resolve`: updates that fix a high or
critical advisory on the version in use (or that a person labeled with the hotfix label) go to
`hotfix/dependency-updates-<date>` with a pull request into the base branch; the rest go to
`bugfix/dependency-updates-<date>` into the delivery profile's `Bugfix release branch`, else the oldest open release
branch. When there is none, it opens one: a milestone named after the next version, its release branch from the base
branch, and a `Dependency updates <date>` tracking issue the pull request closes; the orchestrator completes that
release once the pull request merges (see [Callers](callers.md): the orchestrate-on-merge caller must accept `bugfix/`
heads). Only when the release branch cannot be created do the updates wait for a later run (reported, no blocker). Each pull request lists the packages, the
breaking changes and their handling, the held packages, and `Supersedes #<n>` for the bot pull requests it covers; a
later run updates the open pull request of its kind. It never closes, merges, approves, comments on, or pushes to the
bot pull requests; they close themselves once the updates reach the base branch.

```mermaid
flowchart LR
  bots["Dependabot / Renovate<br/>pull requests, advisories"] --> cron["Weekly schedule after the bots<br/>or manual run"]
  cron --> run["ai-dependency-update.yml<br/>task dependency-update"]
  run -- "high or critical advisory" --> hf["hotfix/* pull request<br/>into the base branch"]
  run -- "other updates" --> bf["bugfix/* pull request<br/>into the open release branch"]
  run -. "no release branch" .-> open["Open a release:<br/>milestone, release branch, issue"]
  open --> bf
  open -. "branch refused" .-> wait["Wait for a later run"]
  hf --> loop["PR Feedback Loop"]
  bf --> loop
  run -. "failed run" .-> ho["Handoff with a resume"]
```

Like the other tasks it stops at the pull requests: the [PR Feedback Loop](../workflows/pr-feedback-loop.md) takes over (the
`hotfix/` and `bugfix/` prefixes already opt them in). A repository without release branches sets `Bugfix release
branch: base` in its profile, so the non-urgent updates also go to the base branch. A failed run hands off on a
tracking issue with a `dependency-update` resume. Schedule it after the bots, and give it the same dependency setup as `implement` so checks and QA can run:

```yaml
# .github/workflows/ai-dependency-update.yml
name: AI Dependency Update

on:
  schedule:
    - cron: "0 12 * * 1"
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
  dependency-update:
    uses: fbrissi/github-actions/.github/workflows/ai-task.yml@v3
    permissions:
      contents: read
      id-token: write
    with:
      task: dependency-update
      requested-by: ${{ inputs.requested_by }}
      instructions: ${{ inputs.instructions }}
      node-version: "24"
      install-command: npm ci
      setup-command: |
        npx playwright install --with-deps chromium
        docker compose up -d --wait
    secrets:
      AGENT_APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```
