// Release pull requests with a real repository, the real scope script, and a GitHub that answers from that repository.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildScope } from '../review-scope/main.mjs';
import { repository } from '../review-scope/test-helpers.mjs';
import { fetchForScope, plan, readRecord } from './main.mjs';
import { buildPrompt } from './prompts.mjs';
import { sealRecord } from './record.mjs';
import { MAX_SOURCES, sourceReviews } from './releases.mjs';

const KEY = 'not a real key';
const REPO = 'acme/app';
const START = { 'src/a.js': 'a\n', 'src/b.js': 'b\n', 'src/c.js': 'c\n', 'src/d.js': 'd\n' };

function project(t, { releaseRef = 'release/v2', headRepo = REPO } = {}) {
  const repo = repository(t);
  const base = repo.commit(START);
  const { git } = repo;
  const pulls = [];
  const checks = {};
  const calls = [];
  git('branch', releaseRef);

  const check = (sha, verdict, record, extra = {}) => (checks[sha] ??= []).push({
    id: calls.length, app: { slug: 'github-actions' }, status: 'completed', conclusion: 'success', started_at: '2026-01-02T00:00:00Z',
    output: { text: record && sealRecord({ ...record, complete: true, verdict }, { key: KEY, repo: REPO, pull: extra.signedFor }) }, ...extra
  });

  const hub = {
    repo, git, base, pulls, checks, calls, check,
    // Opens a pull request, reviews its head, and merges it the way `how` says.
    pull(number, files, { into = releaseRef, how = 'squash', verdict = 'approve', merged = {}, prepare = () => {} } = {}) {
      git('checkout', '-q', into);
      const start = git('rev-parse', 'HEAD');
      git('checkout', '-q', '-b', `pr-${number}`);
      prepare();
      const head = repo.commit(files, `change ${number}`);
      const { record } = buildScope(repo.context(start, head));
      if (verdict) check(head, verdict, record, { signedFor: String(number) });
      hub.land(number, { into, how, merged, start, head });
      return { head, record };
    },
    land(number, { into = releaseRef, how = 'squash', merged = {}, start, head }) {
      git('checkout', '-q', into);
      const before = git('rev-parse', 'HEAD');
      if (how === 'rebase') git('cherry-pick', `${start}..${head}`);
      else {
        git('merge', '-q', '--no-commit', how === 'squash' ? '--squash' : '--no-ff', head);
        repo.commit(merged, `merge ${number}`);
      }
      const now = new Date().toISOString();
      pulls.unshift({ number, merged_at: now, updated_at: now, merge_commit_sha: git('rev-parse', 'HEAD'), base: { ref: into, sha: before }, head: { sha: head } });
    },
    head: () => git('rev-parse', releaseRef),
    api: {
      async request(method, path) {
        calls.push(path);
        const url = new URL(path, 'https://github.test');
        const page = Number(url.searchParams.get('page') ?? 1);
        const slice = (list) => list.slice((page - 1) * 100, page * 100);
        if (url.pathname.endsWith('/pulls/50')) return { data: { base: { sha: hub.target ?? base }, head: { sha: hub.head(), ref: releaseRef, repo: { full_name: headRepo } } } };
        if (url.pathname.endsWith('/pulls')) return { data: slice(pulls.filter((pull) => pull.base.ref === url.searchParams.get('base'))) };
        const range = /\/compare\/(.*)$/.exec(url.pathname)?.[1];
        if (range) {
          const list = git('log', '--format=%H %cI', range.replace('...', '..')).split('\n').filter(Boolean).map((line) => line.split(' '));
          return { data: { total_commits: list.length, commits: slice(list).map(([sha, date]) => ({ sha, commit: { committer: { date } } })) } };
        }
        const runs = checks[/commits\/([0-9a-f]+)\/check-runs/.exec(url.pathname)[1]] ?? [];
        return { data: { total_count: runs.length, check_runs: runs } };
      }
    },
    sources: () => sourceReviews(hub.api, { key: KEY, repo: REPO, pull: '50', head: hub.head(), checkName: 'Code Review' }),
    async scope(from = base) {
      hub.target = from;
      const list = await hub.sources();
      return buildScope(repo.context(from, hub.head(), { sourceReviewsPath: list.length ? repo.fact('sources.json', list) : '' }));
    }
  };
  return hub;
}
const left = ({ scope }) => scope.files.map((file) => file.path);

describe('a release pull request', () => {
  for (const how of ['squash', 'merge', 'rebase']) {
    it(`leaves out what its source pull requests got approved, with a ${how} merge`, async (t) => {
      const hub = project(t);
      hub.pull(1, { 'src/a.js': 'one\n' }, { how });
      hub.pull(2, { 'src/b.js': 'two\n' }, { how });
      const result = await hub.scope();
      assert.deepEqual(left(result), []);
      assert.deepEqual(result.scope.excluded.map((item) => item.reason), ['identical to the content approved in #1', 'identical to the content approved in #2']);
      assert.deepEqual(result.record.sourceApproved, ['src/a.js', 'src/b.js']);
    });
  }

  it('keeps resolved conflicts, files of several pull requests, direct commits, and unapproved pull requests', async (t) => {
    const hub = project(t);
    hub.pull(1, { 'src/a.js': 'one\n', 'src/b.js': 'one\n' });
    hub.pull(2, { 'src/b.js': 'two\n' });
    hub.pull(3, { 'src/c.js': 'three\n' }, { merged: { 'src/c.js': 'resolved\n' } });
    hub.pull(4, { 'src/new.js': 'four\n' }, { verdict: 'changes' });
    hub.pull(5, { 'src/none.js': 'five\n' }, { verdict: null });
    hub.repo.commit({ 'src/direct.js': 'x\n' });
    assert.deepEqual(left(await hub.scope()), ['src/b.js', 'src/c.js', 'src/direct.js', 'src/new.js', 'src/none.js']);
  });

  it('keeps a file that a revert and a new change brought back to the approved content', async (t) => {
    const hub = project(t);
    hub.pull(1, { 'src/a.js': 'one\n', 'src/b.js': 'one\n' });
    hub.pull(2, { 'src/a.js': 'a\n' });
    assert.deepEqual(left(await hub.scope()), [], 'a full revert leaves no change of the file');
    hub.pull(3, { 'src/a.js': 'one\n' });
    assert.deepEqual(left(await hub.scope()), ['src/a.js']);
  });

  it('keeps a change that starts from another version than the release does', async (t) => {
    const hub = project(t);
    hub.repo.git('checkout', '-q', 'release/v2');
    hub.repo.commit({ 'src/a.js': 'direct\n' });
    hub.pull(1, { 'src/a.js': 'one\n' });
    assert.deepEqual(left(await hub.scope()), ['src/a.js']);
  });

  it('does not take an approval in another branch for one in the release', async (t) => {
    const hub = project(t);
    hub.git('branch', 'topic', 'release/v2');
    hub.pull(1, { 'src/a.js': 'one\n' }, { into: 'topic' });
    hub.pull(2, { 'src/b.js': 'two\n' });
    hub.git('merge', '-q', '-m', 'merge topic', 'topic');
    assert.deepEqual(left(await hub.scope()), ['src/a.js']);
  });

  it('uses the review of the pull request that brought another branch in', async (t) => {
    const hub = project(t);
    hub.git('branch', 'topic', 'release/v2');
    hub.pull(1, { 'src/a.js': 'one\n' }, { into: 'topic', verdict: null });
    hub.pull(2, { 'src/b.js': 'two\n' }, { prepare: () => hub.git('merge', '-q', '--ff-only', 'topic') });
    assert.deepEqual(left(await hub.scope()), []);
  });

  it('compares both names of a rename', async (t) => {
    const hub = project(t);
    hub.pull(1, { 'src/a.js': null, 'lib/a.js': 'a\n' });
    hub.pull(2, { 'src/b.js': null });
    hub.pull(3, { 'lib/b.js': 'b\n' });
    const result = await hub.scope();
    assert.deepEqual(left(result), ['lib/b.js'], 'two pull requests made this rename');
    assert.deepEqual(result.record.sourceApproved, ['lib/a.js']);
  });

  it('does not count pull requests an earlier release already delivered', async (t) => {
    const hub = project(t);
    hub.pull(1, { 'src/a.js': 'old\n' });
    const delivered = hub.head();
    hub.pull(2, { 'src/a.js': 'new\n' });
    hub.target = delivered;
    assert.deepEqual((await hub.sources()).map((source) => source.pull), [2]);
    assert.deepEqual(left(await hub.scope(delivered)), []);
  });
});

describe('the proof of a source approval', () => {
  const approvedOnly = async (hub) => (await hub.sources()).filter((source) => source.approved).map((source) => source.pull);

  it('is the signed, approving record of the newest review of the final head', async (t) => {
    const hub = project(t);
    const { head, record } = hub.pull(1, { 'src/a.js': 'one\n' });
    assert.deepEqual(await approvedOnly(hub), [1]);
    const good = hub.checks[head];
    const [run] = good;
    const later = { ...run, id: 9, started_at: '2026-01-03T00:00:00Z' };
    const seal = (value, options = {}) => ({ ...run, output: { text: sealRecord({ ...record, complete: true, verdict: 'approve', ...value }, { key: KEY, repo: REPO, pull: '1', ...options }) } });
    const refused = {
      'no check run': [],
      'an unsigned text': [{ ...run, output: { text: '★★★★★ review-verdict: approve' } }],
      'another key': [seal({}, { key: 'other' })],
      'another pull request': [seal({}, { pull: '2' })],
      'another repository': [seal({}, { repo: 'acme/other' })],
      'another commit': [seal({ head: hub.base })],
      'another verdict': [seal({ verdict: 'changes' })],
      'no verdict': [seal({ verdict: undefined })],
      'an incomplete review': [seal({ complete: false })],
      'another App': [{ ...run, app: { slug: 'other' } }],
      'a failed check': [{ ...run, conclusion: 'failure' }],
      'a later failed review': [run, { ...later, conclusion: 'failure' }],
      'a later partial review': [run, { ...later, output: { text: '' } }],
      'a later review that still runs': [run, { ...later, status: 'in_progress', conclusion: null }]
    };
    for (const [name, runs] of Object.entries(refused)) {
      hub.checks[head] = runs;
      assert.deepEqual(await hub.sources(), [], name);
    }
    hub.checks[head] = [{ ...run, conclusion: 'failure' }, later];
    assert.deepEqual(await approvedOnly(hub), [1], 'a later approval counts');
  });

  it('is not the review of an earlier head', async (t) => {
    const hub = project(t);
    hub.pull(1, { 'src/a.js': 'one\n' }, { verdict: null, prepare: () => {
      const reviewed = hub.repo.commit({ 'src/a.js': 'one\n' });
      hub.check(reviewed, 'approve', buildScope(hub.repo.context(hub.base, reviewed)).record, { signedFor: '1' });
    } });
    assert.deepEqual(await hub.sources(), []);
  });

  it('is not looked for when the head branch is in a fork or the head moved', async (t) => {
    const fork = project(t, { headRepo: 'someone/app' });
    fork.pull(1, { 'src/a.js': 'one\n' });
    assert.deepEqual(await fork.sources(), []);
    const hub = project(t);
    hub.pull(1, { 'src/a.js': 'one\n' });
    assert.deepEqual(await sourceReviews(hub.api, { key: KEY, repo: REPO, pull: '50', head: hub.base, checkName: 'Code Review' }), []);
    assert.equal(hub.calls.length, 1);
  });
});

describe('the cost of finding the source reviews', () => {
  it('is two requests for a pull request nothing was merged into', async (t) => {
    const hub = project(t);
    assert.deepEqual(await hub.sources(), []);
    assert.equal(hub.calls.length, 2);
  });

  // Answers with `total` merged pull requests, `count` commits, and pull requests updated at `updated`.
  function large({ total, count = total, updated = '2026-01-02T00:00:00Z' }) {
    const calls = [];
    const sha = (index) => index.toString(16).padStart(40, '0');
    const page = (length, path, make) => {
      const number = Number(/[?&]page=(\d+)/.exec(path)[1]);
      return Array.from({ length: Math.max(0, Math.min(100, length - (number - 1) * 100)) }, (_, index) => make((number - 1) * 100 + index + 1));
    };
    return {
      calls,
      async request(method, path) {
        calls.push(path);
        if (path.endsWith('/pulls/50')) return { data: { base: { sha: sha(1) }, head: { sha: sha(2), ref: 'develop', repo: { full_name: REPO } } } };
        if (path.includes('/compare/')) return { data: { total_commits: count, commits: page(count, path, (index) => ({ sha: sha(index), commit: { committer: { date: '2026-01-02T00:00:00Z' } } })) } };
        if (path.includes('/check-runs')) return { data: { total_count: 0, check_runs: [] } };
        return { data: page(total, path, (index) => ({ number: index, merged_at: updated, updated_at: index > 100 ? updated : '2026-01-02T00:00:00Z', merge_commit_sha: sha(index), base: { sha: sha(1) }, head: { sha: sha(index) } })) };
      }
    };
  }
  const run = (api) => sourceReviews(api, { key: KEY, repo: REPO, pull: '50', head: '2'.padStart(40, '0'), checkName: 'Code Review' });

  it('stops at pull requests older than the release, and has a limit for each kind of request', async () => {
    const old = large({ total: 5000, count: 3, updated: '2025-01-01T00:00:00Z' });
    await run(old);
    assert.equal(old.calls.filter((path) => path.includes('/pulls?')).length, 2);
    assert.equal(old.calls.length, 1 + 2 + 1 + 3);

    const most = large({ total: MAX_SOURCES });
    await run(most);
    assert.ok(most.calls.length <= 1 + 2 + 1 + MAX_SOURCES, String(most.calls.length));

    for (const [size, reason] of [[{ total: MAX_SOURCES + 1 }, /101 source pull requests and the limit is 100/], [{ total: 5000, count: 1001 }, /more than 1000 commits/], [{ total: 5000, count: 3 }, /too many closed/]]) {
      const api = large(size);
      await assert.rejects(run(api), reason);
      assert.ok(api.calls.length <= 21, String(api.calls.length));
    }
  });
});

describe('the commands around it', () => {
  const env = (hub) => ({ APP_PRIVATE_KEY: KEY, GITHUB_REPOSITORY: REPO, PR_NUMBER: '50', HEAD_SHA: hub.head(), CHECK_NAME: 'Code Review' });
  const client = (hub, request = hub.api.request) => ({ request, paginate: async () => [], graphql: async () => null });

  it('reviews every file on any error, and still reads the last review', async (t) => {
    const hub = project(t);
    hub.pull(1, { 'src/a.js': 'one\n' });
    hub.pull(2, { 'src/b.js': 'two\n' });
    for (const part of ['/pulls/50', '/pulls?', '/compare/', '/check-runs']) {
      const lines = [];
      const broken = client(hub, async (method, path) => {
        if (path.includes(part)) throw Object.assign(new Error('secret detail'), { status: 502 });
        return hub.api.request(method, path);
      });
      assert.deepEqual(await readRecord(env(hub), broken, (line) => lines.push(line)), { record: '', sources: '' }, part);
      assert.match(lines.join('\n'), /::warning::The reviews of the source pull requests are not used.*\(502\)/);
      assert.doesNotMatch(lines.join(), /secret detail/);
    }
  });

  it('hands the list to the scope job, which fetches the commits of every source', async (t) => {
    const hub = project(t);
    const { head } = hub.pull(1, { 'src/a.js': 'one\n' });
    const other = hub.pull(2, { 'src/b.js': 'two\n' }, { verdict: null });
    const { sources } = await readRecord(env(hub), client(hub), () => {});
    let fetched = '';
    const outputs = fetchForScope({ DIRECTORY: hub.repo.root, RECORD: '', SOURCES: sources }, (_, extra) => { fetched = extra; });
    for (const sha of [head, other.head]) assert.ok(fetched.split(' ').includes(sha));
    assert.equal(outputs['previous-review-path'], '');
    const { scope, record } = buildScope(hub.repo.context(hub.base, hub.head(), { sourceReviewsPath: outputs['source-reviews-path'] }));
    assert.deepEqual(scope.files.map((file) => file.path), ['src/b.js']);
    assert.equal(record.complete, false);
  });

  it('still starts an agent, which checks the source changes together, when no file is left', async (t) => {
    const hub = project(t);
    hub.pull(1, { 'src/a.js': 'one\n' });
    const { scope, record } = await hub.scope();
    const planned = plan({ DIRECTORY: hub.repo.root, SCOPE_PATH: hub.repo.fact('in-scope.json', scope), RECORD_PATH: hub.repo.fact('in-record.json', record) });
    assert.deepEqual([scope.files.length, planned.mode, planned.parts], [0, 'single', '["1"]']);
    const prompt = (extra) => buildPrompt({ pull: 50, repo: REPO, directory: '/in', resultFile: '/out', part: '1', parts: 2, release: true, ...extra });
    assert.match(prompt({ agent: 'part', single: true, empty: true }), /not an approval by itself[^]*work together/);
    assert.match(prompt({ agent: 'consolidate' }), /work together/);
    assert.doesNotMatch(prompt({ agent: 'part' }), /work together/);
    assert.doesNotMatch(prompt({ agent: 'consolidate', release: false }), /work together/);
  });

  it('fetches the commits a squash merge left out, and goes on without the ones that are gone', (t) => {
    const hub = project(t);
    const { head } = hub.pull(1, { 'src/a.js': 'one\n' });
    const second = hub.pull(2, { 'src/b.js': 'two\n' });
    const server = join(hub.repo.root, 'server/acme');
    mkdirSync(server, { recursive: true });
    hub.git('clone', '-q', '--bare', hub.repo.directory, join(server, 'app.git'));
    hub.git('--git-dir', join(server, 'app.git'), 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    for (const gone of ['', 'f'.repeat(40)]) {
      const clone = join(hub.repo.root, `clone${gone}`);
      hub.git('clone', '-q', '--single-branch', '--branch', 'release/v2', `file://${join(server, 'app.git')}`, clone);
      const result = spawnSync('bash', [join(dirname(fileURLToPath(import.meta.url)), 'fetch.sh')], {
        cwd: clone, encoding: 'utf8',
        env: { ...process.env, GITHUB_SERVER_URL: `file://${join(hub.repo.root, 'server')}`, GITHUB_REPOSITORY: REPO, BASE_REF: 'main', BASE_SHA: hub.base, HEAD_REF: 'release/v2', HEAD_SHA: hub.head(), EXTRA_SHAS: `${head} ${gone} ${second.head}` }
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal((result.stdout.match(/::warning::/g) ?? []).length, gone ? 1 : 0);
      for (const sha of [head, second.head]) assert.equal(spawnSync('git', ['cat-file', '-e', sha], { cwd: clone }).status, 0);
    }
  });

  it('is wired from the job with the App key to the scope, and to no job with an agent', () => {
    const text = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../.github/workflows/code-review.yml'), 'utf8');
    assert.match(text, /\n {6}sources: \$\{\{ steps\.record\.outputs\.sources \}\}\n/);
    assert.equal(text.split('needs.previous-review.outputs.sources').length, 2);
    assert.match(text, /\n {10}source-reviews-path: \$\{\{ steps\.fetch\.outputs\.source-reviews-path \}\}\n/);
  });
});
