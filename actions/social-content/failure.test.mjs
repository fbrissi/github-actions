import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { failedRules, failureReasons, gateReason, guardCode, guardRules, parseContext, safeWeek, uploadCode } from './failure.mjs';

const ok = { 'job-status': 'failure', settings: 'success', 'app-token': 'skipped', prompt: 'success', setup: 'success', agent: 'success', scripts: 'success', open: 'failure' };
const reasons = (values, options) => failureReasons({ ...ok, ...values }, options);

describe('failureReasons', () => {
  it('names the stage that failed before the agent started', () => {
    assert.match(reasons({ settings: 'skipped' })[0], /AWS Secrets Manager/);
    assert.match(reasons({ settings: '' })[0], /AWS Secrets Manager/);
    assert.match(reasons({ settings: 'failure' })[0], /settings check failed/);
    assert.match(reasons({ 'app-token': 'failure', setup: 'skipped' })[0], /App token/);
    assert.match(reasons({ prompt: 'failure', setup: 'skipped' })[0], /start date, profile path/);
    assert.match(reasons({ setup: 'skipped' })[0], /preparing the agent/);
    assert.deepEqual(reasons({ agent: 'skipped', 'open-failures': '[{"code":"no-batch"}]' }), ['The credentials could not be loaded from AWS Secrets Manager.']);
  });

  it('names how the agent failed and what stopped the review issue', () => {
    assert.deepEqual(reasons({ agent: 'failure', 'agent-failure': 'timeout', 'timeout-minutes': '90', 'open-failures': '[{"code":"github-auth"}]' }), [
      'The agent stopped at its time limit (90 minutes).',
      'GitHub refused an expired or invalid token (401) when opening the review issue.'
    ]);
    assert.match(reasons({ agent: 'failure', 'agent-failure': 'plan-limit' })[0], /usage limit/);
    assert.match(reasons({ agent: 'failure', 'agent-failure': '<!channel>' })[0], /^The agent ended with an error\.$/);
    assert.deepEqual(reasons({ 'open-failures': '[{"code":"copy-guard","rules":["em-dash","relative-day"]}]' }), ['The copy guard rejected the batch (em-dash, relative-day).']);
    assert.deepEqual(reasons({ 'open-failures': '[{"code":"copy-guard"}]' }), ['The copy guard rejected the batch.']);
    assert.match(reasons({ scripts: 'failure', open: 'skipped' })[0], /review scripts/);
    assert.match(reasons({ open: 'skipped' })[0], /AWS Secrets Manager/);
    assert.match(reasons({ open: 'success', reviewed: 'true' })[0], /review issue is open/);
    assert.match(reasons({ open: 'success', reviewed: 'false' })[0], /without a new batch/);
  });

  it('uses only fixed sentences for unknown, malformed, or hostile codes', () => {
    for (const text of ['', 'not json', '{}', '[1]', '[{"code":"<!channel> secret"}]', '[{"code":"constructor"}]']) {
      assert.deepEqual(reasons({ 'open-failures': text }), ['The review issue could not be opened.'], text);
    }
    assert.deepEqual(reasons({ 'open-failures': '[{"code":"copy-guard","rules":["<!here>","em-dash","A B",7]}]' }), ['The copy guard rejected the batch (em-dash).']);
    assert.deepEqual(reasons({ agent: 'failure', 'agent-failure': 'timeout', 'timeout-minutes': '9 <!here>' }).slice(0, 1), ['The agent stopped at its time limit.']);
  });

  it('repeats no reason and sends at most three', () => {
    const codes = ['validation', 'validation', 'drive', 'manifest', 'issue-body'].map((code) => ({ code }));
    assert.equal(reasons({ 'open-failures': JSON.stringify(codes) }).length, 3);
  });

  it('tells a job time limit from another cancellation by the elapsed time', () => {
    const cancelled = { 'job-status': 'cancelled', 'job-started': '1000', 'job-timeout-minutes': '120' };
    const at = (minutes) => ({ now: (1000 + minutes * 60) * 1000 });
    assert.deepEqual(reasons(cancelled, at(119)), ['The job stopped at its time limit (120 minutes).']);
    assert.deepEqual(reasons(cancelled, at(60)), []);
    assert.deepEqual(reasons({ ...cancelled, 'job-started': '' }, at(119)), []);
    assert.deepEqual(failureReasons({ 'job-status': 'cancelled' }), []);
  });
});

describe('failure classification helpers', () => {
  it('reads the rule ids of copy guard errors and never the quoted copy', () => {
    assert.deepEqual(guardRules('ERROR a.text: em-dash "x: secret-rule (y" (z)\nERROR b.title: em-dash "q" (z)\nWARN a.text: filler (z)\ncopy guard: 2 error(s)'), ['em-dash']);
    assert.deepEqual(guardRules('ERROR <!channel>'), []);
    assert.deepEqual(guardRules(undefined), []);
    assert.equal(guardRules(Array.from({ length: 9 }, (_, index) => `ERROR a.text: rule-${index} (z)`).join('\n')).length, 5);
    assert.deepEqual(guardRules(`ERROR a.text: ${'a'.repeat(60)} (z)`), []);
  });

  it('stops a batch by the status of its gate report, with rule ids only', () => {
    const batch = { batch_id: '2027-01-04-x' };
    const failures = [{ where: 'a.text', rule: 'em-dash', reason: '<!here> token', excerpt: 'secret copy' }, { rule: '<!channel>' }, { rule: 'Rule of three' }, null];
    const report = (values) => JSON.stringify({ schema: 'social-copy-guard-report/v1', batch_id: batch.batch_id, status: 'failed', rejected: [], failed_items: [{ id: 'a', failures }], ...values });
    assert.deepEqual(gateReason(report({})), { code: 'copy-guard-all', rules: ['em-dash'] });
    assert.deepEqual(gateReason(report({ status: 'correcting', rejected: [{ id: 'b', failures: [{ rule: 'relative-day' }] }] })), { code: 'copy-guard-correcting', rules: ['relative-day', 'em-dash'] });
    assert.deepEqual(gateReason(report({ failed_items: 'x', rejected: null })), { code: 'copy-guard-all', rules: [] });
    for (const text of ['', 'not json', 'null', report({ status: 'passed' }), report({ status: 'later' }), report({ schema: 'other/v1' })]) {
      assert.equal(gateReason(text), null, text);
    }
    assert.deepEqual(failedRules(undefined, [null, { failures: 'x' }]), []);
    assert.deepEqual(reasons({ 'open-failures': '[{"code":"copy-guard-all","rules":["em-dash"]}]' }), ['Every item failed the copy guard (em-dash), so no review issue was opened.']);
    assert.deepEqual(reasons({ 'open-failures': '[{"code":"copy-guard-correcting"}]' }), ['The agent stopped before it corrected every item the copy guard rejected.']);
    assert.deepEqual(reasons({ 'open-failures': '[{"code":"copy-guard-all"},{"code":"copy-guard-correcting","rules":["em-dash"]}]' }).length, 2);
  });

  it('tells a refusal of the copy guard gate, Drive credentials, a Drive error, and anything else apart', () => {
    const code = (stderr, exit = 1) => uploadCode({ code: exit, stderr });
    for (const text of ['the copy guard gate is correcting', 'the copy changed', 'x/copy-guard.json belongs to another batch', 'copy-guard.json is unreadable', '']) assert.equal(code(text, 4), 'copy-guard-stale', text);
    assert.equal(uploadCode({ code: 4, stderr: 'x' }, 'issue-body'), 'copy-guard-stale');
    assert.equal(code('nothing to review: the batch has no items'), 'upload');
    assert.equal(code('the copy changed after the copy guard gate (x/copy-guard.json); run copy-guard.mjs --gate again'), 'copy-guard-stale');
    for (const text of ['Google API 401 GET /files: Invalid Credentials', 'Drive upload start 401 for a.png', 'Google OAuth 400: invalid_grant (Token has been expired or revoked.)', 'missing environment variables: GOOGLE_DRIVE_CLIENT_SECRET', 'set GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET and GOOGLE_DRIVE_REFRESH_TOKEN']) {
      assert.equal(code(text), 'drive-auth', text);
    }
    assert.equal(code('Drive upload 500 for a.png'), 'drive');
    assert.equal(code('Google API 403 POST /files: quota'), 'drive');
    assert.equal(uploadCode({ code: 1, stdout: 'Google API 503: x' }), 'drive');
    for (const text of ['nothing to review', 'item 401 has no media', undefined]) assert.equal(code(text), 'upload', text);
    assert.equal(uploadCode({ code: 1, stderr: 'template error' }, 'issue-body'), 'issue-body');
  });

  it('tells a copy guard that could not run from a rejection, and never forwards its error', () => {
    assert.equal(guardCode('ERROR a.text: em-dash "x" (y)\n'), 'copy-guard');
    for (const text of ['', 'TypeError: x is not a function', 'WARN a.text: filler (z)', undefined]) assert.equal(guardCode(text), 'copy-guard-error', text);
    const batch = { batch_id: '2027-01-04-x' };
    const report = (values) => JSON.stringify({ schema: 'social-copy-guard-report/v1', status: 'correcting', batch_id: batch.batch_id, error: 'secret <!here>', rejected: [], failed_items: [], ...values });
    assert.deepEqual(gateReason(report({})), { code: 'copy-guard-error', rules: [] });
    assert.deepEqual(gateReason(report({ batch_id: null, platform: null })), { code: 'copy-guard-error', rules: [] });
    assert.deepEqual(gateReason(report({ batch_id: null, platform: null })), { code: 'copy-guard-error', rules: [] });
    assert.deepEqual(gateReason(report({ status: 'failed', failed_items: [{ failures: [{ rule: 'em-dash' }] }] })), { code: 'copy-guard-all', rules: ['em-dash'] });
    assert.deepEqual(gateReason(report({ batch_id: null, error: '' })), { code: 'copy-guard-correcting', rules: [] });
    assert.equal(gateReason(report({ status: 'passed', error: undefined, content_sha256: 'abc' })), null);
    assert.deepEqual(reasons({ 'open-failures': '[{"code":"copy-guard-error"}]' }), ['The copy guard could not run.']);
    assert.deepEqual(reasons({ 'open-failures': '[{"code":"copy-guard-stale"}]' }), ['The batch has no valid copy guard check for its current copy.']);
  });

  it('keeps the first value of a repeated context line', () => {
    assert.deepEqual(parseContext('agent-failure=timeout\nopen=failure\nopen=success\nagent-failure=x'), { 'agent-failure': 'timeout', open: 'failure' });
  });

  it('accepts only dates as a week, and parses context lines', () => {
    assert.equal(safeWeek('2027-01-04'), '2027-01-04');
    assert.equal(safeWeek('2027-01-04 to 2027-01-10'), '2027-01-04 to 2027-01-10');
    for (const value of ['', undefined, '2027-01-04\n<!here>', 'next <!here>']) assert.equal(safeWeek(value), '');
    assert.deepEqual(parseContext('a=1\r\nb = x=y \n\nbroken\n=z'), { a: '1', b: 'x=y' });
    assert.deepEqual(parseContext(undefined), {});
  });
});
