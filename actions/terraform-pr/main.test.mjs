import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  approvers, blockingChecks, changedRoots, comment, context, diffMarkers, enabled, fenceFor, gate, gateState, knownSecrets,
  latestStatuses, markerFor, parseCommand, parseIgnored, parseLogins, parseRoots, planHash, redact, render, renderBody, run, status,
  summaryLine, verifyHead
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
const routes = ({ role = 'write', roles = {}, files = ['org/main.tf'], statuses = [], reviews = [], pull = pr(), behind = 0, checkRuns = [], workflowRuns = [] } = {}) => [
  ['GET', /\/actions\/runs\?head_sha=/, { workflow_runs: workflowRuns }],
  ['GET', /\/commits\/[0-9a-f]{40}\/check-runs/, { total_count: checkRuns.length, check_runs: checkRuns }],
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

  describe('apply approvers', () => {
    const statuses = [{ context: 'terraform/plan/org', state: 'success', description: `1 to add · sha256:${HASH}` }];
    const gated = (overrides = {}) => ctxFor('issue_comment', { 'apply-approvers': 'Owner', 'apply-without-approval': '@owner', ...overrides });
    const dev = { login: 'dev', type: 'User' };
    const owner = { login: 'Owner', type: 'User' };
    const approval = (login, commit = HEAD, type = 'User') => ({ user: { login, type }, state: 'APPROVED', commit_id: commit });
    const apply = async (ctx, user, reviews = [], extra = {}) => context(ctx, fakeApi(routes({ statuses, reviews, ...extra })), commentEvent('/apply', user));

    it('parses logins lowercased without @ or duplicates', () => {
      assert.deepEqual(parseLogins(' @Owner, dev\nowner\n'), ['owner', 'dev']);
      assert.deepEqual(parseLogins(''), []);
    });

    it('leaves /apply unchanged when both lists are empty', async () => {
      assert.equal((await apply(ctxFor('issue_comment'), dev)).outputs.mode, 'apply');
    });

    it('lets a login in apply-without-approval apply without an approval', async () => {
      assert.equal((await apply(gated(), owner)).outputs.mode, 'apply');
    });

    it('rejects anyone else without an approval of the head', async () => {
      const result = await apply(gated(), dev);
      assert.equal(result.outputs.mode, 'skip');
      assert.equal(result.reply, `Terraform: \`/apply\` by @dev needs an approval of \`${HEAD.slice(0, 7)}\` from @owner.`);
    });

    it('accepts an approval of the head by an approver', async () => {
      assert.equal((await apply(gated(), dev, [approval('OWNER')])).outputs.mode, 'apply');
    });

    it('rejects an approval of an older commit or one withdrawn later', async () => {
      assert.match((await apply(gated(), dev, [approval('owner', BASE)])).reply, /needs an approval/);
      const withdrawn = [approval('owner'), { user: { login: 'owner', type: 'User' }, state: 'CHANGES_REQUESTED', commit_id: HEAD }];
      assert.match((await apply(gated(), dev, withdrawn)).reply, /needs an approval/);
    });

    it('ignores approvals of bots, unlisted people, and approvers without write access', async () => {
      assert.match((await apply(gated(), dev, [approval('owner', HEAD, 'Bot')])).reply, /needs an approval/);
      assert.match((await apply(gated(), dev, [approval('other')])).reply, /needs an approval/);
      assert.match((await apply(gated(), dev, [approval('owner')], { roles: { dev: 'write', owner: 'read' } })).reply, /needs an approval/);
    });

    it('never lets the commenter authorize their own command', async () => {
      const ctx = gated({ 'apply-approvers': 'owner, dev' });
      assert.match((await apply(ctx, dev, [approval('dev')])).reply, /from @owner\./);
      assert.match((await apply(gated({ 'apply-approvers': 'dev' }), dev, [approval('dev')])).reply, /lists none\. Only @owner may run it/);
      assert.equal((await apply(ctx, dev, [approval('dev'), approval('owner')])).outputs.mode, 'apply');
    });

    it('still enforces required-approvals', async () => {
      const ctx = gated({ 'required-approvals': '2' });
      assert.match((await apply(ctx, dev, [approval('owner')])).reply, /needs 2 approval/);
    });

    it('gates /unlock the same way', async () => {
      const unlock = (user, reviews = []) => context(gated(), fakeApi(routes({ reviews })), commentEvent('/unlock org 1b2c-3d', user));
      assert.equal((await unlock(owner)).outputs.mode, 'unlock');
      assert.match((await unlock(dev)).reply, /`\/unlock` by @dev needs an approval/);
      assert.equal((await unlock(dev, [approval('owner')])).outputs.mode, 'unlock');
    });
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
    assert.deepEqual(queued.map((call) => [call.body.context, call.body.state, call.body.description]), [['terraform/plan/org', 'pending', 'Queued'], ['terraform', 'pending', 'Planning']]);
  });

  it('validates /unlock arguments', async () => {
    assert.match((await context(ctxFor('issue_comment'), fakeApi(routes()), commentEvent('/unlock org'))).reply, /usage/);
    assert.match((await context(ctxFor('issue_comment'), fakeApi(routes()), commentEvent('/unlock org $(id)'))).reply, /usage/);
    const result = await context(ctxFor('issue_comment'), fakeApi(routes()), commentEvent('/unlock org 1b2c-3d'));
    assert.equal(result.outputs.mode, 'unlock');
    assert.equal(result.outputs['lock-id'], '1b2c-3d');
  });
});

describe('diffMarkers', () => {
  it('moves Terraform markers to column 0 and keeps the content column', () => {
    const plan = [
      '  # a.b will be created', '  + resource "x" "y" {', '      ~ size = 1 -> 2', '      - old  = "z" -> null',
      '-/+ resource "r" "s" {', '+/- resource "t" "u" {', ' <= data "d" "e" {', '  -1', '      + "item",', '  ~', 'Plan: 1 to add'
    ].join('\n');
    assert.deepEqual(diffMarkers(plan).split('\n'), [
      '  # a.b will be created', '+   resource "x" "y" {', '!       size = 1 -> 2', '-       old  = "z" -> null',
      '!   resource "r" "s" {', '!   resource "t" "u" {', ' <= data "d" "e" {', '  -1', '+       "item",', '!  ', 'Plan: 1 to add'
    ]);
  });

  it('keeps column-0 output that is not a Terraform marker uncolored', () => {
    const output = ['- Reusing version 6.73.0 of hashicorp/aws', '+ extra', '~ odd', '!bang', '@@ hunk', 'Initializing the backend...', '  + resource "x" "y" {'].join('\n');
    assert.deepEqual(diffMarkers(output).split('\n'), [
      ' - Reusing version 6.73.0 of hashicorp/aws', ' + extra', '~ odd', ' !bang', ' @@ hunk', 'Initializing the backend...', '+   resource "x" "y" {'
    ]);
  });
});

describe('/apply checks gate', () => {
  const planned = [{ context: 'terraform/plan/org', state: 'success', description: `1 to add · sha256:${HASH}` }];
  const apply = (options = {}, ctx = {}) => context(ctxFor('issue_comment', { 'require-green-checks': 'true', ...ctx }), fakeApi(routes({ statuses: planned, ...options })), commentEvent('/apply'));

  it('applies when every other check passed, was skipped, or is this workflow\'s own', async () => {
    const checkRuns = [
      { name: 'ci / test', status: 'completed', conclusion: 'success' },
      { name: 'ci / lint', status: 'completed', conclusion: 'neutral' },
      { name: 'ci / e2e', status: 'completed', conclusion: 'skipped' },
      { name: 'terraform / Terraform / context', status: 'in_progress', conclusion: null },
      { name: 'terraform / Terraform / plan ${{ matrix.root.name }}', status: 'completed', conclusion: 'cancelled' },
      { name: 'Terraform / gate plan', status: 'completed', conclusion: 'failure' }
    ];
    const statuses = [
      ...planned,
      { context: 'terraform', state: 'pending', description: 'Apply required: comment /apply' },
      { context: 'terraform/apply/stacks', state: 'failure' },
      { context: 'ci/legacy', state: 'success' }
    ];
    const result = await apply({ checkRuns, statuses });
    assert.equal(result.outputs.mode, 'apply');
    assert.doesNotMatch(result.reply, /not verified/);
  });

  it('refuses while checks fail or still run, listing at most ten', async () => {
    const checkRuns = [
      { name: 'ci / test', status: 'completed', conclusion: 'failure' },
      { name: 'ci / build', status: 'in_progress', conclusion: null },
      { name: 'ci / timeout', status: 'completed', conclusion: 'timed_out' }
    ];
    const statuses = [...planned, { context: 'ext/scan', state: 'error' }, { context: 'ext/deploy', state: 'pending' }];
    const result = await apply({ checkRuns, statuses });
    assert.equal(result.outputs.mode, 'skip');
    assert.match(result.reply, /failed: `ci \/ test`, `ci \/ timeout`, `ext\/scan`; still running: `ci \/ build`, `ext\/deploy`\./);
    const many = Array.from({ length: 12 }, (_, index) => ({ name: `job ${index}`, status: 'queued' }));
    assert.match((await apply({ checkRuns: many })).reply, /`job 9` and 2 more\./);
  });

  it('ignores checks that match ignored-checks and can be turned off', async () => {
    const checkRuns = [{ name: 'ci / flaky', status: 'completed', conclusion: 'failure' }, { name: 'ci / slow', status: 'queued' }];
    assert.equal((await apply({ checkRuns }, { 'ignored-checks': 'flaky$\n^ci / slow$' })).outputs.mode, 'apply');
    assert.equal((await apply({ checkRuns }, { 'ignored-checks': 'flaky$' })).outputs.mode, 'skip');
    assert.equal((await apply({ checkRuns }, { 'require-green-checks': 'false' })).outputs.mode, 'apply');
    assert.match((await apply({}, { 'ignored-checks': '(' })).reply, /invalid regular expression/);
  });

  it('counts only the newest run of each job of a workflow', async () => {
    const run = (id, suite, conclusion, name = 'ci / test') => ({
      id, name, status: 'completed', conclusion, app: { id: 1 }, check_suite: { id: suite }, started_at: `2026-01-0${id}T00:00:00Z`
    });
    const workflowRuns = [
      { check_suite_id: 10, path: '.github/workflows/ci.yml' }, { check_suite_id: 11, path: '.github/workflows/ci.yml' },
      { check_suite_id: 12, path: '.github/workflows/other.yml' }
    ];
    const mode = async (checkRuns, runs = workflowRuns) => (await apply({ checkRuns, workflowRuns: runs })).outputs.mode;
    assert.equal(await mode([run(1, 10, 'cancelled'), run(2, 11, 'success')]), 'apply', 'a replaced run');
    assert.equal(await mode([run(1, 10, 'success'), run(2, 11, 'failure')]), 'skip', 'the newest run failed');
    assert.equal(await mode([run(1, 10, 'success'), { ...run(2, 11, null), status: 'queued' }]), 'skip', 'the newest run is queued');
    assert.equal(await mode([run(1, 10, 'failure'), run(2, 12, 'success')]), 'skip', 'the same job name in another workflow');
    assert.equal(await mode([run(1, 10, 'failure'), run(2, 11, 'success')], []), 'skip', 'unknown workflows');
  });

  it('refuses when the token cannot read workflow runs', async () => {
    const gated = ctxFor('issue_comment', { 'require-green-checks': 'true' });
    const forbidden = ['GET', /\/actions\/runs/, () => { throw Object.assign(new Error('403'), { status: 403 }); }];
    const denied = await context(gated, fakeApi([forbidden, ...routes({ statuses: planned })]), commentEvent('/apply'));
    assert.equal(denied.outputs.mode, 'skip');
    assert.match(denied.reply, /`actions: read`/);
  });

  it('refuses when the token cannot read check runs', async () => {
    const gated = ctxFor('issue_comment', { 'require-green-checks': 'true' });
    const forbidden = ['GET', /\/check-runs/, () => { throw Object.assign(new Error('403'), { status: 403 }); }];
    const denied = await context(gated, fakeApi([forbidden, ...routes({ statuses: planned })]), commentEvent('/apply'));
    assert.equal(denied.outputs.mode, 'skip');
    assert.match(denied.reply, /the token needs `checks: read`/);
    const broken = ['GET', /\/check-runs/, () => { throw Object.assign(new Error('500'), { status: 500 }); }];
    await assert.rejects(context(gated, fakeApi([broken, ...routes({ statuses: planned })]), commentEvent('/apply')), /500/);
  });

  it('reads every page of check runs', async () => {
    const gated = ctxFor('issue_comment', { 'require-green-checks': 'true' });
    const page = (n) => Array.from({ length: n }, (_, index) => ({ name: `ok ${index}`, status: 'completed', conclusion: 'success' }));
    const pages = { 1: page(100), 2: [{ name: 'late', status: 'queued' }] };
    const paged = ['GET', /\/check-runs\?per_page=100&page=(\d+)$/, (match) => ({ total_count: 101, check_runs: pages[match[1]] })];
    const result = await context(gated, fakeApi([paged, ...routes({ statuses: planned })]), commentEvent('/apply'));
    assert.match(result.reply, /still running: `late`/);
  });

  it('does not gate /plan', async () => {
    const checkRuns = [{ name: 'ci / test', status: 'completed', conclusion: 'failure' }];
    assert.equal((await context(ctxFor('issue_comment'), fakeApi(routes({ checkRuns })), commentEvent('/plan org'))).outputs.mode, 'plan');
  });

  it('parses its inputs', () => {
    assert.equal(enabled(''), false);
    assert.equal(enabled('off'), false);
    assert.equal(enabled('true'), true);
    assert.equal(enabled('FALSE'), false);
    assert.equal(enabled('0'), false);
    assert.deepEqual(parseIgnored(' a , b\n\nc ').map(String), ['/a/', '/b/', '/c/']);
    assert.deepEqual(blockingChecks([], new Map(), []), { running: [], failed: [] });
  });
});

describe('/apply --force', () => {
  const planned = [{ context: 'terraform/plan/org', state: 'success', description: `1 to add · sha256:${HASH}` }];
  const red = [{ name: 'ci / audit', status: 'completed', conclusion: 'failure' }, { name: 'ci / e2e', status: 'in_progress' }];
  const owner = { login: 'Owner', type: 'User' };
  const dev = { login: 'dev', type: 'User' };
  const force = async (body, { user = owner, ctx = {}, ...options } = {}) => {
    const api = fakeApi(routes({ role: 'admin', statuses: planned, checkRuns: red, ...options }));
    const result = await context(ctxFor('issue_comment', { 'require-green-checks': 'true', 'apply-force-users': '@owner', ...ctx }), api, commentEvent(body, user));
    return result;
  };

  it('parses roots before the flag and the reason after it, for /apply only', () => {
    assert.deepEqual(parseCommand('/apply org stacks --force site is down'), { verb: 'apply', args: ['org', 'stacks'], force: { reason: 'site is down' } });
    assert.deepEqual(parseCommand('/apply \u2014force down'), { verb: 'apply', args: [], force: { reason: 'down' } });
    assert.deepEqual(parseCommand('/apply --force\nreason below'), { verb: 'apply', args: [], force: { reason: '' } });
    assert.deepEqual(parseCommand('/apply --forced x'), { verb: 'apply', args: ['--forced', 'x'] });
    assert.deepEqual(parseCommand('/plan --force x'), { verb: 'plan', args: ['--force', 'x'] });
  });

  it('applies over failed and running checks and records who, why, and what it skipped', async () => {
    const result = await force('/apply --force site is down');
    assert.equal(result.outputs.mode, 'apply');
    assert.deepEqual(JSON.parse(result.outputs.roots).map((root) => root.name), ['org']);
    assert.match(result.reply, /Forced by @Owner, reason: `site is down`\. Checks gate skipped: .*failed: `ci \/ audit`; still running: `ci \/ e2e`/);
    assert.match(result.summary[0], /Forced by @Owner/);
  });

  it('is off without a list, and refuses anyone who is not on it, admins included', async () => {
    assert.match((await force('/apply --force down', { ctx: { 'apply-force-users': '' } })).reply, /is off/);
    const result = await force('/apply --force down', { user: dev, checkRuns: [] });
    assert.equal(result.outputs.mode, 'skip');
    assert.match(result.reply, /@dev cannot use `\/apply --force`; only @owner can/);
  });

  it('refuses a listed login that is not an admin, since write access can edit the variable', async () => {
    for (const role of ['write', 'maintain']) {
      const result = await force('/apply --force down', { role });
      assert.equal(result.outputs.mode, 'skip');
      assert.match(result.reply, /@Owner needs admin permission/);
    }
  });

  it('needs a reason, and roots before the flag', async () => {
    assert.match((await force('/apply --force')).reply, /usage/);
    assert.match((await force('/apply --force org down')).reply, /roots go before `--force`/);
  });

  it('skips no other gate', async () => {
    const skipped = async (options, pattern) => {
      const result = await force('/apply --force down', options);
      assert.equal(result.outputs.mode, 'skip');
      assert.match(result.reply, pattern);
    };
    await skipped({ role: 'read' }, /needs write/);
    await skipped({ behind: 2 }, /behind/);
    await skipped({ statuses: [] }, /no successful plan/);
    await skipped({ statuses: [{ ...planned[0], state: 'failure' }] }, /no successful plan/);
    await skipped({ ctx: { 'required-approvals': '1' } }, /needs 1 approval/);
    await skipped({ ctx: { 'apply-approvers': 'lead' } }, /needs an approval/);
  });

  it('works when the check runs cannot be read, and says when nothing was skipped', async () => {
    const forbidden = ['GET', /\/check-runs/, () => { throw Object.assign(new Error('403'), { status: 403 }); }];
    const ctx = ctxFor('issue_comment', { 'require-green-checks': 'true', 'apply-force-users': 'owner' });
    const result = await context(ctx, fakeApi([forbidden, ...routes({ role: 'admin', statuses: planned })]), commentEvent('/apply --force down', owner));
    assert.equal(result.outputs.mode, 'apply');
    assert.match(result.reply, /Checks gate skipped: .*checks: read/);
    assert.match((await force('/apply --force down', { checkRuns: [] })).reply, /had nothing to skip/);
  });

  it('keeps the reason inside its code span', async () => {
    const { reply } = await force(`/apply --force a\`b @team ${'x'.repeat(500)}`);
    assert.match(reply, /reason: `a b @team x+`\. /);
    assert.ok(reply.length < 900);
  });
});

describe('terraform merge gate', () => {
  const roots = parseRoots(ROOTS);
  const at = (minute) => `2026-01-01T10:${String(minute).padStart(2, '0')}:00Z`;
  const plan = (root, state, description, minute = 0) => ({ context: `terraform/plan/${root}`, state, description, created_at: at(minute) });
  const applied = (root, state, minute) => ({ context: `terraform/apply/${root}`, state, created_at: at(minute) });
  const of = (...statuses) => gateState(roots, latestStatuses(statuses));

  it('passes when no root was planned or every plan has no changes', () => {
    assert.deepEqual(of(), { state: 'success', description: 'No Terraform root changed' });
    assert.deepEqual(of(plan('org', 'success', `No changes · sha256:${HASH}`)), { state: 'success', description: 'No changes' });
  });

  it('fails on a failed plan and waits for running plans', () => {
    assert.deepEqual(of(plan('org', 'failure', 'Plan failed'), plan('stacks', 'error', 'x'), plan('top', 'success', '1 to add')), { state: 'failure', description: 'Plan failed: org, stacks' });
    assert.deepEqual(of(plan('org', 'pending', 'Queued'), plan('top', 'success', '1 to add')), { state: 'pending', description: 'Planning: org' });
  });

  it('stays pending until every root with changes is applied after its plan', () => {
    const org = plan('org', 'success', '1 to add', 0);
    const stacks = plan('stacks', 'success', '2 to add', 0);
    assert.deepEqual(of(org, stacks), { state: 'pending', description: 'Apply required: comment /apply' });
    assert.deepEqual(of(applied('org', 'success', 5), org, stacks), { state: 'pending', description: 'Apply required: stacks' });
    assert.deepEqual(of(applied('org', 'success', 5), applied('stacks', 'success', 6), org, stacks, plan('top', 'success', 'No changes')), { state: 'success', description: 'Applied: org, stacks' });
    assert.deepEqual(of(plan('org', 'success', '1 to add', 9), applied('org', 'success', 5)), { state: 'pending', description: 'Apply required: comment /apply' });
  });

  it('fails on a failed apply of the current plan only', () => {
    const org = plan('org', 'success', '1 to add', 0);
    assert.deepEqual(of(applied('org', 'failure', 5), org), { state: 'failure', description: 'Apply failed: org' });
    assert.deepEqual(of(plan('org', 'success', '1 to add', 9), applied('org', 'failure', 5)).state, 'pending');
    assert.deepEqual(of(applied('org', 'pending', 5), org), { state: 'pending', description: 'Apply required: comment /apply' });
  });

  it('posts the gate status from the head statuses', async () => {
    const statuses = [plan('org', 'success', '1 to add')];
    const api = fakeApi(routes({ statuses }));
    const result = await run({ repo: REPO, command: 'gate', roots: ROOTS, sha: HEAD, runUrl: 'https://run' }, api, {});
    assert.equal(result.outputs.state, 'pending');
    const posted = api.calls.filter((call) => call.method === 'POST');
    assert.deepEqual(posted.map((call) => [call.path, call.body.context, call.body.state, call.body.description]), [[`/repos/${REPO}/statuses/${HEAD}`, 'terraform', 'pending', 'Apply required: comment /apply']]);
    await assert.rejects(gate({ repo: REPO, roots: ROOTS, sha: 'x' }, api), /Invalid sha/);
  });

  it('passes a pull request that changes no root and marks planning heads pending', async () => {
    const none = fakeApi(routes({ files: ['docs/readme.md'] }));
    await run({ ...ctxFor('pull_request'), command: 'context' }, none, { action: 'synchronize', pull_request: pr() });
    assert.deepEqual(none.calls.filter((call) => call.method === 'POST').map((call) => [call.body.context, call.body.state, call.body.description]), [['terraform', 'success', 'No Terraform root changed']]);
    const fork = fakeApi(routes({ files: ['docs/readme.md'] }));
    await run({ ...ctxFor('pull_request'), command: 'context' }, fork, { action: 'opened', pull_request: pr({ head: { sha: HEAD, repo: { full_name: 'evil/infra' } } }) });
    assert.equal(fork.calls.filter((call) => call.method === 'POST').length, 0);
    const planning = fakeApi(routes());
    await run({ ...ctxFor('pull_request'), command: 'context' }, planning, { action: 'synchronize', pull_request: pr() });
    assert.deepEqual(planning.calls.filter((call) => call.method === 'POST').map((call) => [call.body.context, call.body.state]), [['terraform/plan/org', 'pending'], ['terraform', 'pending']]);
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
    assert.match(body, /```diff\nPlan: 1 to add\n```/);
  });

  it('colors plan and check output with a diff fence and keeps apply output as text', () => {
    const text = '  # x will be updated\n  ~ resource "a" "b" {\n      + tag = "1"\n    }';
    for (const kind of ['plan', 'check']) {
      const body = renderBody({ kind, root: 'org', outcome: 'changes', text, summary: { change: 1 }, sha: HEAD });
      assert.match(body, /```diff\n# x will be updated\n!   resource "a" "b" \{\n\+       tag = "1"\n    \}\n```/);
    }
    assert.match(renderBody({ kind: 'apply', root: 'org', outcome: 'success', text: '  + a', sha: HEAD }), /```text\n\+ a\n```/);
  });

  it('redacts before moving the markers and keeps the fence unclosable', () => {
    const body = renderBody({ kind: 'plan', root: 'org', outcome: 'changes', text: '  + password = "hunter2hunter2"\n````', summary: { add: 1 }, sha: HEAD });
    assert.doesNotMatch(body, /hunter2/);
    assert.match(body, /`````diff\n\+   password = "\[redacted\]"/);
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
