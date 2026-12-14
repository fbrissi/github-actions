# terraform-pr

Pull request side of [`terraform.yml`](../../docs/workflows/terraform.md). Commands:

| Command | Reads | Does |
|---|---|---|
| `context` | `roots`, `always-plan-pattern`, `required-approvals`, the event | On `pull_request`, selects the changed roots (`mode=plan`). On an `issue_comment` with `/plan`, `/apply`, or `/unlock`, checks the commenter's permission (write, maintain, admin, or a custom role based on write), the pull request (open, same repository), and for `/apply` the approvals of the head commit by people with write access, that the head is not behind the base branch, and the head's `terraform/plan/<root>` statuses (success, with the plan hash, which goes to each selected root as `plan-sha256`). Then outputs `mode`, `roots`, `pr-number`, `sha`, and `lock-id`, marks each selected root `Queued` (pending status), and replies on the pull request. Rejections reply with the reason and output `mode=skip`. |
| `render` | `kind`, `root`, `outcome`, `text-file`, `summary-file`, `sha`, `plan-sha256` | Writes the comment body to `body-file` (loaded secret values and AWS credentials replaced exactly, credential-looking values redacted, truncated to fit a comment) and outputs the status `description`, which for a plan ends with `sha256:<first 32 hex digits>`. |
| `comment` | `pr-number`, `body-file`, `marker` | Updates the bot comment that starts with `marker`, or creates one. |
| `status` | `sha`, `context`, `state`, `description` | Sets a commit status linked to the run. |
| `verify-head` | `pr-number`, `sha` | Fails unless the pull request is open and `sha` is still its head. |

The token needs `pull-requests: write` for replies and comments and `statuses: write` for statuses.
