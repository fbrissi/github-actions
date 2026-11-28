# ai-complement

Deterministic steps of the `/ai-complement <request>` command, with no AI involved. The reusable workflow
[`ai-complement.yml`](../../README.md#complement) runs it; call it directly only to build your own variant of it.

| Command | What it does |
|---|---|
| `start` | On an `issue_comment` `created` event whose first line is `/ai-complement <request>` (or `/ai-complemente`), written by a person (`OWNER`, `MEMBER`, or `COLLABORATOR`) with write, maintain, or admin permission, reacts with `eyes`, rejects fork pull requests and empty requests with a reply, reads the pull request (head and base branches, the issues it closes, the milestone), builds the agent prompt, and replies `working on it: <run link>`. |
| `finish` | Reads the agent's result file text: `ai-complement-dispatch:` lines are stage dispatches, the rest is the summary. When the agent run succeeded and nothing failed to push, validates up to three dispatches and sends them on the default branch, then edits the reply with the summary, the pushed commit, and the dispatched runs, and reacts with `rocket` (or `confused`). Fails when a dispatch fails. |

## Inputs

| Input | Command | Description |
|---|---|---|
| `command` | both | `start` or `finish`. |
| `github-token` | both | App installation token: `issues` and `pull-requests` write; `finish` also needs `actions` write to dispatch. |
| `context` | `finish` | The `context` output of `start`. |
| `result` | `finish` | Result of the agent job. |
| `push-result`, `pushed-sha` | `finish` | Result of the push job and the commit it pushed. |
| `commits`, `dirty` | `finish` | Commits the agent made, and `true` when it left uncommitted changes. |
| `output` | `finish` | Text of the agent's result file. |
| `stage-workflows` | `finish` | `stage=file` overrides of the stage callers (defaults as in [`ai-delivery`](../ai-delivery/README.md#stage-callers)). |

## Outputs (`start`)

| Output | Description |
|---|---|
| `action` | `run` or `skip`. |
| `context` | JSON context for `finish`. |
| `prompt` | Agent prompt. |
| `checkout-ref` | Pull request head branch, or the default branch on an issue. |
| `head-ref`, `base-sha` | Pull request head branch and base commit; empty on an issue. |
| `can-push` | `true` for an open same-repository pull request whose head is not the default branch. |

## Dispatch lines

```text
ai-complement-dispatch: <stage> [issue=<n>] [pr=<n>] [milestone=<title, percent-encoded>] [branch=<b>] [base=<b>] [-- <instructions>]
```

- `stage` is one of the `ai-delivery` stages; the workflow is always its configured caller.
- `issue` must be the issue the command ran on, or an issue the pull request closes; with one such issue it is the
  default. `pr` must be the pull request the command ran on, and is the default for pull request stages.
- `milestone` must be the milestone of the pull request or of one of those issues; it defaults to the issue's.
- `branch` is never the default branch. `requested_by` is the commenter. Each line is checked like a resume marker
  (`implement` needs `issue` and `branch`, and so on); an invalid line is reported, never dispatched.
