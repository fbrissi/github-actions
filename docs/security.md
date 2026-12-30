# Security

- **Pinned tools.** OpenCode is pinned to a version and SHA-256; Claude Code to an exact npm version. Updates land
  through a pull request and a new release here. Skills come from an `fbrissi/ai-skills` tag or SHA: the default
  `ai-skills-ref` is the moving major tag `v2`, which fbrissi/ai-skills moves to every compatible release without a
  release here. Set an exact release tag such as `v2.0.0` or a commit SHA to freeze the skills.
- **A pull request cannot change its own reviewer.** Dispatch the Code Review caller on the default branch, and keep
  the review skill out of the reviewed tree (`ai-skills`, or `base` for the skills repository itself). Skills are
  installed into the harness home directory. The agents that review run with `project-settings: false` of
  [`ai-harness`](../actions/ai-harness/README.md#project-settings), so the harness loads no settings, hooks, plugins,
  skills, agents, commands, or guides from the checkout. The agent still reads the files of the pull request,
  `AGENTS.md` and `CLAUDE.md` included, as data, and their text can try to mislead it. The agents of the other
  workflows do load the configuration of their checkout.
- **Least privilege.** Jobs declare their own permissions; the agents of a review in parts, and of any review with
  `app-role-to-assume`, get only a `GITHUB_TOKEN` that reads contents, pull requests, and checks. The publish job, which
  runs no agent, uses a short-lived GitHub App token with `contents: write` (GitHub asks for it to resolve a review
  thread), `issues: read`, and `pull-requests: write`, whatever else the App can do. Only with `review-in-parts: false`
  and no `app-role-to-assume` does the agent itself hold an App token, with `contents: read`, `issues: read`, and
  `pull-requests: write`. Claude Code runs with `--strict-mcp-config`, so project MCP servers never start in CI.
- **App keys and the agent.** A job with `id-token: write` lets every step mint its OIDC token, so with AWS secrets
  the code a job runs can read everything the job's role can. With `app-role-to-assume`, the jobs that run the agent,
  a checkout, or an install or setup command read only the models secret, and the GitHub App private keys are read
  only by jobs in `publish-environment` that never run either: they validate what the agent queued and produced
  ([`ai-publish`](../actions/ai-publish/README.md)) and publish it. The boundary is the trust of the apps role, which must name only
  `publish-environment` (the jobs refuse to run when it is empty or equals `environment`). The install and setup
  commands and the agent also run without the OIDC token request variables, as defense in depth only: a child process
  can read its parent's environment through `/proc`, and hosted runners allow `sudo`. Publish jobs send only queued
  requests their workflow allows, edit only the App's own comments on the pull request, and send GraphQL only as fixed
  documents whose review threads must be on the pull request. Accepted risk: code in the agent's job can read the model and API tokens of
  its job's secret. `ai-task` and `ai-complement` agents write to GitHub as they work, so with AWS secrets their App token
  comes from a task App key of its own, which reaches only the token step (see
  [Keep the App keys away from the agent](configuration.md#keep-the-app-keys-away-from-the-agent-app-role-to-assume)).
  With AWS secrets and no `app-role-to-assume`, these workflows refuse to run.
- **OpenCode transcript.** `ai-harness` no longer prints the OpenCode session to the job log (public on a public
  repository); `export-session: true` turns it back on.
- **Explicit secrets.** Reusable workflows declare every secret they read. Pass them explicitly (required
  for callers outside the `fbrissi` account), with `secrets: inherit`, or through the review environment; never interpolate secrets into scripts.
- **Read-only dependency cache.** The review installs the pull request's dependencies, whose install scripts can
  tamper with `node_modules`. It only restores the dependency cache by default, so one pull request can never poison
  the cache that later reviews restore. Warm the same key from a workflow that runs on the default branch.
- **Dependency install of the review.** `install-command` gets no secrets in its environment, and the review App key and
  token are loaded after it, but it shares the job with the agent: package code that runs in it can still reach the
  credentials later steps use. Turn package scripts off and use `install-policy: optional`, which also never installs
  the dependencies of a pull request from a fork. See
  [What the install can reach](workflows/code-review.md#what-the-install-can-reach).
- **Review in parts.** With `review-in-parts`, the install runs in a job without secrets, environment, or OIDC token, and
  its files reach the agents as data that is checked entry by entry. No job with an agent or pull request code gets the
  App key. The publish job, which runs neither, computes the coverage itself and decides whether an approval may go out.
  The record that lets a later review, or the review of a release pull request, skip files is signed with a key derived
  from the App key. Accepted risk: the agents
  of one run share its artifacts, so a hijacked agent could replace another part's result and claim files nobody read; it
  can also approve through the review it queues, as without parts. Artifacts, with the findings before they are
  published, can be downloaded for one day by anyone who can read the repository. An approval that passes over a critical
  or high finding a reviewer confirmed, without a reason next to its id, is published as `partial`.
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
