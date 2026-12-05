# Release Note

`.github/workflows/release-note.yml` runs on `pull_request` and fails unless the pull request adds exactly one
`## vX.Y.Z` heading to the changelog, as its first release heading, with non-empty notes and no existing tag. With
`exempt-paths`, a pull request that only changes matching paths (for example documentation, agent configuration, and
CI) and adds no heading passes with an empty `version`; one that adds a heading is still validated.

```yaml
  release-note:
    name: Quality / release-note
    if: ${{ github.event_name == 'pull_request' && github.base_ref == 'main' }}
    uses: fbrissi/github-actions/.github/workflows/release-note.yml@v1
    permissions:
      contents: read
    with:
      check-package-version: true
```

| Input | Default | Description |
|---|---|---|
| `changelog-path` | `CHANGELOG.md` | Changelog path. |
| `check-package-version` | `false` | Require `package.json` `version` to match the release. |
| `package-json-path` | `package.json` | `package.json` path. |
| `allow-empty-base-heading` | `false` | Accept filling the notes of the single empty heading already on the base branch (first release). |
| `exempt-paths` | `""` | Whitespace-separated path globs (shell `case` patterns; `*` also matches `/`) that need no release note, for example `*.md docs/* .ai/* .github/*`. Empty exempts nothing. |
| `runs-on` | `CI_RUNNER`, then `ubuntu-latest` | Runner label, or a JSON `runs-on` value (`{"group":"..."}`). |

Output: `version`, the release added by the pull request (empty for an exempt pull request).
