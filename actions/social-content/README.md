# social-content

Deterministic steps of the social content workflows, with no AI involved. The reusable workflows
[`social-content-generate.yml`](../../docs/workflows/social-content.md), `social-content-adjust.yml`, and
`social-content-publish.yml` run it; call it directly only to build your own variant of them. The batch contract
(manifest, issue markers, state) belongs to the `fbrissi/ai-skills` social skills (`docs/social-content.md` there).

| Command | Used by | What it does |
|---|---|---|
| `fetch-skills` | generate, publish | Downloads `skills-repository` at `skills-ref` (a tag or SHA, never a branch) and keeps only `skills`, so the review and publisher scripts run without a harness. Output `skills-dir`. |
| `setup-media-tools` | generate, adjust | Installs `ffmpeg`/`ffprobe` (apt, when missing) and `piper-tts==<piper-tts-version>` in a virtual environment, and exports `PIPER_PYTHON`. Warns when Docker (image cards) is missing. |
| `matrix` | generate | Turns `platforms` into a JSON array (`facebook`, `instagram`, `youtube`, `linkedin`, `x`, `threads`). |
| `prompt` | generate, adjust | Builds the agent prompt (`generate [start <date>] profile <path>` or `adjust <issue> profile <path>`) and the run instructions (non-interactive, platform, label, Drive root, then `instructions`). Validates the date, path, and Drive root. |
| `gate` | adjust, publish | Reads the comment `comment-id` and checks: it starts with `slash-command` followed by a space or the end; the author is not a bot; `GET /repos/{owner}/{repo}/collaborators/{user}/permission` returns `write`, `maintain`, or `admin`; the issue is open, not a pull request, has `label`, and its batch header and manifest marker agree. With `mode: adjust` it also refuses a batch that is approved or has a `scheduled`, `published`, or `unknown` item. Reacts `eyes` when allowed. Strangers, bots, and unrelated issues are only logged; a writer on a review issue that cannot take the command gets a reply with the reason. |
| `target` | publish (manual and scheduled runs) | The issue half of `gate`, for runs without a comment; with `mode: confirm` a closed issue is accepted. |
| `pending` | publish (scheduled runs) | Reads `platforms.<platform>.publishing` (`api` or `manual`) from `profile`. Output `mode: sweep`: open issues with `label` whose `platform` batch is approved for its current revision and still has items that are not `scheduled`, `published`, or `skipped`, oldest first. For Facebook or YouTube in API mode, `mode: confirm`: open or closed issues updated in the last 45 days whose approved batch has a `scheduled` item whose `publish_at` passed in the last 7 days. Also outputs `publishing`. |
| `publish` | publish | Runs `publish.sh`: `approve` stamps the approval with `review-batch.mjs approve` (Instagram, LinkedIn, X, Threads, and any platform in manual publishing mode: then `social-manifest.mjs validate --for-publish --no-files`, and stops, `recorded=true`); `resume`, `sweep`, and `confirm` restore the manifest from the issue marker. `confirm` then runs the live check (`main.mjs confirm`: YouTube public oEmbed, Facebook Graph `is_published` or `published` with `FACEBOOK_PAGE_ACCESS_TOKEN`; a live item becomes `published`, one still not live an hour later gets `extra.live_alert_at`). Otherwise `review-batch.mjs fetch`, then, in manual mode, `main.mjs manual` (each due item to `slack-manual-channel` with its `social-manifest.mjs text`, UTM link, and media in the thread, recorded as `published` with `extra.manual`; fails without `SLACK_BOT_TOKEN` or the channel), else the platform publisher with `--execute` (Facebook and YouTube with `--retry`, Instagram, LinkedIn, X, and Threads with `--max instagram-max`, `linkedin-max`, `x-max`, or `threads-max`). X runs only with `secrets-writer: true` and gets `X_REFRESH_TOKEN_OUT` (a file next to the manifest, masked after the run). A failure whose output has `invalid_grant` adds an error that the refresh token expired or was revoked. Outputs `manifest`, `before`, `log`, `publishing`, and `recorded`; restore errors go to the log. |
| `rotate-secret` | publish (X) | Reads `secret-file` (missing or empty: nothing rotated), deletes it, masks the value, and saves it to the repository secret `secret-name` with `gh secret set` (stdin), using `github-token`, a GitHub App token with only Secrets write. Fails loudly without a token or when the save fails. Output `rotated` (`true`, `false`, or `failed`). |
| `save-state` | publish | Re-reads the issue body just before writing. Same batch and revision: merges per item id (entries this run changed over `before`, everything else from the body, the approval this run stamped) and writes it with `review-batch.mjs issue-body`. Another revision, another batch, or a header and marker that disagree: writes nothing (`saved=conflict`, `reason`). Skips when nothing was restored. After a save it refreshes the run folder `README.md` with `review-batch.mjs readme` (ai-skills v0.17.0+), which needs `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, and `GOOGLE_DRIVE_REFRESH_TOKEN` in the step environment; a failed refresh only warns. |
| `report` | publish | Comments the item table (status, time, link, error), stale items, items that need a manual check, and the publisher notes; closes the issue (`completed`) when every item is scheduled, published, skipped, or stale. With `mode: approved` it confirms an approval that only recorded the batch (`publishing: manual` says the items go to Slack). An `invalid_grant` in the log adds a line on renewing the refresh token. Scheduled runs comment only when an item's status, result, or error changed, or a failure no item records. With `save-outcome: failure` it only warns that the state was not saved; with `conflict` it comments this run's results as a note. Neither confirms an approval nor closes the issue. Opt-in Slack (`SLACK_BOT_TOKEN`): each item that became `published` (manual hand-overs excluded), `failed`, or `unknown`, or got `extra.live_alert_at`, and a failure no item records, go to `slack-published-channel`; with `run-mode: approve` and a successful approval, the review message of that revision in `slack-approval-channel` is edited to show the approval. With `secret-outcome: failure` it comments, and tells the published channel, that X needs a new authorization. Slack errors only warn. |
| `adjust-report` | adjust | Comments whether the adjust produced a new revision, none, or failed. |
| `notify-review` | generate, adjust | Opt-in (`SLACK_BOT_TOKEN` and `slack-approval-channel`): for each issue in `issues` (or `issue`), posts the review message (platform, batch week, revision, captions, issue and Drive links, commands), uploads up to 10 local thumbnails (an item's `thumbnail` or first image, at most 5 MB, from `<batches_dir>/<platform>/<batch_id>/`) in its thread, and comments a hidden `social-content:slack-review` marker on the issue. Slack errors only warn. Output `notified`. |
| `open-review` | generate | Fallback after the agent: for each manifest under `<batches_dir>/<platform>/` written since `since` that no open issue tracks (by `review.issue_number` or by the header), runs the copy guard and validation, uploads to Drive, creates the label when missing, opens `<Platform>: <date> (<n> items)` with `label`, records it with `set-issue`, and rewrites the body. A batch that fails the guard or validation is never opened. With no batch, it fails only when the agent failed. |

## Usage

```yaml
- uses: fbrissi/github-actions/actions/social-content@v2
  id: gate
  with:
    command: gate
    github-token: ${{ github.token }}
    issue: ${{ github.event.issue.number }}
    comment-id: ${{ github.event.comment.id }}
    slash-command: /aprove
    label: marketing-content
```

`gate`, `publish`, `save-state`, `report`, `adjust-report`, and `open-review` need a token with `issues` write;
`target` and `pending` need `issues` read. The collaborator permission endpoint needs only `metadata` read, which every
token has. `publish` and `open-review` read the Drive, Facebook, Instagram, R2, YouTube, LinkedIn, X (`X_CLIENT_ID`, `X_CLIENT_SECRET`,
`X_REFRESH_TOKEN`), Threads (`THREADS_ACCESS_TOKEN`, `THREADS_USER_ID`), and Slack (`SLACK_BOT_TOKEN`) variables listed in the
[root README](../../docs/workflows/social-content.md) from the step environment; empty optional values are unset so the
publishers use their defaults. Every script needs Node.js 22 or newer (installed when missing).
