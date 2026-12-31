// Past the round limit a clean head goes to the merge decision. This follows that path as a run does: the gate job with
// the permissions, inputs, and outputs pr-fix.yml declares, the jobs its outputs start, the dispatch, and the gate of
// the merge decision it starts. Every call is refused when the job's token has no permission for it.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { envName, main } from '../actions/pr-gate/main.mjs';
import { guard, inputDefaults, jobsOf, readWorkflow, render, starts } from './workflow-helpers.mjs';

const REPO = 'acme/app';
const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const AT = '2026-01-02T00:00:00Z';

const bot = (body, at = AT) => ({ user: { login: 'fixer[bot]', type: 'Bot' }, body, created_at: at });
const roundComments = (head = OLD) => [1, 2, 3].map((round) => bot(`<!-- pr-fix round=${round} head=${head} -->`, `2026-01-0${round}T00:00:00Z`));
const checkRun = (id, name, conclusion = 'success') => ({
  id, name, status: 'completed', conclusion, started_at: AT, external_id: String(id), app: { id: 1 }, check_suite: { id }, html_url: `https://example.test/${id}`
});
const reviewed = (verdict, head = HEAD) => ({ ...checkRun(502, 'Code Review'), output: { summary: `Done.\n\nreview-verdict: ${verdict}\nreviewed-commit: ${head}\nreviewed-base: release/1` } });
const CHECKS = [checkRun(501, 'Quality Checks'), reviewed('approve'), checkRun(503, 'AI QA')];

// A repository with one pull request, which records what the jobs write.
function repository({ checks = CHECKS, comments = roundComments(), reviews = [], reviewComments = [], threads = [], pull = {}, uploaded = 'approve', permission = 'write' } = {}) {
  const calls = [];
  const pr = {
    number: 7, state: 'open', draft: false, labels: [], mergeable: true, mergeable_state: 'clean', user: { login: 'agent[bot]', type: 'Bot' },
    head: { ref: 'ai/login', sha: HEAD, repo: { full_name: REPO } }, base: { ref: 'release/1', sha: OLD }, ...pull
  };
  const routes = [
    ['GET', /^$/, { default_branch: 'main' }],
    ['GET', /^\/pulls\/7$/, pr],
    ['GET', /^\/pulls\/7\/reviews$/, reviews],
    ['GET', /^\/pulls\/7\/(?:reviews\/\d+\/)?comments$/, reviewComments],
    ['GET', /^\/issues\/7\/comments$/, comments],
    ['POST', /^\/issues\/7\/comments$/, {}],
    ['GET', /^\/actions\/runs$/, { workflow_runs: [{ check_suite_id: 501, event: 'pull_request', path: '.github/workflows/quality-checks.yml' }] }],
    ['GET', /^\/actions\/runs\/(\d+)$/, ([, id]) => ({
      path: `.github/workflows/${id === '503' ? 'qa' : 'code-review'}.yml`, head_branch: 'main', event: 'workflow_dispatch', run_attempt: 1, repository: { full_name: REPO }
    })],
    ['GET', /^\/actions\/runs\/502\/artifacts$/, { artifacts: uploaded ? [{ name: `code-review-verdict-7-${HEAD}-c216c692b188-1-${uploaded}` }] : [] }],
    ['GET', /^\/collaborators\/[^/]+\/permission$/, { permission, role_name: permission }],
    ['GET', /^\/actions\/workflows\/[^/]+\/runs$/, { workflow_runs: [] }],
    ['GET', /^\/commits\/a{40}\/check-runs$/, (match, path) => {
      const name = decodeURIComponent(/check_name=([^&]+)/.exec(path)?.[1] ?? '');
      return { check_runs: checks.filter((check) => !name || check.name === name) };
    }],
    ['GET', /^\/commits\/a{40}\/status$/, { total_count: 0, state: 'pending' }],
    ['POST', /^\/check-runs$/, { id: 99 }],
    ['POST', /^\/actions\/workflows\/[^/]+\/dispatches$/, {}]
  ];
  const request = async (method, path, body) => {
    const route = path.replace(`/repos/${REPO}`, '').replace(/\?.*$/, '');
    for (const [verb, pattern, answer] of routes) {
      const match = verb === method && pattern.exec(route);
      if (!match) continue;
      calls.push({ method, route, body });
      return { status: 200, data: typeof answer === 'function' ? answer(match, path) : answer, headers: new Headers() };
    }
    throw Object.assign(new Error(`${method} ${path} failed with 404: Not Found`), { status: 404 });
  };
  const graphql = async () => ({ repository: { pullRequest: { reviewThreads: { nodes: threads, pageInfo: { hasNextPage: false, endCursor: null } } } } });
  return { api: { request, graphql }, calls, dispatches: () => calls.filter((call) => call.route.endsWith('/dispatches')) };
}

// Runs the pr-gate step of a job with its `with`, as the action does, and returns the job's declared outputs.
async function runGate(workflow, id, repo, context, permissions, event = null) {
  const job = jobsOf(readWorkflow(workflow))[id];
  const step = job.steps.find((item) => item.with.command);
  const dir = mkdtempSync(join(tmpdir(), 'gate-'));
  const output = join(dir, 'output');
  const eventPath = join(dir, 'event.json');
  writeFileSync(output, '');
  writeFileSync(eventPath, JSON.stringify(event ?? {}));
  const env = {
    GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '42', GITHUB_OUTPUT: output, GITHUB_EVENT_PATH: eventPath,
    GITHUB_EVENT_NAME: event ? 'pull_request_review' : 'workflow_dispatch',
    ...Object.fromEntries(Object.entries(step.with).filter(([name]) => name !== 'github-token')
      .map(([name, value]) => [envName(name), String(render(value, context))]))
  };
  try {
    await main(env, guard(repo.api, REPO, permissions ?? job.permissions));
    const outputs = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    return Object.fromEntries(Object.entries(job.outputs).map(([name, value]) => [name, render(value, { steps: { [step.id]: { outputs } } })]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const fixText = readWorkflow('pr-fix.yml');
const fixJobs = jobsOf(fixText);
const fixInputs = (values = {}) => ({ ...inputDefaults(fixText), 'pr-number': '7', 'branch-prefixes': 'ai/', 'merge-workflow': 'merge-decision.yml', ...values });
const mergeText = readWorkflow('merge-decision.yml');
const mergeInputs = { ...inputDefaults(mergeText), 'pr-number': '7', 'fix-branch-prefixes': 'ai/', 'human-approval-exempt-base-prefixes': 'release/' };
const started = (jobs, context) => Object.keys(jobs).filter((id) => id !== 'gate' && starts(jobs[id], context));

describe('clean head past the round limit', () => {
  for (const [name, inputs] of [['one role', {}], ['app-role-to-assume', { 'app-role-to-assume': 'role', 'app-secrets-id': 'apps' }]]) {
    it(`dispatches the merge decision, which then decides (${name})`, async () => {
      const repo = repository();
      const context = { inputs: fixInputs(inputs) };
      const outputs = await runGate('pr-fix.yml', 'gate', repo, context);
      assert.deepEqual([outputs.action, outputs.pr_number], ['merge', '7']);
      assert.equal(repo.calls.some((call) => call.method === 'POST'), false, 'a clean head starts no check run and posts nothing');

      const needs = { gate: { result: 'success', outputs } };
      assert.deepEqual(started(fixJobs, { ...context, needs }), ['merge']);

      const token = fixJobs.merge.steps.find((step) => step.id === 'app-token').with;
      await runGate('pr-fix.yml', 'merge', repo, { ...context, needs, steps: {} }, { actions: token['permission-actions'] });
      const [dispatch, ...others] = repo.dispatches();
      assert.equal(others.length, 0);
      assert.equal(dispatch.route, '/actions/workflows/merge-decision.yml/dispatches');
      assert.deepEqual(dispatch.body, { ref: 'main', inputs: { pr_number: '7' } });

      const decision = await runGate('merge-decision.yml', 'gate', repo, { inputs: mergeInputs });
      assert.deepEqual([decision.action, decision.head_sha], ['decide', HEAD]);
    });
  }

  it('does not dispatch it for a head that is not clean', async () => {
    for (const state of [
      { checks: [...CHECKS.slice(0, 2), checkRun(503, 'AI QA', 'failure')] },
      { checks: [...CHECKS.slice(0, 2), { ...checkRun(503, 'AI QA'), status: 'in_progress', conclusion: null }] },
      { threads: [{ isResolved: false }] }
    ]) {
      const context = { inputs: fixInputs() };
      const outputs = await runGate('pr-fix.yml', 'gate', repository(state), context);
      assert.deepEqual([outputs.action, outputs.mode], ['fix', 'diagnostic']);
      assert.equal(started(fixJobs, { ...context, needs: { gate: { result: 'success', outputs } } }).includes('merge'), false);
    }
  });

  it('fails instead of guessing when the job cannot read the Actions runs', async () => {
    const { actions, ...rest } = fixJobs.gate.permissions;
    assert.equal(actions, 'read');
    await assert.rejects(runGate('pr-fix.yml', 'gate', repository(), { inputs: fixInputs() }, rest), { status: 403 });
  });
});

// Each scenario takes the gate through another set of calls with only the permissions its job declares.
describe('permissions of the gate jobs', () => {
  const review = { id: 8, user: { login: 'alice', type: 'User' }, state: 'COMMENTED', body: 'Please fix', commit_id: HEAD, submitted_at: '2026-01-05T00:00:00Z' };

  it('cover every call of the PR Fix gate', async () => {
    const sameHead = await runGate('pr-fix.yml', 'gate', repository({ comments: [bot(`<!-- pr-fix round=1 head=${HEAD} -->`)], reviews: [review] }), { inputs: fixInputs() });
    assert.equal(sameHead.action, 'fix');
    const conflict = await runGate('pr-fix.yml', 'gate', repository({ comments: [], pull: { mergeable: false, mergeable_state: 'dirty' } }), { inputs: fixInputs() });
    assert.deepEqual([conflict.action, conflict.kind], ['fix', 'conflict']);
    const escalated = await runGate('pr-fix.yml', 'gate', repository({ checks: [checkRun(503, 'AI QA', 'failure')] }), { inputs: fixInputs({ 'max-rounds-hard': '3' }) });
    assert.equal(escalated.action, 'escalate');
  });

  it('cover every call of the merge decision gate', async () => {
    const decide = (state) => runGate('merge-decision.yml', 'gate', repository(state), { inputs: mergeInputs });
    assert.equal((await decide({ comments: [] })).action, 'decide');
    assert.equal((await decide({ comments: [], pull: { mergeable: false, mergeable_state: 'dirty' } })).repair, 'fix');
    assert.equal((await decide({ comments: [], checks: [checkRun(501, 'Quality Checks', 'failure')] })).repair, 'fix');
    const approval = { ...review, state: 'APPROVED', body: '' };
    assert.equal((await decide({ comments: [], checks: [CHECKS[0], reviewed('partial'), CHECKS[2]], uploaded: 'partial', reviews: [approval] })).action, 'decide');
    assert.equal((await decide({ comments: [], reviews: [{ ...review, state: 'CHANGES_REQUESTED', commit_id: OLD }] })).repair, 'handoff');
    // An unresolved thread with new feedback looks for a queued fix run.
    assert.equal((await decide({ comments: [], reviews: [{ ...review, commit_id: OLD }], threads: [{ isResolved: false }] })).handoff, 'true');
  });

  it('cover every call of the join, after a review and after QA', async () => {
    const event = { review, pull_request: { number: 7, head: { repo: { full_name: REPO } } }, repository: { default_branch: 'main' } };
    const joins = [
      ['quality-join.yml', 'join', { inputs: inputDefaults(readWorkflow('quality-join.yml')) }, event],
      ['qa.yml', 'join-qa', { inputs: { ...inputDefaults(readWorkflow('qa.yml')), 'pr-number': '7' } }, null]
    ];
    for (const [workflow, job, context, payload] of joins) {
      for (const [reviews, target] of [[[], 'merge-decision.yml'], [[review], 'pr-fix.yml']]) {
        const repo = repository({ comments: [], reviews });
        await runGate(workflow, job, repo, context, undefined, payload);
        assert.deepEqual(repo.dispatches().map((call) => call.route), [`/actions/workflows/${target}/dispatches`], `${workflow} ${job}`);
        assert.match(repo.calls.at(-1).body.body, /^<!-- quality-join head=/);
      }
    }
  });
});

// The verdict of the code review, from the check and the artifact of its run, through the gate jobs as declared.
describe('review verdict at the gates', () => {
  const decide = (state, inputs = {}) => runGate('merge-decision.yml', 'gate', repository({ comments: [], ...state }), { inputs: { ...mergeInputs, ...inputs } });
  const verdict = (value, extra = {}) => ({ checks: [CHECKS[0], reviewed(value), CHECKS[2]], uploaded: value, ...extra });

  it('dispatches a fix pass for changes, and hands a partial or missing verdict to a person with the reason', async () => {
    assert.equal((await decide(verdict('changes'))).repair, 'fix');
    for (const [state, reason] of [
      [verdict('partial'), /partial/],
      [{ checks: [CHECKS[0], checkRun(502, 'Code Review'), CHECKS[2]], uploaded: '' }, /no valid verdict/],
      [verdict('approve', { uploaded: '' }), /does not match its review run/],
      [verdict('approve', { uploaded: 'changes' }), /does not match its review run/],
      [{ checks: [CHECKS[0], reviewed('approve', OLD), CHECKS[2]] }, /not this commit/]
    ]) {
      const outputs = await decide(state);
      assert.deepEqual([outputs.action, outputs.repair], ['skip', 'handoff']);
      assert.match(outputs.repair_reason, reason);
    }
  });

  it('tells a person when the check comes from another workflow file, and decides without a review only when told so', async () => {
    const wrongFile = await decide({}, { 'review-workflow': 'review.yml' });
    assert.equal(wrongFile.repair, 'handoff');
    assert.match(wrongFile.repair_reason, /review workflow file name.*workflow_dispatch/);
    const none = [CHECKS[0], CHECKS[2]];
    const waiting = await decide({ checks: none });
    assert.deepEqual([waiting.action, waiting.repair], ['skip', '']);
    assert.equal((await decide({ checks: none }, { 'review-check-name': '' })).action, 'decide');
  });

  it('waits for a missing QA check at both gates, and decides without one only when told so', async () => {
    const checks = CHECKS.slice(0, 2);
    const waiting = await decide({ checks });
    assert.deepEqual([waiting.action, waiting.repair, waiting.handoff], ['skip', '', '']);
    assert.equal((await decide({ checks }, { 'qa-check-name': '' })).action, 'decide');
    const fix = async (inputs) => (await runGate('pr-fix.yml', 'gate', repository({ checks }), { inputs: fixInputs(inputs) })).action;
    assert.notEqual(await fix(), 'merge');
    assert.equal(await fix({ 'qa-check-name': '' }), 'merge');
  });

  it('decides once the missing QA has run: its end joins and dispatches the decision', async () => {
    const repo = repository({ comments: [] });
    await runGate('qa.yml', 'join-qa', repo, { inputs: { ...inputDefaults(readWorkflow('qa.yml')), 'pr-number': '7' } });
    assert.deepEqual(repo.dispatches().map((call) => call.route), ['/actions/workflows/merge-decision.yml/dispatches']);
    assert.equal((await runGate('merge-decision.yml', 'gate', repo, { inputs: mergeInputs })).action, 'decide');
  });

  it('ignores the comments of ignore-authors past the round limit, like the other gates', async () => {
    const reviews = [{ id: 8, user: { login: 'helper', type: 'User' }, state: 'COMMENTED', body: 'Note', commit_id: HEAD, submitted_at: '2026-01-05T00:00:00Z' }];
    const fix = async (inputs) => (await runGate('pr-fix.yml', 'gate', repository({ reviews }), { inputs: fixInputs(inputs) })).action;
    assert.notEqual(await fix(), 'merge');
    assert.equal(await fix({ 'ignore-authors': 'helper' }), 'merge');
  });

  it('decides after a pass without a push only when its report settles every finding', async () => {
    const round = (state, extra = []) => [bot(`<!-- pr-fix round=1 head=${HEAD} -->\nDone.${state ? `\npr-fix-state: ${state}` : ''}`, '2026-01-03T00:00:00Z'), ...extra];
    const after = (comments, extra = {}) => decide(verdict('changes', { comments, ...extra }));
    assert.equal((await after(round('settled findings=2'))).action, 'decide');
    const forged = round('settled findings=2').map((comment) => ({ ...comment, user: { login: 'github-actions[bot]', type: 'Bot' } }));
    assert.notEqual((await after(forged)).action, 'decide');
    const ledger = bot('<!-- ai-pr-fix-ledger v1 -->\n| id | source | finding | attempts | status |\n|---|---|---|---|---|\n| F-2 | review | x | 1 | open |', '2026-01-03T00:00:00Z');
    for (const [comments, reason, extra] of [
      [round('open findings=2: finding f-2 is still open'), /f-2 is still open/],
      [round('missing findings=0: no report'), /no report/],
      [round(''), /does not say/],
      [round('settled findings=0'), /listed no finding/],
      [round('settled findings=2', [ledger]), /ledger still has finding F-2 open/]
    ]) {
      const outputs = await after(comments, extra);
      assert.deepEqual([outputs.action, outputs.repair], ['skip', 'handoff'], outputs.repair_reason);
      assert.match(outputs.repair_reason, reason);
    }
    assert.equal((await after(round('settled findings=2'), { threads: [{ isResolved: false }] })).handoff, 'true');
  });

  it('past the round limit, escalates a partial review instead of running another round', async () => {
    const outputs = await runGate('pr-fix.yml', 'gate', repository(verdict('partial')), { inputs: fixInputs() });
    assert.equal(outputs.action, 'escalate');
  });
});
