# Callers

Each task gets its own `workflow_dispatch` caller on the default branch, named as in `stage-workflows` (defaults
below). Declare the inputs the follow-up and the resume send, all optional, and pass `requested_by` on. The caller
job only needs `contents: read`; everything the agent does goes through the App token.

| Stage | Default caller | Dispatch inputs |
|---|---|---|
| `business-refinement` | `ai-business-refinement.yml` | `milestone`, `jira_key`, `requested_by` (plus your own `source`) |
| `technical-refinement` | `ai-technical-refinement.yml` | `milestone`, `issue`, `requested_by` |
| `readiness-review` | `ai-readiness-review.yml` | `milestone`, `issue`, `requested_by` |
| `orchestrate` | `ai-orchestrate.yml` | `milestone`, `requested_by` |
| `implement` | `ai-implement.yml` | `issue`, `branch`, `base_branch`, `requested_by` |
| `pr-fix` | `pr-fix.yml` | `pr_number` |
| `merge-decision` | `merge-decision.yml` | `pr_number` |
| `issue-intake` | `ai-issue-intake.yml` | `requested_by` |
| `issue-resolve` | `ai-issue-resolve.yml` | `issue`, `requested_by` |
| `dependency-update` | `ai-dependency-update.yml` | `requested_by` |
| `code-review` | `code-review.yml` | `pr_number` |
| `qa` | `qa.yml` | `pr_number` |

Declare an optional `instructions` input too and pass it to the reusable workflow (`instructions:
${{ inputs.instructions }}`): an `/ai-resume` command sends it, and a person can set it when running the caller by
hand. Chained dispatches never send it.

```yaml
# .github/workflows/ai-business-refinement.yml
name: AI Business Refinement

on:
  workflow_dispatch:
    inputs:
      source:
        description: Source ticket (Jira key or URL, GitHub issue, or milestone)
        required: false
        type: string
      jira_key:
        description: Jira key (set by the flow)
        required: false
        type: string
      milestone:
        description: GitHub milestone (set by the flow)
        required: false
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
  refine:
    uses: fbrissi/github-actions/.github/workflows/ai-task.yml@v3
    permissions:
      contents: read
      id-token: write
    with:
      task: business-refinement
      source: ${{ inputs.source || inputs.jira_key || inputs.milestone }}
      source-tracker: jira
      milestone-template: JIRA:{key}
      requested-by: ${{ inputs.requested_by }}
      instructions: ${{ inputs.instructions }}
    secrets:
      AGENT_APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
      JIRA_EMAIL: ${{ secrets.JIRA_EMAIL }}
      JIRA_API_TOKEN: ${{ secrets.JIRA_API_TOKEN }}
```

Set `milestone-template` in every caller (or in the profile) when milestones are named after Jira keys, so the
follow-up can find the milestone a business refinement created and send `jira_key` back to it.

Technical refinement, readiness review, and orchestration take a milestone (refinement and readiness also an
issue); only the `task` differs, and orchestration declares no `issue`:

```yaml
# .github/workflows/ai-technical-refinement.yml (and ai-readiness-review.yml, ai-orchestrate.yml)
name: AI Technical Refinement

on:
  workflow_dispatch:
    inputs:
      milestone:
        description: GitHub milestone
        required: false
        type: string
      issue:
        description: Issue number (only this issue)
        required: false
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
  task:
    uses: fbrissi/github-actions/.github/workflows/ai-task.yml@v3
    permissions:
      contents: read
      id-token: write
    with:
      task: technical-refinement # readiness-review, orchestrate
      milestone: ${{ inputs.milestone }}
      issue: ${{ inputs.issue }}
      milestone-template: JIRA:{key}
      requested-by: ${{ inputs.requested_by }}
      instructions: ${{ inputs.instructions }}
      node-version: "24"
      install-command: npm ci
    secrets:
      AGENT_APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

The orchestrator dispatches the implement caller (`implement-workflow`, default `ai-implement.yml`) with the inputs
`issue`, `branch`, and `base_branch`:

```yaml
# .github/workflows/ai-implement.yml
name: AI Implement

on:
  workflow_dispatch:
    inputs:
      issue:
        description: Issue number
        required: true
        type: string
      branch:
        description: Task branch
        required: true
        type: string
      base_branch:
        description: Milestone branch the PR targets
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
  implement:
    uses: fbrissi/github-actions/.github/workflows/ai-task.yml@v3
    permissions:
      contents: read
      id-token: write
    with:
      task: implement
      issue: ${{ inputs.issue }}
      branch: ${{ inputs.branch }}
      base-branch: ${{ inputs.base_branch }}
      requested-by: ${{ inputs.requested_by }}
      instructions: ${{ inputs.instructions }}
      node-version: "24"
      install-command: npm ci
      dependency-cache-path: node_modules
      setup-command: npx playwright install --with-deps chromium
    secrets:
      AGENT_APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

Re-run the orchestrator each time a task PR (`feature/*`) or a bugfix PR (`bugfix/*`, which may be the only work of a
release opened for it) merges into a release branch, so it starts the next issues or completes the release,
and when the release PR (`release/*`) merges into the default branch, so it finishes the milestone. The milestone
comes from the PR, or from the issues it closes (see [Branch model](branch-model.md)):

```yaml
# .github/workflows/ai-orchestrate-on-merge.yml
name: AI Orchestrate on Merge

on:
  pull_request:
    types: [closed]
    branches: ["release/**", main]

permissions: {}

jobs:
  dispatch:
    if: >-
      ${{ github.event.pull_request.merged == true && (
      ((startsWith(github.event.pull_request.head.ref, 'feature/') || startsWith(github.event.pull_request.head.ref, 'bugfix/'))
      && startsWith(github.event.pull_request.base.ref, 'release/'))
      || (startsWith(github.event.pull_request.head.ref, 'release/') && github.event.pull_request.base.ref == 'main')) }}
    runs-on: ubuntu-latest
    permissions:
      actions: write
      issues: read
      pull-requests: read
    steps:
      - uses: actions/github-script@v9
        with:
          script: |
            const pr = context.payload.pull_request;
            let milestone = pr.milestone?.title;
            if (!milestone) {
              const { repository } = await github.graphql(
                `query($owner: String!, $repo: String!, $number: Int!) {
                  repository(owner: $owner, name: $repo) {
                    pullRequest(number: $number) {
                      closingIssuesReferences(first: 10) { nodes { milestone { title } } }
                    }
                  }
                }`,
                { owner: context.repo.owner, repo: context.repo.repo, number: pr.number },
              );
              milestone = repository.pullRequest.closingIssuesReferences.nodes
                .map((issue) => issue.milestone?.title)
                .find(Boolean);
            }
            if (!milestone) {
              core.notice(`PR #${pr.number} has no milestone; orchestrate was not dispatched.`);
              return;
            }
            await github.rest.actions.createWorkflowDispatch({
              owner: context.repo.owner,
              repo: context.repo.repo,
              workflow_id: 'ai-orchestrate.yml',
              ref: context.payload.repository.default_branch,
              inputs: { milestone },
            });

      # A merge into a release branch can leave the other open pull requests into it conflicting, and GitHub runs no
      # checks on a conflicting head: each one gets a merge decision, whose gate sends it to a fix pass.
      - name: Re-decide conflicting sibling pull requests
        if: ${{ !cancelled() && (startsWith(github.event.pull_request.base.ref, 'release/')) }}
        uses: fbrissi/github-actions/actions/pr-gate@v3
        with:
          command: sibling-conflicts
          github-token: ${{ github.token }}
          base-ref: ${{ github.event.pull_request.base.ref }}
          pr-number: ${{ github.event.pull_request.number }}
          branch-prefixes: feature/ bugfix/
          merge-workflow: merge-decision.yml
```

The last step lists the open `feature/` and `bugfix/` pull requests into the same release branch, waits for GitHub to
compute whether each merges, and dispatches `merge-decision.yml` for each conflicting one. Its gate routes the
conflict to **Unblock Pull Request** (a fix pass that merges the base, or a handoff when no pass can run), so a
sibling left conflicting by this merge does not wait silently.

Merges made with `GITHUB_TOKEN` do not trigger `pull_request` workflows, so this only fires for PRs merged by a
GitHub App (such as the merge App) or a person. A `workflow_dispatch` sent with `GITHUB_TOKEN`, as above, does
start the orchestrator.
