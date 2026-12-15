// Dispatch requests of the orchestrate agent in task mode (`task-role-to-assume`): the agent's token cannot dispatch
// workflows, so it writes the implement runs it wants to a JSON file, and the follow-up job, which never runs the agent,
// checks each request here before it dispatches it. The file is untrusted: only the schema below is accepted, and no
// reason or summary line ever repeats a value that did not pass its check.
//
// {
//   "version": 1,
//   "dispatches": [
//     { "workflow": "ai-implement.yml", "ref": "main",
//       "inputs": { "issue": "12", "branch": "feature/m1-12-login", "base_branch": "release/m1", "requested_by": "octocat" } }
//   ]
// }
import { humanLogin, isGitBranch, isWorkflowFile } from './delivery.mjs';

export const REQUEST_VERSION = 1;
export const MAX_REQUESTS = 20;
export const MAX_REQUEST_BYTES = 64 * 1024;
export const MAX_PARALLEL_CAP = 20;
export const REQUEST_KEYS = ['workflow', 'ref', 'inputs'];
export const REQUEST_INPUTS = ['issue', 'branch', 'base_branch', 'requested_by'];
export const REQUIRED_INPUTS = ['issue', 'branch', 'base_branch'];
export const DEFAULT_IMPLEMENT_WORKFLOW = 'ai-implement.yml';
export const DEFAULT_MAX_PARALLEL = 3;
export const DEFAULT_FEATURE_TEMPLATE = 'feature/{release-slug}-{n}-{slug}';
export const DEFAULT_RELEASE_TEMPLATE = 'release/{slug}';

const ISSUE = /^[1-9][0-9]{0,9}$/;
const SAFE = /^[A-Za-z0-9._/#:-]{1,120}$/;

// A value safe to print in a reason or the job summary (already checked against a strict pattern), else a placeholder.
export const shown = (value) => (typeof value === 'string' && SAFE.test(value) ? `\`${value}\`` : '(not shown)');

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const singleLine = (value) => typeof value === 'string' && value.length > 0 && value.length <= 255 && !/[\u0000-\u001f\u007f]/.test(value);

// `- <Name>: value` lines of a delivery profile (backticks dropped); placeholders such as `<file>` count as unset.
export function profileValue(text = '', name = '') {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = new RegExp(`^\\s*-\\s*${escaped}:\\s*(.*)$`, 'i').exec(line);
    if (!match) continue;
    const value = match[1].replace(/`/g, '').trim();
    if (value && !value.startsWith('<')) return value;
  }
  return '';
}

// The fixed text of a branch template before its first placeholder (`feature/{release-slug}-{n}-{slug}` -> `feature/`).
export const templatePrefix = (template = '') => String(template).split('{')[0];

// Settings the requests are checked against, from the caller's inputs, then the profile, then the defaults.
export function requestRules({ implementWorkflow = '', maxParallel = '', profile = '', defaultBranch = '' } = {}) {
  const errors = [];
  const workflow = implementWorkflow || profileValue(profile, 'Implement workflow') || DEFAULT_IMPLEMENT_WORKFLOW;
  if (!isWorkflowFile(workflow)) errors.push("The implement workflow must be a workflow file name such as 'ai-implement.yml'.");
  const rawParallel = String(maxParallel || profileValue(profile, 'Max parallel') || DEFAULT_MAX_PARALLEL);
  const parallel = /^[1-9][0-9]{0,2}$/.test(rawParallel) ? Math.min(Number(rawParallel), MAX_PARALLEL_CAP) : NaN;
  if (Number.isNaN(parallel)) errors.push("'max-parallel' must be a positive integer.");
  const featureTemplate = profileValue(profile, 'Feature branch template') || DEFAULT_FEATURE_TEMPLATE;
  const releaseTemplate = profileValue(profile, 'Release branch template') || DEFAULT_RELEASE_TEMPLATE;
  return {
    errors,
    workflow,
    defaultBranch,
    maxParallel: parallel,
    featurePrefix: templatePrefix(featureTemplate),
    featureHasIssue: featureTemplate.includes('{n}'),
    releasePrefix: templatePrefix(releaseTemplate)
  };
}

// The file as a list of entries, each `{ index, request }` (normalized) or `{ index, error }`. A file that is not the
// schema at all (too large, not JSON, wrong version, too many entries) is `{ error }`: nothing in it is dispatched.
export function parseRequests(text) {
  if (typeof text !== 'string') return { error: 'the request file could not be read' };
  if (Buffer.byteLength(text, 'utf8') > MAX_REQUEST_BYTES) return { error: `the request file is larger than ${MAX_REQUEST_BYTES} bytes` };
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // JSON.parse quotes the input in its message: never repeat it.
    return { error: 'the request file is not valid JSON' };
  }
  if (!isObject(data)) return { error: 'the request file is not a JSON object' };
  const extra = Object.keys(data).filter((key) => !['version', 'dispatches'].includes(key));
  if (extra.length > 0) return { error: 'the request file has keys other than version and dispatches' };
  if (data.version !== REQUEST_VERSION) return { error: `the request file version is not ${REQUEST_VERSION}` };
  if (!Array.isArray(data.dispatches)) return { error: 'dispatches is not a list' };
  if (data.dispatches.length > MAX_REQUESTS) return { error: `the request file has ${data.dispatches.length} requests, more than ${MAX_REQUESTS}` };
  return { entries: data.dispatches.map((item, index) => normalize(item, index + 1)) };
}

function normalize(item, index) {
  if (!isObject(item)) return { index, error: 'not a JSON object' };
  const unknown = Object.keys(item).filter((key) => !REQUEST_KEYS.includes(key));
  if (unknown.length > 0) return { index, error: 'keys other than workflow, ref, and inputs' };
  if (!singleLine(item.workflow)) return { index, error: 'workflow is not a single-line string' };
  if (!singleLine(item.ref)) return { index, error: 'ref is not a single-line string' };
  if (!isObject(item.inputs)) return { index, error: 'inputs is not a JSON object' };
  const unknownInputs = Object.keys(item.inputs).filter((key) => !REQUEST_INPUTS.includes(key));
  if (unknownInputs.length > 0) return { index, error: `inputs other than ${REQUEST_INPUTS.join(', ')}` };
  const inputs = {};
  for (const [key, value] of Object.entries(item.inputs)) {
    // The issue may come as a number; every other input is a string.
    const text = key === 'issue' && Number.isInteger(value) ? String(value) : value;
    if (!singleLine(text)) return { index, error: `input ${key} is not a single-line string` };
    inputs[key] = text;
  }
  for (const key of REQUIRED_INPUTS) {
    if (!inputs[key]) return { index, error: `input ${key} is missing` };
  }
  return { index, request: { workflow: item.workflow, ref: item.ref, inputs } };
}

// Checks one request needs no API call for; returns the reason it is rejected, or ''.
export function checkRequest(request, rules) {
  const { workflow, ref, inputs } = request;
  if (workflow !== rules.workflow) return `workflow is not the implement workflow ${shown(rules.workflow)}`;
  if (ref !== rules.defaultBranch) return `ref is not the default branch ${shown(rules.defaultBranch)}, where the implement workflow lives`;
  if (!ISSUE.test(inputs.issue)) return 'issue is not an issue number';
  for (const key of ['branch', 'base_branch']) {
    if (!isGitBranch(inputs[key])) return `${key} is not a valid branch name`;
    if (inputs[key] === rules.defaultBranch) return `${key} is the default branch`;
  }
  if (inputs.branch === inputs.base_branch) return 'branch and base_branch are the same';
  if (rules.releasePrefix && !inputs.base_branch.startsWith(rules.releasePrefix)) {
    return `base_branch does not follow the release branch template (${shown(rules.releasePrefix)}...)`;
  }
  if (rules.featurePrefix && !inputs.branch.startsWith(rules.featurePrefix)) {
    return `branch does not follow the feature branch template (${shown(rules.featurePrefix)}...)`;
  }
  if (rules.featureHasIssue) {
    const rest = inputs.branch.slice(rules.featurePrefix.length);
    if (!new RegExp(`(?:^|[/-])${inputs.issue}(?:-|$)`).test(rest)) return `branch does not name issue #${inputs.issue}`;
  }
  if (inputs.requested_by !== undefined && !humanLogin(inputs.requested_by)) return 'requested_by is not a GitHub user login';
  return '';
}

// Claim marker in the milestone description: the request file of this task run was already handled, so a re-run of the
// follow-up never dispatches it twice.
const HANDLED = /\n*<!-- ai-delivery dispatch-requests=([A-Za-z0-9._-]+) -->/;
export const handledRequests = (description = '') => HANDLED.exec(description ?? '')?.[1] ?? '';
export function upsertHandledRequests(description = '', id = '') {
  const text = (description ?? '').replace(HANDLED, '');
  const marker = `<!-- ai-delivery dispatch-requests=${id} -->`;
  return text ? `${text.replace(/\s+$/, '')}\n\n${marker}` : marker;
}
export const isRequestId = (value = '') => /^[A-Za-z0-9._-]{1,100}$/.test(value);
