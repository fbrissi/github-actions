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
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, '.github', 'workflows');
const COND = "inputs.aws-role-to-assume != '' && inputs.secrets-id != ''";
const LEGACY = `inputs.app-role-to-assume == '' && ${COND}`;
const APP_COND = `inputs.app-role-to-assume != '' && inputs.app-secrets-id != '' || ${LEGACY}`;
// With app-role-to-assume, a publish job never falls back to the agent's environment.
const PUBLISH_ENV = "name: ${{ inputs.app-role-to-assume != '' && inputs.publish-environment || inputs.app-role-to-assume == '' && inputs.environment || '' }}";
const ENV_CHECK = "      - name: Check the publish environment\n        if: ${{ inputs.app-role-to-assume != '' }}\n";
const NO_ENV_PUBLISH = "name: ${{ inputs.app-role-to-assume != '' && inputs.publish-environment || '' }}";
const APP_INPUTS = ['app-role-to-assume', 'app-secrets-id', 'app-secrets-map', 'publish-environment'];
// Workflows with an agent or pull request code next to an App key, split by app-role-to-assume. The social-content
// agents need no publish job: with app-role-to-assume they never load an App key and open the review issue with
// GITHUB_TOKEN. The others never run the agent or pull request code, so a single role is safe there.
const SPLIT = ['ai-complement.yml', 'ai-task.yml', 'branch-update-command.yml', 'branch-update.yml', 'code-review.yml', 'merge-decision.yml', 'pr-fix.yml', 'qa.yml'];
const SWITCH_ONLY = ['social-content-adjust.yml', 'social-content-generate.yml'];
const OIDC_UNSET = 'env -u ACTIONS_ID_TOKEN_REQUEST_URL -u ACTIONS_ID_TOKEN_REQUEST_TOKEN bash';
// Secrets passed on as they are: TFC_API_TOKEN reaches HCP Terraform only (out of scope), GITHUB_TOKEN is not a secret.
const UNTOUCHED = new Set(['TFC_API_TOKEN', 'GITHUB_TOKEN']);

const workflows = readdirSync(dir).filter((name) => name.endsWith('.yml')).map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8') }));
const callable = workflows.filter(({ text }) => /\n {2}workflow_call:\n/.test(text) && /\n {4}secrets:\n/.test(text.slice(0, text.indexOf('\njobs:'))) && !/^\s+TFC_API_TOKEN:/m.test(text.slice(0, text.indexOf('\njobs:'))));

const label = (step) => (/name: (.*)/.exec(step)?.[1] ?? step.split('\n')[0]).trim();

export function liveViolations(steps) {
  const violations = [];
  const live = new Set();
  for (const step of steps) {
    if (step.includes('actions/aws-secrets@')) {
      for (const key of /keys: (?:>-\n\s+)?(.+)/.exec(step)[1].match(/[A-Z][A-Z0-9_]+/g)) live.add(key);
      continue;
    }
    const cleared = [...step.matchAll(/echo '([A-Z0-9_]+)='/g)].map((match) => match[1]);
    if (cleared.length && /^name: Clear /.test(step) && step.includes('>> "$GITHUB_ENV"')) {
      for (const key of cleared) live.delete(key);
      continue;
    }
    const used = new Set([...step.matchAll(/secrets\.([A-Z0-9_]+) \|\| env\.\1\b/g)].map((match) => match[1]));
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

// Why a job breaks the separation of the App keys from the agent, or [] when it does not.
export function splitViolations(job, { publishJobs = true } = {}) {
  const violations = [];
  if (runsUntrusted(job)) {
    if (isPublishJob(job)) violations.push('runs the agent, a checkout, or an install or setup command in publish-environment');
    if (/inputs\.app-role-to-assume \|\||inputs\.app-secrets-(?:id|map)/.test(job)) violations.push('reads the App keys secret or role');
    for (const step of appKeyLoads(job)) {
      if (!step.includes(`${LEGACY} }}`)) violations.push(`loads an App key from AWS with app-role-to-assume: ${label(step)}`);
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
      'branch-update.yml', 'code-review.yml', 'merge-decision.yml', 'pr-fix.yml', 'qa.yml', 'quality-failure.yml',
      'social-content-adjust.yml', 'social-content-generate.yml', 'social-content-publish.yml', 'terraform-permissions.yml'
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
        it('declares the App role inputs with defaults that keep the single role', () => {
          for (const input of SPLIT.includes(name) ? APP_INPUTS : ['app-role-to-assume']) {
            const value = input === 'publish-environment' ? 'ai-publish' : '""';
            assert.match(text, new RegExp(`\\n {6}${input}:\\n(?: {8}.*\\n)*? {8}type: string\\n {8}default: ${value}\\n`));
          }
        });

        it('keeps the App keys out of every job that runs the agent or pull request code', () => {
          for (const job of jobs(text)) assert.deepEqual(splitViolations(job.text, { publishJobs: SPLIT.includes(name) }), [], job.name);
        });

        it('warns that a single role is deprecated wherever a job with the agent can still load an App key', () => {
          for (const job of jobs(text).filter((item) => runsUntrusted(item.text) && appKeyLoads(item.text).length)) {
            assert.match(job.text, /name: Warn about the single AWS role\n {8}if: \$\{\{ inputs\.aws-role-to-assume != '' && inputs\.app-role-to-assume == '' \}\}\n {8}run: echo "::warning::/, job.name);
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
            assert.match(step, /uses: fbrissi\/github-actions\/actions\/aws-secrets@v3/);
            if (isPublishJob(job.text)) {
              // The App keys secret with app-role-to-assume, the single secret without it.
              assert.ok(step.includes(`${APP_COND} }}`) || step.includes(`(${APP_COND}) }}`), `runs only with both inputs of a role: ${step.split('\n')[1]}`);
              assert.match(step, /\n {10}role-to-assume: \$\{\{ inputs\.app-role-to-assume \|\| inputs\.aws-role-to-assume \}\}\n/);
              assert.match(step, /\n {10}secret-id: \$\{\{ inputs\.app-role-to-assume == '' && inputs\.secrets-id \|\| inputs\.app-secrets-id \}\}\n/);
              assert.match(step, /\n {10}map: \$\{\{ inputs\.app-role-to-assume == '' && inputs\.secrets-map \|\| inputs\.app-secrets-map \}\}\n/, `passes the matching map: ${step.split('\n')[1]}`);
            } else {
              assert.ok(step.includes(`${COND} }}`), `runs only with both inputs: ${step.split('\n')[1]}`);
              assert.match(step, /\n {10}role-to-assume: \$\{\{ inputs\.aws-role-to-assume \}\}\n/);
              assert.match(step, /\n {10}map: \$\{\{ inputs\.secrets-map \}\}\n/, `passes the shared map: ${step.split('\n')[1]}`);
            }
          }
        });

        it(`${job.name} falls back to the exported variable for every secret`, () => {
          for (const match of job.text.matchAll(/(?<![\w.])secrets\.([A-Z0-9_]+)(.{0,60})/g)) {
            if (UNTOUCHED.has(match[1])) continue;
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

describe('agent runs without the OIDC token request variables', () => {
  it('ai-harness unsets them before it runs the harness, and ai-task runs its agent through ai-harness', () => {
    const run = readFileSync(join(root, 'actions', 'ai-harness', 'run.sh'), 'utf8');
    const unset = run.indexOf('\nunset ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN\n');
    assert.ok(unset > 0 && unset < run.indexOf('case "$AI_HARNESS" in'));
    assert.match(readFileSync(join(root, 'actions', 'ai-task', 'action.yml'), 'utf8'), /uses: fbrissi\/github-actions\/actions\/ai-harness@v3/);
  });
});

describe('split violations', () => {
  const agentJob = (steps) => `\n  review:\n    environment:\n      name: \${{ inputs.environment }}\n    steps:\n${ENV_CHECK}${steps}`;
  const appLoad = (cond) => `      - name: Load secrets from AWS\n        if: \${{ ${cond} }}\n        uses: fbrissi/github-actions/actions/aws-secrets@v3\n        with:\n          keys: AGENT_APP_PRIVATE_KEY\n`;
  const harness = '      - name: Run\n        uses: fbrissi/github-actions/actions/ai-harness@v3\n';

  it('accepts an App key the agent job loads only without app-role-to-assume', () => {
    assert.deepEqual(splitViolations(agentJob(appLoad(LEGACY) + harness)), []);
  });

  it('refuses an App key in reach of the agent, the App role there, and an agent or checkout in a publish job', () => {
    assert.match(splitViolations(agentJob(appLoad(COND) + harness))[0], /loads an App key from AWS with app-role-to-assume/);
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

describe('internal references', () => {
  it('use @v3 everywhere outside the changelog', () => {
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
    const stale = files.filter((file) => /fbrissi\/github-actions[^\s@'"`)]*@v2(?![.\d])/.test(readFileSync(file, 'utf8')));
    assert.deepEqual(stale, []);
  });
});
