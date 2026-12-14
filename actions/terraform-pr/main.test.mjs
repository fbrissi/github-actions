import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  approvers, changedRoots, comment, context, fenceFor, knownSecrets, latestStatuses, markerFor, parseCommand, parseRoots,
  planHash, redact, render, renderBody, run, status, summaryLine, verifyHead
} from './main.mjs';

const REPO = 'octo/infra';
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const HASH = 'c'.repeat(32);
const ROOTS = JSON.stringify([{ name: 'org', dir: 'org' }, { name: 'stacks', dir: './stacks/', paths: ['modules'] }, { name: 'top', dir: '.' }]);

function fakeApi(routes) {
  const calls = [];
  const api = {
    calls,
    async request(method, path, body) {
      calls.push({ method, path, body });
      for (const [routeMethod, pattern, handler] of routes) {
        const match = routeMethod === method && pattern.exec(path);
        if (match) return { status: 200, data: typeof handler === 'function' ? await handler(match, body) : handler, headers: new Headers() };
      }
      throw Object.assign(new Error(`${method} ${path} failed with 404`), { status: 404 });
    },
    async paginate(path) {
      return (await api.request('GET', path)).data;
    }
  };
  return api;
}

const pr = (overrides = {}) => ({
  number: 7, state: 'open', head: { sha: HEAD, repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } }, ...overrides
});
const ctxFor = (eventName, overrides = {}) => ({ repo: REPO, eventName, roots: ROOTS, 'always-plan-pattern': '^\\.github/workflows/', 'required-approvals': '0', runUrl: 'https://run', ...overrides });
const commentEvent = (body, user = { login: 'filipe', type: 'User' }) => ({ action: 'created', issue: { number: 7, pull_request: {} }, comment: { body, user } });
const routes = ({ role = 'write', roles = {}, files = ['org/main.tf'], statuses = [], reviews = [], pull = pr(), behind = 0 } = {}) => [
  ['GET', /\/collaborators\/([^/]+)\/permission$/, (match) => ({ role_name: roles[match[1]] ?? role, permission: roles[match[1]] ?? role })],
  ['GET', /\/branches\/main$/, { commit: { sha: BASE } }],
  ['GET', /\/compare\/b{40}\.\.\.a{40}$/, { behind_by: behind }],
  ['POST', /\/statuses\/[0-9a-f]{40}$/, {}],
  ['POST', /\/issues\/7\/comments$/, { id: 1 }],
  ['GET', /\/pulls\/7\/files/, files.map((filename) => ({ filename }))],
  ['GET', /\/pulls\/7\/reviews/, reviews],
  ['GET', /\/pulls\/7$/, pull],
  ['GET', /\/commits\/[0-9a-f]{40}\/statuses/, statuses]
];

describe('parseRoots', () => {
  it('normalizes directories and keeps extra keys', () => {
    const [org, stacks, top] = parseRoots(ROOTS);
    assert.equal(org.dir, 'org');
    assert.equal(stacks.dir, 'stacks');
    assert.deepEqual(stacks.paths, ['modules']);
    assert.equal(top.dir, '.');
  });

  it('rejects bad input', () => {
    assert.throws(() => parseRoots('nope'), /valid JSON/);
    assert.throws(() => parseRoots('[]'), /non-empty/);
    assert.throws(() => parseRoots('[{"name":"a b","dir":"x"}]'), /must match/);
    assert.throws(() => parseRoots('[{"name":"a","dir":"x"},{"name":"a","dir":"y"}]'), /twice/);
    assert.throws(() => parseRoots('[{"name":"a","dir":"../x"}]'), /inside/);
  });
});

describe('changedRoots', () => {
  const roots = parseRoots(ROOTS);
  it('selects roots by directory and extra paths', () => {
    assert.deepEqual(changedRoots(roots, ['modules/vpc/main.tf']).map((root) => root.name), ['stacks']);
    assert.deepEqual(changedRoots(roots, ['org/x.tf', 'README.md']).map((root) => root.name), ['org', 'top']);
    assert.deepEqual(changedRoots(roots, ['orga/x.tf']).map((root) => root.name), []);
  });
  it('selects every root on an always-plan match', () => {
    assert.equal(changedRoots(roots, ['.github/workflows/terraform.yml'], '^\\.github/workflows/').length, 3);
  });
});

describe('parseCommand', () => {
  it('reads the first line only', () => {
    assert.deepEqual(parseCommand('/apply org stacks\nthanks'), { verb: 'apply', args: ['org', 'stacks'] });
    assert.deepEqual(parseCommand('/plan'), { verb: 'plan', args: [] });
    assert.equal(parseCommand('please /apply'), null);
    assert.equal(parseCommand('/applyall'), null);
  });
});

describe('approvers and latestStatuses', () => {
  it('keeps the latest approval per person of the head commit and ignores bots', () => {
    const reviews = [
      { user: { login: 'a', type: 'User' }, state: 'APPROVED', commit_id: HEAD },
      { user: { login: 'a', type: 'User' }, state: 'CHANGES_REQUESTED', commit_id: HEAD },
      { user: { login: 'b', type: 'User' }, state: 'APPROVED', commit_id: HEAD },
      { user: { login: 'b', type: 'User' }, state: 'COMMENTED', commit_id: HEAD },
      { user: { login: 'c', type: 'User' }, state: 'APPROVED', commit_id: BASE },
      { user: { login: 'bot', type: 'Bot' }, state: 'APPROVED', commit_id: HEAD }
    ];
    assert.deepEqual(approvers(reviews, HEAD), ['b']);
  });
  it('reads the plan hash from a status description', () => {
    assert.equal(planHash({ description: `1 to add · sha256:${HASH}` }), HASH);
    assert.equal(planHash({ description: '1 to add' }), '');
  });
  it('keeps the newest status per context', () => {
    const latest = latestStatuses([{ context: 'x', state: 'success' }, { context: 'x', state: 'pending' }]);
    assert.equal(latest.get('x').state, 'success');
  });
});

describe('context', () => {
  it('plans the changed roots of a pull request', async () => {
    const api = fakeApi(routes());
    const result = await context(ctxFor('pull_request'), api, { action: 'synchronize', pull_request: pr() });
    assert.equal(result.outputs.mode, 'plan');
    assert.deepEqual(JSON.parse(result.outputs.roots).map((root) => root.name), ['org']);
    assert.equal(result.outputs.sha, HEAD);
  });

  it('skips fork pull requests', async () => {
    const fork = pr({ head: { sha: HEAD, repo: { full_name: 'evil/infra' } } });
    const result = await context(ctxFor('pull_request'), fakeApi(routes()), { action: 'opened', pull_request: fork });
    assert.equal(result.outputs.mode, 'skip');
  });

  it('rejects commenters without write permission', async () => {
    const result = await context(ctxFor('issue_comment'), fakeApi(routes({ role: 'read' })), commentEvent('/apply'));
    assert.equal(result.outputs.mode, 'skip');
    assert.match(result.reply, /needs write/);
  });

  it('ignores bots and other comments', async () => {
    assert.equal((await context(ctxFor('issue_comment'), fakeApi(routes()), commentEvent('/apply', { login: 'x[bot]', type: 'Bot' }))).reply, undefined);
    assert.equal((await context(ctxFor('issue_comment'), fakeApi(routes()), commentEvent('lgtm'))).outputs.mode, 'skip');
  });

  it('applies only roots with a successful plan with changes on the head', async () => {
    const statuses = [
      { context: 'terraform/plan/org', state: 'success', description: `1 to add, 0 to change, 0 to destroy · sha256:${HASH}` },
      { context: 'terraform/plan/stacks', state: 'success', description: `No changes · sha256:${HASH}` },
      { context: 'terraform/plan/top', state: 'failure', description: 'Plan failed' }
    ];
    const result = await context(ctxFor('issue_comment'), fakeApi(routes({ statuses })), commentEvent('/apply'));
    assert.equal(result.outputs.mode, 'apply');
    assert.deepEqual(JSON.parse(result.outputs.roots).map((root) => [root.name, root['plan-sha256']]), [['org', HASH]]);
  });

  it('skips roots already applied on the head unless planned again', async () => {
    const statuses = [
      { context: 'terraform/apply/org', state: 'success', description: 'Applied', created_at: '2026-01-01T10:05:00Z' },
      { context: 'terraform/plan/org', state: 'success', description: `1 to add · sha256:${HASH}`, created_at: '2026-01-01T10:00:00Z' },
      { context: 'terraform/plan/stacks', state: 'success', description: `2 to add · sha256:${HASH}`, created_at: '2026-01-01T10:00:00Z' }
    ];
    const bare = await context(ctxFor('issue_comment'), fakeApi(routes({ statuses })), commentEvent('/apply'));
    assert.deepEqual(JSON.parse(bare.outputs.roots).map((root) => root.name), ['stacks']);
    assert.match((await context(ctxFor('issue_comment'), fakeApi(routes({ statuses })), commentEvent('/apply org'))).reply, /already applied/);
    const replanned = [{ ...statuses[1], created_at: '2026-01-01T10:10:00Z' }, statuses[0]];
    assert.equal((await context(ctxFor('issue_comment'), fakeApi(routes({ statuses: replanned })), commentEvent('/apply org'))).outputs.mode, 'apply');
  });

  it('refuses /apply when the plan status has no hash', async () => {
    const statuses = [{ context: 'terraform/plan/org', state: 'success', description: '1 to add' }];
    const result = await context(ctxFor('issue_comment'), fakeApi(routes({ statuses })), commentEvent('/apply org'));
    assert.match(result.reply, /no plan hash/);
  });

  it('refuses /apply when the head is behind the base branch', async () => {
    const statuses = [{ context: 'terraform/plan/org', state: 'success', description: `1 to add · sha256:${HASH}` }];
    const result = await context(ctxFor('issue_comment'), fakeApi(routes({ statuses, behind: 2 })), commentEvent('/apply'));
    assert.equal(result.outputs.mode, 'skip');
    assert.match(result.reply, /2 commit\(s\) behind `main`/);
  });

  it('refuses /apply without a plan on the head', async () => {
    const result = await context(ctxFor('issue_comment'), fakeApi(routes()), commentEvent('/apply org'));
    assert.equal(result.outputs.mode, 'skip');
    assert.match(result.reply, /run `\/plan` first/);
  });

  it('enforces required approvals', async () => {
    const statuses = [{ context: 'terraform/plan/org', state: 'success', description: `1 to add · sha256:${HASH}` }];
    const ctx = ctxFor('issue_comment', { 'required-approvals': '1' });
    const denied = await context(ctx, fakeApi(routes({ statuses })), commentEvent('/apply'));
    assert.match(denied.reply, /needs 1 approval/);
    const stale = [{ user: { login: 'b', type: 'User' }, state: 'APPROVED', commit_id: BASE }];
    assert.match((await context(ctx, fakeApi(routes({ statuses, reviews: stale })), commentEvent('/apply'))).reply, /needs 1 approval/);
    const outsider = [{ user: { login: 'x', type: 'User' }, state: 'APPROVED', commit_id: HEAD }];
    assert.match((await context(ctx, fakeApi(routes({ statuses, reviews: outsider, roles: { x: 'read' } })), commentEvent('/apply'))).reply, /needs 1 approval/);
    const reviews = [{ user: { login: 'b', type: 'User' }, state: 'APPROVED', commit_id: HEAD }];
    const allowed = await context(ctx, fakeApi(routes({ statuses, reviews })), commentEvent('/apply'));
    assert.equal(allowed.outputs.mode, 'apply');
  });

  it('rejects unknown roots and closed pull requests', async () => {
    assert.match((await context(ctxFor('issue_comment'), fakeApi(routes()), commentEvent('/plan nope'))).reply, /unknown root/);
    assert.match((await context(ctxFor('issue_comment'), fakeApi(routes({ pull: pr({ state: 'closed' }) })), commentEvent('/plan'))).reply, /not open/);
  });

  it('accepts a custom role based on write', async () => {
    const api = fakeApi([['GET', /\/permission$/, { role_name: 'deployer', permission: 'write' }], ...routes()]);
    assert.equal((await context(ctxFor('issue_comment'), api, commentEvent('/plan org'))).outputs.mode, 'plan');
  });

  it('marks the selected roots as queued before the jobs start', async () => {
    const api = fakeApi(routes());
    await run({ ...ctxFor('issue_comment'), command: 'context' }, api, commentEvent('/plan org'));
    const queued = api.calls.filter((call) => call.method === 'POST' && call.path.includes('/statuses/'));
    assert.deepEqual(queued.map((call) => [call.body.context, call.body.state, call.body.description]), [['terraform/plan/org', 'pending', 'Queued']]);
  });

  it('validates /unlock arguments', async () => {
    assert.match((await context(ctxFor('issue_comment'), fakeApi(routes()), commentEvent('/unlock org'))).reply, /usage/);
    assert.match((await context(ctxFor('issue_comment'), fakeApi(routes()), commentEvent('/unlock org $(id)'))).reply, /usage/);
    const result = await context(ctxFor('issue_comment'), fakeApi(routes()), commentEvent('/unlock org 1b2c-3d'));
    assert.equal(result.outputs.mode, 'unlock');
    assert.equal(result.outputs['lock-id'], '1b2c-3d');
  });
});

describe('redact', () => {
  it('hides credential-looking values', () => {
    const text = [
      '+ access_key = "AKIAABCDEFGHIJKLMNOP"',
      '+ password   = "hunter2hunter2"',
      '+ token      = (sensitive value)',
      '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
      'ghp_0123456789abcdefghijklmnopqrstuvwxyz'
    ].join('\n');
    const result = redact(text);
    assert.doesNotMatch(result, /AKIAABCDEFGHIJKLMNOP|hunter2|BEGIN RSA|ghp_0123/);
    assert.match(result, /token {6}= \(sensitive value\)/);
  });

  it('replaces the HCL and JSON escaped forms of a secret', () => {
    const result = redact('+ a = "pa\\"ss$${x}"\n+ b = "pa\\\\ss"', ['pa"ss${x}', 'pa\\ss']);
    assert.doesNotMatch(result, /pa/);
  });

  it('keeps the whole plan hash in a long status description', () => {
    const dir = mkdtempSync(join(tmpdir(), 'terraform-pr-'));
    try {
      writeFileSync(join(dir, 'summary.json'), JSON.stringify({ add: 1234, change: 5678, destroy: 9012, replace: 3456, imports: 7890, forget: 1234, outputs: 5678 }));
      const result = render({ kind: 'plan', root: 'org', outcome: 'changes', sha: HEAD, 'summary-file': join(dir, 'summary.json'), 'body-file': join(dir, 'b.md'), 'plan-sha256': 'e'.repeat(64) }, {});
      assert.ok(result.outputs.description.length <= 140);
      assert.equal(planHash(result.outputs), 'e'.repeat(32));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('replaces every loaded secret value exactly', () => {
    const result = redact('Error: bad token plainvalue123 in "plainvalue123-x"', ['plainvalue123']);
    assert.doesNotMatch(result, /plainvalue123/);
    assert.match(result, /\[redacted secret\]-x/);
  });

  it('reads loaded secret values and AWS credentials, skipping short ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'terraform-pr-'));
    try {
      writeFileSync(join(dir, 'terraform-secret-values'), 'abc\nlong-secret-1\n\nline-two-of-pem\n');
      const values = knownSecrets({ RUNNER_TEMP: dir, AWS_SECRET_ACCESS_KEY: 'aws-secret', AWS_SESSION_TOKEN: '' });
      assert.deepEqual(values, ['line-two-of-pem', 'long-secret-1', 'aws-secret']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('render', () => {
  it('summarizes plan counts', () => {
    assert.equal(summaryLine({ add: 0, change: 0, destroy: 0 }), 'No changes');
    assert.equal(summaryLine({ add: 1, change: 2, destroy: 0, replace: 1 }), '1 to add, 2 to change, 0 to destroy, 1 to replace');
    assert.equal(summaryLine({ outputs: 1 }), '0 to add, 0 to change, 0 to destroy, 1 output(s) to change');
    assert.equal(summaryLine({ forget: 2 }), '0 to add, 0 to change, 0 to destroy, 2 to forget');
  });

  it('uses a fence longer than any backtick run in the output', () => {
    assert.equal(fenceFor('plain'), '```');
    assert.equal(fenceFor('x ```` y'), '`````');
    const body = renderBody({ kind: 'apply', root: 'org', outcome: 'success', text: 'a\n````\n# injected', sha: HEAD });
    assert.match(body, /`````text\n/);
  });

  it('renders a plan comment with the marker and the apply hint', () => {
    const body = renderBody({ kind: 'plan', root: 'org', outcome: 'changes', text: 'Plan: 1 to add', summary: { add: 1 }, sha: HEAD, runUrl: 'https://run', marker: markerFor('plan', 'org') });
    assert.ok(body.startsWith('<!-- terraform:plan:org -->\n### '));
    assert.match(body, /\/apply org/);
    assert.match(body, /aaaaaaa/);
  });

  it('truncates long output', () => {
    const body = renderBody({ kind: 'apply', root: 'org', outcome: 'success', text: 'x'.repeat(5000), sha: HEAD, runUrl: 'https://run', maxChars: 1500 });
    assert.ok(body.length < 1500);
    assert.match(body, /truncated/);
  });

  it('writes the body file and the status description', () => {
    const dir = mkdtempSync(join(tmpdir(), 'terraform-pr-'));
    try {
      writeFileSync(join(dir, 'out.txt'), 'Plan: 2 to add');
      writeFileSync(join(dir, 'summary.json'), JSON.stringify({ add: 2, change: 0, destroy: 0 }));
      const ctx = { kind: 'plan', root: 'org', outcome: 'changes', sha: HEAD, runUrl: 'https://run', 'text-file': join(dir, 'out.txt'), 'summary-file': join(dir, 'summary.json'), 'body-file': join(dir, 'body.md') };
      assert.equal(render(ctx, {}).outputs.description, '2 to add, 0 to change, 0 to destroy');
      const full = 'd'.repeat(64);
      assert.equal(render({ ...ctx, 'plan-sha256': full }, {}).outputs.description, `2 to add, 0 to change, 0 to destroy · sha256:${'d'.repeat(32)}`);
      const body = readFileSync(join(dir, 'body.md'), 'utf8');
      assert.match(body, /Plan: 2 to add/);
      assert.match(body, new RegExp(`sha256:${full}`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('comment and status', () => {
  it('updates the bot comment with the marker, else creates one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'terraform-pr-'));
    try {
      writeFileSync(join(dir, 'body.md'), '<!-- terraform:plan:org -->\nbody');
      const existing = [{ id: 5, user: { type: 'Bot' }, body: '<!-- terraform:plan:org -->\nold' }];
      const api = fakeApi([['GET', /\/issues\/7\/comments/, existing], ['PATCH', /\/issues\/comments\/5$/, {}], ['POST', /\/issues\/7\/comments$/, { id: 9 }]]);
      const ctx = { repo: REPO, 'pr-number': '7', 'body-file': join(dir, 'body.md'), marker: '<!-- terraform:plan:org -->' };
      assert.equal((await comment(ctx, api)).outputs['comment-id'], '5');
      assert.equal((await comment({ ...ctx, marker: '' }, api)).outputs['comment-id'], '9');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates and posts a status', async () => {
    const api = fakeApi([['POST', /\/statuses\/[0-9a-f]{40}$/, {}]]);
    await status({ repo: REPO, sha: HEAD, state: 'success', context: 'terraform/plan/org', description: 'ok', runUrl: '' }, api);
    assert.equal(api.calls[0].body.context, 'terraform/plan/org');
    await assert.rejects(status({ repo: REPO, sha: 'x', state: 'success', context: 'c', description: '' }, api), /Invalid sha/);
  });

  it('verifies the head did not move before an apply', async () => {
    const ctx = { repo: REPO, 'pr-number': '7', sha: HEAD };
    await verifyHead(ctx, fakeApi(routes()));
    const moved = pr({ head: { sha: BASE, repo: { full_name: REPO } } });
    await assert.rejects(verifyHead(ctx, fakeApi(routes({ pull: moved }))), /head moved/);
    await assert.rejects(verifyHead(ctx, fakeApi(routes({ pull: pr({ state: 'closed' }) }))), /no longer open/);
  });
});
