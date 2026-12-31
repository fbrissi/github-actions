// A gate that fails starts no other job, so each gate (PR Fix, merge decision, both joins, and the feedback dispatch) has a job that hands the
// pull request to a person. It starts only for a failure, needs nothing callers do not already grant, and leaves one
// comment per commit that no gate, join, or quality failure reads as a marker of its own.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { envName, handoff, readContext, resume } from '../actions/ai-delivery/main.mjs';
import { envName as gateEnv, fixGate, mergeGate, qualityFailure, qualityJoin, readContext as gateContext } from '../actions/pr-gate/main.mjs';
import { guard, inputDefaults, jobsOf, readWorkflow, render, starts } from './workflow-helpers.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'acme/app';
const HEAD = 'a'.repeat(40);
const silent = { info() {}, notice() {}, warning() {} };
const github = { token: 'job-token', repository: REPO, event: { pull_request: { number: 7, head: { repo: { full_name: REPO } } } } };

const GATES = [
  { workflow: 'pr-fix.yml', gate: 'gate', job: 'gate-failed', stage: 'pr-fix', marker: 'pr-fix gate-failed', resumes: 'pr-fix.yml', app: true },
  { workflow: 'pr-fix.yml', gate: 'merge', job: 'gate-failed', stage: 'merge-decision', marker: 'pr-fix merge-dispatch-failed', resumes: 'decide.yml', app: true },
  { workflow: 'pr-fix.yml', gate: 'follow-up', job: 'gate-failed', stage: 'merge-decision', marker: 'pr-fix merge-dispatch-failed', resumes: 'decide.yml', app: true },
  { workflow: 'merge-decision.yml', gate: 'gate', job: 'gate-failed', stage: 'merge-decision', marker: 'merge-decision gate-failed', resumes: 'caller.yml', app: true },
  { workflow: 'quality-join.yml', gate: 'join', job: 'join-failed', stage: 'qa', marker: 'quality-join failed', resumes: 'my-qa.yml', app: false },
  { workflow: 'pr-feedback-dispatch.yml', gate: 'dispatch', job: 'dispatch-failed', stage: 'merge-decision', marker: 'feedback-dispatch failed', resumes: 'decide.yml', app: false },
  { workflow: 'qa.yml', gate: 'join-qa', job: 'join-failed', stage: 'qa', marker: 'quality-join failed', resumes: 'my-qa.yml', app: false }
];

const contextOf = ({ workflow }) => ({
  github,
  inputs: { ...inputDefaults(readWorkflow(workflow)), 'pr-number': '7', 'branch-prefixes': 'ai/', 'qa-workflow': 'my-qa.yml', 'merge-workflow': 'decide.yml' }
});
// The jobs before the failed one succeeded.
const needsWith = ({ gate }, result) => ({
  gate: { result: 'success', outputs: { action: 'merge' } }, merge: { result: 'skipped' }, fix: { result: gate === 'follow-up' ? 'success' : 'skipped' }, [gate]: { result, outputs: {} }
});

// Runs the handoff step of the job with a token that has only the permissions the job gets, on these comments.
async function runHandoff(gate, comments = []) {
  const context = { ...contextOf(gate), needs: needsWith(gate, 'failure'), steps: { 'app-token': { outputs: { token: 'app-token' } } } };
  const job = jobsOf(readWorkflow(gate.workflow))[gate.job];
  const step = job.steps.find((item) => item.with.command === 'handoff');
  const values = Object.fromEntries(Object.entries(step.with).map(([name, value]) => [name, String(render(value, context))]));
  const token = job.steps.find((item) => item.id === 'app-token')?.with ?? {};
  const permissions = gate.app
    ? Object.fromEntries(Object.entries(token).filter(([name]) => name.startsWith('permission-')).map(([name, level]) => [name.slice('permission-'.length), level]))
    : job.permissions;
  assert.equal(values['github-token'], gate.app ? 'app-token' : 'job-token');
  const bot = { login: gate.app ? 'agent[bot]' : 'github-actions[bot]', type: 'Bot' };
  const api = {
    async request(method, path, body) {
      if (method === 'POST') comments.push({ id: comments.length + 1, user: bot, created_at: '2026-01-05T00:00:00Z', body: body.body });
      if (method === 'PATCH') Object.assign(comments.find((comment) => path.endsWith(`/${comment.id}`)), body);
      const data = path.endsWith('/pulls/7')
        ? { number: 7, state: 'open', body: 'Closes #3', user: { login: 'alice', type: 'User' }, head: { sha: HEAD }, milestone: null }
        : path.endsWith('/issues/7/comments') ? comments : { number: 3, user: { login: 'alice', type: 'User' } };
      return { status: 200, data, headers: new Headers() };
    },
    graphql: async () => ({ repository: { pullRequest: { closingIssuesReferences: { nodes: [] } } } })
  };
  const ctx = readContext({
    GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '42', GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/caller.yml@refs/heads/main`,
    ...Object.fromEntries(Object.entries(values).map(([name, value]) => [envName(name), value]))
  });
  if (gate.workflow === 'pr-fix.yml') ctx.ownWorkflow = 'pr-fix.yml';
  await handoff(ctx, guard(api, REPO, permissions), silent);
  return comments;
}

for (const gate of GATES) {
  describe(`${gate.workflow}: ${gate.gate} fails`, () => {
    const job = jobsOf(readWorkflow(gate.workflow))[gate.job];

    it('starts the handoff for a failure only', () => {
      const run = (result, extra = {}) => starts(job, { ...contextOf(gate), needs: needsWith(gate, result), ...extra });
      assert.equal(run('failure'), true);
      for (const result of ['success', 'skipped', 'cancelled']) assert.equal(run(result), false, result);
      assert.equal(run('failure', { cancelled: true }), false, 'a cancelled run posts nothing');
    });

    it('starts no other job that could dispatch something', () => {
      const jobs = jobsOf(readWorkflow(gate.workflow));
      const after = Object.keys(jobs).filter((id) => jobs[id].needs.includes(gate.gate) && starts(jobs[id], { ...contextOf(gate), needs: needsWith(gate, 'failure') }));
      assert.deepEqual(after, [gate.job]);
      assert.deepEqual(job.steps.map((step) => step.with.command).filter(Boolean), ['handoff']);
      assert.equal(job.permissions.actions, undefined);
      assert.doesNotMatch(job.block, /permission-actions/);
    });

    it('posts one comment per commit, with the run and the stage to resume', async () => {
      const comments = await runHandoff(gate);
      await runHandoff(gate, comments);
      assert.equal(comments.length, 1);
      const [{ body }] = comments;
      assert.ok(body.startsWith(`<!-- ${gate.marker} head=${HEAD} -->\n@alice the AI delivery flow stopped at **${gate.stage}**`), body);
      assert.match(body, /\/actions\/runs\/42/);
      assert.match(body, new RegExp(`^Reply \`/ai-resume ${gate.stage}\` `, 'm'));
      assert.match(body, new RegExp(` workflow=${gate.resumes.replace('.', '\\.')} .*state=open -->`));
      assert.match(body, new RegExp(`gh workflow run ${gate.resumes.replace('.', '\\.')} -f pr_number=7`));
    });

    it('is resumed by naming the stage, also when the bot that posted it is not trusted', async () => {
      const comments = await runHandoff(gate);
      const calls = [];
      const api = {
        async request(method, path, body) {
          calls.push({ method, path, body });
          const data = path.endsWith('/permission') ? { permission: 'write' } : path.endsWith('/issues/7/comments') && method === 'GET' ? comments : { default_branch: 'main' };
          return { status: 200, data, headers: new Headers() };
        },
        paginate: async (path) => (await api.request('GET', path)).data
      };
      await resume(readContext({ GITHUB_REPOSITORY: REPO, [envName('bot-login')]: 'agent[bot]' }), api, silent, {
        action: 'created', repository: { default_branch: 'main' }, issue: { number: 7, pull_request: {} },
        comment: { id: 1, body: `/ai-resume ${gate.stage}`, user: { login: 'alice', type: 'User' } }
      });
      const dispatches = calls.filter((call) => call.path.endsWith('/dispatches'));
      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0].body.inputs.pr_number, '7');
    });
  });
}

describe('follow-up of a fix pass', () => {
  const job = jobsOf(readWorkflow('pr-fix.yml'))['gate-failed'];
  const run = (fix, publish, inputs = {}) => {
    const context = contextOf({ workflow: 'pr-fix.yml' });
    const needs = { gate: { result: 'success' }, merge: { result: 'skipped' }, fix: { result: fix }, 'fix-publish': { result: publish }, 'follow-up': { result: 'failure' } };
    return starts(job, { ...context, inputs: { ...context.inputs, ...inputs }, needs });
  };

  it('hands off only the dispatch after a pass that succeeded', () => {
    const split = { 'app-role-to-assume': 'apps' };
    assert.equal(run('success', 'skipped'), true);
    assert.equal(run('failure', 'skipped'), false, 'the follow-up of a failed pass posts its own handoff');
    assert.equal(run('success', 'success', split), true);
    assert.equal(run('success', 'failure', split), false);
  });
});

describe('concurrency of the join handoff', () => {
  it('uses one group for both joins, never the group of the join, whose one pending slot a handoff would take', () => {
    const group = (workflow, id) => render(/^ {6}group: (.+)$/m.exec(jobsOf(readWorkflow(workflow))[id].block)[1], contextOf({ workflow }));
    assert.equal(group('quality-join.yml', 'join-failed'), 'quality-join-handoff-acme/app-7');
    assert.equal(group('qa.yml', 'join-failed'), 'quality-join-handoff-acme/app-7');
    assert.equal(group('quality-join.yml', 'join'), group('qa.yml', 'join-qa'));
  });

  it('leaves a pull request from a fork alone, where the token cannot write', () => {
    const fork = { ...github, event: { pull_request: { number: 7, head: { repo: { full_name: 'other/app' } } } } };
    for (const [workflow, gate, id] of [['quality-join.yml', 'join', 'join-failed'], ['pr-feedback-dispatch.yml', 'dispatch', 'dispatch-failed']]) {
      assert.equal(starts(jobsOf(readWorkflow(workflow))[id], { github: fork, needs: { [gate]: { result: 'failure' } } }), false, workflow);
    }
  });
});

describe('gate handoffs and the other markers', () => {
  it('change no decision of the gates, the join, or the quality failure', async () => {
    const comments = [];
    for (const gate of GATES) await runHandoff(gate, comments);
    assert.equal(comments.length, 5, 'both joins share one comment');
    const pr = {
      number: 7, state: 'open', draft: false, labels: [], mergeable: true, user: { login: 'agent[bot]', type: 'Bot' },
      head: { ref: 'ai/login', sha: HEAD, repo: { full_name: REPO } }, base: { ref: 'release/1', sha: 'b'.repeat(40) }
    };
    const check = (id, name) => ({ id, name, status: 'completed', conclusion: 'success', external_id: String(id), check_suite: { id } });
    const api = (list) => {
      const calls = [];
      const request = async (method, path, body) => {
        calls.push({ method, path, body });
        const name = decodeURIComponent(/check_name=([^&]+)/.exec(path)?.[1] ?? '');
        const data = path.endsWith('/pulls/7') ? pr
          : path.endsWith('/issues/7/comments') ? list
            : /\/pulls\/7\/(reviews|comments)$/.test(path) ? []
              : /\/actions\/runs\/\d+$/.test(path) ? { path: `.github/workflows/${path.endsWith('/2') ? 'qa' : 'code-review'}.yml`, head_branch: 'main', event: 'workflow_dispatch', repository: { full_name: REPO } }
                : path.includes('/check-runs?') ? { check_runs: [check(1, 'Code Review'), check(2, 'AI QA')].filter((item) => !name || item.name === name) }
                  : path.endsWith('/jobs') || path.includes('/jobs?') ? { jobs: [{ name: 'Tests', conclusion: 'failure', steps: [{ name: 'Run tests', conclusion: 'failure' }] }] }
                    : { id: 9, default_branch: 'main', total_count: 0, workflow_runs: [] };
        return { status: 200, data, headers: new Headers() };
      };
      return {
        calls, request, paginate: async (path) => (await request('GET', path)).data,
        graphql: async () => ({ repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: {} } } } })
      };
    };
    const ctx = (values, event) => ({
      ...gateContext({ GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '42', ...Object.fromEntries(Object.entries(values).map(([name, value]) => [gateEnv(name), value])) }),
      ...(event ? { eventName: 'workflow_run', event } : {})
    });
    const shared = { 'pr-number': '7', 'branch-prefixes': 'ai/', 'fix-workflow': 'pr-fix.yml', 'merge-workflow': 'merge-decision.yml', 'qa-check-name': 'AI QA' };
    const failedRun = { workflow_run: { id: 5, name: 'Quality', conclusion: 'failure', event: 'pull_request', head_sha: HEAD, pull_requests: [{ number: 7, head: { sha: HEAD } }] } };
    const outcomes = async (list) => {
      const join = api(list);
      await qualityJoin(ctx(shared), join, 7);
      return {
        fix: (await fixGate(ctx(shared), api(list))).outputs,
        merge: (await mergeGate(ctx({ ...shared, 'human-approval-exempt-base-prefixes': 'release/' }), api(list))).outputs,
        quality: (await qualityFailure(ctx(shared, failedRun), api(list))).outputs,
        join: join.calls.filter((call) => call.path.endsWith('/dispatches')).map((call) => call.path)
      };
    };
    const without = await outcomes([]);
    assert.deepEqual([without.fix.action, without.merge.action, without.quality.action, without.join.length], ['fix', 'decide', 'fix', 1]);
    assert.deepEqual(await outcomes(comments), without);
  });

  it('a failed run of a gate is no quality failure, even when the caller listens to it', async () => {
    const unread = { request: () => { throw new Error('no API call expected'); } };
    for (const event of ['workflow_dispatch', 'pull_request_review']) {
      const result = await qualityFailure({ repo: REPO, eventName: 'workflow_run', event: { workflow_run: { conclusion: 'failure', event } } }, unread);
      assert.equal(result.outputs.action, 'skip');
    }
  });
});

describe('permissions the documented callers grant', () => {
  const LEVELS = ['none', 'read', 'write'];

  it('are what each workflow requests, in the table of docs/configuration.md', () => {
    const table = readFileSync(join(root, 'docs/configuration.md'), 'utf8').split('| Workflow | Caller job permissions |\n')[1].split('\n\n')[0];
    const rows = [...table.matchAll(/^\| (.+?) \| (.+) \|$/gm)].flatMap(([, names, granted]) => [...names.matchAll(/`([\w-]+\.yml)`/g)].map(([, name]) => [name, granted]));
    for (const { workflow } of GATES) assert.ok(rows.some(([name]) => name === workflow), workflow);
    for (const [name, granted] of rows) {
      const requested = {};
      for (const { permissions } of Object.values(jobsOf(readWorkflow(name)))) {
        for (const [scope, level] of Object.entries(permissions)) {
          if (LEVELS.indexOf(level) > LEVELS.indexOf(requested[scope] ?? 'none')) requested[scope] = level;
        }
      }
      assert.deepEqual(Object.fromEntries([...granted.matchAll(/`([a-z-]+): (\w+)`/g)].map((match) => match.slice(1))), requested, name);
    }
  });

  for (const [workflow, doc] of [
    ['pr-fix.yml', 'docs/workflows/pr-fix.md'], ['pr-fix.yml', 'docs/configuration.md'], ['pr-fix.yml', 'docs/delivery/branch-model.md'],
    ['merge-decision.yml', 'docs/workflows/merge-decision.md'], ['merge-decision.yml', 'docs/delivery/branch-model.md'],
    ['quality-join.yml', 'docs/workflows/review-and-qa.md'], ['pr-feedback-dispatch.yml', 'docs/workflows/pr-feedback-dispatch.md'], ['qa.yml', 'docs/workflows/review-and-qa.md']
  ]) {
    it(`cover every job of ${workflow} (${doc})`, () => {
      const blocks = [...readFileSync(join(root, doc), 'utf8').matchAll(new RegExp(`workflows/${workflow.replace('.', '\\.')}@v\\d+\\n {4}permissions:\\n((?: {6}[a-z-]+: \\w+\\n)+)`, 'g'))];
      assert.ok(blocks.length > 0);
      for (const [, block] of blocks) {
        const granted = Object.fromEntries([...block.matchAll(/([a-z-]+): (\w+)/g)].map((match) => [match[1], match[2]]));
        for (const [id, { permissions }] of Object.entries(jobsOf(readWorkflow(workflow)))) {
          for (const [name, level] of Object.entries(permissions)) {
            assert.ok(LEVELS.indexOf(granted[name] ?? 'none') >= LEVELS.indexOf(level), `${id} asks for ${name}: ${level}`);
          }
        }
      }
    });
  }
});
