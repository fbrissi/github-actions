# terraform-pr

Pull request side of [`terraform.yml`](../../docs/workflows/terraform.md). Commands:

| Command | Reads | Does |
|---|---|---|
| `context` | `roots`, `always-plan-pattern`, `required-approvals`, `require-green-checks`, `ignored-checks`, the event | On `pull_request`, selects the changed roots (`mode=plan`). On an `issue_comment` with `/plan`, `/apply`, or `/unlock`, checks the commenter's permission (write, maintain, admin, or a custom role based on write), the pull request (open, same repository), and for `/apply` the approvals of the head commit by people with write access, that the head is not behind the base branch, that the other check runs and statuses of the head are green (unless `require-green-checks` is `false`; this workflow's own and those matching `ignored-checks` are skipped; without read access to check runs, statuses only), and the head's `terraform/plan/<root>` statuses (success, with the plan hash, which goes to each selected root as `plan-sha256`). Then outputs `mode`, `roots`, `pr-number`, `sha`, and `lock-id`, marks each selected root `Queued` (pending status) and, for a plan, the `terraform` merge gate `Planning`, and replies on the pull request. Rejections reply with the reason and output `mode=skip`. A pull request that changes no root sets `terraform` to success. |
| `render` | `kind`, `root`, `outcome`, `text-file`, `summary-file`, `sha`, `plan-sha256` | Writes the comment body to `body-file` (plan and check output in a `diff` fence with Terraform's `+`, `-`, `~`, `-/+`, `+/-` markers moved to column 0 so GitHub colors them, `~` and replacements as `!`; loaded secret values and AWS credentials replaced exactly, credential-looking values redacted, truncated to fit a comment) and outputs the status `description`, which for a plan ends with `sha256:<first 32 hex digits>`. |
| `comment` | `pr-number`, `body-file`, `marker` | Updates the bot comment that starts with `marker`, or creates one. |
| `status` | `sha`, `context`, `state`, `description` | Sets a commit status linked to the run. |
| `verify-head` | `pr-number`, `sha` | Fails unless the pull request is open and `sha` is still its head. |
| `gate` | `roots`, `sha` | Sets the `terraform` merge gate of `sha` from its `terraform/plan/<root>` and `terraform/apply/<root>` statuses: failure on a failed plan or apply, pending while planning or while a root with changes is not applied after its plan, success otherwise. Outputs `state` and `description`. |

The token needs `pull-requests: write` for replies and comments and `statuses: write` for statuses.
