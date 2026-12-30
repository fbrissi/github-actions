// Runs the inline scripts of code-review.yml that install the dependencies and tell the agent which sources it can read.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const text = readFileSync(join(root, '.github/workflows/code-review.yml'), 'utf8');
const review = text.slice(text.indexOf('\n  review:\n'), text.indexOf('\n  previous-review:\n'));
const steps = review.split(/\n {6}- /).slice(1);
const step = (name) => steps.find((item) => item.startsWith(`name: ${name}\n`));
const script = (name) => step(name).split('\n        run: |\n')[1].replace(/^ {10}/gm, '');
const hasTimeout = spawnSync('timeout', ['--version']).status === 0;

const base = mkdtempSync(join(tmpdir(), 'review-deps-'));
after(() => rmSync(base, { recursive: true, force: true }));

function run(name, env) {
  const dir = mkdtempSync(join(base, 'run-'));
  const file = (key) => join(dir, key);
  const files = ['GITHUB_ENV', 'GITHUB_PATH', 'GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY'];
  for (const key of files) writeFileSync(file(key), '');
  const result = spawnSync('bash', ['-e', '-c', script(name)], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, HOME: dir, INSTALL_RETRY_DELAY: '0', INSTALL_TIMEOUT_MINUTES: '0', ...Object.fromEntries(files.map((key) => [key, file(key)])), ...env }
  });
  return { dir, status: result.status, out: result.stdout, err: result.stderr, read: (key) => readFileSync(file(key), 'utf8') };
}

const install = (env) => run('Install dependencies', { INSTALL_POLICY: 'optional', FROM_FORK: 'false', ...env });
const report = (env) => run('Report dependency sources', { INSTRUCTIONS: '', SOURCE_PATHS: '', STATUS: 'installed', ...env });

describe('code-review dependency install', () => {
  it('keeps the review going after a failed install only with the optional policy', () => {
    const optional = install({ INSTALL_COMMAND: 'echo x >> runs; exit 7' });
    assert.equal(optional.status, 0, optional.err);
    assert.equal(optional.read('GITHUB_OUTPUT'), 'status=failed\n');
    assert.equal(readFileSync(join(optional.dir, 'runs'), 'utf8'), 'x\nx\nx\n');
    assert.equal(install({ INSTALL_POLICY: 'required', INSTALL_COMMAND: 'exit 7' }).status, 1);
    assert.match(text, /\n {6}install-policy:\n(?: {8}.*\n)*? {8}default: required\n/);
  });

  it('drops what the command writes for later steps with the optional policy, and keeps it with required', () => {
    const command = 'echo BASH_ENV=/tmp/x >> "$GITHUB_ENV"; echo /tmp/bin >> "$GITHUB_PATH"; echo status=forged >> "$GITHUB_OUTPUT"';
    const optional = install({ INSTALL_COMMAND: command });
    assert.deepEqual(['GITHUB_ENV', 'GITHUB_PATH', 'GITHUB_OUTPUT'].map(optional.read), ['', '', 'status=installed\n']);
    const required = install({ INSTALL_POLICY: 'required', INSTALL_COMMAND: command });
    assert.equal(required.status, 0);
    assert.deepEqual(['GITHUB_ENV', 'GITHUB_PATH'].map(required.read), ['BASH_ENV=/tmp/x\n', '/tmp/bin\n']);
  });

  it('never runs the install of a fork with the optional policy, and warns with required', () => {
    const optional = install({ FROM_FORK: 'true', INSTALL_COMMAND: 'touch ran' });
    assert.equal(optional.status, 0);
    assert.equal(existsSync(join(optional.dir, 'ran')), false);
    assert.equal(optional.read('GITHUB_OUTPUT'), 'status=fork\n');
    const required = install({ INSTALL_POLICY: 'required', FROM_FORK: 'true', INSTALL_COMMAND: 'touch ran' });
    assert.equal(existsSync(join(required.dir, 'ran')), true);
    assert.match(required.out, /::warning::The pull request comes from a fork/);
  });

  it('hides the OIDC token request variables from the command', () => {
    const result = install({ ACTIONS_ID_TOKEN_REQUEST_URL: 'u', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 't', INSTALL_COMMAND: 'env > seen' });
    assert.doesNotMatch(readFileSync(join(result.dir, 'seen'), 'utf8'), /ACTIONS_ID_TOKEN/);
  });

  it('stops a hanging install at the time limit', { skip: !hasTimeout && 'needs GNU timeout' }, () => {
    // SECONDS starts at the exported value, so two seconds of the minute are left.
    const result = install({ SECONDS: '58', INSTALL_TIMEOUT_MINUTES: '1', INSTALL_COMMAND: 'sleep 30' });
    assert.equal(result.status, 0, result.err);
    assert.match(result.out, /ran out of its 1 minutes/);
    assert.equal(result.read('GITHUB_OUTPUT'), 'status=failed\n');
  });

  it('loads the App key and token only after the install, and never caches a failed install', () => {
    const position = steps.indexOf(step('Install dependencies'));
    const early = steps.slice(0, position + 1);
    assert.ok(position > 0);
    assert.deepEqual(early.filter((item) => /aws-secrets@|create-github-app-token@|private-key:/.test(item)), []);
    assert.ok(steps.indexOf(step('Generate GitHub App token')) > position);
    assert.match(step('Save dependency cache'), /\(inputs\.install-policy != 'optional' \|\| steps\.install\.outputs\.status == 'installed'\)/);
  });
});

describe('code-review dependency report', () => {
  it('tells the agent which sources exist, after the caller instructions', () => {
    const home = mkdtempSync(join(base, 'home-'));
    mkdirSync(join(home, 'deps/pkg'), { recursive: true });
    mkdirSync(join(home, 'empty'));
    const result = report({ HOME: home, INSTRUCTIONS: 'Focus on billing.', SOURCE_PATHS: '  ~/deps\n\n~/empty\nvendor\n' });
    assert.equal(result.status, 0, result.err);
    const output = result.read('GITHUB_OUTPUT');
    assert.match(output, /^instructions<<(INSTRUCTIONS_[0-9a-f]{32})\nFocus on billing\.\n\nThe project dependencies were installed\. /);
    assert.ok(output.includes('Dependency sources to read: `~/deps`. Unavailable dependency sources: `~/empty`, `vendor`.'));
    assert.match(result.out, /::warning::/);
    assert.match(result.read('GITHUB_STEP_SUMMARY'), /### Dependency sources/);
    assert.match(step('Run AI review'), /instructions: \$\{\{ steps\.dependencies\.outputs\.instructions \|\| inputs\.instructions \}\}/);
  });

  it('reports a failed, skipped, or missing install as unavailable sources', () => {
    for (const [status, reason] of [['failed', /install failed/], ['fork', /comes from a fork/], ['none', /No dependency install is configured/]]) {
      const result = report({ STATUS: status });
      assert.equal(result.status, 0, result.err);
      assert.match(result.read('GITHUB_OUTPUT'), reason);
      assert.match(result.read('GITHUB_OUTPUT'), /Unavailable: the source of every dependency/);
      assert.match(result.out, reason);
    }
  });

  it('does not warn when every source is there, and stays off by default', () => {
    for (const status of ['installed', 'cached']) assert.doesNotMatch(report({ STATUS: status }).out, /::warning::/);
    assert.match(step('Report dependency sources'), /if: \$\{\{ inputs\.install-policy == 'optional' \|\| inputs\.dependency-source-paths != '' \}\}/);
  });
});
