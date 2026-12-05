# Setup from zero

Do these once per repository, in this order:

1. **Releases.** Tag `fbrissi/ai-skills` first (the agents and skills, pinned by `ai-skills-ref`, default
   `v0.24.0`), then release this repository: the reusable workflows call `actions/ai-task@v2` and
   `actions/ai-delivery@v2`, so a workflow only works once a `v2` release contains those actions. Callers then use
   `@v2` (or a pinned `@v2.0.0`).
2. **GitHub App** for the agent, installed on the repository, with these repository permissions:
   `Contents`, `Issues`, `Pull requests`, and `Actions` (read and write; `Actions: write` dispatches the next stage,
   the implement runs, and resumes), `Metadata` (read), plus `Organization projects` (read and write) on an
   organization installation when `project` is used. Without `Workflows`, it can never push
   `.github/workflows/**`. Use separate Apps for [PR Fix](../workflows/pr-fix.md) and [Merge Decision](../workflows/merge-decision.md) if you
   want their permissions apart (see [PR Feedback Loop](../workflows/pr-feedback-loop.md)).
3. **Secrets** (repository, organization, or the `environment`): `AGENT_APP_PRIVATE_KEY`, the harness credential
   (`OPEN_AI_TOKEN` for OpenCode with an `openai/` model; `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` for Claude
   Code), and `JIRA_EMAIL` plus `JIRA_API_TOKEN` for Jira sources. Development-only runtime credentials go through
   [`RUNTIME_ENV`](runtime-environment.md).
4. **Variables:** `AGENT_APP_CLIENT_ID`, the harness (`AI_HARNESS`: `claude` by default, with optional `CLAUDE_MODEL` and `CLAUDE_EFFORT`, or `opencode` with `OPENCODE_MODEL` and
   optional `OPENCODE_VARIANT`), and optional
   `CI_RUNNER` and `JIRA_BASE_URL`. Every AI workflow reads the same ones; see [Variables](../configuration.md#variables).
5. **Labels** the flow sets but never creates:

   ```bash
   for state in needs-business-refinement business-blocked needs-technical-refinement technical-blocked \
     needs-review ready in-progress in-review done; do
     gh label create "status:${state}" --force
   done
   gh label create ai:auto-fix --force      # opts a pull request into PR Fix
   gh label create ai:needs-human --force   # set by PR Fix when it escalates
   gh label create ai:needs-approval --force  # needs a person's approval before merge; PR Fix keeps running
   gh label create do-not-merge --force     # hold labels of Merge Decision
   gh label create hold --force
   ```

   Rename them with `status-labels` (`state=label` lines) if the repository already uses other names.
6. **Project** (optional): a single-select `Status` field (or `project-status-field`) with one option per state,
   by default the Title Case of the state: `Needs Business Refinement`, `Business Blocked`,
   `Needs Technical Refinement`, `Technical Blocked`, `Needs Review`, `Ready`, `In Progress`, `In Review`, `Done`.
   Map several states to one option with `project-status-options`, for example `business-blocked=Blocked`.
7. **Profile:** commit `docs/ai/delivery.md` (template: `references/delivery-profile.md` of the
   `delivery-orchestration` skill in fbrissi/ai-skills) with the milestone template, branch names, test commands,
   and the test environment.
8. **Callers** on the default branch (dispatch only finds workflows there): the five [stage callers](callers.md),
   the [resume caller](pause-resume.md#resume), the [orchestrate-on-merge caller](callers.md), and the
   [PR follow-up callers](branch-model.md#pr-follow-up-for-task-branches).
9. **Branch rules:** let the merge App merge into release branches (`release/**`), and keep one human approval on
   the default branch (`main`). See [Branch model](branch-model.md).

Start a delivery with **Actions > AI Business Refinement > Run workflow** and the Jira key (or
`gh workflow run ai-business-refinement.yml -f source=DEV-1`). Everything after that runs on its own until a stage
needs a person.
