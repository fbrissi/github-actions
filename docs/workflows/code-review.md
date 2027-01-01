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
`Issues: Read`, and nothing else. `Contents: write` makes its approval count toward required reviews and lets the publish
job, where no agent runs, resolve the threads of fixed findings. The agent never gets that token: in parts, or with
`app-role-to-assume`, it reads with `GITHUB_TOKEN` (contents, pull requests, and checks) and queues its review; only with
`review-in-parts: false` and no `app-role-to-assume` does it publish itself, with an App token scoped to
`contents: read`, `issues: read`, and `pull-requests: write`.

The harness loads no configuration from the reviewed checkout: no settings, hooks, plugins, skills, agents, commands, or
guides. A project skill or OpenCode command comes from `review-skill-source: base` or `opencode-plugins`, not from the
pull request. The agent reads `AGENTS.md` and `CLAUDE.md` as data.

Keep other automation, such as Terraform, on a separate App so the review key never reaches secrets or variables.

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
    uses: fbrissi/github-actions/.github/workflows/code-review.yml@v4
    permissions:
      checks: write
      contents: read
      id-token: write
      pull-requests: read
    with:
      pr-number: ${{ inputs.pr_number }}
      node-version: "24"
      install-command: yarn install --frozen-lockfile --ignore-scripts
      dependency-cache-path: node_modules
      install-policy: optional
      dependency-source-paths: node_modules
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

## Review in parts

One agent that reads a large pull request may miss files. A script decides what must be
reviewed, splits it into parts, and checks that every file was covered. It is on by default since v4;
`review-in-parts: false` keeps the single review of v3. The caller grants the same permissions either way.

```yaml
    with:
      pr-number: ${{ inputs.pr_number }}
      app-role-to-assume: arn:aws:iam::123456789012:role/apps # only when the secrets come from AWS
```

| Job | What it does | Agent | Credentials |
|---|---|---|---|
| Read the Last Complete Review | Checks the settings and reads the signed record of the last complete review. | no | App key |
| Plan the Review | [`review-scope`](../../actions/review-scope/README.md) lists and splits the files. | no | none |
| Fetch Dependency Sources | Runs `install-command` and packs `dependency-source-paths` as plain data. | no | none |
| Review Part | Reviews the files of one part, at most `max-parallel-parts` at a time. | one per part | model |
| Check the Review Coverage | Compares the valid part results with the list. | no | none |
| Review Missing Files | Reviews only what is missing, once. | at most one | model |
| Conclude Code Review | Checks the interaction between the parts and queues one review. | one | model |
| Publish Code Review | Checks the coverage again, then publishes one review and signs its record. | no | App key |

- **One reviewer is the rule.** A change of up to about 3000 lines and 100 files, not counting excluded files, is one
  part (a file counts at least one line for every 100 bytes it changes), and the agent that reviews it also concludes:
  one agent run, as without the input. Several parts take one run each plus one to conclude, and one more only when
  files are missing. With the default limit of 12 parts that is at most 14 runs. Each run also reads the shared context
  again, so the cost grows a little faster than the number of parts.
- **Time.** Parts run in groups of `max-parallel-parts`, each run up to `part-timeout-minutes`. At the defaults, 12 parts
  are three groups: up to 75 minutes, plus 25 for missing files and 25 to conclude.
- **Coverage.** A file counts when a valid result of the part it was assigned to lists it. A failed run or an invalid
  result covers nothing. Files still missing after the second pass make the review `partial`: it is published as a
  comment with a `Not covered:` line, never as an approval. When the harness reports which files it opened, a file that
  was listed but not opened also gets the second pass; after it, that is only a warning in the job summary.
- **Files no agent can read in full** (binary content other than images and PDF, a very long line, or more than 1 MiB of
  changes) also make the review `partial`, until the
  [scope configuration](../../actions/review-scope/README.md#files-that-cannot-be-read-in-full) of the base branch
  excludes them.
- **Findings are not dropped in silence.** When a reviewer confirmed a critical or high finding, an approval needs its id
  with a reason in the output or the review of the agent that concludes. Otherwise the review is `partial` and names it.
- **New commits or another base branch during the review.** The result is discarded, nothing is published, no other
  agent starts, and the check run ends as `cancelled`.
- **A person decides** when there are more parts than the limit, or when the pull request changes no file. No agent
  starts, the check run fails, and the handoff comment says why. `maxParts` is in
  [the scope configuration](../../actions/review-scope/README.md#project-configuration) of the base branch.
- **After a new push,** files unchanged since the last complete review are left out. Its record is kept in the check run,
  signed with a key derived from the App key, so another workflow cannot forge one. Only a review that covered every file
  leaves a record. A rotated App key makes the next review read everything once.
- **Release pull requests.** In a pull request that collects others merged into its branch, a file is left out when its
  content, before and after, is the one a complete review approved in its source pull request. The only proof is the
  signed record of that review, for the final head and with the verdict `approve`; stars, labels, and review text never
  count. Files with a resolved conflict, a direct commit, or a change by more than one listed pull request stay in, and
  so do those of a pull request without a record. An agent still checks how the changes work together, even when no file
  is left. On any error, or above 100 source pull requests or 1000 commits, everything is reviewed. Dismissing an
  approval on GitHub does not withdraw its record: before the merge, review the source pull request again to replace it.
- **Verdict.** The agent that concludes ends with `review-verdict: approve`, `changes`, or `partial`. A review that
  contradicts it is not published. The `verdict` output of the publish job and the last line of the published
  `ai-harness-output` hold the final one, after the coverage check.

Limits:

- It needs a `review-changes` skill with part mode, from `ai-skills` or `base`; `prompt`, `opencode-command`,
  `opencode-plugins`, `node-cache`, and `save-dependency-cache` do not apply. A `prompt` is refused; the others are
  ignored, so a caller with its own `opencode-command` sets `review-in-parts: false` to keep it.
- Without `app-role-to-assume`, an `AGENT_APP_PRIVATE_KEY` stored only in `environment` publishes the review, but, as
  without parts, is not available to the job that writes the handoff comment.

## Dependency sources

The reviewer judges a call into a package better when it can read that package. `install-command` puts the sources on
disk with the project's own tool, in any language; the tool itself must be on the runner or installed by the command
(only Node.js has an input, `node-version`). `dependency-source-paths` names the directories to read.

With `install-policy: optional`, a failed, timed-out, or missing install does not fail the review. The run shows a
warning and a job summary, and the agent is told what is unavailable and to say what it could not confirm. The default,
`required`, fails the review after three attempts, as before the input existed.

### Examples

Each command turns off the package code the tool lets you turn off. Set `install-policy: optional` with all of them.

| Ecosystem | `install-command` | `dependency-source-paths` | Package code |
|---|---|---|---|
| npm | `npm ci --ignore-scripts` | `node_modules` | [Off](https://docs.npmjs.com/cli/v11/commands/npm-ci#ignore-scripts). |
| Yarn 1 | `yarn install --frozen-lockfile --ignore-scripts` | `node_modules` | [Off](https://classic.yarnpkg.com/en/docs/cli/install/). |
| Yarn 2 and later | `yarn install --immutable --mode=skip-build` | `node_modules` | [Build scripts off](https://yarnpkg.com/cli/install). Plugins and the Yarn release named in the pull request's `.yarnrc.yml` still run. With Plug'n'Play, packages stay in zip files. |
| pnpm | `pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile` | `node_modules` | [Off](https://pnpm.io/cli/install). |
| Composer | `composer install --no-interaction --no-scripts --no-plugins` | `vendor` | [Off](https://getcomposer.org/doc/faqs/how-to-install-untrusted-packages-safely.md), but Composer still advises a sandbox for untrusted packages. |
| pip | `python3 -m pip install --only-binary :all: --target ~/review-deps -r requirements.txt` | `~/review-deps` | [Wheels only](https://pip.pypa.io/en/stable/cli/pip_install/#cmdoption-only-binary): a package without a wheel fails the install. A local path in the requirements file is still built. |
| uv | `uv sync --locked --no-build --no-install-workspace` | `.venv` | [Wheels only](https://docs.astral.sh/uv/reference/cli/#uv-sync). `--no-build` alone still builds the project's own packages, and editable requirements are always built. |
| Go | `go mod download` | `~/go/pkg/mod` | None runs: [fetching never executes it](https://go.dev/blog/supply-chain). The path is the default [`GOMODCACHE`](https://go.dev/ref/mod#module-cache). |
| Maven | See below | `~/review-deps` | Cannot be turned off: the pull request's `pom.xml` and `.mvn/` can load [extensions](https://maven.apache.org/guides/mini/guide-using-extensions.html). |
| Gradle | A task of your build | The task's output directory | Cannot be turned off: build scripts are programs, and any task runs them. |

JVM artifacts hold compiled classes, so the sources are a separate download. Maven
[unpacks the `sources` artifacts](https://maven.apache.org/plugins/maven-dependency-plugin/unpack-dependencies-mojo.html)
into one directory per dependency and skips, without failing, those that publish none:

```yaml
      install-policy: optional
      install-command: >-
        mvn --batch-mode org.apache.maven.plugins:maven-dependency-plugin:3.11.0:unpack-dependencies
        -Dclassifier=sources
        -Dmdep.useSubDirectoryPerArtifact=true
        -DoutputDirectory="$HOME/review-deps"
      dependency-source-paths: ~/review-deps
```

Gradle has no built-in command for this. Add a task that selects the sources variant with an
[artifact view](https://docs.gradle.org/current/userguide/artifact_views.html) and unpacks it, and call it from
`install-command`.

A repository with several ecosystems joins the commands and lists every path:

```yaml
      install-policy: optional
      install-command: |
        npm ci --ignore-scripts
        composer install --no-interaction --no-scripts --no-plugins
      dependency-source-paths: |
        node_modules
        vendor
```

### What the install can reach

With [`review-in-parts`](#review-in-parts), the install has a job of its own without secrets, environment, OIDC token, or
stored git credential. The agents get its directories as plain files, without links or execute permission, outside the
checkout; a pack with any other entry is refused. What remains exposed:

- The job's `GITHUB_TOKEN`, which only reads contents, and the runner's own token, which can write artifacts and caches
  of the run, are in the memory of the runner.
- On a self-hosted runner that is not ephemeral, the install shares the machine with later jobs.
- The text of a dependency can still try to mislead the agent that reads it.

Without it, the install runs in the review job, on the pull request's checkout. It is **not** isolated from the rest of the job:

- Its environment has no secrets and no OIDC token request variables, and the review App key and token are loaded
  only after it. With `install-policy: optional`, variables and `PATH` entries it sets do not reach later steps.
- It can read the checkout's `GITHUB_TOKEN`, which git keeps on disk: read-only access to the contents, pull requests,
  and checks of the repository.
- Code that runs in it can leave a process behind or change files that later steps run (tools, actions, the home
  directory), and hosted runners allow `sudo`. It can so reach what those steps use: the model credentials, the job's
  OIDC token, and, without `app-role-to-assume`, the App key and token. Turn package code off, and set
  [`app-role-to-assume`](../configuration.md#keep-the-app-keys-away-from-the-agent-app-role-to-assume).

With `install-policy: optional`, the dependencies of a pull request from a fork are never installed; a dependency cache
from the default branch is still restored. With `required` they are, with a warning. Either way, the agent itself
reviews the fork in a job with the model credentials, so review only pull requests you trust
([Security](../security.md)).

## Inputs

| Input | Default | Description |
|---|---|---|
| `pr-number` | – (required) | Pull request to review. |
| `agent-client-id` | `AGENT_APP_CLIENT_ID` | Client ID of the GitHub App that publishes the review. |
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
| `ai-skills-ref` | `v2` | `fbrissi/ai-skills` tag or SHA used with `ai-skills`. |
| `base-skills-path` | `.rulesync/skills` | Skills directory read from the base commit with `base`. |
| `review-in-parts` | `true` | Reviews in parts with a scripted coverage check. See [Review in parts](#review-in-parts). |
| `max-parallel-parts` | `4` | With `review-in-parts`, how many parts are reviewed at the same time. |
| `part-timeout-minutes` | `25` | With `review-in-parts`, harness run timeout of one part and of the second pass. `timeout-minutes` limits the concluding run. |
| `check-name` | `Code Review` | Check run name. |
| `environment` | `code-review` | Environment of the review job; its secrets are visible to the job. |
| `runs-on` | `CI_RUNNER_CODE_REVIEW`, then `CI_RUNNER`, then `ubuntu-latest` | Runner label of every job, or a JSON `runs-on` value (`{"group":"..."}`). |
| `timeout-minutes` | `25` | Harness run timeout. |
| `job-timeout-minutes` | `30` | Review job timeout. |
| `node-version` | `""` | Node.js version for actions/setup-node; empty skips it. |
| `node-cache` | `""` | `npm`, `yarn`, or `pnpm` cache for actions/setup-node. Only used with `save-dependency-cache`. |
| `install-command` | `""` | Dependency install command; empty skips it. A failure is retried twice, 15 seconds apart, before `install-policy` decides. See [Dependency sources](#dependency-sources). |
| `install-policy` | `required` | `required` fails the review when the install fails. `optional` reviews anyway, tells the agent which sources are unavailable, never installs a fork's dependencies, and drops what the command writes to `GITHUB_ENV`, `GITHUB_PATH`, and `GITHUB_OUTPUT`. |
| `install-timeout-minutes` | `10` | Total time of the install, retries included, with `install-policy: optional`. `0` sets no limit. Keep `job-timeout-minutes` above it plus `timeout-minutes`. |
| `dependency-source-paths` | `""` | Directories, one per line, that hold dependency sources, relative to the checkout or starting with `~/`. The agent is told which exist and which are unavailable. |
| `dependency-cache-path` | `""` | Paths cached around `install-command` (for example `node_modules`). |
| `dependency-cache-prefix` | `code-review-deps-v1` | Cache key prefix; the key is `<prefix>-<os>-<arch>-<hash>`. A quality workflow can pre-warm the same key. |
| `dependency-cache-files` | `**/package-lock.json`, `**/yarn.lock`, and `**/pnpm-lock.yaml` | Files hashed into the cache key, one pattern per line; braces are not expanded. |
| `save-dependency-cache` | `false` | Save the cache after installing the PR's dependencies. Keep it off and warm the same key from the default branch. |
| `aws-role-to-assume` | `""` | IAM role ARN assumed through GitHub OIDC to read `secrets-id`; the caller job needs `id-token: write`. See [Secrets from AWS Secrets Manager](../configuration.md#secrets-from-aws-secrets-manager). |
| `aws-region` | `us-east-1` | Region of the role session and of `secrets-id`. |
| `secrets-id` | `""` | Secrets Manager secret (ID or ARN, a JSON object) whose keys stand in for the secrets the caller does not pass. Empty uses only GitHub secrets. |
| `secrets-map` | `""` | `TARGET=SOURCE` lines: which key of the JSON secret feeds each workflow secret; unmapped secrets use their own name. See [Secrets from AWS Secrets Manager](../configuration.md#one-secret-per-organization-and-secrets-map). |
| `app-role-to-assume` | `""` | IAM role ARN that reads `app-secrets-id`, the GitHub App private keys. With it, only jobs in `publish-environment` that never run the agent or pull request code assume it, and the agent's jobs read only `secrets-id`. Required with `aws-role-to-assume`: the run is refused without it. See [Keep the App keys away from the agent](../configuration.md#keep-the-app-keys-away-from-the-agent-app-role-to-assume). |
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
