#!/usr/bin/env node
// Deterministic steps of the AI delivery flow: follow-up (chain or hand off after a stage run), handoff, resume,
// request-review, and pause-check. Every GitHub call goes through the injected client so the commands are testable.
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  BLOCKED_MARKER,
  IDLE_MARKER,
  BLOCKED_STAGE,
  NEXT_STEP,
  STAGES,
  blockerText,
  buildHandoff,
  decideFailure,
  decideSuccess,
  dispatchInputs,
  hasOpenHandoff,
  humanLogin,
  isSendBack,
  isGitBranch,
  isWorkflowFile,
  isOpenHandoff,
  issueRefs,
  issueDispatchKey,
  issueStates,
  jiraKeyOf,
  keyFromMilestone,
  lines,
  milestoneFromKey,
  parseDependencies,
  parseDispatchCounts,
  inferStage,
  parseIssueList,
  parseLabelStages,
  parsePause,
  PAUSED_STAGES,
  parseProfileProject,
  parseProject,
  parseProjectStatusOptions,
  parseRequestedBy,
  parseResumeCommand,
  parseResumeMarker,
  parseStageWorkflows,
  parseStatusLabels,
  resumeValues,
  SEND_BACKS,
  setHandoffIssues,
  setHandoffState,
  unlabeledState,
  upsertDispatchCounts,
  upsertRequestedBy,
  words
} from './delivery.mjs';
import { checkRequest, handledRequests, isRequestId, parseRequests, requestRules, shown, upsertHandledRequests } from './dispatch-requests.mjs';
import { createClient } from './github.mjs';

export const REDECIDE_MARKER = '<!-- merge-decision redecide -->';
export const FIX_RESUMED_MARKER = '<!-- pr-fix resumed -->';
const TASKS = ['business-refinement', 'technical-refinement', 'readiness-review', 'orchestrate', 'implement', 'issue-intake', 'issue-resolve', 'dependency-update'];
// Issue and dependency tasks are not part of a milestone's delivery: their follow-up hands off a failed run, and an
// issue-resolve run that left no pull request or blocker comment.
const ISSUE_TASKS = ['issue-intake', 'issue-resolve', 'dependency-update'];
const REFINEMENT_TASKS = ['business-refinement', 'technical-refinement', 'readiness-review'];
const NAMES = [
  'command', 'task', 'result', 'milestone', 'result-milestone', 'issue', 'pr', 'branch', 'base-branch', 'source',
  'milestone-template', 'requested-by', 'blocker', 'marker', 'status-labels', 'stage-workflows', 'max-auto-dispatches',
  'max-send-backs', 'project', 'project-status-field', 'project-status-options', 'profile', 'chain', 'escalation-label', 'trusted-bots', 'bot-login', 'issue-author-login', 'jira-base-url', 'required-approvals', 'resume-label-stages',
  'request-file', 'request-id', 'implement-workflow', 'max-parallel', 'head-marker'
];

export const envName = (name) => `AI_DELIVERY_${name.toUpperCase().replaceAll('-', '_')}`;

export function readContext(env = process.env) {
  const ctx = Object.fromEntries(NAMES.map((name) => [name, (env[envName(name)] ?? '').trim()]));
  ctx.repo = env.GITHUB_REPOSITORY ?? '';
  ctx.serverUrl = env.GITHUB_SERVER_URL || 'https://github.com';
  ctx.runUrl = env.GITHUB_RUN_ID ? `${ctx.serverUrl}/${ctx.repo}/actions/runs/${env.GITHUB_RUN_ID}` : '';
  ctx.runId = env.GITHUB_RUN_ID ?? '';
  ctx.ownWorkflow = /\/\.github\/workflows\/([^@/]+)@/.exec(env.GITHUB_WORKFLOW_REF ?? '')?.[1] ?? '';
  ctx.issue = ctx.issue.replace(/^#/, '');
  ctx.pr = ctx.pr.replace(/^#/, '');
  return ctx;
}

const number = (value) => (/^[1-9][0-9]*$/.test(String(value ?? '')) ? Number(value) : null);

function settings(ctx) {
  const errors = [];
  const stageWorkflows = parseStageWorkflows(ctx['stage-workflows']);
  const statusLabels = parseStatusLabels(ctx['status-labels']);
  const projectOptions = parseProjectStatusOptions(ctx['project-status-options']);
  const labelStages = parseLabelStages(ctx['resume-label-stages']);
  errors.push(...stageWorkflows.errors, ...statusLabels.errors, ...projectOptions.errors, ...labelStages.errors);
  const project = ctx.project ? parseProject(ctx.project) : null;
  if (ctx.project && !project) errors.push(`'project' must be 'owner/number', got '${ctx.project}'.`);
  for (const name of ['issue', 'pr']) {
    if (ctx[name] && !number(ctx[name])) errors.push(`'${name}' must be a number, got '${ctx[name]}'.`);
  }
  for (const name of ['branch', 'base-branch']) {
    if (ctx[name] && !isGitBranch(ctx[name])) errors.push(`'${name}' is not a valid branch name: '${ctx[name]}'.`);
  }
  for (const name of ['milestone', 'result-milestone', 'source', 'requested-by']) {
    if (/[\r\n]/.test(ctx[name])) errors.push(`'${name}' must be a single line.`);
  }
  const rawLimit = ctx['max-auto-dispatches'];
  const limit = rawLimit === '' ? 3 : /^[0-9]+$/.test(rawLimit) ? Number(rawLimit) : NaN;
  if (Number.isNaN(limit)) errors.push(`'max-auto-dispatches' must be a non-negative integer, got '${ctx['max-auto-dispatches']}'.`);
  const rawSendBacks = ctx['max-send-backs'];
  const sendBackLimit = rawSendBacks === '' ? 3 : /^[0-9]+$/.test(rawSendBacks) ? Number(rawSendBacks) : NaN;
  if (Number.isNaN(sendBackLimit)) errors.push(`'max-send-backs' must be a non-negative integer, got '${ctx['max-send-backs']}'.`);
  if (errors.length > 0) throw new Error(errors.join('\n'));
  const workflowFor = (stage) => stageWorkflows.overrides[stage]
    || (stage === ctx.task && isWorkflowFile(ctx.ownWorkflow) ? ctx.ownWorkflow : '')
    || stageWorkflows.workflows[stage];
  return { workflows: stageWorkflows.workflows, workflowFor, labels: statusLabels.labels, labelStages: labelStages.labels, limit, sendBackLimit,
    project, projectField: ctx['project-status-field'] || 'Status', projectOptions: projectOptions.options };
}

const PROJECT_QUERY = `query($owner: String!, $number: Int!, $field: String!) {
  organization(login: $owner) { projectV2(number: $number) { id field(name: $field) { ... on ProjectV2SingleSelectField { id options { id name } } } } }
}`;
const USER_PROJECT_QUERY = PROJECT_QUERY.replace('organization(login: $owner)', 'user(login: $owner)');
const ITEM_QUERY = `query($owner: String!, $name: String!, $number: Int!, $field: String!) {
  repository(owner: $owner, name: $name) { issue(number: $number) { id projectItems(first: 50) { nodes { id project { id }
    fieldValueByName(name: $field) { ... on ProjectV2ItemFieldSingleSelectValue { name } } } } } }
}`;

async function findProject(api, { owner, number }, field) {
  for (const query of [PROJECT_QUERY, USER_PROJECT_QUERY]) {
    try {
      const data = await api.graphql(query, { owner, number, field });
      const project = (data.organization ?? data.user)?.projectV2;
      if (project) return project;
    } catch (error) {
      if (!/Could not resolve|NOT_FOUND/i.test(error.message)) throw error;
    }
  }
  return null;
}

// Adds each issue to the Project and mirrors its state (a status label, or the state an unlabeled issue maps to) on the
// Project's single-select status field, so issues the flow creates and moves made through labels show on the board.
// An issue whose state is null is only added. Never fails the follow-up: problems are warnings.
export async function syncProjectStatus(api, repo, config, issues, log) {
  if (!config.project || issues.length === 0) return [];
  const summary = [];
  const where = `${config.project.owner}/${config.project.number}`;
  try {
    const project = await findProject(api, config.project, config.projectField);
    if (!project) {
      log.warning(`Project ${where} was not found; issues not added and status not mirrored.`);
      return summary;
    }
    const options = project.field?.options;
    if (!options && issues.some((issue) => issue.state)) {
      log.warning(`Project ${where} has no single-select field '${config.projectField}'; issues added without a status.`);
    }
    const [owner, name] = repo.split('/');
    for (const { number: issueNumber, state } of issues) {
      try {
        const optionName = state ? config.projectOptions[state] : '';
        const option = optionName && options ? options.find((item) => item.name === optionName) : null;
        if (state && options && !option) {
          log.warning(`Project field '${config.projectField}' has no option '${optionName}' for ${state}; #${issueNumber} not mirrored.`);
        }
        const { issue } = (await api.graphql(ITEM_QUERY, { owner, name, number: issueNumber, field: config.projectField })).repository;
        let item = issue.projectItems.nodes.find((node) => node.project.id === project.id);
        if (item && (!option || item.fieldValueByName?.name === optionName)) continue;
        if (!item) {
          const added = await api.graphql('mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: {projectId: $project, contentId: $content}) { item { id } } }',
            { project: project.id, content: issue.id });
          item = added.addProjectV2ItemById.item;
          if (!option) {
            summary.push(`Added #${issueNumber} to the Project.`);
            continue;
          }
        }
        await api.graphql('mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) { updateProjectV2ItemFieldValue(input: {projectId: $project, itemId: $item, fieldId: $field, value: {singleSelectOptionId: $option}}) { projectV2Item { id } } }',
          { project: project.id, item: item.id, field: project.field.id, option: option.id });
        summary.push(`Set ${config.projectField} of #${issueNumber} to ${optionName}.`);
      } catch (error) {
        log.warning(`Could not add #${issueNumber} to the Project or mirror its status: ${error.message}`);
      }
    }
  } catch (error) {
    log.warning(`Could not mirror the status on the Project: ${error.message}`);
  }
  return summary;
}

// The flow's own bookkeeping issues stay off the board: the follow-up's tracking issue (`<milestone or source> -
// <task>`) and Branch Sync's fast-forward issue.
const BOOKKEEPING_TITLE = new RegExp(`^Branch sync: | - (?:${TASKS.join('|')})$`);
export const isBookkeepingIssue = (title = '') => BOOKKEEPING_TITLE.test(title);

// Work issues created since this run started by the flow's App (`issue-author-login`, or `bot-login`; without both, any bot): refinement
// sub-issues, intake issues, and the like. Pull requests and bookkeeping issues are left out.
export async function createdIssues(api, repo, runId, botLogin = '') {
  if (!runId) return [];
  const { data: run } = await api.request('GET', `/repos/${repo}/actions/runs/${runId}`);
  // created_at is the first attempt: a re-run of the follow-up still sees the issues of the original attempt.
  const started = Date.parse(run.created_at ?? run.run_started_at ?? '');
  if (Number.isNaN(started)) return [];
  const since = encodeURIComponent(new Date(started).toISOString());
  const issues = await api.paginate(`/repos/${repo}/issues?state=all&since=${since}&sort=created&direction=desc`);
  const byFlow = (user) => (botLogin ? user?.login?.toLowerCase() === botLogin.toLowerCase() : user?.type === 'Bot');
  return issues.filter((issue) => !issue.pull_request && Date.parse(issue.created_at) >= started && byFlow(issue.user)
    && !isBookkeepingIssue(issue.title));
}

async function hasOpenPullRequest(api, repo, issueNumber) {
  const timeline = await api.paginate(`/repos/${repo}/issues/${issueNumber}/timeline`);
  return timeline.some((event) => event.event === 'cross-referenced' && event.source?.issue?.pull_request && event.source.issue.state === 'open');
}

async function findMilestone(api, repo, title) {
  if (!title) return null;
  const milestones = await api.paginate(`/repos/${repo}/milestones?state=all`);
  return milestones.find((milestone) => milestone.title === title) ?? null;
}

async function setMilestoneDescription(api, repo, milestone, description) {
  if (!milestone || description === (milestone.description ?? '')) return;
  await api.request('PATCH', `/repos/${repo}/milestones/${milestone.number}`, { description });
  milestone.description = description;
}

// One line for a milestone that has the pause marker.
function pausedLine(milestone, what) {
  const pause = parsePause(milestone.description);
  const details = [pause.by && `by @${pause.by}`, pause.since && `since ${pause.since}`].filter(Boolean).join(' ');
  return `Milestone ${milestone.title} is paused${details ? ` (${details})` : ''}; ${what}.`;
}

const BLOCKER_COMMENT = /<!--\s*ai-delivery blocker\b/;

const PARENT_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { issue(number: $number) { parent { number repository { nameWithOwner } } } }
}`;

// The parent issue of a GitHub sub-issue, or null. Refinement keeps the original request as the parent, where the
// questions of its sub-issues are asked once. Without access to sub-issues, or with a parent in another repository,
// issues are handled on their own.
export async function parentIssue(api, repo, issueNumber, log) {
  const [owner, name] = repo.split('/');
  try {
    const data = await api.graphql(PARENT_QUERY, { owner, name, number: Number(issueNumber) });
    const parent = data?.repository?.issue?.parent;
    if (!parent?.number || parent.repository?.nameWithOwner?.toLowerCase() !== repo.toLowerCase()) return null;
    return parent.number;
  } catch (error) {
    log.warning(`Could not read the parent of #${issueNumber}: ${error.message}`);
    return null;
  }
}

const SUB_ISSUES_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { issue(number: $number) { subIssues(first: 100) { nodes { number state repository { nameWithOwner } } } } }
}`;

// The open sub-issues of an issue in the same repository and milestone, as REST issues. A refinement stage scoped to one
// issue may split it into sub-issues: the follow-up reads them too, so they chain on instead of waiting in their state.
export async function openSubIssues(api, repo, parent, log) {
  const [owner, name] = repo.split('/');
  let nodes;
  try {
    const data = await api.graphql(SUB_ISSUES_QUERY, { owner, name, number: Number(parent.number) });
    nodes = data?.repository?.issue?.subIssues?.nodes ?? [];
  } catch (error) {
    log.warning(`Could not read the sub-issues of #${parent.number}: ${error.message}`);
    return [];
  }
  const subIssues = [];
  for (const node of nodes) {
    if (node?.state !== 'OPEN' || node.repository?.nameWithOwner?.toLowerCase() !== repo.toLowerCase()) continue;
    let issue;
    try {
      ({ data: issue } = await api.request('GET', `/repos/${repo}/issues/${node.number}`));
    } catch (error) {
      log.warning(`Could not read sub-issue #${node.number} of #${parent.number}: ${error.message}`);
      continue;
    }
    if (!issue || issue.pull_request || issue.state !== 'open') continue;
    if ((issue.milestone?.number ?? null) !== (parent.milestone?.number ?? null)) continue;
    subIssues.push(issue);
  }
  return subIssues;
}

// Whether an issue has sub-issues (open or closed): a parent is never started by orchestration, so it is not idle work.
// When they cannot be read, the issue counts as a leaf.
async function isParentIssue(api, repo, issueNumber, log) {
  const [owner, name] = repo.split('/');
  try {
    const data = await api.graphql(SUB_ISSUES_QUERY, { owner, name, number: Number(issueNumber) });
    return (data?.repository?.issue?.subIssues?.nodes ?? []).length > 0;
  } catch (error) {
    log.warning(`Could not read the sub-issues of #${issueNumber}: ${error.message}`);
    return false;
  }
}

// The newest blocker comment (`<!-- ai-delivery blocker stage=<stage>`) of one of the stages, in order.
function blockerComment(comments, stages) {
  for (const stage of stages) {
    const marker = new RegExp(`<!--\\s*ai-delivery blocker stage=${stage}\\b`);
    const found = comments.filter((comment) => marker.test(comment.body ?? '')).at(-1);
    if (found) return found;
  }
  return undefined;
}

// The blocker comment of the stage (or of the run that blocked it), else the newest comment that is not a handoff.
function questionComment(comments, stages) {
  return blockerComment(comments, stages) ?? comments.filter((comment) => !parseResumeMarker(comment.body)).at(-1);
}

// Whether an issue-resolve run left something for its issue: the issue closed, an open pull request that references it,
// or a blocker comment (`<!-- ai-delivery blocker`) posted since this run was created. Other comments (a resume reply,
// a person) do not count. A run that left none of them ended without doing its job.
export async function issueResolveLeftOutcome(api, repo, issue, runId) {
  if (issue.state === 'closed') return true;
  const timeline = await api.paginate(`/repos/${repo}/issues/${issue.number}/timeline`);
  if (timeline.some((event) => event.event === 'cross-referenced' && event.source?.issue?.pull_request && event.source.issue.state === 'open')) {
    return true;
  }
  if (!runId) return false;
  const { data: run } = await api.request('GET', `/repos/${repo}/actions/runs/${runId}`);
  // created_at is the first attempt: a re-run of the follow-up must still see the blocker of the original attempt.
  const started = Date.parse(run.created_at ?? run.run_started_at ?? '');
  if (Number.isNaN(started)) return false;
  const comments = await api.paginate(`/repos/${repo}/issues/${issue.number}/comments`);
  return comments.some((comment) => BLOCKER_COMMENT.test(comment.body ?? '') && Date.parse(comment.created_at) >= started);
}

// Whether an implement run that opened no pull request found its issue already delivered: the agent closed it as
// completed or set it done, or set it in review while its task branch has no commit the base branch lacks. A branch
// that cannot be compared (missing, or no `contents` read) is not delivered: the run gets the no-PR handoff instead.
export async function implementDelivered(api, repo, issue, { branch, base, labels }, log) {
  if (issue.state === 'closed') return issue.state_reason === 'completed';
  const states = issueStates((issue.labels ?? []).map((item) => (typeof item === 'string' ? item : item.name)), labels);
  if (states.has('done')) return true;
  if (!states.has('in-review') || !branch || !base) return false;
  const ref = (name) => encodeURIComponent(name).replaceAll('%2F', '/');
  try {
    const { data } = await api.request('GET', `/repos/${repo}/compare/${ref(base)}...${ref(branch)}`);
    return data?.ahead_by === 0;
  } catch (error) {
    log.warning(`Could not compare ${branch} with ${base}: ${error.message}`);
    return false;
  }
}

async function openPullRequest(api, repo, branch) {
  if (!branch) return null;
  const owner = repo.split('/')[0];
  const pulls = await api.paginate(`/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`);
  return pulls[0] ?? null;
}

const CLOSING_ISSUES = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: 10) { nodes { number milestone { title description } } }
    }
  }
}`;

// `Closes #12` / `Fixes #12` / `Resolves #12` in a pull request body. A pull request into a release branch keeps these
// as text only: GitHub links closing issues only for pull requests into the default branch.
export function closingRefs(body = '') {
  const numbers = [];
  // At the start of a line (or a list item), as PR templates write them, so prose such as "does not fix #12" is skipped.
  for (const match of String(body ?? '').matchAll(/^[ \t]*(?:[-*][ \t]*)?(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[ \t]*:?[ \t]+#([1-9][0-9]*)\b/gim)) numbers.push(Number(match[1]));
  return parseIssueList(numbers.join(',')).slice(0, 10);
}

// The requester of a pull request's flow, first found: the requested-by marker of the pull request's milestone, of
// the milestones of the issues it closes (linked, or named in its body), then a person assigned to or opening one of
// those issues, then the pull request's author when a person. `source` says which: `marker`, `issue`, or `author`.
export async function pullRequestContext(api, repo, prNumber, log = null) {
  const { data: pr } = await api.request('GET', `/repos/${repo}/pulls/${prNumber}`);
  const candidates = pr.milestone ? [pr.milestone] : [];
  const linked = [];
  if (!parseRequestedBy(pr.milestone?.description)) {
    const [owner, name] = repo.split('/');
    try {
      const data = await api.graphql(CLOSING_ISSUES, { owner, repo: name, number: Number(prNumber) });
      for (const node of data.repository.pullRequest.closingIssuesReferences.nodes) {
        if (node.milestone) candidates.push(node.milestone);
        if (node.number) linked.push(node.number);
      }
    } catch {
      // Without closing issues, the body and the pull request itself are left.
    }
  }
  const issues = [];
  if (!candidates.some((milestone) => parseRequestedBy(milestone.description))) {
    for (const number of parseIssueList([...linked, ...closingRefs(pr.body)].join(','))) {
      try {
        const { data: issue } = await api.request('GET', `/repos/${repo}/issues/${number}`);
        if (!issue || issue.pull_request) continue;
        issues.push(issue);
        if (issue.milestone) candidates.push(issue.milestone);
      } catch (error) {
        // An issue the token cannot read, or that is gone, is skipped; other errors are reported and skipped too.
        if (![403, 404].includes(error.status)) log?.warning(`Could not read issue #${number} of PR #${prNumber}: ${error.message}`);
      }
    }
  }
  const withRequester = candidates.find((milestone) => parseRequestedBy(milestone.description));
  const person = (users) => users.map((user) => humanLogin(user?.type === 'Bot' ? '' : user?.login ?? '')).find(Boolean) ?? '';
  const marker = parseRequestedBy(withRequester?.description);
  const fromIssue = person(issues.flatMap((issue) => issue.assignees ?? [])) || person(issues.map((issue) => issue.user));
  const fromAuthor = person([pr.user]);
  const requestedBy = marker || fromIssue || fromAuthor;
  return {
    pr,
    milestone: (withRequester ?? candidates[0])?.title ?? '',
    requestedBy,
    source: marker ? 'marker' : fromIssue ? 'issue' : fromAuthor ? 'author' : ''
  };
}

export async function dispatchWorkflow(api, repo, workflow, ref, inputs, log) {
  const current = { ...inputs };
  let runDetails = true;
  let dropped = false;
  for (;;) {
    try {
      const { data } = await api.request('POST', `/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
        ref,
        inputs: current,
        ...(runDetails ? { return_run_details: true } : {})
      });
      return { inputs: current, url: data?.html_url ?? '' };
    } catch (error) {
      // Servers without run details reject the key; the dispatch works without the run link.
      if (runDetails && error.status === 422 && /return_run_details/.test(error.message ?? '')) {
        runDetails = false;
        continue;
      }
      // Callers that predate an input reject it; send the rest instead of failing the flow.
      const unexpected = /Unexpected inputs provided: (\[[^\]]*\])/.exec(error.message ?? '');
      if (!dropped && error.status === 422 && unexpected) {
        dropped = true;
        let names = [];
        try {
          names = JSON.parse(unexpected[1]);
        } catch {
          throw error;
        }
        for (const name of names) delete current[name];
        log.warning(`${workflow} does not declare ${names.join(', ')}; dispatching without them.`);
        continue;
      }
      throw error;
    }
  }
}

function writeSummary(env, text) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

// Fills the Project inputs the caller left empty from the delivery profile on the default branch.
async function withProfileProject(ctx, api, ref, log) {
  if (ctx.project && ctx['project-status-options']) return ctx;
  const path = ctx.profile || 'docs/ai/delivery.md';
  let text = '';
  try {
    const { data } = await api.request('GET', `/repos/${ctx.repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`);
    text = Buffer.from(data?.content ?? '', 'base64').toString('utf8');
  } catch (error) {
    if (error.status !== 404) log.warning(`Could not read the profile ${path}: ${error.message}`);
    return ctx;
  }
  const profile = parseProfileProject(text);
  return {
    ...ctx,
    project: ctx.project || profile.project,
    'project-status-field': ctx['project-status-field'] || profile.field,
    'project-status-options': ctx['project-status-options'] || profile.options
  };
}

export async function followUp(input, api, log) {
  const { repo } = input;
  if (!TASKS.includes(input.task)) throw new Error(`Unsupported task '${input.task}'. Use one of: ${TASKS.join(', ')}.`);
  settings(input);
  const { data: repository } = await api.request('GET', `/repos/${repo}`);
  const ref = repository.default_branch;
  const ctx = await withProfileProject(input, api, ref, log);
  const config = settings(ctx);
  const result = ctx.result || 'success';
  const summary = [];

  const scopeIssue = number(ctx.issue)
    ? (await api.request('GET', `/repos/${repo}/issues/${ctx.issue}`)).data
    : null;
  const sourceKey = jiraKeyOf(ctx.source);
  const title = ctx.milestone || ctx['result-milestone'] || scopeIssue?.milestone?.title || milestoneFromKey(sourceKey, ctx['milestone-template']);
  const milestone = await findMilestone(api, repo, title);
  const milestoneTitle = milestone?.title ?? (ctx.milestone || ctx['result-milestone'] || '');
  const jiraKey = sourceKey || keyFromMilestone(milestoneTitle, ctx['milestone-template']);

  const given = humanLogin(ctx['requested-by']);
  const requestedBy = given || parseRequestedBy(milestone?.description);
  if (milestone && given && !ISSUE_TASKS.includes(ctx.task)) {
    await setMilestoneDescription(api, repo, milestone, upsertRequestedBy(milestone.description, given));
  }

  let rawIssues = [];
  if (scopeIssue) {
    rawIssues = [scopeIssue];
    if (REFINEMENT_TASKS.includes(ctx.task)) rawIssues.push(...await openSubIssues(api, repo, scopeIssue, log));
  } else if (milestone) {
    rawIssues = (await api.paginate(`/repos/${repo}/issues?milestone=${milestone.number}&state=open`))
      .filter((issue) => !issue.pull_request);
  }
  const issues = rawIssues
    .map((issue) => ({
      number: issue.number,
      labels: (issue.labels ?? []).map((label) => (typeof label === 'string' ? label : label.name)),
      dependsOn: parseDependencies(issue.body)
    }))
    .map((issue) => ({ ...issue, states: issueStates(issue.labels, config.labels) }))
    .sort((a, b) => a.number - b.number);

  const pr = ctx.task === 'implement' ? await openPullRequest(api, repo, ctx.branch) : null;
  const escalationLabel = ctx['escalation-label'];
  const escalated = Boolean(escalationLabel) && ctx.task === 'implement'
    && [...(issues[0]?.labels ?? []), ...(pr?.labels ?? []).map((label) => label.name)].includes(escalationLabel);

  const resolved = ctx.task === 'issue-resolve' && result === 'success' && scopeIssue
    ? await issueResolveLeftOutcome(api, repo, scopeIssue, ctx.runId)
    : null;
  const delivered = ctx.task === 'implement' && result === 'success' && scopeIssue && !pr && !escalated
    ? await implementDelivered(api, repo, scopeIssue, { branch: ctx.branch, base: ctx['base-branch'], labels: config.labels }, log)
    : false;
  const decision = result === 'success'
    ? decideSuccess({ task: ctx.task, issues, pr, escalated, resolved, delivered })
    : decideFailure({ task: ctx.task, issues, pr });
  for (const item of decision.handoffs.filter((handoff) => handoff.reason === 'idle')) {
    const leaves = [];
    for (const issueNumber of item.waiting) if (!(await isParentIssue(api, repo, issueNumber, log))) leaves.push(issueNumber);
    item.waiting = leaves;
  }
  decision.handoffs = decision.handoffs.filter((handoff) => handoff.reason !== 'idle' || handoff.waiting.length > 0);

  async function removeLabel(issueNumber, name) {
    try {
      await api.request('DELETE', `/repos/${repo}/issues/${issueNumber}/labels/${encodeURIComponent(name)}`);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }

  const released = new Set();
  for (const issueNumber of decision.release) {
    const issue = issues.find((item) => item.number === issueNumber);
    const held = ['in-progress', 'in-review'].map((state) => config.labels[state]).filter((name) => issue?.labels.includes(name));
    if (held.length === 0) continue;
    for (const name of held) await removeLabel(issueNumber, name);
    await api.request('POST', `/repos/${repo}/issues/${issueNumber}/labels`, { labels: [config.labels.ready] });
    released.add(issueNumber);
    summary.push(`Moved #${issueNumber} from ${held.join(', ')} back to ${config.labels.ready}.`);
  }

  // An issue implement found already delivered ends done and closed, whatever the agent left, so its dependents start.
  if (decision.delivered) {
    const issue = issues.find((item) => item.number === decision.delivered);
    const stale = Object.entries(config.labels).filter(([state, name]) => state !== 'done' && issue.labels.includes(name));
    for (const [, name] of stale) await removeLabel(issue.number, name);
    if (!issue.labels.includes(config.labels.done)) {
      await api.request('POST', `/repos/${repo}/issues/${issue.number}/labels`, { labels: [config.labels.done] });
    }
    if (scopeIssue.state !== 'closed') {
      await api.request('PATCH', `/repos/${repo}/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' });
    }
    issue.states = new Set(['done']);
    summary.push(`#${issue.number} was already delivered: labeled ${config.labels.done}${scopeIssue.state !== 'closed' ? ' and closed' : ''}.`);
  }

  const finalStates = issues
    .map((issue) => ({ number: issue.number, states: released.has(issue.number) ? new Set(['ready']) : issue.states }))
    .filter((issue) => issue.states.size === 1)
    .map((issue) => ({ number: issue.number, state: [...issue.states][0] }));
  summary.push(...await syncProjectStatus(api, repo, config, finalStates, log));

  // Every work issue the run created goes on the Project, also without a status label, and so does the issue of an
  // issue task (for example a Sentry issue intake created before this change).
  if (config.project) {
    const added = [];
    try {
      const candidates = await createdIssues(api, repo, ctx.runId, ctx['issue-author-login'] || ctx['bot-login']);
      if (scopeIssue && ISSUE_TASKS.includes(ctx.task) && !isBookkeepingIssue(scopeIssue.title)) candidates.push(scopeIssue);
      const seen = new Set(finalStates.map((issue) => issue.number));
      for (const issue of candidates) {
        if (seen.has(issue.number)) continue;
        seen.add(issue.number);
        const labels = (issue.labels ?? []).map((item) => (typeof item === 'string' ? item : item.name));
        const states = issueStates(labels, config.labels);
        let state = states.size === 1 ? [...states][0] : null;
        if (states.size === 0) {
          const resolving = ctx.task === 'issue-resolve' && issue.number === scopeIssue?.number && issue.state !== 'closed';
          const pr = resolving && await hasOpenPullRequest(api, repo, issue.number);
          state = unlabeledState({
            closed: issue.state === 'closed',
            labels,
            escalationLabel,
            pr,
            // A resolve run that left neither a pull request nor a closed issue left a blocker comment.
            blocked: resolving && resolved === true && !pr
          });
        }
        added.push({ number: issue.number, state });
      }
    } catch (error) {
      log.warning(`Could not list the issues to add to the Project: ${error.message}`);
    }
    summary.push(...await syncProjectStatus(api, repo, config, added, log));
  }

  let trackingNumber = null;
  const trackingName = `${milestoneTitle || ctx.source || 'AI delivery'} - ${ctx.task}`;
  async function existingTrackingIssue() {
    const open = await api.paginate(`/repos/${repo}/issues?state=open${milestone ? `&milestone=${milestone.number}` : ''}`);
    return open.find((issue) => !issue.pull_request && issue.title === trackingName)?.number ?? null;
  }
  async function trackingIssue() {
    if (trackingNumber) return trackingNumber;
    const name = trackingName;
    const existing = await existingTrackingIssue();
    if (existing) {
      trackingNumber = existing;
    } else {
      const { data } = await api.request('POST', `/repos/${repo}/issues`, {
        title: name,
        body: `Tracks the AI delivery flow of ${milestoneTitle ? `milestone \`${milestoneTitle}\`` : `\`${ctx.source}\``} while it needs a human.`,
        ...(milestone ? { milestone: milestone.number } : {})
      });
      trackingNumber = data.number;
      summary.push(`Created tracking issue #${trackingNumber}.`);
    }
    return trackingNumber;
  }

  // The question on GitHub and, for a Jira source, the Jira ticket, where refinement asks the requester. The text of a
  // blocker comment is quoted in the handoff; any other comment (it may be a person's) is only linked.
  function questionDetails(comments, stage) {
    const stages = [...new Set([stage, ctx.task])];
    const links = [];
    const question = questionComment(comments, stages);
    if (question?.html_url) links.push(question.html_url);
    if (['business-refinement', 'technical-refinement'].includes(stage) && jiraKey && ctx['jira-base-url']) {
      links.push(`${ctx['jira-base-url'].replace(/\/$/, '')}/browse/${jiraKey}`);
    }
    return { links, questions: blockerComment(comments, stages)?.body ?? '' };
  }

  // One handoff on the parent for its sub-issues blocked at a stage. An open one of the stage (also the parent's own,
  // when it is blocked too) gains the newly blocked sub-issues.
  async function handOffParent({ parent, stage, reason, issues: blocked }) {
    const comments = await api.paginate(`/repos/${repo}/issues/${parent}/comments`);
    // Only this App's handoffs may be edited (another App's comment cannot be); without `bot-login`, any bot's counts.
    const own = [ctx['bot-login'], ...words(ctx['trusted-bots'])].filter(Boolean).map((login) => login.toLowerCase());
    const editable = (comment) => (own.length > 0 ? own.includes(comment.user?.login?.toLowerCase() ?? '') : comment.user?.type === 'Bot');
    // Only a handoff for blocked issues takes sub-issues: one of a failed run or a loop would never be resolved.
    const open = comments.filter((comment) => editable(comment) && isOpenHandoff(comment.body) && (comment.body ?? '').includes(BLOCKED_MARKER)
      && parseResumeMarker(comment.body)?.stage === stage).at(-1);
    // Resumes edit the list in parallel: merge into the comment as it is now (best effort, GitHub has no conditional edit).
    const fresh = open ? (await api.request('GET', `/repos/${repo}/issues/comments/${open.id}`)).data?.body ?? '' : '';
    if (open && isOpenHandoff(fresh)) {
      const listed = parseIssueList(parseResumeMarker(fresh).issues);
      const merged = parseIssueList([...listed, ...blocked].join(','));
      if (merged.length === listed.length) {
        summary.push(`#${parent} already has an open ${stage} handoff for ${issueRefs(blocked)}.`);
        return;
      }
      await api.request('PATCH', `/repos/${repo}/issues/comments/${open.id}`, { body: setHandoffIssues(fresh, merged) });
      summary.push(`Added ${issueRefs(merged.filter((item) => !listed.includes(item)))} to the open ${stage} handoff on #${parent}.`);
      return;
    }
    const body = buildHandoff({
      stage,
      milestone: milestoneTitle,
      requestedBy,
      jira: stage === 'business-refinement' ? jiraKey : '',
      workflow: config.workflowFor(stage),
      blocker: blockerText(reason, { stage, task: ctx.task, issue: parent, issues: blocked, labels: config.labels }),
      ...questionDetails(comments, stage),
      issues: blocked,
      markers: [BLOCKED_MARKER]
    });
    await api.request('POST', `/repos/${repo}/issues/${parent}/comments`, { body });
    summary.push(`Handed ${stage} off on parent #${parent} for ${issueRefs(blocked)} (${reason}).`);
  }

  async function handOff({ issue, stage, reason, resumeIssue, ...details }) {
    const target = issue ?? (await trackingIssue());
    const comments = await api.paginate(`/repos/${repo}/issues/${target}/comments`);
    if (hasOpenHandoff(comments, stage)) {
      summary.push(`#${target} already has an open ${stage} handoff.`);
      return;
    }
    // An escalated run quotes the blocker comment it left, when it left one; the run link stays in the blocker line.
    const escalation = reason === 'escalated' ? blockerComment(comments, [...new Set([ctx.task, stage])]) : undefined;
    const { links, questions } = reason.startsWith('blocked:')
      ? questionDetails(comments, stage)
      : { links: escalation?.html_url ? [escalation.html_url] : [], questions: escalation?.body ?? '' };
    const blocker = blockerText(reason, {
      stage, task: ctx.task, issue: target, labels: config.labels, runUrl: ctx.runUrl, limit: config.limit, result, ...details
    });
    const body = buildHandoff({
      stage,
      milestone: milestoneTitle,
      issue: resumeIssue === undefined ? target : resumeIssue,
      pr: stage === 'pr-fix' ? pr?.number : '',
      requestedBy,
      branch: stage === 'implement' ? ctx.branch : '',
      base: stage === 'implement' ? ctx['base-branch'] : '',
      jira: stage === 'business-refinement' ? jiraKey : '',
      label: stage === 'pr-fix' ? escalationLabel : '',
      workflow: config.workflowFor(stage),
      blocker,
      links,
      questions,
      markers: reason.startsWith('blocked:') ? [BLOCKED_MARKER] : reason === 'idle' ? [IDLE_MARKER] : []
    });
    await api.request('POST', `/repos/${repo}/issues/${target}/comments`, { body });
    summary.push(`Handed ${stage} off on #${target} (${reason}).`);
  }

  // A refinement stage that ran again resolves its own open handoffs on the issues it no longer leaves blocked: the one
  // resume of a question several issues share re-runs the stage for all of them, so their other handoffs are stale.
  // A parent handoff drops the sub-issues that are unblocked and closes once none is left. Other stages' handoffs and
  // those of issues still blocked stay open.
  if (result === 'success' && ['business-refinement', 'technical-refinement'].includes(ctx.task)) {
    const blockedState = Object.keys(BLOCKED_STAGE).find((state) => BLOCKED_STAGE[state] === ctx.task);
    const stillBlocked = new Set(issues.filter((issue) => issue.states.has(blockedState)).map((issue) => issue.number));
    const unblocked = new Set(issues.filter((issue) => !stillBlocked.has(issue.number)).map((issue) => issue.number));
    const own = [ctx['bot-login'], ...words(ctx['trusted-bots'])].filter(Boolean).map((login) => login.toLowerCase());
    const editable = (comment) => (own.length > 0 ? own.includes(comment.user?.login?.toLowerCase() ?? '') : comment.user?.type === 'Bot');
    const line = `Resolved: ${ctx.task} ran again${ctx.runUrl ? ` (${ctx.runUrl})` : ''} and this issue is no longer blocked.`;
    // A listed sub-issue outside the loaded issues is dropped only when it is closed, and only in a milestone-wide run.
    const loaded = new Set(issues.map((issue) => issue.number));
    const closedCache = new Map();
    const isClosed = async (number) => {
      if (scopeIssue || loaded.has(number)) return false;
      if (!closedCache.has(number)) {
        try {
          closedCache.set(number, (await api.request('GET', `/repos/${repo}/issues/${number}`)).data?.state === 'closed');
        } catch {
          closedCache.set(number, false);
        }
      }
      return closedCache.get(number);
    };
    for (const issue of issues) {
      const comments = await api.paginate(`/repos/${repo}/issues/${issue.number}/comments`);
      for (const comment of comments) {
        const fields = parseResumeMarker(comment.body);
        if (!fields || fields.stage !== ctx.task || !editable(comment) || !isOpenHandoff(comment.body)) continue;
        // Only handoffs posted because issues were blocked: a failed run, a loop, or a dispatch problem stays open.
        if (!(comment.body ?? '').includes(BLOCKED_MARKER)) continue;
        try {
          // Resumes edit a parent's list in parallel: decide from the comment as it is now (best effort, GitHub has no
          // conditional edit).
          const fresh = (await api.request('GET', `/repos/${repo}/issues/comments/${comment.id}`)).data?.body ?? '';
          if (!isOpenHandoff(fresh)) continue;
          const listed = parseIssueList(parseResumeMarker(fresh)?.issues);
          const rest = [];
          const closed = [];
          for (const number of listed) {
            if (unblocked.has(number)) continue;
            if (await isClosed(number)) closed.push(number);
            else rest.push(number);
          }
          let body;
          if (rest.length === 0 && !stillBlocked.has(issue.number)) {
            body = setHandoffState(fresh, 'resolved', line);
            summary.push(`Resolved the open ${ctx.task} handoff on #${issue.number}: no longer blocked.`);
          } else if (rest.length < listed.length) {
            body = setHandoffIssues(fresh, rest);
            const dropped = listed.filter((number) => !rest.includes(number) && !closed.includes(number));
            const reasons = [dropped.length > 0 && `${issueRefs(dropped)} no longer blocked`, closed.length > 0 && `${issueRefs(closed)} closed`].filter(Boolean);
            summary.push(`Dropped sub-issues from the open ${ctx.task} handoff on #${issue.number}: ${reasons.join('; ')}.`);
          } else {
            continue;
          }
          await api.request('PATCH', `/repos/${repo}/issues/comments/${comment.id}`, { body });
        } catch (error) {
          log.warning(`Could not resolve the ${ctx.task} handoff ${comment.html_url ?? comment.id}: ${error.message}`);
        }
      }
    }
  }

  // An orchestrate run that is not idle any more resolves the open idle handoff of the milestone, so a later idle or
  // failed run is not swallowed by the dedupe of open handoffs.
  if (result === 'success' && ctx.task === 'orchestrate' && milestone && !decision.handoffs.some((item) => item.reason === 'idle')) {
    try {
      const tracking = await existingTrackingIssue();
      const own = [ctx['bot-login'], ...words(ctx['trusted-bots'])].filter(Boolean).map((login) => login.toLowerCase());
      const editable = (comment) => (own.length > 0 ? own.includes(comment.user?.login?.toLowerCase() ?? '') : comment.user?.type === 'Bot');
      const comments = tracking ? await api.paginate(`/repos/${repo}/issues/${tracking}/comments`) : [];
      for (const comment of comments) {
        if (!editable(comment) || !isOpenHandoff(comment.body) || !(comment.body ?? '').includes(IDLE_MARKER)) continue;
        const line = `Resolved: orchestrate ran again${ctx.runUrl ? ` (${ctx.runUrl})` : ''} and is no longer idle.`;
        await api.request('PATCH', `/repos/${repo}/issues/comments/${comment.id}`, { body: setHandoffState(comment.body, 'resolved', line) });
        summary.push(`Resolved the idle orchestrate handoff on #${tracking}.`);
      }
    } catch (error) {
      log.warning(`Could not resolve the idle orchestrate handoff: ${error.message}`);
    }
  }

  // Blocked sub-issues are handed off together on their parent, where their questions are; the others on their own.
  const groups = new Map();
  for (const item of decision.handoffs) {
    const parent = item.reason.startsWith('blocked:') && item.issue ? await parentIssue(api, repo, item.issue, log) : null;
    if (!parent) {
      // Milestone-wide stages resume the whole milestone unless this run was scoped to one issue.
      const resumeIssue = ['failed', 'idle'].includes(item.reason) && !scopeIssue ? '' : undefined;
      await handOff({ ...item, resumeIssue });
      continue;
    }
    const key = `${parent} ${item.stage}`;
    if (!groups.has(key)) groups.set(key, { parent, stage: item.stage, reason: item.reason, issues: [] });
    groups.get(key).issues.push(item.issue);
  }
  for (const group of groups.values()) await handOffParent(group);
  for (const { issue, on } of decision.held ?? []) summary.push(`Held #${issue}: it depends on blocked #${on}.`);

  if (decision.dispatch) {
    const { stage } = decision.dispatch;
    const firstIssue = decision.dispatch.issues[0] ?? issues[0]?.number ?? null;
    // A run scoped to one issue keeps the scope unless the next stage is for its sub-issues: then it covers the milestone,
    // since the stage callers take one issue or a whole milestone.
    const scoped = scopeIssue && decision.dispatch.issues.every((item) => item === scopeIssue.number) ? String(scopeIssue.number) : '';
    if (ctx.chain === 'false') {
      summary.push(`Chaining is off; ${stage} was not dispatched.`);
    } else if (!milestone) {
      summary.push(`No milestone found; ${stage} was not dispatched.`);
    } else if (PAUSED_STAGES.includes(stage) && parsePause(milestone.description)) {
      summary.push(pausedLine(milestone, `${stage} was not dispatched`));
    } else {
      const counts = parseDispatchCounts(milestone.description);
      const count = counts[stage] ?? 0;
      const sendBack = isSendBack(ctx.task, stage);
      const sendBacks = counts[SEND_BACKS] ?? 0;
      if (sendBack && sendBacks >= config.sendBackLimit) {
        await handOff({ issue: firstIssue, stage, reason: 'send-back', resumeIssue: scoped, count: sendBacks, limit: config.sendBackLimit });
      } else if (count >= config.limit) {
        await handOff({ issue: firstIssue, stage, reason: 'loop', resumeIssue: scoped, count });
      } else {
        const workflow = config.workflows[stage];
        const inputs = dispatchInputs(stage, {
          milestone: milestone.title,
          issue: scoped,
          jira_key: jiraKey,
          requested_by: requestedBy
        });
        try {
          const dispatched = await dispatchWorkflow(api, repo, workflow, ref, inputs, log);
          counts[stage] = count + 1;
          if (sendBack) counts[SEND_BACKS] = sendBacks + 1;
          await setMilestoneDescription(api, repo, milestone, upsertDispatchCounts(milestone.description, counts));
          summary.push(`Dispatched ${workflow} (${stage}) with ${JSON.stringify(dispatched.inputs)}${dispatched.url ? `: ${dispatched.url}` : ''}.`);
        } catch (error) {
          log.warning(`Could not dispatch ${workflow}: ${error.message}`);
          await handOff({ issue: firstIssue, stage, reason: 'dispatch-failed', resumeIssue: scoped, error: error.message, failedStage: workflow });
        }
      }
    }
  }

  // No task PR merge follows an already delivered issue, so orchestrate-on-merge never fires: dispatch orchestrate here.
  // Once per implement run (a marker on the issue names the run, so a re-run of this job does not dispatch again), and
  // outside the per-milestone counters: each dispatch follows an issue that just closed, so it cannot loop.
  if (decision.delivered) {
    const issueNumber = decision.delivered;
    const marker = ctx.runId ? `<!-- ai-delivery delivered run=${ctx.runId} -->` : '';
    const comments = marker ? await api.paginate(`/repos/${repo}/issues/${issueNumber}/comments`) : [];
    const workflow = config.workflows.orchestrate;
    if (ctx.chain === 'false') {
      summary.push(`Chaining is off; orchestrate was not dispatched after #${issueNumber}.`);
    } else if (!milestone) {
      summary.push(`No milestone found; orchestrate was not dispatched after #${issueNumber}.`);
    } else if (parsePause(milestone.description)) {
      summary.push(pausedLine(milestone, `orchestrate was not dispatched after #${issueNumber}`));
    } else if (marker && comments.some((comment) => (comment.body ?? '').includes(marker))) {
      summary.push(`Orchestrate was already dispatched after #${issueNumber} for this run.`);
    } else {
      await api.request('POST', `/repos/${repo}/issues/${issueNumber}/comments`, {
        body: [
          ...(marker ? [marker] : []),
          `The implement run${ctx.runUrl ? ` (${ctx.runUrl})` : ''} found this issue already delivered and opened no pull request, so it is \`${config.labels.done}\` and closed. Orchestrate is dispatched for milestone \`${milestone.title}\` to start the issues that wait on it.`
        ].join('\n')
      });
      const inputs = dispatchInputs('orchestrate', { milestone: milestone.title, requested_by: requestedBy });
      try {
        const dispatched = await dispatchWorkflow(api, repo, workflow, ref, inputs, log);
        summary.push(`Dispatched ${workflow} (orchestrate) with ${JSON.stringify(dispatched.inputs)}${dispatched.url ? `: ${dispatched.url}` : ''}.`);
      } catch (error) {
        log.warning(`Could not dispatch ${workflow}: ${error.message}`);
        await handOff({ issue: issueNumber, stage: 'orchestrate', reason: 'dispatch-failed', resumeIssue: '', error: error.message, failedStage: workflow });
      }
    }
  }

  if (summary.length === 0) summary.push(`Nothing to do after ${ctx.task} (${result}).`);
  return summary;
}

async function branchExists(api, repo, branch) {
  try {
    await api.request('GET', `/repos/${repo}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`);
    return true;
  } catch (error) {
    if (error.status === 404) return false;
    throw error;
  }
}

// Task mode: the orchestrate agent's token cannot dispatch, so the agent wrote the implement runs it wants to a request
// file (schema in dispatch-requests.mjs). This job never runs the agent: it checks every request with the rules below
// and dispatches only those that pass, within the parallel limit and the per-issue loop guard. A rejected request is
// reported without its values, and the issue it started (an open `in-progress` issue of this milestone) goes back to
// `ready`, as after a failed dispatch. Returns the summary and whether anything was rejected or failed.
export async function dispatchRequests(ctx, api, log, { readFile = (path) => readFileSync(path, 'utf8') } = {}) {
  const { repo } = ctx;
  if (ctx.task !== 'orchestrate') throw new Error("The dispatch-requests command only takes the 'orchestrate' task.");
  const summary = ['Dispatch requests of orchestrate (task mode):'];
  const done = (failed = false) => ({ summary, failed });
  if ((ctx.result || 'success') !== 'success') {
    summary.push('The orchestrate run did not succeed; no requested run was dispatched.');
    return done();
  }
  if (!ctx['request-file']) {
    summary.push('No request file; nothing to dispatch.');
    return done();
  }
  const config = settings(ctx);
  const { data: repository } = await api.request('GET', `/repos/${repo}`);
  const ref = repository.default_branch;
  const profilePath = ctx.profile || 'docs/ai/delivery.md';
  let profile = '';
  try {
    const { data } = await api.request('GET', `/repos/${repo}/contents/${profilePath.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`);
    profile = Buffer.from(data?.content ?? '', 'base64').toString('utf8');
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  const rules = requestRules({ implementWorkflow: ctx['implement-workflow'], maxParallel: ctx['max-parallel'], profile, defaultBranch: ref });
  if (rules.errors.length > 0) throw new Error(rules.errors.join('\n'));
  const milestone = await findMilestone(api, repo, ctx.milestone);
  if (!milestone) {
    summary.push('No milestone found; no requested run was dispatched.');
    return done(true);
  }

  let text = null;
  try {
    text = readFile(ctx['request-file']);
  } catch {
    text = null;
  }
  const parsed = parseRequests(text);
  if (parsed.error) {
    summary.push(`Rejected the request file: ${parsed.error}. Nothing was dispatched.`);
    return done(true);
  }
  if (parsed.entries.length === 0) {
    summary.push('The request file lists no run; nothing to dispatch.');
    return done();
  }
  const requestId = isRequestId(ctx['request-id']) ? ctx['request-id'] : ctx.runId;
  if (requestId && handledRequests(milestone.description) === requestId) {
    summary.push(`The requests of this run (${shown(requestId)}) were already handled; nothing was dispatched again.`);
    return done();
  }

  const open = (await api.paginate(`/repos/${repo}/issues?milestone=${milestone.number}&state=open`)).filter((issue) => !issue.pull_request);
  const byNumber = new Map(open.map((issue) => [issue.number, issue]));
  const inProgress = (issue) => (issue.labels ?? []).some((item) => (typeof item === 'string' ? item : item.name) === config.labels['in-progress']);
  const counts = parseDispatchCounts(milestone.description);
  const rejected = [];
  const loops = [];
  const candidates = [];
  const seen = new Set();
  let base = null;
  for (const entry of parsed.entries) {
    if (entry.error) {
      rejected.push({ index: entry.index, reason: entry.error, release: null });
      continue;
    }
    const { inputs } = entry.request;
    const issue = /^[1-9][0-9]*$/.test(inputs.issue) ? byNumber.get(Number(inputs.issue)) : undefined;
    // Only an issue of this milestone that the agent moved to in-progress goes back to ready on a rejection.
    const release = issue && inProgress(issue) && !seen.has(issue.number) ? issue.number : null;
    const reject = (reason, back = release) => rejected.push({ index: entry.index, reason, release: back });
    const reason = checkRequest(entry.request, rules);
    if (reason) {
      reject(reason);
      continue;
    }
    if (!issue) {
      reject(`#${inputs.issue} is not an open issue of this milestone`);
      continue;
    }
    if (seen.has(issue.number)) {
      reject(`#${issue.number} is already requested above`, null);
      continue;
    }
    if (!inProgress(issue)) {
      reject(`#${issue.number} is not labeled ${shown(config.labels['in-progress'])}`);
      continue;
    }
    if (base !== null && inputs.base_branch !== base) {
      reject('base_branch differs from the milestone branch of the first request');
      continue;
    }
    base ??= inputs.base_branch;
    let missing = '';
    for (const key of ['base_branch', 'branch']) {
      if (!missing && !(await branchExists(api, repo, inputs[key]))) missing = key;
    }
    if (missing) {
      reject(`${missing} ${shown(inputs[missing])} does not exist`);
      continue;
    }
    const count = counts[issueDispatchKey(issue.number)] ?? 0;
    seen.add(issue.number);
    if (count >= config.limit) {
      loops.push({ index: entry.index, issue: issue.number, inputs, count });
      continue;
    }
    candidates.push({ index: entry.index, issue: issue.number, inputs });
  }

  let accepted = candidates;
  if (parsePause(milestone.description)) {
    summary.push(pausedLine(milestone, 'no requested run was dispatched'));
    for (const item of candidates) rejected.push({ index: item.index, reason: 'the milestone is paused', release: item.issue });
    accepted = [];
  } else {
    // The requested issues are already in-progress: every other in-progress issue holds a slot.
    const requested = new Set(candidates.map((item) => item.issue));
    const running = open.filter((issue) => inProgress(issue) && !requested.has(issue.number)).length;
    const free = Math.max(0, rules.maxParallel - running);
    accepted = candidates.slice(0, free);
    for (const item of candidates.slice(free)) {
      rejected.push({ index: item.index, reason: `over the parallel limit (${rules.maxParallel}, ${running} already running)`, release: item.issue });
    }
  }

  // Claim the file before the first dispatch, so a re-run of this job never dispatches it twice.
  if (requestId) await setMilestoneDescription(api, repo, milestone, upsertHandledRequests(milestone.description, requestId));
  const requestedBy = humanLogin(ctx['requested-by']) || parseRequestedBy(milestone.description);
  let failed = rejected.length > 0 || loops.length > 0;
  const dispatchedIssues = new Set();
  for (const item of accepted) {
    const inputs = dispatchInputs('implement', {
      issue: String(item.issue),
      branch: item.inputs.branch,
      base_branch: item.inputs.base_branch,
      requested_by: requestedBy || item.inputs.requested_by || ''
    });
    try {
      const dispatched = await dispatchWorkflow(api, repo, rules.workflow, ref, inputs, log);
      const key = issueDispatchKey(item.issue);
      counts[key] = (counts[key] ?? 0) + 1;
      dispatchedIssues.add(item.issue);
      summary.push(`Dispatched ${shown(rules.workflow)} for #${item.issue} (${shown(item.inputs.branch)} into ${shown(item.inputs.base_branch)})${dispatched.url ? `: ${dispatched.url}` : ''}.`);
    } catch (error) {
      failed = true;
      rejected.push({ index: item.index, reason: `the dispatch failed (${Number(error.status) || 'error'})`, release: item.issue });
    }
  }
  await setMilestoneDescription(api, repo, milestone, upsertDispatchCounts(milestone.description, counts));

  for (const item of rejected.sort((a, b) => a.index - b.index)) summary.push(`Rejected request ${item.index}: ${item.reason}.`);
  const released = new Set();
  for (const { release } of rejected) {
    if (!release || released.has(release) || dispatchedIssues.has(release)) continue;
    released.add(release);
    try {
      await api.request('DELETE', `/repos/${repo}/issues/${release}/labels/${encodeURIComponent(config.labels['in-progress'])}`);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    await api.request('POST', `/repos/${repo}/issues/${release}/labels`, { labels: [config.labels.ready] });
    summary.push(`Moved #${release} back to ${shown(config.labels.ready)}.`);
  }

  for (const item of loops) {
    const comments = await api.paginate(`/repos/${repo}/issues/${item.issue}/comments`);
    if (hasOpenHandoff(comments, 'implement')) {
      summary.push(`Request ${item.index}: #${item.issue} reached the loop guard and already has an open implement handoff.`);
      continue;
    }
    const body = buildHandoff({
      stage: 'implement',
      milestone: milestone.title,
      issue: item.issue,
      requestedBy,
      branch: item.inputs.branch,
      base: item.inputs.base_branch,
      workflow: rules.workflow,
      blocker: `Orchestrate requested implement for issue #${item.issue} again, after ${item.count} automatic dispatches (limit ${config.limit})${ctx.runUrl ? `: ${ctx.runUrl}` : ''}. Check the issue before resuming.`
    });
    await api.request('POST', `/repos/${repo}/issues/${item.issue}/comments`, { body });
    summary.push(`Request ${item.index}: #${item.issue} reached the loop guard (${item.count} of ${config.limit}); handed implement off on #${item.issue}.`);
  }
  return done(failed);
}

export async function handoff(ctx, api, log = null) {
  const { repo } = ctx;
  if (!STAGES.includes(ctx.task)) throw new Error(`Unsupported stage '${ctx.task}'. Use one of: ${STAGES.join(', ')}.`);
  const config = settings(ctx);
  const target = number(ctx.pr) ?? number(ctx.issue);
  if (!target) throw new Error("The handoff command requires 'pr' or 'issue'.");
  const markers = lines(ctx.marker);
  for (const marker of markers) {
    if (!/^<!-- [A-Za-z0-9 =_.:/-]+ -->$/.test(marker)) throw new Error(`'marker' lines must be HTML comments, got '${marker}'.`);
  }
  const headMarker = ctx['head-marker'];
  if (headMarker && !/^[a-z][a-z0-9 -]*$/.test(headMarker)) throw new Error(`'head-marker' must be lowercase words, got '${headMarker}'.`);
  if (headMarker && !number(ctx.pr)) throw new Error("'head-marker' requires 'pr'.");
  let { milestone } = ctx;
  let requestedBy = humanLogin(ctx['requested-by']);
  if (number(ctx.pr)) {
    const context = await pullRequestContext(api, repo, ctx.pr, log);
    milestone ||= context.milestone;
    requestedBy ||= context.requestedBy;
    if (headMarker) {
      if (context.pr.state !== 'open') return [`#${target} is not open; nothing to hand off.`];
      markers.push(`<!-- ${headMarker} head=${context.pr.head.sha} -->`);
    }
  }
  const comments = await api.paginate(`/repos/${repo}/issues/${target}/comments`);
  // An open handoff of the stage with the same markers is this one again. One with other markers (for example an
  // earlier failed pass when the escalation comes) is superseded, so the new blocker and its markers are posted.
  const open = comments.filter((comment) => comment.user?.type === 'Bot'
    && isOpenHandoff(comment.body)
    && parseResumeMarker(comment.body)?.stage === ctx.task);
  const same = (comment) => markers.every((marker) => comment.body?.includes(marker));
  if (!headMarker && open.some(same)) return [`#${target} already has an open ${ctx.task} handoff.`];
  // With `head-marker`, the same failure on the same commit has one comment, whatever its state: it is written again
  // with the newest run and opened again.
  const previous = headMarker ? comments.filter((comment) => comment.user?.type === 'Bot' && parseResumeMarker(comment.body) && same(comment)).at(-1) : null;
  const summary = [];
  for (const comment of open.filter((item) => item.id !== previous?.id)) {
    await api.request('PATCH', `/repos/${repo}/issues/comments/${comment.id}`, {
      body: setHandoffState(comment.body, 'superseded', previous ? 'Superseded by an updated handoff above.' : 'Superseded by a newer handoff below.')
    });
    summary.push(`Superseded the open ${ctx.task} handoff ${comment.html_url ?? comment.id}.`);
  }
  const body = buildHandoff({
    stage: ctx.task,
    milestone,
    issue: ctx.issue,
    pr: ctx.pr,
    requestedBy,
    branch: ctx.branch,
    base: ctx['base-branch'],
    label: ctx['escalation-label'],
    workflow: config.workflowFor(ctx.task),
    blocker: ctx.blocker || `The ${ctx.task} stage needs a human.`,
    links: ctx.runUrl ? [ctx.runUrl] : [],
    markers,
    nameStage: Boolean(headMarker)
  });
  if (previous) {
    await api.request('PATCH', `/repos/${repo}/issues/comments/${previous.id}`, { body });
    return [...summary, `Updated the ${ctx.task} handoff ${previous.html_url ?? previous.id} on #${target}.`];
  }
  await api.request('POST', `/repos/${repo}/issues/${target}/comments`, { body });
  return [...summary, `Handed ${ctx.task} off on #${target}${requestedBy ? ` to @${requestedBy}` : ''}.`];
}

const REQUIRED = {
  'business-refinement': [['milestone', 'jira']],
  'technical-refinement': [['milestone', 'issue']],
  'readiness-review': [['milestone', 'issue']],
  orchestrate: [['milestone']],
  implement: [['issue'], ['branch']],
  'pr-fix': [['pr']],
  'merge-decision': [['pr']],
  'issue-intake': [],
  'issue-resolve': [['issue']],
  'dependency-update': [],
  'code-review': [['pr']],
  qa: [['pr']]
};

// Decides from the issue_comment event alone whether it is an `/ai-resume` command written by a person.
export function parseResumeEvent(event) {
  const skip = (reason) => ({ skip: reason });
  const comment = event?.comment;
  if (event?.action !== 'created' || !comment) return skip('not a new comment');
  const command = parseResumeCommand(comment.body);
  if (!command) return skip('not an /ai-resume command');
  const sender = comment.user?.login ?? '';
  if (comment.user?.type === 'Bot' || !humanLogin(sender)) return skip(`written by ${sender || 'unknown'}, not a person`);
  const number = event.issue?.number;
  if (!number) return skip('no issue or pull request');
  return {
    ...command,
    sender,
    commentId: comment.id,
    number,
    isPullRequest: Boolean(event.issue.pull_request),
    labels: (event.issue.labels ?? []).map((label) => (typeof label === 'string' ? label : label?.name)).filter(Boolean),
    milestone: event.issue.milestone?.title ?? '',
    defaultBranch: event.repository?.default_branch ?? ''
  };
}

export function checkFields(fields) {
  const errors = [];
  if (!STAGES.includes(fields.stage)) errors.push(`unknown stage '${fields.stage}'`);
  for (const name of ['issue', 'pr']) if (fields[name] && !number(fields[name])) errors.push(`invalid ${name} '${fields[name]}'`);
  for (const name of ['branch', 'base']) if (fields[name] && !isGitBranch(fields[name])) errors.push(`invalid ${name} '${fields[name]}'`);
  if (fields.workflow && !isWorkflowFile(fields.workflow)) errors.push(`invalid workflow '${fields.workflow}'`);
  if (fields.jira && !/^[A-Z][A-Z0-9_]*-[0-9]+$/.test(fields.jira)) errors.push(`invalid jira key '${fields.jira}'`);
  if (fields.label && !/^[^\r\n,]{1,50}$/.test(fields.label)) errors.push(`invalid label '${fields.label}'`);
  if (fields.issues && !/^[1-9][0-9]*(?:,[1-9][0-9]*)*$/.test(fields.issues)) errors.push(`invalid issues '${fields.issues}'`);
  if (/[\r\n]/.test(fields.milestone ?? '')) errors.push('invalid milestone');
  for (const group of REQUIRED[fields.stage] ?? []) {
    if (!group.some((name) => fields[name])) errors.push(`${fields.stage} needs ${group.join(' or ')}`);
  }
  return errors;
}

// The handoff a command resumes: the newest open one (of the named stage), else, for a named stage, the newest one
// of that stage for its values. Only comments of the trusted bots count.
export function findHandoff(comments, botLogins, stage) {
  const trusted = new Set(botLogins.map((login) => login.toLowerCase()));
  const handoffs = comments
    .filter((comment) => trusted.has(comment.user?.login?.toLowerCase() ?? '') && parseResumeMarker(comment.body))
    .filter((comment) => !stage || parseResumeMarker(comment.body).stage === stage);
  const open = handoffs.filter((comment) => isOpenHandoff(comment.body)).at(-1);
  if (open) return { comment: open, open: true };
  const last = stage ? handoffs.at(-1) : null;
  return last ? { comment: last, open: false } : null;
}

const STAGE_LIST = STAGES.map((stage) => `\`${stage}\``).join(', ');

export async function resume(ctx, api, log, event) {
  const { repo } = ctx;
  const config = settings(ctx);
  const botLogins = [ctx['bot-login'], ...words(ctx['trusted-bots'])].filter(Boolean);
  const parsed = parseResumeEvent(event);
  if (parsed.skip) return [`Skipped: ${parsed.skip}.`];
  const { sender, commentId, instructions } = parsed;
  let { stage: named } = parsed;
  const target = parsed.number;

  const react = async (content) => {
    try {
      await api.request('POST', `/repos/${repo}/issues/comments/${commentId}/reactions`, { content });
    } catch (error) {
      log.warning(`Could not react with ${content}: ${error.message}`);
    }
  };
  const reply = async (text) => {
    await api.request('POST', `/repos/${repo}/issues/${target}/comments`, { body: `@${sender} ${text}\n` });
  };
  const reject = async (text) => {
    await reply(text);
    return [`Rejected: ${text}`];
  };

  await react('eyes');
  if (parsed.unknownStage) return reject(`\`${parsed.unknownStage}\` is not a stage. Use one of ${STAGE_LIST}.`);
  const { data: permission } = await api.request('GET', `/repos/${repo}/collaborators/${encodeURIComponent(sender)}/permission`);
  const role = permission?.role_name ?? permission?.permission ?? 'none';
  if (!['admin', 'maintain', 'write'].includes(role) && !['admin', 'write'].includes(permission?.permission)) {
    return reject(`resuming needs write, maintain, or admin permission; you have ${role}.`);
  }

  const comments = await api.paginate(`/repos/${repo}/issues/${target}/comments`);
  let found = findHandoff(comments, botLogins, named);
  // A sub-issue without an open handoff of its own resumes from its parent's handoff that lists it, scoped to itself.
  let parent = null;
  if (!found?.open && !parsed.isPullRequest) {
    const parentNumber = await parentIssue(api, repo, target, log);
    if (parentNumber) {
      const parentComments = (await api.paginate(`/repos/${repo}/issues/${parentNumber}/comments`))
        .filter((comment) => parseIssueList(parseResumeMarker(comment.body)?.issues).includes(Number(target)));
      const listed = findHandoff(parentComments, botLogins, named);
      if (listed?.open) {
        found = listed;
        parent = parentNumber;
      }
    }
  }
  // No handoff and no stage named: an issue still labeled for a stage (a refinement it was sent back to, a blocked status,
  // or a `resume-label-stages` label) resumes that stage; anything ambiguous asks for the stage as before.
  let inferred = null;
  if (!found && !named && !parsed.isPullRequest) {
    inferred = inferStage(parsed.labels, config.labels, config.labelStages);
    if (inferred) named = inferred.stage;
  }
  if (!found && !named) {
    return reject(`there is no open handoff to resume here. Name the stage to run it anyway: \`/ai-resume <stage>\` with one of ${STAGE_LIST}.`);
  }
  const fields = found
    ? parseResumeMarker(found.comment.body)
    : {
      stage: named,
      milestone: parsed.milestone,
      issue: parsed.isPullRequest ? '' : String(target),
      pr: parsed.isPullRequest ? String(target) : '',
      'requested-by': '',
      branch: '',
      base: '',
      jira: '',
      label: named === 'pr-fix' ? ctx['escalation-label'] : '',
      workflow: ''
    };
  if (fields['requested-by'] && !humanLogin(fields['requested-by'])) fields['requested-by'] = '';
  // A handoff keeps the milestone title it was written with: after a milestone is renamed or renumbered it names another
  // milestone. The issue or pull request being resumed is in the right one now.
  const summary = [];
  if (found && parsed.milestone && fields.milestone && fields.milestone !== parsed.milestone) {
    summary.push(`The handoff names milestone ${fields.milestone}, but #${target} is in ${parsed.milestone} now: resuming in ${parsed.milestone}.`);
    fields.milestone = parsed.milestone;
  }
  // A parent handoff resumes its stage for the whole milestone and names the sub-issues; from a sub-issue, only that one.
  const blocked = parseIssueList(fields.issues);
  let scopedInstructions = instructions;
  if (parent) {
    fields.issue = String(target);
  } else if (blocked.length > 0) {
    fields.issue = '';
    scopedInstructions = [instructions, `Resume the blocked sub-issues ${issueRefs(blocked)} of #${target}: their questions are answered on #${target}.`].filter(Boolean).join('\n');
  }
  const errors = checkFields(fields);
  if (errors.length > 0) return reject(`cannot resume ${fields.stage || 'this stage'}: ${errors.join('; ')}.`);
  if (PAUSED_STAGES.includes(fields.stage) && (fields.milestone || number(fields.issue))) {
    // An issue-scoped resume has no milestone field: the stage's pause check reads the issue's milestone, so does this.
    const title = fields.milestone
      || (await api.request('GET', `/repos/${repo}/issues/${fields.issue}`)).data?.milestone?.title;
    const milestone = await findMilestone(api, repo, title);
    if (parsePause(milestone?.description)) {
      return reject(`${pausedLine(milestone, `${fields.stage} does not start while it is paused`)} Resume the milestone first (remove the \`<!-- ai-delivery paused ... -->\` line from its description), then reply \`/ai-resume\` again.`);
    }
  }

  // Mark the handoff resumed before dispatching, so a second command finds it closed.
  // A parent handoff resumed from one of its sub-issues only drops that sub-issue and stays open for the others. Its
  // sub-issues resume in parallel, so the list is read again right before each edit and only this one changes.
  const handoff = found?.open ? found.comment : null;
  let originalBody = handoff?.body ?? '';
  let closes = true;
  const by = parent ? `@${sender} on #${target}` : `@${sender}`;
  const currentBody = async () => (await api.request('GET', `/repos/${repo}/issues/comments/${handoff.id}`)).data?.body ?? '';
  if (handoff && parent) {
    originalBody = await currentBody();
    const listed = parseIssueList(parseResumeMarker(originalBody)?.issues);
    if (!isOpenHandoff(originalBody) || !listed.includes(Number(target))) {
      return reject(`#${target} was already resumed from the handoff on #${parent}.`);
    }
    const rest = listed.filter((item) => item !== Number(target));
    // The parent's own handoff (the parent is blocked too) waits for the parent's questions: only drop the sub-issue.
    closes = rest.length === 0 && Number(parseResumeMarker(originalBody)?.issue) !== parent;
    await api.request('PATCH', `/repos/${repo}/issues/comments/${handoff.id}`, {
      body: closes ? setHandoffState(originalBody, 'resumed', `Resumed by ${by}.`) : setHandoffIssues(originalBody, rest)
    });
  } else if (handoff) {
    await api.request('PATCH', `/repos/${repo}/issues/comments/${handoff.id}`, { body: setHandoffState(originalBody, 'resumed', `Resumed by ${by}.`) });
  }

  if (inferred) {
    summary.push(`Inferred ${named} from the \`${inferred.label}\` label of #${target}.`);
  }
  if (fields.stage === 'pr-fix' && fields.label && fields.pr) {
    try {
      await api.request('DELETE', `/repos/${repo}/issues/${fields.pr}/labels/${encodeURIComponent(fields.label)}`);
      summary.push(`Removed ${fields.label} from #${fields.pr}.`);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  if (fields.milestone) {
    const milestone = await findMilestone(api, repo, fields.milestone);
    if (milestone && Object.keys(parseDispatchCounts(milestone.description)).length > 0) {
      await setMilestoneDescription(api, repo, milestone, upsertDispatchCounts(milestone.description, {}));
      summary.push(`Reset the automatic dispatch counters of ${milestone.title}.`);
    }
  }

  // Before the dispatch, so the merge gate sees it: decide the current head again even when it was decided before. The
  // next decision record is newer than this marker, so each resume allows one decision.
  if (fields.stage === 'merge-decision') {
    await api.request('POST', `/repos/${repo}/issues/${fields.pr}/comments`, {
      body: `${REDECIDE_MARKER}\n@${sender} asked for a new merge decision on the current head.\n`
    });
  }
  // Likewise the fix gate counts rounds only after this marker, so each resume allows max-rounds new passes even when
  // the last round ended without an escalation comment.
  if (fields.stage === 'pr-fix') {
    await api.request('POST', `/repos/${repo}/issues/${fields.pr}/comments`, {
      body: `${FIX_RESUMED_MARKER}\n@${sender} resumed PR Fix; the fix rounds start again.\n`
    });
  }
  const ref = parsed.defaultBranch || (await api.request('GET', `/repos/${repo}`)).data.default_branch;
  // Only the resume App's own handoff may name the workflow to dispatch (a caller with renamed stage files). A handoff
  // of another trusted bot, such as an App that runs an AI review on the pull request, resumes its stage's configured
  // workflow, so text it was led to write can never pick what the resume token dispatches.
  const ownHandoff = found && found.comment.user?.login?.toLowerCase() === String(ctx['bot-login'] ?? '').toLowerCase();
  const workflow = (ownHandoff && fields.workflow) || config.workflows[fields.stage];
  const inputs = dispatchInputs(fields.stage, resumeValues(fields, fields['requested-by'] || sender, scopedInstructions));
  try {
    const dispatched = await dispatchWorkflow(api, repo, workflow, ref, inputs, log);
    const link = dispatched.url || `${ctx.serverUrl}/${repo}/actions/workflows/${workflow}`;
    // After the dispatch: when it fails, the label that names the stage stays, so a retry still finds it.
    for (const label of inferred?.remove ?? []) {
      try {
        await api.request('DELETE', `/repos/${repo}/issues/${target}/labels/${encodeURIComponent(label)}`);
        summary.push(`Removed ${label} from #${target}.`);
      } catch (error) {
        // The workflow is already running: a failed removal is reported, never turned into "could not dispatch".
        if (error.status !== 404) summary.push(`Could not remove ${label} from #${target}: ${error.message}`);
      }
    }
    if (handoff && closes) {
      await api.request('PATCH', `/repos/${repo}/issues/comments/${handoff.id}`, { body: setHandoffState(originalBody, 'resumed', `Resumed by ${by} -> ${link}`) });
    }
    await react('rocket');
    const notes = [inferred && `stage inferred from the \`${inferred.label}\` label`, summary.find((line) => line.startsWith('The handoff names milestone')) && `milestone ${fields.milestone}, where #${target} is`].filter(Boolean);
    await reply(`resumed **${fields.stage}** -> ${link}${NEXT_STEP[fields.stage] ? ` (then ${NEXT_STEP[fields.stage]})` : ''}${notes.length > 0 ? `; ${notes.join('; ')}` : ''}.`);
    summary.push(`Dispatched ${workflow} (${fields.stage}) with ${JSON.stringify(dispatched.inputs)} for @${sender}.`);
    return summary;
  } catch (error) {
    if (handoff && parent && !closes) {
      // Put only this sub-issue back, keeping what its siblings changed meanwhile, and reopen the handoff when the
      // parent or the last sibling closed it in the meantime, so the sub-issue stays resumable.
      const now = await currentBody();
      const listed = parseIssueList(parseResumeMarker(now)?.issues);
      const restored = setHandoffIssues(now, [...listed, Number(target)]);
      await api.request('PATCH', `/repos/${repo}/issues/comments/${handoff.id}`, { body: isOpenHandoff(now) ? restored : setHandoffState(restored, 'open') });
    } else if (handoff) {
      await api.request('PATCH', `/repos/${repo}/issues/comments/${handoff.id}`, { body: originalBody });
    }
    await reply(`could not dispatch ${workflow} (${error.status ?? 'error'}); the handoff is still open. Reply \`/ai-resume\` again to retry.`);
    throw error;
  }
}

export async function requestReview(ctx, api, log = null) {
  const { repo } = ctx;
  if (!number(ctx.pr)) throw new Error("The request-review command requires 'pr'.");
  const { pr, requestedBy, source } = await pullRequestContext(api, repo, ctx.pr, log);
  // A fallback that is the pull request's author cannot approve it: never ask them.
  const fallbackIsAuthor = source !== 'marker' && requestedBy.toLowerCase() === String(pr.user?.login ?? '').toLowerCase();
  const login = humanLogin(ctx['requested-by']) || (fallbackIsAuthor ? '' : requestedBy);
  if (!login) return [`No requester found for PR #${ctx.pr}; nobody was asked to review.`];
  const comments = await api.paginate(`/repos/${repo}/issues/${ctx.pr}/comments`);
  const asked = comments.filter((comment) => comment.user?.type === 'Bot' && comment.body?.includes('<!-- merge-decision review-requested'));
  // One mention per pull request, unless a person approved after it and a later commit made that approval stale (fix
  // passes keep pushing while an approval label waits for a sign-off): then the pull request would wait silently.
  let stale = false;
  if (asked.length > 0) {
    const since = Date.parse(asked.at(-1).created_at ?? '');
    const reviews = await api.paginate(`/repos/${repo}/pulls/${ctx.pr}/reviews`);
    stale = !Number.isNaN(since) && reviews.some((review) => review.state === 'APPROVED'
      && review.user?.type === 'User' && !/\[bot\]$/i.test(review.user.login ?? '')
      && review.commit_id && review.commit_id !== pr.head?.sha
      && Date.parse(review.submitted_at ?? '') > since);
    if (!stale) return [`@${login} was already asked to review PR #${ctx.pr}.`];
  }
  const summary = [];
  if (pr.user?.login?.toLowerCase() !== login.toLowerCase()) {
    try {
      await api.request('POST', `/repos/${repo}/pulls/${ctx.pr}/requested_reviewers`, { reviewers: [login] });
      summary.push(`Requested a review from @${login}.`);
    } catch (error) {
      summary.push(`Could not request a review from @${login}: ${error.message}`);
    }
  }
  const required = number(ctx['required-approvals']) ?? 1;
  const body = [
    `<!-- merge-decision review-requested=${login} -->`,
    ctx.blocker
      ? `@${login} ${stale ? 'your approval is on an older commit: ' : ''}${ctx.blocker.replace(/\s+/g, ' ')} The approval dispatches the merge decision again.`
      : `@${login} ${stale ? 'your approval is on an older commit: ' : ''}this pull request into \`${pr.base.ref}\` needs ${required} human approval${required === 1 ? '' : 's'} on its latest commit before the merge decision can run. Approve it to continue: the approval dispatches the merge decision again.`
  ].join('\n');
  await api.request('POST', `/repos/${repo}/issues/${ctx.pr}/comments`, { body: `${body}\n` });
  summary.push(`Mentioned @${login} on PR #${ctx.pr}.`);
  return summary;
}

// Whether a stage run should skip its milestone: only the stages that start new work (PAUSED_STAGES) honor the pause
// marker. Fails open: a GitHub error is retried once, then the run goes on with a warning.
export async function pauseCheck(ctx, api, log) {
  const { repo } = ctx;
  if (!PAUSED_STAGES.includes(ctx.task)) return { paused: false, milestone: '', summary: [`${ctx.task || 'This task'} does not honor the milestone pause.`] };
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const scopeIssue = number(ctx.issue) ? (await api.request('GET', `/repos/${repo}/issues/${ctx.issue}`)).data : null;
      const title = ctx.milestone || scopeIssue?.milestone?.title || milestoneFromKey(jiraKeyOf(ctx.source), ctx['milestone-template']);
      const milestone = await findMilestone(api, repo, title);
      if (!milestone) return { paused: false, milestone: title ?? '', summary: [`No milestone found${title ? ` for ${title}` : ''}; ${ctx.task} runs.`] };
      if (!parsePause(milestone.description)) return { paused: false, milestone: milestone.title, summary: [`Milestone ${milestone.title} is not paused; ${ctx.task} runs.`] };
      const pause = parsePause(milestone.description);
      return {
        paused: true,
        milestone: milestone.title,
        summary: [pausedLine(milestone, `${ctx.task} is skipped`) + (pause.reason ? ` Reason: ${pause.reason}` : '')]
      };
    } catch (error) {
      lastError = error;
    }
  }
  log.warning(`Could not check whether the milestone is paused (${lastError.message}); ${ctx.task} runs.`);
  return { paused: false, milestone: ctx.milestone, summary: [`Pause check failed; ${ctx.task} runs.`] };
}

export const log = {
  info: (message) => console.log(message),
  notice: (message) => console.log(`::notice::${message}`),
  warning: (message) => console.log(`::warning::${message.replace(/\r?\n/g, ' ')}`)
};

export async function main(env = process.env, api = null) {
  const ctx = readContext(env);
  const client = api ?? createClient({ token: env.GITHUB_TOKEN ?? '', apiUrl: env.GITHUB_API_URL || undefined, graphqlUrl: env.GITHUB_GRAPHQL_URL || '' });
  let summary;
  if (ctx.command === 'follow-up') summary = await followUp(ctx, client, log);
  else if (ctx.command === 'handoff') summary = await handoff(ctx, client, log);
  else if (ctx.command === 'request-review') summary = await requestReview(ctx, client, log);
  else if (ctx.command === 'pause-check') {
    const result = await pauseCheck(ctx, client, log);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `paused=${result.paused}\nmilestone=${result.milestone.replace(/[\r\n]/g, ' ')}\n`);
    if (result.paused) log.notice(result.summary[0]);
    summary = result.summary;
  }
  else if (ctx.command === 'resume') {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    summary = await resume(ctx, client, log, event);
  } else if (ctx.command === 'dispatch-requests') {
    const result = await dispatchRequests(ctx, client, log);
    for (const line of result.summary) log.info(line);
    writeSummary(env, result.summary.join('\n\n'));
    if (result.failed) throw new Error('Some dispatch requests were rejected or could not be dispatched; see the job summary.');
    return result.summary;
  } else {
    throw new Error(`Unsupported command '${ctx.command}'. Use follow-up, handoff, resume, request-review, pause-check, or dispatch-requests.`);
  }
  for (const line of summary) log.info(line);
  writeSummary(env, summary.join('\n\n'));
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.log(`::error::${String(error.message).replace(/\r?\n/g, '%0A')}`);
    process.exitCode = 1;
  });
}
