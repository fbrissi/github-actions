# Terraform

`.github/workflows/terraform.yml` runs Terraform from pull requests with an S3 backend, in place of HCP Terraform:
every pull request that changes a root gets a plan comment, `/apply` applies the saved plan of the reviewed commit,
and the pull request merges after a successful apply. Cloud credentials come from GitHub OIDC; no secret is stored
in GitHub.

| HCP Terraform | This workflow |
|---|---|
| Speculative plan on a pull request | Plan of each changed root, one comment per root (updated on every push) with the counts, the output, and the commit it was planned on; commit status `terraform/plan/<root>`. |
| Run queue per workspace | `concurrency` per repository and root: runs on the same root never run at once. GitHub keeps one pending run per group, so a newer run can drop a queued one before it starts; the dropped root keeps a `Queued` pending status (an apply never runs from it) and `/plan` or `/apply` runs it again. |
| State lock | S3 native lock file (`use_lockfile`); `/unlock <root> <lock-id>` force-unlocks. |
| Confirm & Apply | `/apply` comment, optionally behind environment reviewers. A check job first verifies the saved plan's SHA-256 against the hash the plan job published and posts `terraform show` of that file ("Plan to apply"), so reviewers approve the file itself; the apply verifies the hash again and Terraform refuses the plan if the state changed since. |
| Run history | Apply comments and the `terraform/apply/<root>` status on the commit. |

## Caller

```yaml
name: Terraform

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  issue_comment:
    types: [created]

permissions: {}

jobs:
  terraform:
    uses: fbrissi/github-actions/.github/workflows/terraform.yml@v2
    permissions:
      contents: read
      id-token: write
      pull-requests: write
      statuses: write
    with:
      roots: |
        [
          {"name": "org", "dir": "org"},
          {"name": "stacks-sandbox", "dir": "stacks", "paths": ["modules"], "var-files": ["sandbox.tfvars"]}
        ]
```

`issue_comment` runs the workflow file of the default branch, so the commands work only after the caller is merged.
Do not add a `paths` filter to `pull_request` that excludes the workflow file, or a change to the caller is never
planned.

Each root needs a partial backend block; the workflow passes the bucket, key, region, encryption, and lock settings:

```hcl
terraform {
  backend "s3" {}
}
```

## Commands

Commands are read from the first line of a new comment on a pull request. Bots never run them; the commenter needs
write, maintain, or admin permission (checked through the API); fork pull requests are refused. A rejected command
gets a reply with the reason.

| Command | What it does |
|---|---|
| `/plan [root...]` | Plans the named roots, or the roots the pull request changes, on the current head. |
| `/apply [root...]` | Applies the saved plans of the current head: the named roots (each needs a successful `terraform/plan/<root>` status on the head), or every root whose plan has changes and that was not applied on the head since its last plan (a successful apply deletes the saved plan). Needs `required-approvals` approvals of the head commit by people with write access, and a head that is not behind the base branch (otherwise the plan could revert what another pull request applied). Runs in the environment `<environment-prefix><root>`; the job checks again that the head did not move while it waited. |
| `/unlock <root> <lock-id>` | `terraform force-unlock` with the lock ID from the error, in the same environment as `/apply`. It skips the approval and head gates, so it runs the root of the default branch (never the pull request's code) without the apply secret; a root that exists only in the pull request is unlocked after the merge, or locally. |

`/apply` of several roots waits for the check of every root: if one check fails, no root is applied and the others
keep the `Queued` apply status; fix the failing root (usually `/plan` again) and comment `/apply` again.

A push after a plan makes `/apply` fail until the new head is planned (the push plans it). An apply that ran while
another pull request was planned makes that plan stale; Terraform refuses it and `/plan` refreshes it.

Make `terraform/apply/<root>` a required status if pull requests must not merge before they are applied.

## Inputs

| Input | Default | Description |
|---|---|---|
| `roots` | required | JSON array of roots. Keys: `name` (letters, digits, `_.-`), `dir` (relative to the repository), and optional `paths` (more directories whose changes plan the root, such as shared modules), `var-files` (array, relative to `dir`), `state-key`, `plan-role-arn`, `apply-role-arn`, `plan-env-secret-id`, `apply-env-secret-id` (each overrides the input or variable of the same name for that root). |
| `terraform-version` | `TF_VERSION`, then `1.17.3` | Terraform version. |
| `state-bucket` | `TF_STATE_BUCKET` | Bucket of the state and the saved plans. |
| `state-region` | `TF_STATE_REGION`, then `us-east-1` | Region of the bucket and of Secrets Manager. |
| `kms-key-id` | `TF_STATE_KMS_KEY_ID`, then the bucket default | KMS key of the state and the saved plans. |
| `plan-role-arn` | `TF_PLAN_ROLE_ARN` | Read-only role for plans. |
| `apply-role-arn` | `TF_APPLY_ROLE_ARN` | Role for applies and unlocks. |
| `plan-env-secret-id` | `TF_PLAN_ENV_SECRET_ID` | Secrets Manager JSON secret exported (masked) as environment variables for plans. |
| `apply-env-secret-id` | `TF_APPLY_ENV_SECRET_ID` | Same, for applies and unlocks. |
| `always-plan-pattern` | `^(\.github/workflows/\|\.terraform-version$)` | A changed file that matches plans every root. |
| `required-approvals` | `0` | Approvals `/apply` needs: latest review per person, of the head commit, by people with write access (bots excluded). |
| `environment-prefix` | `terraform-` | Applies and unlocks run in `<prefix><root>`. |
| `runs-on` | `CI_RUNNER`, then `ubuntu-latest` | Runner label, or a JSON `runs-on` value (`{"group":"..."}`). |

Variables hold only non-sensitive values (bucket, region, role ARNs, secret IDs). Defaults keys: state
`state/<owner>/<repo>/<root>.tfstate`, saved plans `plans/<owner>/<repo>/<root>/pr-<n>/<sha>.tfplan`.

## AWS setup

| Resource | Requirement |
|---|---|
| Bucket | Versioning, Block Public Access, SSE-KMS default encryption, a bucket policy that denies non-TLS requests. Expire `plans/` after a few days; keep noncurrent `state/` versions. |
| OIDC provider | `token.actions.githubusercontent.com`, audience `sts.amazonaws.com`. |
| Plan role | Trust `repo:<owner>/<repo>:pull_request` and `repo:<owner>/<repo>:ref:refs/heads/<default branch>` (comment commands run on the default branch). Read of what the roots manage, `s3:GetObject` on the state, `s3:PutObject`/`s3:DeleteObject` on `*.tflock`, `s3:GetObject`/`s3:PutObject` on `plans/` (the check job reads the saved plan with this role), `kms:Decrypt`/`kms:GenerateDataKey`, and only the secrets plans need. |
| Apply role | Trust only `repo:<owner>/<repo>:environment:<prefix><root>`. What the roots manage, state read and write, `plans/` read and delete, KMS, and the secrets applies need. |
| Environments | **Required:** each `<prefix><root>` environment allows deployments only from the default branch (Deployment branches and tags: Selected, the default branch). Comment commands run on the default branch, so they keep working, while a workflow pushed to any other branch cannot enter the environment and assume the apply role. Add required reviewers for production roots. |

## Secrets

- Plan files hold every value Terraform knows, so they go only to the S3 `plans/` prefix (SSE-KMS), never to
  artifacts, caches, or logs; `terraform show -json` is reduced to counts in a pipe and never written.
- Comments and logs show `terraform show` output, which hides sensitive values; a redaction pass also hides values
  that look like credentials. Keep secrets out of plans and state altogether: read provider credentials with
  ephemeral resources and set secret values with write-only arguments (Terraform 1.11 or later).
- Plans run the pull request's code (providers, `external` data sources, or a changed workflow file), so the plan
  role must be read-only and must not read the secrets applies need. The plan comment is `terraform show` of the
  hashed plan file, not the plan's stdout. Anyone with write access can still push a workflow to any branch that
  assumes the plan role, overwrites a saved plan, and forges the plan status with its hash; the "Plan to apply"
  comment of the check job then shows that file before the environment approval. Read it, not only the plan comment,
  and use environment reviewers wherever more than one person has write access. A bot comment can be edited by any
  workflow run with `pull-requests: write`, so the authoritative copy is the check job's log and summary (hash and
  `terraform show`), behind the comment's run link. Applies run the pull request's code as well, which any pull request driven apply does: the permission
  and approval gates and the environment reviewers are the control.
- Provider credentials that a root cannot read through an ephemeral resource can come from `plan-env-secret-id` and
  `apply-env-secret-id`: each key of the JSON secret must be a Terraform variable (`TF_VAR_<name>`); its value is
  masked in the log, exported for that job, and replaced by `[redacted secret]` (also in its escaped forms) wherever
  it appears in a comment. Declare those variables `ephemeral = true` (Terraform 1.10 or later): a saved plan stores
  the value of every other variable and the apply reuses it, so a non-ephemeral credential would be written to S3
  and the apply would run with the plan's credential instead of its own.

## Permissions

`contents: read`, `id-token: write`, `pull-requests: write`, `statuses: write`.
