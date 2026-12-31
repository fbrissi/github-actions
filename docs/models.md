# Model and effort per stage

Every AI stage reads `CLAUDE_MODEL_<STAGE>` and `CLAUDE_EFFORT_<STAGE>` before `CLAUDE_MODEL` and `CLAUDE_EFFORT`
(see [Model per stage](configuration.md#model-per-stage)). This page records the recommended values and why. Revisit them
with the `rtk gain` job summaries and the run durations once the values have run for a few weeks.

## Recommendation

Generic fallback: `CLAUDE_MODEL=claude-sonnet-5-5`, `CLAUDE_EFFORT=medium`. Set a stage variable only where the stage
differs from that.

| Stage (`<STAGE>`) | Model | Effort | Why |
|---|---|---|---|
| `IMPLEMENT` | `claude-opus-5-5` | `high` | Writes the code and runs the review and QA cycle as subagents (they inherit the model). The largest time share (about 19 h a month in the measured repository), median 17 min, p90 36 min, and the only stage that hit its 50-minute timeout (2 runs). A weaker model here costs more rounds downstream. |
| `ISSUE_RESOLVE` | `claude-opus-5-5` | `high` | Same work as `IMPLEMENT`, starting from a production error. |
| `TECHNICAL_REFINEMENT` | `claude-opus-5-5` | `high` | Designs the change against the code base; p90 17-22 min, and its plan drives `IMPLEMENT`. |
| `BUSINESS_REFINEMENT` | `claude-sonnet-5-5` | `medium` | Turns a ticket into scoped issues; reading and writing, median 3 min. |
| `READINESS_REVIEW` | `claude-sonnet-5-5` | `medium` | Checks issues against a checklist; median 3-4 min, 96% success. |
| `CODE_REVIEW` | `claude-sonnet-5-5` | `high` | The highest run count (370 a month, median 1.3 min). Sonnet keeps it cheap; `high` effort keeps the review thorough, since its findings drive `PR_FIX`. |
| `QA` | `claude-sonnet-5-5` | `medium` | Drives a browser through BDD scenarios: long (median 6 min, 18 h a month) but tool-heavy, not reasoning-heavy. Failures were environment setup, not the model. |
| `PR_FIX` | `claude-sonnet-5-5` | `high` | Most fixes are small (median 3 min, 97% success); 72% of PRs never need one and the loop stops at 3 rounds, handing harder cases to a human. For a repository with many hard fixes, set `CLAUDE_MODEL_PR_FIX=claude-opus-5-5`. |
| `MERGE_DECISION` | `claude-sonnet-5-5` | `low` | Rates merge risk against the `merge-risk` profile; median 1.1 min, 100% success. It gates auto-merge, so it stays on Sonnet; its token share is too small for Haiku to save much. |
| `ORCHESTRATE` | `claude-haiku-5-5` | `medium` | Mechanical: reads issue status and dependencies and dispatches `IMPLEMENT`; median 1.6 min, 97% success, and its output is checked by the follow-up job. |
| `ISSUE_INTAKE` | `claude-haiku-5-5` | `medium` | Triage of incoming errors into tickets; `ISSUE_RESOLVE` does the deep work. |
| `DEPENDENCY_UPDATE` | `claude-sonnet-5-5` | `medium` | Version bumps plus fixing what breaks. |
| `COMPLEMENT` | `claude-sonnet-5-5` | `medium` | Small follow-up changes requested in comments. |
| `BRANCH_UPDATE` | `claude-sonnet-5-5` | `low` | Safety review of a branch sync diff; a narrow yes/no check. |
| `SOCIAL_CONTENT_GENERATE`, `SOCIAL_CONTENT_ADJUST` | `claude-sonnet-5-5` | `medium` | Copywriting from a release note. |
| `SOCIAL_COMPETITOR_WATCH` | `claude-sonnet-5-5` | `medium` | Reads public posts and writes one brief; the scripts rank the results. Not measured yet. |

`ai-resume.yml` runs no agent. Caller-specific agents that call `ai-harness` directly use their workflow name as the
stage (for example `INPI_RPI_WATCH`), or keep variables of their own (for example `NFSE_AGENT_CLAUDE_*`).

Fable 5.2 (`claude-fable-5-2`) costs twice Opus 5.5 per token; no stage showed failures that a stronger model would fix,
so none uses it. Haiku 5.5 is about 40 times cheaper than Opus 5.5, so it is used only where the output is checked by
code or by a later stage.

## Evidence

From one repository that runs these stages, the last 30 days to 2026-12-02 (AI step only, minutes). It ran Sonnet
`medium` until 2026-11-27 and Opus `high` after.

| Stage | Runs | Success | Median / p90 | Timeouts |
|---|---|---|---|---|
| implement | 64 | 92% | 17.2 / 35.9 | 2 (50-min cap) |
| qa | 186 | 83% | 5.9 / 13.4 | 0 |
| code-review | 370 | 95% | 1.3 / 3.4 | 0 |
| pr-fix | 87 | 97% | 3.0 / 11.0 | 1 (25-min cap) |
| merge-decision | 60 with an AI step | 100% | 1.1 / 1.4 | 0 |
| orchestrate | 78 | 97% | 1.6 / 2.5 | 0 |
| technical-refinement | 27 | 93% | 3.2 / 17.0 | 0 |
| readiness-review | 25 | 96% | 3.3 / 6.9 | 0 |
| business-refinement | 15 | 93% | 3.3 / 10.6 | 0 |

Per pull request (182 PRs): a median of 1 agent review (p90 3); 134 PRs had no `pr-fix` round, 7 reached the cap of 3.

The harness keeps only the result text of the Claude Code JSON output, so cost, turns, and token usage per run are not
in the logs; durations are the available proxy.
