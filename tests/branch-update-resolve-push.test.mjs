// resolve-push publishes the agent's merge commit without ever running git inside the agent's `.git`, where the agent
// can plant config (core.fsmonitor, hooks) that would run with the App token in the environment.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'actions', 'branch-update', 'resolve-push.sh');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'resolve-push-'));
  const remote = join(dir, 'remote.git');
  const work = join(dir, 'work');
  git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  git(dir, 'clone', '-q', remote, work);
  writeFileSync(join(work, 'a.txt'), 'base\n');
  git(work, 'add', '.');
  git(work, 'commit', '-qm', 'base');
  git(work, 'push', '-q', 'origin', 'HEAD:main');
  git(work, 'checkout', '-qb', 'source');
  writeFileSync(join(work, 'b.txt'), 'source\n');
  git(work, 'add', '.');
  git(work, 'commit', '-qm', 'source');
  const sourceSha = git(work, 'rev-parse', 'HEAD');
  git(work, 'checkout', '-q', 'main');
  writeFileSync(join(work, 'c.txt'), 'target\n');
  git(work, 'add', '.');
  git(work, 'commit', '-qm', 'target');
  const targetSha = git(work, 'rev-parse', 'HEAD');
  git(work, 'push', '-q', 'origin', 'HEAD:main');
  git(work, 'merge', '-q', '--no-ff', '-m', 'merge', sourceSha);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(bin, 'gh'), 0o755);
  return { dir, remote, work, bin, sourceSha, targetSha };
}

function run(ctx, extra = {}) {
  const out = join(ctx.dir, 'output');
  const result = spawnSync('bash', [script], {
    cwd: ctx.work,
    encoding: 'utf8',
    env: {
      PATH: `${ctx.bin}:${process.env.PATH}`,
      HOME: ctx.dir,
      GH_TOKEN: 'secret-token-value',
      GITHUB_REPOSITORY: 'acme/app',
      PUSH_URL: ctx.remote,
      SOURCE: 'source',
      TARGET: 'main',
      SOURCE_SHA: ctx.sourceSha,
      TARGET_SHA: ctx.targetSha,
      HUMAN: 'false',
      RISK: '1',
      GITHUB_OUTPUT: out,
      ...extra
    }
  });
  const output = existsSync(out) ? readFileSync(out, 'utf8') : '';
  return { ...result, output };
}

describe('resolve-push', () => {
  it('pushes the merge commit of the agent from a fresh repository', () => {
    const ctx = setup();
    const result = run(ctx);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.output, /result=resolved/);
    assert.equal(git(ctx.remote, 'rev-parse', 'main'), git(ctx.work, 'rev-parse', 'HEAD'));
  });

  it('never runs a command planted in the agent\'s git config or hooks', () => {
    const ctx = setup();
    const marker = join(ctx.dir, 'ran');
    const planted = `touch ${marker}`;
    git(ctx.work, 'config', 'core.fsmonitor', planted);
    git(ctx.work, 'config', 'core.hooksPath', join(ctx.dir, 'hooks'));
    git(ctx.work, 'config', 'uploadpack.packObjectsHook', planted);
    git(ctx.work, 'config', 'alias.status', `!${planted}`);
    mkdirSync(join(ctx.dir, 'hooks'));
    for (const hook of ['pre-push', 'reference-transaction']) {
      writeFileSync(join(ctx.dir, 'hooks', hook), `#!/bin/sh\n${planted}\n`);
      chmodSync(join(ctx.dir, 'hooks', hook), 0o755);
    }
    const hooks = join(ctx.work, '.git', 'hooks');
    writeFileSync(join(hooks, 'pre-push'), `#!/bin/sh\n${planted}\n`);
    chmodSync(join(hooks, 'pre-push'), 0o755);
    const result = run(ctx);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.output, /result=resolved/);
    assert.equal(existsSync(marker), false, 'a planted command ran');
  });

  it('refuses a HEAD that is not exactly the merge of target and source', () => {
    const ctx = setup();
    const result = run(ctx, { TARGET_SHA: ctx.sourceSha });
    assert.match(result.output, /result=failed/);
    assert.equal(git(ctx.remote, 'rev-parse', 'main'), ctx.targetSha);
  });

  it('refuses a conflict marker left in a conflicted file', () => {
    const ctx = setup();
    writeFileSync(join(ctx.work, 'a.txt'), '<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> source\n');
    git(ctx.work, 'add', '.');
    git(ctx.work, 'commit', '-q', '--amend', '--no-edit');
    const merged = git(ctx.work, 'rev-parse', 'HEAD');
    assert.notEqual(merged, '');
    const result = run(ctx, { CONFLICTS: 'a.txt' });
    assert.match(result.output, /result=failed/);
  });
});
