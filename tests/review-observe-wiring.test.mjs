// The observation of the v4 rules in the reusable workflows can never fail, delay for long, or change a v3 decision: its
// steps are off without the variable, nothing but the observation reads them, and no permission is added for them.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const directory = join(root, '.github/workflows');
const ON = "vars.AI_REVIEW_OBSERVE == 'true'";
const workflows = Object.fromEntries(readdirSync(directory).filter((name) => name.endsWith('.yml')).map((name) => [name, readFileSync(join(directory, name), 'utf8')]));
const stepsOf = (text) => text.split(/\n(?= {6}- )/).slice(1).map((step) => step.split(/\n(?! {7}|$)/)[0]);
const isObserver = (step) => step.includes('/actions/review-observe@');
const steps = Object.entries(workflows).flatMap(([name, text]) => stepsOf(text).filter(isObserver).map((step) => ({ name, step })));

describe('the observation steps', () => {
  it('are where a v3 gate decides and where the review and the fix pass end', () => {
    const counts = {};
    for (const { name, step } of steps) {
      const key = `${name} ${/\n {10}command: (\w+)/.exec(step)[1]}`;
      counts[key] = (counts[key] ?? 0) + 1;
    }
    assert.deepEqual(counts, { 'code-review.yml agent': 4, 'code-review.yml coverage': 1, 'code-review.yml review': 1, 'merge-decision.yml gate': 1, 'pr-fix.yml gate': 1, 'pr-fix.yml fix': 2, 'qa.yml gate': 1, 'quality-join.yml gate': 1 });
  });

  it('are off without the variable, cannot fail their job, and have a time limit', () => {
    for (const { name, step } of steps) {
      const condition = /\n {8}if: \$\{\{ (.*) \}\}\n/.exec(step)?.[1] ?? '';
      assert.ok(condition.split(' && ').includes(ON), `${name}: ${condition}`);
      assert.doesNotMatch(condition, /always\(\)/, name);
      assert.match(step, /\n {8}continue-on-error: true\n/, name);
      assert.match(step, /\n {8}timeout-minutes: 1\n/, name);
    }
  });

  it('run after the decision, as the last step of the gate job', () => {
    for (const name of ['merge-decision.yml', 'pr-fix.yml', 'qa.yml', 'quality-join.yml']) {
      const all = stepsOf(workflows[name]);
      const index = all.findIndex((step) => isObserver(step) && step.includes('command: gate'));
      assert.match(all[index - 1], /actions\/pr-gate@/, name);
      const after = workflows[name].slice(workflows[name].indexOf(all[index]) + all[index].length);
      assert.match(after, /^\s*($|\n {2}(#|[a-z-]+:))/, `${name}: another step follows`);
    }
    assert.ok(workflows['code-review.yml'].trimEnd().endsWith(steps.find(({ step }) => step.includes('command: review')).step.trimEnd()));
  });

  it('give nothing that a v3 step or job reads', () => {
    for (const [name, text] of Object.entries(workflows)) {
      const rest = stepsOf(text).filter(isObserver).reduce((left, step) => left.replace(step, ''), text);
      for (const line of rest.split('\n').filter((item) => /steps\.observe\.|observed_/.test(item))) {
        // Only the job outputs that hand it to the last observation step.
        assert.match(line, /^ {6}observed_(\w+): \$\{\{ steps\.observe\.outputs\.\1 \}\}$/, name);
      }
    }
  });

  it('ask the v3 steps only for files that are not written without the variable', () => {
    for (const [name, text] of Object.entries(workflows)) {
      for (const step of stepsOf(text).filter((item) => !isObserver(item))) {
        for (const [, value] of step.matchAll(/\n {10}(?:decision|usage)-file: (.*)/g)) assert.match(value, new RegExp(`^\\$\\{\\{ ${ON} && format\\('\\{0\\}/[\\w.-]+', runner\\.temp\\) \\|\\| '' \\}\\}$`), name);
      }
    }
  });

  it('get no secret, and say that no permission is needed', () => {
    for (const { name, step } of steps) assert.doesNotMatch(step, /secrets\.|app-token|github-token/, name);
    assert.doesNotMatch(readFileSync(join(root, 'actions/review-observe/action.yml'), 'utf8'), /secrets\./);
  });
});

// A called workflow that asks for more than its caller grants does not start, so the observation works with what these
// jobs already had.
const PERMISSIONS = [
  ['merge-decision.yml', 'gate', ['actions: read', 'checks: read', 'issues: read', 'pull-requests: read', 'statuses: read']],
  ['pr-fix.yml', 'gate', ['checks: write', 'issues: read', 'pull-requests: read']],
  ['pr-fix.yml', 'fix', ['checks: read', 'id-token: write', 'issues: read', 'pull-requests: read']],
  ['pr-fix.yml', 'fix-publish', ['id-token: write']],
  ['qa.yml', 'join-qa', ['actions: write', 'checks: read', 'pull-requests: write']],
  ['quality-join.yml', 'join', ['actions: write', 'checks: read', 'pull-requests: write']],
  ['code-review.yml', 'review', ['checks: read', 'contents: read', 'id-token: write', 'pull-requests: read']],
  ['code-review.yml', 'review-part', ['checks: read', 'contents: read', 'id-token: write', 'pull-requests: read']],
  ['code-review.yml', 'review-missing', ['checks: read', 'contents: read', 'id-token: write', 'pull-requests: read']],
  ['code-review.yml', 'consolidate-review', ['checks: read', 'contents: read', 'id-token: write', 'pull-requests: read']],
  ['code-review.yml', 'publish-review', ['id-token: write']],
  ['code-review.yml', 'finish-review', ['checks: write', 'id-token: write']]
];
describe('the permissions of the observed jobs', () => {
  const permissionsOf = (name, job) => {
    const text = workflows[name];
    const body = text.slice(text.indexOf(`\n  ${job}:\n`) + 1).split(/\n(?= {2}[a-z-]+:\n)/)[0];
    return (/\n {4}permissions:\n((?: {6}.*\n)+)/.exec(body)?.[1] ?? '').split('\n').map((line) => line.replace(/#.*/, '').trim()).filter(Boolean).sort();
  };
  it('are the ones callers already grant', () => {
    assert.deepEqual(PERMISSIONS.map(([name, job]) => [name, job, permissionsOf(name, job)]), PERMISSIONS);
  });
});
