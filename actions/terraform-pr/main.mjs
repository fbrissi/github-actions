#!/usr/bin/env node
// Pull request side of the Terraform workflow: resolves which roots a pull request or a `/plan`, `/apply`, or
// `/unlock` comment runs on (with the permission, approval, and plan gates), renders the plan and apply comments
// with secrets redacted, and publishes comments and commit statuses. Every GitHub call goes through the injected
// client so the commands are testable.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createClient } from '../ai-delivery/github.mjs';
import { newestPerWorkflow } from '../pr-gate/main.mjs';
import { paginateKey } from '../pr-gate/review-facts.mjs';

const NAMES = [
  'command', 'roots', 'always-plan-pattern', 'required-approvals', 'pr-number', 'sha', 'root', 'kind', 'outcome',
  'text-file', 'summary-file', 'body-file', 'marker', 'state', 'description', 'context', 'output-file', 'max-chars',
  'plan-sha256', 'ignored-checks', 'require-green-checks', 'apply-approvers', 'apply-without-approval',
  'apply-force-users'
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
// The merge gate: one status per head that turns green only when no root changed, every plan has no changes, or every
// root with changes was applied on the head. Repositories require it in their ruleset.
export const GATE_CONTEXT = 'terraform';
export const NO_ROOT_CHANGED = 'No Terraform root changed';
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

// The dash phones type for `--` is accepted too.
const FORCE = /^(?:--|\u2014)force$/;

// First line of a comment: `/plan [root...]`, `/apply [root...] [--force <reason>]`, or `/unlock <root> <lock-id>`.
// Everything after `--force` is the reason.
export function parseCommand(body = '') {
  const line = body.replace(/\r/g, '').split('\n')[0].trim();
  const match = COMMAND.exec(line);
  if (!match) return null;
  const args = (match[2] ?? '').split(/\s+/).filter(Boolean);
  const at = match[1] === 'apply' ? args.findIndex((arg) => FORCE.test(arg)) : -1;
  if (at < 0) return { verb: match[1], args };
  return { verb: match[1], args: args.slice(0, at), force: { reason: args.slice(at + 1).join(' ') } };
}

const reject = (reason) => ({ outputs: { mode: 'skip', roots: '[]' }, reply: `Terraform: ${reason}`, notice: reason });
const skip = (reason) => ({ outputs: { mode: 'skip', roots: '[]' }, notice: reason });

// Write access: a built-in role, or a custom role whose base permission is write or admin.
async function canWrite(api, repo, user) {
  const { data } = await api.request('GET', `/repos/${repo}/collaborators/${encodeURIComponent(user)}/permission`);
  return WRITE_ROLES.has(data?.role_name ?? '') || ['write', 'admin'].includes(data?.permission ?? '');
}

// People whose latest review is an approval of `sha` (a review of an older commit does not count).
export function approvers(reviews, sha) {
  const latest = new Map();
  for (const review of reviews) {
    if (!review.user || review.user.type === 'Bot') continue;
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) continue;
    latest.set(review.user.login, review);
  }
  return [...latest.values()].filter((review) => review.state === 'APPROVED' && review.commit_id === sha).map((review) => review.user.login);
}

async function countApprovals(api, repo, number, sha) {
  let count = 0;
  for (const login of approvers(await api.paginate(`/repos/${repo}/pulls/${number}/reviews`), sha)) {
    if (await canWrite(api, repo, login)) count += 1;
  }
  return count;
}

// `apply-approvers` and `apply-without-approval`: GitHub logins separated by newlines or commas, compared lowercased.
export function parseLogins(raw = '') {
  return [...new Set(String(raw).split(/[\n,]/).map((item) => item.trim().replace(/^@/, '').toLowerCase()).filter(Boolean))];
}

// Approver gate of `/apply` and `/unlock`: off while both lists are empty. A commenter in `apply-without-approval`
// passes; anyone else needs the latest review of someone in `apply-approvers` (not the commenter, with write access)
// to be an approval of the head commit. Returns the rejection reason, or an empty string.
export async function approverGate(ctx, api, number, sha, verb, commenter) {
  const allowed = parseLogins(ctx['apply-approvers']);
  const direct = parseLogins(ctx['apply-without-approval']);
  if (allowed.length === 0 && direct.length === 0) return '';
  const login = String(commenter ?? '').toLowerCase();
  if (direct.includes(login)) return '';
  const others = allowed.filter((approver) => approver !== login);
  if (others.length === 0) {
    const who = direct.length ? ` Only ${direct.map((name) => `@${name}`).join(', ')} may run it without an approval.` : '';
    return `\`/${verb}\` by @${commenter} needs an approval of \`${sha.slice(0, 7)}\` from an approver other than the commenter, and \`apply-approvers\` lists none.${who}`;
  }
  const reviews = await api.paginate(`/repos/${ctx.repo}/pulls/${number}/reviews`);
  for (const approver of approvers(reviews, sha)) {
    if (others.includes(approver.toLowerCase()) && (await canWrite(api, ctx.repo, approver))) return '';
  }
  const from = others.length === 1 ? `@${others[0]}` : `one of ${others.map((name) => `@${name}`).join(', ')}`;
  return `\`/${verb}\` by @${commenter} needs an approval of \`${sha.slice(0, 7)}\` from ${from}.`;
}

async function isAdmin(api, repo, user) {
  const { data } = await api.request('GET', `/repos/${repo}/collaborators/${encodeURIComponent(user)}/permission`);
  return data?.permission === 'admin';
}

// `/apply --force <reason>`: only a repository admin in `apply-force-users` skips the checks gate, and nothing else.
// GitHub shows who may bypass a ruleset only to its administrators, so the list is explicit. It may come from a
// repository variable, which anyone with write access can edit, so the list alone is not enough.
// Returns the rejection reason, or an empty string.
export async function forceGate(api, ctx, roots, commenter, reason) {
  const users = parseLogins(ctx['apply-force-users']);
  if (users.length === 0) return '`/apply --force` is off: `apply-force-users` lists nobody.';
  if (!users.includes(String(commenter ?? '').toLowerCase())) return `@${commenter} cannot use \`/apply --force\`; only ${users.map((name) => `@${name}`).join(', ')} can.`;
  if (!(await isAdmin(api, ctx.repo, commenter))) return `@${commenter} needs admin permission on the repository to use \`/apply --force\`.`;
  if (!reason) return 'usage: `/apply [root...] --force <reason>`.';
  // `--force stacks fix` would apply every root instead of one.
  const first = reason.split(' ')[0];
  if (roots.length > 1 && roots.some((root) => root.name === first)) return `the reason starts with the root \`${first}\`; roots go before \`--force\`: \`/apply ${first} --force <reason>\`.`;
  return '';
}

// The reason inside a code span: no mention, link, or markup of the comment runs in the reply.
const quoteReason = (reason) => `\`${reason.replace(/[`\p{C}]/gu, ' ').trim().slice(0, MAX_REASON)}\``;

// Commits of the base branch that the head does not have.
async function behindBy(api, repo, pr) {
  const { data: branch } = await api.request('GET', `/repos/${repo}/branches/${pr.base.ref.split('/').map(encodeURIComponent).join('/')}`);
  const { data } = await api.request('GET', `/repos/${repo}/compare/${branch.commit.sha}...${pr.head.sha}`);
  return Number(data?.behind_by ?? 0);
}

const PLAN_HASH = /sha256:([0-9a-f]{32,64})/;
export const planHash = (status) => PLAN_HASH.exec(String(status?.description ?? ''))?.[1] ?? '';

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
    if (selected.length === 0) return { ...skip('No Terraform root changed.'), gate: { sha: pr.head.sha, state: 'success', description: NO_ROOT_CHANGED } };
    return { outputs: output('plan', selected, pr.number, pr.head.sha), queue: { kind: 'plan', roots: selected, sha: pr.head.sha }, summary: [`plan: ${selected.map((root) => root.name).join(', ')}`] };
  }
  if (ctx.eventName !== 'issue_comment') return skip(`${ctx.eventName} is not handled.`);
  if (event.action !== 'created' || !event.issue?.pull_request) return skip('Not a new pull request comment.');
  const command = parseCommand(event.comment?.body);
  if (!command) return skip('Not a Terraform command.');
  const user = event.comment.user ?? {};
  if (user.type === 'Bot') return skip('Bot comments never run a command.');
  if (!(await canWrite(api, ctx.repo, user.login))) return reject(`@${user.login} needs write, maintain, or admin permission to run \`/${command.verb}\`.`);
  const { data: pr } = await api.request('GET', `/repos/${ctx.repo}/pulls/${event.issue.number}`);
  if (pr.state !== 'open') return reject('the pull request is not open.');
  if (!sameRepo(pr)) return reject('pull requests from forks are not run.');
  const sha = pr.head.sha;
  const byName = new Map(roots.map((root) => [root.name, root]));

  if (command.verb === 'unlock') {
    const [name, lockId] = command.args;
    if (!byName.has(name) || !LOCK_ID.test(lockId ?? '') || command.args.length !== 2) return reject('usage: `/unlock <root> <lock-id>` with a configured root and the lock ID from the error.');
    const denied = await approverGate(ctx, api, pr.number, sha, 'unlock', user.login);
    if (denied) return reject(denied);
    return { outputs: output('unlock', [byName.get(name)], pr.number, sha, { 'lock-id': lockId }), reply: `Terraform: unlocking \`${name}\`. ${ctx.runUrl}` };
  }

  const unknown = command.args.filter((name) => !byName.has(name));
  if (unknown.length) return reject(`unknown root ${unknown.map((name) => `\`${name}\``).join(', ')}. Roots: ${roots.map((root) => `\`${root.name}\``).join(', ')}.`);
  const named = command.args.map((name) => byName.get(name));

  if (command.verb === 'plan') {
    const selected = named.length ? named : changedRoots(roots, await prFiles(api, ctx.repo, pr.number), ctx['always-plan-pattern']);
    if (selected.length === 0) return reject('no Terraform root changed in this pull request; name one: `/plan <root>`.');
    return { outputs: output('plan', selected, pr.number, sha), queue: { kind: 'plan', roots: selected, sha }, reply: `Terraform: planning ${selected.map((root) => `\`${root.name}\``).join(', ')} on \`${sha.slice(0, 7)}\` (queued behind other runs of the same root). ${ctx.runUrl}` };
  }

  const refused = command.force ? await forceGate(api, ctx, roots, user.login, command.force.reason) : '';
  if (refused) return reject(refused);
  const denied = await approverGate(ctx, api, pr.number, sha, 'apply', user.login);
  if (denied) return reject(denied);
  const required = Number(ctx['required-approvals'] || '0');
  if (!Number.isInteger(required) || required < 0) throw new Error(`Invalid required-approvals: ${ctx['required-approvals']}`);
  if (required > 0) {
    const approvals = await countApprovals(api, ctx.repo, pr.number, sha);
    if (approvals < required) return reject(`\`/apply\` needs ${required} approval(s) of \`${sha.slice(0, 7)}\` by people with write access; it has ${approvals}.`);
  }
  const behind = await behindBy(api, ctx.repo, pr);
  if (behind > 0) return reject(`the head is ${behind} commit(s) behind \`${pr.base.ref}\`; update the branch (the push plans it again) so the plan cannot revert what \`${pr.base.ref}\` already applied.`);
  const statuses = latestStatuses(await api.paginate(`/repos/${ctx.repo}/commits/${sha}/statuses`));
  const checks = await checksGate(ctx, api, sha, statuses);
  if (checks.reason && !command.force) return reject(checks.reason);
  const planned = (root) => statuses.get(PLAN_CONTEXT(root.name));
  // An apply deletes its saved plan, so a root already applied on this head is never applied again from it.
  // A newer plan of the same head re-opens it.
  const applied = (root) => {
    const apply = statuses.get(APPLY_CONTEXT(root.name));
    return apply?.state === 'success' && String(apply.created_at ?? '') >= String(planned(root)?.created_at ?? '');
  };
  let selected;
  if (named.length) {
    const done = named.filter(applied);
    if (done.length) return reject(`${done.map((root) => `\`${root.name}\``).join(', ')} already applied on the head \`${sha.slice(0, 7)}\`; push a change or \`/plan\` again to apply it once more.`);
    const missing = named.filter((root) => planned(root)?.state !== 'success');
    if (missing.length) return reject(`no successful plan of ${missing.map((root) => `\`${root.name}\``).join(', ')} on the head \`${sha.slice(0, 7)}\`; run \`/plan\` first.`);
    selected = named;
  } else {
    selected = roots.filter((root) => !applied(root) && planned(root)?.state === 'success' && !String(planned(root).description ?? '').startsWith(NO_CHANGES));
    if (selected.length === 0) return reject(`no successful plan with changes on the head \`${sha.slice(0, 7)}\`; run \`/plan\` first.`);
  }
  const unhashed = selected.filter((root) => !planHash(planned(root)));
  if (unhashed.length) return reject(`the plan status of ${unhashed.map((root) => `\`${root.name}\``).join(', ')} has no plan hash; run \`/plan\` again.`);
  const withHash = selected.map((root) => ({ ...root, 'plan-sha256': planHash(planned(root)) }));
  const forced = command.force
    ? `Forced by @${user.login}, reason: ${quoteReason(command.force.reason)}. ${checks.reason ? `Checks gate skipped: ${checks.reason}` : 'The checks gate had nothing to skip.'}`
    : '';
  return {
    outputs: output('apply', withHash, pr.number, sha), queue: { kind: 'apply', roots: selected, sha },
    reply: `Terraform: applying ${selected.map((root) => `\`${root.name}\``).join(', ')} from the plan of \`${sha.slice(0, 7)}\` (queued behind other runs of the same root). ${ctx.runUrl}${forced ? `\n\n${forced}` : ''}`,
    summary: forced ? [forced] : undefined
  };
}

// Check runs and statuses of this workflow: its jobs (callers prefix the names, and GitHub shows the
// `${{ matrix.root.name }}` placeholder for skipped matrix jobs) and its commit statuses.
const OWN_CHECK_RUN = /(?:^|\s\/\s)Terraform \/ (?:context|(?:plan|check|apply|unlock|gate) .+)$/;
const OWN_STATUS = /^terraform(?:\/(?:plan|apply)\/.+)?$/;
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);
const MAX_LISTED = 10;
const MAX_REASON = 300;

// Opt-in flag: only `true`, `1`, `yes`, or `on` turn it on (empty is off).
export const enabled = (value) => /^(?:true|1|yes|on)$/i.test(String(value ?? '').trim());

// `ignored-checks`: regular expressions separated by newlines or commas.
export function parseIgnored(raw = '') {
  return String(raw).split(/[\n,]/).map((item) => item.trim()).filter(Boolean).map((source) => {
    try {
      return new RegExp(source);
    } catch (error) {
      throw new Error(`ignored-checks has an invalid regular expression \`${source}\`: ${error.message}`);
    }
  });
}

// Check runs and latest statuses of the head that are not green, without this workflow's own.
export function blockingChecks(checkRuns, statuses, ignored = []) {
  const skipped = (name, own) => own.test(name) || ignored.some((pattern) => pattern.test(name));
  const running = [];
  const failed = [];
  for (const run of checkRuns) {
    if (skipped(run.name ?? '', OWN_CHECK_RUN)) continue;
    if (run.status !== 'completed') running.push(run.name);
    else if (FAILED_CONCLUSIONS.has(run.conclusion)) failed.push(run.name);
  }
  for (const status of statuses.values()) {
    if (skipped(status.context ?? '', OWN_STATUS)) continue;
    if (status.state === 'pending') running.push(status.context);
    else if (['failure', 'error'].includes(status.state)) failed.push(status.context);
  }
  return { running, failed };
}

// Every check run of a commit (the endpoint returns an object, so the shared paginate does not apply).
async function listCheckRuns(api, repo, sha) {
  const runs = [];
  for (let page = 1; ; page += 1) {
    const { data } = await api.request('GET', `/repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`);
    const items = Array.isArray(data?.check_runs) ? data.check_runs : [];
    runs.push(...items);
    if (items.length < 100 || runs.length >= Number(data?.total_count ?? 0)) return runs;
  }
}

const listNames = (names) => {
  const shown = names.slice(0, MAX_LISTED).map((name) => `\`${name}\``).join(', ');
  return names.length > MAX_LISTED ? `${shown} and ${names.length - MAX_LISTED} more` : shown;
};

// `/apply` waits for the other checks of the head: a check run that is not completed or did not pass, or a
// failing or pending status, refuses it. Only the newest run of a job counts, as in the merge gate, so a cancelled run
// that a newer one replaced blocks nothing; the workflow of a check run is only known from its workflow run. A token that
// cannot read either (403) refuses too: the gate cannot tell that the checks are green.
async function checksGate(ctx, api, sha, statuses) {
  if (!enabled(ctx['require-green-checks'])) return {};
  let ignored;
  try {
    ignored = parseIgnored(ctx['ignored-checks']);
  } catch (error) {
    return { reason: error.message };
  }
  let checkRuns;
  try {
    checkRuns = newestPerWorkflow(await listCheckRuns(api, ctx.repo, sha),
      await paginateKey(api, `/repos/${ctx.repo}/actions/runs?head_sha=${sha}`, 'workflow_runs'));
  } catch (error) {
    if (error.status !== 403) throw error;
    return { reason: '`/apply` cannot read the checks of the head; the token needs `checks: read` and `actions: read`.' };
  }
  const { running, failed } = blockingChecks(checkRuns, statuses, ignored);
  if (!running.length && !failed.length) return {};
  const parts = [];
  if (failed.length) parts.push(`failed: ${listNames(failed)}`);
  if (running.length) parts.push(`still running: ${listNames(running)}`);
  return { reason: `\`/apply\` needs the other checks of \`${sha.slice(0, 7)}\` to pass first; ${parts.join('; ')}.` };
}

const rootList = (roots) => roots.map((root) => root.name).join(', ');

// The merge gate of a head from its statuses: every root with a plan status on the head counts, so a `/plan` of
// one root cannot hide another root's failed plan or pending apply. A root is done when its plan has no changes or
// its latest apply succeeded after its latest plan (the rule `/apply` uses).
export function gateState(roots, statuses) {
  const plan = (root) => statuses.get(PLAN_CONTEXT(root.name));
  const apply = (root) => statuses.get(APPLY_CONTEXT(root.name));
  const afterPlan = (root) => apply(root) && String(apply(root).created_at ?? '') >= String(plan(root)?.created_at ?? '');
  const planned = roots.filter(plan);
  if (planned.length === 0) return { state: 'success', description: NO_ROOT_CHANGED };
  const planFailed = planned.filter((root) => ['failure', 'error'].includes(plan(root).state));
  if (planFailed.length) return { state: 'failure', description: `Plan failed: ${rootList(planFailed)}` };
  const planning = planned.filter((root) => plan(root).state !== 'success');
  if (planning.length) return { state: 'pending', description: `Planning: ${rootList(planning)}` };
  const changed = planned.filter((root) => !String(plan(root).description ?? '').startsWith(NO_CHANGES));
  const applyFailed = changed.filter((root) => afterPlan(root) && ['failure', 'error'].includes(apply(root).state));
  if (applyFailed.length) return { state: 'failure', description: `Apply failed: ${rootList(applyFailed)}` };
  const applied = changed.filter((root) => afterPlan(root) && apply(root).state === 'success');
  const left = changed.filter((root) => !applied.includes(root));
  if (left.length) {
    return { state: 'pending', description: applied.length ? `Apply required: ${rootList(left)}` : 'Apply required: comment /apply' };
  }
  return { state: 'success', description: applied.length ? `Applied: ${rootList(applied)}` : NO_CHANGES };
}

// Sets the `terraform` merge gate of the head from its statuses (after the plan and after the apply jobs).
export async function gate(ctx, api) {
  if (!SHA.test(ctx.sha)) throw new Error(`Invalid sha: ${ctx.sha}`);
  const roots = parseRoots(ctx.roots);
  const result = gateState(roots, latestStatuses(await api.paginate(`/repos/${ctx.repo}/commits/${ctx.sha}/statuses`)));
  await postGate(ctx, api, { sha: ctx.sha, ...result });
  return { outputs: { state: result.state, description: result.description }, summary: [`${GATE_CONTEXT}: ${result.state} (${result.description})`] };
}

async function postGate(ctx, api, { sha, state, description }) {
  await api.request('POST', `/repos/${ctx.repo}/statuses/${sha}`, {
    state, context: GATE_CONTEXT, description: description.slice(0, 140), target_url: ctx.runUrl || undefined
  });
}

// Marks each selected root as queued, so a run that concurrency drops before it starts stays visible as pending.
async function markQueued(ctx, api, queue) {
  const context = queue.kind === 'plan' ? PLAN_CONTEXT : APPLY_CONTEXT;
  for (const root of queue.roots) {
    await api.request('POST', `/repos/${ctx.repo}/statuses/${queue.sha}`, {
      state: 'pending', context: context(root.name), description: 'Queued', target_url: ctx.runUrl || undefined
    });
  }
  if (queue.kind === 'plan') await postGate(ctx, api, { sha: queue.sha, state: 'pending', description: 'Planning' });
}

// Fails unless the pull request is still open with `sha` as its head (an apply may wait long for reviewers).
export async function verifyHead(ctx, api) {
  if (!SHA.test(ctx.sha)) throw new Error(`Invalid sha: ${ctx.sha}`);
  const { data: pr } = await api.request('GET', `/repos/${ctx.repo}/pulls/${prNumber(ctx)}`);
  if (pr.state !== 'open') throw new Error('The pull request is no longer open.');
  if (pr.head.sha !== ctx.sha) throw new Error(`The head moved to ${pr.head.sha.slice(0, 7)} after /apply; comment /apply again after the new plan.`);
  return { outputs: {} };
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

// Every exact value the job loaded as a secret (load-secret.sh) or holds as AWS credentials, longest first.
export function knownSecrets(env = process.env) {
  const values = [env.AWS_SECRET_ACCESS_KEY, env.AWS_SESSION_TOKEN];
  const file = env.RUNNER_TEMP ? `${env.RUNNER_TEMP}/terraform-secret-values` : '';
  if (file && existsSync(file)) values.push(...readFileSync(file, 'utf8').split('\n'));
  return [...new Set(values.filter((value) => value && value.length >= 4))].sort((a, b) => b.length - a.length);
}

// A value as Terraform prints it in an HCL string, and as JSON escapes it.
const escapedForms = (value) => [
  value,
  value.replace(/\\|"|\$\{|%\{/g, (match) => ({ '\\': '\\\\', '"': '\\"', '${': '$${', '%{': '%%{' })[match]),
  JSON.stringify(value).slice(1, -1)
];

// Loaded secret values first (raw and escaped), then values Terraform did not mark sensitive but that look like
// credentials.
export function redact(text, secrets = []) {
  const forms = [...new Set(secrets.flatMap(escapedForms))].sort((a, b) => b.length - a.length);
  const exact = forms.reduce((result, value) => result.split(value).join('[redacted secret]'), text);
  return REDACTIONS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), exact);
}

export function summaryLine(summary) {
  if (!summary) return '';
  const { add = 0, change = 0, destroy = 0, replace = 0, imports = 0, forget = 0, outputs = 0 } = summary;
  if (add + change + destroy + replace + imports + forget + outputs === 0) return NO_CHANGES;
  const parts = [`${add} to add`, `${change} to change`, `${destroy} to destroy`];
  if (replace) parts.push(`${replace} to replace`);
  if (imports) parts.push(`${imports} to import`);
  if (forget) parts.push(`${forget} to forget`);
  if (outputs) parts.push(`${outputs} output(s) to change`);
  return parts.join(', ');
}

// A fence longer than any backtick run in the text, so the output cannot close it.
export function fenceFor(text) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  return '`'.repeat(longest + 1);
}

// Terraform's change markers (`+`, `-`, `~`, `-/+`, `+/-`) moved to column 0 so a ```diff fence colors them; `~` and
// the replacements become `!` (changed). The content keeps its column; `#` comments, `<=` reads, and other lines stay.
const MARKER = /^( *)(-\/\+|\+\/-|[+~-])(?= |$)/;
const DIFF_MARKS = { '+': '+', '-': '-', '~': '!', '-/+': '!', '+/-': '!' };
// Terraform indents `+`, `-`, and `~` (only `-/+` and `+/-` start at column 0), so any other line that starts with a
// diff marker character (for example `terraform init`'s "- Reusing version ...") is shifted one column to stay
// uncolored.
export function diffMarkers(text) {
  return text.split('\n').map((line) => {
    const match = MARKER.exec(line);
    if (match && (match[1] || match[2].length > 1)) {
      const width = match[1].length + match[2].length;
      return `${DIFF_MARKS[match[2]]}${' '.repeat(width - 1)}${line.slice(width)}`;
    }
    return /^[-+!@<>]/.test(line) ? ` ${line}` : line;
  }).join('\n');
}

const DIFF_KINDS = new Set(['plan', 'check']);
const TITLES = { plan: 'Plan', check: 'Plan to apply', apply: 'Apply', unlock: 'Unlock' };
const ICONS = { changes: '🟡', 'no-changes': '🟢', success: '🟢', failure: '🔴' };

// Markdown body of a plan, apply, or unlock comment; the output is truncated to fit a comment.
export function renderBody({ kind, root, outcome, text, summary, sha, runUrl, maxChars = DEFAULT_MAX_CHARS, marker = '', secrets = [], planSha256 = '' }) {
  const title = `${ICONS[outcome] ?? '⚪'} Terraform ${TITLES[kind] ?? kind}: \`${root}\``;
  const line = kind === 'plan' && outcome !== 'failure' ? summaryLine(summary) : outcome === 'failure' ? 'Failed' : kind === 'check' ? 'Saved plan verified; this is what the apply will run' : 'Succeeded';
  let body = redact(text ?? '', secrets).replace(/\u001b\[[0-9;]*m/g, '');
  const language = DIFF_KINDS.has(kind) ? 'diff' : 'text';
  if (language === 'diff') body = diffMarkers(body);
  body = body.trim();
  const hash = planSha256 ? ` · plan \`sha256:${planSha256}\`` : '';
  const header = `${marker ? `${marker}\n` : ''}### ${title}\n\n**${line}** on \`${sha.slice(0, 7)}\`${hash}${runUrl ? ` · [colored output in the run log](${runUrl})` : ''}`;
  const footer = kind === 'plan' && outcome === 'changes'
    ? `\nComment \`/apply ${root}\` (or \`/apply\` for every planned root) to apply this plan. A new push needs a new plan.`
    : '';
  const budget = maxChars - header.length - footer.length - 200;
  let note = '';
  if (body.length > budget) {
    body = body.slice(0, Math.max(0, budget));
    note = `\n\n_Output truncated; the full, colored output is in the [run log](${runUrl})._`;
  }
  const fence = fenceFor(body);
  const details = body ? `\n\n<details${outcome === 'failure' ? ' open' : ''}><summary>Output</summary>\n\n${fence}${language}\n${body}\n${fence}${note}\n</details>` : '';
  return `${header}${details}\n${footer}`.trimEnd() + '\n';
}

export const markerFor = (kind, root) => `<!-- terraform:${kind}:${root} -->`;

export function render(ctx, env = process.env) {
  const text = ctx['text-file'] && existsSync(ctx['text-file']) ? readFileSync(ctx['text-file'], 'utf8') : '';
  const summary = ctx['summary-file'] && existsSync(ctx['summary-file']) ? JSON.parse(readFileSync(ctx['summary-file'], 'utf8')) : null;
  const marker = ctx.kind === 'plan' ? markerFor('plan', ctx.root) : '';
  const planSha256 = /^[0-9a-f]{32,64}$/.test(ctx['plan-sha256']) ? ctx['plan-sha256'] : '';
  const body = renderBody({
    kind: ctx.kind, root: ctx.root, outcome: ctx.outcome, text, summary, sha: ctx.sha, runUrl: ctx.runUrl,
    maxChars: Number(ctx['max-chars'] || DEFAULT_MAX_CHARS), marker, secrets: knownSecrets(env), planSha256
  });
  writeFileSync(ctx['body-file'], body);
  let description = ctx.kind === 'plan' && ctx.outcome !== 'failure' ? summaryLine(summary) : ctx.outcome === 'failure' ? 'Failed' : 'Succeeded';
  // The plan status carries the hash of the saved plan; /apply refuses a plan file with another hash.
  if (ctx.kind === 'plan' && ctx.outcome !== 'failure' && planSha256) description = `${description.slice(0, 98)} · sha256:${planSha256.slice(0, 32)}`;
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
      if (result.queue) await markQueued(ctx, api, result.queue);
      if (result.gate) await postGate(ctx, api, result.gate);
      if (result.reply && event?.issue?.number) {
        await api.request('POST', `/repos/${ctx.repo}/issues/${event.issue.number}/comments`, { body: result.reply });
      }
      return result;
    }
    case 'render': return render(ctx);
    case 'comment': return comment(ctx, api);
    case 'status': return status(ctx, api);
    case 'verify-head': return verifyHead(ctx, api);
    case 'gate': return gate(ctx, api);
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
