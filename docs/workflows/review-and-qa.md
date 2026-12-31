# Review and QA in separate jobs

The `implement` task can run its quality cycle in one job (`quality-mode: cycle`, the default), or leave the review
and QA to their own workflows (`quality-mode: separate`) so no job holds the developer, the reviewer, and QA within
one timeout. With `separate`:

1. The implement agent only develops: it runs the narrow checks, pushes, opens the pull request, and stops.
2. The push starts the code review ([`code-review.yml`](code-review.md)) and QA
   ([`qa.yml`](#)) in parallel: dispatch both from the CI job that dispatches the code
   review today. QA starts `setup-command`, runs the `qa-e2e` skill on the scenarios of the change (from the second
   round: the failed scenarios, those covering the files changed since, and the touched `@smoke` scenarios), and
   reports an `AI QA` check run on the head commit, `success` or `failure`, with its report as the check output. A run
   without a `qa-result:` last line is `neutral`: QA comments on the pull request, and nothing moves until QA is rerun.
   Pull requests whose head matches `skip-head-prefixes` (for example `release/`, whose task pull requests had their
   own QA) get a passing check without a run. So do pull requests that change no path matching `run-paths` (the
   check reads `AI QA skipped: no runtime changes`) and, with `skip-synced-from-default`, pull requests whose commits
   are all already on the default branch (a sync of `main` into a release branch). Both are decided by the pr-gate
   [`qa-scope`](../../actions/pr-gate/README.md) command in the first job, before the test environment or the agent
   starts; when it cannot read the files or commits, QA runs.
   The prompt enforces a runtime evidence gate: a change that can alter runtime behavior is approved only when the
   scenarios covering it ran (or, without `setup-command`, its focused tests ran and passed). When the environment
   blocks them (the stack is not reachable, no browser can be driven, a service or the test toolchain is missing), QA
   reports a `high` environment finding and answers `changes-required`, never an approval on static checks. Only
   documentation, agent guidance or CI workflow changes and pull requests that only bring already QA'd commits (a
   Branch Update pull request with the `<!-- branch-update-pull-request` marker) pass on targeted static checks.
3. The pr-gate [`quality-join`](../../actions/pr-gate/README.md) command joins them. It runs after each of the two checks
   completes (the QA workflow's `join-qa` job, and a job of the code review caller after `code-review.yml`) and on every
   review ([`quality-join.yml`](#)). It decides only once the `Code Review` and `AI QA`
   check runs of the head have completed, trusting only check runs of the QA and code review callers dispatched on the
   default branch. The verdict of the code review and what people and bots posted on the head decide, as
   [Review Verdict](review-verdict.md) describes. A `QA focus` section of the pull request body names flows QA always exercises.
   A merge decision dispatches `merge-workflow`, and a fix `fix-workflow`. What only a person can settle (a partial or
   missing verdict, for example) also dispatches `merge-workflow`, whose gate hands it off. A
   `<!-- quality-join head=<sha> review-check=<id> qa-check=<id> reviews=<id> -->` bot comment, posted after the
   dispatch, records each decision, so a decision is dispatched once and a QA rerun or a new review decides again.
   One concurrency group per pull request serializes the joins; each reads the whole state, so a join the group drops
   is made up by the next one.
4. [`pr-fix.yml`](pr-fix.md), whose `qa-check-name` is `AI QA`, fixes the review threads and the QA report together and pushes; the
   push starts the next review and QA. `max-rounds` and the escalation of PR Fix bound the loop.

When a join fails, **Hand Off Failed Join** (in `quality-join.yml` and `qa.yml`) posts one handoff per commit; see
[When a gate fails](pr-feedback-loop.md#when-a-gate-fails).

```yaml
# .github/workflows/pr-feedback.yml (replaces the pr-feedback-dispatch.yml caller)
name: PR Feedback
on:
  pull_request_review:
    types: [submitted]
permissions: {}
jobs:
  join:
    uses: fbrissi/github-actions/.github/workflows/quality-join.yml@v4
    permissions:
      actions: write
      checks: read
      pull-requests: write
    with:
      ignore-authors: my-fixer[bot]
```

```yaml
# .github/workflows/qa.yml
name: QA
on:
  workflow_dispatch:
    inputs:
      pr_number:
        required: true
        type: string
permissions: {}
jobs:
  qa:
    uses: fbrissi/github-actions/.github/workflows/qa.yml@v4
    permissions:
      actions: write
      checks: write
      contents: read
      id-token: write
      pull-requests: write
    with:
      pr-number: ${{ inputs.pr_number }}
      ignore-authors: my-fixer[bot]
      setup-command: scripts/start-test-stack.sh
      skip-head-prefixes: release/
      run-paths: |
        src/**
        prisma/**
        e2e/**
        Dockerfile
        package.json
        yarn.lock
        !**/*.md
      skip-synced-from-default: true
    secrets: inherit
```

```yaml
# .github/workflows/code-review.yml: add this job after the code-review job
  join:
    needs: code-review
    if: ${{ always() && !cancelled() }}
    runs-on: ubuntu-latest
    permissions:
      actions: write
      checks: read
      pull-requests: write
    concurrency:
      group: quality-join-${{ github.repository }}-${{ inputs.pr_number }}
      cancel-in-progress: false
    steps:
      - uses: fbrissi/github-actions/actions/pr-gate@v4
        with:
          command: quality-join
          pr-number: ${{ inputs.pr_number }}
          qa-check-name: AI QA
          fix-workflow: pr-fix.yml
          merge-workflow: merge-decision.yml
          ignore-authors: my-fixer[bot]

  join-failed:
    needs: join
    if: ${{ always() && !cancelled() && needs.join.result == 'failure' }}
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
    # Not the join's group: a pending handoff there would drop a join.
    concurrency:
      group: quality-join-handoff-${{ github.repository }}-${{ inputs.pr_number }}
      cancel-in-progress: false
    steps:
      - uses: fbrissi/github-actions/actions/ai-delivery@v4
        with:
          command: handoff
          github-token: ${{ github.token }}
          task: qa
          stage-workflows: qa=qa.yml
          pr: ${{ inputs.pr_number }}
          head-marker: quality-join failed
          blocker: The join of the code review and QA failed; re-run the failed job of the run linked below, or resume to run QA again.
```

`qa.yml` inputs: `pr-number` (required); `check-name` (`AI QA`); `setup-command` (`""`, targeted validation without
it); `skip-head-prefixes` (`""`); `run-paths` (`""`, every pull request: whitespace- or newline-separated globs,
`**` crosses directories, `*` and `?` do not, `{a,b}` without spaces, a leading `!` takes matching paths out again,
and the last matching pattern decides; QA runs only when a changed file, either name of a rename, matches) and
`skip-synced-from-default` (`false`); `skills` (`qa-e2e bdd-scenarios`) and `ai-skills-ref`; for the join,
`fix-workflow` (`pr-fix.yml`) and `merge-workflow` (`merge-decision.yml`) (an empty one skips the join),
`ignore-authors`, `review-check-name` (`Code Review`), `qa-workflow` (`qa.yml`, the caller's file name), and
`review-workflow` (`code-review.yml`); `prompt` (it must keep the `qa-result:` last line) and `instructions`;
`environment`, `timeout-minutes` (`40`), and `job-timeout-minutes` (`55`); and `harness`, the model inputs,
`agent-client-id`, `runs-on` (`CI_RUNNER_QA`, then `CI_RUNNER`), the dependency inputs, and `aws-role-to-assume`, `aws-region`, `secrets-id`, and `secrets-map`
([Secrets from AWS Secrets Manager](../configuration.md#secrets-from-aws-secrets-manager)), `repo-secrets-id` and
`runtime-env-keys` (`""`: the runtime environment from this repository's own secret, see
[Repository secrets](../configuration.md#repository-secrets-repo-secrets-id-runtime-env-keys)), and `app-role-to-assume`,
`app-secrets-id`, `app-secrets-map`, and `publish-environment`
([Keep the App keys away from the agent](../configuration.md#keep-the-app-keys-away-from-the-agent-app-role-to-assume)) as in
[Code Review](code-review.md#inputs). Secrets are those of
[Code Review](code-review.md#secrets) plus the optional [`RUNTIME_ENV`](../delivery/runtime-environment.md). The agent App needs `Contents`
and `Checks: Read`, and `Issues` and `Pull requests: Read and write`: the agent gets a read-only token, and the write
token that links its evidence is created in a separate job on a fresh runner that runs no repository code. Output: `result` (`approved`, `changes-required`, `skipped`, or `none`).
**QA evidence.** The QA agent saves the screenshots and recordings an issue, its acceptance criteria, or the pull
request asks for (and one per finding it can show) in `$QA_EVIDENCE_DIR`, with captions in `captions.txt`. The QA job
only uploads the regular files there as a `qa-evidence-<pr>-<sha>` artifact (1 day, so rerun a failed `Attach QA evidence` job within a day). The `Attach QA evidence` job, on a
fresh runner, creates an App token with `issues` and `pull-requests` write and runs
[`qa-evidence`](../../actions/qa-evidence/README.md): it keeps only files whose bytes are an image or video, uploads them as
the `qa-evidence-validated-<pr>-<run id>-<attempt>` artifact (7 days), and comments on the pull request, and on the open issues it
closes (linked, or named by a closing keyword in its body; its earlier comment there is updated), with the download
link and a caption per file. GitHub's inline attachment upload (`gh ... --attach`) refuses GitHub App installation
tokens, so the screenshots are a download, not inline images. Nothing is committed to the repository. A failed
publish keeps the verdict and is noted in the check run summary.

`quality-join.yml` inputs: `qa-check-name` (`AI QA`), `review-check-name`, `qa-workflow`, `review-workflow`,
`fix-workflow`, `merge-workflow`, `ignore-authors` (their reviews start no join), and `runs-on`.
