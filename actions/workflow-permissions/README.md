# workflow-permissions

Checks that every job that calls a reusable workflow grants the permissions that workflow requests, through nested
workflows. When a caller grants less, GitHub refuses the run before any job starts, so nothing appears on the pull
request; this action fails in CI instead and names the caller job, the job that requests the permission, and the level.

## Usage

```yaml
jobs:
  workflow-permissions:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: fbrissi/github-actions/actions/workflow-permissions@v4
```

It reads every file in `.github/workflows` of the checkout. Workflows of other repositories are read through the GitHub
API at the ref the caller uses. Run it on pull requests that change workflows, and on a schedule if you follow a moving
tag such as `@v4`, because a release can start to request a permission without a change on your side.

## Inputs

| Input | Default | Description |
|---|---|---|
| `token` | `github.token` | Token that reads the called workflows, with `contents: read` on their repositories. The job's own token reads its repository and public ones. For workflows in other private repositories, pass one that can read them, for example a GitHub App installation token. |
| `own-references` | `remote` | How to read `owner/repo/.github/workflows/file.yml@ref` references to this same repository: `remote` at their ref, or `checkout` from the checked-out files. Use `checkout` in a repository whose workflows call each other by a release tag, so a change is checked before the tag moves. |

The job needs `contents: read`.

## Rules

They follow [GitHub's documentation](https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations)
and the parser in [`actions/runner`](https://github.com/actions/runner/tree/main/src/Sdk/WorkflowParser):

- `permissions` of a job replaces the workflow's, it does not add to it. Once one scope is named, the others are `none`;
  `write` includes `read`; `read-all` and `write-all` set every scope.
- The called workflow's top-level `permissions` and the `permissions` of each of its jobs must fit in what the caller
  job grants. Jobs behind an `if` count, even when they never run. A called job without permissions inherits.
- Each level of a nested call is checked against the level above. `./` references resolve in the repository and ref of
  the file that contains them. Loops, and more than ten connected levels, are errors, as on GitHub.

## Results

- **Error** (the step fails): a missing permission, or a workflow that could not be checked, because the file or ref
  does not exist, the token cannot read it, or its YAML uses a form the check does not read. It never passes in silence.
- **Warning** (the step passes): a caller without any `permissions`. It grants the repository's default token, which only
  the repository or organization settings tell, so the warning lists what the called workflow requests instead. Set
  those permissions on the job to have it checked.

The step summary lists both. The action has no dependencies: it reads only `permissions`, `jobs`, and `uses`, in block
form (`permissions` also inline, `{ contents: read }`), with anchors and aliases on those keys.

It does not check whether a job needs more than it requests, the organization's policy on which workflows may be called,
or whether the repository's settings cap the token.
