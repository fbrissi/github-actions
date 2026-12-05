import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { apply, branches, buildResolvePrompt, command, decide, envName, handoff, inspect, isRuleRefusal, main, parseBranchUpdateCommand, plan, protectedReason, resolveDecide, resolvePrompt, responsible, runGit, suggest } from './main.mjs';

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

  it('refuses protected and default-branch targets before fetching anything', () => {
    for (const [target, extra, pattern] of [
      ['develop', {}, /`develop` is in protected-targets \(main develop\)/],
      ['main', { source: 'release/x' }, /`main` is in protected-targets/],
      ['release/x', { 'protected-targets': 'release/x' }, /`release\/x` is in protected-targets \(release\/x\)/]
    ]) {
      const calls = [];
      assert.throws(() => inspect({ repo: 'o/r', temp: root, source: 'main', target, ...extra }, (args) => { calls.push(args); return { code: 0, stdout: '' }; }), pattern);
      assert.deepEqual(calls, []);
    }
    const calls = [];
    const git = (args) => { calls.push(args); return { code: 0, stdout: 'ref: refs/heads/trunk\tHEAD\n' }; };
    assert.throws(() => inspect({ repo: 'o/r', temp: root, source: 'main', target: 'trunk', 'protected-targets': '' }, git), /`trunk` is the repository's default branch/);
    assert.deepEqual(calls, [['ls-remote', '--symref', 'origin', 'HEAD']]);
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
  const RULE = 'Repository rule violations found\n\nChanges must be made through a pull request.';
  // `fail` maps `<METHOD> <path>` to a status, or to `[status, message]`.
  const fakeApi = ({ heads = {}, pulls = [], fail = {}, defaultBranch = 'main' } = {}) => {
    const calls = [];
    return {
      calls,
      async request(method, path, body) {
        calls.push({ method, path, body });
        const key = `${method} ${path.split('?')[0]}`;
        if (fail[key]) {
          const [status, message = `refused ${fail[key]}`] = [fail[key]].flat();
          const error = new Error('refused');
          error.status = status;
          error.data = { message };
          throw error;
        }
        if (key === 'GET /repos/o/r') return { data: { default_branch: defaultBranch } };
        const ref = /^GET \/repos\/o\/r\/git\/ref\/heads\/(.+)$/.exec(key);
        if (ref) return { data: { object: { sha: heads[ref[1]] } } };
        if (key === 'GET /repos/o/r/pulls') return { data: typeof pulls === 'function' ? pulls(new URL(path, 'https://api').searchParams) : pulls };
        if (key === 'POST /repos/o/r/pulls') return { status: 201, data: { number: 210, html_url: 'https://github.com/o/r/pull/210' } };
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

  describe('when a repository rule requires a pull request', () => {
    const targetPulls = (params) => (params.get('base') ? [] : [{ number: 148 }]);

    it('opens a pull request from the source branch itself with the report, the SHAs, and the mentions', async () => {
      for (const [status, failing] of [['fast-forward', 'PATCH /repos/o/r/git/refs/heads/release/x'], ['merge', 'POST /repos/o/r/merges']]) {
        const api = fakeApi({ heads, pulls: targetPulls, fail: { [failing]: [422, RULE] } });
        const result = await apply(ctx({ status, mention: 'other dependabot[bot]' }), api);
        assert.equal(result.outputs.result, 'pull-request');
        assert.equal(result.outputs['pull-request-url'], 'https://github.com/o/r/pull/210');
        assert.equal(result.failed, '');
        assert.match(result.summary[1], /Opened pull request #210/);
        const lookup = api.calls.find((call) => call.method === 'GET' && call.path.startsWith('/repos/o/r/pulls?') && call.path.includes('base='));
        assert.match(lookup.path, /state=open&head=o%3Amain&base=release%2Fx/);
        const create = writes(api).find((call) => call.path === '/repos/o/r/pulls');
        assert.deepEqual([create.body.head, create.body.base, create.body.title], ['main', 'release/x', 'chore: merge main into release/x']);
        assert.match(create.body.body, /^<!-- branch-update-pull-request source=main target=release\/x -->/);
        assert.match(create.body.body, /^@filipe @other Branch Update could not update `release\/x` directly: GitHub answered 422: Repository rule violations/m);
        assert.match(create.body.body, new RegExp(`\`main\` at ${SOURCE}, \`release/x\` at ${TARGET}`));
        assert.match(create.body.body, /Looks fine\./);
        assert.match(create.body.body, /merge commit \(not squash or rebase\)/);
        assert.doesNotMatch(create.body.body, /dependabot/);
        assert.ok(!writes(api).some((call) => call.method === 'POST' && call.path.includes('/git/refs')));
        const comment = writes(api).find((call) => call.path === '/repos/o/r/issues/148/comments').body.body;
        assert.match(comment, /^@filipe @other `main`/m);
        assert.match(comment, /a repository rule requires a pull request/);
      }
    });

    it('reuses an open pull request with the same head and base', async () => {
      const api = fakeApi({ heads, pulls: (params) => (params.get('base') ? [{ number: 77, html_url: 'https://github.com/o/r/pull/77' }] : []), fail: { 'PATCH /repos/o/r/git/refs/heads/release/x': [403, 'Protected branch update failed for refs/heads/release/x.'] } });
      const result = await apply(ctx(), api);
      assert.equal(result.outputs.result, 'pull-request');
      assert.equal(result.outputs['pull-request-url'], 'https://github.com/o/r/pull/77');
      assert.match(result.summary[1], /Reused the open pull request #77/);
      assert.ok(!writes(api).some((call) => call.path === '/repos/o/r/pulls'));
    });

    it('stays blocked when GitHub refuses to open the pull request', async () => {
      const api = fakeApi({ heads, pulls: [], fail: { 'PATCH /repos/o/r/git/refs/heads/release/x': [422, RULE], 'POST /repos/o/r/pulls': [403, 'Resource not accessible by integration'] } });
      const result = await apply(ctx(), api);
      assert.equal(result.outputs.result, 'blocked');
      assert.equal(result.outputs['pull-request-url'], '');
      assert.match(result.failed, /GitHub also refused to open a pull request \(403: Resource not accessible by integration\)/);
    });

    it('keeps other refusals blocked without opening a pull request', async () => {
      for (const [status, message] of [[422, 'Update is not a fast forward'], [403, 'Resource not accessible by integration']]) {
        const api = fakeApi({ heads, fail: { 'PATCH /repos/o/r/git/refs/heads/release/x': [status, message] } });
        const result = await apply(ctx(), api);
        assert.equal(result.outputs.result, 'blocked');
        assert.ok(!api.calls.some((call) => call.path.startsWith('/repos/o/r/pulls?') && call.path.includes('base=')));
        assert.ok(!writes(api).some((call) => call.path === '/repos/o/r/pulls'));
      }
      assert.equal(isRuleRefusal({ status: 409, message: 'Merge conflict' }), false);
      assert.equal(isRuleRefusal({ status: 409, message: 'Repository rule violations found' }), true);
      assert.equal(isRuleRefusal({ status: 422, message: 'Changes must be made through a pull request.' }), true);
    });

    it('opens a pull request when the merges API answers 409 for a repository rule, and keeps a real 409 a conflict', async () => {
      const ruled = fakeApi({ heads, pulls: targetPulls, fail: { 'POST /repos/o/r/merges': [409, 'Repository rule violations found\n\nChanges must be made through a pull request.\n\n'] } });
      const result = await apply(ctx({ status: 'merge' }), ruled);
      assert.equal(result.outputs.result, 'pull-request');
      assert.equal(result.failed, '');
      assert.ok(writes(ruled).some((call) => call.path === '/repos/o/r/pulls'));
      const conflict = await apply(ctx({ status: 'merge' }), fakeApi({ heads, fail: { 'POST /repos/o/r/merges': [409, 'Merge conflict'] } }));
      assert.equal(conflict.outputs.result, 'conflict');
    });
  });

  it('refuses protected and default-branch targets before any write', async () => {
    for (const [overrides, defaultBranch, pattern] of [
      [{ target: 'develop' }, 'main', /`develop` is in protected-targets/],
      [{ target: 'main', source: 'release/x' }, 'main', /`main` is in protected-targets/],
      [{ target: 'release/x', 'protected-targets': 'release/x hotfix/y' }, 'main', /`release\/x` is in protected-targets \(release\/x hotfix\/y\)/],
      [{ target: 'trunk', 'protected-targets': '' }, 'trunk', /`trunk` is the repository's default branch/]
    ]) {
      const api = fakeApi({ heads: { main: SOURCE, develop: TARGET, 'release/x': TARGET, trunk: TARGET }, defaultBranch });
      await assert.rejects(apply(ctx(overrides), api), pattern);
      assert.deepEqual(writes(api), []);
    }
    assert.equal(protectedReason({ 'protected-targets': '' }, 'develop', 'main'), '');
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

describe('plan, suggest, and command', () => {
  const SHA = { main: '1'.repeat(40), 'release/x': '2'.repeat(40), 'feature/y': '3'.repeat(40) };
  const pullRequest = (overrides = {}) => ({
    number: 7, state: 'open', body: 'Implements #3.\n\nRequested by @owner', user: { login: 'agent[bot]', type: 'Bot' },
    requested_reviewers: [{ login: 'reviewer', type: 'User' }, { login: 'copilot[bot]', type: 'Bot' }],
    head: { ref: 'feature/y', sha: SHA['feature/y'], repo: { full_name: 'o/r' } },
    base: { ref: 'release/x', sha: SHA['release/x'], repo: { full_name: 'o/r', default_branch: 'main' } },
    ...overrides
  });
  // `missing` maps `<from>...<to>` (branch names) to the commits `to` has that `from` lacks.
  const fakeApi = ({ pr = pullRequest(), missing = {}, comments = [], role = 'write', fail = {} } = {}) => {
    const calls = [];
    const shaName = Object.fromEntries(Object.entries(SHA).map(([name, sha]) => [sha, name]));
    return {
      calls,
      async request(method, path, body) {
        calls.push({ method, path, body });
        const key = `${method} ${path.split('?')[0]}`;
        if (fail[key]) {
          const error = new Error(`refused ${fail[key]}`);
          error.status = fail[key];
          throw error;
        }
        if (/^GET \/repos\/o\/r\/pulls\/\d+$/.test(key)) return { data: typeof pr === 'function' ? pr(path) : pr };
        const ref = /^GET \/repos\/o\/r\/git\/ref\/heads\/(.+)$/.exec(key);
        if (ref) return { data: { object: { sha: SHA[ref[1]] } } };
        const compare = /^GET \/repos\/o\/r\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/.exec(key);
        if (compare) return { data: { ahead_by: missing[`${shaName[compare[1]]}...${shaName[compare[2]]}`] ?? 0 } };
        if (/\/collaborators\/.+\/permission$/.test(key)) return { data: { permission: role === 'maintain' ? 'write' : role, role_name: role } };
        return { data: { id: 1 } };
      },
      async paginate(path) {
        calls.push({ method: 'PAGINATE', path });
        return comments;
      }
    };
  };
  const ctx = (overrides = {}) => ({ repo: 'o/r', mention: '', 'base-source': 'main', 'base-prefixes': 'release/', runUrl: 'https://run', ...overrides });
  const posts = (api) => api.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/comments'));

  describe('responsible', () => {
    it('mentions the requester, human reviewers, and extra logins, never bots, else the human author', () => {
      assert.deepEqual(responsible(pullRequest(), '@extra dependabot[bot]'), ['owner', 'reviewer', 'extra']);
      assert.deepEqual(responsible(pullRequest({ body: 'Requested by @agent[bot]', requested_reviewers: [], user: { login: 'author', type: 'User' } })), ['author']);
      assert.deepEqual(responsible(pullRequest({ body: '', requested_reviewers: [] })), []);
    });
  });

  describe('plan', () => {
    it('plans both steps when the release base is behind main, even if the head contains the base', async () => {
      const { outputs } = await plan(ctx({ 'pull-request': '7' }), fakeApi({ missing: { 'release/x...main': 2 } }));
      assert.equal(outputs.planned, 'true');
      assert.deepEqual([outputs['base-update'], outputs['base-source'], outputs['base-target'], outputs['base-behind']], ['true', 'main', 'release/x', '2']);
      assert.deepEqual([outputs['head-update'], outputs['head-source'], outputs['head-target'], outputs['head-behind']], ['true', 'release/x', 'feature/y', '0']);
      assert.deepEqual([outputs['source-sha'], outputs['base-sha'], outputs['head-sha']], [SHA.main, SHA['release/x'], SHA['feature/y']]);
      assert.equal(outputs.mentions, 'owner reviewer');
    });

    it('plans only the head step when only the head is behind its base', async () => {
      const { outputs } = await plan(ctx(), fakeApi({ missing: { 'feature/y...release/x': 3 } }), 7);
      assert.equal(outputs['base-update'], 'false');
      assert.equal(outputs['base-target'], '');
      assert.deepEqual([outputs['head-update'], outputs['head-behind']], ['true', '3']);
    });

    it('plans nothing when nothing is behind', async () => {
      const { outputs } = await plan(ctx(), fakeApi(), 7);
      assert.equal(outputs.planned, 'false');
      assert.equal(outputs.reason, '');
    });

    it('never updates the default branch and only bases that match the prefixes', async () => {
      const onMain = pullRequest({ base: { ref: 'main', sha: SHA.main, repo: { full_name: 'o/r', default_branch: 'main' } } });
      const api = fakeApi({ pr: onMain, missing: { 'feature/y...main': 1 } });
      const main = await plan(ctx(), api, 7);
      assert.equal(main.outputs['base-update'], 'false');
      assert.deepEqual([main.outputs['head-source'], main.outputs['head-target']], ['main', 'feature/y']);
      assert.equal(main.outputs['source-sha'], '');
      assert.equal(api.calls.filter((call) => call.path.includes('/compare/')).length, 1);

      const other = await plan(ctx({ 'base-prefixes': 'hotfix/' }), fakeApi({ missing: { 'release/x...main': 2 } }), 7);
      assert.equal(other.outputs.planned, 'false');
      assert.equal(other.outputs['source-sha'], '');

      const headIsDefault = pullRequest({ head: { ref: 'main', sha: SHA.main, repo: { full_name: 'o/r' } } });
      assert.match((await plan(ctx(), fakeApi({ pr: headIsDefault }), 7)).outputs.reason, /default branch/);
    });

    it('never plans a step into a protected target and shows why step 1 is skipped', async () => {
      const protectedBase = await plan(ctx({ 'protected-targets': 'release/x' }), fakeApi({ missing: { 'release/x...main': 2, 'feature/y...release/x': 1 } }), 7);
      assert.equal(protectedBase.outputs['base-update'], 'false');
      assert.equal(protectedBase.outputs['source-sha'], '');
      assert.match(protectedBase.outputs['base-skipped'], /step 1 \(`main` → `release\/x`\) is skipped because the base is protected: `release\/x` is in protected-targets/);
      assert.deepEqual([protectedBase.outputs['head-update'], protectedBase.outputs['head-target']], ['true', 'feature/y']);
      assert.match(protectedBase.summary.join('\n'), /Note: step 1/);

      const devHead = pullRequest({ head: { ref: 'develop', sha: SHA['feature/y'], repo: { full_name: 'o/r' } } });
      const head = await plan(ctx(), fakeApi({ pr: devHead, missing: { 'release/x...main': 2 } }), 7);
      assert.equal(head.outputs.planned, 'false');
      assert.match(head.outputs.reason, /head branch is protected: `develop` is in protected-targets/);

      const trunk = pullRequest({ base: { ref: 'release/x', sha: SHA['release/x'], repo: { full_name: 'o/r', default_branch: 'release/x' } } });
      const onDefault = await plan(ctx({ 'protected-targets': '' }), fakeApi({ pr: trunk, missing: { 'release/x...main': 2 } }), 7);
      assert.equal(onDefault.outputs['base-update'], 'false');
      assert.match(onDefault.outputs['base-skipped'], /`release\/x` is the repository's default branch/);
    });

    it('skips closed pull requests and heads in forks', async () => {
      assert.match((await plan(ctx(), fakeApi({ pr: pullRequest({ state: 'closed' }) }), 7)).outputs.reason, /not open/);
      const fork = pullRequest({ head: { ref: 'feature/y', sha: SHA['feature/y'], repo: { full_name: 'someone/r' } } });
      const result = await plan(ctx(), fakeApi({ pr: fork, missing: { 'feature/y...release/x': 3 } }), 7);
      assert.match(result.outputs.reason, /fork/);
      assert.equal(result.outputs.planned, 'false');
    });

    it('rejects an invalid pull request number', async () => {
      await assert.rejects(plan(ctx({ 'pull-request': 'x' }), fakeApi()), /Invalid pull request number/);
    });
  });

  describe('suggest', () => {
    const event = (run = {}) => ({ workflow_run: { name: 'Quality Checks', html_url: 'https://run/1', conclusion: 'failure', event: 'pull_request', pull_requests: [{ number: 7 }], ...run } });

    it('comments the plan once per state, mentioning the responsible people', async () => {
      const api = fakeApi({ missing: { 'release/x...main': 2, 'feature/y...release/x': 1 } });
      const result = await suggest(ctx({ event: event() }), api);
      assert.equal(result.outputs.suggested, '7');
      const body = posts(api)[0].body.body;
      assert.match(body, new RegExp(`^<!-- branch-update-suggest head=${SHA['feature/y']} base=${SHA['release/x']} source=${SHA.main} -->`));
      assert.match(body, /^@owner @reviewer \[Quality Checks\]\(https:\/\/run\/1\) failed/m);
      assert.doesNotMatch(body, /copilot|agent\[bot\]/);
      assert.match(body, /`release\/x` is 2 commits behind `main`/);
      assert.match(body, /`feature\/y` is 1 commit behind `release\/x`/);
      assert.match(body, /comments `\/branch-update`/);
      assert.match(body, /1\. `main` → `release\/x`\n2\. `release\/x` → `feature\/y`/);
      assert.match(body, /never forced/);
    });

    it('does not repeat a suggestion a bot already posted for the same state', async () => {
      const marker = `<!-- branch-update-suggest head=${SHA['feature/y']} base=${SHA['release/x']} source=${SHA.main} -->`;
      const api = fakeApi({ missing: { 'release/x...main': 2 }, comments: [{ user: { type: 'Bot' }, body: `${marker}\nold` }] });
      const result = await suggest(ctx({ event: event() }), api);
      assert.equal(result.outputs.suggested, '');
      assert.deepEqual(posts(api), []);
      const spoofed = fakeApi({ missing: { 'release/x...main': 2 }, comments: [{ user: { type: 'User' }, body: marker }] });
      assert.equal((await suggest(ctx({ event: event() }), spoofed)).outputs.suggested, '7');
    });

    for (const [name, run] of [['a successful run', { conclusion: 'success' }], ['a cancelled run', { conclusion: 'cancelled' }], ['a push run', { event: 'push' }], ['a run without pull requests', { pull_requests: [] }]]) {
      it(`ignores ${name}`, async () => {
        const api = fakeApi({ missing: { 'release/x...main': 2 } });
        const result = await suggest(ctx({ event: event(run) }), api);
        assert.equal(result.outputs.suggested, '');
        assert.deepEqual(api.calls, []);
      });
    }

    it('skips forks and pull requests with nothing behind, and keeps going when one fails', async () => {
      const fork = pullRequest({ head: { ref: 'feature/y', sha: SHA['feature/y'], repo: { full_name: 'someone/r' } } });
      const forkApi = fakeApi({ pr: fork, missing: { 'feature/y...release/x': 3 } });
      assert.equal((await suggest(ctx({ event: event() }), forkApi)).outputs.suggested, '');
      assert.deepEqual(posts(forkApi), []);
      const quiet = fakeApi();
      assert.equal((await suggest(ctx({ event: event() }), quiet)).outputs.suggested, '');
      assert.deepEqual(posts(quiet), []);

      const pr = (path) => (path.endsWith('/8') ? (() => { throw Object.assign(new Error('gone'), { status: 404 }); })() : pullRequest());
      const mixed = fakeApi({ pr, missing: { 'feature/y...release/x': 1 } });
      const result = await suggest(ctx({ event: event({ pull_requests: [{ number: 8 }, { number: 7 }] }) }), mixed);
      assert.equal(result.outputs.suggested, '7');
      assert.match(result.warnings[0], /#8: gone/);
    });

    it('reads the event from GITHUB_EVENT_PATH', async () => {
      const file = join(root, 'event.json');
      writeFileSync(file, JSON.stringify(event({ conclusion: 'success' })));
      const result = await suggest(ctx({ eventPath: file }), fakeApi());
      assert.match(result.summary[0], /concluded success/);
    });
  });

  describe('command', () => {
    const event = (body = '/branch-update', user = { login: 'filipe', type: 'User' }, issue = { number: 7, pull_request: {} }) => ({ action: 'created', comment: { id: 99, body, user }, issue });

    it('passes every line after the command on as instructions, even with CRLF, blank lines, and indentation', () => {
      const body = '/branch-update\r\nKeep both sides of ApiComposition.ts.\r\n\r\n  - renumber the migration\r\nand rerun the tests\r\n';
      assert.deepEqual(parseBranchUpdateCommand(body), { instructions: 'Keep both sides of ApiComposition.ts.\n\n  - renumber the migration\nand rerun the tests' });
    });

    it('matches only `/branch-update` alone on the first line', () => {
      assert.deepEqual(parseBranchUpdateCommand('/branch-update'), { instructions: '' });
      assert.deepEqual(parseBranchUpdateCommand('/branch-update  \r\nkeep the lock file\nand the migrations'), { instructions: 'keep the lock file\nand the migrations' });
      for (const body of ['/branch-update now', ' /branch-update', '/branch-updates', 'please /branch-update', 'text\n/branch-update', '']) {
        assert.equal(parseBranchUpdateCommand(body), null, body);
      }
    });

    it('outputs the steps in order with the instructions, reacts, and replies with the run', async () => {
      const api = fakeApi({ missing: { 'release/x...main': 2 } });
      const { outputs } = await command(ctx({ event: event('/branch-update\nfocus on the lock file') }), api);
      assert.equal(outputs.run, 'true');
      assert.equal(outputs.instructions, 'focus on the lock file');
      assert.deepEqual([outputs['base-source'], outputs['base-target'], outputs['head-source'], outputs['head-target']], ['main', 'release/x', 'release/x', 'feature/y']);
      assert.equal(outputs.mentions, 'filipe owner reviewer');
      assert.ok(api.calls.some((call) => call.path === '/repos/o/r/issues/comments/99/reactions' && call.body.content === 'eyes'));
      const reply = posts(api).at(-1).body.body;
      assert.match(reply, /^<!-- branch-update-command -->\n@filipe running Branch Update/);
      assert.match(reply, /1\. `main` → `release\/x`\n2\. `release\/x` → `feature\/y`/);
      assert.match(reply, /Run: https:\/\/run/);
      assert.ok(!api.calls.some((call) => ['PATCH', 'PUT'].includes(call.method) || call.path.includes('/merges') || call.path.includes('/git/refs')));
    });

    it('replies and does not run when the commenter lacks write permission', async () => {
      for (const role of ['read', 'triage', 'none']) {
        const api = fakeApi({ role, missing: { 'release/x...main': 2 } });
        const { outputs } = await command(ctx({ event: event() }), api);
        assert.equal(outputs.run, 'false');
        assert.match(posts(api)[0].body.body, new RegExp(`needs write, maintain, or admin permission; you have ${role}`));
        assert.ok(!api.calls.some((call) => call.path.includes('/compare/')));
      }
      assert.equal((await command(ctx({ event: event() }), fakeApi({ role: 'maintain', missing: { 'feature/y...release/x': 1 } }))).outputs.run, 'true');
    });

    it('shows the skipped step 1 in the reply and the suggestion', async () => {
      const api = fakeApi({ missing: { 'release/x...main': 2, 'feature/y...release/x': 1 } });
      const { outputs } = await command(ctx({ event: event(), 'protected-targets': 'release/x' }), api);
      assert.equal(outputs.run, 'true');
      assert.equal(outputs['base-update'], 'false');
      const reply = posts(api).at(-1).body.body;
      assert.match(reply, /1\. `release\/x` → `feature\/y`/);
      assert.match(reply, /Note: step 1 \(`main` → `release\/x`\) is skipped because the base is protected/);
      assert.match(reply, /opens a pull request because a repository rule requires one also stops it/);
      const suggestion = fakeApi({ missing: { 'release/x...main': 2, 'feature/y...release/x': 1 } });
      await suggest(ctx({ event: { workflow_run: { conclusion: 'failure', event: 'pull_request', pull_requests: [{ number: 7 }] } }, 'protected-targets': 'release/x' }), suggestion);
      const body = posts(suggestion)[0].body.body;
      assert.match(body, /Note: step 1 .* is skipped because the base is protected/);
      assert.match(body, /comment `\/branch-update` again after that pull request is merged/);
    });

    it('replies when nothing is behind or the pull request cannot be updated', async () => {
      const api = fakeApi();
      const { outputs } = await command(ctx({ event: event() }), api);
      assert.equal(outputs.run, 'false');
      assert.match(posts(api)[0].body.body, /nothing to update: `feature\/y` already contains `release\/x`, and `release\/x` already contains `main`/);
      const closed = fakeApi({ pr: pullRequest({ state: 'closed' }) });
      assert.equal((await command(ctx({ event: event() }), closed)).outputs.run, 'false');
      assert.match(posts(closed)[0].body.body, /nothing to update: the pull request is not open/);
    });

    it('ignores bots, other comments, issues, and edits without calling the API', async () => {
      for (const evt of [
        event('/branch-update', { login: 'agent[bot]', type: 'Bot' }),
        event('/branch-update', { login: 'github-actions', type: 'User' }),
        event('/branch-update please'),
        event('/branch-update', undefined, { number: 7 }),
        { ...event(), action: 'edited' }
      ]) {
        const api = fakeApi({ missing: { 'release/x...main': 2 } });
        const { outputs } = await command(ctx({ event: evt }), api);
        assert.equal(outputs.run, 'false');
        assert.deepEqual(api.calls, []);
      }
    });

    it('runs through main with outputs for the workflow', async () => {
      const file = join(root, 'event.json');
      const outputFile = join(root, 'github-output');
      writeFileSync(file, JSON.stringify(event('/branch-update\nline one\nline two')));
      const env = { GITHUB_OUTPUT: outputFile, GITHUB_EVENT_PATH: file, GITHUB_REPOSITORY: 'o/r', RUNNER_TEMP: root, [envName('command')]: 'command', [envName('base-prefixes')]: 'release/' };
      await main(env, fakeApi({ missing: { 'release/x...main': 2 } }));
      const written = readFileSync(outputFile, 'utf8');
      assert.match(written, /^run=true$/m);
      assert.match(written, /^base-target=release\/x$/m);
      assert.match(written, /^head-target=feature\/y$/m);
      assert.match(written, /^instructions<<(EOF_[0-9a-f]+)\nline one\nline two\n\1$/m);
    });
  });

  describe('handoff', () => {
    const step = (overrides = {}) => ctx({ 'pull-request': '7', 'base-source': 'main', 'base-target': 'release/x', mention: 'filipe owner agent[bot]', ...overrides });

    it('stops step 2 when step 1 opened a pull request and says to comment again after it is merged', async () => {
      const api = fakeApi();
      const result = await handoff(step({ 'base-job': 'success', 'base-result': 'pull-request', 'base-pull-request-url': 'https://github.com/o/r/pull/210' }), api);
      assert.equal(result.outputs['run-head'], 'false');
      const body = posts(api)[0].body.body;
      assert.equal(posts(api)[0].path, '/repos/o/r/issues/7/comments');
      assert.match(body, /^<!-- branch-update-command -->\n@filipe @owner step 1 \(`main` → `release\/x`\) did not update `release\/x` directly: a repository rule requires a pull request, so it opened #210\. Step 2 \(into this branch\) did not run\./);
      assert.match(body, /After #210 is merged, comment `\/branch-update` again/);
      assert.doesNotMatch(body, /agent\[bot\]/);
    });

    it('runs step 2 after a successful or skipped step 1, and not after a failed one', async () => {
      for (const [job, result, expected] of [['success', 'fast-forwarded', 'true'], ['success', 'merged', 'true'], ['skipped', '', 'true'], ['failure', 'blocked', 'false'], ['failure', 'unsafe', 'false'], ['cancelled', '', 'false']]) {
        const api = fakeApi();
        const out = await handoff(step({ 'base-job': job, 'base-result': result }), api);
        assert.equal(out.outputs['run-head'], expected, `${job} ${result}`);
        assert.deepEqual(api.calls, []);
      }
    });

    it('keeps step 2 stopped when the handoff comment fails', async () => {
      const api = fakeApi({ fail: { 'POST /repos/o/r/issues/7/comments': 403 } });
      const result = await handoff(step({ 'base-job': 'success', 'base-result': 'pull-request', 'base-pull-request-url': 'https://github.com/o/r/pull/210' }), api);
      assert.equal(result.outputs['run-head'], 'false');
      assert.match(result.warnings[0], /Could not comment the handoff on pull request #7/);
      await assert.rejects(handoff(step({ 'pull-request': '' }), api), /Invalid pull request number/);
    });
  });
});

describe('resolve', () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const script = join(dir, 'resolve-push.sh');

  it('asks the agent for a merge commit, never a rebase or a push, with the conflicted files and the risk', () => {
    const prompt = buildResolvePrompt({ repo: 'o/r', source: 'main', target: 'release/x', conflicts: 'src/a.ts docs/b.md', reason: '', workflows: '' });
    assert.match(prompt, /merges in 2 file\(s\)|conflicts in 2 file\(s\): `src\/a\.ts`, `docs\/b\.md`/);
    assert.match(prompt, /git merge --no-ff origin\/main/);
    assert.match(prompt, /Never rebase, squash, cherry-pick, amend, reset, or force anything/);
    assert.match(prompt, /Never push/);
    assert.match(prompt, /may not update `\.github\/workflows\/\*\*`/);
    assert.match(prompt, /branch-update-resolution: resolved.*branch-update-risk: <1-5>/s);
    assert.match(buildResolvePrompt({ repo: 'o/r', source: 'main', target: 't', conflicts: '', reason: 'migration generators diverge', workflows: 'write' }), /judged the plain update unsafe:\n\nmigration generators diverge[\s\S]*may update `\.github\/workflows/);
    assert.match(resolvePrompt({ repo: 'o/r', source: 'main', target: 'release/x', conflicts: 'a' }).outputs.prompt, /Bring branch `main` into branch `release\/x`/);
  });

  it('asks a person for a resolution at or above the threshold, without a risk, or that failed', () => {
    const decideText = (text, extra = {}) => {
      const file = join(root, 'out.txt');
      writeFileSync(file, text);
      return resolveDecide({ 'output-file': file, ...extra }).outputs;
    };
    assert.deepEqual(decideText('Merged.\nbranch-update-resolution: resolved\nbranch-update-risk: 2\n'), { resolution: 'resolved', risk: '2', human: 'false', reason: 'Merged.' });
    assert.equal(decideText('branch-update-resolution: resolved\nbranch-update-risk: 4').human, 'true');
    assert.equal(decideText('branch-update-resolution: resolved\nbranch-update-risk: 4', { 'human-min-risk': '5' }).human, 'false');
    assert.equal(decideText('branch-update-resolution: resolved').human, 'true');
    assert.deepEqual([decideText('branch-update-resolution: failed\nbranch-update-risk: 1').resolution, decideText('branch-update-resolution: failed\nbranch-update-risk: 1').human], ['failed', 'true']);
    assert.deepEqual([decideText('nothing').resolution, decideText('nothing').human], ['undecided', 'true']);
    assert.equal(decideText('**branch-update-resolution: resolved**\n**branch-update-risk: 3**').risk, '3');
    assert.throws(() => resolveDecide({ 'output-file': '', 'human-min-risk': '9' }), /1 to 5/);
  });

  describe('resolve-push.sh', () => {
    // Both branches change a.txt, so the merge conflicts; the agent's resolution is a merge commit made in the checkout.
    const setup = () => {
      git(work, 'checkout', '-q', 'main');
      commit('a.txt', 'main\n', 'feat: main change');
      push('main');
      git(work, 'checkout', '-q', 'release/x');
      commit('a.txt', 'release\n', 'feat: release change');
      push('release/x');
      const checkout = join(root, 'resolved');
      git(root, 'clone', '-q', join(root, 'origin.git'), 'resolved');
      git(checkout, 'config', 'user.email', 'test@example.com');
      git(checkout, 'config', 'user.name', 'Test');
      const sourceSha = git(checkout, 'rev-parse', 'origin/main');
      const targetSha = git(checkout, 'rev-parse', 'origin/release/x');
      git(checkout, 'checkout', '-q', '--detach', targetSha);
      return { checkout, sourceSha, targetSha };
    };
    const mergeIn = (checkout, content = 'both\n') => {
      try { git(checkout, 'merge', '--no-ff', '-q', 'origin/main'); } catch { /* conflicts expected */ }
      writeFileSync(join(checkout, 'a.txt'), content);
      git(checkout, 'add', 'a.txt');
      git(checkout, 'commit', '-q', '-m', 'chore: merge main into release/x');
    };
    const stubs = () => {
      const bin = join(root, 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 0\n');
      chmodSync(join(bin, 'gh'), 0o755);
      return bin;
    };
    const run = (checkout, values, bin = stubs()) => {
      const output = join(root, 'github-output');
      writeFileSync(output, '');
      execFileSync('bash', [script], {
        cwd: checkout,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_TOKEN: 'token', GITHUB_REPOSITORY: 'o/r', PUSH_URL: join(root, 'origin.git'), GITHUB_OUTPUT: output, SOURCE: 'main', TARGET: 'release/x', HUMAN: 'false', RISK: '2', CONFLICTS: 'a.txt', ...values },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']
      });
      return Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    };

    it('fast-forwards the target to a merge commit of the inspected commits when the risk is low', () => {
      const { checkout, sourceSha, targetSha } = setup();
      mergeIn(checkout);
      const outputs = run(checkout, { SOURCE_SHA: sourceSha, TARGET_SHA: targetSha });
      assert.equal(outputs.result, 'resolved');
      assert.equal(git(root, '--git-dir', 'origin.git', 'rev-parse', 'release/x'), git(checkout, 'rev-parse', 'HEAD'));
      assert.equal(git(root, '--git-dir', 'origin.git', 'rev-list', '--parents', '-n', '1', 'release/x').split(' ').length, 3);
    });

    it('refuses what is not a merge commit of the inspected commits and a conflict marker, and publishes only the commit, not a dirty tree', () => {
      const { checkout, sourceSha, targetSha } = setup();
      const values = { SOURCE_SHA: sourceSha, TARGET_SHA: targetSha };
      assert.equal(run(checkout, values).result, 'failed');
      mergeIn(checkout, '<<<<<<< HEAD\nboth\n');
      assert.equal(run(checkout, values).result, 'failed');
      assert.equal(git(root, '--git-dir', 'origin.git', 'rev-parse', 'release/x'), targetSha);
      git(checkout, 'reset', '-q', '--hard', targetSha);
      mergeIn(checkout);
      writeFileSync(join(checkout, 'stray.txt'), 'x');
      assert.equal(run(checkout, values).result, 'resolved');
      assert.throws(() => git(root, '--git-dir', 'origin.git', 'cat-file', '-e', 'release/x:stray.txt'));
    });

    it('stops as stale when the target moved since the inspection', () => {
      const { checkout, sourceSha, targetSha } = setup();
      mergeIn(checkout);
      git(work, 'checkout', '-q', 'release/x');
      commit('b.txt', 'later\n', 'feat: moved');
      push('release/x');
      const outputs = run(checkout, { SOURCE_SHA: sourceSha, TARGET_SHA: targetSha });
      assert.equal(outputs.result, 'stale');
      assert.notEqual(git(root, '--git-dir', 'origin.git', 'rev-parse', 'release/x'), git(checkout, 'rev-parse', 'HEAD'));
    });

    it('pushes a review branch and never the target when a person must review it', () => {
      const { checkout, sourceSha, targetSha } = setup();
      mergeIn(checkout);
      const outputs = run(checkout, { SOURCE_SHA: sourceSha, TARGET_SHA: targetSha, HUMAN: 'true', RISK: '5' });
      assert.equal(outputs.result, 'pull-request');
      assert.equal(git(root, '--git-dir', 'origin.git', 'rev-parse', 'release/x'), targetSha);
      const branch = `branch-update/release-x-main-${git(checkout, 'rev-parse', '--short=7', 'HEAD')}`;
      assert.equal(git(root, '--git-dir', 'origin.git', 'rev-parse', branch), git(checkout, 'rev-parse', 'HEAD'));
      assert.equal(existsSync(join(root, 'origin.git')), true);
    });
  });
});
