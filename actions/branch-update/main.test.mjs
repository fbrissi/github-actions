import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { apply, branches, decide, envName, inspect, main, runGit } from './main.mjs';

let root;
let work;
let cwd;

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (file, content, message) => {
  writeFileSync(join(work, file), content);
  git(work, 'add', file);
  git(work, 'commit', '-q', '-m', message);
};
const push = (...refs) => git(work, 'push', '-q', 'origin', ...refs);
const inspectIn = (ctx) => {
  process.chdir(join(root, 'checkout'));
  git(join(root, 'checkout'), 'fetch', '-q', 'origin');
  return inspect({ repo: 'o/r', temp: root, ...ctx });
};

beforeEach(() => {
  cwd = process.cwd();
  root = mkdtempSync(join(tmpdir(), 'branch-update-'));
  work = join(root, 'work');
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(root, 'clone', '-q', join(root, 'origin.git'), 'work');
  git(work, 'config', 'user.email', 'test@example.com');
  git(work, 'config', 'user.name', 'Test');
  commit('a.txt', 'one\n', 'chore: start');
  push('main');
  git(work, 'checkout', '-q', '-b', 'release/x');
  push('release/x');
  git(work, 'checkout', '-q', 'main');
  git(root, 'clone', '-q', join(root, 'origin.git'), 'checkout');
});

afterEach(() => {
  process.chdir(cwd);
  rmSync(root, { recursive: true, force: true });
});

describe('branches', () => {
  it('defaults the source to main and rejects bad names and equal branches', () => {
    assert.deepEqual(branches({ source: '', target: 'release/x' }), { source: 'main', target: 'release/x' });
    assert.throws(() => branches({ source: 'main', target: '' }), /target branch is required/);
    assert.throws(() => branches({ source: 'main', target: 'main' }), /same branch/);
    assert.throws(() => branches({ source: 'main', target: 'a..b' }), /Invalid branch name/);
    assert.throws(() => branches({ source: 'main;rm', target: 'x' }), /Invalid branch name/);
  });
});

describe('inspect', () => {
  it('reports up-to-date when the target already contains the source', () => {
    const { outputs } = inspectIn({ source: 'main', target: 'release/x' });
    assert.equal(outputs.status, 'up-to-date');
    assert.equal(outputs.prompt, '');
  });

  it('reports fast-forward when the target has no commits of its own', () => {
    commit('b.txt', 'hotfix\n', 'fix: hotfix');
    push('main');
    const { outputs } = inspectIn({ source: 'main', target: 'release/x' });
    assert.equal(outputs.status, 'fast-forward');
    assert.equal(outputs['incoming-commits'], '1');
    assert.match(outputs.prompt, /fast-forwarded to `main`/);
    assert.match(outputs.prompt, /branch-update-result: safe/);
    assert.match(readFileSync(outputs['facts-file'], 'utf8'), /fix: hotfix/);
  });

  it('reports merge and the files both sides changed when they diverge without conflicts', () => {
    commit('b.txt', 'hotfix\n', 'fix: hotfix');
    push('main');
    git(work, 'checkout', '-q', 'release/x');
    commit('c.txt', 'feature\n', 'feat: feature');
    push('release/x');
    const { outputs } = inspectIn({ source: 'main', target: 'release/x' });
    assert.equal(outputs.status, 'merge');
    assert.equal(outputs.conflicts, '');
    const facts = readFileSync(outputs['facts-file'], 'utf8');
    assert.match(facts, /## Commits only on release\/x \(1\)\n\n- [0-9a-f]+ feat: feature/);
    assert.match(facts, /## Files changed on both sides \(0\)/);
  });

  it('reports conflict with the conflicting paths and builds no prompt', () => {
    commit('a.txt', 'main side\n', 'fix: main side');
    push('main');
    git(work, 'checkout', '-q', 'release/x');
    commit('a.txt', 'release side\n', 'feat: release side');
    push('release/x');
    const { outputs, summary } = inspectIn({ source: 'main', target: 'release/x' });
    assert.equal(outputs.status, 'conflict');
    assert.equal(outputs.conflicts, 'a.txt');
    assert.equal(outputs.prompt, '');
    assert.match(summary.join('\n'), /no agent runs/);
  });

  it('fails when a branch does not exist', () => {
    assert.throws(() => inspectIn({ source: 'main', target: 'release/missing' }), /git fetch/);
  });

  it('runGit returns the exit code instead of throwing', () => {
    process.chdir(join(root, 'checkout'));
    assert.equal(runGit(['merge-base', '--is-ancestor', 'HEAD', 'HEAD']).code, 0);
    assert.equal(runGit(['rev-parse', '--verify', 'nope^{commit}']).code, 128);
  });
});

describe('decide', () => {
  const output = (text) => {
    const file = join(root, 'out.txt');
    writeFileSync(file, text);
    return file;
  };

  it('reads the last verdict line and strips it from the report', () => {
    const { outputs } = decide({ temp: root, 'output-file': output('Checked the lock file.\nbranch-update-result: unsafe\n\nbranch-update-result: safe\n') });
    assert.equal(outputs.decision, 'safe');
    assert.equal(outputs.reason, 'Checked the lock file.');
  });

  it('is undecided without a verdict line or output file', () => {
    assert.equal(decide({ temp: root, 'output-file': output('I think it is fine.') }).outputs.decision, 'undecided');
    assert.equal(decide({ temp: root, 'output-file': join(root, 'missing') }).outputs.decision, 'undecided');
  });
});

describe('apply', () => {
  const SOURCE = 'a'.repeat(40);
  const TARGET = 'b'.repeat(40);
  const fakeApi = ({ heads = {}, pulls = [], fail = {} } = {}) => {
    const calls = [];
    return {
      calls,
      async request(method, path, body) {
        calls.push({ method, path, body });
        const key = `${method} ${path.split('?')[0]}`;
        if (fail[key]) {
          const error = new Error('refused');
          error.status = fail[key];
          error.data = { message: `refused ${fail[key]}` };
          throw error;
        }
        const ref = /^GET \/repos\/o\/r\/git\/ref\/heads\/(.+)$/.exec(key);
        if (ref) return { data: { object: { sha: heads[ref[1]] } } };
        if (key === 'GET /repos/o/r/pulls') return { data: pulls };
        if (key === 'POST /repos/o/r/merges') return { status: 201, data: { sha: 'c'.repeat(40) } };
        return { data: {} };
      }
    };
  };
  const ctx = (overrides = {}) => ({
    repo: 'o/r', actor: 'filipe', mention: '', runUrl: 'https://run', source: 'main', target: 'release/x',
    'source-sha': SOURCE, 'target-sha': TARGET, conflicts: '', 'dry-run': 'false', decision: 'safe', reason: 'Looks fine.', status: 'fast-forward', ...overrides
  });
  const heads = { main: SOURCE, 'release/x': TARGET };
  const writes = (api) => api.calls.filter((call) => call.method !== 'GET');

  it('fast-forwards without force after a safe verdict when nothing moved', async () => {
    const api = fakeApi({ heads });
    const result = await apply(ctx(), api);
    assert.equal(result.outputs.result, 'fast-forwarded');
    assert.equal(result.failed, '');
    assert.deepEqual(writes(api), [{ method: 'PATCH', path: '/repos/o/r/git/refs/heads/release/x', body: { sha: SOURCE, force: false } }]);
  });

  it('merges the inspected source SHA with a merge commit', async () => {
    const api = fakeApi({ heads });
    const result = await apply(ctx({ status: 'merge' }), api);
    assert.equal(result.outputs.result, 'merged');
    assert.deepEqual(writes(api)[0].body, { base: 'release/x', head: SOURCE, commit_message: 'chore: merge main into release/x' });
  });

  for (const [name, overrides, expected] of [
    ['an unsafe verdict', { decision: 'unsafe' }, 'unsafe'],
    ['no verdict', { decision: 'undecided' }, 'undecided'],
    ['a conflict', { status: 'conflict', conflicts: 'a.txt', decision: '' }, 'conflict']
  ]) {
    it(`never updates the target on ${name} and fails`, async () => {
      const api = fakeApi({ heads });
      const result = await apply(ctx(overrides), api);
      assert.equal(result.outputs.result, expected);
      assert.ok(result.failed);
      assert.deepEqual(writes(api), []);
    });
  }

  it('refuses a branch that moved since the inspection', async () => {
    const api = fakeApi({ heads: { ...heads, 'release/x': 'd'.repeat(40) } });
    const result = await apply(ctx(), api);
    assert.equal(result.outputs.result, 'stale');
    assert.deepEqual(writes(api), []);
  });

  it('only reports in a dry run', async () => {
    const api = fakeApi({ heads });
    const result = await apply(ctx({ 'dry-run': 'true' }), api);
    assert.equal(result.outputs.result, 'dry-run');
    assert.equal(result.failed, '');
    assert.deepEqual(writes(api), []);
  });

  it('reports blocked when GitHub refuses the update, and conflict when the merge API conflicts', async () => {
    const blocked = await apply(ctx(), fakeApi({ heads, fail: { 'PATCH /repos/o/r/git/refs/heads/release/x': 422 } }));
    assert.equal(blocked.outputs.result, 'blocked');
    assert.match(blocked.failed, /refused 422/);
    const conflict = await apply(ctx({ status: 'merge' }), fakeApi({ heads, fail: { 'POST /repos/o/r/merges': 409 } }));
    assert.equal(conflict.outputs.result, 'conflict');
  });

  it('comments on open pull requests whose head is the target, mentioning people only on failure', async () => {
    const pulls = [{ number: 148 }];
    const ok = fakeApi({ heads, pulls });
    await apply(ctx(), ok);
    const comment = writes(ok).find((call) => call.path === '/repos/o/r/issues/148/comments').body.body;
    assert.match(comment, /<!-- branch-update source=main target=release\/x -->/);
    assert.doesNotMatch(comment, /@filipe/);
    assert.match(comment, /Looks fine\./);
    const unsafe = fakeApi({ heads, pulls });
    await apply(ctx({ decision: 'unsafe', mention: 'other dependabot[bot]' }), unsafe);
    const body = writes(unsafe).find((call) => call.path.endsWith('/comments')).body.body;
    assert.match(body, /^@filipe @other /m);
    assert.doesNotMatch(body, /dependabot/);
  });

  it('keeps the result when commenting on the pull requests fails after the update', async () => {
    const api = fakeApi({ heads, pulls: [{ number: 148 }], fail: { 'POST /repos/o/r/issues/148/comments': 403 } });
    const result = await apply(ctx(), api);
    assert.equal(result.outputs.result, 'fast-forwarded');
    assert.equal(result.failed, '');
    assert.match(result.warnings[0], /Could not comment the result on the pull requests of release\/x/);
    const listing = await apply(ctx(), fakeApi({ heads, fail: { 'GET /repos/o/r/pulls': 502 } }));
    assert.equal(listing.outputs.result, 'fast-forwarded');
    assert.equal(listing.warnings.length, 1);
  });

  it('does not comment when the target is already up to date', async () => {
    const api = fakeApi({ heads, pulls: [{ number: 148 }] });
    const result = await apply(ctx({ status: 'up-to-date', decision: '' }), api);
    assert.equal(result.outputs.result, 'up-to-date');
    assert.deepEqual(writes(api), []);
  });
});

describe('main', () => {
  it('writes multi-line outputs with a delimiter and fails the step on a failed result', async () => {
    const outputFile = join(root, 'github-output');
    const harness = join(root, 'harness.txt');
    writeFileSync(harness, 'line one\nline two\nbranch-update-result: unsafe\n');
    const env = { GITHUB_OUTPUT: outputFile, RUNNER_TEMP: root, [envName('command')]: 'decide', [envName('output-file')]: harness };
    await main(env, {});
    const written = readFileSync(outputFile, 'utf8');
    assert.match(written, /^decision=unsafe$/m);
    assert.match(written, /^reason<<(EOF_[0-9a-f]+)\nline one\nline two\n\1$/m);

    const apiEnv = { RUNNER_TEMP: root, GITHUB_REPOSITORY: 'o/r', [envName('command')]: 'apply', [envName('target')]: 'release/x', [envName('status')]: 'conflict', [envName('source-sha')]: 'a'.repeat(40), [envName('target-sha')]: 'b'.repeat(40) };
    await assert.rejects(main(apiEnv, { request: async () => ({ data: [] }) }), /branches conflict/);
    await assert.rejects(main({ [envName('command')]: 'nope' }, {}), /Unsupported command/);
  });
});
