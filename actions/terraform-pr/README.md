# terraform-pr

Pull request side of [`terraform.yml`](../../docs/workflows/terraform.md). Commands:

| Command | Reads | Does |
|---|---|---|
| `context` | `roots`, `always-plan-pattern`, `required-approvals`, the event | On `pull_request`, selects the changed roots (`mode=plan`). On an `issue_comment` with `/plan`, `/apply`, or `/unlock`, checks the commenter's permission (write, maintain, admin), the pull request (open, same repository), the approvals, and the head's `terraform/plan/<root>` statuses, then outputs `mode`, `roots`, `pr-number`, `sha`, and `lock-id`, and replies on the pull request. Rejections reply with the reason and output `mode=skip`. |
| `render` | `kind`, `root`, `outcome`, `text-file`, `summary-file`, `sha` | Writes the comment body to `body-file` (redacted, truncated to fit a comment) and outputs the status `description`. |
| `comment` | `pr-number`, `body-file`, `marker` | Updates the bot comment that starts with `marker`, or creates one. |
| `status` | `sha`, `context`, `state`, `description` | Sets a commit status linked to the run. |

The token needs `pull-requests: write` for replies and comments and `statuses: write` for statuses.
