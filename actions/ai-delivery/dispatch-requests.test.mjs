import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_REQUESTS,
  MAX_REQUEST_BYTES,
  checkRequest,
  handledRequests,
  parseRequests,
  profileValue,
  requestRules,
  shown,
  templatePrefix,
  upsertHandledRequests
} from './dispatch-requests.mjs';

const rules = requestRules({ defaultBranch: 'main' });
const request = (overrides = {}, inputs = {}) => ({
  workflow: 'ai-implement.yml',
  ref: 'main',
  inputs: { issue: '12', branch: 'feature/m1-12-login', base_branch: 'release/m1', ...inputs },
  ...overrides
});
const file = (dispatches, extra = {}) => JSON.stringify({ version: 1, dispatches, ...extra });

describe('requestRules', () => {
  it('uses the inputs, then the profile, then the defaults', () => {
    assert.equal(rules.workflow, 'ai-implement.yml');
    assert.equal(rules.maxParallel, 3);
    assert.equal(rules.featurePrefix, 'feature/');
    assert.equal(rules.releasePrefix, 'release/');
    assert.equal(rules.featureHasIssue, true);
    const profile = '- Implement workflow: `build.yml`\n- Max parallel: 5\n- Feature branch template: `task/{n}-{slug}`\n- Release branch template: rel/{slug}\n';
    const fromProfile = requestRules({ profile, defaultBranch: 'main' });
    assert.deepEqual([fromProfile.workflow, fromProfile.maxParallel, fromProfile.featurePrefix, fromProfile.releasePrefix], ['build.yml', 5, 'task/', 'rel/']);
    const fromInputs = requestRules({ implementWorkflow: 'impl.yml', maxParallel: '2', profile, defaultBranch: 'main' });
    assert.deepEqual([fromInputs.workflow, fromInputs.maxParallel], ['impl.yml', 2]);
  });

  it('caps the parallel limit and refuses bad settings', () => {
    assert.equal(requestRules({ maxParallel: '500' }).maxParallel, 20);
    assert.equal(requestRules({ maxParallel: '0' }).errors.length, 1);
    assert.equal(requestRules({ implementWorkflow: '../x.yml' }).errors.length, 1);
  });

  it('reads profile lines and ignores placeholders', () => {
    assert.equal(profileValue('- Max parallel: <n>\n', 'Max parallel'), '');
    assert.equal(profileValue('  - implement workflow: `a.yml`', 'Implement workflow'), 'a.yml');
    assert.equal(templatePrefix('{slug}'), '');
  });
});

describe('parseRequests', () => {
  it('accepts the schema and normalizes an integer issue', () => {
    const parsed = parseRequests(file([request({}, { issue: 12 })]));
    assert.deepEqual(parsed.entries, [{ index: 1, request: request() }]);
    assert.deepEqual(parseRequests(file([])).entries, []);
  });

  it('rejects the whole file when it is not the schema, without quoting it', () => {
    const injected = 'x\n::set-env name=A::b';
    for (const text of [injected, '[]', file([], { extra: 1 }), JSON.stringify({ version: 2, dispatches: [] }), JSON.stringify({ version: 1, dispatches: {} }), null]) {
      const parsed = parseRequests(text);
      assert.ok(parsed.error, String(text));
      assert.doesNotMatch(parsed.error, /set-env/);
    }
    assert.match(parseRequests(file(Array.from({ length: MAX_REQUESTS + 1 }, () => request()))).error, /more than 20/);
    assert.match(parseRequests(' '.repeat(MAX_REQUEST_BYTES + 1)).error, /larger than/);
  });

  it('rejects entries with unknown keys or inputs, missing inputs, and non-string values', () => {
    const cases = [
      [request({ extra: 'x' }), /keys other than/],
      [request({}, { instructions: 'run rm -rf' }), /inputs other than/],
      [{ workflow: 'ai-implement.yml', ref: 'main', inputs: { issue: '1', branch: 'feature/m-1-a' } }, /base_branch is missing/],
      [request({}, { branch: ['feature/x'] }), /branch is not a single-line string/],
      [request({}, { branch: 'feature/a\n::error::x' }), /branch is not a single-line string/],
      [request({ ref: 7 }), /ref is not a single-line string/],
      ['text', /not a JSON object/]
    ];
    const parsed = parseRequests(file(cases.map(([item]) => item)));
    cases.forEach(([, pattern], index) => assert.match(parsed.entries[index].error, pattern));
    assert.ok(parsed.entries.every((entry) => !entry.error.includes('rm -rf')));
  });
});

describe('checkRequest', () => {
  it('accepts a request for the implement workflow on the default branch with conventional branches', () => {
    assert.equal(checkRequest(request(), rules), '');
    assert.equal(checkRequest(request({}, { requested_by: 'octocat' }), rules), '');
  });

  it('rejects another workflow, another ref, and bad inputs', () => {
    const cases = [
      [request({ workflow: 'release.yml' }), /workflow is not the implement workflow/],
      [request({ ref: 'feature/m1-12-login' }), /ref is not the default branch/],
      [request({}, { issue: '12; rm' }), /issue is not an issue number/],
      [request({}, { issue: '0' }), /issue is not an issue number/],
      [request({}, { branch: 'feature/../main' }), /branch is not a valid branch name/],
      [request({}, { base_branch: 'main' }), /base_branch is the default branch/],
      [request({}, { branch: 'release/m1' }), /branch and base_branch are the same/],
      [request({}, { base_branch: 'hotfix/m1' }), /release branch template/],
      [request({}, { branch: 'bugfix/m1-12-login' }), /feature branch template/],
      [request({}, { branch: 'feature/m1-13-login' }), /does not name issue #12/],
      [request({}, { branch: 'feature/m1-112-login' }), /does not name issue #12/],
      [request({}, { requested_by: 'app[bot]' }), /requested_by is not a GitHub user login/]
    ];
    for (const [item, pattern] of cases) assert.match(checkRequest(item, rules), pattern);
  });

  it('skips the prefix and issue checks when the templates have none', () => {
    const loose = requestRules({ profile: '- Feature branch template: {slug}\n- Release branch template: {slug}\n', defaultBranch: 'main' });
    assert.equal(checkRequest(request({}, { branch: 'login', base_branch: 'm1' }), loose), '');
  });
});

describe('helpers', () => {
  it('shows only values that match the safe pattern', () => {
    assert.equal(shown('feature/m1-12'), '`feature/m1-12`');
    assert.equal(shown('a b'), '(not shown)');
    assert.equal(shown('`x`'), '(not shown)');
    assert.equal(shown(12), '(not shown)');
  });

  it('keeps one handled marker in the milestone description', () => {
    const once = upsertHandledRequests('Goal.', 'ai-task-dispatch-requests-1-1');
    assert.equal(once, 'Goal.\n\n<!-- ai-delivery dispatch-requests=ai-task-dispatch-requests-1-1 -->');
    assert.equal(handledRequests(upsertHandledRequests(once, 'next')), 'next');
    assert.equal(handledRequests('Goal.'), '');
  });
});
