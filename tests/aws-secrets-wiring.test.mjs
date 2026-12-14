// Every reusable workflow that takes secrets can read them from AWS Secrets Manager instead: it declares the
// aws-role-to-assume, aws-region, and secrets-id inputs, each job that reads a secret loads exactly its keys with the
// aws-secrets action first (and so requests id-token: write), and every secret falls back to the exported variable.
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
      });

      for (const job of jobs(text)) {
        const secrets = [...new Set([...job.text.matchAll(/(?<![\w.])secrets\.([A-Z0-9_]+)/g)].map((match) => match[1]))].filter((key) => !UNTOUCHED.has(key));
        if (!secrets.length) continue;

        if (!/\n {4}steps:\n/.test(job.text)) {
          it(`${job.name} passes the AWS inputs and id-token on to the called workflow`, () => {
            assert.match(job.text, /\n {6}id-token: write\n/);
            for (const input of ['aws-role-to-assume', 'aws-region', 'secrets-id']) assert.match(job.text, new RegExp(`\\n {6}${input}: \\$\\{\\{ inputs\\.${input} \\}\\}\\n`));
          });
          continue;
        }

        it(`${job.name} loads its keys from AWS first, with id-token: write`, () => {
          assert.match(job.text, /\n {4}permissions:\n(?: {6}.*\n)*? {6}id-token: write\n/);
          const first = job.text.slice(job.text.indexOf('\n    steps:\n') + 12).split(/\n {6}- /)[0];
          assert.match(first, /name: Load secrets from AWS/);
          assert.ok(first.includes(`if: \${{ ${COND} }}`), 'runs only with both inputs');
          assert.match(first, /uses: fbrissi\/github-actions\/actions\/aws-secrets@v3/);
          const loaded = new Set([...job.text.matchAll(/keys: (?:>-\n\s+)?(.+)/g)].flatMap((match) => match[1].match(/[A-Z][A-Z0-9_]+/g)));
          assert.deepEqual(secrets.filter((key) => !loaded.has(key)), [], 'every secret the job reads is loaded');
          assert.deepEqual([...loaded].filter((key) => !secrets.includes(key)), [], 'no key the job does not read');
        });

        it(`${job.name} falls back to the exported variable for every secret`, () => {
          for (const match of job.text.matchAll(/(?<![\w.])secrets\.([A-Z0-9_]+)(.{0,60})/g)) {
            if (UNTOUCHED.has(match[1])) continue;
            assert.ok(match[2].startsWith(` || env.${match[1]}`), `${match[0]}`);
          }
        });

        it(`${job.name} clears App private keys right after the token, and before any agent or publisher`, () => {
          const keys = secrets.filter((secret) => secret.endsWith('_PRIVATE_KEY'));
          for (const key of keys) {
            const lastUse = job.text.lastIndexOf(`env.${key}`);
            const cleared = job.text.indexOf(`echo '${key}=' >> "$GITHUB_ENV"`, lastUse);
            assert.ok(cleared > lastUse, `${key} cleared after its last use`);
            assert.equal((job.text.slice(lastUse, cleared).match(/\n {6}- /g) ?? []).length, 1, `${key} cleared in the next step`);
          }
          const live = new Set();
          for (const step of job.text.split(/\n {6}- /).slice(1)) {
            if (step.includes('actions/aws-secrets@')) {
              for (const key of keys) if (step.includes(key)) live.add(key);
            } else if (/>> "\$GITHUB_ENV"/.test(step)) {
              for (const match of step.matchAll(/echo '([A-Z0-9_]+)=' >>/g)) live.delete(match[1]);
            } else if (/actions\/(ai-harness|ai-task|runtime-env)@|command: publish\n/.test(step)) {
              assert.deepEqual([...live], [], `no App key in the environment of: ${step.split('\n')[0]}`);
            }
          }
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
