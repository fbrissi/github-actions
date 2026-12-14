// Every reusable workflow that takes secrets can read them from AWS Secrets Manager instead: it declares the
// aws-role-to-assume, aws-region, and secrets-id inputs, every secret falls back to the variable the aws-secrets action
// exports, and each key is in the job environment exactly for the steps that use it, as a GitHub secret would be.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, '.github', 'workflows');
const COND = "inputs.aws-role-to-assume != '' && inputs.secrets-id != ''";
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

      for (const job of jobs(text)) {
        const secrets = [...new Set([...job.text.matchAll(/(?<![\w.])secrets\.([A-Z0-9_]+)/g)].map((match) => match[1]))].filter((key) => !UNTOUCHED.has(key));
        if (!secrets.length) continue;

        if (!/\n {4}steps:\n/.test(job.text)) {
          it(`${job.name} passes the AWS inputs and id-token on to the called workflow`, () => {
            assert.match(job.text, /\n {6}id-token: write\n/);
            for (const input of ['aws-role-to-assume', 'aws-region', 'secrets-id', 'secrets-map']) assert.match(job.text, new RegExp(`\\n {6}${input}: \\$\\{\\{ inputs\\.${input} \\}\\}\\n`));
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
            assert.ok(step.includes(`${COND} }}`), `runs only with both inputs: ${step.split('\n')[1]}`);
            assert.match(step, /\n {10}map: \$\{\{ inputs\.secrets-map \}\}\n/, `passes the shared map: ${step.split('\n')[1]}`);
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
