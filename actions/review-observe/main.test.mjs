import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { envName } from '../pr-gate/main.mjs';
import { HEAD, OLD, REPO, round, withGitHub, world } from './github.fixture.mjs';
import { coverageCauses, partialCauses, readVerdictLine, supervise } from './main.mjs';
import { SECOND_PASS } from '../review-parts/results.mjs';
import { clean, fixArtifact } from './records.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SECRET = 'Ada Lovelace ada@example.com';
let dir;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'review-observe-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const file = (name, text) => { writeFileSync(join(dir, name), text); return join(dir, name); };
const node = (script, env) => new Promise((resolve) => {
  const started = Date.now();
  const child = spawn(process.execPath, [script], { env: { PATH: process.env.PATH, RUNNER_TEMP: dir, GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '1', ...env }, timeout: 30_000, killSignal: 'SIGKILL' });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stdout += chunk; });
  child.on('close', (status) => resolve({ status, stdout, took: Date.now() - started }));
});
const outputsOf = (path) => (existsSync(path) ? Object.fromEntries(readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])) : {});

async function observe(env) {
  const output = join(dir, 'observe-output');
  rmSync(output, { force: true });
  const run = await node(join(here, 'main.mjs'), { GITHUB_OUTPUT: output, ...env });
  const path = join(dir, 'review-observe', 'record.json');
  return { ...run, outputs: outputsOf(output), record: existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null };
}

// A v3 gate as its step runs it: what it sent to GitHub, its outputs, summary, log, and exit code.
async function gateStep(command, state, apiUrl, decisionFile, inputs = {}) {
  state.log.length = 0;
  for (const name of ['gate-output', 'gate-summary']) rmSync(join(dir, name), { force: true });
  const values = { command, 'pr-number': '7', 'branch-prefixes': 'feat/', 'review-check-name': 'Code Review', 'qa-check-name': 'AI QA', 'fix-workflow': 'pr-fix.yml', 'merge-workflow': 'merge-decision.yml', 'human-approval-exempt-base-prefixes': 'main', 'max-rounds': '3', ...inputs, 'decision-file': decisionFile };
  const { status, stdout } = await node(join(here, '../pr-gate/main.mjs'), {
    ...Object.fromEntries(Object.entries(values).map(([name, value]) => [envName(name), value])),
    GITHUB_API_URL: apiUrl, GITHUB_TOKEN: 't', GITHUB_OUTPUT: join(dir, 'gate-output'), GITHUB_STEP_SUMMARY: join(dir, 'gate-summary')
  });
  return { status, stdout: stdout.replace(/^The decision was not written for the observation.*\n/m, ''), log: state.log.map((item) => ({ ...item, body: item.body.replace(/"started_at":"[^"]+"/, '') })), outputs: outputsOf(join(dir, 'gate-output')), summary: readFileSync(join(dir, 'gate-summary'), 'utf8') };
}

describe('a v3 gate is the same with the observation off, on, and broken', () => {
  const states = { approve: {}, partial: { verdict: 'partial' }, missing: { verdict: '' }, changes: { verdict: 'changes' }, 'failed QA': { qa: 'failure' }, 'open threads': { threads: 1 }, 'past the round limit': { comments: [1, 2, 3].map((number) => round(number, OLD, number)) } };
  for (const command of ['quality-join', 'merge-gate', 'fix-gate']) {
    for (const [name, changes] of Object.entries(states)) {
      it(`${command}, ${name}`, async () => {
        const state = world(changes);
        await withGitHub(state, async (apiUrl) => {
          const off = await gateStep(command, state, apiUrl, '');
          const on = await gateStep(command, state, apiUrl, join(dir, 'decision.json'));
          const broken = await gateStep(command, state, apiUrl, join(dir, 'no', 'such', 'folder.json'));
          assert.equal(off.status, 0);
          assert.deepEqual(on, off);
          assert.deepEqual(broken, off);
          // The observation itself: no request but reads, and no trace in the outputs of the gate.
          state.log.length = 0;
          const seen = await observe({ COMMAND: 'gate', DECISION_FILE: join(dir, 'decision.json'), GITHUB_API_URL: apiUrl, GITHUB_TOKEN: 't' });
          assert.equal(seen.status, 0);
          assert.ok(seen.record, seen.stdout);
          assert.deepEqual(state.log.filter(({ method, path, body }) => method !== 'GET' && !(path === '/graphql' && /^\{"query":"\s*query/.test(body))), []);
          assert.deepEqual(outputsOf(join(dir, 'gate-output')), off.outputs);
        });
      });
    }
  }
});

describe('a broken observation', () => {
  const decision = (outputs = { action: 'decide', head_sha: HEAD }) => file('decision.json', JSON.stringify({ command: 'merge-gate', inputs: { 'pr-number': '7' }, outputs, summary: [SECRET] }));

  it('succeeds without a record when the decision is missing or not readable', async () => {
    for (const DECISION_FILE of ['', join(dir, 'none.json'), file('bad.json', '{"command":'), file('empty.json', '{}'), file('odd.json', '{"command":"merge-gate"}')]) {
      const { status, record, outputs } = await observe({ COMMAND: 'gate', DECISION_FILE });
      assert.deepEqual([status, record, outputs.artifact], [0, null, undefined]);
    }
  });

  it('succeeds with an unknown v4 decision when GitHub refuses everything', async () => {
    await withGitHub(world({ fail: [[/./, 401]] }), async (apiUrl) => {
      const { status, record } = await observe({ COMMAND: 'gate', DECISION_FILE: decision(), GITHUB_API_URL: apiUrl });
      assert.deepEqual([status, record.v3.decision, record.v4, record.unread], [0, 'merge', { decision: 'unknown', code: 'unread' }, ['internal']]);
    });
  });

  it('is cut at its time limit when GitHub does not answer', async () => {
    await withGitHub(world({ fail: [[/./, 'hang']] }), async (apiUrl) => {
      const script = file('limit.mjs', `import { supervise } from ${JSON.stringify(join(here, 'main.mjs'))}; supervise(process.env, { limit: 700 });`);
      const { status, took } = await node(script, { COMMAND: 'gate', DECISION_FILE: decision(), GITHUB_API_URL: apiUrl, GITHUB_OUTPUT: join(dir, 'out') });
      assert.equal(status, 0);
      assert.ok(took < 5000, `took ${took} ms`);
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'review-observe/record.json'), 'utf8')).unread, ['timeout']);
      assert.equal(outputsOf(join(dir, 'out')).artifact, 'review-observation-gate-merge-1');
    });
  });

  it('succeeds when it cannot even start', async () => {
    assert.equal((await observe({ COMMAND: 'unknown' })).status, 0);
    assert.equal((await observe({ COMMAND: 'gate', DECISION_FILE: decision(), RUNNER_TEMP: join(dir, 'decision.json') })).status, 0);
    const { log } = console;
    console.log = () => {};
    try { supervise({}); } finally { console.log = log; }
  });
});

describe('the verdict', () => {
  it('counts only as the exact last line', () => {
    assert.deepEqual(readVerdictLine('text\nreview-verdict: approve\r\n\n'), { verdict: 'approve', problem: '' });
    assert.deepEqual(readVerdictLine('review-verdict: approve\nmore'), { verdict: '', problem: 'not-last-line' });
    assert.deepEqual(readVerdictLine('`review-verdict: approve`'), { verdict: '', problem: 'not-last-line' });
    assert.deepEqual(readVerdictLine('5 stars'), { verdict: '', problem: 'no-line' });
    assert.deepEqual(readVerdictLine('\n'), { verdict: '', problem: 'no-output' });
  });
  it('names the cause of a partial review in words of its own', () => {
    assert.deepEqual(partialCauses('Not covered: src/a.js, the read timed out'), ['timeout']);
    assert.deepEqual(partialCauses('- **Not covered:** the diff, access denied (403)'), ['access', 'diff']);
    assert.deepEqual(partialCauses(`Not covered: ${SECRET}`), ['other']);
    assert.deepEqual(partialCauses('Not covered: none'), ['not-stated']);
    assert.deepEqual(coverageCauses({ missing: ['a'], invalid: [{ reason: 'its run failed' }, { reason: SECRET }], results: [{ failure: SECRET }] }), ['run-failed', 'invalid-result', 'failure-reported']);
    assert.deepEqual(coverageCauses({ missing: ['a'], invalid: [], results: [] }), ['files-not-reviewed']);
    assert.deepEqual(coverageCauses({ missing: [], invalid: [], results: [] }), []);
  });
});

it('reads why a review in parts is partial from the results conclude read', async () => {
  const part = join(dir, 'review-parts/parts/result-1');
  mkdirSync(join(dir, 'review-parts/scope'), { recursive: true });
  mkdirSync(part, { recursive: true });
  file('review-parts/scope/scope.json', JSON.stringify({ files: [{ path: 'a.js', status: 'modified' }], parts: [{ id: '1', files: ['a.js'], lines: 1 }] }));
  file('review-parts/parts/result-1/status.json', JSON.stringify({ schema: 1, part: '1', outcome: 'failure' }));
  const { outputs, record } = await observe({ COMMAND: 'coverage', PREFIX: 'result-' });
  assert.match(outputs.causes, /\brun-failed\b/);
  assert.equal(record, null);
});

it('counts the files of a review in parts that were not seen being opened, without their paths', async () => {
  const scope = { files: ['a', 'b', 'c', 'd'].map((path) => ({ path, status: path === 'd' ? 'deleted' : 'modified' })), parts: [{ id: '1', files: ['a', 'b'], lines: 1 }, { id: '2', files: ['c', 'd'], lines: 1 }] };
  const put = (id, files, opened) => {
    const part = join(dir, 'review-parts/parts', `result-${id}`);
    mkdirSync(part, { recursive: true });
    writeFileSync(join(part, 'status.json'), JSON.stringify({ schema: 1, part: id, outcome: 'success' }));
    writeFileSync(join(part, 'result.json'), JSON.stringify({ schema: 1, part: id, filesReviewed: files, findings: [], notConfirmed: [], failure: null }));
    writeFileSync(join(part, 'opened-files.json'), JSON.stringify({ schema: 1, available: opened !== null, files: opened ?? [] }));
  };
  const counts = async () => JSON.parse((await observe({ COMMAND: 'coverage', PREFIX: 'result-' })).outputs.coverage);
  mkdirSync(join(dir, 'review-parts/scope'), { recursive: true });
  file('review-parts/scope/scope.json', JSON.stringify(scope));
  put('1', ['a', 'b'], ['a']);
  put('2', ['c', 'd'], []);
  assert.deepEqual(await counts(), { files: 4, unopenedFirst: 2, unopenedSecond: 2, lists: 'all', secondPass: 'no-list' });
  put(SECOND_PASS, ['b', 'c'], ['b']);
  assert.deepEqual(await counts(), { files: 4, unopenedFirst: 2, unopenedSecond: 1, lists: 'all', secondPass: 'list' });
  put('2', ['c', 'd'], null);
  assert.equal((await counts()).lists, 'some');
  put('1', ['a', 'b'], ['a', 'b']);
  assert.deepEqual(await counts(), { files: 4, unopenedFirst: 0, unopenedSecond: 0, lists: 'some', secondPass: 'not-needed' });
});

describe('the records of a review and of a fix pass', () => {
  const review = { COMMAND: 'review', PR_NUMBER: '7', HEAD_SHA: HEAD, RESULT: 'success', IN_PARTS: 'false' };

  it('proves a verdict with the artifact v4 looks for, and only a verdict', async () => {
    const said = await observe({ ...review, VERDICT: 'partial', CAUSES: 'timeout', STARTED_AT: new Date(Date.now() - 90_000).toISOString() });
    assert.equal(said.outputs.proof, `code-review-verdict-7-${HEAD}-1-partial`);
    assert.deepEqual([said.record.verdict, said.record.causes, said.record.mode, said.record.parts], ['partial', ['timeout'], 'whole', 1]);
    assert.ok(said.record.seconds >= 89 && said.record.seconds < 150, String(said.record.seconds));
    const missing = await observe({ ...review, CAUSES: 'no-line' });
    assert.deepEqual([missing.record.verdict, missing.record.causes, missing.record.seconds, missing.outputs.proof], ['missing', ['no-line'], null, '']);
    for (const [change, result] of [[{ RESULT: 'failure' }, 'failure'], [{ STALE: 'true' }, 'stale']]) {
      const other = await observe({ ...review, ...change, VERDICT: 'approve' });
      assert.deepEqual([other.record.result, other.record.verdict, other.outputs.proof], [result, 'none', '']);
    }
  });

  it('counts the parts of a review in parts', async () => {
    const { record } = await observe({ ...review, IN_PARTS: 'true', MODE: 'parts', PARTS: '["1","2","3"]', VERDICT: 'approve' });
    assert.deepEqual([record.mode, record.parts, record.verdict, record.coverage], ['parts', 3, 'approve', null]);
    const coverage = { files: 4, unopenedFirst: 2, unopenedSecond: 1, lists: 'all', secondPass: 'list' };
    assert.deepEqual((await observe({ ...review, COVERAGE: JSON.stringify({ ...coverage, path: SECRET }) })).record.coverage, coverage);
    assert.equal((await observe({ ...review, COVERAGE: JSON.stringify({ ...coverage, files: SECRET }) })).record.coverage, null);
  });

  it('records the size, time, cost, and verdict of an agent, and none of its text', async () => {
    const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: join(dir, 'repo'), encoding: 'utf8' }).stdout.trim();
    mkdirSync(join(dir, 'repo'));
    git('init', '-q');
    file('repo/a.txt', 'one\n');
    git('add', '.'); git('commit', '-qm', 'one');
    const base = git('rev-parse', 'HEAD');
    file('repo/a.txt', 'two\nthree\n');
    git('commit', '-qam', 'two');
    const usage = { schema: 1, seconds: 61, timedOut: false, costUsd: 0.5, tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } };
    const env = { COMMAND: 'agent', ROLE: 'review', PR_NUMBER: '7', HEAD_SHA: git('rev-parse', 'HEAD'), BASE_SHA: base, HARNESS: 'claude', OUTCOME: 'success', GITHUB_WORKSPACE: join(dir, 'repo'), OUTPUT_FILE: file('output', `${SECRET}\nreview-verdict: changes`), USAGE_FILE: file('usage', JSON.stringify(usage)) };
    const { record, outputs, stdout } = await observe(env);
    assert.deepEqual(record.size, { files: 1, additions: 2, deletions: 1 });
    assert.deepEqual([record.seconds, record.costUsd, record.tokens], [61, 0.5, usage.tokens]);
    assert.deepEqual([outputs.verdict, outputs.causes, outputs.artifact], ['changes', '', 'review-observation-agent-review-1-1']);
    assert.doesNotMatch(JSON.stringify(record) + stdout + JSON.stringify(outputs), /Ada|example\.com/);
    const bare = await observe({ ...env, USAGE_FILE: join(dir, 'none'), BASE_SHA: OLD });
    assert.deepEqual([bare.record.costUsd, bare.record.tokens, bare.record.seconds, bare.record.size], [null, null, null, null]);
  });

  it('names the artifact of a fix pass by whether every finding is settled', async () => {
    const fix = { COMMAND: 'fix', KIND: 'fix', PR_NUMBER: '7', HEAD_SHA: HEAD, OUTCOME: 'success' };
    const missing = await observe({ ...fix, OUTPUT_FILE: file('output', `Fixed. ${SECRET}`) });
    assert.deepEqual([missing.record.state, missing.outputs.artifact], ['missing', fixArtifact(7, HEAD, 'unsettled')]);
    assert.equal((await observe({ ...fix, OUTCOME: 'failure' })).record.state, 'failed');
    assert.equal((await observe({ ...fix, KIND: 'conflict' })).record, null);
  });
});

it('a record keeps only known fields, and is refused with a value of another kind', () => {
  const record = { schema: 1, kind: 'gate', gate: 'join', pr: 7, head: HEAD, run: 1, attempt: 1, at: '2026-01-01T00:00:00Z', v3: { decision: 'merge', reason: SECRET }, v4: { decision: 'person', code: 'review-partial', reason: SECRET }, verdict: 'partial', reviewRun: 5, unread: [], title: SECRET };
  assert.doesNotMatch(JSON.stringify(clean(record)), /Ada/);
  for (const change of [{ v4: { decision: 'person', code: SECRET } }, { unread: [SECRET] }, { head: 'main' }, { pr: '7' }, { verdict: SECRET }, { kind: 'other' }, { at: SECRET }]) {
    assert.equal(clean({ ...record, ...change }), null, JSON.stringify(change));
  }
});
