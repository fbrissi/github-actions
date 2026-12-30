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
| Colored plan in the UI | The job log keeps Terraform's terminal colors (plan, check, and apply); comments show the output in a `diff` fence with a link to that colored log. |
| Merge only after apply | The `terraform` commit status of the head: green only when nothing needs applying. Require it in the ruleset. |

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
    uses: fbrissi/github-actions/.github/workflows/terraform.yml@v4
    permissions:
      actions: read
      checks: read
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
| `/apply [root...] [--force <reason>]` | Applies the saved plans of the current head: the named roots (each needs a successful `terraform/plan/<root>` status on the head), or every root whose plan has changes and that was not applied on the head since its last plan (a successful apply deletes the saved plan). Needs the [approver gate](#approver-gate) when it is on, `required-approvals` approvals of the head commit by people with write access, a head that is not behind the base branch (otherwise the plan could revert what another pull request applied), and, with `require-green-checks` (default), the other checks of the head green (see [Checks gate](#checks-gate)). Runs in the environment `<environment-prefix><root>`; the job checks again that the head did not move while it waited. |
| `/unlock <root> <lock-id>` | `terraform force-unlock` with the lock ID from the error, in the same environment as `/apply`. It follows the [approver gate](#approver-gate) like `/apply`, and skips the other approval and head gates, so it runs the root of the default branch (never the pull request's code) without the apply secret; a root that exists only in the pull request is unlocked after the merge, or locally. |

`/apply` of several roots waits for the check of every root: if one check fails, no root is applied and the others
keep the `Queued` apply status; fix the failing root (usually `/plan` again) and comment `/apply` again.

A push after a plan makes `/apply` fail until the new head is planned (the push plans it). An apply that ran while
another pull request was planned makes that plan stale; Terraform refuses it and `/plan` refreshes it.

## Approver gate

`apply-approvers` and `apply-without-approval` limit who runs `/apply` and `/unlock` (both empty, the default, turn
the gate off). Each is a list of GitHub logins, one per line or comma separated, with or without `@`, compared
case-insensitively. With either set:

- a commenter in `apply-without-approval` runs the command without an approval;
- anyone else needs an approval of the current head commit by a login in `apply-approvers` that is not the commenter:
  that login's latest review (approved, changes requested, or dismissed) is an approval of the head, and the login has
  write access. An approval of an older commit, a bot's, an unlisted person's, or the commenter's own never counts;
- otherwise the command is refused with a reply such as "`/apply` by @dev needs an approval of `1a2b3c4` from @owner".

The gate adds to `required-approvals` and the other gates; it does not replace them. `/unlock` follows it because it
runs with the apply role in the apply environment and can break a running apply. A push changes the head, so it needs
a new approval. For example, a team where `owner` applies directly and `dev` applies once `owner` approves:

```yaml
with:
  apply-approvers: owner
  apply-without-approval: owner
```

Pair it with a branch ruleset that requires an approval before merging so the same rule holds for the merge.

## Merge gate

Every same-repository pull request head gets one commit status, `terraform`, that says whether it may merge. Require
`terraform` in the branch ruleset (Require status checks to pass) so a pull request merges only after its Terraform
changes are applied:

1. A push plans the changed roots: `terraform` is `pending` "Planning". A head that changes no root gets `success`
   "No Terraform root changed" at once.
2. After the plans: `failure` "Plan failed: <roots>" if a plan failed; `success` "No changes" if no plan has changes;
   otherwise `pending` "Apply required: comment /apply", which blocks the merge.
3. `/apply`, then after the applies: `success` "Applied: <roots>" once every root with changes on the head has a
   successful `terraform/apply/<root>` newer than its `terraform/plan/<root>` (roots whose plan has no changes count as
   done); `failure` "Apply failed: <roots>" if an apply failed; otherwise `pending` "Apply required: <roots left>".
4. Merge. A new push plans again, so the new head starts over at step 1.

The gate counts every root with a plan status on the head, so `/plan <root>` cannot hide another root's failed plan
or missing apply. Fork pull requests are not planned and never get `terraform`, so a required `terraform` blocks them;
merge those through a same-repository branch. The per-root `terraform/plan/<root>` and `terraform/apply/<root>`
statuses stay as before.

## Checks gate

With `require-green-checks` (`true` by default), `/apply` is refused while another check of the head is not green, and
the reply lists up to ten of them:

- a check run that is not completed (queued or in progress), or that concluded `failure`, `timed_out`, `cancelled`,
  `action_required`, `startup_failure`, or `stale` (`success`, `neutral`, and `skipped` pass);
- a commit status whose latest state is `pending`, `failure`, or `error`.

This workflow's own checks never count: the statuses `terraform`, `terraform/plan/<root>`, and
`terraform/apply/<root>`, and the check runs of its jobs (`Terraform / context`, `Terraform / plan <root>`,
`Terraform / check <root>`, `Terraform / apply <root>`, `Terraform / unlock <root>`, `Terraform / gate plan`,
`Terraform / gate apply`, whatever the caller's job prefix). Add other checks to ignore to `ignored-checks`
(regular expressions matched against check run names and status contexts, one per line or comma separated), or leave
the gate off (`require-green-checks: "false"`). `/plan` and `/unlock` are not gated.

A check that itself waits for the apply (for example one that polls the `terraform` status) would block `/apply` for
good: name it in `ignored-checks`.

Only the newest run of each job of a workflow counts, so a cancelled run that a newer one replaced does not block. The
context job reads the check runs with `checks: read` and their workflow with `actions: read`; the caller job must grant
both. An action caller whose token cannot read them is refused, since the gate cannot tell that the checks are green.

### Forced apply

For an emergency, `/apply [root...] --force <reason>` skips the checks gate, for example when there is no time to wait or
a dependency audit is red for an unrelated reason:

- only repository admins listed in the `TF_APPLY_FORCE_USERS` variable, or in the `apply-force-users` input, which wins,
  can use it. Both empty, the default, turn it off, and an admin who is not listed cannot use it. The admin rule is there
  because anyone with write access can edit a repository variable. List the people in the bypass list of the ruleset that protects the merge: GitHub shows that list only to
  administrators, so the workflow cannot read it, and both must be changed together;
- the reason is required, and everything after `--force` is the reason, so roots go before it;
- it skips nothing else: write access, the approver gate, `required-approvals`, a successful plan of the head, and a
  branch up to date with its base still apply;
- the reply records who forced it, the reason, and the checks that were failed or running.

The commands run the workflow of the default branch, so a pull request cannot change these rules.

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
| `require-green-checks` | `true` | `/apply` waits for the other checks of the head to be green; `false` turns it off ([Checks gate](#checks-gate)). |
| `ignored-checks` | empty | Regular expressions, one per line or comma separated, of check run names and status contexts the checks gate ignores. |
| `apply-approvers` | empty | Logins whose approval of the head lets someone not in `apply-without-approval` run `/apply` or `/unlock` ([Approver gate](#approver-gate)). |
| `apply-without-approval` | empty | Logins that run `/apply` and `/unlock` without an `apply-approvers` approval ([Approver gate](#approver-gate)). |
| `apply-force-users` | `TF_APPLY_FORCE_USERS`, then empty (off) | Logins of repository admins that may run `/apply --force <reason>`, which skips only the checks gate ([Forced apply](#forced-apply)). |
| `environment-prefix` | `terraform-` | Applies and unlocks run in `<prefix><root>`. |
| `runs-on` | `CI_RUNNER`, then `ubuntu-latest` | Runner label, or a JSON `runs-on` value (`{"group":"..."}`). |
| `apply-fallback-runs-on` | empty (off) | Runner of the apply of a root whose saved plan changes a resource matching `apply-fallback-pattern`, for example `ubuntu-latest` when `runs-on` is a self-hosted runner inside the infrastructure the apply changes (its nodes, cluster or runner controller). |
| `apply-fallback-pattern` | empty (off) | Extended regex matched against the addresses of the resources the saved plan changes. `apply-check` decides per root (a root without plan text falls back, to stay safe); the decision is shown as a notice. |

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

`actions: read`, `checks: read`, `contents: read`, `id-token: write`, `pull-requests: write`, `statuses: write`.
