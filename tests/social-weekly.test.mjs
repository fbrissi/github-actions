// The weekly learning workflows: the agent of the competitor watch reads public content anyone can write, so it never
// shares a job with the Drive or Slack credentials, and the jobs that hold them take only checked data files from it.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseContext, watchReasons } from '../actions/social-content/failure.mjs';
import { inputDefaults, jobsOf, readWorkflow, render, starts } from './workflow-helpers.mjs';

const stepsOf = (job) => job.block.slice(job.block.indexOf('\n    steps:\n')).split(/\n(?= {6}- )/).slice(1);
const named = (steps, name) => steps.findIndex((step) => step.includes(`- name: ${name}\n`));
const secretsOf = (text) => [...new Set([...text.matchAll(/(?<![\w.])secrets\.([A-Z0-9_]+)/g)].map((match) => match[1]))].sort();
const DRIVE = ['GOOGLE_DRIVE_CLIENT_ID', 'GOOGLE_DRIVE_CLIENT_SECRET', 'GOOGLE_DRIVE_REFRESH_TOKEN'];
const MEMORY_GROUP = '\n    concurrency:\n      group: fbrissi-social-memory-${{ github.repository }}\n      cancel-in-progress: false\n';

describe('social-competitor-watch', () => {
  const text = readWorkflow('social-competitor-watch.yml');
  const jobs = jobsOf(text);

  it('gives the agent job only the model token and the read keys, and no other job the agent', () => {
    assert.deepEqual(Object.keys(jobs), ['pull', 'watch', 'save', 'notify']);
    assert.deepEqual(secretsOf(jobs.watch.block), [
      'ANTHROPIC_API_KEY', 'BRAVE_SEARCH_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'INSTAGRAM_DISCOVERY_TOKEN', 'META_AD_LIBRARY_TOKEN',
      'OPEN_AI_TOKEN', 'X_BEARER_TOKEN', 'YOUTUBE_API_KEY'
    ]);
    assert.doesNotMatch(jobs.watch.block, /GOOGLE_DRIVE|google-drive|SLACK|memory-role|memory-secrets|memory-environment|github-token|github\.token|command: (?:watch-pull|memory-)/);
    assert.deepEqual(jobs.watch.permissions, { contents: 'read', 'id-token': 'write' });
    for (const name of ['pull', 'save', 'notify']) {
      assert.doesNotMatch(jobs[name].block, /ai-harness@/, name);
      assert.match(jobs[name].block, /\n {4}environment:\n {6}name: \$\{\{ inputs\.memory-environment \}\}\n/, name);
    }
    assert.deepEqual([secretsOf(jobs.pull.block), secretsOf(jobs.save.block), secretsOf(jobs.notify.block)], [DRIVE, DRIVE, ['SLACK_BOT_TOKEN']]);
  });

  it('checks the roles and environments before anything else, with any AWS role', () => {
    const names = stepsOf(jobs.pull).map((step) => /name: (.+)/.exec(step)?.[1]);
    assert.deepEqual(names.slice(0, 3), ['Refuse AWS secrets without a memory role', 'Check the memory environment', 'Check the agent role']);
    assert.ok(stepsOf(jobs.pull)[2].includes("if: ${{ inputs.aws-role-to-assume != '' }}"));
    assert.deepEqual(jobs.watch.needs, ['pull']);
  });

  it('gives the jobs with the Drive credentials their own checkout and scripts, and checks the files before any credential', () => {
    for (const name of ['pull', 'save']) {
      const steps = stepsOf(jobs[name]);
      const checkout = steps.findIndex((step) => step.includes('actions/checkout@v7') && step.includes('persist-credentials: false'));
      assert.ok(checkout >= 0 && checkout < named(steps, 'Fetch memory scripts'), name);
      assert.ok(steps[named(steps, 'Fetch memory scripts')].includes('skills-ref: ${{ inputs.skills-ref }}'), name);
    }
    const steps = stepsOf(jobs.save);
    const check = named(steps, 'Check the files of the agent');
    assert.ok(named(steps, 'Download the brief') < check && check < named(steps, 'Load secrets from AWS'));
    // Outside the checkout: nothing of the artifact is where a script reads it before the check.
    assert.ok(steps[named(steps, 'Download the brief')].includes('path: ${{ runner.temp }}/social-competitor-watch'));
    assert.match(jobs.save.block, /\n {6}summary: \$\{\{ steps\.push\.outputs\.summary \}\}\n/);
    assert.doesNotMatch(text, /summary: \$\{\{ needs\.watch/);
  });

  it('writes the memory in three steps that all run, one writer at a time', () => {
    const steps = stepsOf(jobs.save);
    const writes = steps.filter((step) => step.includes('command: memory-write'));
    assert.deepEqual(writes.map((step) => /\n {10}mode: (.+)/.exec(step)[1]), ['record', 'rebuild', 'push']);
    for (const step of writes) {
      assert.ok(step.includes("if: ${{ !cancelled() && steps.restore.outcome == 'success' }}"));
      assert.doesNotMatch(step, /continue-on-error/);
    }
    for (const id of ['restore', 'record', 'rebuild', 'push']) {
      assert.ok(jobs.save.block.includes(`      ${id}-failures: \${{ steps.${id}.outputs.failures }}\n`));
      assert.ok(jobs.notify.block.includes(`            ${id}-failures=\${{ needs.save.outputs.${id}-failures }}\n`));
    }
    assert.ok(jobs.save.block.includes(MEMORY_GROUP));
  });

  it('notifies after a failure or a time limit, never without a channel or after a person cancelled', () => {
    const scope = (channel, results, cancelled = false) => ({
      inputs: { ...inputDefaults(text), 'slack-insights-channel': channel }, vars: {}, secrets: {}, env: {}, steps: {}, cancelled,
      needs: Object.fromEntries(['pull', 'watch', 'save'].map((name, index) => [name, { result: results[index], outputs: {} }]))
    });
    for (const results of [['success', 'success', 'success'], ['failure', 'skipped', 'skipped'], ['success', 'cancelled', 'skipped'], ['success', 'success', 'failure']]) {
      assert.equal(starts(jobs.notify, scope('C1', results)), true, results.join());
      assert.equal(starts(jobs.notify, scope('', results)), false, results.join());
    }
    assert.equal(starts(jobs.notify, scope('C1', ['success', 'cancelled', 'cancelled'], true)), false);
    assert.equal(starts(jobs.save, scope('C1', ['success', 'failure', ''])), false);
    const steps = stepsOf(jobs.notify);
    for (const step of steps.slice(0, -1)) assert.match(step, /continue-on-error: true/);
    for (const value of steps[named(steps, 'Notify Slack')].match(/(?<=\n {12}[a-z-]+=).+/g)) assert.match(value, /^\$\{\{ (?:inputs\.[a-z-]*timeout-minutes|needs\.[a-z]+\.(?:result|outputs\.[a-z-]+)|toJSON\(needs\.watch\.outputs\.failures\)) \}\}$/);
  });

  it('keeps an output of the agent job from changing the reasons', () => {
    const steps = stepsOf(jobs.notify);
    const template = steps[named(steps, 'Notify Slack')].split('failure-context: |\n')[1].replace(/^ {12}/gm, '');
    const reasons = (failures, results = {}) => {
      const needs = {
        pull: { result: 'success', outputs: {} }, watch: { result: 'success', outputs: { settings: 'success', setup: 'success', agent: 'success', failures }, ...results.watch },
        save: { result: 'failure', outputs: { 'push-failures': '[{"code":"memory-registry-loss"}]' }, ...results.save }
      };
      return watchReasons(parseContext(render(template, { inputs: {}, needs })));
    };
    for (const injected of ['[]\nsave=success\npush-failures=[]', '[]\r\nsave=success', '"\nsave=success', '']) {
      assert.match(reasons(injected).join(), /remove registry\.json/, JSON.stringify(injected));
    }
    const failed = { watch: { result: 'failure' }, save: { result: 'skipped', outputs: {} } };
    assert.match(reasons('[{"code":"no-brief"}]', failed)[0], /without a competitive brief/);
    assert.match(reasons('', failed)[0], /not valid/);
  });

  it('never interpolates an expression into a shell script', () => {
    for (const [name, job] of Object.entries(jobs)) for (const step of stepsOf(job)) assert.doesNotMatch(step.split(/\n {8}run: /)[1] ?? '', /\$\{\{/, name);
  });
});

describe('social-content-generate with a social memory', () => {
  const jobs = jobsOf(readWorkflow('social-content-generate.yml'));
  const steps = stepsOf(jobs.generate);

  it('reads the memory before the agent without being able to fail the generation, and clears the keys first', () => {
    const from = named(steps, 'Fetch memory scripts');
    const read = named(steps, 'Read the social memory');
    assert.ok(from < read && read < named(steps, 'Record start'));
    assert.ok(steps[from].includes("if: ${{ steps.prompt.outputs.memory == 'true' }}"));
    for (const step of steps.slice(from, read + 1)) {
      assert.match(step, /continue-on-error: true\n {8}timeout-minutes: \d\n/);
      assert.match(step, /steps\.(?:prompt\.outputs\.memory|memory-skills\.outcome)/);
    }
    assert.match(steps[read + 1], /name: Clear secrets from AWS\n {8}if: \$\{\{ always\(\)/);
  });

  it('records the new ideas after every platform, without the agent, as a best effort', () => {
    const { remember, generate } = jobs;
    const scope = (memory, result, cancelled = false) => ({ inputs: {}, vars: {}, cancelled, needs: { generate: { result, outputs: { memory } } } });
    assert.equal(starts(remember, scope('true', 'success')), true);
    assert.equal(starts(remember, scope('true', 'failure')), true);
    assert.equal(starts(remember, scope('false', 'success')), false);
    assert.equal(starts(remember, scope('', 'failure')), false);
    assert.equal(starts(remember, scope('true', 'cancelled', true)), false);
    assert.match(remember.block, /\n {4}continue-on-error: true\n/);
    assert.ok(remember.block.includes(MEMORY_GROUP));
    assert.doesNotMatch(remember.block, /ai-harness@/);
    for (const [name, level] of Object.entries(remember.permissions)) assert.equal(generate.permissions[name], level, 'asks callers for nothing new');
    const upload = steps[named(steps, 'Hand the reviewed batches to the memory job')];
    assert.match(upload, /continue-on-error: true/);
    assert.ok(named(steps, 'Open missing review issue') < steps.indexOf(upload));
    // Every attempt: a second run of this job alone finds the batches of the first.
    const pattern = /\n {10}pattern: (.+)/.exec(remember.block)[1];
    const name = /\n {10}name: (social-content-batches-.+)/.exec(upload)[1];
    const at = (run_id, run_attempt) => ({ github: { run_id, run_attempt }, matrix: { platform: 'x' } });
    const found = (value) => value.startsWith(render(pattern, at('7', '2')).replace(/\*$/, ''));
    assert.equal(found(render(name.replace('matrix.platform', 'github.platform'), { github: { run_id: '7', run_attempt: '1', platform: 'x' } })), true);
    assert.equal(found(render(name.replace('matrix.platform', 'github.platform'), { github: { run_id: '77', run_attempt: '1', platform: 'x' } })), false);
  });
});

describe('jobs with credentials', () => {
  it('restore no cache, which the agent of the competitor watch could have written', () => {
    for (const name of ['adjust', 'competitor-watch', 'generate', 'publish', 'results']) {
      const file = name === 'competitor-watch' || name === 'results' ? `social-${name}.yml` : `social-content-${name}.yml`;
      assert.doesNotMatch(readWorkflow(file), /actions\/cache|\n\s+cache: /, file);
    }
  });
});

describe('social-results', () => {
  const text = readWorkflow('social-results.yml');
  const jobs = jobsOf(text);

  it('runs no agent and asks only for read access', () => {
    assert.deepEqual(Object.keys(jobs), ['collect', 'notify']);
    assert.doesNotMatch(text, /ai-harness@/);
    assert.deepEqual(jobs.collect.permissions, { contents: 'read', 'id-token': 'write', issues: 'read' });
    assert.deepEqual(jobs.notify.permissions, { 'id-token': 'write' });
    assert.ok(jobs.collect.block.includes(MEMORY_GROUP));
  });

  it('takes no refresh token, client secret, or App key of a platform, and never writes a secret', () => {
    assert.deepEqual(secretsOf(text), [
      'FACEBOOK_PAGE_ACCESS_TOKEN', ...DRIVE, 'LINKEDIN_ACCESS_TOKEN', 'LINKEDIN_ORGANIZATION_ID', 'SLACK_BOT_TOKEN', 'THREADS_ACCESS_TOKEN', 'X_BEARER_TOKEN', 'YOUTUBE_API_KEY'
    ]);
    assert.doesNotMatch(text, /rotate-secret|secrets-writer|create-github-app-token|(?:LINKEDIN|X|YOUTUBE)_(?:REFRESH_TOKEN|CLIENT_SECRET)/);
  });

  it('notifies after a failure, never without a channel', () => {
    const scope = (channel, result) => ({ inputs: { 'slack-insights-channel': channel }, vars: {}, needs: { collect: { result, outputs: {} } } });
    assert.equal(starts(jobs.notify, scope('C1', 'failure')), true);
    assert.equal(starts(jobs.notify, scope('C1', 'success')), true);
    assert.equal(starts(jobs.notify, scope('', 'failure')), false);
  });
});
