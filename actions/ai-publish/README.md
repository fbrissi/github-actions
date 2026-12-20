# ai-publish

Keeps GitHub App private keys out of the jobs that run an AI agent or pull request code. In a job with
`id-token: write`, every step can mint the job's OIDC token, so code there can read everything the job's AWS role can.
The agent's job therefore runs with a read-only `GITHUB_TOKEN`, and a separate job, in an environment only the App keys
role trusts, publishes what the agent produced after validating it. The AI workflows run it when
[`app-role-to-assume`](../../docs/configuration.md#keep-the-app-keys-away-from-the-agent-app-role-to-assume) is set.

| Command | Job | What it does |
|---|---|---|
| `prepare` | trusted (never runs the agent or pull request code) | Fetches `refs` into a fresh bare repository (no checkout, hook, or filter runs) and bundles them; with `closing-issues: true`, writes the issues `pr-number` closes, and their parent issues, to `issues/<number>.md`; with `failed-logs-sha`, writes the last 200 KB of the log of each failed GitHub Actions check run on that commit (at most 10) to `ci-logs/`. Uploads all of it as `artifact`. |
| `checkout` | agent | Downloads `artifact`; when it has a bundle, replaces the workspace with a clone of it and checks out `refs` (the first bundled branch when empty), every bundled branch under `origin/`. The `dir` output holds the files. |
| `collect` | agent, after the agent | Uploads as `artifact` the requests the agent queued in `outbox` (the `github-outbox` of [`ai-harness`](../ai-harness/README.md#github-outbox); at most 100 files of 1 MB), its commits after `start-sha` as a git bundle, and `files` (at most 1 MB each, under `files/`). Not a security boundary: `publish` checks everything again. |
| `publish` | trusted, needs `github-token` (a GitHub App token) | Downloads `artifact` and, before any write: refuses a link or special file anywhere in it, every request no `allow` line allows, more than `max-requests`, a body over 256 KB or 1 MB in all, and the whole result when the head of `pr-number` is no longer `head-sha`. Then pushes the commits to `push-branch` from a fresh bare repository, never forced, only when the branch is still at `start-sha`, the bundle head contains it and is the head the agent's job recorded, and no commit changes `.github/workflows/**` (unless `allow-workflow-changes`, or the file is identical in `base-sha`, so a base merge passes). Then sends the requests in order. |

## `allow`

One allowed request per line, `METHOD path [field=value | !field ...]`:

- In the path, `{repo}`, `{pr}`, and `{head}` are this run's repository, `pr-number`, and `head-sha`; `{id}` is any
  number and `{name}` any single path segment. Everything else must match exactly, and no query string is allowed.
- `field=value` pins a body field: a different value refuses the request, a missing one is set (for example
  `POST repos/{repo}/pulls/{pr}/reviews commit_id={head}` publishes a review only on the reviewed head, and
  `PUT repos/{repo}/pulls/{pr}/merge sha={head}` merges only the decided head). `!field` refuses a body with that field.
- `POST graphql mutation=a,b` allows the listed GraphQL mutations of [`mutations.json`](mutations.json)
  (`resolveReviewThread`, `addPullRequestReviewThreadReply`). A GraphQL request is sent only when its query is one of
  those documents byte for byte (after trimming) and its variables are exactly the document's, each a non-empty
  string, with the thread id only in the `$threadId: ID!` variable; any other query (a literal id, an alias, a comment,
  a second operation, a fragment) is refused. `ai-outbox resolve-thread` and `reply-thread` write these documents.
- Whatever the lines allow, a comment update (`PATCH repos/{repo}/issues/comments/{id}` or
  `PATCH repos/{repo}/pulls/comments/{id}`) is sent only when the comment is on `pr-number` and its author is
  `<app-slug>[bot]`, and a GraphQL mutation only when its review thread is on `pr-number` in this repository. Both are
  read with `github-token` before anything is pushed or sent.
- A review (`POST repos/{repo}/pulls/{pr}/reviews`) with inline comments is checked against the pull request's diff
  (`GET .../pulls/{pr}/files`). An inline comment whose file, line, or range is not in the diff would make GitHub refuse
  the whole review (422), so it is moved into the review body as `` `path:line`: comment `` and the review is sent with
  the anchored comments only.

## Inputs

| Input | Default | Description |
|---|---|---|
| `command` | – (required) | `prepare`, `checkout`, `collect`, or `publish`. |
| `artifact` | – (required) | Artifact name, unique per run attempt (for example `<workflow>-result-${{ github.run_id }}-${{ github.run_attempt }}`). |
| `github-token` | `""` | `prepare`: reads the repository, issues, and check logs. `publish`: the App installation token that pushes and sends the requests. |
| `refs` | `""` | `prepare`: branches bundled. `checkout`: branch checked out. |
| `pr-number` | `""` | `prepare`: pull request whose closing issues are exported. `publish`: `{pr}` in `allow`, and the pull request whose head must still be `head-sha`. |
| `closing-issues` | `false` | `prepare`: export the closing issues. |
| `failed-logs-sha` | `""` | `prepare`: commit whose failed check logs are saved. |
| `outbox` | `""` | `collect`: directory of the queued requests. |
| `start-sha` | `""` | `collect`: commits after it are bundled. `publish`: the push branch must still point to it. |
| `files` | `""` | `collect`: newline-separated files to hand over (for example the harness output). |
| `head-sha` | `""` | `publish`: expected head of `pr-number`, and `{head}` in `allow`. |
| `push-branch` | `""` | `publish`: branch the commits are pushed to; empty refuses any commit. |
| `base-sha` | `""` | `publish`: base commit for the workflow-file check and the `base-merged` output. |
| `allow-workflow-changes` | `false` | `publish`: let the commits change `.github/workflows/**`. |
| `allow` | `""` | `publish`: allowed requests, see above. |
| `app-slug` | `""` | `publish`: slug of the App behind `github-token`; queued comment updates must target its own comments. |
| `max-requests` | `30` | `publish`: most requests sent. |

Outputs: `dir` (`checkout`, `publish`: the downloaded files), `commits` (`collect`), `pushed-sha`, `base-merged`
(`true` or `false` with `base-sha` and a push), and `requests` (`publish`).

## Usage

```yaml
jobs:
  agent:
    permissions:
      contents: read
      id-token: write # the models role only
    environment: code-review
    steps:
      # ... checkout, install, load the model keys ...
      - id: review
        uses: fbrissi/github-actions/actions/ai-harness@v3
        with:
          prompt: Review pull request #12.
          github-token: ${{ github.token }}
          github-outbox: ${{ runner.temp }}/ai-outbox
      - uses: fbrissi/github-actions/actions/ai-publish@v3
        with:
          command: collect
          artifact: review-${{ github.run_id }}-${{ github.run_attempt }}
          outbox: ${{ runner.temp }}/ai-outbox
          files: ${{ steps.review.outputs.output-file }}

  publish:
    needs: agent
    permissions:
      id-token: write # the App keys role only
    environment: ai-publish
    steps:
      # ... load the App key, create the App token ...
      - uses: fbrissi/github-actions/actions/ai-publish@v3
        with:
          command: publish
          artifact: review-${{ github.run_id }}-${{ github.run_attempt }}
          github-token: ${{ steps.app-token.outputs.token }}
          pr-number: "12"
          head-sha: ${{ needs.start.outputs.head_sha }}
          allow: |
            POST repos/{repo}/pulls/{pr}/reviews commit_id={head}
            POST repos/{repo}/issues/{pr}/comments
```

The artifacts are kept one day. On a public repository anyone signed in can download them while they exist, so they
hold only what the agent produced or could read; never put a secret in them.
