# Documentation

Reference for the reusable workflows and composite actions of this repository. Start with the [README](../README.md) for the catalog and the [comment commands](../README.md#comment-commands).

## Reusable workflows

| Workflow | What it does | Docs |
| --- | --- | --- |
| `code-review.yml` | AI review of a pull request, reported as a `Code Review` check run | [Code Review](workflows/code-review.md) |
| `pr-feedback-dispatch.yml` | Turns review and check events into fix and merge dispatches | [PR Feedback Dispatch](workflows/pr-feedback-dispatch.md) |
| `pr-fix.yml` | One AI pass that fixes review feedback and failing CI | [PR Fix](workflows/pr-fix.md) |
| `quality-failure.yml` | Dispatches a fix pass for a failed quality run, or hands off | [Quality Failure](workflows/quality-failure.md) |
| `code-review.yml`, `quality-join.yml`, `pr-fix.yml`, `merge-decision.yml` | What the verdict of a review decides, as a table | [Review Verdict](workflows/review-verdict.md) |
| `qa.yml`, `quality-join.yml` | AI QA in its own job, joined with the code review | [Review and QA](workflows/review-and-qa.md) |
| `merge-decision.yml` | Deterministic merge gates, then an AI risk rating | [Merge Decision](workflows/merge-decision.md) |
| `ai-task.yml` | One task of the AI delivery flow, then chain or handoff | [AI Task](workflows/ai-task.md) |
| `ai-resume.yml` | Resumes a stopped stage on `/ai-resume` | [Pause and resume](delivery/pause-resume.md) |
| `ai-complement.yml` | Runs an agent on `/ai-complement` | [Complement](delivery/complement.md) |
| `branch-sync.yml` | Fast-forwards `develop` to `main` | [Branch Sync](workflows/branch-sync.md) |
| `branch-update.yml`, `branch-update-suggest.yml`, `branch-update-command.yml` | Brings a branch up to date after an AI safety review | [Branch Update](workflows/branch-update.md) |
| `release-note.yml` | Requires one changelog release per pull request | [Release Note](workflows/release-note.md) |
| `release.yml` | Tags and publishes the changelog release, then deploys | [Release](workflows/release.md) |
| `terraform.yml` | Terraform from pull requests: plan comments, `/apply`, S3 state and lock | [Terraform](workflows/terraform.md) |
| `terraform-permissions.yml` | Fails when the Cloudflare Terraform token lacks a permission | [Terraform Permissions](workflows/terraform-permissions.md) |
| `social-content-*.yml` | Generates, adjusts, and publishes social content batches | [Social Content](workflows/social-content.md) |
| `social-results.yml` | Reads the results of published posts weekly into the social memory | [Social Content](workflows/social-content.md#results) |
| `social-competitor-watch.yml` | Watches competitors weekly and saves the brief and learnings to the social memory | [Social Content](workflows/social-content.md#competitor-watch) |
| `nfse-watch.yml` | Watches every official NFS-e Nacional page and tracks each change in one issue per item for the `nfse-compliance` agent | [NFS-e Watch](workflows/nfse-watch.md) |

## Guides

| Topic | Docs |
| --- | --- |
| Pull request follow-up (review, fix, merge) | [PR feedback loop](workflows/pr-feedback-loop.md) |
| Milestone delivery with AI agents | [AI delivery flow](delivery/README.md) |
| Production errors to issues and fixes | [Issue intake and resolve](delivery/issue-intake-resolve.md) |
| Dependency bot PRs | [Dependency updates](delivery/dependency-updates.md) |
| How every workflow chains | [Flows](flows.md) |
| Recommended model and effort per stage | [Models](models.md) |
| Agent profiles of this repository | [`ai/`](ai/dependency-updates.md) |

## Reference

| Topic | Docs |
| --- | --- |
| Versioning, variables, model per stage, caller permissions | [Configuration](configuration.md) |
| Secrets from AWS Secrets Manager through GitHub OIDC | [Configuration](configuration.md#secrets-from-aws-secrets-manager) |
| Safeguards and what not to do | [Security](security.md) |

## Composite actions

| Action | Docs |
| --- | --- |
| `ai-harness` | [README](../actions/ai-harness/README.md) |
| `ai-task` | [README](../actions/ai-task/README.md) |
| `ai-delivery` | [README](../actions/ai-delivery/README.md) |
| `ai-complement` | [README](../actions/ai-complement/README.md) |
| `social-content` | [README](../actions/social-content/README.md) |
| `nfse-watch` | [README](../actions/nfse-watch/README.md) |
| `qa-evidence` | [README](../actions/qa-evidence/README.md) |
| `aws-secrets` | [README](../actions/aws-secrets/README.md) |
| `runtime-env` | [README](../actions/runtime-env/README.md) |
| `setup-gh` | [README](../actions/setup-gh/README.md) |
| `branch-update` | [README](../actions/branch-update/README.md) |
| `pr-gate` | [README](../actions/pr-gate/README.md) |
| `terraform-pr` | [README](../actions/terraform-pr/README.md) |
| `terraform-run` | [README](../actions/terraform-run/README.md) |
| `terraform-cloud-wait` | [README](../actions/terraform-cloud-wait/README.md) |
| `terraform-permissions` | [README](../actions/terraform-permissions/README.md) |
| `workflow-permissions` | [README](../actions/workflow-permissions/README.md) |
