// The workflows with an agent have two credential modes: every key in GitHub secrets, or AWS with split roles. Anything
// between them is refused in the first job, before any key, checkout, or agent, and no later job starts an agent.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { inputDefaults, jobsOf, readWorkflow, render, starts } from './workflow-helpers.mjs';

const SINGLE = 'Refuse a single AWS role';
const NO_TASK = 'Refuse AWS secrets without a task role';
const NO_MEMORY = 'Refuse AWS secrets without a memory role';
const REFUSALS = {
  'ai-complement.yml': [SINGLE, NO_TASK],
  'ai-task.yml': [SINGLE, NO_TASK],
  'branch-update.yml': [SINGLE],
  'branch-update-command.yml': [SINGLE],
  'code-review.yml': [SINGLE],
  'merge-decision.yml': [SINGLE],
  'nfse-watch.yml': [NO_TASK],
  'pr-fix.yml': [SINGLE],
  'qa.yml': [SINGLE],
  'social-competitor-watch.yml': [NO_MEMORY],
  'social-content-adjust.yml': [SINGLE],
  'social-content-generate.yml': [SINGLE]
};
const WITH_CHECK = ['code-review.yml', 'qa.yml'];
const AWS = { 'aws-role-to-assume': 'models', 'secrets-id': 'models' };
const APPS = { 'app-role-to-assume': 'apps', 'app-secrets-id': 'apps' };
const TASK = { 'task-role-to-assume': 'task', 'task-secrets-id': 'task' };

const MEMORY = { 'memory-role-to-assume': 'memory', 'memory-secrets-id': 'memory' };
const MESSAGES = { [SINGLE]: /aws-role-to-assume needs app-role-to-assume/, [NO_TASK]: /task-role-to-assume is required/, [NO_MEMORY]: /aws-role-to-assume needs memory-role-to-assume/ };

const stepsOf = (block) => block.slice(block.indexOf('\n    steps:\n')).split(/\n(?= {6}- )/).slice(1);
const runsUntrusted = (text) => /ai-harness@|actions\/ai-task@|INSTALL_COMMAND|SETUP_COMMAND|actions\/checkout@|command: checkout\n/.test(text);
const nameOf = (step) => /name: (.+)/.exec(step)?.[1] ?? '';
const conditionOf = (step) => /\n {8}if: (.+)/.exec(step)?.[1] ?? '';
const touchesKeys = (step) => /actions\/aws-secrets@|create-github-app-token@|actions\/setup-|secrets\.[A-Z]/.test(step) || runsUntrusted(step);

function load(name) {
  const text = readWorkflow(name);
  const jobs = jobsOf(text);
  const context = (inputs) => ({
    inputs: { ...inputDefaults(text), environment: 'agent', ...inputs },
    secrets: { AGENT_APP_PRIVATE_KEY: 'github-secret', APPLY_APP_PRIVATE_KEY: 'github-secret' },
    env: {}, vars: {}, steps: {}, needs: {}
  });
  return { jobs, context, first: Object.keys(jobs)[0] };
}

const refusedBy = (block, context) => stepsOf(block).filter((step) => nameOf(step).startsWith('Refuse ') && render(conditionOf(step), context)).map(nameOf);

for (const [name, refusals] of Object.entries(REFUSALS)) {
  describe(name, () => {
    const { jobs, context, first } = load(name);
    const entry = jobs[first].block;

    it('refuses in its first job, before any key, checkout, install, or agent', () => {
      const steps = stepsOf(entry);
      assert.deepEqual(steps.map(nameOf).filter((step) => step.startsWith('Refuse ')), refusals);
      const last = steps.findIndex((step) => nameOf(step) === refusals.at(-1));
      const early = steps.findIndex(touchesKeys);
      assert.ok(early < 0 || last < early, nameOf(steps[early] ?? ''));
    });

    it('refuses each mode between the two, and accepts both', () => {
      assert.deepEqual(refusedBy(entry, context({})), [], 'GitHub secrets only');
      assert.deepEqual(refusedBy(entry, context({ ...AWS, ...APPS, ...TASK, ...MEMORY })), [], 'AWS with split roles');
      assert.deepEqual(refusedBy(entry, context(AWS)), refusals, 'one role');
      if (refusals.includes(NO_TASK)) assert.deepEqual(refusedBy(entry, context({ ...AWS, ...APPS })), [NO_TASK], 'no task role');
    });

    it('starts no agent after the refusal, unless that job refuses too', () => {
      const scope = context(AWS);
      scope.needs = { [first]: { result: 'failure', outputs: {} } };
      for (const [id, job] of Object.entries(jobs).slice(1)) {
        const runs = starts(job, scope);
        if (runs && runsUntrusted(job.block)) {
          assert.deepEqual(refusedBy(job.block, scope), refusals, id);
          const steps = stepsOf(job.block);
          assert.ok(steps.findIndex((step) => nameOf(step) === refusals.at(-1)) < steps.findIndex(touchesKeys), id);
        }
        scope.needs[id] = { result: runs ? 'failure' : 'skipped', outputs: {} };
      }
    });

    it('with GitHub secrets only, reads nothing from AWS and mints every token from the secret', () => {
      const scope = context({});
      for (const [id, job] of Object.entries(jobs)) {
        for (const step of stepsOf(job.block)) {
          const role = /\n {10}role-to-assume: (.+)/.exec(step);
          if (role) assert.equal(render(role[1], scope), '', `${id}: ${nameOf(step)}`);
          const key = /\n {10}private-key: (.+)/.exec(step);
          if (key) assert.equal(render(key[1], scope), 'github-secret', `${id}: ${nameOf(step)}`);
        }
        const environment = /\n {4}environment:\n {6}name: (.+)/.exec(job.block);
        if (environment) assert.ok(['agent', ''].includes(render(environment[1], scope)), `${id} never runs in the publish environment`);
      }
    });

    it('names the inputs and the migration in the error', async () => {
      for (const refusal of refusals) {
        const step = stepsOf(entry).find((item) => nameOf(item) === refusal);
        const message = /reason = '(.+)';/.exec(step)?.[1] ?? /echo '::error::(.+)'/.exec(step)?.[1];
        assert.match(message, MESSAGES[refusal]);
        // The competitor watch never had a single role mode to migrate from.
        if (refusal !== NO_MEMORY) assert.match(message, /Migrating from v3 in the v4\.0\.0 CHANGELOG/);
        if (WITH_CHECK.includes(name)) continue;
        const run = spawnSync('bash', ['-e', '-c', step.slice(step.indexOf('run: |\n') + 7)], { encoding: 'utf8' });
        assert.deepEqual([run.status, run.stdout.startsWith('::error::')], [1, true]);
      }
    });

    if (WITH_CHECK.includes(name)) {
      it('completes the check run it created with the reason', async () => {
        const steps = stepsOf(entry);
        assert.equal(/\n {8}id: (.+)/.exec(steps[0])[1], 'start');
        const step = steps[1];
        assert.equal(nameOf(step), SINGLE);
        const updates = [];
        const failures = [];
        const AsyncFunction = (async () => {}).constructor;
        process.env.CHECK_RUN_ID = '42';
        process.env.CHECK_NAME = 'Check';
        await new AsyncFunction('core', 'context', 'github', step.slice(step.indexOf('script: |\n') + 10).split(/\n {6}#/)[0])(
          { setFailed: (reason) => failures.push(reason) },
          { repo: { owner: 'octo', repo: 'app' } },
          { rest: { checks: { update: async (values) => updates.push(values) } } }
        );
        assert.equal(failures.length, 1);
        assert.deepEqual([updates[0].check_run_id, updates[0].status, updates[0].conclusion, updates[0].output.summary], [42, 'completed', 'failure', failures[0]]);
      });
    }
  });
}

describe('documentation examples', () => {
  it('never show a mode the workflow refuses', () => {
    const calls = [];
    for (const file of ['configuration.md', 'delivery/complement.md', 'workflows/ai-task.md', 'workflows/nfse-watch.md']) {
      const text = readFileSync(new URL(`../docs/${file}`, import.meta.url), 'utf8');
      for (const [, yaml] of text.matchAll(/```yaml\n([\s\S]*?)```/g)) {
        for (const job of yaml.split(/\n(?= {2}[a-z][\w-]*:\n)/)) {
          const name = /workflows\/([\w-]+\.yml)@/.exec(job)?.[1];
          if (!REFUSALS[name] || !job.includes(' aws-role-to-assume:')) continue;
          const inputs = Object.fromEntries([...job.matchAll(/\n {6}([\w-]*role-to-assume):/g)].map(([, input]) => [input, 'role']));
          const { jobs, context, first } = load(name);
          assert.deepEqual(refusedBy(jobs[first].block, context(inputs)), [], `${file}: ${name}`);
          calls.push(name);
        }
      }
    }
    assert.ok(calls.length >= 4, calls.join(', '));
  });
});
