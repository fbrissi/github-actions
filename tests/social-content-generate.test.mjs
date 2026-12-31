// The failure notice of social-content-generate: when it runs, that it cannot change the result of the job or need a
// new permission, and that only outcomes and classified codes reach it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { jobsOf, readWorkflow, render } from './workflow-helpers.mjs';

const job = jobsOf(readWorkflow('social-content-generate.yml')).generate;
const steps = job.block.slice(job.block.indexOf('\n    steps:\n')).split(/\n(?= {6}- )/).slice(1);
const named = (name) => steps.findIndex((step) => step.includes(`- name: ${name}\n`));
const check = steps[named('Check failure notice')];
const condition = /^ {8}if: (.+)$/m.exec(check)[1];

const wanted = ({ channel = 'C1', result = 'success', cancelled = false, opened = '', tracked = '' }) => Boolean(render(condition, {
  inputs: { 'slack-approval-channel': channel }, vars: {}, cancelled, needs: { job: { result } }, steps: { open: { outputs: { opened, tracked } } }
}));

describe('social-content-generate failure notice', () => {
  it('runs for a failed or cancelled job and for one without a review issue, only with a channel', () => {
    assert.equal(wanted({ result: 'failure' }), true);
    assert.equal(wanted({ cancelled: true }), true);
    assert.equal(wanted({ opened: '[]', tracked: '[]' }), true);
    assert.equal(wanted({ opened: '[7]', tracked: '[]' }), false);
    assert.equal(wanted({ opened: '[]', tracked: '[7]' }), false);
    assert.equal(wanted({ channel: '', result: 'failure' }), false);
  });

  it('records whether a review issue exists', () => {
    const script = check.slice(check.indexOf('run: |') + 'run: |'.length).split('\n').map((line) => line.replace(/^ {10}/, '')).join('\n');
    const reviewed = (OPENED, TRACKED) => {
      const output = join(mkdtempSync(join(tmpdir(), 'social-notice-')), 'out');
      const result = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, OPENED, TRACKED } });
      assert.equal(result.status, 0, result.stderr);
      return readFileSync(output, 'utf8').trim();
    };
    assert.equal(reviewed('', ''), 'reviewed=false');
    assert.equal(reviewed('[]', '[]'), 'reviewed=false');
    assert.equal(reviewed('[]', '[7]'), 'reviewed=true');
  });

  it('cannot change the result of the job, hang it, or need a new permission', () => {
    const notice = steps.filter((step) => step.includes("steps.notice.outcome == 'success'"));
    assert.equal(notice.length, 3);
    for (const step of notice) {
      assert.match(step, /\n {8}if: \$\{\{ always\(\) && steps\.notice\.outcome == 'success'/);
      assert.match(step, /\n {8}continue-on-error: true\n {8}timeout-minutes: [12]\n/);
    }
    assert.deepEqual(job.permissions, { contents: 'read', 'id-token': 'write', issues: 'write' });
  });

  it('passes only outcomes, limits, and classified values', () => {
    const step = steps[named('Notify Slack of the failure')];
    const lines = step.slice(step.indexOf('failure-context: |')).split('\n').slice(1).map((line) => line.trim()).filter(Boolean);
    const allowed = /^[a-z-]+=\$\{\{ (?:job\.status|inputs\.(?:job-)?timeout-minutes|steps\.[a-z-]+\.outcome|steps\.job-start\.outputs\.epoch|steps\.notice\.outputs\.reviewed|steps\.agent\.outputs\.failure|steps\.open\.outputs\.(?:failures|week)) \}\}$/;
    assert.equal(lines.length, 15);
    for (const line of lines) {
      assert.match(line, allowed);
      const id = /steps\.([a-z-]+)\./.exec(line)?.[1];
      if (id) assert.ok(steps.some((item) => item.includes(`\n        id: ${id}\n`)), id);
    }
    assert.doesNotMatch(step, /github-token/);
  });
});
