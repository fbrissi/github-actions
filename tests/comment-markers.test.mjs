// The hidden markers in the pull request comments are a contract between majors: callers can run one workflow on `v3`
// and another on `v4`, and an open pull request keeps the comments of the version that started it. Rounds, decisions,
// and joins are counted from these markers, so a changed one resets a limit or repeats a dispatch. The markers are
// written out here on purpose. Never edit an existing one: a new form needs a new marker, with these still read.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { envName, fixGate, fixRecord, mergeGate, mergeRecord, qualityJoinCommand, readContext } from '../actions/pr-gate/main.mjs';

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const OLDER = 'c'.repeat(40);

const pr = {
  number: 7, state: 'open', draft: false, labels: [], mergeable: true, mergeable_state: 'clean',
  user: { login: 'agent[bot]', type: 'Bot' },
  head: { ref: 'feat/x', sha: HEAD, repo: { full_name: 'octo/app' } },
  base: { ref: 'main', sha: OLD }
};

function fakeApi({ comments = [], reviews = [] } = {}) {
  const posted = [];
  const dispatched = [];
  const run = (workflow) => ({ path: `.github/workflows/${workflow}`, head_branch: 'main', event: 'workflow_dispatch', run_attempt: 1, repository: { full_name: 'octo/app' } });
  const check = (id, name) => ({ id, name, status: 'completed', conclusion: 'success', external_id: String(id), started_at: '2026-01-01T00:00:00Z' });
  // The review recorded its verdict in the check, and its own run uploaded the proof.
  const reviewed = { ...check(11, 'Code Review'), output: { summary: `Done.\n\nreview-verdict: approve\nreviewed-commit: ${HEAD}\nreviewed-base: main` } };
  const get = {
    '/repos/octo/app': { default_branch: 'main' },
    '/repos/octo/app/pulls/7': pr,
    '/repos/octo/app/issues/7/comments': comments,
    '/repos/octo/app/pulls/7/comments': [],
    '/repos/octo/app/pulls/7/reviews': reviews,
    '/repos/octo/app/actions/runs': { workflow_runs: [] },
    '/repos/octo/app/actions/runs/11': run('code-review.yml'),
    '/repos/octo/app/actions/runs/11/artifacts': { artifacts: [{ name: `code-review-verdict-7-${HEAD}-0d6e4079e367-1-approve` }] },
    '/repos/octo/app/collaborators/person/permission': { permission: 'write' },
    '/repos/octo/app/actions/runs/21': run('qa.yml'),
    [`/repos/octo/app/commits/${HEAD}/check-runs?check_name=Code%20Review`]: { check_runs: [reviewed] },
    [`/repos/octo/app/commits/${HEAD}/check-runs?check_name=AI%20QA`]: { check_runs: [check(21, 'AI QA')] },
    [`/repos/octo/app/commits/${HEAD}/check-runs`]: { check_runs: [] },
    [`/repos/octo/app/commits/${HEAD}/status`]: { total_count: 0 }
  };
  const api = {
    posted,
    dispatched,
    async request(method, path, body) {
      if (method === 'GET') {
        const data = get[path.replace(/[?&](per_page|page)=\d+/g, '')] ?? get[path.split('&')[0]] ?? get[path.split('?')[0]];
        if (data === undefined) throw Object.assign(new Error(`GET ${path} failed with 404`), { status: 404 });
        return { status: 200, data, headers: new Headers() };
      }
      if (path.endsWith('/comments')) posted.push(body.body);
      if (path.endsWith('/dispatches')) dispatched.push(path.split('/').at(-2));
      return { status: 201, data: { id: 99 }, headers: new Headers() };
    },
    async paginate(path) {
      return (await api.request('GET', path)).data;
    },
    async graphql() {
      return { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } };
    }
  };
  return api;
}

const context = (values) => readContext({
  ...Object.fromEntries(Object.entries({ 'pr-number': '7', ...values }).map(([name, value]) => [envName(name), value])),
  GITHUB_REPOSITORY: 'octo/app'
});
const comment = (body, day = 1, type = 'Bot') => ({ user: { login: type === 'Bot' ? 'fixer[bot]' : 'mallory', type }, body, created_at: `2026-01-0${day}T00:00:00Z` });
const markersOf = (body) => body.match(/<!--.*?-->/g);

describe('pr-fix round and progress markers', () => {
  const gate = (comments, values = {}) => fixGate(context({ 'branch-prefixes': 'feat/', 'max-rounds': '3', 'max-rounds-hard': '6', ...values }), fakeApi({ comments }), async () => {});
  // The comment of a round before and after the progress line was added.
  const plain = (round, day) => comment(`<!-- pr-fix round=${round} head=${OLD} -->\nAutomatic fix round ${round} of 3 on ${OLD}: success.`, day);
  const ledger = (round, day, open, mode = 'normal', start = OLDER, end = OLD) => comment([
    `<!-- pr-fix round=${round} head=${start} -->`,
    `Automatic fix round ${round} of 3 on ${start}: success.`,
    `<!-- pr-fix progress round=${round} start=${start} end=${end} mode=${mode} open=${open} -->`
  ].join('\n'), day);

  it('writes exactly these markers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'comment-markers-'));
    try {
      const file = join(dir, 'output');
      const record = async (output, values) => {
        writeFileSync(file, output);
        const api = fakeApi();
        await fixRecord(context({ 'start-sha': OLD, outcome: 'success', 'output-file': file, ...values }), api);
        assert.equal(api.posted.length, 1);
        return markersOf(api.posted[0]);
      };
      assert.deepEqual(await record('', { round: '1' }), [
        '<!-- pr-fix round=1 head=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb -->',
        '<!-- pr-fix progress round=1 start=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb end=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa mode=normal open= -->'
      ]);
      assert.deepEqual(await record('pr-fix-unfixed: defect: QA-3: failing\npr-fix-unfixed: environment: ENV-1: no database\n', { round: '4', mode: 'diagnostic' }), [
        '<!-- pr-fix round=4 head=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb -->',
        '<!-- pr-fix progress round=4 start=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb end=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa mode=diagnostic open=QA-3,ENV-1 -->'
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts the rounds of comments with and without the progress line together', async () => {
    assert.equal((await gate([])).outputs.round, '1');
    assert.equal((await gate([plain(1, 1)])).outputs.round, '2');
    const mixed = await gate([plain(1, 1), ledger(2, 2, '')]);
    assert.deepEqual([mixed.outputs.action, mixed.outputs.round, mixed.outputs.mode], ['fix', '3', 'normal']);
    const limit = await gate([plain(1, 1), plain(2, 2), ledger(3, 3, '')], { 'max-rounds-hard': '3' });
    assert.equal(limit.outputs.action, 'escalate');
    assert.equal((await gate([comment(plain(1, 1).body, 1, 'User')])).outputs.round, '1');
  });

  it('reads the mode, the heads, and the open findings of the progress line', async () => {
    const repeated = await gate([ledger(1, 1, 'QA-3,ENV-1'), ledger(2, 2, 'ENV-1')]);
    assert.equal(repeated.outputs.mode, 'diagnostic');
    const used = [plain(1, 1), plain(2, 2), ledger(3, 3, 'a,b')];
    assert.equal((await gate([...used, ledger(4, 4, 'c', 'diagnostic')])).outputs.action, 'fix');
    const flat = await gate([...used, ledger(4, 4, 'c,d', 'diagnostic', OLD, OLD)]);
    assert.equal(flat.outputs.action, 'escalate');
    assert.match(flat.summary[0], /neither changed the head nor reduced/);
  });
});

describe('merge-decision markers', () => {
  const gate = (comments) => mergeGate(context({ 'branch-prefixes': 'feat/', 'human-approval-exempt-base-prefixes': 'main', 'qa-check-name': '' }), fakeApi({ comments }), async () => {});
  const decision = '<!-- merge-decision head=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -->';

  it('writes exactly this marker', async () => {
    const api = fakeApi();
    await mergeRecord(context({ 'head-sha': HEAD }), api);
    assert.deepEqual(api.posted.map(markersOf), [[decision]]);
  });

  it('decides a head once, and again after the redecide marker', async () => {
    assert.equal((await gate([])).outputs.action, 'decide');
    const recorded = comment(`${decision}\nMerge decision recorded for ${HEAD}; a new commit triggers a new decision.`, 1);
    assert.match((await gate([recorded])).summary[0], /already made/);
    assert.equal((await gate([comment(decision.replace(HEAD, OLD), 1)])).outputs.action, 'decide');
    assert.equal((await gate([comment(decision, 1, 'User')])).outputs.action, 'decide');
    assert.equal((await gate([recorded, comment('<!-- merge-decision redecide -->', 2)])).outputs.action, 'decide');
  });
});

describe('quality-join marker', () => {
  const marker = '<!-- quality-join head=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa review-check=11 qa-check=21 reviews=5 -->';
  const reviews = [{ id: 5, state: 'APPROVED', body: '', commit_id: HEAD, submitted_at: '2026-01-01T00:00:00Z', user: { login: 'person' } }];
  const run = async (comments) => {
    const api = fakeApi({ comments, reviews });
    await qualityJoinCommand(context({ 'qa-check-name': 'AI QA', 'fix-workflow': 'pr-fix.yml', 'merge-workflow': 'merge-decision.yml' }), api);
    return api;
  };

  it('writes exactly this marker', async () => {
    const api = await run([]);
    assert.deepEqual(api.posted.map(markersOf), [[marker]]);
    assert.deepEqual(api.dispatched, ['merge-decision.yml']);
  });

  it('dispatches once for the same head, checks, and reviews', async () => {
    assert.deepEqual((await run([comment(`${marker}\nQuality join for aaaaaaa: code review approved.`)])).dispatched, []);
    assert.deepEqual((await run([comment(marker.replace('qa-check=21', 'qa-check=20'))])).dispatched, ['merge-decision.yml']);
    assert.deepEqual((await run([comment(marker, 1, 'User')])).dispatched, ['merge-decision.yml']);
  });
});
