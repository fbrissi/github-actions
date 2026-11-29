# qa-evidence

Publishes the screenshots and recordings an AI QA run saved. It validates them into a private directory, uploads them
as an artifact of the run, and comments on the pull request, and on the open issues it closes, with the download link
and a caption per file. The issues are those GitHub links and those a closing keyword (`Closes #12`, `Fixes #12`,
`Resolves #12`) names at the start of a line of the pull request body, since a pull request into a release branch links
none. On an issue, a later run updates the comment it posted for the same pull request. Nothing is committed to the
repository.

The screenshots are a download, not inline images: GitHub's inline attachment upload (`gh ... --attach`) accepts only a
person's token (the `gh auth login` OAuth token or a classic personal access token) and answers 404 to a GitHub App
installation token, whatever its permissions.

[`qa.yml`](../../.github/workflows/qa.yml) runs it in the `Attach QA evidence` job, on a fresh runner, from the
`qa-evidence-<pr>-<sha>` artifact of the QA job: the write token never exists in the job the agent ran in. The job uses
the same `runs-on` as QA, so this isolation holds on GitHub-hosted or ephemeral runners; on a persistent self-hosted
runner, a process the agent left behind could still reach it.

## Usage

```yaml
steps:
  - uses: actions/download-artifact@v8
    with:
      name: qa-evidence-${{ inputs.pr-number }}-${{ needs.start-qa.outputs.head_sha }}
      path: ${{ runner.temp }}/qa-evidence
  - uses: fbrissi/github-actions/actions/qa-evidence@v1
    with:
      github-token: ${{ steps.app-token.outputs.token }}
      dir: ${{ runner.temp }}/qa-evidence
      pr-number: ${{ inputs.pr-number }}
      head-sha: ${{ needs.start-qa.outputs.head_sha }}
      result: ${{ needs.qa.outputs.result }}
      artifact-name: qa-evidence-validated-${{ inputs.pr-number }}-${{ needs.start-qa.outputs.head_sha }}
```

## Untrusted evidence

The files come from an agent that may be prompt-injected, so the action:

- reads only regular top-level files, opened without following links. It skips links, directories, FIFOs, and the
  whole directory when it is a link. Names may use only letters, digits, dots, dashes, and underscores; each file must
  be 1 byte to 10 MB, and at most 10 files are kept;
- keeps a file only when its bytes are PNG, JPEG, GIF, WebP, MP4, MOV, or WebM, whatever its extension, and uploads a
  private copy under a generated name (`evidence-<n>.<ext>`);
- reduces captions from `captions.txt` (`<file name>: <caption>` per line) to letters, digits, spaces, and basic
  punctuation without `:` or `/` (so no links), at most 120 characters;
- never writes a saved file name to the comment, the log, or the step summary: left-out entries are only counted. The
  only link in the comment is the artifact URL, checked to be an artifact of a run.

The comment starts with `<!-- qa-evidence pr=<n> -->` and names the commit, the verdict, and the run. The download
needs read access to the repository.

## Inputs

| Input | Default | Description |
|---|---|---|
| `github-token` | – (required) | GitHub App installation token with `pull-requests` and `issues` write and `contents` read. Never a token the agent had. |
| `dir` | – (required) | Evidence directory. |
| `pr-number` | – (required) | Pull request the evidence belongs to. |
| `artifact-name` | `qa-evidence-validated-<pr>-<run id>-<attempt>` | Name of the artifact of the validated files; unique per run. A rerun overwrites it. |
| `retention-days` | `7` | Days the artifact is kept. |
| `head-sha` | `""` | Commit QA tested, shown in the comment. |
| `result` | `""` | QA verdict (`approved`, `changes-required`), shown in the comment. |
| `check-name` | `AI QA` | QA check run name, shown in the comment. |

Outputs: `count`, the number of files that passed validation (`attached` is a deprecated alias), and `artifact-url`,
empty when none did. The action
fails when the upload or the pull request comment fails. Run the tests with `node --test actions/qa-evidence/*.test.mjs`.
