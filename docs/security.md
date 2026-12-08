# Security

- **Pinned tools.** OpenCode is pinned to a version and SHA-256; Claude Code to an exact npm version. Updates land
  through a pull request and a new release here. Skills come from an `fbrissi/ai-skills` tag or SHA: the default
  `ai-skills-ref` is the moving major tag `v1`, which fbrissi/ai-skills moves to every compatible release without a
  release here. Set an exact release tag such as `v1.0.0` or a commit SHA to freeze the skills.
- **A pull request cannot change its own reviewer.** Dispatch the Code Review caller on the default branch, and keep
  the review skill out of the reviewed tree (`ai-skills`, or `base` for the skills repository itself). Skills are
  installed into the harness home directory, never read from the PR checkout.
- **Least privilege.** Jobs declare their own permissions; the review job only gets `contents: read` from
  `GITHUB_TOKEN` and publishes through a short-lived GitHub App token scoped to `contents: read`, `issues: read`, and
  `pull-requests: write`, whatever else the App can do. Claude Code runs with `--strict-mcp-config`,
  so project MCP servers never start in CI.
- **Explicit secrets.** Reusable workflows declare every secret they read. Pass them explicitly (required
  for callers outside the `fbrissi` account), with `secrets: inherit`, or through the review environment; never interpolate secrets into scripts.
- **Read-only dependency cache.** The review installs the pull request's dependencies, whose install scripts can
  tamper with `node_modules`. It only restores the dependency cache by default, so one pull request can never poison
  the cache that later reviews restore. Warm the same key from a workflow that runs on the default branch.
- **Untrusted input.** Inputs and PR data reach scripts only through environment variables.
- **Fix and merge.** `pr-fix.yml` is the only workflow that runs pull request code with secrets, and only for
  same-repository pull requests that opted in; its App token has no `Workflows` permission. `merge-decision.yml`
  never checks out the pull request, counts only human approvals, and cannot merge unless `auto-merge` is on.
- **Resume.** `ai-resume.yml` only acts on comments posted by the agent App bot (or `trusted-bots`), only when a
  person with write, maintain, or admin permission checks the box, and validates every marker value before it
  dispatches; anyone who can edit the comment could already run the same `gh workflow run` command.
- **Complement.** `ai-complement.yml` only acts on comments of people with write, maintain, or admin permission, never
  on fork pull requests. The agent reads untrusted issue and pull request text, so it never holds `contents` write: a
  separate job pushes its commits fast-forward to the pull request head branch only, never `.github/workflows/`, and
  stage dispatches are validated against the scoped stages, the configured callers, and the issue or pull request the
  command ran on. Accepted risk: the agent token has repository-wide `issues` and `pull-requests` write (the request
  may ask it to edit any issue), so an agent misled by what it read could also label or edit other issues and pull
  requests: for example add `ai:resolve` to an unrelated issue (which starts `ai-issue-resolve.yml`, with `contents`
  write) or `ai:auto-fix` to a pull request, or edit a milestone description (its `requested-by` marker and dispatch
  counters). Every such change is attributed to the App and visible in the timeline.
- **Social content.** `/adjust` and `/aprove` count only for people (never bots) with write, maintain, or admin
  permission, checked through the API, on an open issue with the content label and matching markers. Publishing runs
  no LLM; publisher tokens reach only the publish step, never the agents, and the Drive token is scoped to
  `drive.file`.
- The harnesses run with permission prompts disabled. Only review pull requests from trusted contributors, and do
  not run these workflows on `pull_request_target` with untrusted code.
