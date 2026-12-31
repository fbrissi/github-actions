# Social Content

Three reusable workflows run the social content flow of `fbrissi/ai-skills` (`v2`, `docs/social-content.md`
there): an agent per platform (`facebook-content`, `instagram-content`, `youtube-content`, `linkedin-content`,
`x-content`, `threads-content`) generates a batch and opens
a review issue, writers ask for changes with `/adjust` or approve with `/aprove`, and deterministic publishers (no
LLM) schedule or publish the approved batch. Everything project-specific lives in the caller's profile
(`docs/ai/social-content.md`, from the ai-skills `social-profile-template.md`) and its secrets.

```mermaid
flowchart LR
  C["weekly cron"] --> G["social-content-generate.yml<br/>one job per platform"]
  G --> A["agent generate:<br/>plan, copy, media, guard,<br/>Drive upload, review issue"]
  A -. "no issue opened" .-> F["open-review fallback:<br/>guard, validate, upload, issue"]
  A --> I{"review issue<br/>label + manifest marker"}
  F --> I
  I -->|"/adjust id: change"| J["social-content-adjust.yml<br/>agent adjust issue"]
  J --> I
  I -->|"/aprove"| P["social-content-publish.yml"]
  P -->|"Facebook, YouTube"| S["schedule natively now"]
  P -->|"Instagram, LinkedIn, X, Threads,<br/>manual mode"| M["mark approved"]
  K["cron per platform"] --> P2["social-content-publish.yml<br/>sweep"] --> Q["publish due items (or hand them<br/>to Slack in manual mode),<br/>save state, close when done"]
  K2["Facebook or YouTube cron"] --> P3["social-content-publish.yml<br/>confirm"] --> L["scheduled items live?<br/>mark published"]
```

The review issue is the batch's durable record: its first line is `<!-- social-content:batch platform=<p>
batch=<id> revision=<n> -->` and its last line the gzip and base64 manifest marker, which holds the publishing state
after every run (Drive holds the media). Only comments that start with the command and then a space or the end count,
from people (never bots) whose `GET /repos/{owner}/{repo}/collaborators/{user}/permission` is `write`, `maintain`, or
`admin`, on an open issue with the label and a consistent header and marker. Permission is the API's `role_name` (or
`permission`), as in the ai-skills scripts, so a custom repository role does not count as write access.

Concurrency and the issue body:

- Adjust, approve, and manual publish runs of one issue share the group `fbrissi-social-content-<repo>-<issue>` with
  `cancel-in-progress: false`, so human commands run one at a time and the gate checks each one again when it starts.
- Scheduled Instagram sweeps use their own group, `fbrissi-social-content-sweep-<repo>-<issue>`, so a sweep never
  displaces a waiting command; a missed sweep is picked up by the next one.
- Because a sweep can overlap an adjust or approve, the publish workflow re-reads the body just before writing its
  state. On the same batch revision it merges per item id, keeping entries another run wrote and taking only those this
  run changed. When the revision moved (an adjust bumped it) it writes nothing and comments this run's results as a
  note, so nothing published is lost; check those items before approving the new revision.
- An adjust never overlaps a publisher run: its gate, inside the issue group, refuses `/adjust` on a batch that is
  approved or has an item `scheduled`, `published`, or `unknown`, and replies that the changes belong in a new batch.
  Sweeps publish only approved batches, and an approval cannot land while an adjust runs (same group), so the agent
  never rewrites a body a publisher may be writing.
- GitHub keeps one waiting job per group, and a newer one cancels it without a comment. Two quick commands on one issue
  can therefore drop the first. A dropped `/adjust` is not lost: the next adjust reads every `/adjust` comment since the
  last revision. A dropped `/aprove` must be repeated (an `/adjust` after it starts a new revision anyway).

## Generate

`social-content-generate.yml` runs one job per platform. Each job installs Node.js 24, ffmpeg and Piper TTS (`video`,
always for YouTube; image cards render in Docker) and downloads the media programs again in every run: these jobs hold
credentials, and a job of another workflow on the same branch could have written a shared cache. It then runs the platform agent through `ai-harness` in `generate` mode with the skills `social-content-plan copy-guard
image-cards social-review` (plus `video-shorts`, and `extra-skills`). The agent uploads to Drive under
`<drive root>/<Platform>/<YYYY-MM-DD HH-mm>/<date>/` (one folder per run, with a `README.md` schedule) and opens the
issue. The agent step has `continue-on-error`: a deterministic step
then opens the issue for each batch the agent wrote in this run that no open issue tracks, only after the copy guard
and validation pass. The job fails when the agent failed and left no batch, when the batch's `copy-guard.json` (written by
ai-skills versions that correct copy in the same run) says every item failed or the agent stopped while correcting, or
when a batch cannot be opened. When only some items failed, the others go to review. A `copy-guard.json` that did not
pass is ignored for a batch already in review and, without a manifest, when the run left another batch in review. With an approval channel, Slack is
told why a job failed ([Failure notice](#failure-notice)).

```yaml
# .github/workflows/social-content.yml
name: Social Content

on:
  schedule:
    - cron: "0 12 * * 5" # Friday 9:00 in America/Sao_Paulo
  workflow_dispatch:
    inputs:
      start:
        description: First date of the batch (YYYY-MM-DD); empty takes next week.
        required: false
        type: string
      platforms:
        description: Platforms to generate.
        required: false
        type: string
        default: facebook instagram youtube

permissions: {}

jobs:
  generate:
    uses: fbrissi/github-actions/.github/workflows/social-content-generate.yml@v4
    permissions:
      contents: read
      id-token: write
      issues: write
    with:
      platforms: ${{ inputs.platforms || 'facebook instagram youtube' }}
      start: ${{ inputs.start }}
    secrets:
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
      GOOGLE_DRIVE_CLIENT_SECRET: ${{ secrets.GOOGLE_DRIVE_CLIENT_SECRET }}
      GOOGLE_DRIVE_REFRESH_TOKEN: ${{ secrets.GOOGLE_DRIVE_REFRESH_TOKEN }}
```

| Input | Default | Description |
|---|---|---|
| `platforms` | `facebook instagram youtube` | Platforms, one job each (spaces or commas): `facebook`, `instagram`, `youtube`, `linkedin`, `x`, `threads`. Add `linkedin` once the LinkedIn app has the Community Management API; `x` and `threads` need a `skills-ref` with the `x-content` and `threads-content` agents. |
| `start` | `""` | First date of the batch, `YYYY-MM-DD`; empty takes the next week in the profile time zone. |
| `profile` | `docs/ai/social-content.md` | Profile with the context and the `## Parameters` block. |
| `label` | `marketing-content` | Review issue label; keep it equal to the profile's `review.label`. |
| `drive-root` | `""` | Drive root folder; empty uses the profile's `review.drive_root`. |
| `instructions` | `""` | Extra instructions for this run. |
| `video` | `true` | Video tools and `video-shorts` for Facebook and Instagram; YouTube always gets them. |
| `extra-skills` | `""` | Optional skills the agents use when installed, for example `copywriting social remotion-best-practices ffmpeg dev`. |
| `skills-ref` | `v2` | fbrissi/ai-skills tag or SHA. |
| `harness`, `opencode-model`, `opencode-variant`, `claude-model`, `claude-effort` | variables | See [Variables](../configuration.md#variables). |
| `timeout-minutes` / `job-timeout-minutes` | `90` / `120` | Agent and job timeouts. |
| `agent-client-id` | `AGENT_APP_CLIENT_ID` | Optional GitHub App; without it (or its key) the job uses `GITHUB_TOKEN`. |
| `google-drive-client-id` | `GOOGLE_DRIVE_CLIENT_ID` variable, then secret | Google OAuth client ID of the Drive app. |
| `azure-speech-region` | `AZURE_SPEECH_REGION` variable | Azure AI Speech region (for example `eastus`) for the `azure` TTS engine of `video-shorts`. |
| `slack-approval-channel` | `SLACK_APPROVAL_CHANNEL` variable | Slack channel ID of the review messages ([Slack](#slack)); empty turns them off. |
| `slack-media-max-mb` | `SLACK_MEDIA_MAX_MB` variable, then `50` | Largest image or video attached to a Slack message; a larger one gets a Drive link. |
| `environment` | `""` | Environment of the platform jobs. |
| `runs-on` | `CI_RUNNER_SOCIAL_CONTENT_GENERATE` or `CI_RUNNER_SOCIAL_CONTENT_ADJUST` (publish: none), then `CI_RUNNER`, then `ubuntu-latest` | Runner label; needs Docker, apt, and Python 3.10+. |
| `aws-role-to-assume` | `""` | IAM role ARN assumed through GitHub OIDC to read `secrets-id`; the caller job needs `id-token: write`. See [Secrets from AWS Secrets Manager](../configuration.md#secrets-from-aws-secrets-manager). |
| `aws-region` | `us-east-1` | Region of the role session and of `secrets-id`. |
| `secrets-id` | `""` | Secrets Manager secret (ID or ARN, a JSON object) whose keys stand in for the secrets the caller does not pass. Empty uses only GitHub secrets. |
| `secrets-map` | `""` | `TARGET=SOURCE` lines: which key of the JSON secret feeds each workflow secret; unmapped secrets use their own name. See [Secrets from AWS Secrets Manager](../configuration.md#one-secret-per-organization-and-secrets-map). |
| `repo-secrets-id` | `""` | Secrets Manager secret with only this repository's keys (`GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REFRESH_TOKEN`, `GOOGLE_API_KEY`, `AZURE_SPEECH_KEY`, `SLACK_BOT_TOKEN`), read with `aws-role-to-assume` right after the same keys of `secrets-id`: a key in either secret works, this one wins, and a GitHub secret still wins over both. The model tokens stay in `secrets-id`. See [All credentials in AWS](#all-credentials-in-aws). |
| `app-role-to-assume` | `""` | Set it when the App keys live in their own secret: the agent's job then never loads an App key from AWS and opens the review issue with `GITHUB_TOKEN` (or a GitHub secret `AGENT_APP_PRIVATE_KEY`). Required with `aws-role-to-assume`: the run is refused without it. See [Keep the App keys away from the agent](../configuration.md#keep-the-app-keys-away-from-the-agent-app-role-to-assume). |

Secrets: `GOOGLE_DRIVE_CLIENT_SECRET` and `GOOGLE_DRIVE_REFRESH_TOKEN` (scope `drive.file`, required, as GitHub secrets
or `secrets-id` keys); `ANTHROPIC_API_KEY`
or `CLAUDE_CODE_OAUTH_TOKEN` for `claude`, `OPEN_AI_TOKEN` for an `openai/` OpenCode model; optional
`GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_API_KEY` (public music folder), `AZURE_SPEECH_KEY` (when the profile narrates with
the `azure` TTS engine; Piper needs no key), `SLACK_BOT_TOKEN` ([Slack](#slack)), and `AGENT_APP_PRIVATE_KEY`.

### Social memory

When the profile sets `social_memory` (a Drive folder of the ai-skills scripts), a generation also uses it. Callers need
no new permission, input, or secret:

- Before the agent, a step downloads the last competitive brief and the learnings to where the planner reads them. With
  no `social_memory`, a `skills-ref` older than v2.1.0, or a failed read, the agent plans without them; the generation
  never fails because of it.
- After every platform, the job `Record New Ideas` records the new ideas of the batches in review. The platform jobs
  run at the same time and the memory takes one writer at a time, so they only hand over their manifests (artifacts
  kept one day). A failure there is a warning and never changes the result of the generation.

The memory is written by the weekly workflows below; [Weekly order](#weekly-order) says when to run each.

## Competitor watch

`social-competitor-watch.yml` runs the `social-competitor-watch` agent once a week and saves what it learned to the
social memory in Drive. It commits nothing and opens no pull request or issue. The agent reads public content that
anyone can write, so it never shares a job with the Drive or Slack credentials:

| Job | Credentials | What it does |
|---|---|---|
| `Read Social Memory` | Drive | Pulls the competitor registry and hands it over as an artifact. |
| `Watch Competitors` | model token and the optional read keys | Runs the agent. Hands over `latest.json`, `latest-memory.json`, and `competitors.json`, and nothing else. |
| `Save Social Memory` | Drive | Checks out the repository and fetches the skills again, takes those three files by name (regular files, up to 5 MB each, JSON of the expected shape, built in this run), then runs `record`, `rebuild`, and `push`. Each one runs even when another failed. |
| `Notify Slack` | Slack | Optional: the summary, and why the run failed. |

A source whose key is missing is skipped and listed in the summary; that is not a failure. A memory write that did not
happen fails the job. The artifact of the agent is kept seven days, so a failed `Save Social Memory` can run again
(**Re-run failed jobs**) without the agent.

When the saved registry cannot be read, the run goes on: the brief is still useful, but its discoveries are not saved
(the memory keeps its registry, and `push` fails), and the next run recovers. The run stops before the agent when it could
never be saved: no `social_memory` in the profile, an invalid profile, a `skills-ref` older than v2.1.0, or refused Drive
credentials.

```yaml
# .github/workflows/social-competitor-watch.yml
name: Social Competitor Watch

on:
  schedule:
    - cron: "0 8 * * 5" # Friday, hours before the generation
  workflow_dispatch:

permissions: {}

jobs:
  watch:
    uses: fbrissi/github-actions/.github/workflows/social-competitor-watch.yml@v4
    permissions:
      contents: read
      id-token: write
    with:
      slack-insights-channel: C0123456789
    secrets:
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
      YOUTUBE_API_KEY: ${{ secrets.YOUTUBE_API_KEY }}
      META_AD_LIBRARY_TOKEN: ${{ secrets.META_AD_LIBRARY_TOKEN }}
      GOOGLE_DRIVE_CLIENT_SECRET: ${{ secrets.GOOGLE_DRIVE_CLIENT_SECRET }}
      GOOGLE_DRIVE_REFRESH_TOKEN: ${{ secrets.GOOGLE_DRIVE_REFRESH_TOKEN }}
      SLACK_BOT_TOKEN: ${{ secrets.SLACK_BOT_TOKEN }}
```

| Input | Default | Description |
|---|---|---|
| `profile` | `docs/ai/social-content.md` | Profile with `competitor_watch` and `social_memory` in its `## Parameters`, and an Allowed claims section. |
| `instructions` | `""` | Extra instructions for this run. |
| `skills-ref` | `v2` | fbrissi/ai-skills tag or SHA, v2.1.0 or newer. |
| `harness`, `opencode-model`, `opencode-variant`, `claude-model`, `claude-effort` | variables | See [Variables](../configuration.md#variables); the stage is `SOCIAL_COMPETITOR_WATCH`. |
| `timeout-minutes` / `job-timeout-minutes` | `60` / `80` | Agent and agent job timeouts. |
| `google-drive-client-id` | `GOOGLE_DRIVE_CLIENT_ID` variable, then secret | Google OAuth client ID of the Drive app. |
| `instagram-user-id` | `INSTAGRAM_USER_ID` variable | Your own professional account ID, which reads the public data of others with `INSTAGRAM_DISCOVERY_TOKEN`. |
| `slack-insights-channel` | `SLACK_INSIGHTS_CHANNEL` variable | Slack channel ID of the summary and the failure notice; empty turns both off. |
| `environment` | `""` | Environment of the agent's job: only the model token and the read keys. Required with `aws-role-to-assume`. |
| `memory-environment` | `""` | Environment of the other jobs: the Drive and Slack credentials. |
| `runs-on` | `CI_RUNNER_SOCIAL_COMPETITOR_WATCH`, then `CI_RUNNER`, then `ubuntu-latest` | Runner label. |
| `aws-role-to-assume`, `aws-region`, `secrets-id`, `secrets-map` | `""` (`us-east-1`) | Role and secret of the agent's job, with only the model token and the read keys. |
| `memory-role-to-assume`, `memory-secrets-id`, `memory-secrets-map` | `""` | Role and secret of the other jobs, with the Drive and Slack keys. Required with `aws-role-to-assume`, and different from its role and secret. |

Secrets: `GOOGLE_DRIVE_CLIENT_SECRET` and `GOOGLE_DRIVE_REFRESH_TOKEN` (required, as GitHub secrets or `memory-secrets-id`
keys), `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` for `claude`, `OPEN_AI_TOKEN` for an `openai/` OpenCode model;
optional `GOOGLE_DRIVE_CLIENT_ID` and `SLACK_BOT_TOKEN`, and the read keys `BRAVE_SEARCH_API_KEY`, `META_AD_LIBRARY_TOKEN`,
`INSTAGRAM_DISCOVERY_TOKEN`, `YOUTUBE_API_KEY`, and `X_BEARER_TOKEN`. Pass keys that can only read: never the publishing
tokens. Threads has no read-only key, so it is always skipped.

With AWS, any step of the agent's job can read everything its role can read, and can ask for a role of any other workflow
whose trust policy accepts the job. The run is refused without `memory-role-to-assume`, without `environment` or
`memory-environment`, and when the two roles, secrets, or environments are the same. The policies are yours to check, for
**every** role that reads Drive, Slack, App, or publishing keys, of this and the other workflows
([Trust policies](#trust-policies)): none may trust the environment of the agent's job, a `ref:` subject, or
`repo:<owner>/<repo>:*`. Without an `environment` the subject of the agent's job is `ref:refs/heads/<branch>`, so set one
also when this workflow uses only GitHub secrets but another role in the account trusts the repository. Use GitHub-hosted or ephemeral runners,
so nothing the agent left on a machine is there when the next job runs. Artifacts of a public repository can be downloaded by
anyone signed in to GitHub, including the registry and the brief.

The summary has only names, counts, and short plain text, without links, mentions, or formatting. They come from the brief
as `push` checked it, never from what the agent wrote; when `push` did not check it, the message says so and shows only the
skipped and failed sources:

```text
Competitor watch 2027-W01: 42 pieces from 6 competitors.
Followed: Example One, Example Two, Example Three, Example Four, Example Five, Example Six
New: Example Six
Best patterns of the week:
• Question in the first line, answer in the second (2.4x the usual result)
• Screen recording under 20 seconds (1.8x the usual result, small sample)
Skipped, no key: Meta Ad Library (META_AD_LIBRARY_TOKEN), Threads (needs the publishing token, never given to this workflow)
Left out of the saved brief by its checks: 2 entries, listed in the run log
Workflow run
```

A failed run posts fixed sentences only, as the [Failure notice](#failure-notice) does:

```text
Competitor watch failed
• The competitor list was not saved: it lost more than half of the saved competitors, so the saved one was kept. If the loss is right, remove registry.json from the Drive memory and run the failed job again.
Workflow run
```

## Results

`social-results.yml` reads the results of our own published posts, 7 and 28 days after publication, and saves them to
the social memory, so the next plan learns from them. It runs no agent, only reads from the platforms, and commits,
comments, and publishes nothing. The posts come from the review issues, so it reads issues with `GITHUB_TOKEN`; the
write access of the people who opened them is checked with the collaborator permission endpoint, which every token can
read.

It never refreshes or stores a platform token: the publishing jobs own the refresh tokens of LinkedIn, X, and YouTube, and
this workflow does not take them. A platform without a usable access token is skipped and listed with what it needs.
Such a partial run stays green. The run fails when the profile, the conversions file, or a manifest is invalid, when the
issues or the memory could not be read or written, or when the learnings could not be rebuilt.

```yaml
# .github/workflows/social-results.yml
name: Social Results

on:
  schedule:
    - cron: "0 7 * * 5" # Friday, before the competitor watch and the generation
  workflow_dispatch:

permissions: {}

jobs:
  results:
    uses: fbrissi/github-actions/.github/workflows/social-results.yml@v4
    permissions:
      contents: read
      id-token: write
      issues: read
    with:
      slack-insights-channel: C0123456789
    secrets:
      GOOGLE_DRIVE_CLIENT_SECRET: ${{ secrets.GOOGLE_DRIVE_CLIENT_SECRET }}
      GOOGLE_DRIVE_REFRESH_TOKEN: ${{ secrets.GOOGLE_DRIVE_REFRESH_TOKEN }}
      FACEBOOK_PAGE_ACCESS_TOKEN: ${{ secrets.FACEBOOK_PAGE_ACCESS_TOKEN }}
      YOUTUBE_API_KEY: ${{ secrets.YOUTUBE_API_KEY }}
      THREADS_ACCESS_TOKEN: ${{ secrets.THREADS_ACCESS_TOKEN }}
      SLACK_BOT_TOKEN: ${{ secrets.SLACK_BOT_TOKEN }}
```

| Input | Default | Description |
|---|---|---|
| `profile` | `docs/ai/social-content.md` | Profile; without `social_memory` the run reads nothing and ends green. |
| `skills-ref` | `v2` | fbrissi/ai-skills tag or SHA, v2.1.0 or newer. |
| `google-drive-client-id` | `GOOGLE_DRIVE_CLIENT_ID` variable, then secret | Google OAuth client ID of the Drive app. |
| `facebook-page-id` | `FACEBOOK_PAGE_ID` variable | Facebook Page. |
| `linkedin-organization-id` | `LINKEDIN_ORGANIZATION_ID` variable, then secret | LinkedIn Page. |
| `slack-insights-channel` | `SLACK_INSIGHTS_CHANNEL` variable | Slack channel ID of the summary and the failure notice; empty turns both off. |
| `environment` | `""` | Environment of the jobs. |
| `runs-on` | `CI_RUNNER`, then `ubuntu-latest` | Runner label. |
| `aws-role-to-assume`, `aws-region`, `secrets-id`, `secrets-map` | `""` (`us-east-1`) | Role and secret with the keys below. No agent runs here, so the role of `social-content-publish.yml` fits, but only when it trusts just the environment of these jobs, never a `ref:` subject or `repo:<owner>/<repo>:*` ([Trust policies](#trust-policies)). |
| `repo-secrets-id` | `""` | Secret with only this repository's keys: Drive and Slack. |
| `threads-token-secret-id` | `""` | The secret where the publishing workflow keeps the renewed Threads token ([Tokens in AWS](#tokens-in-aws)); only read here. |

| Platform | Secret | Needs |
|---|---|---|
| Facebook, Instagram | `FACEBOOK_PAGE_ACCESS_TOKEN` | `read_insights`, `pages_read_engagement`, `instagram_basic`, `instagram_manage_insights` |
| YouTube | `YOUTUBE_API_KEY` | an API key with the YouTube Data API v3 |
| LinkedIn | `LINKEDIN_ACCESS_TOKEN` | `rw_organization_admin`; a token lasts 60 days and is not renewed here |
| X | `X_BEARER_TOKEN` | app-only bearer token. X charges for each post read, so it is off until the profile sets `social_results.paid_reads` to `["x"]` |
| Threads | `THREADS_ACCESS_TOKEN` | `threads_basic`, `threads_manage_insights` |

`GOOGLE_DRIVE_CLIENT_SECRET` and `GOOGLE_DRIVE_REFRESH_TOKEN` are required, as GitHub secrets or AWS keys;
`GOOGLE_DRIVE_CLIENT_ID`, `LINKEDIN_ORGANIZATION_ID`, and `SLACK_BOT_TOKEN` are optional. The summary has only counts, item
ids, and the names of what is missing:

```text
Results of our posts 2027-W01: 6 of 9 due readings stored.
Skipped LinkedIn (2 posts): needs LINKEDIN_ACCESS_TOKEN, rw_organization_admin
Failed, read again next week when still in time: 1 (facebook:month-end-reel)
facebook:month-end-reel needs read_insights, pages_read_engagement
Missed in the last 14 days, no longer readable: 1
Learnings: 2 confirmed, 5 candidates, 1 expired
Workflow run
```

## Trust policies

With AWS, give each group of jobs its own GitHub environment and role, and let each role trust exactly one environment.
Both weekly workflows, with the environments `social-watch` (the agent), `social-memory`, and `social-results`:

| Role | Trusted subject | May read |
|---|---|---|
| `social-watch`, `aws-role-to-assume` of the competitor watch | `repo:<owner>/<repo>:environment:social-watch` | `secrets-id`: the model token and the read keys |
| `social-memory`, `memory-role-to-assume` of the competitor watch | `repo:<owner>/<repo>:environment:social-memory` | `memory-secrets-id`: Drive and Slack |
| `social-results`, `aws-role-to-assume` of the results | `repo:<owner>/<repo>:environment:social-results` | `secrets-id` of the results: Drive, Slack, and the platform tokens |

The trust policy of the `social-results` role; the other two differ only in the environment name:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Federated": "arn:aws:iam::<account>:oidc-provider/token.actions.githubusercontent.com" },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:<owner>/<repo>:environment:social-results"
        }
      }
    }
  ]
}
```

A repository created, renamed, or transferred after July 15, 2026, or one that opted in, has the [immutable-ID form](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims) of the subject:
`repo:<owner>@<owner-id>/<repo>@<repo-id>:environment:social-results`. With the wrong form AWS refuses the role.

Use `StringEquals`, never `StringLike` with a `*`, and limit the deployment branches of each environment to the default
branch. To let the results use the role of the publishing workflow instead, pass the environment that role trusts as
`environment`. Then pass the names to the callers:

```yaml
# Competitor watch
with:
  environment: social-watch
  aws-role-to-assume: arn:aws:iam::<account>:role/social-watch
  secrets-id: social/watch
  memory-environment: social-memory
  memory-role-to-assume: arn:aws:iam::<account>:role/social-memory
  memory-secrets-id: social/memory
```

```yaml
# Results
with:
  environment: social-results
  aws-role-to-assume: arn:aws:iam::<account>:role/social-results
  secrets-id: social/results
```

## Weekly order

Run the results first, then the competitor watch, then the generation, each with enough time for the one before to finish (the results
take minutes, the watch up to about two hours with the default limits). The generation reads what is saved at that
moment: a run that is late or failed does not stop it, it plans with the last saved brief and learnings.

Every job that writes the memory is in the concurrency group `fbrissi-social-memory-<owner>/<repo>`, so two of them never
write at the same time. GitHub keeps one waiting job per group and a newer one cancels it, so do not start these workflows
together. A whole competitor watch run also waits for the one before it: when a third run replaces it while it waits, GitHub
cancels it before any job starts, so it sends no Slack notice. A caller must not use that group name itself: the run would wait for its own job. Two callers of one repository
that use different profiles share the group.

## Adjust

`social-content-adjust.yml` runs on the `issue_comment` `created` event. Inside the issue's concurrency group it runs
the gate (which also refuses an approved or partly published batch, with a reply), then the platform agent of the issue's header in `adjust <issue>` mode, which regenerates only the items the
writers' `/adjust <id>: <request>` comments name, bumps the revision, uploads, edits the body, and posts a revision
comment. The workflow then comments whether a new revision came out, none did, or the run failed (the job fails too).

```yaml
# .github/workflows/social-content-adjust.yml
name: Social Content Adjust

on:
  issue_comment:
    types: [created]

permissions: {}

jobs:
  adjust:
    if: >-
      ${{ !github.event.issue.pull_request
      && startsWith(github.event.comment.body, '/adjust')
      && contains(github.event.issue.labels.*.name, 'marketing-content')
      && github.event.comment.user.type != 'Bot'
      && contains(fromJSON('["OWNER", "MEMBER", "COLLABORATOR"]'), github.event.comment.author_association) }}
    uses: fbrissi/github-actions/.github/workflows/social-content-adjust.yml@v4
    permissions:
      contents: read
      id-token: write
      issues: write
    secrets:
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
      GOOGLE_DRIVE_CLIENT_SECRET: ${{ secrets.GOOGLE_DRIVE_CLIENT_SECRET }}
      GOOGLE_DRIVE_REFRESH_TOKEN: ${{ secrets.GOOGLE_DRIVE_REFRESH_TOKEN }}
```

Inputs: `command` (default `/adjust`, keep it equal to `review.commands.adjust`), and `profile`, `label`, `drive-root`,
`instructions`, `video`, `extra-skills`, `skills-ref`, the harness and model inputs, `timeout-minutes` (60),
`job-timeout-minutes` (90), `agent-client-id`, `google-drive-client-id`, `slack-approval-channel`, `slack-media-max-mb`, `environment`,
`runs-on`, and `aws-role-to-assume`, `aws-region`, `secrets-id`, `secrets-map`, `repo-secrets-id`, and `app-role-to-assume`, as in Generate. Secrets: the same as Generate. A new revision gets its own Slack review message.

## Publish

`social-content-publish.yml` has no LLM step. It runs the platform's publisher script of `skills-ref`
(`facebook-publish`, `instagram-publish`, `youtube-publish`, `linkedin-publish`, `x-publish`, or `threads-publish`; only
that one is fetched) against the manifest in the issue marker, and writes the state back to the
body after every run, even a failed one (published items are never redone; `failed` Instagram items are retried by the
next scheduled run, Facebook and YouTube ones by a manual run or a new `/aprove`). The write merges with what other
runs wrote, as described above. When it fails, or the batch moved to a new revision, the report says the state was not
saved and neither confirms an approval nor closes the issue; fix it before publishing again. Scheduled runs download the batch media from Drive before the publisher decides what is due, so keep video
batches and the sweep frequency within `job-timeout-minutes`.
It has these entry points:

- **Approval** (`issue_comment` starting with `command`, default `/aprove`): the gate, then
  `review-batch.mjs approve`, which also requires the comment to be newer than the last revision comment and the body
  to be at that revision. Facebook and YouTube download the media from Drive and schedule natively at once. Instagram,
  LinkedIn, X, and Threads have no scheduling API, and a platform in [manual mode](#manual-publishing-mode) is posted by
  hand: the approved batch is validated and recorded, and the scheduled runs publish or hand it over.
- **Scheduled runs** (no comment, no `issue`): one scheduled caller per `scheduled-platform`. For `instagram`,
  `linkedin`, `x`, or `threads`, every open, approved batch with items left, oldest first and one at a time, publishes
  up to `instagram-max`, `linkedin-max`, `x-max`, or `threads-max` (1) due items per batch and run (an item is due on
  its `date`). Run it several times a day when a batch has more than one item per day. A platform in manual mode sends
  its due items to Slack instead. For `facebook` or `youtube` (API mode) the run is a **live check**: on open and
  recently closed issues (45 days), each item still `scheduled` whose `publish_at` passed in the last 7 days is checked
  (YouTube: the public oEmbed endpoint answers only for a public video; Facebook: the Graph API `is_published`, or
  `published` for Reels, read with `FACEBOOK_PAGE_ACCESS_TOKEN`). A live item becomes `published` with its link; one
  still not live an hour after its time is reported once to the published channel. The check never publishes.
- **Manual runs** (`issue` set): publish an approved issue again, with `retry` for Facebook or YouTube items left
  `unknown` once you checked they are not live.
- **One item now or again** (`publish-command <id>` / `republish-command <id>` comments, default `/publicar <id>` and
  `/republicar <id>`, or a manual run with `issue`, `item`, and `repeat`): `/publicar` publishes one item of an
  approved batch now, outside its date or cadence (an extra publication; Facebook and YouTube publish it at once instead
  of scheduling, or publish their scheduled post now); `/republicar` publishes an item that is already `published` (or
  handed out in manual mode) again as a new post, keeping the original link and adding the repetition to the item's
  history. An item counts as out when it is `published`, handed out, or natively `scheduled` with its time passed. The
  same permission rule as `/aprove`; the batch must be approved at its current revision, the item must exist and not
  be `unknown`, and a closed review issue is accepted. When a repetition gets no response (Facebook, YouTube) it may
  already be live: the issue and the published channel say so; check it on the platform and, if it is not live,
  comment `/republicar <id> retry` (or a manual run with `issue`, `item`, `repeat`, and `retry` set to the item). A
  platform that refuses identical copy fails the repetition; an approved batch cannot be adjusted, so put the new
  copy in a new batch. A refused command gets a reply on the issue (a
  refused manual run fails with the reason). It works on every platform: X runs in the X concurrency group and saves
  the rotated token, Threads refreshes its token as usual, and a platform in manual mode hands the item to the Slack
  manual channel (marked extra or repeat). The issue comment and the published Slack message say whether it was an
  extra or a repeated publication; a repetition shows the new post and the original link. The publisher contract
  (`--item`, `--repeat`) needs an ai-skills release with fbrissi/ai-skills#56 (v1.1.0).

Each run comments the item table on the issue (scheduled runs only when something changed or failed) and closes the
issue when every item is scheduled, published, or stale (`publish_at` already passed; move it to a new batch).

```yaml
# .github/workflows/social-content-publish.yml
name: Social Content Publish

on:
  issue_comment:
    types: [created]
  schedule:
    - cron: "0 12,15,21 * * *" # Instagram: 9:00, 12:00, and 18:00 in America/Sao_Paulo
  workflow_dispatch:
    inputs:
      issue:
        description: Approved review issue to publish again.
        required: true
        type: string
      retry:
        description: Facebook or YouTube item ids to retry after a manual check.
        required: false
        type: string
      item:
        description: Item id to publish now (outside its date), or again with repeat.
        required: false
        type: string
      repeat:
        description: Publish the already published item again as a new post.
        required: false
        type: boolean
        default: false

permissions: {}

jobs:
  publish:
    if: >-
      ${{ github.event_name != 'issue_comment'
      || (!github.event.issue.pull_request
      && (startsWith(github.event.comment.body, '/aprove')
      || startsWith(github.event.comment.body, '/publicar')
      || startsWith(github.event.comment.body, '/republicar'))
      && contains(github.event.issue.labels.*.name, 'marketing-content')
      && github.event.comment.user.type != 'Bot'
      && contains(fromJSON('["OWNER", "MEMBER", "COLLABORATOR"]'), github.event.comment.author_association)) }}
    uses: fbrissi/github-actions/.github/workflows/social-content-publish.yml@v4
    permissions:
      contents: read
      id-token: write
      issues: write
    with:
      issue: ${{ inputs.issue }}
      retry: ${{ inputs.retry }}
      item: ${{ inputs.item }}
      repeat: ${{ inputs.repeat || false }}
    secrets:
      GOOGLE_DRIVE_CLIENT_SECRET: ${{ secrets.GOOGLE_DRIVE_CLIENT_SECRET }}
      GOOGLE_DRIVE_REFRESH_TOKEN: ${{ secrets.GOOGLE_DRIVE_REFRESH_TOKEN }}
      FACEBOOK_PAGE_ACCESS_TOKEN: ${{ secrets.FACEBOOK_PAGE_ACCESS_TOKEN }}
      YOUTUBE_CLIENT_SECRET: ${{ secrets.YOUTUBE_CLIENT_SECRET }}
      YOUTUBE_REFRESH_TOKEN: ${{ secrets.YOUTUBE_REFRESH_TOKEN }}
      R2_ACCESS_KEY_ID: ${{ secrets.R2_ACCESS_KEY_ID }}
      R2_SECRET_ACCESS_KEY: ${{ secrets.R2_SECRET_ACCESS_KEY }}
```

| Input | Default | Description |
|---|---|---|
| `command` | `/aprove` | Approve command; keep it equal to `review.commands.approve`. |
| `publish-command` | `/publicar` | Publish-now command (`<command> <item id>`); keep it equal to `review.commands.publish`. |
| `republish-command` | `/republicar` | Publish-again command (`<command> <item id>`); keep it equal to `review.commands.republish`. |
| `issue` | `""` | Manual run: the approved issue to publish again. |
| `retry` | `""` | Manual run: comma-separated Facebook or YouTube item ids passed as `--retry`. |
| `item` | `""` | Manual run with `issue`: the item to publish now (`--item`), whatever its date. |
| `repeat` | `false` | Manual run with `issue` and `item`: publish that published item again as a new post (`--repeat`). |
| `scheduled-platform` | `instagram` | Platform the scheduled runs work on, one scheduled caller each: `instagram`, `linkedin`, `x`, `threads` (publish), any platform in manual mode (hand over), `facebook` or `youtube` (live check). |
| `instagram-max` | `1` | Instagram items per batch and run. |
| `linkedin-max` | `1` | LinkedIn items per batch and run. |
| `x-max` / `threads-max` | `1` | X and Threads items per batch and run. |
| `threads-user-id` | `THREADS_USER_ID` variable, then secret | Threads user ID of the publishing account. |
| `secrets-app-client-id` | `SECRETS_APP_CLIENT_ID` variable | GitHub App that saves the rotated `X_REFRESH_TOKEN` ([X](#x)); required for X. |
| `slack-approval-channel`, `slack-published-channel`, `slack-manual-channel` | `SLACK_APPROVAL_CHANNEL`, `SLACK_PUBLISHED_CHANNEL`, `SLACK_MANUAL_CHANNEL` variables | Slack channel IDs ([Slack](#slack)); empty turns each off. |
| `slack-media-max-mb` | `SLACK_MEDIA_MAX_MB` variable, then `50` | Largest image or video attached to a published-channel message; a larger one gets a Drive link. |
| `instagram-media-prefix` | `marketing/instagram/{date}/{id}/` | R2 key prefix of the Instagram media. |
| `profile`, `label`, `skills-ref` | as in Generate | Profile, label, and ai-skills ref. |
| `facebook-page-id` | `FACEBOOK_PAGE_ID` | Page of the Facebook posts and of the linked Instagram account. |
| `facebook-graph-version` | `FACEBOOK_GRAPH_VERSION`, then `v24.0` | Graph API version. |
| `instagram-user-id` | `INSTAGRAM_USER_ID`, then the Page's account | Instagram professional account. |
| `youtube-client-id` | `YOUTUBE_CLIENT_ID` | Google OAuth client ID of the YouTube app. |
| `youtube-daily-upload-limit` | `YOUTUBE_DAILY_UPLOAD_LIMIT`, then `100` | Uploads per 24 hours. |
| `linkedin-organization-id` | `LINKEDIN_ORGANIZATION_ID` variable, then secret | LinkedIn Page (organization) ID. |
| `linkedin-client-id` | `LINKEDIN_CLIENT_ID` variable, then secret | LinkedIn app client ID. |
| `linkedin-api-version` | `LINKEDIN_API_VERSION`, then the publisher's | LinkedIn API version (`YYYYMM`). |
| `linkedin-daily-calls` | `LINKEDIN_DAILY_CALLS`, then `500` | LinkedIn API calls per 24 hours (Development tier: 500 per app). |
| `google-drive-client-id` | `GOOGLE_DRIVE_CLIENT_ID` variable, then secret | Drive app that holds the approved media. |
| `agent-client-id`, `environment`, `runs-on` | as in Generate | App, environment, runner. |
| `job-timeout-minutes` | `60` | Timeout of each publish job. |
| `aws-role-to-assume` | `""` | IAM role ARN assumed through GitHub OIDC to read `secrets-id`; the caller job needs `id-token: write`. See [Secrets from AWS Secrets Manager](../configuration.md#secrets-from-aws-secrets-manager). |
| `aws-region` | `us-east-1` | Region of the role session and of `secrets-id`. |
| `secrets-id` | `""` | Secrets Manager secret (ID or ARN, a JSON object) whose keys stand in for the secrets the caller does not pass. Empty uses only GitHub secrets. |
| `secrets-map` | `""` | `TARGET=SOURCE` lines: which key of the JSON secret feeds each workflow secret; unmapped secrets use their own name. See [Secrets from AWS Secrets Manager](../configuration.md#one-secret-per-organization-and-secrets-map). |
| `repo-secrets-id` | `""` | Secrets Manager secret with the keys shared with Generate and Adjust (`GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REFRESH_TOKEN`, `SLACK_BOT_TOKEN`), read with `aws-role-to-assume` right after the same keys of `secrets-id`: a key in either secret works, this one wins, and a GitHub secret still wins over both. |
| `app-role-to-assume` | `""` | IAM role ARN that reads `app-secrets-id`. With it, `AGENT_APP_PRIVATE_KEY` and `SECRETS_APP_PRIVATE_KEY` come from `app-secrets-id` through this role, never from `secrets-id`; both roles are assumed in the publish job, which runs in `environment` (no agent runs here). Empty reads them from `secrets-id`. |
| `app-secrets-id` | `""` | Secrets Manager secret with the GitHub App private keys, read with `app-role-to-assume`. |
| `app-secrets-map` | `""` | `TARGET=SOURCE` lines for `app-secrets-id`, like `secrets-map`. |
| `x-token-secret-id` | `""` | Secrets Manager secret `{"X_REFRESH_TOKEN": "..."}` read and written with `aws-role-to-assume`: X runs read the token from it and save the rotated one to it (`put-secret-value`), with no secrets App. See [Tokens in AWS](#tokens-in-aws). |
| `threads-token-secret-id` | `""` | Secrets Manager secret `{"THREADS_ACCESS_TOKEN": "..."}` read and written with `aws-role-to-assume`: Threads runs read the token from it, take its age from the secret's `LastChangedDate`, and save the refreshed one to it, with no secrets App. See [Tokens in AWS](#tokens-in-aws). |

Secrets, all optional so a caller passes only its platforms': `GOOGLE_DRIVE_CLIENT_SECRET`,
`GOOGLE_DRIVE_REFRESH_TOKEN` (and `GOOGLE_DRIVE_CLIENT_ID`); `FACEBOOK_PAGE_ACCESS_TOKEN` (Facebook:
`pages_manage_posts`, `pages_read_engagement`, `pages_show_list`; Instagram also `instagram_basic` and
`instagram_content_publish`); `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN` (`youtube.upload`, `youtube.force-ssl`
for captions, `youtube` for playlists; ask only for `youtube.upload` when you need neither); `LINKEDIN_CLIENT_SECRET`,
`LINKEDIN_REFRESH_TOKEN` (a Page admin's token for an app with the Community Management API: `w_organization_social`,
`r_organization_social`; `LINKEDIN_ORGANIZATION_ID` and `LINKEDIN_CLIENT_ID` may also be secrets); for Instagram media, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and
`R2_ACCOUNT_ID` or `R2_ENDPOINT`, `R2_BUCKET`, `R2_PUBLIC_BASE_URL` (these four also read from variables of the same
name); `X_CLIENT_ID`, `X_CLIENT_SECRET`, `X_REFRESH_TOKEN`, and `SECRETS_APP_PRIVATE_KEY` ([X](#x));
`THREADS_ACCESS_TOKEN` and `THREADS_USER_ID` ([Threads](#threads)); `SLACK_BOT_TOKEN` ([Slack](#slack)); and
`AGENT_APP_PRIVATE_KEY`.

Any of them can also be a key of the `secrets-id` secret ([Secrets from AWS Secrets
Manager](../configuration.md#secrets-from-aws-secrets-manager)), the shared Drive and Slack keys of `repo-secrets-id`,
and the App keys of `app-secrets-id`. The rotating `X_REFRESH_TOKEN` and `THREADS_ACCESS_TOKEN` stay GitHub secrets
unless they have their own AWS secret ([Tokens in AWS](#tokens-in-aws)): without one, the rotated value is saved back
to the GitHub secret, never to `secrets-id`.

A rejected OAuth refresh token (`invalid_grant`: expired or revoked; Google tokens from a consent screen in Testing
mode expire after 7 days) fails the run with an error that says to authorize again and update the secret, and the
issue report explains it. Meta apps must be in Live mode with App Review, Instagram needs Page Publishing
Authorization, and a system-user Page token is better than a user token.

For LinkedIn, add a second scheduled caller with `scheduled-platform: linkedin` and pass its secrets:

```yaml
# .github/workflows/social-content-linkedin.yml
on:
  schedule:
    - cron: "0 12 * * 2,4" # LinkedIn: Tuesday and Thursday, 9:00 in America/Sao_Paulo
jobs:
  publish:
    uses: fbrissi/github-actions/.github/workflows/social-content-publish.yml@v4
    permissions:
      contents: read
      id-token: write
      issues: write
    with:
      scheduled-platform: linkedin
    secrets:
      GOOGLE_DRIVE_CLIENT_SECRET: ${{ secrets.GOOGLE_DRIVE_CLIENT_SECRET }}
      GOOGLE_DRIVE_REFRESH_TOKEN: ${{ secrets.GOOGLE_DRIVE_REFRESH_TOKEN }}
      LINKEDIN_ORGANIZATION_ID: ${{ secrets.LINKEDIN_ORGANIZATION_ID }}
      LINKEDIN_CLIENT_ID: ${{ secrets.LINKEDIN_CLIENT_ID }}
      LINKEDIN_CLIENT_SECRET: ${{ secrets.LINKEDIN_CLIENT_SECRET }}
      LINKEDIN_REFRESH_TOKEN: ${{ secrets.LINKEDIN_REFRESH_TOKEN }}
```

The approval comment caller above handles LinkedIn batches too when it passes the LinkedIn secrets. X and Threads
work the same way: one scheduled caller each (`scheduled-platform: x` or `threads`) with their secrets below. For the
live check of Facebook or YouTube, add a caller with `scheduled-platform: facebook` (with `FACEBOOK_PAGE_ACCESS_TOKEN`)
or `youtube` (no secret needed), for example hourly.

### X

X publishing uses OAuth 2.0 user context (OAuth 1.0a is not offered to X apps created from 01/12/2026). X rotates
the refresh token on every refresh: the `x-publish` publisher writes the new one to the file named by
`X_REFRESH_TOKEN_OUT`, and a separate step outside any agent, **Save rotated X refresh token**, masks it and saves it
to the repository secret `X_REFRESH_TOKEN` with `gh secret set` (sealed with the repository public key), using a token
of a dedicated GitHub App. Every X publishing run (scheduled or manual) shares the concurrency group
`fbrissi-social-content-x-<repo>` with `cancel-in-progress: false`, so two runs never spend the same refresh token; a
newer waiting run replaces an older waiting one, and the next scheduled run picks up what it skipped. When the new
token cannot be saved the job fails, the issue gets a comment, and the published Slack channel is told that X needs
a new authorization. Without the secrets App the publisher is not run at all, so the stored token is never spent.

One-time setup:

1. In the X developer portal, enable OAuth 2.0 for the app as a confidential client (Web App) with a callback URL you
   control and the scopes `tweet.read`, `tweet.write`, `users.read`, `media.write`, and `offline.access`.
2. Authorize once as the posting account with the authorization code flow with PKCE and exchange the code for tokens;
   store `X_CLIENT_ID`, `X_CLIENT_SECRET`, and the refresh token as `X_REFRESH_TOKEN` in the repository secrets (not an
   environment's: the step overwrites the repository secret).
3. Create a GitHub App with only the repository permission **Secrets: Read and write** (Metadata read is implied),
   install it on the repository, and set its client ID as `secrets-app-client-id` (or the `SECRETS_APP_CLIENT_ID`
   variable) and its private key as `SECRETS_APP_PRIVATE_KEY`. Keep it separate from the issue App.
4. Pass the X secrets in the caller as `X_REFRESH_TOKEN: ${{ secrets.X_REFRESH_TOKEN }}`, so the next run reads the
   value the previous one saved.

If X ever answers `invalid_grant`, or a run reports that the token was not saved, repeat step 2.

### Threads

Threads uses a long-lived user access token (`threads_basic`, `threads_content_publish`) as `THREADS_ACCESS_TOKEN` and
the account's `THREADS_USER_ID` (secret, `threads-user-id` input, or variable). A long-lived token lasts 60 days
from its last refresh and can be refreshed once it is 24 hours old. With the secrets App of [X](#x) (same
`secrets-app-client-id` and `SECRETS_APP_PRIVATE_KEY`), each Threads run reads when the `THREADS_ACCESS_TOKEN` secret
was last updated (metadata only) and passes it as `THREADS_TOKEN_REFRESHED_AT`; the publisher refreshes the token when
it is at least 24 hours old and writes it to `THREADS_ACCESS_TOKEN_OUT`, and **Save refreshed Threads token** stores it
in the repository secret. A save that fails is only a warning plus a published-channel notice, since the stored token
works until it expires; when the stored token has 7 days or less left and the run saved no new one, the published
channel gets a reminder. Without the App the token is not refreshed: renew it by hand within 60 days. Run the Threads
cron at least weekly.

```yaml
# .github/workflows/social-content-x.yml
on:
  schedule:
    - cron: "0 12,18 * * 1-5" # X: 9:00 and 15:00 in America/Sao_Paulo
jobs:
  publish:
    uses: fbrissi/github-actions/.github/workflows/social-content-publish.yml@v4
    permissions:
      contents: read
      id-token: write
      issues: write
    with:
      scheduled-platform: x
      skills-ref: <ai-skills tag with x-publish>
    secrets:
      GOOGLE_DRIVE_CLIENT_SECRET: ${{ secrets.GOOGLE_DRIVE_CLIENT_SECRET }}
      GOOGLE_DRIVE_REFRESH_TOKEN: ${{ secrets.GOOGLE_DRIVE_REFRESH_TOKEN }}
      X_CLIENT_ID: ${{ secrets.X_CLIENT_ID }}
      X_CLIENT_SECRET: ${{ secrets.X_CLIENT_SECRET }}
      X_REFRESH_TOKEN: ${{ secrets.X_REFRESH_TOKEN }}
      SECRETS_APP_PRIVATE_KEY: ${{ secrets.SECRETS_APP_PRIVATE_KEY }}
      SLACK_BOT_TOKEN: ${{ secrets.SLACK_BOT_TOKEN }}
```

Pass the X and Threads secrets (and `SECRETS_APP_PRIVATE_KEY`) to the approval comment caller too when it should
handle manual runs, `/publicar`, or `/republicar` of those batches; an approval itself only records the batch.

### Tokens in AWS

With `x-token-secret-id` or `threads-token-secret-id`, the rotating token lives in its own Secrets Manager JSON secret
(`{"X_REFRESH_TOKEN": "..."}`, `{"THREADS_ACCESS_TOKEN": "..."}`), read and written with `aws-role-to-assume`, and the
secrets GitHub App is not needed for that platform (`secrets-writer` is on):

- The publish job loads the token from that secret right before **Publish**, over `secrets-id` and over a GitHub
  secret of the same name, because that is where the rotated value goes. When the key is missing (a new, empty `{}`
  secret), the GitHub secret, then `secrets-id`, is used once and the rotated token lands in AWS, so a migration needs
  no manual copy.
- **Save rotated X refresh token** and **Save refreshed Threads token** write the new value with `aws secretsmanager
  put-secret-value` (the other keys of the secret are kept), from the publisher's temporary file through private
  temporary files, masked and never on a command line or in the log. The rules are unchanged: X saves even after a
  failed publisher and fails loudly when it cannot; Threads only warns.
- Threads judges the 24-hour refresh rule and the 7-day reminder by the secret's `LastChangedDate` (`describe-secret`,
  metadata only) instead of the GitHub secret's `updated_at`.
- The X concurrency group is the same, so two runs never spend the same refresh token. The AWS credentials stay inside
  the steps that use them, as in [`aws-secrets`](../../actions/aws-secrets/README.md).

The role needs `secretsmanager:GetSecretValue` and `secretsmanager:PutSecretValue` on each token secret, plus
`secretsmanager:DescribeSecret` on the Threads one (and `kms:Decrypt` and `kms:GenerateDataKey` on a customer managed
key). Empty inputs keep the GitHub secrets and the secrets App.

### All credentials in AWS

A caller can keep every credential in AWS and pass no GitHub secret: the organization keys in `secrets-id`, the keys
this repository shares across the three workflows in `repo-secrets-id`, the App keys in `app-secrets-id`, and the
rotating tokens in their own secrets. Each step loads only the keys it uses, from whichever secret has them.

```yaml
# Generate (Adjust takes the same inputs): the review issue is opened with GITHUB_TOKEN.
    with:
      aws-role-to-assume: ${{ vars.AI_MODELS_ROLE_ARN }}
      secrets-id: ci/<organization>/models
      repo-secrets-id: ci/<organization>/<repository>
      app-role-to-assume: ${{ vars.AI_APPS_ROLE_ARN }}

# Publish, for example the X caller; Threads uses threads-token-secret-id instead.
    with:
      scheduled-platform: x
      aws-role-to-assume: ${{ vars.SOCIAL_PUBLISH_ROLE_ARN }}
      secrets-id: ci/<organization>/<repository>/publish
      repo-secrets-id: ci/<organization>/<repository>
      app-role-to-assume: ${{ vars.AI_APPS_ROLE_ARN }}
      app-secrets-id: ci/<organization>/apps
      x-token-secret-id: ci/<organization>/<repository>/x-token
```

In Generate and Adjust, `app-role-to-assume` only keeps the App key out of the agent's job: the agent opens and updates
the review issue itself, so these workflows use `GITHUB_TOKEN` there and read no App key from AWS. Publish runs no
agent, so it loads `AGENT_APP_PRIVATE_KEY` from `app-secrets-id` with the App role, in the caller's `environment`.

## Manual publishing mode

A platform whose profile sets `"publishing": "manual"` in its `platforms.<name>` object (default `"api"`) is never
sent to the platform API. The approval only validates and records the batch. Each run of that platform's scheduled
caller (`scheduled-platform: <name>`, Facebook and YouTube included) runs the platform publisher with `--manual
--package-dir`: the ai-skills publisher picks the due items, writes a ready-to-paste package per item
(`manual/<id>.json` and `.md`: the exact text, the X self-reply with the link, the link and where it goes, the media,
and the AI label to switch on) and records the item as `manual`, which is never handed out again. The workflow then
sends each new package to the Slack manual channel, with the media files in the thread. A package that cannot be
delivered gets its previous state back (with the ones after it) and the run fails, so the next run hands it out
again. Manual mode needs `SLACK_BOT_TOKEN` and `slack-manual-channel`: without them an approval warns, and a run
fails before the publisher records anything. Which items are due is the publisher's rule (see each ai-skills
publisher).

```json
"platforms": {
  "x": { "enabled": true, "publishing": "manual", "days": ["tue", "thu"], "times": ["10:00"], "per_batch": 2 }
}
```

## Slack

Slack is optional: without the `SLACK_BOT_TOKEN` secret or a channel, every workflow behaves as without Slack. Create
a Slack app with a bot token (`xoxb-`) and the scopes `chat:write` and `files:write`, invite the bot to each channel,
and pass the channel **IDs** (`C0123456789`, not names; file uploads need the ID) as inputs or variables:

| Channel | Input / variable | Workflows | Messages |
|---|---|---|---|
| Approval | `slack-approval-channel` / `SLACK_APPROVAL_CHANNEL` | generate, adjust, publish | One message per review issue when a batch or a new `/adjust` revision is ready: platform, batch week, revision, item ids with captions, how many items failed the copy guard and were left out, the review issue and Drive folder links, the commands, and the items' images and videos in the message itself ([media](#media-in-messages)). Approval stays on the issue; when `/aprove` succeeds, the message of that revision is edited to say who approved it. A hidden comment on the issue records the message. Also one message when a generate job fails or opens no review issue ([Failure notice](#failure-notice)). |
| Published | `slack-published-channel` / `SLACK_PUBLISHED_CHANNEL` | publish | One message per item when it goes live (platform, time, title or first line, post link, and its images and videos in the message), marked as an extra publication when `/publicar` published it outside its date; one when `/republicar` published it again (the new post and the original link); confirmed for natively scheduled items by the live check; one per item that fails, may be live (`unknown`), or did not go live an hour after its time; one for a run that failed without any item recording the error; one when X needs a new authorization; and the Threads token notices (refreshed but not saved, expiring within 7 days). |
| Insights | `slack-insights-channel` / `SLACK_INSIGHTS_CHANNEL` | competitor watch, results | The summary of the week, and why a run failed ([Competitor watch](#competitor-watch), [Results](#results)). |
| Manual | `slack-manual-channel` / `SLACK_MANUAL_CHANNEL` | publish | The ready-to-paste package of each due item of a platform in manual mode. |

Slack errors on the approval, published, and insights channels only add a warning to the run; a failed manual hand-over fails
the run so the item is retried.

### Failure notice

With an approval channel and `SLACK_BOT_TOKEN`, each platform job of `social-content-generate.yml` that fails, or that
succeeds without a review issue, posts one message:

```text
*YouTube: content generation failed* for the week of 2027-01-04.
• The agent stopped at its time limit (90 minutes).
• No batch was written, so no review issue was opened.
Workflow run
```

The week is the dates of the batch that could not be opened, else `start`; without either the message says "the next
week". The reasons are fixed sentences: AWS Secrets Manager, the settings check, the App token, the prompt inputs, or the
preparation failed; the agent reached `timeout-minutes` or the Claude plan limit, or ended with an error; no batch was
written; the copy guard rejected the batch or every item, or the agent stopped while correcting them (with up to five
rule ids); the copy guard could not run, or left no valid check for the current copy; validation failed; the Drive credentials are
missing or refused, or the upload failed; GitHub answered 401 (an expired token) or another error; or the job reached
`job-timeout-minutes`. No log, error message, or agent text is sent, and a notice that cannot be sent never changes the
result of the job.

Not reported: a run cancelled before its time limit (by a person, or because the runner shut down), a job that never
started or whose runner was lost, a failure of the `Plan Social Content` job (nothing ran for any platform), and a run
whose `SLACK_BOT_TOKEN` cannot be read. After a job reaches its time limit GitHub gives its last steps five minutes, so
that notice is best effort; keep `timeout-minutes` well under `job-timeout-minutes` so the agent stops first.

### Media in messages

The review and published messages show the images and videos in the message itself, so nobody opens a thread to see
them, while the message stays a normal bot message that the approval can edit: the workflow posts the text with
`chat.postMessage` (its `ts` is recorded on the issue), uploads each file privately with `files.getUploadURLExternal`
and `files.completeUploadExternal` without a channel, then attaches them with `chat.update` and `file_ids`. The approval
edit passes the same file ids again (and retries with the text only if Slack refuses). Sharing the files with
`channel_id` and `initial_comment` instead was not used: Slack does not document a message `ts` in that response, and
reading it back would need extra scopes. Up to 10 files go in the message; more, or all when the attach fails (the
private copies are then deleted with `files.delete`), go to its thread. A file over `slack-media-max-mb` (input or `SLACK_MEDIA_MAX_MB` variable, default 50 MB, well under Slack's
limit) is not uploaded; the message names the item with its Drive link. Published messages use the media the run
downloaded from Drive (natively scheduled items confirmed live by the check carry text only). The bot scopes stay
`chat:write` and `files:write`.

All three workflows need `contents: read` and `issues: write` on the caller job. With a GitHub App
(`agent-client-id` and `AGENT_APP_PRIVATE_KEY`, `Contents` read and `Issues` read and write) the comments and issues
come from the App; without one, `GITHUB_TOKEN` writes them, whose comments trigger no further workflows. An App
token lasts one hour, so Generate and Adjust create a second one after the agent: Generate to open a review issue the
agent could not, Adjust to report the result, and both to send the review message. The agent itself keeps the first.
