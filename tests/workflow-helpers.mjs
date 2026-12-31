// Reads the parts of a workflow file the wiring tests run: jobs, their permissions, `if`, `outputs`, and the `with` of a
// step, and evaluates `${{ }}` expressions, so a test can follow a run from job to job without GitHub.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const readWorkflow = (name) => readFileSync(join(root, '.github', 'workflows', name), 'utf8');

// The `key: value` lines right under `key:` at the given indentation (folded values joined with spaces).
function mapping(text, key, indent) {
  const pad = ' '.repeat(indent);
  const lines = text.split('\n');
  const start = lines.indexOf(`${pad}${key}:`);
  const values = {};
  if (start < 0) return values;
  let name = '';
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && !line.startsWith(`${pad}  `)) break;
    const match = new RegExp(`^${pad}  ([\\w-]+):\\s*(.*)$`).exec(line);
    if (match) {
      name = match[1];
      values[name] = /^[>|]-?$/.test(match[2]) ? '' : match[2].replace(/^"(.*)"$/, '$1');
    } else if (name && line.trim() && !line.trim().startsWith('#')) {
      values[name] = `${values[name]} ${line.trim()}`.trim();
    }
  }
  return values;
}

export function jobsOf(text) {
  const body = text.slice(text.indexOf('\njobs:\n') + '\njobs:\n'.length);
  const jobs = {};
  for (const block of body.split(/\n(?= {2}[a-z][\w-]*:\n)/)) {
    const id = /^ {2}([a-z][\w-]*):\n/m.exec(block)?.[1];
    if (!id) continue;
    const needs = /^ {4}needs: (.+)$/m.exec(block)?.[1] ?? '';
    const condition = /^ {4}if: (?:>-\n((?: {6}.*\n?)+)|(.+))/m.exec(block);
    jobs[id] = {
      block,
      needs: needs.match(/[\w-]+/g) ?? [],
      if: (condition?.[1] ?? condition?.[2] ?? '').replace(/\s+/g, ' ').trim(),
      permissions: mapping(block, 'permissions', 4),
      outputs: mapping(block, 'outputs', 4),
      steps: block.slice(block.indexOf('\n    steps:\n')).split(/\n(?= {6}- )/).slice(1).map((step) => ({
        name: /name: (.+)/.exec(step)?.[1] ?? '',
        id: /^ {8}id: (.+)$/m.exec(step)?.[1] ?? '',
        with: mapping(step, 'with', 8)
      }))
    };
  }
  return jobs;
}

// Defaults of the `workflow_call` inputs.
export function inputDefaults(text) {
  const inputs = text.slice(text.indexOf('\n    inputs:\n'), text.search(/\n {4}(?:secrets|outputs):\n|\npermissions:/));
  const values = {};
  for (const block of inputs.split(/\n(?= {6}[a-z][\w-]*:\n)/).slice(1)) {
    const name = /^ {6}([a-z][\w-]*):/.exec(block)[1];
    const value = (/^ {8}default: (.*)$/m.exec(block)?.[1] ?? '').replace(/^"(.*)"$/, '$1');
    values[name] = value === 'true' ? true : value === 'false' ? false : value;
  }
  return values;
}

const STATUS = /\b(?:always|cancelled|failure|success)\(\)/;

function evaluate(expression, context) {
  // Only the text outside string literals holds context lookups; their names may have hyphens.
  const source = expression.split(/('(?:[^']|'')*')/).map((part, index) => (index % 2
    ? JSON.stringify(part.slice(1, -1).replaceAll("''", "'"))
    : part.replace(/\b(github|inputs|needs|steps|vars|env|secrets)((?:\.[\w-]+)+)/g, (match, name, path) => `get(${JSON.stringify(`${name}${path}`)})`))).join('');
  const get = (path) => path.split('.').reduce((value, key) => value?.[key], context) ?? '';
  const results = Object.values(context.needs ?? {}).map((need) => need.result);
  const functions = {
    get,
    always: () => true,
    cancelled: () => Boolean(context.cancelled),
    success: () => !context.cancelled && results.every((result) => result === 'success'),
    failure: () => !context.cancelled && results.includes('failure'),
    format: (text, ...values) => text.replace(/\{(\d+)\}/g, (match, index) => values[Number(index)]),
    startsWith: (text, prefix) => String(text).toLowerCase().startsWith(String(prefix).toLowerCase()),
    contains: (text, item) => (Array.isArray(text) ? text.includes(item) : String(text).toLowerCase().includes(String(item).toLowerCase())),
    fromJson: JSON.parse,
    fromJSON: JSON.parse,
    toJSON: (value) => JSON.stringify(value, null, 2)
  };
  return new Function(...Object.keys(functions), `return (${source});`)(...Object.values(functions));
}

export function render(value, context) {
  const whole = /^\$\{\{((?:(?!\}\}).)*)\}\}$/.exec(value);
  if (whole) return evaluate(whole[1], context);
  return value.replace(/\$\{\{(.*?)\}\}/g, (match, expression) => String(evaluate(expression, context)));
}

// Whether GitHub starts the job: its `if`, and, when that has no status function, success of every needed job.
export function starts(job, context) {
  const needs = Object.fromEntries(job.needs.map((id) => [id, context.needs?.[id] ?? { result: 'skipped', outputs: {} }]));
  const scope = { ...context, needs };
  const implicit = STATUS.test(job.if) || (!context.cancelled && Object.values(needs).every((need) => need.result === 'success'));
  return implicit && (!job.if || Boolean(render(job.if, scope)));
}

// The permission GitHub asks of a token for each REST call the gates, the join, and the handoff make (any of several),
// from "Permissions required for GitHub Apps". Repository metadata needs none beyond the default.
const PR_OR_ISSUES = (level) => [['pull-requests', level], ['issues', level]];
const REQUIRED = [
  ['GET', /^$/, []],
  ['GET', /^\/pulls\/\d+$/, [['pull-requests', 'read']]],
  ['GET', /^\/pulls\/\d+\/(?:reviews|comments|reviews\/\d+\/comments)$/, [['pull-requests', 'read']]],
  ['GET', /^\/issues\/\d+$/, [['issues', 'read']]],
  ['GET', /^\/issues\/\d+\/comments$/, PR_OR_ISSUES('read')],
  ['POST', /^\/issues\/\d+\/comments$/, PR_OR_ISSUES('write')],
  ['PATCH', /^\/issues\/comments\/\d+$/, PR_OR_ISSUES('write')],
  ['GET', /^\/commits\/[^/]+\/check-runs$/, [['checks', 'read']]],
  ['POST', /^\/check-runs$/, [['checks', 'write']]],
  ['GET', /^\/commits\/[^/]+\/status$/, [['statuses', 'read']]],
  ['GET', /^\/actions\/runs(?:\/\d+(?:\/artifacts)?)?$/, [['actions', 'read']]],
  ['GET', /^\/collaborators\/[^/]+\/permission$/, []],
  ['GET', /^\/actions\/workflows\/[^/]+\/runs$/, [['actions', 'read']]],
  ['POST', /^\/actions\/workflows\/[^/]+\/dispatches$/, [['actions', 'write']]]
];

// Answers like GitHub for a token with only these permissions: 403 for a call they do not cover.
export function guard(api, repo, permissions) {
  const allowed = (needed) => needed.length === 0
    || needed.some(([name, level]) => permissions[name] === 'write' || permissions[name] === level);
  const refuse = (what) => Object.assign(new Error(`${what} failed with 403: Resource not accessible by integration`), { status: 403 });
  const request = async (method, path, body) => {
    const route = path.replace(`/repos/${repo}`, '').replace(/\?.*$/, '');
    const rule = REQUIRED.find(([verb, pattern]) => verb === method && pattern.test(route));
    if (!rule) throw new Error(`No permission is listed for ${method} ${route}; add it to tests/workflow-helpers.mjs.`);
    if (!allowed(rule[2])) throw refuse(`${method} ${path}`);
    return api.request(method, path, body);
  };
  return {
    request,
    paginate: async (path) => (await request('GET', path)).data,
    graphql: async (query, variables) => {
      if (!allowed([['pull-requests', 'read']])) throw refuse('GraphQL');
      return api.graphql(query, variables);
    }
  };
}
