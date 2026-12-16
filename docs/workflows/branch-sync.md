# Branch Sync

`.github/workflows/branch-sync.yml` keeps a branch as a fast-forward copy of another, for example `develop` as a
backup of `main` that keeps driving sandbox deploys. On each run it fast-forwards `target` to the head of `source`
(creating `target` when it does not exist) and never force-pushes. When `target` has commits that `source` does not,
it opens one issue (`Branch sync: <target> cannot fast-forward to <source>`, found again by a
`<!-- branch-sync source=... target=... -->` marker) that mentions the person who pushed and `mention`, or comments on
it when it is already open; the next successful sync closes it.

```mermaid
flowchart TD
  push["Push to source<br/>for example main"] --> sync["branch-sync.yml"]
  sync --> exists{"Target exists?"}
  exists -- "no" --> create["Create target at the source head<br/>created"]
  exists -- "yes" --> ff{"Can target<br/>fast-forward?"}
  ff -- "already at source" --> up["up-to-date"]
  ff -- "yes" --> upd["Fast-forward with the App token<br/>updated"]
  ff -- "no, target has<br/>its own commits" --> div["diverged"]
  upd -- "update refused" --> blk["blocked"]
  div --> issue["Open or comment on one issue<br/>mention the pusher and mention"]
  blk --> issue
  create --> close["Close the open<br/>sync issue, if any"]
  up --> close
  upd --> close
```

```yaml
# .github/workflows/branch-sync.yml
name: Branch Sync

on:
  push:
    branches: [main]

permissions: {}

jobs:
  sync:
    uses: fbrissi/github-actions/.github/workflows/branch-sync.yml@v3
    permissions:
      contents: write
      id-token: write
      issues: write
    with:
      source: main
      target: develop
    secrets:
      AGENT_APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}
```

With a GitHub App (`AGENT_APP_CLIENT_ID` and `AGENT_APP_PRIVATE_KEY`, with `Contents` and `Issues` read and write and
allowed to push to `target`), the update triggers the workflows of `target`, such as its deploy; without one it
falls back to `GITHUB_TOKEN`, whose pushes trigger no workflows.

To read the App key from AWS Secrets Manager instead of a GitHub secret, point `aws-role-to-assume` and `secrets-id`
at the apps role and secret and run the job in the publish environment, the only `sub` the apps role trusts (see
[Keep the App keys away from the agent](../configuration.md#keep-the-app-keys-away-from-the-agent-app-role-to-assume)).
Branch Sync never runs the agent or pull request code. Give the environment a deployment branch rule that allows
`source`. A GitHub secret `AGENT_APP_PRIVATE_KEY`, when passed, still wins:

```yaml
    with:
      source: main
      target: develop
      aws-role-to-assume: ${{ vars.AI_APPS_ROLE_ARN }}
      secrets-id: ${{ vars.AI_APPS_SECRET_ID }}
      secrets-map: AGENT_APP_PRIVATE_KEY=AUTO_MERGE_APP_PRIVATE_KEY
      environment: ai-publish
```

| Input | Default | Description |
|---|---|---|
| `source` | `main` | Branch the target follows. |
| `target` | `develop` | Branch fast-forwarded to `source`. |
| `mention` | `""` | Logins also mentioned on divergence (bots are never mentioned). |
| `agent-client-id` | `AGENT_APP_CLIENT_ID` | Client ID of the App that updates the target. |
| `apply-client-id` | `APPLY_APP_CLIENT_ID` | Client ID of a dedicated App used only by `apply` (with `APPLY_APP_PRIVATE_KEY`), for example the bypass actor of the `release/*` rulesets; empty uses the agent App. |
| `environment` | `""` | GitHub environment of the job, when the App key lives in one, or `ai-publish` to read it with the apps role. |
| `runs-on` | `CI_RUNNER`, then `ubuntu-latest` | Runner label, or a JSON `runs-on` value (`{"group":"..."}`). |
| `app-token-permission-workflows` | `""` | Set to `write` when the App has `Workflows: Read and write`, so commits that change `.github/workflows/**` are fast-forwarded. Empty does not request it. |
| `aws-role-to-assume` | `""` | IAM role ARN assumed through GitHub OIDC to read `secrets-id`; the caller job needs `id-token: write`. See [Secrets from AWS Secrets Manager](../configuration.md#secrets-from-aws-secrets-manager). |
| `aws-region` | `us-east-1` | Region of the role session and of `secrets-id`. |
| `secrets-id` | `""` | Secrets Manager secret (ID or ARN, a JSON object) whose keys stand in for the secrets the caller does not pass. Empty uses only GitHub secrets. |
| `secrets-map` | `""` | `TARGET=SOURCE` lines: which key of the JSON secret feeds each workflow secret; unmapped secrets use their own name. See [Secrets from AWS Secrets Manager](../configuration.md#one-secret-per-organization-and-secrets-map). |

Secret: `AGENT_APP_PRIVATE_KEY` (optional). Output: `result` (`updated`, `created`, `up-to-date`, `diverged`, or
`blocked`). `blocked` means GitHub refused the update, usually a commit that changes `.github/workflows/**` without
the `Workflows` permission, or a branch rule the App cannot bypass; it is reported in the same issue.
Runs are serialized per target branch.
