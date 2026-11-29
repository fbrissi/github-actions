# qa-evidence

Attaches the screenshots and recordings an AI QA run saved to the pull request, with the official GitHub CLI upload
(`gh pr comment --attach`, GitHub CLI 2.103.2 or newer for GitHub App installation tokens; the action installs it when
the runner has an older one), then puts the same comment, with the uploaded `user-attachments` links, on the open
issues the pull request closes: those GitHub links and those a closing keyword (`Closes #12`, `Fixes #12`,
`Resolves #12`) names at the start of a line of its body, since a pull request into a release branch links none. Each
file is uploaded once. On an issue, a later run updates the comment it posted for the same pull request. Nothing is
committed to the repository.

[`qa.yml`](../../.github/workflows/qa.yml) runs it in the `Attach QA evidence` job, on a fresh runner, from the
`qa-evidence-<pr>-<sha>` artifact of the QA job: the write token never exists in the job the agent ran in. That job
uses the same `runs-on` as QA, so the isolation holds on GitHub-hosted or ephemeral runners; on a persistent
self-hosted runner, a process the agent left behind could still reach it.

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
```

## Untrusted evidence

The files come from an agent that may be prompt-injected, so the action:

- reads only regular top-level files, opened without following links (links, directories, FIFOs, and the directory
  itself as a link are skipped), named with letters, digits, dots, dashes, and underscores, 1 byte to 10 MB, at most 10;
- accepts a file only when its bytes are PNG, JPEG, GIF, WebP, MP4, MOV, or WebM, whatever its extension, and uploads a
  private copy under a generated name;
- reduces captions from `captions.txt` (`<file name>: <caption>` per line) to letters, digits, spaces, and basic
  punctuation without `:` or `/` (so no links), at most 120 characters; images get them as alt text and recordings as a line in the comment (gh takes
  no alt text on a video);
- never writes a saved file name to the comment, the log, or the step summary: skipped entries are only counted.

The comment starts with `<!-- qa-evidence pr=<n> -->` and names the commit, the verdict, and the run.

## Inputs

| Input | Default | Description |
|---|---|---|
| `github-token` | – (required) | GitHub App installation token with `contents`, `pull-requests`, and `issues` write (the upload refuses a token without repository write access: "attaching files requires write access to the repository"). Never a token the agent had. |
| `dir` | – (required) | Evidence directory. |
| `pr-number` | – (required) | Pull request the evidence belongs to. |
| `head-sha` | `""` | Commit QA tested, shown in the comment. |
| `result` | `""` | QA verdict (`approved`, `changes-required`), shown in the comment. |
| `check-name` | `AI QA` | QA check run name, shown in the comment. |

Output: `attached`, the number of files attached. The step fails when the upload fails (for example when GitHub
refuses the App token). Run the tests with `node --test actions/qa-evidence/*.test.mjs`.
