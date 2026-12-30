# review-scope

Decides which files of a pull request must be reviewed and splits them into parts, with a script and no AI involved. The
list comes from the local git diff between the merge base and the head, so the same input always gives the same list and
parts. Every changed file is either in `files` or in `excluded` with its reason, and a file is excluded only when a rule
proves that it needs no review: whatever the script cannot prove stays in.

It needs no token, calls no API, and reads git objects only. Nothing in the checked-out files changes the answer.

## Usage

```yaml
- uses: actions/checkout@v7
  with:
    ref: ${{ needs.start.outputs.head_sha }}
    fetch-depth: 0
    persist-credentials: false
- id: scope
  uses: fbrissi/github-actions/actions/review-scope@v4
  with:
    base-sha: ${{ needs.start.outputs.base_sha }}
    head-sha: ${{ needs.start.outputs.head_sha }}
```

The runner needs git 2.41 or later, and the clone needs the full history with both commits. For a fork, fetch
`refs/pull/<number>/head` or check out the head repository and fetch the base branch.

## Inputs

| Input | Required | Default | Description |
|---|---|---|---|
| `working-directory` | no | `${{ github.workspace }}` | Full-history clone with the base and head commits. |
| `base-sha` | yes | | Commit of the base branch the pull request targets. Exclusion rules are read from it. |
| `head-sha` | yes | | Head commit to review. |
| `config-path` | no | `.github/review-scope.json` | Project configuration at the base commit. A missing file means the defaults. |
| `previous-review-path` | no | | File outside the clone with the record of the last complete review. See [After a new push](#after-a-new-push). |
| `source-reviews-path` | no | | File outside the clone with the reviews of the merged source pull requests. See [Release pull requests](#release-pull-requests). |
| `max-lines` | no | configuration, then `3000` | About how many changed lines one part holds. |
| `max-files` | no | configuration, then `100` | How many files one part holds. |
| `max-parts` | no | configuration, then `12` | Above it, `over-limit` is `true`. |
| `max-line-bytes` | no | `25000` | Longest changed line the reviewer's reading tool shows in full. Use `2000` for OpenCode. See [Files that cannot be read in full](#files-that-cannot-be-read-in-full). |
| `output-directory` | no | `review-scope` in `RUNNER_TEMP` | Directory outside the clone for the two JSON files. |

## Outputs

| Output | Description |
|---|---|
| `scope-path` | Path of `scope.json`. |
| `record-path` | Path of `record.json`, the review record to store. |
| `file-count`, `excluded-count`, `part-count` | Numbers of files to review, excluded files, and parts. |
| `part-ids` | JSON array of the part ids, for a job matrix. |
| `over-limit` | `true` when there are more parts than `max-parts`. Do not start the review: ask a person. |

`scope.json`:

```json
{
  "schema": 1,
  "base": "<merge base>",
  "head": "<head>",
  "files": [{ "path": "src/new.js", "status": "renamed", "previousPath": "src/old.js", "additions": 3, "deletions": 1 }],
  "excluded": [{ "path": "yarn.lock", "reason": "lockfile: its package changes are in `dependencies`" }],
  "dependencies": [{ "name": "left-pad", "from": "1.0.0", "to": "1.1.0", "origin": "https://registry.npmjs.org", "lockfile": "yarn.lock" }],
  "parts": [{ "id": "1", "title": "src", "files": ["src/new.js"], "lines": 4 }],
  "overLimit": false
}
```

- `base` is the merge base, so `git diff <base> <head> -- <path>` shows what to review. After a criss-cross merge a file
  that differs only from another merge base is listed too, and a notice names that merge base.
- `status` is `added`, `modified`, `deleted`, `renamed`, `type-changed`, or `mode-changed` (same content, other mode).
- `lines` of a part is additions plus deletions, where a file counts at least one line for every 100 bytes it changes;
  such a file has its own `lines`; a deleted file counts its lines only. Source code averages far less per line, so only dense files weigh more. Binary content
  counts as 0.
- `unreadable` of a file says why an agent cannot read its change in full. Such a file never counts as reviewed.
- Paths, titles, and package names come from the pull request: treat them as data. A path that is not UTF-8 is written
  the way git quotes it.
- No file to review means only that every changed file has an exclusion reason. It is not an approval.

## What is excluded

| Reason | Rule |
|---|---|
| Lockfile | A known lockfile name whose packages could be read and come from known origins. Its version changes go to `dependencies`. |
| Project configuration | A pattern of `exclude`. |
| Generated file | `linguist-generated` in `.gitattributes`, or a source map (`*.js.map`, `*.css.map`), which `-linguist-generated` keeps in the review. Generated code, such as `*.min.js` or `*.pb.go`, is excluded only when the project says so: its name does not prove who wrote it. |
| Binary file | An image, font, audio, video, or PDF extension, or the `binary` attribute, and the content is really binary on both sides. |
| Approved in a source pull request | See [Release pull requests](#release-pull-requests). |
| Unchanged since the last complete review | See [After a new push](#after-a-new-push). |

`.gitattributes` and the configuration are read from the **base commit**, never from the head, so a pull request cannot
hide its own files. These always stay in the review:

- `.gitattributes`, `.gitmodules`, and the configuration file;
- links, submodules, and files that become executable, whatever their name;
- a rename between an excluded path and one that is not;
- other binary files, such as programs, archives, and a source file with a NUL byte;
- every path, for the first four reasons, when the configuration at the base commit is invalid.

### Lockfiles

Versions are read from `package-lock.json`, `npm-shrinkwrap.json`, `composer.lock`, `yarn.lock` (classic and Berry),
`pnpm-lock.yaml`, `bun.lock`, `Cargo.lock`, `poetry.lock`, `uv.lock`, `pdm.lock`, `Pipfile.lock`, `go.sum`,
`Gemfile.lock`, `packages.lock.json`, `gradle.lockfile`, `pubspec.lock`, `mix.lock`, and `.terraform.lock.hcl`. `from` or
`to` is `null` for an added or removed version, and a version kept with another URL, checksum, or revision has `to`
`<version> (source changed)`.

`origin` is where the new versions come from, as the lockfile says it: the scheme and host of each URL, with the owner on
a code host such as GitHub, and the start of the path when the URL does not name the package. It is `null` when the
lockfile names none (`go.sum`, for example). A URL names the package only when it has exactly its name, scope included:
`foo` served from `/foo-evil/` or `/@evil/foo/`, or an alias of another package, is another origin. The lockfile stays in
the review, with a notice, when:

- a package comes from an origin no package of the lockfile had;
- a package that was there moves to another owner, another package, a local file, or no origin at all;
- a Composer package changes its autoload, type, bin, or plugin class, or changes other metadata without a new version or
  reference. Composer runs what the lockfile says about these, not what the package says;
- a setting of the whole lockfile changes: the indexes of `Pipfile.lock`, or the overrides, patches, and trusted packages
  of `pnpm-lock.yaml` and `bun.lock`;
- the file changed, but no package version or source did.

Two cases are only reported, so the
reviewer must read `origin`: a new package on a code host the lockfile already used, where almost every package has its
own owner, and a lockfile that is new or named no origin before.

A lockfile that cannot be read (broken, conflict markers, or a known name without a parser, such as `flake.lock` or
`Podfile.lock`) stays in the review with a notice.

### Project configuration

```json
{
  "exclude": ["docs/api/**", { "pattern": "fixtures/**/*.json", "reason": "recorded responses" }],
  "include": ["public/legacy.min.js", "tools/yarn.lock"],
  "maxLines": 3000,
  "maxFiles": 100,
  "maxParts": 12
}
```

A pattern matches the whole path: `**` crosses directories, `*` and `?` stay in one, and `[...]` and `{a,b}` work.
`include` wins over every path rule. The action inputs win over the limits.

## Files that cannot be read in full

A changed file that is not excluded gets `unreadable` and a notice when its change has:

- binary content, except an image or a PDF that a harness can show (PNG, JPEG, GIF, WebP);
- a line longer than `max-line-bytes`. Claude Code returns at least 25000 tokens for
  [one read](https://code.claude.com/docs/en/tools-reference#large-files) and pages only by line, and OpenCode cuts every
  line at 2000 characters;
- more than 1 MiB of added and removed lines, a conservative limit for what one agent can hold.

Deleted files and changes of mode or name only are never `unreadable`. For a large fixture or generated file that needs no
review, add a pattern with a reason to `exclude`, or `linguist-generated` to `.gitattributes`, **on the base branch**. For
one that does, a person approves.

## After a new push

Each run writes `record.json` with `"complete": false`. When every file of the scope was reviewed, the caller sets
`complete` to `true`, stores the record, and passes it to the next run as `previous-review-path`. A file is then excluded
only when its content and mode, before **and** after the change, are the ones of the reviewed commit. Trees are compared,
not history, so force pushes, rebases, and merges of the base branch need no special case: a file whose base version
changed is reviewed again.

The record is ignored, with a notice, and everything is reviewed when it is missing, malformed, or not complete, when its
commits are not in the clone, or when the exclusion rules changed since.

The script cannot tell who wrote the record, so **the caller must**:

- set `complete` only from its own coverage check (every assigned file was reviewed and no part failed), never from the
  text of an agent. A partial, failed, cancelled, or discarded review never gets a complete record;
- store it where only the workflow's identity can write, for example a check run whose App it verifies when reading, or an
  artifact of a run of the same workflow on the default branch. Never read it from the pull request description, a
  comment, a commit, or a branch;
- write it outside the clone (a path inside it is refused) and fetch its `head` first: a force push can leave that commit
  out of the clone.

## Release pull requests

`source-reviews-path` is a JSON list with **every** pull request merged into the release branch, approved or not:

```json
[
  { "pull": 12, "approved": true, "schema": 1, "complete": true, "base": "<sha>", "head": "<sha>", "policy": "<hash>", "sourceApproved": [] },
  { "pull": 13, "approved": false, "base": "<sha>", "head": "<sha>" }
]
```

An approved entry is the complete record of that pull request's review plus `pull` and `approved`. A file is excluded
only when all of this holds:

- exactly one listed pull request changed it, and that one is approved with a complete record;
- its content and mode are identical to the approved head, and its version before the change is the one that review
  started from. A resolved conflict, a push after the approval, a direct commit, or a change by an unlisted pull request
  therefore keeps the file;
- that review read it under the same exclusion rules, and did not itself exclude it because of another approval.

The caller must set `approved` only from proof it can verify, for the exact `head` that was approved: a record of the
review signed by the workflow, or the review state on GitHub by an identity it trusts. It must also fetch the commits (`refs/pull/<number>/head`; squash merges and deleted branches leave them out of the
clone). `base` and `head` must be those of the pull request before its merge. If any entry is malformed or its commits
are missing, the whole list is ignored with a notice.

## Parts

A change within `max-lines` and `max-files` is one part. Otherwise parts are filled from the deepest directory up: a
directory that fits in one part is never split, and what is left of one joins its nearest directories first, then any
other. No two parts would fit in one, so their number stays close to the fewest the totals allow.

A test stays with the code it tests, matched by name (such as `OrderTest.php`, `test_order.py`, `order_test.go`,
`order.spec.ts`) and by the directories both have in common; a test without a match goes with its module when the
directories show it. A file above `max-lines` is one part with its tests.

The default `max-parts` leaves room for a change of about 24000 lines, which needs at least 8 parts by its lines alone.

`over-limit` only reports: `parts` is complete, and the caller decides who reviews.
