# Pause and resume

## Pause a milestone

To stop new AI work on one milestone while the work in flight finishes, add this line to the milestone description
(the `milestone-pause` skill of [fbrissi/ai-skills](https://github.com/fbrissi/ai-skills) writes it):

```text
<!-- ai-delivery paused since=2026-12-03T10:00:00Z by=<login> reason=<free text> -->
```

- `ai-task.yml` runs of `business-refinement`, `technical-refinement`, `readiness-review`, and `orchestrate` for that
  milestone (from `milestone`, the milestone of `issue`, or `source` through `milestone-template`) start with a pause
  check job and skip the task and its follow-up, with a notice naming who paused it. Every caller of these stages
  (orchestrate on merge included) gets the check without a change.
- The follow-up of any stage does not dispatch those stages for a paused milestone and does not count the skipped
  dispatch against `max-auto-dispatches`.
- `/ai-resume` of those stages on a paused milestone is refused with a reply.
- `implement`, code review, QA, PR Fix, merge decision, and the other milestones keep running.
- The check fails open: when GitHub cannot be read (one retry), the stage runs with a warning.

To resume, remove the line and dispatch orchestrate for the milestone (`gh workflow run ai-orchestrate.yml -f
milestone=<title>`), or use the `milestone-resume` skill.


## Resume

Answer the questions where they were asked, then reply on the issue or pull request with a new comment whose first
line starts with `/ai-resume`:

```text
/ai-resume [stage] [instructions]
more instructions on the next lines
```

The stage is optional. It is one of the stages listed in [Comment commands](../../README.md#comment-commands), or a skill or agent
name a blocker comment used as its stage (the aliases listed there, for example `delivery-orchestration` ->
`orchestrate` and `dev` -> `implement`); an unknown stage-like word gets a reply with the valid stages. Anything
after it on the first line, plus the following lines, becomes the `instructions` of the resumed run
(appended to its prompt for that run only). `.github/workflows/ai-resume.yml` runs on the `issue_comment` `created`
event. Its job only starts for comments that begin with `/ai-resume`, are not written by
a bot, and come from an `OWNER`, `MEMBER`, or `COLLABORATOR`; the script then checks that the author has write,
maintain, or admin permission. It then:

1. reacts with `eyes` on the command,
2. picks the target: the named stage (its newest handoff here, or the issue or pull request itself when there is
   none), else the newest open handoff posted by the agent App bot (or one of `trusted-bots`). On a sub-issue without
   an open handoff of its own, the open handoff of its parent that lists it. With neither, on an issue (not a pull
   request) it infers the stage from the issue's labels: `status:needs-business-refinement` ->
   `business-refinement`, `status:needs-technical-refinement` -> `technical-refinement`, a blocked status
   (`status:business-blocked`, `status:technical-blocked`) -> the stage that answers it, and the labels of the
   `resume-label-stages` input of `ai-resume.yml` (`label=stage` lines, for example
   `nfse:aguardando-resposta=business-refinement`; the label is removed once the stage is dispatched), and the reply
   says which label it used. Labels that name different stages, or none, are ambiguous: it replies with the list of
   stages and dispatches nothing, so `/ai-resume <stage>` still names it. The labels use the `status-labels` input,
   like the rest of the flow. Only a handoff of the agent App itself may name the workflow it resumes; one of
   `trusted-bots` resumes its stage's configured workflow,
3. marks the handoff `state=resumed` (`Resumed by @<login>`) before dispatching, so a second command finds nothing
   open; runs are serialized per issue or pull request. From a sub-issue, the parent's handoff only drops that
   sub-issue from its list, and closes when it was the last one,
4. removes the escalation label (`ai:needs-human`) of the pull request and posts a `<!-- pr-fix resumed -->` comment
   (the fix rounds start again) when the stage is `pr-fix`, posts a
   `<!-- merge-decision redecide -->` comment when it is `merge-decision` (one new decision on the current head even
   when it was decided before), and resets the milestone's automatic dispatch counters,
5. dispatches the stage caller (the workflow named in the marker, else `stage-workflows`) on the default branch with
   the **current** milestone of the issue or pull request being resumed (the `milestone` of the marker is ignored when it
   differs, since a renamed or renumbered milestone leaves handoffs with its old title; the reply and the run summary
   say so), and `milestone`, `issue`, `jira_key`, `branch`, `base_branch`, or `pr_number`, `requested_by`, and `instructions`. A
   parent's handoff resumes its stage once for the milestone, with an instruction line naming the listed sub-issues;
   from a sub-issue, the stage runs scoped to that `issue`. Either way only the resumed issues re-enter the chain (the
   stage takes only issues whose questions were answered), and issues that depend on them start once they are done,
6. links the run in the handoff (`Resumed by @<login> -> <run link>`), reacts with `rocket`, and replies with the
   run link.

```mermaid
sequenceDiagram
  actor U as Person with write access
  participant GH as Issue or PR
  participant R as ai-resume.yml
  participant D as ai-delivery resume
  participant S as Stage caller
  U->>GH: Comment /ai-resume [stage] [instructions]
  GH->>R: issue_comment created
  R->>R: Prefilter on /ai-resume, not a bot,<br/>OWNER, MEMBER, or COLLABORATOR
  R->>D: Run with the App token
  D->>GH: Check write, maintain, or admin permission
  D->>GH: React eyes
  D->>GH: Pick the named stage or the newest open handoff
  D->>GH: Mark the handoff state=resumed
  D->>GH: Remove ai:needs-human for pr-fix, reset dispatch counters
  D->>S: workflow_dispatch on the default branch with instructions
  D->>GH: Link the run, react rocket, reply with the run link
  alt Rejected or dispatch failed
    D->>GH: Reply with the reason, reopen the handoff on a failed dispatch
  end
```

A rejection (no permission, no open handoff, invalid values) is a reply with the reason. If the dispatch fails, the
handoff is reopened, the reply says so, and the job fails. Handoffs posted with the earlier checkbox resume the same
way. The resumed stage reads the human's answer and the chain continues on its own.

```yaml
# .github/workflows/ai-resume.yml
name: AI Resume

on:
  issue_comment:
    types: [created]

permissions: {}

jobs:
  resume:
    if: ${{ startsWith(github.event.comment.body, '/ai-resume') }}
    uses: fbrissi/github-actions/.github/workflows/ai-resume.yml@v3
    permissions:
      id-token: write # Secrets Manager through OIDC, when aws-role-to-assume is set
    with:
      trusted-bots: my-fixer-app[bot] # the PR Fix App, when it is not the agent App
    secrets:
      AGENT_APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}
```

| Input | Default | Description |
|---|---|---|
| `stage-workflows` | `""` | `stage=file` overrides used when a handoff does not name its workflow (defaults in [Callers](callers.md)). |
| `trusted-bots` | `""` | Other bot logins whose handoffs may be resumed, for example the PR Fix App. The agent App's own bot is always trusted. |
| `agent-client-id` | `AGENT_APP_CLIENT_ID` | Client ID of the agent App. |
| `environment` | `""` | Environment of the job. |
| `runs-on` | `CI_RUNNER`, then `ubuntu-latest` | Runner label, or a JSON `runs-on` value (`{"group":"..."}`). |
| `aws-role-to-assume` | `""` | IAM role ARN assumed through GitHub OIDC to read `secrets-id`; the caller job needs `id-token: write`. See [Secrets from AWS Secrets Manager](../configuration.md#secrets-from-aws-secrets-manager). |
| `aws-region` | `us-east-1` | Region of the role session and of `secrets-id`. |
| `secrets-id` | `""` | Secrets Manager secret (ID or ARN, a JSON object) whose keys stand in for the secrets the caller does not pass. Empty uses only GitHub secrets. |
| `secrets-map` | `""` | `TARGET=SOURCE` lines: which key of the JSON secret feeds each workflow secret; unmapped secrets use their own name. See [Secrets from AWS Secrets Manager](../configuration.md#one-secret-per-organization-and-secrets-map). |

Secret: `AGENT_APP_PRIVATE_KEY` (or the `secrets-id` key of the same name). The caller grants only `id-token: write`: the App token (`actions`,
`issues`, and `pull-requests` write) dispatches the stage, edits the handoff, and posts the reactions and replies, so
the App needs `Actions`, `Issues`, and `Pull requests` read and write.
