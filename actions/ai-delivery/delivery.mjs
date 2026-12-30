// Pure helpers of the AI delivery flow: stages, markers, handoff comments, and the chaining decision.

export const STAGES = ['business-refinement', 'technical-refinement', 'readiness-review', 'orchestrate', 'implement', 'pr-fix', 'merge-decision', 'issue-intake', 'issue-resolve', 'dependency-update', 'code-review', 'qa'];

export const DEFAULT_STAGE_WORKFLOWS = {
  'business-refinement': 'ai-business-refinement.yml',
  'technical-refinement': 'ai-technical-refinement.yml',
  'readiness-review': 'ai-readiness-review.yml',
  orchestrate: 'ai-orchestrate.yml',
  implement: 'ai-implement.yml',
  'pr-fix': 'pr-fix.yml',
  'merge-decision': 'merge-decision.yml',
  'issue-intake': 'ai-issue-intake.yml',
  'issue-resolve': 'ai-issue-resolve.yml',
  'dependency-update': 'ai-dependency-update.yml',
  'code-review': 'code-review.yml',
  qa: 'qa.yml'
};

// What the flow does on its own once the stage is resumed.
export const NEXT_STEP = {
  'business-refinement': 'technical-refinement',
  'technical-refinement': 'readiness-review',
  'readiness-review': 'orchestrate',
  orchestrate: 'implement',
  implement: 'pull request review and merge decision',
  'pr-fix': 'merge decision',
  'merge-decision': 'merge or hold on the current head',
  'issue-intake': 'issue-resolve for each issue it labels',
  'issue-resolve': 'pull request review and merge decision',
  'dependency-update': 'pull request review and merge decision',
  'code-review': 'quality join with QA',
  qa: 'quality join with the code review'
};

// workflow_dispatch inputs each stage caller declares. Only these are sent.
// `instructions` is only sent by a resume; chained dispatches never set it.
export const STAGE_INPUTS = {
  'business-refinement': ['milestone', 'jira_key', 'requested_by', 'instructions'],
  'technical-refinement': ['milestone', 'issue', 'requested_by', 'instructions'],
  'readiness-review': ['milestone', 'issue', 'requested_by', 'instructions'],
  orchestrate: ['milestone', 'requested_by', 'instructions'],
  implement: ['issue', 'branch', 'base_branch', 'requested_by', 'instructions'],
  'pr-fix': ['pr_number', 'instructions'],
  'merge-decision': ['pr_number', 'instructions'],
  'issue-intake': ['requested_by', 'instructions'],
  'issue-resolve': ['issue', 'requested_by', 'instructions'],
  'dependency-update': ['requested_by', 'instructions'],
  'code-review': ['pr_number', 'instructions'],
  qa: ['pr_number', 'instructions']
};

export const STATES = [
  'needs-business-refinement',
  'business-blocked',
  'needs-technical-refinement',
  'technical-blocked',
  'needs-review',
  'ready',
  'in-progress',
  'in-review',
  'done'
];

// Blocked state -> the stage that answers it when resumed.
export const BLOCKED_STAGE = {
  'business-blocked': 'business-refinement',
  'technical-blocked': 'technical-refinement'
};
const BLOCKED_STATES = Object.keys(BLOCKED_STAGE);

const WORKFLOW_FILE = /^[A-Za-z0-9_.-]+\.ya?ml$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

export const lines = (value = '') => value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
export const words = (value = '') => value.split(/\s+/).filter(Boolean);

export const isBotLogin = (login = '') => !login || /\[bot\]$/i.test(login) || login.toLowerCase() === 'github-actions';
export const isLogin = (login = '') => LOGIN.test(login);
export const humanLogin = (login = '') => (login && !isBotLogin(login) && isLogin(login) ? login : '');
export const isWorkflowFile = (value = '') => WORKFLOW_FILE.test(value);

export function isGitBranch(value) {
  return /^[A-Za-z0-9._/-]+$/.test(value)
    && !value.startsWith('/') && !value.startsWith('-') && !value.endsWith('/') && !value.endsWith('.')
    && !value.endsWith('.lock') && !value.includes('..') && !value.includes('//') && !value.includes('/.');
}

function parsePairs(text, name, check) {
  const values = {};
  const errors = [];
  for (const line of lines(text)) {
    const match = /^([a-z-]+)\s*=\s*(\S(?:.*\S)?)$/.exec(line);
    if (!match) {
      errors.push(`'${name}' lines must be 'key=value', got '${line}'.`);
      continue;
    }
    const error = check(match[1], match[2]);
    if (error) errors.push(error);
    else values[match[1]] = match[2];
  }
  return { values, errors };
}

export function parseStageWorkflows(text = '') {
  const { values, errors } = parsePairs(text, 'stage-workflows', (stage, file) => {
    if (!STAGES.includes(stage)) return `Unknown stage '${stage}' in 'stage-workflows'. Use one of: ${STAGES.join(', ')}.`;
    if (!isWorkflowFile(file)) return `'stage-workflows' value for ${stage} must be a workflow file name, got '${file}'.`;
    return '';
  });
  return { workflows: { ...DEFAULT_STAGE_WORKFLOWS, ...values }, overrides: values, errors };
}

// `label=stage` lines (a label may hold colons and spaces): labels that name the stage waiting for an answer, for
// `/ai-resume` without an open handoff.
export function parseLabelStages(text = '') {
  const labels = {};
  const errors = [];
  for (const line of lines(text)) {
    const match = /^(.*\S)\s*=\s*([a-z-]+)$/.exec(line);
    if (!match) {
      errors.push(`'resume-label-stages' lines must be 'label=stage', got '${line}'.`);
    } else if (!STAGES.includes(match[2])) {
      errors.push(`Unknown stage '${match[2]}' in 'resume-label-stages'. Use one of: ${STAGES.join(', ')}.`);
    } else {
      labels[match[1].trim()] = match[2];
    }
  }
  return { labels, errors };
}

// The stage a person's `/ai-resume` means on an issue with no open handoff, from its labels: a `resume-label-stages`
// label (which the resume removes, since it only asked for the answer), `status:needs-business-refinement` and
// `status:needs-technical-refinement` (the stage they name), and a blocked status (the stage that answers it). Several
// labels naming different stages are ambiguous: no stage, so the command asks for one.
export function inferStage(labelNames = [], statusLabels = {}, labelStages = {}) {
  const names = new Set(labelNames);
  const matches = [];
  for (const [label, stage] of Object.entries(labelStages)) {
    if (names.has(label)) matches.push({ stage, label, remove: true });
  }
  const byStatus = { 'needs-business-refinement': 'business-refinement', 'needs-technical-refinement': 'technical-refinement', ...BLOCKED_STAGE };
  for (const [state, stage] of Object.entries(byStatus)) {
    if (statusLabels[state] && names.has(statusLabels[state])) matches.push({ stage, label: statusLabels[state], remove: false });
  }
  const stages = new Set(matches.map((match) => match.stage));
  if (stages.size !== 1) return null;
  return { stage: matches[0].stage, label: matches[0].label, remove: matches.filter((match) => match.remove).map((match) => match.label) };
}

export function parseStatusLabels(text = '') {
  const { values, errors } = parsePairs(text, 'status-labels', (state) =>
    (STATES.includes(state) ? '' : `Unknown state '${state}' in 'status-labels'. Use one of: ${STATES.join(', ')}.`));
  const labels = Object.fromEntries(STATES.map((state) => [state, values[state] ?? `status:${state}`]));
  return { labels, errors };
}

// Project status options per state: `state=Option name` lines, else the state in sentence case (`in-review` -> `In review`).
export function parseProjectStatusOptions(text = '') {
  const { values, errors } = parsePairs(text, 'project-status-options', (state) =>
    (STATES.includes(state) ? '' : `Unknown state '${state}' in 'project-status-options'. Use one of: ${STATES.join(', ')}.`));
  const sentence = (state) => state.charAt(0).toUpperCase() + state.slice(1).replaceAll('-', ' ');
  const options = Object.fromEntries(STATES.map((state) => [state, values[state] ?? sentence(state)]));
  return { options, errors };
}

// Reads `- Project:`, `- Project status field:`, and the indented `state=Option` lines under `- Project status
// options:` from a delivery profile (docs/ai/delivery.md). Missing lines stay empty.
export function parseProfileProject(text = '') {
  const result = { project: '', field: '', options: '' };
  const rows = String(text ?? '').split(/\r?\n/);
  for (let index = 0; index < rows.length; index += 1) {
    const line = rows[index];
    const value = (key) => new RegExp(`^\\s*-\\s*${key}:\\s*(.*)$`, 'i').exec(line)?.[1].replace(/`/g, '').trim();
    const project = value('Project');
    if (project !== undefined && /^[^\s<]+\/[0-9]+$/.test(project)) result.project = project;
    const field = value('Project status field');
    if (field && !field.startsWith('<')) result.field = field;
    if (value('Project status options') !== undefined) {
      const options = [];
      for (let next = index + 1; next < rows.length && /^\s+-\s*[a-z-]+\s*=/.test(rows[next]); next += 1) {
        options.push(rows[next].replace(/^\s+-\s*/, '').trim());
      }
      result.options = options.join('\n');
    }
  }
  return result;
}

export function parseProject(value = '') {
  const match = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([1-9][0-9]*)$/.exec(value.trim());
  return match ? { owner: match[1], number: Number(match[2]) } : null;
}

export function issueStates(labelNames, statusLabels) {
  const names = new Set(labelNames);
  return new Set(STATES.filter((state) => names.has(statusLabels[state])));
}

export const RESOLVE_LABEL = 'ai:resolve';

// Project state of an issue that has no status label, such as one issue-intake created from Sentry: closed is done, the
// escalation label or a resolve blocker is technical-blocked, an open pull request is in-review, `ai:resolve` is ready.
// Anything else has no clean state: null leaves the Project status empty.
export function unlabeledState({ closed = false, labels = [], escalationLabel = '', pr = false, blocked = false }) {
  if (closed) return 'done';
  if ((escalationLabel && labels.includes(escalationLabel)) || blocked) return 'technical-blocked';
  if (pr) return 'in-review';
  if (labels.includes(RESOLVE_LABEL)) return 'ready';
  return null;
}

// Marker values are percent-encoded so titles with spaces or "-->" cannot break the comment.
export const encodeValue = (value = '') => encodeURIComponent(String(value)).replace(/%3A/gi, ':').replace(/%2F/gi, '/').replace(/%40/gi, '@').replace(/%2C/gi, ',');
export function decodeValue(value = '') {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseFields(text) {
  const fields = {};
  for (const token of words(text)) {
    const index = token.indexOf('=');
    if (index <= 0) continue;
    fields[token.slice(0, index)] = decodeValue(token.slice(index + 1));
  }
  return fields;
}

// <!-- ai-delivery requested-by=<login> --> in the milestone description.
const REQUESTED_BY = /<!-- ai-delivery requested-by=([^\s>]*) -->/;
export function parseRequestedBy(description = '') {
  return humanLogin(REQUESTED_BY.exec(description ?? '')?.[1] ?? '');
}
export function upsertRequestedBy(description = '', login) {
  const marker = `<!-- ai-delivery requested-by=${login} -->`;
  const text = description ?? '';
  if (REQUESTED_BY.test(text)) return text.replace(REQUESTED_BY, marker);
  return text ? `${text.replace(/\s+$/, '')}\n\n${marker}` : marker;
}

// <!-- ai-delivery paused since=<ISO time> by=<login> reason=<text> --> in the milestone description: no new work starts
// for the milestone (the stages below skip it, and the follow-up does not dispatch them), while runs in flight finish.
export const PAUSED_STAGES = ['business-refinement', 'technical-refinement', 'readiness-review', 'orchestrate'];
const PAUSED = /<!-- ai-delivery paused\b(.*?)-->/s;
export function parsePause(description = '') {
  const match = PAUSED.exec(description ?? '');
  if (!match) return null;
  const text = match[1].trim();
  const field = (name) => new RegExp(`(?:^|\\s)${name}=(\\S+)`).exec(text)?.[1] ?? '';
  return { since: field('since'), by: field('by'), reason: /(?:^|\s)reason=(.*)$/s.exec(text)?.[1].trim() ?? '' };
}

// Refinement stages in flow order: a dispatch to an earlier one than the finished task is a send-back.
const REFINEMENT_ORDER = ['business-refinement', 'technical-refinement', 'readiness-review'];
export const SEND_BACKS = 'send-backs';
export function isSendBack(task, stage) {
  const from = REFINEMENT_ORDER.indexOf(task);
  const to = REFINEMENT_ORDER.indexOf(stage);
  return from >= 0 && to >= 0 && to < from;
}

// <!-- ai-delivery-dispatches stage=N ... send-backs=N implement#<issue>=N --> in the milestone description: the loop
// guard counters. `implement#<issue>` counts the implement runs dispatched for one issue from orchestrate's requests.
const DISPATCHES = /\n*<!-- ai-delivery-dispatches([^>]*?) -->/;
export const issueDispatchKey = (issue) => `implement#${issue}`;
export function parseDispatchCounts(description = '') {
  const match = DISPATCHES.exec(description ?? '');
  if (!match) return {};
  const counts = {};
  for (const [stage, value] of Object.entries(parseFields(match[1]))) {
    if ((STAGES.includes(stage) || stage === SEND_BACKS || /^implement#[1-9][0-9]*$/.test(stage)) && /^[0-9]+$/.test(value)) counts[stage] = Number(value);
  }
  return counts;
}
export function upsertDispatchCounts(description = '', counts = {}) {
  const text = (description ?? '').replace(DISPATCHES, '');
  const entries = Object.entries(counts).filter(([, count]) => count > 0);
  if (entries.length === 0) return text;
  const marker = `<!-- ai-delivery-dispatches ${entries.map(([stage, count]) => `${stage}=${count}`).join(' ')} -->`;
  return text ? `${text.replace(/\s+$/, '')}\n\n${marker}` : marker;
}

// `issues` lists the blocked sub-issues of a parent handoff; a resume on the parent resumes them all.
export const MARKER_FIELDS = ['stage', 'milestone', 'issue', 'pr', 'requested-by', 'branch', 'base', 'jira', 'label', 'workflow', 'issues', 'state'];
const RESUME_MARKER = /<!-- ai-resume ([^>]*?) -->/;

export function formatResumeMarker(fields) {
  return `<!-- ai-resume ${MARKER_FIELDS.map((name) => `${name}=${encodeValue(fields[name] ?? '')}`).join(' ')} -->`;
}

export function parseResumeMarker(body = '') {
  const match = RESUME_MARKER.exec(body ?? '');
  if (!match) return null;
  const parsed = parseFields(match[1]);
  return Object.fromEntries(MARKER_FIELDS.map((name) => [name, (parsed[name] ?? '').trim()]));
}

// Handoffs posted before the slash command offered a checkbox instead of the reply line; both still resume.
export const UNCHECKED_BOX = /^[ \t]*[-*] \[ \] Resume:.*$/m;
export const RESUME_LINE = /^(?:Reply `\/ai-resume(?: [a-z-]+)?`.*|[ \t]*[-*] \[[ xX]\] Resume:.*)$/m;

// A handoff is open while its marker says so; legacy markers without a state are open while the box is unchecked.
export function isOpenHandoff(body = '') {
  const fields = parseResumeMarker(body);
  if (!fields) return false;
  return fields.state ? fields.state === 'open' : UNCHECKED_BOX.test(body ?? '');
}

export function setHandoffState(body, state, line) {
  const fields = parseResumeMarker(body);
  if (!fields) return body;
  const next = body.replace(RESUME_MARKER, formatResumeMarker({ ...fields, state }));
  return line ? next.replace(RESUME_LINE, line) : next;
}

// `issues` marker value <-> issue numbers.
export const parseIssueList = (value = '') => [...new Set(String(value ?? '').split(',').map((item) => item.trim().replace(/^#/, ''))
  .filter((item) => /^[1-9][0-9]*$/.test(item)).map(Number))].sort((a, b) => a - b);
export const formatIssueList = (numbers = []) => parseIssueList(numbers.join(',')).join(',');
export const issueRefs = (numbers = []) => parseIssueList(numbers.join(',')).map((item) => `#${item}`).join(', ');

// First line of a handoff posted because issues are blocked (not for a failed run, a loop, or a dispatch problem): only
// these are resolved when their refinement stage leaves the issues unblocked.
export const BLOCKED_MARKER = '<!-- ai-delivery blocked -->';
export const IDLE_MARKER = '<!-- ai-delivery idle -->';

const subIssueNoun = (count) => (count === 1 ? 'sub-issue' : 'sub-issues');
const SUB_ISSUE_REFS = 'sub-issues? #[0-9]+(?:, #[0-9]+)*';
const PARENT_RESUME = 'Answer the questions here, then resume: a resume here resumes';
export const parentResumeLine = (numbers) => `${PARENT_RESUME} ${issueRefs(numbers)}, and one on a sub-issue resumes only that one.`;
const labeled = (label) => (label ? `labeled \`${label}\`` : 'blocked');
export const blockedSubIssuesLine = (numbers, label, stage, parent) => (numbers.length === 0
  ? `No sub-issue of this parent issue (#${parent}) is ${labeled(label)} for ${stage} any more.`
  : `${numbers.length === 1 ? 'Sub-issue' : 'Sub-issues'} ${issueRefs(numbers)} ${numbers.length === 1 ? 'is' : 'are'} ${labeled(label)}: ${stage} needs the answers to the questions on this parent issue (#${parent}) before ${numbers.length === 1 ? 'it continues' : 'they continue'}. The other issues of the milestone go on.`);

// Replaces the `issues` of a handoff marker and the text that names them, leaving the rest of the comment as it is.
export function setHandoffIssues(body, numbers) {
  const fields = parseResumeMarker(body);
  if (!fields) return body;
  const list = parseIssueList(numbers.join(','));
  const refs = issueRefs(list);
  const named = `${subIssueNoun(list.length)} ${refs}`;
  // The sub-issues are always the last part of the header's parentheses, after the milestone title in backticks.
  const lastRefs = new RegExp(`(?:^|, )${SUB_ISSUE_REFS}$`);
  return body.replace(RESUME_MARKER, formatResumeMarker({ ...fields, issues: formatIssueList(list) }))
    .replace(/^(.*?\*\*[a-z-]+\*\*)(?: \(([^\n]*)\))? and needs a human\.$/m, (match, head, where = '') => {
      const parts = [where.replace(lastRefs, ''), list.length > 0 ? named : ''].filter(Boolean).join(', ');
      return `${head}${parts ? ` (${parts})` : ''} and needs a human.`;
    })
    .replace(new RegExp(`^${PARENT_RESUME} [^\\n]*$|^Answer where the questions are, then resume\\.$`, 'm'),
      list.length > 0 ? parentResumeLine(list) : 'Answer where the questions are, then resume.')
    .replace(/^Sub-issues? #[0-9]+(?:, #[0-9]+)* (?:is|are) (?:labeled `([^`\n]*)`|blocked): (\S+) needs the answers to the questions on this parent issue \(#([0-9]+)\) before (?:it continues|they continue)\. The other issues of the milestone go on\.$|^No sub-issue of this parent issue \(#([0-9]+)\) is (?:labeled `([^`\n]*)`|blocked) for (\S+) any more\.$/m,
      (line, label, stage, parent, emptyParent, emptyLabel, emptyStage) => blockedSubIssuesLine(list, label ?? emptyLabel ?? '', stage ?? emptyStage, parent ?? emptyParent));
}

// `Depends on #3` / `blocked by #3, #4` lines of an issue body (the technical plan's dependency notes).
export function parseDependencies(body = '') {
  const numbers = [];
  for (const match of String(body ?? '').matchAll(/^[ \t]*(?:(?:[-*]|[0-9]+\.)[ \t]*)?(?:\*\*)?(?:depends on|blocked by)(?:\*\*)?[ \t]*:?(?:\*\*)?((?:[ \t,]*(?:and[ \t]+)?#[1-9][0-9]*)+)/gim)) {
    for (const ref of match[1].matchAll(/#([1-9][0-9]*)/g)) numbers.push(Number(ref[1]));
  }
  return parseIssueList(numbers.join(','));
}

const isBlocked = (issue) => BLOCKED_STATES.some((state) => issue.states.has(state));

// Issue number -> the blocked issue it waits for, directly or through other dependencies, among the loaded issues.
export function waitingOnBlocked(issues) {
  const byNumber = new Map(issues.map((issue) => [issue.number, issue]));
  // One walk per issue over everything it reaches, so a cycle never hides a blocked issue behind it.
  const blockedFrom = (root) => {
    const seen = new Set([root]);
    const queue = [...(byNumber.get(root)?.dependsOn ?? [])];
    while (queue.length > 0) {
      const number = queue.shift();
      if (seen.has(number)) continue;
      seen.add(number);
      const other = byNumber.get(number);
      if (!other) continue;
      if (isBlocked(other)) return number;
      queue.push(...(other.dependsOn ?? []));
    }
    return null;
  };
  const waiting = new Map();
  for (const issue of issues) {
    const on = blockedFrom(issue.number);
    if (on) waiting.set(issue.number, on);
  }
  return waiting;
}

// Skill and agent names a blocker comment may use as its stage, mapped to the stage they resume.
export const STAGE_ALIASES = {
  'business-analyst': 'business-refinement',
  'tech-lead': 'technical-refinement',
  'readiness-reviewer': 'readiness-review',
  'delivery-orchestration': 'orchestrate',
  'delivery-orchestrator': 'orchestrate',
  dev: 'implement',
  'quality-cycle': 'implement',
  'task-implementer': 'implement',
  'issue-resolver': 'issue-resolve',
  'dependency-updater': 'dependency-update',
  'dependency-updates': 'dependency-update'
};

// `/ai-resume [stage] [instructions]` on the first line; the following lines are more instructions. A first word that
// looks like a stage (lowercase, with a hyphen) but is none is reported in `unknownStage`.
export function parseResumeCommand(body = '') {
  const [first = '', ...rest] = (body ?? '').replace(/^\s+/, '').split(/\r?\n/);
  const match = /^\/ai-resume(?:\s+(.*))?$/.exec(first.trim());
  if (!match) return null;
  let tail = (match[1] ?? '').trim();
  let stage = '';
  const [word] = words(tail);
  let unknownStage = '';
  if (word && (STAGES.includes(word) || STAGE_ALIASES[word])) {
    stage = STAGE_ALIASES[word] ?? word;
    tail = tail.slice(word.length).trim();
  } else if (word && /^[a-z]+(?:-[a-z]+)+$/.test(word)) {
    unknownStage = word;
  }
  const instructions = [tail, ...rest].join('\n').trim();
  return { stage, instructions, ...(unknownStage ? { unknownStage } : {}) };
}

// The milestone title -> Jira key, from a template such as `JIRA:{key}`.
export function keyFromMilestone(title = '', template = '') {
  if (!title || !template || !template.includes('{key}')) return '';
  const [before, after] = template.split('{key}');
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^${escape(before)}([A-Z][A-Z0-9_]*-[0-9]+)${escape(after ?? '')}$`).exec(title);
  return match ? match[1] : '';
}

export function milestoneFromKey(key = '', template = '') {
  if (!key || !template || !template.includes('{key}')) return '';
  return template.replace('{key}', key);
}

export function jiraKeyOf(source = '') {
  return /(?:^|[/=])([A-Z][A-Z0-9_]*-[0-9]+)(?:$|[?#/])/.exec(source.trim())?.[1] ?? '';
}

export function dispatchInputs(stage, values) {
  const inputs = {};
  for (const name of STAGE_INPUTS[stage] ?? []) {
    const value = values[name];
    if (value !== undefined && value !== null && String(value) !== '') inputs[name] = String(value);
  }
  return inputs;
}

const shellQuote = (value) => (/^[A-Za-z0-9_./:@-]+$/.test(value) ? value : `'${String(value).replaceAll("'", "'\\''")}'`);

export function resumeCommand(workflow, inputs, { removeLabel = '', pr = '' } = {}) {
  const run = [`gh workflow run ${workflow}`, ...Object.entries(inputs).map(([name, value]) => `-f ${name}=${shellQuote(value)}`)].join(' ');
  return removeLabel && pr ? `gh pr edit ${pr} --remove-label ${shellQuote(removeLabel)} && ${run}` : run;
}

// Values the marker and the dispatch share, from the handoff fields.
export function resumeValues(fields, requestedBy = fields['requested-by'], instructions = '') {
  return {
    milestone: fields.milestone,
    issue: fields.issue,
    jira_key: fields.jira,
    branch: fields.branch,
    base_branch: fields.base,
    pr_number: fields.pr,
    requested_by: requestedBy,
    instructions
  };
}

// The questions of a blocker comment, quoted for a handoff: without HTML comments (so its markers are never parsed as
// the handoff's own), without its resume line (the handoff has its own), with mentions defused (the handoff mentions
// the requester once), and cut at a line boundary past `limit` characters, far below GitHub's comment limit. The
// blockquote closes any code fence the cut leaves open. Empty when nothing is left.
export const QUESTIONS_LIMIT = 6000;

export function quoteQuestions(body = '', limit = QUESTIONS_LIMIT) {
  const kept = String(body ?? '')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => !/^\s*(?:Reply `\/ai-resume(?: [a-z-]+)?`|Answer here and run\b)/.test(line))
    .map((line) => line.replace(/(^|[^\w`/@.])@(?=[A-Za-z0-9])/g, '$1@​'))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!kept) return { text: '', truncated: false };
  let text = kept;
  const truncated = text.length > limit;
  if (truncated) {
    const cut = text.lastIndexOf('\n', limit);
    text = text.slice(0, cut > limit / 2 ? cut : limit);
    if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
    text = `${text.trimEnd()}\n…`;
  }
  return { text: text.split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n'), truncated };
}

export function buildHandoff({
  stage,
  milestone = '',
  issue = '',
  pr = '',
  requestedBy = '',
  branch = '',
  base = '',
  jira = '',
  label = '',
  workflow,
  blocker = '',
  links = [],
  questions = '',
  markers = [],
  issues = [],
  nameStage = false
}) {
  const quoted = quoteQuestions(questions);
  const fields = { stage, milestone, issue: String(issue || ''), pr: String(pr || ''), 'requested-by': humanLogin(requestedBy), branch, base, jira, label, workflow, issues: formatIssueList(issues), state: 'open' };
  const blockedIssues = parseIssueList(fields.issues);
  const where = [
    milestone && `milestone \`${milestone}\``,
    pr ? `pull request #${pr}` : issue && `issue #${issue}`,
    blockedIssues.length > 0 && `${blockedIssues.length === 1 ? 'sub-issue' : 'sub-issues'} ${issueRefs(blockedIssues)}`
  ].filter(Boolean).join(', ');
  const mention = fields['requested-by'] ? `@${fields['requested-by']} ` : '';
  const command = resumeCommand(workflow, dispatchInputs(stage, resumeValues(fields)), { removeLabel: stage === 'pr-fix' ? label : '', pr });
  const body = [
    ...markers,
    `${mention ? `${mention}the` : 'The'} AI delivery flow stopped at **${stage}**${where ? ` (${where})` : ''} and needs a human.`,
    '',
    ...lines(blocker).slice(0, 3),
    ...(quoted.text ? ['', '**Questions**', '', quoted.text] : []),
    ...(links.length > 0
      ? ['', `${quoted.text ? `${quoted.truncated ? 'Truncated; the full questions' : 'Full questions'} and details` : 'Questions and details'}: ${links.join(', ')}`]
      : []),
    '',
    blockedIssues.length > 0 ? parentResumeLine(blockedIssues) : 'Answer where the questions are, then resume.',
    // A command that names the stage works whoever posted the handoff, also a bot `/ai-resume` does not trust.
    `Reply \`/ai-resume${nameStage ? ` ${stage}` : ''}\` (optionally with instructions on the next lines) to continue: ${stage} -> ${NEXT_STEP[stage]}.`,
    formatResumeMarker(fields),
    '',
    '<details>',
    '<summary>Resume from the command line</summary>',
    '',
    '```bash',
    command,
    '```',
    '',
    '</details>'
  ];
  return `${body.join('\n')}\n`;
}

export function hasOpenHandoff(comments, stage) {
  return comments.some((comment) => comment.user?.type === 'Bot'
    && isOpenHandoff(comment.body)
    && parseResumeMarker(comment.body)?.stage === stage);
}

const statesOf = (issues, state) => issues.filter((issue) => issue.states.has(state));

function blockedHandoffs(issues, states) {
  const handoffs = [];
  for (const state of states) {
    for (const issue of statesOf(issues, state)) {
      handoffs.push({ issue: issue.number, stage: BLOCKED_STAGE[state], reason: `blocked:${state}` });
    }
  }
  return handoffs;
}

// The stages a refinement stage chains to, in order: the first with issues in its state is dispatched.
const NEXT_STAGES = {
  'business-refinement': [['technical-refinement', 'needs-technical-refinement'], ['readiness-review', 'needs-review']],
  'technical-refinement': [['business-refinement', 'needs-business-refinement'], ['readiness-review', 'needs-review']],
  'readiness-review': [['business-refinement', 'needs-business-refinement'], ['technical-refinement', 'needs-technical-refinement'], ['orchestrate', 'ready']]
};
// The refinement states orchestration chains back to when it has nothing to start, in flow order.
const ORCHESTRATE_GAPS = [['business-refinement', 'needs-business-refinement'], ['technical-refinement', 'needs-technical-refinement'], ['readiness-review', 'needs-review']];
const HANDED_OFF = {
  'business-refinement': ['business-blocked'],
  'technical-refinement': ['technical-blocked'],
  'readiness-review': ['business-blocked', 'technical-blocked']
};

// What to do after a successful stage run, from the status labels of the issues in scope. A blocked issue only stops
// itself: it gets its handoff while the other issues chain on. Orchestration is dispatched only for ready issues that
// do not wait, through their dependencies, for a blocked issue; those are listed in `held`.
export function decideSuccess({ task, issues, pr = null, escalated = false, resolved = null, delivered = false }) {
  const decision = { handoffs: [], dispatch: null, release: [], held: [] };

  if (NEXT_STAGES[task]) {
    decision.handoffs = blockedHandoffs(issues, HANDED_OFF[task]);
    const waiting = waitingOnBlocked(issues);
    for (const [stage, state] of NEXT_STAGES[task]) {
      let candidates = statesOf(issues, state);
      if (stage === 'orchestrate') {
        decision.held = candidates.filter((issue) => waiting.has(issue.number)).map((issue) => ({ issue: issue.number, on: waiting.get(issue.number) }));
        candidates = candidates.filter((issue) => !waiting.has(issue.number));
      }
      if (candidates.length > 0) {
        decision.dispatch = { stage, issues: candidates.map((issue) => issue.number) };
        break;
      }
    }
  } else if (task === 'orchestrate') {
    // Orchestration moves what it starts to in-progress, so a run that leaves nothing running or in review, with issues
    // still open, found nothing startable. Issues waiting in a refinement state chain to that stage; otherwise a person
    // gets a handoff instead of a silent stop. Blocked issues already have theirs.
    const active = issues.some((issue) => ['in-progress', 'in-review'].some((state) => issue.states.has(state)));
    if (active || issues.some((issue) => BLOCKED_STATES.some((state) => issue.states.has(state)))) return decision;
    for (const [stage, state] of ORCHESTRATE_GAPS) {
      const candidates = statesOf(issues, state);
      if (candidates.length > 0) {
        decision.dispatch = { stage, issues: candidates.map((issue) => issue.number) };
        return decision;
      }
    }
    const waiting = issues.filter((issue) => issue.states.size > 0 && !issue.states.has('done')).map((issue) => issue.number);
    if (waiting.length > 0) decision.handoffs.push({ issue: null, stage: 'orchestrate', reason: 'idle', waiting });
  } else if (task === 'implement') {
    const [issue] = issues;
    if (!issue) return decision;
    decision.handoffs = blockedHandoffs(issues, ['business-blocked', 'technical-blocked']);
    if (decision.handoffs.length > 0) return decision;
    if (escalated) {
      decision.handoffs.push({ issue: issue.number, stage: pr ? 'pr-fix' : 'implement', reason: 'escalated' });
    } else if (delivered && !pr) {
      // The work was already on the base branch: the issue is done, and orchestrate starts the issues that waited on it,
      // since no task PR merge will.
      decision.delivered = issue.number;
    } else if ((issue.states.has('in-progress') || issue.states.has('in-review')) && !pr) {
      decision.handoffs.push({ issue: issue.number, stage: 'implement', reason: 'no-pr' });
      decision.release.push(issue.number);
    }
  } else if (task === 'issue-resolve') {
    const [issue] = issues;
    if (issue && resolved === false) decision.handoffs.push({ issue: issue.number, stage: 'issue-resolve', reason: 'no-pr' });
  }
  return decision;
}

// What to do after a failed or cancelled run: hand off the same stage (pr-fix once a PR exists) and free the slot.
export function decideFailure({ task, issues, pr = null }) {
  const decision = { handoffs: [], dispatch: null, release: [] };
  const stage = task === 'implement' && pr ? 'pr-fix' : task;
  decision.handoffs.push({ issue: issues[0]?.number ?? null, stage, reason: 'failed' });
  if (task === 'implement' && !pr) {
    decision.release.push(...issues.filter((issue) => issue.states.has('in-progress')).map((issue) => issue.number));
  }
  return decision;
}

export function blockerText(reason, { stage, task, issue, issues, labels, runUrl, limit, count, error, failedStage, result, waiting }) {
  if (reason === 'failed') return `The ${task} run ${result === 'cancelled' ? 'was cancelled or timed out' : 'failed'}: ${runUrl}`;
  if (reason.startsWith('blocked:')) {
    const state = reason.slice('blocked:'.length);
    if (issues?.length > 0) return blockedSubIssuesLine(parseIssueList(issues.join(',')), labels[state], stage, issue);
    return `Issue #${issue} is labeled \`${labels[state]}\`: ${stage} needs answers before it continues. The other issues of the milestone go on.`;
  }
  if (reason === 'idle') {
    return `Orchestrate started nothing (${runUrl}): no issue is \`${labels['in-progress']}\` or \`${labels['in-review']}\`, and ${issueRefs(waiting ?? [])} ${waiting?.length === 1 ? 'is' : 'are'} open but not startable. An issue starts only when it is \`${labels.ready}\`, is not a parent issue, and every dependency is \`${labels.done}\`. Fix the labels or dependencies, then resume orchestrate.`;
  }
  if (reason === 'escalated') return `The implementation of issue #${issue} was escalated to a human (${runUrl}).`;
  if (reason === 'no-pr' && task === 'issue-resolve') return `The issue-resolve run of issue #${issue} ended without a pull request or a blocker comment (${runUrl}).`;
  if (reason === 'no-pr') return `The implement run of issue #${issue} ended without a pull request (${runUrl}); the issue was moved back to \`${labels.ready}\`.`;
  if (reason === 'loop') return `The flow already dispatched ${stage} automatically ${count} times for this milestone (limit ${limit}); check the issues before resuming.`;
  if (reason === 'send-back') return `The flow already sent the issues back to an earlier refinement stage ${count} ${count === 1 ? 'time' : 'times'} for this milestone (limit ${limit}), and ${task} wants to send them back to ${stage} again: ${runUrl}. Investigate why the refinement did not fix it before resuming.`;
  if (reason === 'dispatch-failed') return `The flow could not dispatch ${failedStage}: ${error}`;
  return reason;
}
