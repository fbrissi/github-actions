// Every reusable workflow that takes secrets can read them from AWS Secrets Manager instead: it declares the
// aws-role-to-assume, aws-region, and secrets-id inputs, every secret falls back to the variable the aws-secrets action
// exports, and each key is in the job environment exactly for the steps that use it, as a GitHub secret would be.
//
// With app-role-to-assume, the GitHub App private keys are out of reach of every job that runs the agent or pull request
// code: in such a job any step can mint the job's OIDC token and read every key the job's role can read, so those jobs
// never load an App key from AWS, the jobs that do (in publish-environment) never run the agent or pull request code,
// every one of those jobs first refuses a publish-environment that is empty or the agent's. As defense in depth only
// (a child can read its parent's environment), the install and setup commands and the agent run without the OIDC token
// request variables.
//
// With task-role-to-assume, the agents that write to GitHub as they work (ai-task, ai-complement) run in
// task-environment and mint their App token from the key of a secret that holds only the task App key, loaded for the
// check and token steps and cleared right after; that job never reads the apps secret, and refuses a task-environment
// that is empty or the publish environment.
//
// With repo-secrets-id, the agent's job of ai-task, pr-fix, and qa also reads a secret with only that repository's keys,
// with the same role: SENTRY_AUTH_TOKEN for the issue tasks and runtime-env-keys as the RUNTIME_ENV blob, which then
// never comes from secrets-id.
//
// The social-content workflows read their repository keys (Drive, Google API, Azure Speech, Slack) from repo-secrets-id
// right after the same keys of secrets-id, so either secret works and the repository one wins. social-content-publish
// also reads its App keys with app-role-to-assume from app-secrets-id, and the rotating X and Threads tokens from (and
// saves them to) their own secrets with aws-role-to-assume.
//
// social-competitor-watch has no App key: its Drive and Slack keys are what the agent's job must never reach, so its other
// jobs read them with memory-role-to-assume from memory-secrets-id, in memory-environment.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, '.github', 'workflows');
const COND = "inputs.aws-role-to-assume != '' && inputs.secrets-id != ''";
const APP_COND = "inputs.app-role-to-assume != '' && inputs.app-secrets-id != ''";
// social-content-publish runs no agent, so it may read its App keys with one role.
const ONE_ROLE_COND = `${APP_COND} || inputs.app-role-to-assume == '' && ${COND}`;
// With app-role-to-assume, a publish job never falls back to the agent's environment.
const PUBLISH_ENV = "name: ${{ inputs.app-role-to-assume != '' && inputs.publish-environment || inputs.app-role-to-assume == '' && inputs.environment || '' }}";
const ENV_CHECK = "      - name: Check the publish environment\n        if: ${{ inputs.app-role-to-assume != '' }}\n";
const NO_ENV_PUBLISH = "name: ${{ inputs.app-role-to-assume != '' && inputs.publish-environment || '' }}";
const APP_INPUTS = ['app-role-to-assume', 'app-secrets-id', 'app-secrets-map', 'publish-environment'];
// Workflows with an agent or pull request code next to an App key, split by app-role-to-assume. The social-content
// agents need no publish job: with app-role-to-assume they never load an App key and open the review issue with
// GITHUB_TOKEN. All of these refuse aws-role-to-assume without app-role-to-assume. The others never run the agent or pull request code, so a single role is safe there.
const SPLIT = ['ai-complement.yml', 'ai-task.yml', 'branch-update-command.yml', 'branch-update.yml', 'code-review.yml', 'merge-decision.yml', 'pr-fix.yml', 'qa.yml'];
const SWITCH_ONLY = ['social-content-adjust.yml', 'social-content-generate.yml'];
const TASK = ['ai-complement.yml', 'ai-task.yml'];
const REFUSES = [...SPLIT, ...SWITCH_ONLY, 'nfse-watch.yml'];
const TASK_INPUTS = ['task-role-to-assume', 'task-secrets-id', 'task-secrets-map', 'task-environment', 'task-client-id'];
const TASK_COND = "inputs.task-role-to-assume != '' && inputs.task-secrets-id != ''";
const TASK_ENV = "name: ${{ inputs.task-role-to-assume != '' && inputs.task-environment || inputs.task-role-to-assume == '' && inputs.environment || '' }}";
const TASK_CHECK = "name: Check the task environment\n        if: ${{ inputs.task-role-to-assume != '' }}";
const OIDC_UNSET = 'env -u ACTIONS_ID_TOKEN_REQUEST_URL -u ACTIONS_ID_TOKEN_REQUEST_TOKEN bash';
// Secrets passed on as they are: TFC_API_TOKEN reaches HCP Terraform only (out of scope), GITHUB_TOKEN is not a secret.
const UNTOUCHED = new Set(['TFC_API_TOKEN', 'GITHUB_TOKEN']);
const REPO = ['ai-task.yml', 'pr-fix.yml', 'qa.yml'];
const REPO_COND = "inputs.aws-role-to-assume != '' && inputs.repo-secrets-id != ''";
const REPO_CLEAR = "always() && inputs.aws-role-to-assume != '' && (inputs.secrets-id != '' || inputs.repo-secrets-id != '')";
// The repository secret, with the agent's role and no map: SENTRY_AUTH_TOKEN, or runtime-env-keys as the RUNTIME_ENV blob.
export const isRepoLoad = (step) => step.includes('secret-id: ${{ inputs.repo-secrets-id }}')
  && step.includes('role-to-assume: ${{ inputs.aws-role-to-assume }}') && !/\n {10}map:/.test(step)
  && (/\n {10}keys: SENTRY_AUTH_TOKEN(\n|$)/.test(step) && step.includes(`startsWith(inputs.task, 'issue-') && ${REPO_COND} }}`)
    || /\n {10}keys: \$\{\{ inputs\.runtime-env-keys \}\}\n {10}dotenv: RUNTIME_ENV(\n|$)/.test(step)
      && step.includes(`${REPO_COND} && inputs.runtime-env-keys != '' }}`));
const RESULTS = 'social-results.yml';
const SOCIAL = ['social-content-adjust.yml', 'social-content-generate.yml', 'social-content-publish.yml', RESULTS];
const SOCIAL_REPO_KEYS = ['AZURE_SPEECH_KEY', 'GOOGLE_API_KEY', 'GOOGLE_DRIVE_CLIENT_ID', 'GOOGLE_DRIVE_CLIENT_SECRET', 'GOOGLE_DRIVE_REFRESH_TOKEN', 'SLACK_BOT_TOKEN'];
const WATCH = 'social-competitor-watch.yml';
const MEMORY_COND = "inputs.memory-role-to-assume != '' && inputs.memory-secrets-id != ''";
const MEMORY_KEYS = ['GOOGLE_DRIVE_CLIENT_ID', 'GOOGLE_DRIVE_CLIENT_SECRET', 'GOOGLE_DRIVE_REFRESH_TOKEN', 'SLACK_BOT_TOKEN'];
const TOKENS = { X_REFRESH_TOKEN: 'x-token-secret-id', THREADS_ACCESS_TOKEN: 'threads-token-secret-id' };
const keysOf = (step) => /keys: (?:>-\n\s+)?(.+)/.exec(step)?.[1].match(/[A-Z][A-Z0-9_]+/g) ?? [];
const conditionOf = (step) => /\n {8}if: \$\{\{ (.*) \}\}/.exec(step)?.[1] ?? '';
// A social-content repository load: the agent's role, no map, only repository keys.
export const isSocialRepoLoad = (step) => step.includes('secret-id: ${{ inputs.repo-secrets-id }}')
  && /\n {10}role-to-assume: \$\{\{ inputs\.aws-role-to-assume \}\}\n/.test(step) && !/\n {10}map:/.test(step)
  && conditionOf(step).endsWith(REPO_COND) && keysOf(step).length > 0 && keysOf(step).every((key) => SOCIAL_REPO_KEYS.includes(key));
// A rotating token from its own secret, read with the agent's role and no map.
export const isTokenLoad = (step) => {
  const keys = keysOf(step);
  const input = keys.length === 1 && TOKENS[keys[0]];
  return Boolean(input) && step.includes(`secret-id: \${{ inputs.${input} }}`) && !/\n {10}map:/.test(step)
    && /\n {10}role-to-assume: \$\{\{ inputs\.aws-role-to-assume \}\}\n/.test(step)
    && conditionOf(step).endsWith(`inputs.aws-role-to-assume != '' && inputs.${input} != ''`);
};
// The Drive and Slack keys of the competitor watch, with the memory role, secret, and map.
const isMemoryLoad = (step) => conditionOf(step) === MEMORY_COND && step.includes('\n          role-to-assume: ${{ inputs.memory-role-to-assume }}\n')
  && step.includes('\n          secret-id: ${{ inputs.memory-secrets-id }}\n') && step.includes('\n          map: ${{ inputs.memory-secrets-map }}\n')
  && keysOf(step).length > 0 && keysOf(step).every((key) => MEMORY_KEYS.includes(key));
// The App keys with the App role and secret, or from secrets-id without the App role.
const isAppForm = (step) => (step.includes(`${ONE_ROLE_COND} }}`) || step.includes(`(${ONE_ROLE_COND}) }}`))
  && /\n {10}role-to-assume: \$\{\{ inputs\.app-role-to-assume \|\| inputs\.aws-role-to-assume \}\}\n/.test(step)
  && /\n {10}secret-id: \$\{\{ inputs\.app-role-to-assume == '' && inputs\.secrets-id \|\| inputs\.app-secrets-id \}\}\n/.test(step)
  && /\n {10}map: \$\{\{ inputs\.app-role-to-assume == '' && inputs\.secrets-map \|\| inputs\.app-secrets-map \}\}\n/.test(step);

const workflows = readdirSync(dir).filter((name) => name.endsWith('.yml')).map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8') }));
const callable = workflows.filter(({ text }) => /\n {2}workflow_call:\n/.test(text) && /\n {4}secrets:\n/.test(text.slice(0, text.indexOf('\njobs:'))) && !/^\s+TFC_API_TOKEN:/m.test(text.slice(0, text.indexOf('\njobs:'))));

const label = (step) => (/name: (.*)/.exec(step)?.[1] ?? step.split('\n')[0]).trim();

export function liveViolations(steps) {
  const violations = [];
  const live = new Set();
  for (const step of steps) {
    if (step.includes('actions/aws-secrets@')) {
      // With dotenv, the keys reach the environment only inside that one variable.
      const dotenv = /\n\s+dotenv: ([A-Z][A-Z0-9_]*)/.exec(step)?.[1];
      for (const key of dotenv ? [dotenv] : /keys: (?:>-\n\s+)?(.+)/.exec(step)[1].match(/[A-Z][A-Z0-9_]+/g) ?? []) live.add(key);
      continue;
    }
    const cleared = [...step.matchAll(/echo '([A-Z0-9_]+)='/g)].map((match) => match[1]);
    if (cleared.length && /^name: Clear /.test(step) && step.includes('>> "$GITHUB_ENV"')) {
      for (const key of cleared) live.delete(key);
      continue;
    }
    // `secrets.KEY || env.KEY`, or `env.KEY` alone for a private key that is never a GitHub secret (the task App key).
    const used = new Set([...step.matchAll(/secrets\.([A-Z0-9_]+) \|\| env\.\1\b|(?<![\w.])env\.([A-Z0-9_]+_PRIVATE_KEY)\b/g)].map((match) => match[1] ?? match[2]));
    for (const key of used) if (!live.has(key)) violations.push(`${key} not loaded before: ${label(step)}`);
    for (const key of live) if (!used.has(key)) violations.push(`${key} still in the environment of: ${label(step)}`);
  }
  return violations;
}

// A job that runs the agent, the install or setup command, or a checkout (the pull request, or code an agent reads).
export const runsUntrusted = (job) => /ai-harness@|actions\/ai-task@|INSTALL_COMMAND|SETUP_COMMAND|actions\/checkout@|command: checkout\n/.test(job);
export const isPublishJob = (job) => /\n {4}environment:\n {6}name: [^\n]*inputs\.publish-environment/.test(job);
const stepsOf = (job) => job.slice(job.indexOf('\n    steps:\n')).split(/\n {6}- /).slice(1);
const appKeyLoads = (job) => stepsOf(job).filter((step) => step.includes('actions/aws-secrets@') && /keys: (?:>-\n\s+)?.*_APP_PRIVATE_KEY/.test(step));

// The task App key, alone, from the task secret.
const isTaskLoad = (step) => /keys: TASK_APP_PRIVATE_KEY\n/.test(`${step}\n`) && step.includes(`if: \${{ ${TASK_COND} }}`)
  && step.includes('role-to-assume: ${{ inputs.task-role-to-assume }}') && step.includes('secret-id: ${{ inputs.task-secrets-id }}');

// Why a job that holds the task App key breaks its isolation, or [] when it does not.
export function taskViolations(job) {
  const steps = stepsOf(job);
  const loads = steps.filter((step) => step.includes('actions/aws-secrets@') && step.includes('TASK_APP_PRIVATE_KEY'));
  const violations = [];
  if (!loads.length) return violations;
  if (!job.includes(`\n    environment:\n      ${TASK_ENV}\n`)) violations.push('does not run in task-environment with the task role');
  if (/role-to-assume: \$\{\{ inputs\.app-role-to-assume|inputs\.app-role-to-assume \|\||inputs\.app-secrets-(?:id|map)/.test(job)) violations.push('reads the App keys secret or role');
  for (const step of loads) if (!isTaskLoad(step)) violations.push(`loads the task App key from another secret or with other keys: ${label(step)}`);
  const check = steps.findIndex((step) => step.startsWith(TASK_CHECK));
  const first = steps.findIndex((step) => step.includes('actions/aws-secrets@') || runsUntrusted(step));
  if (check < 0 || (first >= 0 && check > first)) violations.push('does not check the task environment before any key or agent');
  // Used only by the token step (and its settings check), and cleared by the step right after the token.
  const users = steps.map((step, index) => ({ step, index })).filter(({ step }) => /env\.TASK_APP_PRIVATE_KEY\b/.test(step));
  for (const { step } of users) {
    if (!step.includes('actions/create-github-app-token@') && !/^name: Check /.test(step)) violations.push(`the task App key reaches: ${label(step)}`);
  }
  const token = users.find(({ step }) => step.includes('actions/create-github-app-token@'));
  if (!token || !/^name: Clear [\s\S]*echo 'TASK_APP_PRIVATE_KEY='/.test(steps[token.index + 1] ?? '')) violations.push('does not clear the task App key right after the token step');
  return violations;
}

// Why a job breaks the separation of the App keys from the agent, or [] when it does not.
export function splitViolations(job, { publishJobs = true } = {}) {
  const violations = [];
  if (runsUntrusted(job)) {
    if (isPublishJob(job)) violations.push('runs the agent, a checkout, or an install or setup command in publish-environment');
    if (/role-to-assume: \$\{\{ inputs\.app-role-to-assume|inputs\.app-role-to-assume \|\||inputs\.app-secrets-(?:id|map)/.test(job)) violations.push('reads the App keys secret or role');
    for (const step of appKeyLoads(job)) {
      if (isTaskLoad(step)) continue;
      violations.push(`loads an App key from AWS: ${label(step)}`);
    }
    for (const step of stepsOf(job).filter((item) => /\$(INSTALL|SETUP)_COMMAND"/.test(item))) {
      for (const line of step.split('\n').filter((item) => /bash -euo pipefail -c "\$(INSTALL|SETUP)_COMMAND"/.test(item))) {
        if (!line.includes(OIDC_UNSET)) violations.push(`runs the command with the OIDC token request variables: ${label(step)}`);
      }
    }
  } else if (appKeyLoads(job).length && job.includes('    environment:\n') && !isPublishJob(job)) {
    violations.push('loads an App key outside publish-environment');
  }
  if (isPublishJob(job) && !job.includes(PUBLISH_ENV) && !job.includes(NO_ENV_PUBLISH)) violations.push('has an unexpected publish environment');
  // Before any key, checkout, install, or agent: a publish environment equal to the agent's would let both roles in.
  if (publishJobs && (isPublishJob(job) || runsUntrusted(job)) && job.includes('\n    steps:\n') && !stepsOf(job)[0]?.startsWith(ENV_CHECK.slice(8).trimEnd())) {
    violations.push('does not check the publish environment first');
  }
  return violations;
}

function jobs(text) {
  const body = text.slice(text.indexOf('\njobs:\n'));
  const starts = [...body.matchAll(/\n {2}([A-Za-z0-9_-]+):\n/g)];
  return starts.map((match, index) => ({ name: match[1], text: body.slice(match.index, starts[index + 1]?.index ?? body.length) }));
}

describe('aws-secrets wiring', () => {
  it('covers every reusable workflow that takes secrets', () => {
    assert.deepEqual(callable.map(({ name }) => name).sort(), [
      'ai-complement.yml', 'ai-resume.yml', 'ai-task.yml', 'branch-sync.yml', 'branch-update-command.yml', 'branch-update-suggest.yml',
      'branch-update.yml', 'code-review.yml', 'merge-decision.yml', 'nfse-watch.yml', 'pr-fix.yml', 'qa.yml', 'quality-failure.yml',
      'social-competitor-watch.yml', 'social-content-adjust.yml', 'social-content-generate.yml', 'social-content-publish.yml', 'social-results.yml', 'terraform-permissions.yml'
    ]);
  });

  for (const { name, text } of callable) {
    describe(name, () => {
      it('declares the AWS inputs with empty defaults that change nothing', () => {
        assert.match(text, /\n {6}aws-role-to-assume:\n(?: {8}.*\n)*? {8}type: string\n {8}default: ""\n/);
        assert.match(text, /\n {6}aws-region:\n(?: {8}.*\n)*? {8}type: string\n {8}default: us-east-1\n/);
        assert.match(text, /\n {6}secrets-id:\n(?: {8}.*\n)*? {8}type: string\n {8}default: ""\n/);
        assert.match(text, /\n {6}secrets-map:\n(?: {8}.*\n)*? {8}type: string\n {8}default: ""\n/);
      });

      if (SPLIT.includes(name) || SWITCH_ONLY.includes(name)) {
        it('declares the App role inputs with empty defaults', () => {
          for (const input of SPLIT.includes(name) ? APP_INPUTS : ['app-role-to-assume']) {
            const value = input === 'publish-environment' ? 'ai-publish' : '""';
            assert.match(text, new RegExp(`\\n {6}${input}:\\n(?: {8}.*\\n)*? {8}type: string\\n {8}default: ${value}\\n`));
          }
        });

        it('keeps the App keys out of every job that runs the agent or pull request code', () => {
          for (const job of jobs(text)) assert.deepEqual(splitViolations(job.text, { publishJobs: SPLIT.includes(name) }), [], job.name);
        });

        if (TASK.includes(name)) {
          it('declares the task inputs, with the task environment ai-task by default', () => {
            for (const input of TASK_INPUTS) {
              const value = input === 'task-environment' ? 'ai-task' : '""';
              assert.match(text, new RegExp(`\\n {6}${input}:\\n(?: {8}.*\\n)*? {8}type: string\\n {8}default: ${value}\\n`));
            }
          });

          it('gives the agent its App token from the task secret only, in task-environment, and clears the key right after', () => {
            const holders = jobs(text).filter((job) => job.text.includes('TASK_APP_PRIVATE_KEY'));
            assert.equal(holders.length, 1);
            assert.ok(runsUntrusted(holders[0].text), 'the job that holds the task App key is the agent job');
            assert.deepEqual(taskViolations(holders[0].text), []);
          });
        }

        it('reads an App key in an agent job only as a GitHub secret, never from the AWS environment', () => {
          for (const job of jobs(text).filter((item) => runsUntrusted(item.text))) {
            assert.doesNotMatch(job.text, /env\.(?!TASK_)[A-Z]+_APP_PRIVATE_KEY/, job.name);
          }
        });
      }

      for (const job of jobs(text)) {
        const secrets = [...new Set([...job.text.matchAll(/(?<![\w.])secrets\.([A-Z0-9_]+)/g)].map((match) => match[1]))].filter((key) => !UNTOUCHED.has(key));
        if (!secrets.length) continue;

        if (!/\n {4}steps:\n/.test(job.text)) {
          it(`${job.name} passes the AWS inputs and id-token on to the called workflow`, () => {
            assert.match(job.text, /\n {6}id-token: write\n/);
            const inputs = ['aws-role-to-assume', 'aws-region', 'secrets-id', 'secrets-map', ...(SPLIT.includes(name) ? APP_INPUTS : [])];
            for (const input of inputs) assert.match(job.text, new RegExp(`\\n {6}${input}: \\$\\{\\{ inputs\\.${input} \\}\\}\\n`));
          });
          continue;
        }

        const steps = job.text.slice(job.text.indexOf('\n    steps:\n')).split(/\n {6}- /).slice(1);
        const loads = steps.filter((step) => step.includes('actions/aws-secrets@'));

        it(`${job.name} loads from AWS only with both inputs, and requests id-token: write`, () => {
          assert.match(job.text, /\n {4}permissions:\n(?: {6}.*\n)*? {6}id-token: write\n/);
          assert.ok(loads.length > 0, 'at least one aws-secrets step');
          for (const step of loads) {
            assert.match(step, /uses: fbrissi\/github-actions\/actions\/aws-secrets@v4/);
            if (isTaskLoad(step)) continue;
            if (REPO.includes(name) && step.includes('inputs.repo-secrets-id }}')) {
              assert.ok(isRepoLoad(step), `reads only SENTRY_AUTH_TOKEN or the runtime-env-keys blob: ${step.split('\n')[1]}`);
              assert.equal(isPublishJob(job.text), false);
              continue;
            }
            if (SOCIAL.includes(name) && step.includes('inputs.repo-secrets-id }}')) {
              assert.ok(isSocialRepoLoad(step), `reads only repository keys with the agent role: ${step.split('\n')[1]}`);
              continue;
            }
            if (['social-content-publish.yml', RESULTS].includes(name) && /inputs\.(?:x|threads)-token-secret-id }}/.test(step)) {
              assert.ok(isTokenLoad(step), `reads only its token with the agent role: ${step.split('\n')[1]}`);
              continue;
            }
            if (name === 'social-content-publish.yml' && keysOf(step).every((key) => key.endsWith('_APP_PRIVATE_KEY'))) {
              assert.ok(isAppForm(step), `reads the App keys with the App role, or from secrets-id without it: ${step.split('\n')[1]}`);
              continue;
            }
            if (name === WATCH && !job.text.includes('ai-harness@')) {
              assert.ok(isMemoryLoad(step), `reads only the Drive and Slack keys with the memory role: ${step.split('\n')[1]}`);
              continue;
            }
            if (isPublishJob(job.text)) {
              assert.ok(step.includes(`${APP_COND} }}`) && !step.includes("inputs.app-role-to-assume == ''"), `runs only with both inputs of a role: ${step.split('\n')[1]}`);
              assert.match(step, /\n {10}role-to-assume: \$\{\{ inputs\.app-role-to-assume \}\}\n/);
              assert.match(step, /\n {10}secret-id: \$\{\{ inputs\.app-secrets-id \}\}\n/);
              assert.match(step, /\n {10}map: \$\{\{ inputs\.app-secrets-map \}\}\n/, `passes the matching map: ${step.split('\n')[1]}`);
            } else {
              assert.ok(step.includes(`${COND} }}`), `runs only with both inputs: ${step.split('\n')[1]}`);
              assert.match(step, /\n {10}role-to-assume: \$\{\{ inputs\.aws-role-to-assume \}\}\n/);
              assert.match(step, /\n {10}map: \$\{\{ inputs\.secrets-map \}\}\n/, `passes the shared map: ${step.split('\n')[1]}`);
            }
          }
        });

        it(`${job.name} falls back to the exported variable for every secret`, () => {
          for (const match of job.text.matchAll(/(?<![\w.])secrets\.([A-Z0-9_]+)(.{0,60})/g)) {
            if (UNTOUCHED.has(match[1]) || REFUSES.includes(name) && runsUntrusted(job.text) && match[1].endsWith('_APP_PRIVATE_KEY')) continue;
            assert.ok(match[2].startsWith(` || env.${match[1]}`), `${match[0]}`);
          }
        });

        // A key is in the environment exactly for the steps that use it: loaded earlier with no clear in between, and
        // cleared before any later step that does not use it (or the job ends).
        it(`${job.name} keeps each key in the environment only for the steps that use it`, () => {
          assert.deepEqual(liveViolations(steps), []);
        });
      }
    });
  }
});

describe('repository secrets', () => {
  for (const { name, text } of workflows) {
    if (SOCIAL.includes(name)) continue;
    if (!REPO.includes(name)) {
      it(`${name} does not read repo-secrets-id`, () => assert.doesNotMatch(text, /repo-secrets-id|runtime-env-keys/));
      continue;
    }
    describe(name, () => {
      const agent = jobs(text).filter((job) => job.text.includes('inputs.repo-secrets-id }}'));
      const steps = agent.length === 1 ? stepsOf(agent[0].text) : [];
      const index = (test) => steps.findIndex(test);

      it('declares repo-secrets-id and runtime-env-keys with empty defaults that change nothing', () => {
        for (const input of ['repo-secrets-id', 'runtime-env-keys']) {
          assert.match(text, new RegExp(`\\n {6}${input}:\\n(?: {8}.*\\n)*? {8}type: string\\n {8}default: ""\\n`));
        }
      });

      it('reads the repository secret only in the agent job, with the agent role', () => {
        assert.equal(agent.length, 1);
        assert.ok(runsUntrusted(agent[0].text));
        assert.equal(isPublishJob(agent[0].text), false);
        for (const step of steps.filter((item) => item.includes('inputs.repo-secrets-id }}'))) assert.ok(isRepoLoad(step), label(step));
      });

      it('reads RUNTIME_ENV from secrets-id only without repo-secrets-id', () => {
        const orgLoads = steps.filter((step) => step.includes('secret-id: ${{ inputs.secrets-id }}') && /\n {10}keys: RUNTIME_ENV(\n|$)/.test(step));
        assert.equal(orgLoads.length, 1);
        assert.ok(orgLoads[0].includes(`inputs.repo-secrets-id == '' && ${COND} }}`));
      });

      it('composes runtime-env-keys into RUNTIME_ENV right before the runtime environment, after the install command', () => {
        const load = index((step) => step.includes('dotenv: RUNTIME_ENV'));
        const runtime = index((step) => step.includes('actions/runtime-env@'));
        const install = index((step) => /\$INSTALL_COMMAND"/.test(step));
        assert.ok(load > 0 && runtime === load + 1, 'the blob load is right before the runtime-env step');
        assert.ok(install >= 0 && install < load, 'install-command never sees it');
        assert.match(steps[runtime], /env: \$\{\{ .*secrets\.RUNTIME_ENV \|\| env\.RUNTIME_ENV/, 'a GitHub RUNTIME_ENV secret wins');
        assert.ok(steps[runtime + 1].startsWith('name: Clear ') && steps[runtime + 1].includes(`if: \${{ ${REPO_CLEAR} }}`), 'cleared right after, with either secret');
        if (name === 'ai-task.yml') assert.ok(steps[load].includes("if: ${{ inputs.task != 'dependency-update' && "), 'never for dependency-update');
      });

      it('clears every key loaded from the repository secret, also without secrets-id', () => {
        for (const [position, step] of steps.entries()) {
          if (!isRepoLoad(step)) continue;
          const clear = steps.slice(position).find((item) => item.startsWith('name: Clear '));
          assert.ok(clear?.includes(`if: \${{ ${REPO_CLEAR} }}`), label(step));
        }
      });

      if (name === 'ai-task.yml') {
        it('loads SENTRY_AUTH_TOKEN from the repository secret for the issue tasks only, after secrets-id so it wins', () => {
          const repo = index((step) => /\n {10}keys: SENTRY_AUTH_TOKEN(\n|$)/.test(step));
          const org = index((step) => step.includes(",SENTRY_AUTH_TOKEN' || '' }}"));
          assert.ok(org >= 0 && repo === org + 1);
          assert.match(steps[repo + 1], /sentry-auth-token: \$\{\{ startsWith\(inputs\.task, 'issue-'\) && \(secrets\.SENTRY_AUTH_TOKEN \|\| env\.SENTRY_AUTH_TOKEN\) \|\| '' \}\}/);
        });
      }
    });
  }
});

describe('social content secrets', () => {
  for (const name of SOCIAL) {
    const text = workflows.find((item) => item.name === name).text;
    describe(name, () => {
      const inputs = ['repo-secrets-id', ...(name === 'social-content-publish.yml' ? ['app-role-to-assume', 'app-secrets-id', 'app-secrets-map', 'x-token-secret-id', 'threads-token-secret-id'] : [])];

      it('declares the new inputs with empty defaults that change nothing', () => {
        for (const input of inputs) assert.match(text, new RegExp(`\\n {6}${input}:\\n(?: {8}.*\\n)*? {8}type: string\\n {8}default: ""\\n`), input);
      });

      it('reads each repository key of secrets-id from repo-secrets-id right after, under the same condition, so it wins', () => {
        let repoLoads = 0;
        for (const job of jobs(text)) {
          const steps = stepsOf(job.text);
          for (const [index, step] of steps.entries()) {
            if (!step.includes('actions/aws-secrets@') || !step.includes('secret-id: ${{ inputs.secrets-id }}')) continue;
            const wanted = keysOf(step).filter((key) => SOCIAL_REPO_KEYS.includes(key));
            const next = steps[index + 1] ?? '';
            if (!wanted.length) {
              assert.ok(!next.includes('inputs.repo-secrets-id }}'), label(step));
              continue;
            }
            assert.ok(isSocialRepoLoad(next), `${label(step)} is followed by its repository load`);
            assert.deepEqual(keysOf(next), wanted);
            assert.equal(conditionOf(next).slice(0, -REPO_COND.length), conditionOf(step).slice(0, -COND.length));
            repoLoads += 1;
          }
          for (const step of steps.filter((item) => item.includes('name: Clear '))) {
            assert.ok(step.includes('always()') && step.includes('inputs.repo-secrets-id != \'\'') || step.includes("inputs.app-role-to-assume != ''"), `clears also with only repo-secrets-id: ${label(step)}`);
          }
        }
        assert.ok(repoLoads >= 2);
      });

      if (name === RESULTS) return;
      if (name !== 'social-content-publish.yml') {
        it('never reads the App keys secret in the agent job', () => assert.doesNotMatch(text, /app-secrets-(?:id|map)|token-secret-id/));
        return;
      }

      const steps = stepsOf(jobs(text).find((job) => job.name === 'publish').text);
      const find = (test) => steps.findIndex(test);

      it('loads every App key with the App role when it is set, never from secrets-id', () => {
        const appLoads = steps.filter((step) => step.includes('actions/aws-secrets@') && keysOf(step).some((key) => key.endsWith('_APP_PRIVATE_KEY')));
        assert.equal(appLoads.length, 4);
        for (const step of appLoads) assert.ok(isAppForm(step) && keysOf(step).every((key) => key.endsWith('_APP_PRIVATE_KEY')), label(step));
        for (const step of steps.filter((item) => item.includes('actions/aws-secrets@') && !appLoads.includes(item))) assert.doesNotMatch(step, /app-role-to-assume|app-secrets/);
      });

      it('reads the rotating tokens from their own secrets, over secrets-id and the GitHub secret, right before Publish', () => {
        const publish = find((step) => step.startsWith('name: Publish\n'));
        for (const [key, input] of Object.entries(TOKENS)) {
          const load = find((step) => isTokenLoad(step) && keysOf(step)[0] === key);
          assert.ok(load > find((step) => step.includes('secret-id: ${{ inputs.secrets-id }}') && keysOf(step).includes(key)), `${key} after secrets-id`);
          assert.ok(load < publish && steps.slice(load + 1, publish).every((step) => step.includes('actions/aws-secrets@')), key);
          assert.ok(steps[publish].includes(`${key}: \${{ inputs.${input} != '' && env.${key} || secrets.${key} || env.${key} }}`), key);
        }
        assert.match(steps[publish], /secrets-writer: \$\{\{ \(steps\.resolved\.outputs\.platform == 'x' && inputs\.x-token-secret-id != '' \|\| steps\.resolved\.outputs\.platform == 'threads' && inputs\.threads-token-secret-id != ''\) && 'true' \|\| steps\.settings\.outputs\.secrets-app \}\}/);
      });

      it('saves and ages a token kept in AWS with the agent role instead of the secrets App', () => {
        for (const [name, input] of [['Generate Threads secrets App token', 'threads-token-secret-id'], ['Generate secrets App token', 'x-token-secret-id']]) {
          assert.ok(steps[find((step) => step.startsWith(`name: ${name}\n`))].includes(`&& inputs.${input} == '' }}`), name);
        }
        for (const [name, input] of [['Read Threads token age', 'threads-token-secret-id'], ['Save rotated X refresh token', 'x-token-secret-id'], ['Save refreshed Threads token', 'threads-token-secret-id']]) {
          const step = steps[find((item) => item.startsWith(`name: ${name}\n`))];
          assert.ok(step.includes(`aws-secret-id: \${{ inputs.${input} }}`) && step.includes('aws-role-to-assume: ${{ inputs.aws-role-to-assume }}'), name);
        }
        assert.ok(steps[find((step) => step.startsWith('name: Read Threads token age\n'))].includes("inputs.threads-token-secret-id != '') }}"));
        for (const step of steps.filter((item) => item.includes('keys: SECRETS_APP_PRIVATE_KEY'))) assert.match(step, /inputs\.(?:x|threads)-token-secret-id == ''/, label(step));
      });
    });
  }
});

describe('agent runs without the OIDC token request variables', () => {
  it('ai-harness unsets them before it runs the harness, and ai-task runs its agent through ai-harness', () => {
    const run = readFileSync(join(root, 'actions', 'ai-harness', 'run.sh'), 'utf8');
    const unset = run.indexOf('\nunset ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN\n');
    assert.ok(unset > 0 && unset < run.indexOf('case "$AI_HARNESS" in'));
    assert.match(readFileSync(join(root, 'actions', 'ai-task', 'action.yml'), 'utf8'), /uses: fbrissi\/github-actions\/actions\/ai-harness@v4/);
  });
});

describe('split violations', () => {
  const agentJob = (steps) => `\n  review:\n    environment:\n      name: \${{ inputs.environment }}\n    steps:\n${ENV_CHECK}${steps}`;
  const appLoad = (cond) => `      - name: Load secrets from AWS\n        if: \${{ ${cond} }}\n        uses: fbrissi/github-actions/actions/aws-secrets@v4\n        with:\n          keys: AGENT_APP_PRIVATE_KEY\n`;
  const harness = '      - name: Run\n        uses: fbrissi/github-actions/actions/ai-harness@v4\n';

  it('refuses an App key in reach of the agent, the App role there, and an agent or checkout in a publish job', () => {
    for (const cond of [COND, `inputs.app-role-to-assume == '' && ${COND}`]) assert.match(splitViolations(agentJob(appLoad(cond) + harness))[0], /loads an App key from AWS/);
    assert.match(splitViolations(agentJob(`${harness}        with:\n          role-to-assume: \${{ inputs.app-role-to-assume }}\n`))[0], /reads the App keys secret or role/);
    assert.match(splitViolations(agentJob(`${harness}        with:\n          role: \${{ inputs.app-role-to-assume || inputs.aws-role-to-assume }}\n`))[0], /reads the App keys secret or role/);
    const publish = `\n  publish:\n    environment:\n      ${PUBLISH_ENV}\n    steps:\n${ENV_CHECK}      - uses: actions/checkout@v7\n`;
    assert.match(splitViolations(publish)[0], /in publish-environment/);
    assert.deepEqual(splitViolations(agentJob(harness).replace(ENV_CHECK, '')), ['does not check the publish environment first']);
  });

  it('refuses an install or setup command that keeps the OIDC token request variables', () => {
    const install = '      - name: Install dependencies\n        env:\n          INSTALL_COMMAND: x\n        run: bash -euo pipefail -c "$INSTALL_COMMAND"\n';
    assert.match(splitViolations(agentJob(install))[0], /OIDC token request variables/);
    assert.deepEqual(splitViolations(agentJob(install.replace('run: bash', `run: ${OIDC_UNSET.replace(/ bash$/, '')} bash`))), []);
  });
});

describe('task violations', () => {
  const load = `      - name: Load the task App key\n        if: \${{ ${TASK_COND} }}\n        uses: fbrissi/github-actions/actions/aws-secrets@v4\n        with:\n          role-to-assume: \${{ inputs.task-role-to-assume }}\n          secret-id: \${{ inputs.task-secrets-id }}\n          keys: TASK_APP_PRIVATE_KEY\n`;
  const token = '      - name: Generate GitHub App token\n        uses: actions/create-github-app-token@v3\n        with:\n          private-key: ${{ env.TASK_APP_PRIVATE_KEY }}\n';
  const clear = "      - name: Clear secrets from AWS\n        run: echo 'TASK_APP_PRIVATE_KEY=' >> \"$GITHUB_ENV\"\n";
  const harness = '      - name: Run\n        uses: fbrissi/github-actions/actions/ai-harness@v4\n';
  const job = (steps, env = TASK_ENV) => `\n  task:\n    environment:\n      ${env}\n    steps:\n      - ${TASK_CHECK}\n${steps}`;

  it('accepts the key loaded for the token step and cleared right after, in task-environment', () => {
    assert.deepEqual(taskViolations(job(load + token + clear + harness)), []);
  });

  it('refuses another environment, a missing clear, a key that reaches the agent, and the apps secret', () => {
    assert.deepEqual(taskViolations(job(load + token + clear + harness, 'name: ${{ inputs.environment }}')), ['does not run in task-environment with the task role']);
    assert.deepEqual(taskViolations(job(load + token + harness + clear)), ['does not clear the task App key right after the token step']);
    assert.match(taskViolations(job(load + token + clear + harness.replace('@v4\n', '@v4\n        env:\n          K: ${{ env.TASK_APP_PRIVATE_KEY }}\n')))[0], /reaches: Run/);
    assert.match(taskViolations(job(load.replace('inputs.task-secrets-id }}', 'inputs.app-secrets-id }}') + token + clear))[0], /reads the App keys secret/);
    assert.deepEqual(taskViolations(job(load + token + clear).replace(`      - ${TASK_CHECK}\n`, '')), ['does not check the task environment before any key or agent']);
  });
});

// With the task App, orchestrate never gets `actions` write: its agent writes dispatch requests, the task job uploads
// them, and the follow-up job (a publish job that never runs the agent) checks and dispatches them. Without
// task-role-to-assume, orchestrate keeps dispatching itself.
describe('task mode dispatch requests', () => {
  const text = readFileSync(join(dir, 'ai-task.yml'), 'utf8');
  const byName = Object.fromEntries(jobs(text).map((job) => [job.name, job.text]));
  const step = (job, name) => stepsOf(job).find((item) => item.startsWith(`name: ${name}\n`)) ?? '';
  const permission = (job, name) => new RegExp(`\\n {10}permission-${name}: (.*)\\n`).exec(step(job, 'Generate GitHub App token'))?.[1];

  it('never asks the task token for actions write in task mode, and reads runs and checks there', () => {
    assert.equal(permission(byName.task, 'actions'), "${{ inputs.task == 'orchestrate' && (inputs.task-role-to-assume == '' && 'write' || 'read') || '' }}");
    assert.equal(permission(byName.task, 'checks'), "${{ inputs.task-role-to-assume != '' && inputs.task == 'orchestrate' && 'read' || '' }}");
    // Every `write` in the task job's actions and workflows permissions is guarded by the legacy mode.
    for (const name of ['actions', 'workflows']) {
      for (const match of permission(byName.task, name).matchAll(/'write'/g)) {
        assert.match(permission(byName.task, name).slice(0, match.index), /inputs\.task-role-to-assume == ''/, name);
      }
    }
    assert.equal(permission(byName.task, 'checks').includes('write'), false);
  });

  it('keeps legacy orchestrate dispatching from the task job', () => {
    assert.match(step(byName.task, 'Run AI task'), /\n {10}dispatch-mode: \$\{\{ inputs\.task-role-to-assume != '' && 'request' \|\| 'dispatch' \}\}\n/);
    assert.match(permission(byName.task, 'actions'), /inputs\.task-role-to-assume == '' && 'write'/);
  });

  it('uploads the request file from the task job only after a successful agent run, in task mode', () => {
    const steps = stepsOf(byName.task);
    const upload = steps.findIndex((item) => item.startsWith('name: Upload the dispatch requests\n'));
    assert.ok(upload > steps.findIndex((item) => item.startsWith('name: Run AI task\n')), 'after the agent');
    assert.match(steps[upload], /if: \$\{\{ inputs\.task-role-to-assume != '' && inputs\.task == 'orchestrate' && steps\.task\.outputs\.dispatch-request-file != '' \}\}/);
    assert.doesNotMatch(steps[upload], /always\(\)|failure\(\)/);
    assert.match(steps[upload], /uses: actions\/upload-artifact@v7\n/);
    assert.match(steps[upload], /path: \$\{\{ steps\.task\.outputs\.dispatch-request-file \}\}/);
    assert.match(byName.task, /\n {6}dispatch-requests: \$\{\{ steps\.dispatch-requests\.outputs\.artifact-id != '' && format\('ai-task-dispatch-requests-\{0\}-\{1\}', github\.run_id, github\.run_attempt\) \|\| '' \}\}\n/);
  });

  it('checks and dispatches the requests in the follow-up job, a publish job without the agent, only after a successful task run', () => {
    const job = byName['follow-up'];
    assert.ok(isPublishJob(job), 'runs in publish-environment');
    assert.equal(runsUntrusted(job), false, 'never runs the agent, a checkout, or an install command');
    assert.equal(permission(job, 'actions'), 'write');
    const download = step(job, 'Download the dispatch requests');
    assert.match(download, /if: \$\{\{ inputs\.task-role-to-assume != '' && inputs\.task == 'orchestrate' && needs\.task\.result == 'success' && needs\.task\.outputs\.dispatch-requests != '' \}\}/);
    assert.match(download, /uses: actions\/download-artifact@v8\n/);
    const dispatch = step(job, 'Dispatch the requested runs');
    assert.match(dispatch, /if: \$\{\{ steps\.download-requests\.outcome == 'success' \}\}/);
    assert.match(dispatch, /uses: fbrissi\/github-actions\/actions\/ai-delivery@v4\n/);
    for (const line of ['command: dispatch-requests', 'result: ${{ needs.task.result }}', 'implement-workflow: ${{ inputs.implement-workflow }}',
      'max-parallel: ${{ inputs.max-parallel }}', 'max-auto-dispatches: ${{ inputs.max-auto-dispatches }}', 'request-id: ${{ needs.task.outputs.dispatch-requests }}']) {
      assert.ok(dispatch.includes(`\n          ${line}\n`), line);
    }
    // Request values reach only the script, as a file: never a `run` step.
    assert.doesNotMatch(job, /dispatch-requests[^\n]*\n(?: {8}.*\n)*? {8}run:/);
    const names = stepsOf(job).map(label);
    assert.ok(names.indexOf('Dispatch the requested runs') < names.indexOf('Chain or hand off'));
    assert.match(step(job, 'Chain or hand off'), /if: \$\{\{ !cancelled\(\) && steps\.app-token\.outcome == 'success' \}\}/);
  });

  it('gives the ai-complement agent actions and checks read, never write', () => {
    const complement = jobs(readFileSync(join(dir, 'ai-complement.yml'), 'utf8')).find((job) => job.name === 'complement').text;
    assert.equal(permission(complement, 'actions'), 'read');
    assert.equal(permission(complement, 'checks'), 'read');
  });
});

// The environment guards use `${VAR,,}`, which needs bash 4 or newer (macOS ships 3.2).
const modernBash = Number(spawnSync('bash', ['-c', 'echo ${BASH_VERSINFO[0]}'], { encoding: 'utf8' }).stdout.trim()) >= 4;

// The run script of the first step named `name` in a workflow.
export function stepScript(text, name) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.ok(start >= 0, `${name} not found`);
  const run = lines.findIndex((line, index) => index > start && line.trim() === 'run: |');
  const indent = lines[run + 1].match(/^ */)[0];
  const body = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() && !line.startsWith(indent)) break;
    body.push(line.slice(indent.length));
  }
  return body.join('\n');
}

describe('environment guards', { skip: !modernBash && 'needs bash 4 or newer' }, () => {
  const guard = (name, script, env) => spawnSync('bash', ['-e', '-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
  for (const name of TASK) {
    const text = readFileSync(join(dir, name), 'utf8');
    it(`${name} refuses an empty task-environment or the publish environment, in any case`, () => {
      const script = stepScript(text, 'Check the task environment');
      assert.equal(guard(name, script, { TASK_ENVIRONMENT: 'ai-task', PUBLISH_ENVIRONMENT: 'ai-publish' }).status, 0);
      assert.equal(guard(name, script, { TASK_ENVIRONMENT: '', PUBLISH_ENVIRONMENT: 'ai-publish' }).status, 1);
      const same = guard(name, script, { TASK_ENVIRONMENT: 'AI-Publish', PUBLISH_ENVIRONMENT: 'ai-publish' });
      assert.equal(same.status, 1);
      assert.match(same.stdout, /::error::With task-role-to-assume, task-environment must be set and differ from publish-environment/);
    });
  }
  it('the competitor watch refuses an empty memory-environment or the agent environment, in any case', () => {
    const script = stepScript(readFileSync(join(dir, WATCH), 'utf8'), 'Check the memory environment');
    assert.equal(guard(WATCH, script, { MEMORY_ENVIRONMENT: 'social-memory', AGENT_ENVIRONMENT: 'social-watch' }).status, 0);
    assert.equal(guard(WATCH, script, { MEMORY_ENVIRONMENT: '', AGENT_ENVIRONMENT: '' }).status, 1);
    assert.equal(guard(WATCH, script, { MEMORY_ENVIRONMENT: 'Social-Watch', AGENT_ENVIRONMENT: 'social-watch' }).status, 1);
  });
  it('the competitor watch refuses an agent role without its own environment, role, and secret', () => {
    const script = stepScript(readFileSync(join(dir, WATCH), 'utf8'), 'Check the agent role');
    const env = { AGENT_ENVIRONMENT: 'social-watch', AGENT_ROLE: 'watch', MEMORY_ROLE: 'memory', AGENT_SECRETS_ID: 'watch', MEMORY_SECRETS_ID: 'memory' };
    const refuse = (change, message) => {
      const run = guard(WATCH, script, { ...env, ...change });
      assert.equal(run.status, 1);
      assert.match(run.stdout, message);
    };
    assert.equal(guard(WATCH, script, env).status, 0);
    assert.equal(guard(WATCH, script, { ...env, AGENT_SECRETS_ID: '', MEMORY_SECRETS_ID: '' }).status, 0);
    refuse({ AGENT_ENVIRONMENT: '' }, /environment must be set/);
    refuse({ MEMORY_ROLE: 'watch' }, /memory-role-to-assume must differ/);
    refuse({ MEMORY_SECRETS_ID: 'watch' }, /memory-secrets-id must differ/);
    const arn = (name) => `arn:aws:secretsmanager:us-east-1:123456789012:secret:${name}-AbCdEf`;
    refuse({ MEMORY_SECRETS_ID: arn('watch') }, /memory-secrets-id must differ/);
    refuse({ AGENT_SECRETS_ID: arn('social/x'), MEMORY_SECRETS_ID: 'social/x' }, /memory-secrets-id must differ/);
    assert.equal(guard(WATCH, script, { ...env, AGENT_SECRETS_ID: arn('watch'), MEMORY_SECRETS_ID: arn('memory') }).status, 0);
  });
  it('code-review refuses an empty publish-environment or the agent environment', () => {
    const script = stepScript(readFileSync(join(dir, 'code-review.yml'), 'utf8'), 'Check the publish environment');
    assert.equal(guard('code-review', script, { PUBLISH_ENVIRONMENT: 'ai-publish', AGENT_ENVIRONMENT: 'code-review' }).status, 0);
    assert.equal(guard('code-review', script, { PUBLISH_ENVIRONMENT: '', AGENT_ENVIRONMENT: 'code-review' }).status, 1);
    assert.equal(guard('code-review', script, { PUBLISH_ENVIRONMENT: 'Code-Review', AGENT_ENVIRONMENT: 'code-review' }).status, 1);
  });
});

describe('internal references', () => {
  it('use @v4 everywhere outside the changelog', () => {
    const files = [];
    const walk = (path) => {
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        if (['.git', 'node_modules'].includes(entry.name)) continue;
        const full = join(path, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ya?ml|md|mjs|sh)$/.test(entry.name) && entry.name !== 'CHANGELOG.md') files.push(full);
      }
    };
    walk(root);
    const stale = files.filter((file) => /fbrissi\/github-actions[^\s@'"`)]*@v[23](?![.\d])/.test(readFileSync(file, 'utf8')));
    assert.deepEqual(stale, []);
  });
});
