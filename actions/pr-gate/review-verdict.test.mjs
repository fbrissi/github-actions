import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { confirmedVerdict, decideReview, openLedgerFinding, settleReport } from './review-verdict.mjs';

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const KEY = '0123456789ab';
const at = (hour) => `2026-01-01T${String(hour).padStart(2, '0')}:00:00Z`;

it('has no import, so another branch can take the file alone', () => {
  assert.doesNotMatch(readFileSync(new URL('review-verdict.mjs', import.meta.url), 'utf8'), /^import |\bimport\(|\brequire\(/m);
});

describe('confirmedVerdict', () => {
  const output = (verdict = 'approve', head = HEAD) => `Done.\n\nreview-verdict: ${verdict}\nreviewed-commit: ${head}\nreviewed-base: main`;
  const proof = (verdict = 'approve', { number = 7, head = HEAD, attempt = 1, key = KEY } = {}) => `code-review-verdict-${number}-${head}-${key}-${attempt}-${verdict}`;
  const read = (text, artifacts, extra) => confirmedVerdict({ output: text, artifacts, head: HEAD, number: 7, attempt: 1, base: 'main', baseKey: KEY, ...extra });

  it('accepts a verdict its run uploaded for the same pull request and commit', () => {
    for (const verdict of ['approve', 'changes', 'partial']) assert.deepEqual(read(output(verdict), [proof(verdict)]), { verdict, problem: '' });
  });

  it('refuses a verdict the run did not upload: edited, copied from another pull request or commit, or absent', () => {
    for (const artifacts of [[], [proof('changes')], [proof('approve', { number: 8 })], [proof('approve', { head: OLD })], [proof('approve', { key: 'f'.repeat(12) })], [proof('approve'), proof('changes')]]) {
      assert.equal(read(output(), artifacts).verdict, '');
      assert.match(read(output(), artifacts).problem, /does not match its review run/);
    }
  });

  it('takes only the attempt of the run itself, whatever the names claim', () => {
    const artifacts = [proof('approve', { attempt: 2 }), proof('changes', { attempt: 10 }), proof('approve', { attempt: 99 })];
    assert.equal(read(output('changes'), artifacts, { attempt: 10 }).verdict, 'changes');
    for (const attempt of [10, 11, undefined]) assert.match(read(output('approve'), artifacts, { attempt }).problem, /does not match its review run/);
  });

  it('refuses a verdict for another base branch, and says so', () => {
    assert.deepEqual(read(output(), [proof()], { base: 'release/2' }), {
      verdict: '', rebased: true, problem: 'the code review is for the base branch main, not release/2, so an approval counts only after a new review'
    });
    assert.match(read(output().replace(/\nreviewed-base.*/, ''), [proof()]).problem, /names no base branch/);
  });

  it('refuses an older commit, an unknown value, two verdicts, and the text of a v3 review', () => {
    assert.match(read(output('approve', OLD), [proof('approve', { head: OLD })]).problem, /is for bbbbbbb/);
    for (const text of [output('approved'), `${output()}\nreview-verdict: changes`, 'The AI harness completed the pull request review.', undefined, ` ${output().split('\n')[2]}`]) {
      assert.match(read(text, [proof()]).problem, /no valid verdict/);
    }
  });
});

describe('settleReport', () => {
  const state = (...lines) => settleReport(lines.join('\n')).state;

  it('is settled when every listed finding is fixed or refused with a reason', () => {
    assert.deepEqual(settleReport('pr-fix-findings: F-1, qa.2\npr-fix-fixed: f-1: done\npr-fix-refused: QA.2: already covered'), { state: 'settled', reason: '', findings: 2 });
    assert.deepEqual(settleReport('pr-fix-findings: none'), { state: 'settled', reason: '', findings: 0 });
    assert.equal(state('**pr-fix-findings:** `F-1`', '- text', '**pr-fix-fixed:** `F-1`: done'), 'settled');
    assert.equal(state('pr-fix-findings: F-1', 'pr-fix-fixed: F-1: a', 'pr-fix-fixed: F-1: b'), 'settled', 'one distinct state');
  });

  it('is open with an unfixed, omitted, contradictory, or unexplained finding', () => {
    assert.equal(state('pr-fix-findings: F-1', 'pr-fix-unfixed: defect: F-1: hard'), 'open');
    assert.equal(state('pr-fix-findings: F-1, F-2', 'pr-fix-fixed: F-1: done'), 'open');
    assert.equal(state('pr-fix-findings: F-1', 'pr-fix-fixed: F-1: done', 'pr-fix-refused: F-1: no'), 'open');
    for (const reason of ['', ' ', ' ...']) assert.equal(state('pr-fix-findings: F-1', `pr-fix-refused: F-1:${reason}`), 'open');
  });

  it('is missing without the list, and invalid when repeated, malformed, or naming an unlisted finding', () => {
    assert.equal(state('Done.'), 'missing');
    assert.equal(state('pr-fix-fixed: F-1: done'), 'missing');
    assert.equal(state('pr-fix-findings: none', 'pr-fix-findings: none'), 'invalid');
    assert.equal(state('pr-fix-findings: none', 'pr-fix-fixed: F-1: done'), 'invalid');
    assert.equal(state('pr-fix-findings: F-1', 'pr-fix-unfixed: sometimes: F-1: x'), 'invalid');
    for (const list of ['', 'a b', '-x', 'x'.repeat(41), 'F-1,', 'none, F-1 x']) assert.equal(state(`pr-fix-findings: ${list}`), 'invalid', list);
  });

  it('never reads a value from the next line', () => {
    assert.equal(state('pr-fix-findings:', 'none'), 'invalid');
    assert.equal(state('pr-fix-findings: F-1', 'pr-fix-unfixed:', 'environment: F-1: x'), 'invalid');
  });
});

it('finds the first open row of the ledger', () => {
  const ledger = (...rows) => ['<!-- ai-pr-fix-ledger v1 -->', '| id | source | finding | attempts | status |', '|---|---|---|---|---|', ...rows].join('\n');
  assert.equal(openLedgerFinding(ledger('| F-1 | review | x | 1 | fixed |', '| F-2 | qa | a \\| b | 1 | refused |')), '');
  for (const status of ['open', 'env', 'escalated', '**Open**']) assert.equal(openLedgerFinding(ledger('| F-1 | review | x | 1 | fixed |', `| F-2 | qa | y | 1 | ${status} |`)), 'F-2');
  assert.equal(openLedgerFinding(undefined), '');
});

describe('decideReview', () => {
  const review = (verdict, extra = {}) => ({ status: 'completed', conclusion: 'success', verdict, problem: '', startedAt: at(10), completedAt: at(11), ...extra });
  const facts = (extra = {}) => ({
    pull: { state: 'open', draft: false, author: 'dev' }, head: HEAD, checks: { pending: [], failed: [] }, review: review('approve'),
    qa: { status: 'completed', conclusion: 'success' }, reviews: [], threads: 0, ...extra
  });
  const by = (login, state, hour, extra = {}) => ({ login, person: !login.endsWith('[bot]'), ignored: false, state, commit: HEAD, at: at(hour), body: false, findings: 0, mayWrite: true, ...extra });
  const decide = (extra) => { const { decision, code } = decideReview(facts(extra)); return `${decision} ${code}`; };
  const approved = [by('alice', 'APPROVED', 12)];
  const pass = (state = 'settled', extra = {}) => ({ at: at(13), state, reason: 'why', findings: 1, ...extra });
  const cases = [
    ['an approval of the code review', {}, 'merge approved'],
    ['changes', { review: review('changes') }, 'fix review-changes'],
    ['a partial review', { review: review('partial') }, 'person review-partial'],
    ['a missing verdict', { review: review('') }, 'person review-missing'],
    ['no QA configured', { qa: undefined }, 'merge approved'],
    ['no code review configured', { review: { status: 'off' } }, 'merge approved'],

    ['a closed pull request', { pull: { state: 'closed' }, reviews: approved }, 'wait closed'],
    ['a draft', { pull: { state: 'open', draft: true }, reviews: approved }, 'wait draft'],
    ['a hold label, even with an approval', { holds: ['hold'], reviews: approved }, 'wait hold'],
    ['a pending check, even with an approval', { checks: { pending: ['CI'], failed: [] }, reviews: approved }, 'wait checks-pending'],
    ['a red check, even with an approval', { checks: { pending: [], failed: [{ text: 'CI (failure)', fixable: true }] }, reviews: approved }, 'fix checks-failed'],
    ['a red AI check', { checks: { pending: [], failed: [{ text: 'PR Fix (failure)', fixable: false }] } }, 'person checks-failed'],
    ['no review yet', { review: { status: 'none' }, reviews: approved }, 'wait review-none'],
    ['a review of another workflow', { review: { status: 'untrusted' }, reviews: approved }, 'person review-untrusted'],
    ['a second review still running on the head', { review: { status: 'pending' }, reviews: approved }, 'wait review-pending'],
    ['a failed review', { review: review('', { conclusion: 'failure' }) }, 'person review-failed'],
    ['QA expected but not reported', { qa: { status: 'none', name: 'AI QA' } }, 'wait qa-none'],
    ['QA still running', { qa: { status: 'in_progress' } }, 'wait qa-pending'],
    ['QA without a verdict', { qa: { status: 'completed', conclusion: 'neutral' } }, 'person qa-no-verdict'],
    ['failed QA', { qa: { status: 'completed', conclusion: 'failure' } }, 'fix qa-failed'],
    ['failed QA, even with an approval', { qa: { status: 'completed', conclusion: 'failure' }, reviews: approved }, 'fix qa-failed'],

    ['an approval with a finding posted by the review', { reviews: [by('ai[bot]', 'COMMENTED', 10, { findings: 1 })] }, 'fix review-changes'],
    ['an approval with a finding older than the review', { reviews: [by('ai[bot]', 'COMMENTED', 9, { findings: 1 })] }, 'merge approved'],
    ['an approval with only text by the bot', { reviews: [by('ai[bot]', 'COMMENTED', 10, { body: true })] }, 'merge approved'],
    ['an approval with a finding by an ignored author', { reviews: [by('ai[bot]', 'COMMENTED', 10, { findings: 1, ignored: true })] }, 'merge approved'],
    ['a partial review with findings', { review: review('partial'), reviews: [by('ai[bot]', 'COMMENTED', 10, { findings: 1 })] }, 'person review-partial'],
    ['an approval with a comment by a person', { reviews: [by('bob', 'COMMENTED', 9, { body: true })] }, 'fix review-changes'],
    ['a person who commented and then approved', { reviews: [by('bob', 'COMMENTED', 9, { body: true }), by('bob', 'APPROVED', 10)] }, 'merge approved'],

    ...['changes', 'partial', ''].map((verdict) => [`an approval by a person over '${verdict}'`, { review: review(verdict), reviews: approved }, 'merge approved-by-person']),
    ['an approval by a person over a finding of the bot', { reviews: [by('ai[bot]', 'COMMENTED', 10, { findings: 1 }), ...approved] }, 'merge approved-by-person'],
    ['an approval older than the review', { review: review('partial'), reviews: [by('alice', 'APPROVED', 10)] }, 'person review-partial'],
    ['an approval of an earlier commit (a new push)', { review: review('partial'), reviews: [by('alice', 'APPROVED', 12, { commit: OLD })] }, 'person review-partial'],
    ['a dismissed approval', { review: review('partial'), reviews: [by('alice', 'DISMISSED', 12)] }, 'person review-partial'],
    ['an approval without write access', { review: review('partial'), reviews: [by('alice', 'APPROVED', 12, { mayWrite: false })] }, 'person review-partial'],
    ['an approval by the author', { review: review('partial'), reviews: [by('Dev', 'APPROVED', 12)] }, 'person review-partial'],
    ['an approval by a bot', { review: review('partial'), reviews: [by('ai[bot]', 'APPROVED', 12)] }, 'person review-partial'],
    ['an approval with an open thread', { review: review('changes'), reviews: approved, threads: 1 }, 'person open-threads'],
    ['an approval and a request for changes by another person', { reviews: [by('bob', 'CHANGES_REQUESTED', 9), ...approved] }, 'fix review-changes'],
    ['an approval and a request for changes by a bot', { review: review('partial'), reviews: [by('ai[bot]', 'CHANGES_REQUESTED', 10), ...approved] }, 'fix review-changes'],
    ['an approval and a request for changes on an earlier commit', { reviews: [by('bob', 'CHANGES_REQUESTED', 9, { commit: OLD }), ...approved] }, 'person changes-requested'],
    ['an approval and a comment by another person', { reviews: [...approved, by('bob', 'COMMENTED', 13, { body: true })] }, 'fix review-changes'],
    ['a request for changes withdrawn by the same person', { reviews: [by('alice', 'CHANGES_REQUESTED', 9), ...approved] }, 'merge approved-by-person'],
    ['a request for changes of a bot on an earlier commit', { reviews: [by('ai[bot]', 'CHANGES_REQUESTED', 9, { commit: OLD })] }, 'merge approved'],

    ['a pass that settled every finding', { review: review('changes'), fix: pass() }, 'merge settled'],
    ['a settled pass with an open thread', { review: review('changes'), fix: pass(), threads: 2 }, 'person open-threads'],
    ['a settled pass with failed QA', { review: review('changes'), fix: pass(), qa: { status: 'completed', conclusion: 'failure' } }, 'person fix-open'],
    ['a settled pass and a standing request for changes', { reviews: [by('bob', 'CHANGES_REQUESTED', 10)], fix: pass() }, 'person fix-open'],
    ['a settled pass that listed no finding', { review: review('changes'), fix: pass('settled', { findings: 0 }) }, 'person fix-open'],
    ...['open', 'missing', 'invalid', 'failed'].map((state) => [`a pass whose report is ${state}`, { review: review('changes'), fix: pass(state) }, 'person fix-open']),
    ['an unsettled pass, with an approval by a person', { review: review('changes'), fix: pass('missing'), reviews: approved }, 'merge approved-by-person'],
    ['a settled pass and a newer comment by a person', { review: review('changes'), fix: pass(), reviews: [by('bob', 'COMMENTED', 14, { body: true })] }, 'fix review-changes'],
    ['a settled pass older than a review that approves', { fix: pass('open', { at: at(9) }) }, 'merge approved'],
    ['a pass older than a review that asks again, without a new finding', { review: review('changes'), fix: pass('settled', { at: at(9) }) }, 'person fix-open'],
    ['a pass older than a review that asks again, with a new finding', { review: review('changes'), fix: pass('settled', { at: at(9) }), reviews: [by('ai[bot]', 'COMMENTED', 10, { findings: 1 })] }, 'fix review-changes'],
    ['a settled pass after a partial review', { review: review('partial'), fix: pass() }, 'person review-partial']
  ];
  for (const [name, extra, expected] of cases) it(`${name}: ${expected}`, () => assert.equal(decide(extra), expected));

  it('gives a reason for every decision, and names both sources of a fix', () => {
    for (const [name, extra] of cases) assert.ok(decideReview(facts(extra)).reason, name);
    assert.deepEqual(decideReview(facts({ review: review('changes'), qa: { status: 'completed', conclusion: 'failure' } })).sources, ['review', 'qa']);
  });
});

it('after a change of the base branch the notice asks for a review, not for an approval that would not count', () => {
  const pull = { state: 'open', draft: false, author: 'dev' };
  const review = { status: 'completed', conclusion: 'success', startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:05:00Z', verdict: '', problem: 'the code review is for another base branch' };
  const facts = { pull, head: 'a'.repeat(40), checks: { pending: [], failed: [] }, reviews: [], threads: 0 };
  assert.match(decideReview({ ...facts, review }).reason, /approve this commit/);
  const rebased = decideReview({ ...facts, review: { ...review, rebased: true } }).reason;
  assert.doesNotMatch(rebased, /approve this commit/);
  assert.match(rebased, /\/ai-resume code-review/);
});
