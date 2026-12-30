// Each case runs the real v3 gate on a GitHub, and then the observation on the same GitHub.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { createClient } from '../ai-delivery/github.mjs';
import { envName, main as gate } from '../pr-gate/main.mjs';
import { observeGate, readOnly, v3Decision } from './decide.mjs';
import { HEAD, OLD, REPO, REVIEW_RUN, at, bot, round, withGitHub, world } from './github.fixture.mjs';
import { clean, fixArtifact } from './records.mjs';

const dir = mkdtempSync(join(tmpdir(), 'review-observe-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const silent = async (work) => {
  const { log } = console;
  console.log = () => {};
  try { return await work(); } finally { console.log = log; }
};

const INPUTS = {
  'quality-join': { 'qa-check-name': 'AI QA', 'review-check-name': 'Code Review', 'fix-workflow': 'pr-fix.yml', 'merge-workflow': 'merge-decision.yml' },
  'merge-gate': { 'fix-branch-prefixes': 'feat/', 'review-check-name': 'Code Review', 'fix-workflow': 'pr-fix.yml', 'required-human-approvals': '0', 'human-approval-exempt-base-prefixes': 'main', 'max-rounds': '3', 'hold-labels': 'hold' },
  'fix-gate': { 'branch-prefixes': 'feat/', 'review-check-name': 'Code Review', 'merge-workflow': 'merge-decision.yml', 'max-rounds': '3', 'max-rounds-hard': '3' }
};

async function observe(command, state, { inputs = {}, options = {}, before = () => {} } = {}) {
  return withGitHub(state, (apiUrl) => silent(async () => {
    const api = createClient({ token: 't', apiUrl, sleep: async () => {} });
    const file = join(dir, 'decision.json');
    const values = { ...INPUTS[command], ...inputs, command, 'pr-number': '7', 'decision-file': file };
    await gate({ ...Object.fromEntries(Object.entries(values).map(([name, value]) => [envName(name), value])), GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '42' }, api);
    before(state);
    state.log.length = 0;
    const record = await observeGate(JSON.parse(readFileSync(file, 'utf8')), { api, repo: REPO, ...options });
    assert.deepEqual(state.log.filter(({ method, path }) => method !== 'GET' && path !== '/graphql'), [], 'the observation wrote');
    if (record) assert.ok(clean({ schema: 1, run: 1, attempt: 1, at: at(0), ...record }), 'the record is valid');
    return record;
  }));
}
const short = (record) => [record.v3.decision, record.v4.decision, record.v4.code, record.verdict].join(' ');

describe('the join', () => {
  it('agrees when the review approves and QA passes', async () => {
    const record = await observe('quality-join', world());
    assert.equal(short(record), 'merge merge approved approve');
    assert.deepEqual([record.gate, record.pr, record.head, record.reviewRun, record.unread], ['join', 7, HEAD, REVIEW_RUN, []]);
  });
  it('hands a partial review and one without a verdict to a person, which v3 sends to the merge decision', async () => {
    assert.equal(short(await observe('quality-join', world({ verdict: 'partial' }))), 'merge person review-partial partial');
    assert.equal(short(await observe('quality-join', world({ verdict: '' }))), 'merge person review-missing missing');
  });
  it('sends findings v3 does not see to a fix pass', async () => {
    assert.equal(short(await observe('quality-join', world({ verdict: 'changes' }))), 'merge fix review-changes changes');
  });
  it('agrees on failed QA', async () => {
    assert.equal(short(await observe('quality-join', world({ qa: 'failure' }))), 'fix fix qa-failed approve');
  });
  it('records nothing when v3 decided nothing', async () => {
    const state = world();
    state.checks[1].status = 'in_progress';
    assert.equal(await observe('quality-join', state), null);
  });
  it('uses the newest attempt of the review', async () => {
    const state = world();
    state.runArtifacts[REVIEW_RUN] = [10, 9].map((attempt) => ({ name: `code-review-verdict-7-${HEAD}-${attempt}-${attempt === 10 ? 'partial' : 'approve'}` }));
    assert.equal((await observe('quality-join', state)).verdict, 'partial');
  });
});

describe('the merge gate', () => {
  it('agrees on an approved head', async () => {
    assert.equal(short(await observe('merge-gate', world())), 'merge merge approved approve');
  });
  it('stops a partial review that v3 decides', async () => {
    assert.equal(short(await observe('merge-gate', world({ verdict: 'partial' }))), 'merge person review-partial partial');
  });
  it('lets the approval of a person with write access replace the verdict', async () => {
    const reviews = [{ id: 5, user: { login: 'alice', type: 'User' }, state: 'APPROVED', commit_id: HEAD, submitted_at: at(20), body: '' }];
    assert.equal(short(await observe('merge-gate', world({ verdict: 'partial', reviews }))), 'merge merge approved-by-person partial');
    assert.equal(short(await observe('merge-gate', world({ verdict: 'partial', reviews, permission: 'read' }))), 'merge person review-partial partial');
  });
  it('waits like v3 on what both check the same way', async () => {
    const state = world();
    state.pr.draft = true;
    assert.equal(short(await observe('merge-gate', state)), 'wait wait same-rule approve');
  });
  it('agrees on red checks, and on open threads', async () => {
    const state = world();
    state.checks[2].conclusion = 'failure';
    assert.equal(short(await observe('merge-gate', state)), 'fix fix checks-failed approve');
    assert.equal(short(await observe('merge-gate', world({ threads: 2 }))), 'person person open-threads approve');
  });
  it('waits like v3 when this head was already decided, and asks for the same approvals', async () => {
    assert.equal(short(await observe('merge-gate', world({ comments: [bot(`<!-- merge-decision head=${HEAD} -->`)] }))), 'wait wait already-decided approve');
    assert.equal(short(await observe('merge-gate', world(), { inputs: { 'required-human-approvals': '1', 'human-approval-exempt-base-prefixes': '' } })), 'person person approvals-missing approve');
  });
  it('waits for the pass the join dispatched', async () => {
    const comments = [bot(`<!-- quality-join head=${HEAD} review-check=11 qa-check=12 reviews=0 -->`)];
    assert.equal(short(await observe('merge-gate', world({ verdict: 'changes', comments }))), 'merge wait review-changes changes');
  });
});

describe('a fix pass that pushed nothing', () => {
  const state = (suffix) => world({ verdict: 'changes', comments: [round(1)], artifacts: suffix ? [{ name: fixArtifact(7, HEAD, suffix), created_at: at(31) }] : [] });
  it('is settled, or left to a person, by the state its artifact says', async () => {
    assert.equal(short(await observe('merge-gate', state('settled'))), 'merge merge settled changes');
    assert.equal(short(await observe('merge-gate', state('unsettled'))), 'merge person fix-open changes');
    assert.equal(short(await observe('merge-gate', state('settled-none'))), 'merge person fix-open changes');
  });
  it('is not known when the pass was not observed, or its artifact is of an earlier pass', async () => {
    const record = await observe('merge-gate', state(''));
    assert.equal(short(record), 'merge unknown unread changes');
    assert.deepEqual(record.unread, ['fix-report']);
    const older = state('settled');
    older.artifacts[0].created_at = at(29);
    assert.equal((await observe('merge-gate', older)).v4.decision, 'unknown');
  });
});

describe('the PR Fix gate', () => {
  const past = (changes) => world({ comments: [1, 2, 3].map((number) => round(number, OLD, number)), ...changes });
  it('has the rules of v3 under the round limit', async () => {
    assert.equal(short(await observe('fix-gate', world({ verdict: 'changes' }))), 'fix fix same-rule changes');
  });
  it('past the limit, hands a partial review to a person where v3 sends it to the merge decision', async () => {
    assert.equal(short(await observe('fix-gate', past())), 'merge merge approved approve');
    assert.equal(short(await observe('fix-gate', past({ verdict: 'partial' }))), 'merge person review-partial partial');
  });
  it('without actions: read, v4 is unknown and v3 stays as it was', async () => {
    const record = await observe('fix-gate', past({ fail: [[/\/actions\//, 403]] }));
    assert.equal(short(record), 'person unknown unread unknown');
    assert.deepEqual(record.unread, ['actions-403']);
  });
});

describe('what cannot be read', () => {
  const cases = [
    ['actions-403', /\/actions\/runs/, 403], ['actions-404', /\/actions\/runs\/\d+/, 404], ['permission-403', /\/collaborators\//, 403],
    ['threads-403', /\/graphql/, 403], ['reviews-500', /\/pulls\/7\/reviews/, 500], ['checks-403', /\/check-runs/, 403], ['comments-502', /\/issues\/7/, 502]
  ];
  for (const [fact, pattern, status] of cases) {
    it(`is recorded as ${fact}, never guessed`, async () => {
      const reviews = [{ id: 5, user: { login: 'alice', type: 'User' }, state: 'APPROVED', commit_id: HEAD, submitted_at: at(20), body: '' }];
      const record = await observe('merge-gate', world({ reviews }), { before: (state) => state.fail.push([pattern, status]) });
      assert.deepEqual([record.v3.decision, record.v4.decision], ['merge', 'unknown']);
      assert.ok(record.unread.includes(fact), record.unread.join());
    });
  }
  it('is the head when it moved after the decision', async () => {
    const record = await observe('merge-gate', world(), { before: (state) => { state.pr = { ...state.pr, head: { ...state.pr.head, sha: OLD } }; } });
    assert.deepEqual([record.v4.decision, record.unread[0]], ['unknown', 'head-moved']);
  });
});

it('takes the name and workflow of the review from its own inputs where the gate has none', async () => {
  const state = world();
  state.checks[0].name = 'Review';
  state.runs[REVIEW_RUN].path = '.github/workflows/review.yml';
  assert.equal((await observe('merge-gate', state)).verdict, 'none');
  assert.equal(short(await observe('merge-gate', state, { options: { reviewWorkflow: 'review.yml', reviewCheckName: 'Review' } })), 'merge merge approved approve');
});

it('refuses every write', async () => {
  const api = readOnly({ request: () => assert.fail('sent'), graphql: () => assert.fail('sent') });
  await assert.rejects(api.request('POST', '/x', {}), /never writes/);
  await assert.rejects(api.graphql('mutation { x }'), /never writes/);
});

it('reads what each v3 command decided', () => {
  const of = (command, outputs, summary = []) => v3Decision({ command, inputs: { 'pr-number': '#7', 'merge-workflow': 'm.yml' }, outputs, summary })?.decision;
  assert.deepEqual(['fix', 'escalate', 'merge', 'skip'].map((action) => of('fix-gate', { action })), ['fix', 'person', 'merge', 'wait']);
  assert.equal(of('merge-gate', { action: 'skip', repair: 'handoff' }), 'person');
  assert.equal(of('merge-gate', { action: 'skip', repair: 'fix' }), 'fix');
  assert.equal(of('fix-record', {}), undefined);
  assert.equal(of('quality-join', {}, ['Waiting for AI QA']), undefined);
});
