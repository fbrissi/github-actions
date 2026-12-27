# NFS-e Watch

`.github/workflows/nfse-watch.yml` watches every official NFS-e Nacional (SEFIN/CGNFS-e) page on gov.br, so nobody has
to: technical documentation (current, restricted production, RTC, updates and deployments with the cronograma of any
note, APIs), NFS-e Via documentation, CGNFS-e regulations, and news. Any change becomes a tracked issue, one issue per
official item and never a duplicate, and each pending issue goes to the `nfse-compliance` agent of
[fbrissi/ai-skills](https://github.com/fbrissi/ai-skills), which analyzes it from the official files, creates the
dated work, and (by the caller's inputs) implements it, opens the PR, and merges within the merge-risk limit.

Nothing in it knows a consumer: milestones, labels, owner, merge limit, and the rollout strategy come from the inputs.
The state lives in an issue (label `nfse-watch:state`); nothing is committed to the caller.

How detection, item identity, and the no-duplicate rules work is in the
[`nfse-watch` action README](../../actions/nfse-watch/README.md#no-duplicate-issues).

## Jobs

| Job | Token | What it does |
| --- | --- | --- |
| `detect` | `GITHUB_TOKEN` (`issues: write`) | Crawls the pages, tracks each changed item in its issue, keeps one failure issue per unreadable page, and lists the pending item issues (oldest first, up to `max-agent-runs`). |
| `agent` | GitHub App token (`contents`, `issues`, `pull-requests` write; `actions`, `checks`, `statuses` read) | One job per pending issue, one at a time: checks out the repository, runs the optional install and setup commands, and runs `nfse-compliance` with the prompt built from the inputs. |
| `sources-status` | none | Fails the run when a page could not be read, after the other jobs. |

The agent removes the pending label (`nfse-watch:pending`) when the item is tracked; a later run resumes an issue that
still has it.

## Usage

```yaml
name: NFS-e Watch

on:
  schedule:
    - cron: "0 11 * * 1"
  workflow_dispatch:
    inputs:
      issue:
        description: Item issue to hand to the agent alone.
        required: false
        type: string
      dry-run:
        description: List the changes and write nothing.
        required: false
        type: boolean
        default: false

permissions: {}

jobs:
  watch:
    uses: fbrissi/github-actions/.github/workflows/nfse-watch.yml@v3
    permissions:
      contents: read
      issues: write
      id-token: write
    with:
      issue: ${{ inputs.issue }}
      dry-run: ${{ inputs.dry-run || false }}
      owner: octocat
      milestone-policy: Work with an official deadline goes to the regulatory milestone of its note, due on the production date.
      labels: regulatory
      rollout-strategy: docs/architecture/rollout.md
      auto-merge: true
      max-risk: "2"
      node-version: "24"
      install-command: npm ci
      aws-role-to-assume: ${{ vars.AI_MODELS_ROLE_ARN }}
      secrets-id: ${{ vars.AI_MODELS_SECRET_ID }}
      task-role-to-assume: ${{ vars.AI_TASK_ROLE_ARN }}
      task-secrets-id: ${{ vars.AI_TASK_SECRET_ID }}
```

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `roots` | technical documentation, NFS-e Via documentation, regulations, news | Whitespace-separated official pages crawled with their subpages (each under `https://www.gov.br/nfse/`). |
| `watch-label` | `nfse-watch` | Label of the item and failure issues. |
| `pending-label` | `nfse-watch:pending` | Label of the item issues the agent has not finished. |
| `state-label` | `nfse-watch:state` | Label of the state issue. |
| `max-changes` | `25` | Most new item issues per run; more go into one bulk issue. |
| `max-agent-runs` | `5` | Most pending issues handed to the agent per run. `0` only detects. |
| `max-pages` | `80` | Most pages crawled per run. |
| `issue` | `""` | Item issue handed to the agent alone, skipping the crawl. |
| `dry-run` | `false` | List the changes against the state and write nothing; the agent does not run. |
| `owner` | `""` | Login mentioned on failure issues, held merges, and the merge and deploy note of every regulatory change. |
| `profile` | `docs/ai/nfse-technical-note-analysis.md` | Profile of the `nfse-technical-note-analysis` skill. |
| `milestone-policy` | `""` | Free-form milestone policy for the dated issues; wins over the profile. |
| `labels` | `""` | Labels the agent adds to the issues it creates. |
| `delivery-label` | `""` | When set, the agent only creates or updates the dated issues with this label (for example the status label that starts your delivery flow) and stops. Empty lets the agent implement. |
| `rollout-strategy` | `""` | Free-form text, or the path of a document in your repository, that the agent plans and implements every change by (for example "ship dormant behind our switch; it flips on the official XSD"). Empty uses the generic default: implement for the official dates, homologation first. |
| `auto-merge` | `false` | Let the agent merge its PRs through the `merge-risk` skill within `max-risk`. |
| `max-risk` | `""` | Highest risk rating (1-5) the agent may merge; empty uses the profile. |
| `instructions` | `""` | Extra instructions appended to the agent prompt. |
| `skills`, `agents` | `""` | Added to the defaults (`nfse-technical-note-analysis merge-risk quality-cycle review-changes qa-e2e bdd-scenarios dev pr-create pr-fix pr-checks ticket-create ticket-plan`; `nfse-compliance developer code-reviewer qa-tester ci-investigator pr-shepherd`). |
| `skills-ref` | `v1` | fbrissi/ai-skills tag or SHA. |
| `harness`, `opencode-model`, `opencode-variant`, `claude-model`, `claude-effort` | `AI_HARNESS`; `*_NFSE_WATCH`, then the general variables | Harness and model ([Variables](../configuration.md#variables)). |
| `timeout-minutes`, `job-timeout-minutes` | `55`, `70` | Harness and agent job timeouts. |
| `node-version`, `install-command`, `setup-command` | `""` | Agent job setup; the install and setup commands run without the OIDC token. |
| `environment` | `""` | Environment of the agent job without `task-role-to-assume`. |
| `runs-on` | `CI_RUNNER`, then `ubuntu-latest` | Runner label, or a JSON `runs-on` value (`{"group":"..."}`). |
| `agent-client-id` | `AGENT_APP_CLIENT_ID` | GitHub App of the agent with the `AGENT_APP_PRIVATE_KEY` secret. |
| `aws-role-to-assume`, `aws-region`, `secrets-id`, `secrets-map` | `""`, `us-east-1` | Model tokens from AWS Secrets Manager ([Configuration](../configuration.md#secrets-from-aws-secrets-manager)). |
| `task-role-to-assume`, `task-secrets-id`, `task-secrets-map`, `task-environment`, `task-client-id` | `ai-task`, `TASK_APP_CLIENT_ID` | Task App key (`TASK_APP_PRIVATE_KEY`) from its own secret, loaded only for the token step, in `task-environment`. |

## Secrets

`AGENT_APP_PRIVATE_KEY` (without `task-role-to-assume`), `OPEN_AI_TOKEN`, `ANTHROPIC_API_KEY`, and
`CLAUDE_CODE_OAUTH_TOKEN`, all optional when AWS provides them.

## Outputs

| Output | Description |
| --- | --- |
| `issues` | JSON array of the item issue numbers handed to the agent. |
| `changes` | Number of official changes found in this run. |
| `bootstrap` | `true` when this run recorded the first baseline instead of opening issues. |
| `failed` | `true` when a page could not be read. |

## Permissions

The caller grants `contents: read`, `issues: write`, and `id-token: write` (for AWS). The agent writes through its
GitHub App token.
