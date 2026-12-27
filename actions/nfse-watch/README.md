# nfse-watch

Deterministic steps of [`nfse-watch.yml`](../../docs/workflows/nfse-watch.md): `detect` compares every official NFS-e
Nacional page on gov.br with the state kept in a GitHub issue and tracks each official item in one issue; `prompt`
builds the `nfse-compliance` agent prompt for one item issue. Node.js only, no dependencies.

## How it reads gov.br

The NFS-e portal is a Plone (Volto) site. Every page's JSON, the same blocks the HTML embeds, is served under
`https://www.gov.br/nfse/++api++/<path>`: folder items (files with `modified` and size, subpages, news), HTML blocks,
slate blocks, and slate tables. The crawl starts at the `roots` and follows every subpage under them, so a new page
(for example the cronograma of a new technical note) is found without a list of notes. From each page it reads:

| Entity | Kind | Fingerprint |
| --- | --- | --- |
| Page text outside tables | `page`, `api` (API pages) | text hash |
| File in a folder listing or linked from a block (`.pdf`, `.xlsx`, `.zip`, ...) | `technical-note` (number and version), `xsd`, `annex`, `document`, `regulation` | `modified` and size; SHA-256 and canonical content once downloaded |
| Table row (HTML or slate table; rowspan and section headers handled) | `schedule` (dated release or deployment rows, with restricted production and production dates), `api`, `regulation`, `table-row` | cell text hash |
| News item | `news` | title |

A page that fails to fetch or parse is reported and never hides the other pages; its items keep their previous state.

## No duplicate issues

Issues are opened per **item**, never per change, and the item id is a hidden marker
(`<!-- nfse-watch-item id=... -->`) in the issue:

| Item | Id |
| --- | --- |
| Technical note, with every file, annex, XSD package, and table row that names it (any version, URL, or page) | `nt:015` |
| XSD package without a note, per environment | `xsd:production`, `xsd:restricted`, `xsd:nfse-via` |
| Annex without a note, by number | `annex:i`, `annex:nfse-via:iv` |
| Other document, by its name without versions and dates | `doc:manual-municipios-api-adn-snnfse` |
| Schedule row, by note and release; deployment row by date | `schedule:nt-009:release-4`, `deployment:2026-12-08` |
| Regulation, by type, number, and year (file and table row) | `regulation:resolucao-9-2025` |
| API row or page, other row, page, news | `api:sefin-nacional-2`, `row:...`, `page:...`, `news:...` |

The newest issue of an item is found by its marker in the open **and** closed issues of the watch label (the issues
listing, which has no search index delay) and through the state's item registry (which still finds an issue whose label
a person removed). Each issue keeps a record marker with the changes already applied, the files (URL, version,
modified, SHA-256), and a deadline marker (`<!-- nfse-watch-deadline restricted=... production=... -->`), so a run
that repeats a change does nothing. The workflow's concurrency group keeps a manual and a scheduled run from racing.

| Case | What the watcher does |
| --- | --- |
| New item | Opens one issue with every change of the item, labeled `watch-label` and `pending-label`. |
| Same content again | Nothing. |
| Item issue open (not delivered yet) and the item changes (new version, new bytes, new date, reverted date) | Comments the delta on that issue, updates its record and deadline, and adds `pending-label` back. Never a new issue. |
| Item issue closed (delivered, not planned, or duplicate) and the item changes | Opens one follow-up issue with only the delta, `Follows #<previous>`, and comments the link on the previous issue. The chain continues on the newest issue. A closed issue is never reopened. |
| Schedule row of a delivered item changes after its production date passed | Comments the change on the closed issue as history; no new work. |
| Same bytes republished under another URL or page | Nothing (SHA-256 match with a known file). |
| Same URL with new bytes and no new version | A change of the item. |
| One document on several pages | One item; the issue lists every URL. |
| Note, annex, and XSD published together (same page, within 3 days) | One issue for the release; later files that name the note update it. |
| Row, file, or page removed | Comments a note on the item's issue (open or closed); never closes it and never opens one. |
| Cosmetic republication (same XSD schemas after removing comments and whitespace, same spreadsheet cell values, same PDF text when `pdftotext` is installed) | Comments it as low risk on the item's issue without `pending-label`; no new work. |
| A page cannot be read | One failure issue per page (assigned to `owner`), commented on later failures, closed when the page is read again. |
| More new items than `max-changes` in one run | One bulk issue carrying every item marker; later changes of those items update it. |

The first run (no state issue) records the baseline, including the SHA-256 of every file, and opens nothing; it waits
for a run where every page is read. Deleting the state issue makes the next run record a new baseline.

## Commands

| Command | Inputs | Outputs |
| --- | --- | --- |
| `detect` | `github-token` (`issues` write), `roots`, `watch-label`, `pending-label`, `state-label`, `max-changes`, `max-agent-runs`, `max-pages`, `owner`, `dry-run`, `issue` | `issues` (JSON array of pending item issues for the agent, oldest first), `changes`, `bootstrap`, `failed` |
| `prompt` | `issue`, `pending-label`, `owner`, `profile`, `milestone-policy`, `labels`, `delivery-label`, `rollout-strategy`, `auto-merge`, `max-risk` | `prompt` |

Input descriptions and defaults are in [`action.yml`](action.yml) and in the
[workflow docs](../../docs/workflows/nfse-watch.md).

## Data contract

Each change in an item issue body or update comment carries `<!-- nfse-watch-data {json} -->` (`--` escaped as
`-\u002d`) with `v` (1), `id`, `item`, `change` (`added`, `changed`, `removed`), `cosmetic`, `kind`, `key`, `title`,
`url`, `page`, `note`, `version`, `date`, `dates` (`restrictedProduction`, `production`, `date`, `columns`), `table`,
`row`, and `before`/`after` (`title`, `modified`, `size`, `sha256`, `canonical`, `cells`, `dates`, `version`). The
`nfse-technical-note-analysis` skill of fbrissi/ai-skills reads it.
