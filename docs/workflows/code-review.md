# Code Review

`.github/workflows/code-review.yml` reviews one pull request with an AI harness and publishes the review through a
GitHub App:

1. **Start Code Review** creates (or reuses) a check run on the PR head commit and marks it in progress. Draft and
   closed PRs fail here.
2. **Run Code Review** checks out the PR head with the base branch fetched, installs dependencies, installs the
   harness and the `review-changes` skill, runs the review, and verifies that the GitHub App published a review for
   the head commit (or that the harness skipped it on purpose, for example when there are no new findings).
3. **Finish Code Review** completes the check run with `success` or `failure`, and records the verdict of the review (the
   last line of the agent's output, `review-verdict: approve | changes | partial`) with the reviewed commit. The gates read
   that verdict: see [Review Verdict](review-verdict.md). A custom `prompt` or skill must print the line too.

The review GitHub App needs repository permissions `Contents: Read and write`, `Pull requests: Read and write`, and
`Issues: Read`, and nothing else. `Contents: write` only makes its approval count toward required reviews: the token
handed to the harness is always scoped down to `contents: read`, `issues: read`, and `pull-requests: write`. Keep
other automation, such as Terraform, on a separate App so the review key never reaches secrets or variables.

## Caller

Dispatch the caller from the default branch so a pull request can never change its own reviewer, and so open pull
requests always run the current review setup without a rebase:

```yaml
# .github/workflows/code-review.yml
name: Code Review

on:
  workflow_dispatch:
    inputs:
      pr_number:
        description: Pull request number to review
        required: true
        type: string

permissions: {}

jobs:
  code-review:
    name: Code Review
    uses: fbrissi/github-actions/.github/workflows/code-review.yml@v3
    permissions:
      checks: write
      contents: read
      id-token: write
      pull-requests: read
    with:
      pr-number: ${{ inputs.pr_number }}
      node-version: "24"
      install-command: yarn install --frozen-lockfile
      dependency-cache-path: node_modules
    secrets: inherit
```

Trigger it after the quality checks pass, on the default branch:

```yaml
      - name: Dispatch Code Review
        if: ${{ success() && github.event_name == 'pull_request' }}
        uses: actions/github-script@v9
        with:
          script: |
            await github.rest.actions.createWorkflowDispatch({
              owner: context.repo.owner,
              repo: context.repo.repo,
              workflow_id: 'code-review.yml',
              ref: context.payload.repository.default_branch,
              inputs: { pr_number: String(context.payload.pull_request.number) },
            });
```

A quality workflow that skips its jobs on drafts should gate them, and this dispatch, on the live draft state
(`pr-gate` `pr-ready`), and a [PR Recheck](pr-recheck.md) caller should be added, so a check the dispatch never started
is recovered with `/recheck` or by the sweep instead of an admin bypass.

Harness and model settings come from the [variables](../configuration.md#variables) of the calling repository (or of the review
`environment`) unless the matching input is set. The dispatching job needs `actions: write`. Do not add a `concurrency` group to the caller: the reusable workflow
already cancels an older review of the same pull request.

## Inputs

| Input | Default | Description |
|---|---|---|
| `pr-number` | – (required) | Pull request to review. |
| `agent-client-id` | `AGENT_APP_CLIENT_ID`, then `agent-app-id` | Client ID of the GitHub App that publishes the review. |
| `agent-app-id` | `AGENT_APP_ID` | Deprecated: App ID, used only when no client ID is set. |
| `harness` | `AI_HARNESS`, then `claude` | `opencode` or `claude`. |
| `opencode-command` | `pr/review` | OpenCode command that reviews the PR (Kompass). Empty uses the review-changes skill prompt. |
| `opencode-plugins` | `@kompassdev/opencode` | OpenCode plugins. Set `""` when `opencode-command` is empty. |
| `opencode-model` | `OPENCODE_MODEL_CODE_REVIEW`, then `OPENCODE_MODEL` | Required by the `opencode` harness. |
| `opencode-variant` | `OPENCODE_VARIANT_CODE_REVIEW`, then `OPENCODE_VARIANT` | OpenCode model variant. |
| `claude-model` | `CLAUDE_MODEL_CODE_REVIEW`, then `CLAUDE_MODEL` | Claude Code model. |
| `claude-effort` | `CLAUDE_EFFORT_CODE_REVIEW`, then `CLAUDE_EFFORT` | Claude Code effort level. |
| `prompt` | `""` | Overrides the generated prompt. |
| `instructions` | `""` | Per-run instructions appended to the prompt under `Additional instructions for this run:`; with `opencode-command` they are part of the command arguments. |
| `review-skill-source` | `ai-skills` | `ai-skills` (at `ai-skills-ref`), `base` (the PR base commit, for the skills repository itself), or `none`. |
| `ai-skills-ref` | `v1` | `fbrissi/ai-skills` tag or SHA used with `ai-skills`. |
| `base-skills-path` | `.rulesync/skills` | Skills directory read from the base commit with `base`. |
| `check-name` | `Code Review` | Check run name. |
| `environment` | `code-review` | Environment of the review job; its secrets are visible to the job. |
| `runs-on` | `CI_RUNNER_CODE_REVIEW`, then `CI_RUNNER`, then `ubuntu-latest` | Runner label of every job, or a JSON `runs-on` value (`{"group":"..."}`). |
| `timeout-minutes` | `25` | Harness run timeout. |
| `job-timeout-minutes` | `30` | Review job timeout. |
| `node-version` | `""` | Node.js version for actions/setup-node; empty skips it. |
| `node-cache` | `""` | `npm`, `yarn`, or `pnpm` cache for actions/setup-node. Only used with `save-dependency-cache`. |
| `install-command` | `""` | Dependency install command; empty skips it. A failure is retried twice, 15 seconds apart, before the job fails. |
| `dependency-cache-path` | `""` | Paths cached around `install-command` (for example `node_modules`). |
| `dependency-cache-prefix` | `code-review-deps-v1` | Cache key prefix; the key is `<prefix>-<os>-<arch>-<hash>`. A quality workflow can pre-warm the same key. |
| `dependency-cache-files` | `**/{package-lock.json,yarn.lock,pnpm-lock.yaml}` | Files hashed into the cache key. |
| `save-dependency-cache` | `false` | Save the cache after installing the PR's dependencies. Keep it off and warm the same key from the default branch. |
| `aws-role-to-assume` | `""` | IAM role ARN assumed through GitHub OIDC to read `secrets-id`; the caller job needs `id-token: write`. See [Secrets from AWS Secrets Manager](../configuration.md#secrets-from-aws-secrets-manager). |
| `aws-region` | `us-east-1` | Region of the role session and of `secrets-id`. |
| `secrets-id` | `""` | Secrets Manager secret (ID or ARN, a JSON object) whose keys stand in for the secrets the caller does not pass. Empty uses only GitHub secrets. |
| `secrets-map` | `""` | `TARGET=SOURCE` lines: which key of the JSON secret feeds each workflow secret; unmapped secrets use their own name. See [Secrets from AWS Secrets Manager](../configuration.md#one-secret-per-organization-and-secrets-map). |
| `app-role-to-assume` | `""` | IAM role ARN that reads `app-secrets-id`, the GitHub App private keys. With it, only jobs in `publish-environment` that never run the agent or pull request code assume it, and the agent's jobs read only `secrets-id`. Empty keeps one role (deprecated, warned). See [Keep the App keys away from the agent](../configuration.md#keep-the-app-keys-away-from-the-agent-app-role-to-assume). |
| `app-secrets-id` | `""` | Secrets Manager secret with the App private keys, read with `app-role-to-assume`. |
| `app-secrets-map` | `""` | `TARGET=SOURCE` lines for `app-secrets-id`, like `secrets-map`. |
| `publish-environment` | `ai-publish` | GitHub environment of the jobs that read `app-secrets-id` when `app-role-to-assume` is set. |

## Secrets

Pass them with `secrets: inherit` or explicitly under the same names. Secrets stored in the `environment` are also
available to the review job. Or keep them as keys of an AWS Secrets Manager secret instead (`aws-role-to-assume` and `secrets-id`,
see [Secrets from AWS Secrets Manager](../configuration.md#secrets-from-aws-secrets-manager)); a secret passed here wins.

`secrets: inherit` only works when the caller belongs to the same owner as this repository (`fbrissi`). Callers in
another organization must pass each secret explicitly, or organization secrets arrive empty:

```yaml
    secrets:
      AGENT_APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}
      OPEN_AI_TOKEN: ${{ secrets.OPEN_AI_TOKEN }}
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

| Secret | Required | Description |
|---|---|---|
| `AGENT_APP_PRIVATE_KEY` | yes | Private key of the review GitHub App. |
| `OPEN_AI_TOKEN` | `opencode` | OpenAI API key. |
| `ANTHROPIC_API_KEY` | `claude` (this or the next) | Anthropic API key. |
| `CLAUDE_CODE_OAUTH_TOKEN` | `claude` (this or the previous) | Claude Code OAuth token (claude.ai plan), tried first; `ANTHROPIC_API_KEY` is the [fallback](../../actions/ai-harness/README.md#plan-first-api-key-fallback) when the plan limit is reached. |

## Outputs

| Output | Description |
|---|---|
| `check-run-id` | Check run that reports the review. |
