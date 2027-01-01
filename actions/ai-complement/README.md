# ai-complement

Deterministic steps of the `/ai-complement <request>` command, with no AI involved. The reusable workflow
[`ai-complement.yml`](../../docs/delivery/complement.md) runs it; call it directly only to build your own variant of it.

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
| `dispatch-stages`, `branch-prefixes` | `start` | Stages the agent may start, and head branch prefixes the agent's commits may be pushed to. |
| `push-blocked` | `finish` | Why the agent job refused to push the commits. |
| `stage-workflows` | `finish` | `stage=file` overrides of the stage callers (defaults as in [`ai-delivery`](../ai-delivery/README.md#stage-callers)). |
| `issue-author-login` | `finish` | Bot of the App that creates the agent's issues (empty: the App that posted the reply). |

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
ai-complement-dispatch: <stage> [issue=<n> | pr=<n>] [-- <note>]
```

- `stage` is one of `dispatch-stages` (default `technical-refinement`, `readiness-review`, `issue-resolve`, `pr-fix`,
  `merge-decision`, `code-review`, `qa`); the workflow is always its configured caller. `implement`, milestone-wide,
  and repository-wide stages are never dispatched.
- `issue` must be the issue the command ran on, an issue the pull request closes, or an issue the agent created in
  this run: open, not a pull request, written by `issue-author-login` (empty: the App that posted the `working on it` reply) after that reply, and
  in the command's milestone (without a milestone, with none either), for example the sub-issues of a split. With one
  issue of the first two kinds it is the default; created issues are never the default. Pull request stages always get the pull request the command ran on.
- The milestone comes from the issue and `requested_by` is the commenter. The run's `instructions` are the person's
  request, followed by the agent's note (at most 500 characters) marked as data.
- Each line is checked like a resume marker; an invalid line is reported, never dispatched.
- Unlike `/ai-resume merge-decision`, a dispatched `merge-decision` posts no redecide marker: without new commits the
  merge gate skips a head it already decided.
