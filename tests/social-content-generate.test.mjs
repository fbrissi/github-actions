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
    const allowed = /^[a-z-]+=\$\{\{ (?:job\.status|inputs\.(?:job-)?timeout-minutes|steps\.[a-z-]+\.outcome|steps\.job-start\.outputs\.epoch|steps\.notice\.outputs\.reviewed|steps\.open\.outputs\.(?:failures|week)) \}\}$/;
    assert.equal(lines.length, 15);
    const agentFailure = lines.find((line) => line.startsWith('agent-failure='));
    const mapped = (failure) => render(agentFailure, { steps: { agent: { outputs: { failure } } } });
    for (const value of ['timeout', 'plan-limit', 'error']) assert.equal(mapped(value), `agent-failure=${value}`);
    for (const value of ['', 'timeout\nopen=success', 'x\njob-status=success']) assert.equal(mapped(value), 'agent-failure=error');
    for (const line of lines.filter((item) => item !== agentFailure)) {
      assert.match(line, allowed);
      const id = /steps\.([a-z-]+)\./.exec(line)?.[1];
      if (id) assert.ok(steps.some((item) => item.includes(`\n        id: ${id}\n`)), id);
    }
    assert.doesNotMatch(step, /github-token/);
  });
});

const ifOf = (step) => /^ {8}if: \$\{\{ (.+) \}\}$/m.exec(step)?.[1];
const tokenOf = (step) => /^ {10}github-token: (.+)$/m.exec(step)?.[1];

// The step that uses the token first after the agent, and how many steps use the renewed one.
for (const [file, name, first] of [['social-content-generate.yml', 'generate', 'Open missing review issue'], ['social-content-adjust.yml', 'adjust', 'Report adjust']]) {
  describe(`${file} GitHub token`, () => {
    const { block } = jobsOf(readWorkflow(file))[name];
    const all = block.slice(block.indexOf('\n    steps:\n')).split(/\n(?= {6}- )/).slice(1);
    const at = (title) => all.findIndex((step) => step.includes(`- name: ${title}\n`));
    const renew = at('Renew GitHub App token');
    const agent = all.findIndex((step) => step.includes('actions/ai-harness@'));

    it('renews the App token after the agent, only when the next step runs and an App is configured', () => {
      assert.ok(agent >= 0 && agent < renew && renew < at(first));
      assert.equal(ifOf(all[renew]), `${ifOf(all[at(first)])} && steps.settings.outputs.app == 'true'`);
      assert.match(all[renew], /\n {8}continue-on-error: true\n/);
    });

    it('asks for the same permissions as the first token and keeps the App key out of the agent step', () => {
      const inputs = (step) => step.slice(step.indexOf('        with:\n')).trimEnd();
      assert.equal(inputs(all[renew]), inputs(all[at('Generate GitHub App token')]));
      assert.doesNotMatch(all[agent], /PRIVATE_KEY|review-token/);
      assert.equal(all.filter((step) => step.includes('private-key: ${{ secrets.AGENT_APP_PRIVATE_KEY }}')).length, 2);
    });

    it('uses the renewed token in every later step, then the first one, then GITHUB_TOKEN', () => {
      const later = all.slice(renew).map(tokenOf).filter(Boolean);
      assert.equal(later.length, 2);
      const pick = (value, review, app) => render(value, { github: { token: 'job' }, steps: { 'review-token': { outputs: { token: review } }, 'app-token': { outputs: { token: app } } } });
      for (const value of later) {
        assert.equal(pick(value, 'fresh', 'first'), 'fresh');
        assert.equal(pick(value, '', 'first'), 'first');
        assert.equal(pick(value, '', ''), 'job');
      }
      assert.equal(pick(tokenOf(all[agent]), 'fresh', 'first'), 'first');
    });
  });
}
