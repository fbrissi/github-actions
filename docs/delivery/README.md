# AI delivery flow

A milestone goes from a source ticket (Jira, GitHub issue, or milestone) to merged pull requests with no person in the loop until an agent needs an answer. Every stage is one run of [`ai-task.yml`](../workflows/ai-task.md) with a [fbrissi/ai-skills](https://github.com/fbrissi/ai-skills) agent; a `follow-up` job then chains the next stage or hands off to the requester.

```text
source ticket
  -> business-refinement -> technical-refinement -> readiness-review
  -> orchestrate -> implement (one run per ready issue) -> task PR
  -> PR feedback loop -> merge into the release branch -> orchestrate again
  -> milestone PR into main
```

Blocked stages leave their questions on the ticket or issue and stop with a handoff comment. Replying `/ai-resume` continues the flow; see [Comment commands](../../README.md#comment-commands). [Workflow flows](../flows.md) maps every flow end to end.

## Where to read

| I want to | Read |
| --- | --- |
| Set up a repository from zero | [Setup from zero](setup.md) |
| Add the stage callers and the orchestrate-on-merge workflow | [Callers](callers.md) |
| Understand what each stage dispatches, loops, and handoffs | [How stages chain](stages.md) |
| Pause a milestone or continue a stopped stage | [Pause and resume](pause-resume.md) |
| Ask an agent for something on an issue or pull request | [Complement](complement.md) |
| Know the branch names and PR rules | [Branch model](branch-model.md) |
| Give the agent a browser test environment | [QA in CI](qa-in-ci.md), [Runtime environment](runtime-environment.md) |
| Create the GitHub App and know its token scopes | [GitHub App](github-app.md) |
| Turn production errors into issues and fixes | [Issue intake and resolve](issue-intake-resolve.md) |
| Combine dependency bot PRs | [Dependency updates](dependency-updates.md) |
| Look up the workflow inputs, secrets, and outputs | [`ai-task.yml` reference](../workflows/ai-task.md) |

Pull requests the flow opens go through the [PR feedback loop](../workflows/pr-feedback-loop.md).
