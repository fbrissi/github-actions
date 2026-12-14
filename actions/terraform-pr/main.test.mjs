import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  changedRoots, comment, context, countApprovals, latestStatuses, markerFor, parseCommand, parseRoots, redact, render,
  renderBody, status, summaryLine
} from './main.mjs';

const REPO = 'octo/infra';
const HEAD = 'a'.repeat(40);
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
  number: 7, state: 'open', head: { sha: HEAD, repo: { full_name: REPO } }, base: { repo: { full_name: REPO } }, ...overrides
});
const ctxFor = (eventName, overrides = {}) => ({ repo: REPO, eventName, roots: ROOTS, 'always-plan-pattern': '^\\.github/workflows/', 'required-approvals': '0', runUrl: 'https://run', ...overrides });
const commentEvent = (body, user = { login: 'filipe', type: 'User' }) => ({ action: 'created', issue: { number: 7, pull_request: {} }, comment: { body, user } });
const routes = ({ role = 'write', files = ['org/main.tf'], statuses = [], reviews = [], pull = pr() } = {}) => [
  ['GET', /\/collaborators\/[^/]+\/permission$/, { role_name: role }],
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

describe('countApprovals and latestStatuses', () => {
  it('counts the latest approval per person and ignores bots', () => {
    const reviews = [
      { user: { login: 'a', type: 'User' }, state: 'APPROVED' },
      { user: { login: 'a', type: 'User' }, state: 'CHANGES_REQUESTED' },
      { user: { login: 'b', type: 'User' }, state: 'APPROVED' },
      { user: { login: 'b', type: 'User' }, state: 'COMMENTED' },
      { user: { login: 'bot', type: 'Bot' }, state: 'APPROVED' }
    ];
    assert.equal(countApprovals(reviews), 1);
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
      { context: 'terraform/plan/org', state: 'success', description: '1 to add, 0 to change, 0 to destroy' },
      { context: 'terraform/plan/stacks', state: 'success', description: 'No changes' },
      { context: 'terraform/plan/top', state: 'failure', description: 'Plan failed' }
    ];
    const result = await context(ctxFor('issue_comment'), fakeApi(routes({ statuses })), commentEvent('/apply'));
    assert.equal(result.outputs.mode, 'apply');
    assert.deepEqual(JSON.parse(result.outputs.roots).map((root) => root.name), ['org']);
  });

  it('refuses /apply without a plan on the head', async () => {
    const result = await context(ctxFor('issue_comment'), fakeApi(routes()), commentEvent('/apply org'));
    assert.equal(result.outputs.mode, 'skip');
    assert.match(result.reply, /run `\/plan` first/);
  });

  it('enforces required approvals', async () => {
    const statuses = [{ context: 'terraform/plan/org', state: 'success', description: '1 to add' }];
    const ctx = ctxFor('issue_comment', { 'required-approvals': '1' });
    const denied = await context(ctx, fakeApi(routes({ statuses })), commentEvent('/apply'));
    assert.match(denied.reply, /needs 1 approval/);
    const reviews = [{ user: { login: 'b', type: 'User' }, state: 'APPROVED' }];
    const allowed = await context(ctx, fakeApi(routes({ statuses, reviews })), commentEvent('/apply'));
    assert.equal(allowed.outputs.mode, 'apply');
  });

  it('rejects unknown roots and closed pull requests', async () => {
    assert.match((await context(ctxFor('issue_comment'), fakeApi(routes()), commentEvent('/plan nope'))).reply, /unknown root/);
    assert.match((await context(ctxFor('issue_comment'), fakeApi(routes({ pull: pr({ state: 'closed' }) })), commentEvent('/plan'))).reply, /not open/);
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
});

describe('render', () => {
  it('summarizes plan counts', () => {
    assert.equal(summaryLine({ add: 0, change: 0, destroy: 0 }), 'No changes');
    assert.equal(summaryLine({ add: 1, change: 2, destroy: 0, replace: 1 }), '1 to add, 2 to change, 0 to destroy, 1 to replace');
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
      const result = render({ kind: 'plan', root: 'org', outcome: 'changes', sha: HEAD, runUrl: 'https://run', 'text-file': join(dir, 'out.txt'), 'summary-file': join(dir, 'summary.json'), 'body-file': join(dir, 'body.md') });
      assert.equal(result.outputs.description, '2 to add, 0 to change, 0 to destroy');
      assert.match(readFileSync(join(dir, 'body.md'), 'utf8'), /Plan: 2 to add/);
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
});
