#!/usr/bin/env node
// Pull request side of the Terraform workflow: resolves which roots a pull request or a `/plan`, `/apply`, or
// `/unlock` comment runs on (with the permission, approval, and plan gates), renders the plan and apply comments
// with secrets redacted, and publishes comments and commit statuses. Every GitHub call goes through the injected
// client so the commands are testable.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createClient } from '../ai-delivery/github.mjs';

const NAMES = [
  'command', 'roots', 'always-plan-pattern', 'required-approvals', 'pr-number', 'sha', 'root', 'kind', 'outcome',
  'text-file', 'summary-file', 'body-file', 'marker', 'state', 'description', 'context', 'output-file', 'max-chars'
];

export const envName = (name) => `TERRAFORM_PR_${name.toUpperCase().replaceAll('-', '_')}`;
const SHA = /^[0-9a-f]{40}$/;
const ROOT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const LOCK_ID = /^[A-Za-z0-9-]{1,64}$/;
const WRITE_ROLES = new Set(['write', 'maintain', 'admin']);
const COMMAND = /^\/(plan|apply|unlock)(?:[ \t]+(.*))?$/;
export const PLAN_CONTEXT = (root) => `terraform/plan/${root}`;
export const APPLY_CONTEXT = (root) => `terraform/apply/${root}`;
export const NO_CHANGES = 'No changes';
const DEFAULT_MAX_CHARS = 60000;

export function readContext(env = process.env) {
  const ctx = Object.fromEntries(NAMES.map((name) => [name, (env[envName(name)] ?? '').trim()]));
  ctx.repo = env.GITHUB_REPOSITORY ?? '';
  ctx.eventName = env.GITHUB_EVENT_NAME ?? '';
  ctx.eventPath = env.GITHUB_EVENT_PATH ?? '';
  ctx.runUrl = env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL || 'https://github.com'}/${ctx.repo}/actions/runs/${env.GITHUB_RUN_ID}` : '';
  return ctx;
}

// Validates the caller's `roots` input: a JSON array of { name, dir, paths? }; other keys pass through to the run.
export function parseRoots(raw) {
  let roots;
  try {
    roots = JSON.parse(raw);
  } catch (error) {
    throw new Error(`roots is not valid JSON: ${error.message}`);
  }
  if (!Array.isArray(roots) || roots.length === 0) throw new Error('roots must be a non-empty JSON array.');
  const seen = new Set();
  return roots.map((root, index) => {
    if (!root || typeof root !== 'object') throw new Error(`roots[${index}] must be an object.`);
    const name = String(root.name ?? '');
    if (!ROOT_NAME.test(name)) throw new Error(`roots[${index}].name "${name}" must match ${ROOT_NAME}.`);
    if (seen.has(name)) throw new Error(`roots has the name "${name}" twice.`);
    seen.add(name);
    const dir = normalizeDir(root.dir ?? '.');
    if (dir.split('/').includes('..')) throw new Error(`roots[${index}].dir must stay inside the repository.`);
    const paths = (root.paths ?? []).map(normalizeDir);
    return { ...root, name, dir, paths };
  });
}

function normalizeDir(value) {
  const dir = String(value).trim().replace(/^\.\/+/, '').replace(/\/+$/, '');
  return dir === '' ? '.' : dir;
}

const inside = (file, dir) => dir === '.' ? !file.includes('/') : file === dir || file.startsWith(`${dir}/`);

// Roots whose directory or extra `paths` hold a changed file; every root when a file matches `alwaysPattern`.
export function changedRoots(roots, files, alwaysPattern = '') {
  const always = alwaysPattern ? new RegExp(alwaysPattern) : null;
  if (always && files.some((file) => always.test(file))) return roots;
  return roots.filter((root) => files.some((file) => [root.dir, ...root.paths].some((dir) => inside(file, dir))));
}

// First line of a comment: `/plan [root...]`, `/apply [root...]`, or `/unlock <root> <lock-id>`.
export function parseCommand(body = '') {
  const line = body.replace(/\r/g, '').split('\n')[0].trim();
  const match = COMMAND.exec(line);
  if (!match) return null;
  return { verb: match[1], args: (match[2] ?? '').split(/\s+/).filter(Boolean) };
}

const reject = (reason) => ({ outputs: { mode: 'skip', roots: '[]' }, reply: `Terraform: ${reason}`, notice: reason });
const skip = (reason) => ({ outputs: { mode: 'skip', roots: '[]' }, notice: reason });

async function permission(api, repo, user) {
  const { data } = await api.request('GET', `/repos/${repo}/collaborators/${encodeURIComponent(user)}/permission`);
  return data?.role_name || data?.permission || '';
}

// Distinct people whose latest review is an approval.
export function countApprovals(reviews) {
  const latest = new Map();
  for (const review of reviews) {
    if (!review.user || review.user.type === 'Bot') continue;
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) continue;
    latest.set(review.user.login, review.state);
  }
  return [...latest.values()].filter((state) => state === 'APPROVED').length;
}

// Latest status per context on the head commit (the API lists newest first).
export function latestStatuses(statuses) {
  const latest = new Map();
  for (const status of statuses) if (!latest.has(status.context)) latest.set(status.context, status);
  return latest;
}

async function prFiles(api, repo, number) {
  return (await api.paginate(`/repos/${repo}/pulls/${number}/files`)).flatMap((file) => [file.filename, file.previous_filename].filter(Boolean));
}

const sameRepo = (pr) => pr?.head?.repo?.full_name && pr.head.repo.full_name === pr.base?.repo?.full_name;
const output = (mode, roots, pr, sha, extra = {}) => ({ mode, roots: JSON.stringify(roots), 'pr-number': String(pr), sha, ...extra });

export async function context(ctx, api, event) {
  const roots = parseRoots(ctx.roots);
  if (ctx.eventName === 'pull_request') {
    const pr = event.pull_request;
    if (!['opened', 'synchronize', 'reopened', 'ready_for_review'].includes(event.action)) return skip(`pull_request ${event.action} does not plan.`);
    if (!sameRepo(pr)) return skip('Pull requests from forks are not planned.');
    const selected = changedRoots(roots, await prFiles(api, ctx.repo, pr.number), ctx['always-plan-pattern']);
    if (selected.length === 0) return skip('No Terraform root changed.');
    return { outputs: output('plan', selected, pr.number, pr.head.sha), summary: [`plan: ${selected.map((root) => root.name).join(', ')}`] };
  }
  if (ctx.eventName !== 'issue_comment') return skip(`${ctx.eventName} is not handled.`);
  if (event.action !== 'created' || !event.issue?.pull_request) return skip('Not a new pull request comment.');
  const command = parseCommand(event.comment?.body);
  if (!command) return skip('Not a Terraform command.');
  const user = event.comment.user ?? {};
  if (user.type === 'Bot') return skip('Bot comments never run a command.');
  if (!WRITE_ROLES.has(await permission(api, ctx.repo, user.login))) return reject(`@${user.login} needs write, maintain, or admin permission to run \`/${command.verb}\`.`);
  const { data: pr } = await api.request('GET', `/repos/${ctx.repo}/pulls/${event.issue.number}`);
  if (pr.state !== 'open') return reject('the pull request is not open.');
  if (!sameRepo(pr)) return reject('pull requests from forks are not run.');
  const sha = pr.head.sha;
  const byName = new Map(roots.map((root) => [root.name, root]));

  if (command.verb === 'unlock') {
    const [name, lockId] = command.args;
    if (!byName.has(name) || !LOCK_ID.test(lockId ?? '') || command.args.length !== 2) return reject('usage: `/unlock <root> <lock-id>` with a configured root and the lock ID from the error.');
    return { outputs: output('unlock', [byName.get(name)], pr.number, sha, { 'lock-id': lockId }), reply: `Terraform: unlocking \`${name}\`. ${ctx.runUrl}` };
  }

  const unknown = command.args.filter((name) => !byName.has(name));
  if (unknown.length) return reject(`unknown root ${unknown.map((name) => `\`${name}\``).join(', ')}. Roots: ${roots.map((root) => `\`${root.name}\``).join(', ')}.`);
  const named = command.args.map((name) => byName.get(name));

  if (command.verb === 'plan') {
    const selected = named.length ? named : changedRoots(roots, await prFiles(api, ctx.repo, pr.number), ctx['always-plan-pattern']);
    if (selected.length === 0) return reject('no Terraform root changed in this pull request; name one: `/plan <root>`.');
    return { outputs: output('plan', selected, pr.number, sha), reply: `Terraform: planning ${selected.map((root) => `\`${root.name}\``).join(', ')} on \`${sha.slice(0, 7)}\`. ${ctx.runUrl}` };
  }

  const required = Number(ctx['required-approvals'] || '0');
  if (!Number.isInteger(required) || required < 0) throw new Error(`Invalid required-approvals: ${ctx['required-approvals']}`);
  if (required > 0) {
    const approvals = countApprovals(await api.paginate(`/repos/${ctx.repo}/pulls/${pr.number}/reviews`));
    if (approvals < required) return reject(`\`/apply\` needs ${required} approval(s); the pull request has ${approvals}.`);
  }
  const statuses = latestStatuses(await api.paginate(`/repos/${ctx.repo}/commits/${sha}/statuses`));
  const planned = (root) => statuses.get(PLAN_CONTEXT(root.name));
  let selected;
  if (named.length) {
    const missing = named.filter((root) => planned(root)?.state !== 'success');
    if (missing.length) return reject(`no successful plan of ${missing.map((root) => `\`${root.name}\``).join(', ')} on the head \`${sha.slice(0, 7)}\`; run \`/plan\` first.`);
    selected = named;
  } else {
    selected = roots.filter((root) => planned(root)?.state === 'success' && !String(planned(root).description ?? '').startsWith(NO_CHANGES));
    if (selected.length === 0) return reject(`no successful plan with changes on the head \`${sha.slice(0, 7)}\`; run \`/plan\` first.`);
  }
  return { outputs: output('apply', selected, pr.number, sha), reply: `Terraform: applying ${selected.map((root) => `\`${root.name}\``).join(', ')} from the plan of \`${sha.slice(0, 7)}\`. ${ctx.runUrl}` };
}

const REDACTIONS = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[redacted private key]'],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[redacted AWS key id]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g, '[redacted GitHub token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}\b/g, '[redacted GitHub token]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '[redacted Slack token]'],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[redacted API key]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[redacted JWT]'],
  [/((?:password|passwd|secret|token|api_key|apikey|private_key|client_secret|access_key)[A-Za-z0-9_]*"?\s*[:=]\s*")(?!\(sensitive value\)|\(known after apply\))[^"\n]{4,}(")/gi, '$1[redacted]$2']
];

// Defence in depth: values Terraform did not mark sensitive but that look like credentials.
export function redact(text) {
  return REDACTIONS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
}

export function summaryLine(summary) {
  if (!summary) return '';
  const { add = 0, change = 0, destroy = 0, replace = 0, imports = 0 } = summary;
  if (add + change + destroy + replace + imports === 0) return NO_CHANGES;
  const parts = [`${add} to add`, `${change} to change`, `${destroy} to destroy`];
  if (replace) parts.push(`${replace} to replace`);
  if (imports) parts.push(`${imports} to import`);
  return parts.join(', ');
}

const TITLES = { plan: 'Plan', apply: 'Apply', unlock: 'Unlock' };
const ICONS = { changes: '🟡', 'no-changes': '🟢', success: '🟢', failure: '🔴' };

// Markdown body of a plan, apply, or unlock comment; the output is truncated to fit a comment.
export function renderBody({ kind, root, outcome, text, summary, sha, runUrl, maxChars = DEFAULT_MAX_CHARS, marker = '' }) {
  const title = `${ICONS[outcome] ?? '⚪'} Terraform ${TITLES[kind] ?? kind}: \`${root}\``;
  const line = kind === 'plan' && outcome !== 'failure' ? summaryLine(summary) : outcome === 'failure' ? 'Failed' : 'Succeeded';
  let body = redact(text ?? '').replace(/\u001b\[[0-9;]*m/g, '').trim();
  const header = `${marker ? `${marker}\n` : ''}### ${title}\n\n**${line}** on \`${sha.slice(0, 7)}\`${runUrl ? ` · [run](${runUrl})` : ''}`;
  const footer = kind === 'plan' && outcome === 'changes'
    ? `\nComment \`/apply ${root}\` (or \`/apply\` for every planned root) to apply this plan. A new push needs a new plan.`
    : '';
  const budget = maxChars - header.length - footer.length - 200;
  let note = '';
  if (body.length > budget) {
    body = body.slice(0, Math.max(0, budget));
    note = `\n\n_Output truncated; the full output is in the [run](${runUrl})._`;
  }
  const fence = body.includes('```') ? '````' : '```';
  const details = body ? `\n\n<details${outcome === 'failure' ? ' open' : ''}><summary>Output</summary>\n\n${fence}text\n${body}\n${fence}${note}\n</details>` : '';
  return `${header}${details}\n${footer}`.trimEnd() + '\n';
}

export const markerFor = (kind, root) => `<!-- terraform:${kind}:${root} -->`;

export function render(ctx) {
  const text = ctx['text-file'] && existsSync(ctx['text-file']) ? readFileSync(ctx['text-file'], 'utf8') : '';
  const summary = ctx['summary-file'] && existsSync(ctx['summary-file']) ? JSON.parse(readFileSync(ctx['summary-file'], 'utf8')) : null;
  const marker = ctx.kind === 'plan' ? markerFor('plan', ctx.root) : '';
  const body = renderBody({
    kind: ctx.kind, root: ctx.root, outcome: ctx.outcome, text, summary, sha: ctx.sha, runUrl: ctx.runUrl,
    maxChars: Number(ctx['max-chars'] || DEFAULT_MAX_CHARS), marker
  });
  writeFileSync(ctx['body-file'], body);
  const description = ctx.kind === 'plan' && ctx.outcome !== 'failure' ? summaryLine(summary) : ctx.outcome === 'failure' ? 'Failed' : 'Succeeded';
  return { outputs: { description: description.slice(0, 140) } };
}

// Updates the comment that carries `marker`, or creates one; without a marker always creates.
export async function comment(ctx, api) {
  const number = prNumber(ctx);
  const body = readFileSync(ctx['body-file'], 'utf8');
  if (ctx.marker) {
    const existing = (await api.paginate(`/repos/${ctx.repo}/issues/${number}/comments`))
      .find((item) => item.user?.type === 'Bot' && item.body?.startsWith(ctx.marker));
    if (existing) {
      await api.request('PATCH', `/repos/${ctx.repo}/issues/comments/${existing.id}`, { body });
      return { outputs: { 'comment-id': String(existing.id) } };
    }
  }
  const { data } = await api.request('POST', `/repos/${ctx.repo}/issues/${number}/comments`, { body });
  return { outputs: { 'comment-id': String(data.id) } };
}

export async function status(ctx, api) {
  if (!SHA.test(ctx.sha)) throw new Error(`Invalid sha: ${ctx.sha}`);
  if (!['pending', 'success', 'failure', 'error'].includes(ctx.state)) throw new Error(`Invalid state: ${ctx.state}`);
  await api.request('POST', `/repos/${ctx.repo}/statuses/${ctx.sha}`, {
    state: ctx.state, context: ctx.context, description: ctx.description.slice(0, 140), target_url: ctx.runUrl || undefined
  });
  return { outputs: {} };
}

function prNumber(ctx) {
  const value = ctx['pr-number'].replace(/^#/, '');
  if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`Invalid pull request number: ${ctx['pr-number']}`);
  return Number(value);
}

export async function run(ctx, api, event) {
  switch (ctx.command) {
    case 'context': {
      const result = await context(ctx, api, event);
      if (result.reply && event?.issue?.number) {
        await api.request('POST', `/repos/${ctx.repo}/issues/${event.issue.number}/comments`, { body: result.reply });
      }
      return result;
    }
    case 'render': return render(ctx);
    case 'comment': return comment(ctx, api);
    case 'status': return status(ctx, api);
    default: throw new Error(`Unknown command: ${ctx.command}`);
  }
}

function writeOutputs(file, outputs) {
  if (!file) return;
  for (const [key, value] of Object.entries(outputs ?? {})) {
    const delimiter = `EOF_${Math.random().toString(36).slice(2)}`;
    appendFileSync(file, `${key}<<${delimiter}\n${value}\n${delimiter}\n`);
  }
}

async function main() {
  const ctx = readContext();
  const event = ctx.eventPath && existsSync(ctx.eventPath) ? JSON.parse(readFileSync(ctx.eventPath, 'utf8')) : {};
  const api = createClient({ token: process.env.GITHUB_TOKEN ?? '', apiUrl: process.env.GITHUB_API_URL || undefined });
  const result = await run(ctx, api, event);
  writeOutputs(ctx['output-file'] || process.env.GITHUB_OUTPUT, result.outputs);
  if (result.notice) console.log(`::notice::${result.notice.replace(/\r?\n/g, ' ')}`);
  for (const line of result.summary ?? []) console.log(line);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exit(1);
  });
}
