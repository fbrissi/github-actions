import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createClient } from '../ai-delivery/github.mjs';
import { envName, feedbackDispatch, globToRegExp, pathMatcher, qaScope, qualityJoinCommand, reviewOutcome, fixFinish, fixGate, fixRecord, mergeDispatch, mergeGate, mergeOutcome, mergeRecord, parseMergeOutcome, parseHumanApproval, parseAgentReport, fixNoChange, qualityFailure, readContext, siblingConflicts, recheck, prReady, parseDispatchChecks } from './main.mjs';

const REPO = 'octo/app';
const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);

function fakeApi(routes, threads = []) {
  const calls = [];
  const api = {
    calls,
    async request(method, path, body) {
      calls.push({ method, path, body });
      for (const [routeMethod, pattern, handler] of routes) {
        const match = routeMethod === method && pattern.exec(path);
        if (match) {
          const data = typeof handler === 'function' ? await handler(match, body) : handler;
          return { status: 200, data, headers: new Headers() };
        }
      }
      throw Object.assign(new Error(`${method} ${path} failed with 404: Not Found`), { status: 404 });
    },
    async paginate(path) {
      return (await api.request('GET', path)).data;
    },
    async graphql() {
      return { repository: { pullRequest: { reviewThreads: { nodes: threads, pageInfo: { hasNextPage: false, endCursor: null } } } } };
    }
  };
  return api;
}

const ctxFor = (values) => readContext({
  ...Object.fromEntries(Object.entries(values).map(([name, value]) => [envName(name), value])),
  GITHUB_REPOSITORY: REPO,
  GITHUB_RUN_ID: '42'
});

const pull = (overrides = {}) => ({
  number: 7,
  state: 'open',
  draft: false,
  labels: [],
  mergeable: true,
  mergeable_state: 'clean',
  user: { login: 'agent[bot]', type: 'Bot' },
  head: { ref: 'feat/jira-dev-1-login', sha: HEAD, repo: { full_name: REPO } },
  base: { ref: 'feat/jira-dev-1', sha: OLD },
  ...overrides
});
const verdictOutput = (verdict, head = HEAD) => ({ title: 'Code Review completed', summary: `Done.\n\nreview-verdict: ${verdict}\nreviewed-commit: ${head}\nreviewed-base: feat/jira-dev-1` });
const BASE_KEY = createHash('sha256').update('feat/jira-dev-1').digest('hex').slice(0, 12);
const verdictArtifacts = (verdict, head = HEAD, attempt = 1) => ({ artifacts: [{ name: `code-review-verdict-7-${head}-${BASE_KEY}-${attempt}-${verdict}` }] });
const bot = (body, at = '2026-01-02T00:00:00Z') => ({ user: { login: 'fixer[bot]', type: 'Bot' }, body, created_at: at });

function fixRepo({ pr = pull(), comments = [], reviews = [], reviewComments = [] } = {}) {
  return fakeApi([
    ['GET', /^\/repos\/octo\/app\/pulls\/7$/, pr],
    ['GET', /^\/repos\/octo\/app\/issues\/7\/comments$/, comments],
    ['GET', /^\/repos\/octo\/app\/pulls\/7\/reviews$/, reviews],
    ['GET', /^\/repos\/octo\/app\/pulls\/7\/comments$/, reviewComments],
    ['POST', /^\/repos\/octo\/app\/check-runs$/, { id: 99 }],
    ['PATCH', /^\/repos\/octo\/app\/check-runs\/99$/, {}],
    ['POST', /^\/repos\/octo\/app\/issues\/7\/comments$/, {}]
  ]);
}

describe('fix-gate', () => {
  const base = { 'pr-number': '7', 'branch-prefixes': 'feat/', 'max-rounds': '3', 'max-rounds-hard': '3', 'escalation-label': 'ai:needs-human', 'opt-in-label': 'ai:auto-fix' };

  it('starts a pass and a check run on an opted-in pull request', async () => {
    const api = fixRepo();
    const result = await fixGate(ctxFor(base), api);
    assert.equal(result.outputs.action, 'fix');
    assert.equal(result.outputs.round, '1');
    assert.equal(result.outputs.check_run_id, '99');
    assert.equal(result.outputs.head_ref, 'feat/jira-dev-1-login');
    assert.match(api.calls.find((call) => call.method === 'POST').body.details_url, /actions\/runs\/42$/);
  });

  it('skips pull requests that are not opted in, drafts, and forks', async () => {
    assert.equal((await fixGate(ctxFor({ ...base, 'branch-prefixes': 'ai/' }), fixRepo())).outputs.action, 'skip');
    assert.equal((await fixGate(ctxFor(base), fixRepo({ pr: pull({ draft: true }) }))).outputs.action, 'skip');
    const fork = pull({ head: { ref: 'feat/x', sha: HEAD, repo: { full_name: 'other/app' } } });
    assert.equal((await fixGate(ctxFor(base), fixRepo({ pr: fork }))).outputs.action, 'skip');
  });

  it('tells the pass to merge the base when the pull request conflicts, waiting for GitHub to compute it', async () => {
    let reads = 0;
    const api = fakeApi([
      ['GET', /^\/repos\/octo\/app\/pulls\/7$/, () => (reads++ === 0 ? pull({ mergeable: null }) : pull({ mergeable: false, mergeable_state: 'dirty' }))],
      ['GET', /^\/repos\/octo\/app\/issues\/7\/comments$/, []],
      ['POST', /^\/repos\/octo\/app\/check-runs$/, { id: 99 }]
    ]);
    const result = await fixGate(ctxFor(base), api, async () => {});
    assert.deepEqual([result.outputs.action, result.outputs.conflicting, result.outputs.base_ref], ['fix', 'true', 'feat/jira-dev-1']);
    assert.equal((await fixGate(ctxFor(base), fixRepo())).outputs.conflicting, 'false');
  });

  it('skips while the escalation label is present', async () => {
    const result = await fixGate(ctxFor(base), fixRepo({ pr: pull({ labels: [{ name: 'ai:needs-human' }] }) }));
    assert.equal(result.outputs.action, 'skip');
    assert.match(result.summary[0], /ai:needs-human/);
  });

  it('keeps fixing while only an approval label is present', async () => {
    const result = await fixGate(ctxFor(base), fixRepo({ pr: pull({ labels: [{ name: 'ai:needs-approval' }] }) }));
    assert.equal(result.outputs.action, 'fix');
  });

  it('skips a second pass on the same head without new feedback', async () => {
    const comments = [bot(`<!-- pr-fix round=1 head=${HEAD} -->`)];
    const result = await fixGate(ctxFor(base), fixRepo({ comments }));
    assert.equal(result.outputs.action, 'skip');
    assert.match(result.summary[0], /no new feedback/);
  });

  it('runs again on the same head when someone else commented since', async () => {
    const comments = [bot(`<!-- pr-fix round=1 head=${HEAD} -->`)];
    const reviews = [{ user: { login: 'alice' }, submitted_at: '2026-01-03T00:00:00Z' }];
    const result = await fixGate(ctxFor(base), fixRepo({ comments, reviews }));
    assert.equal(result.outputs.action, 'fix');
    assert.equal(result.outputs.round, '2');
  });

  it('escalates after max-rounds and ignores markers people posted', async () => {
    const comments = [
      bot(`<!-- pr-fix round=1 head=${OLD} -->`),
      bot(`<!-- pr-fix round=2 head=${OLD} -->`),
      bot(`<!-- pr-fix round=3 head=${OLD} -->`),
      { user: { login: 'mallory', type: 'User' }, body: `<!-- pr-fix escalated -->`, created_at: '2026-01-05T00:00:00Z' }
    ];
    const result = await fixGate(ctxFor(base), fixRepo({ comments }));
    assert.equal(result.outputs.action, 'escalate');
    assert.equal(result.outputs.round, '4');
  });

  it('fails when the token cannot read the Actions runs, instead of taking the head as not clean', async () => {
    const comments = [1, 2, 3].map((round) => bot(`<!-- pr-fix round=${round} head=${OLD} -->`));
    const api = fixRepo({ comments });
    const request = api.request;
    api.request = async (method, path, body) => {
      if (method === 'GET' && path.includes('/actions/runs?head_sha=')) {
        throw Object.assign(new Error(`${method} ${path} failed with 403: Resource not accessible by integration`), { status: 403 });
      }
      return request(method, path, body);
    };
    await assert.rejects(fixGate(ctxFor({ ...base, 'merge-workflow': 'merge-decision.yml' }), api), { status: 403 });
  });

  it('counts rounds again after a bot escalation', async () => {
    const comments = [
      bot(`<!-- pr-fix round=1 head=${OLD} -->`, '2026-01-01T00:00:00Z'),
      bot('<!-- pr-fix escalated -->\nhandoff', '2026-01-02T00:00:00Z')
    ];
    const result = await fixGate(ctxFor(base), fixRepo({ comments }));
    assert.equal(result.outputs.action, 'fix');
    assert.equal(result.outputs.round, '1');
  });

  it('counts rounds again after a bot resume marker when the used-up rounds left no escalation', async () => {
    const comments = [
      bot('<!-- pr-fix escalated -->\nhandoff', '2026-01-01T00:00:00Z'),
      bot(`<!-- pr-fix round=1 head=${OLD} -->`, '2026-01-02T00:00:00Z'),
      bot(`<!-- pr-fix round=2 head=${OLD} -->`, '2026-01-03T00:00:00Z'),
      bot(`<!-- pr-fix round=3 head=${OLD} -->`, '2026-01-04T00:00:00Z')
    ];
    assert.equal((await fixGate(ctxFor(base), fixRepo({ comments }))).outputs.action, 'escalate');
    const resumed = [...comments, bot('<!-- pr-fix resumed -->\n@bob resumed PR Fix', '2026-01-05T00:00:00Z')];
    const result = await fixGate(ctxFor(base), fixRepo({ comments: resumed }));
    assert.equal(result.outputs.action, 'fix');
    assert.equal(result.outputs.round, '1');
  });

  it('ignores a resume marker a person posted', async () => {
    const comments = [
      bot(`<!-- pr-fix round=1 head=${OLD} -->`, '2026-01-02T00:00:00Z'),
      bot(`<!-- pr-fix round=2 head=${OLD} -->`, '2026-01-03T00:00:00Z'),
      bot(`<!-- pr-fix round=3 head=${OLD} -->`, '2026-01-04T00:00:00Z'),
      { user: { login: 'mallory', type: 'User' }, body: '<!-- pr-fix resumed -->', created_at: '2026-01-05T00:00:00Z' }
    ];
    assert.equal((await fixGate(ctxFor(base), fixRepo({ comments }))).outputs.action, 'escalate');
  });

  it('lets a resume lift an escalation when no escalation label is configured', async () => {
    const noLabel = { ...base, 'escalation-label': '' };
    const escalated = [bot('<!-- pr-fix escalated -->\nhandoff', '2026-01-01T00:00:00Z')];
    assert.match((await fixGate(ctxFor(noLabel), fixRepo({ comments: escalated }))).notice, /already escalated/);
    const resumed = [...escalated, bot('<!-- pr-fix resumed -->', '2026-01-02T00:00:00Z')];
    assert.equal((await fixGate(ctxFor(noLabel), fixRepo({ comments: resumed }))).outputs.action, 'fix');
  });

  it('rejects an invalid pull request number', async () => {
    await assert.rejects(fixGate(ctxFor({ ...base, 'pr-number': 'x' }), fixRepo()), /Invalid pull request number/);
  });
});

describe('fix-record and fix-finish', () => {
  it('records the round marker the gate counts', async () => {
    const api = fixRepo();
    await fixRecord(ctxFor({ 'pr-number': '7', round: '2', 'max-rounds': '3', 'start-sha': HEAD, outcome: 'success' }), api);
    const body = api.calls.at(-1).body.body;
    assert.match(body, new RegExp(`<!-- pr-fix round=2 head=${HEAD} -->`));
    assert.match(body, /round 2 of 3/);
  });

  it('records the state of the findings and the refusals, on lines of their own', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pr-gate-'));
    const record = async (text, outcome = 'success') => {
      const file = join(dir, 'out.txt');
      writeFileSync(file, text);
      const api = fixRepo();
      await fixRecord(ctxFor({ 'pr-number': '7', round: '1', 'start-sha': HEAD, outcome, 'output-file': file }), api);
      return api.calls.at(-1).body.body.split('\n');
    };
    try {
      const lines = await record('pr-fix-findings: F-1, F-2\npr-fix-fixed: F-1: added the test\npr-fix-refused: f-2: the caller already checks it\n');
      assert.ok(lines.includes('pr-fix-state: settled findings=2'));
      assert.ok(lines.includes('- refused f-2: the caller already checks it'));
      assert.ok((await record('Done.')).some((line) => /^pr-fix-state: missing findings=0: .*pr-fix-findings/.test(line)));
      assert.ok((await record('pr-fix-findings: none', 'failure')).includes('pr-fix-state: failed findings=0: the fix pass ended failure'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never reads a finding across a line break', () => {
    const report = parseAgentReport('pr-fix-unfixed:\nenvironment is fine\npr-fix-fixed:\nF-1: x\n');
    assert.deepEqual([report.unfixed, report.fixed], [[], []]);
  });

  it('refuses a start sha that is not a commit', async () => {
    await assert.rejects(fixRecord(ctxFor({ 'pr-number': '7', 'start-sha': 'main' }), fixRepo()), /full commit SHA/);
  });

  it('completes the check run from the fix result', async () => {
    const api = fixRepo();
    await fixFinish(ctxFor({ result: 'failure', 'check-run-id': '99', 'check-name': 'PR Fix' }), api);
    assert.equal(api.calls.at(-1).body.conclusion, 'failure');
    await fixFinish(ctxFor({ result: 'success', 'check-run-id': '99' }), api);
    assert.equal(api.calls.at(-1).body.conclusion, 'success');
  });
});

describe('sibling-conflicts', () => {
  const sibling = (number, overrides = {}) => pull({ number, head: { ref: `feature/v1-${number}`, sha: HEAD, repo: { full_name: REPO } }, base: { ref: 'release/v1', sha: OLD }, ...overrides });
  function siblingRepo(pulls, { reads = {}, dispatch = {} } = {}) {
    const seen = {};
    return fakeApi([
      ['GET', /^\/repos\/octo\/app\/pulls\?state=open&base=release%2Fv1&per_page=100$/, pulls],
      ['GET', /^\/repos\/octo\/app\/pulls\/(\d+)$/, (match) => {
        const number = Number(match[1]);
        seen[number] = (seen[number] ?? 0) + 1;
        const answers = reads[number] ?? [{}];
        return { ...pulls.find((item) => item.number === number), ...answers[Math.min(seen[number], answers.length) - 1] };
      }],
      ['GET', /^\/repos\/octo\/app$/, { default_branch: 'main' }],
      ['POST', /^\/repos\/octo\/app\/actions\/workflows\/merge-decision\.yml\/dispatches$/, dispatch]
    ]);
  }
  const ctx = (values = {}) => ctxFor({ 'base-ref': 'release/v1', 'merge-workflow': 'merge-decision.yml', 'branch-prefixes': 'feature/ bugfix/', 'pr-number': '5', ...values });

  it('dispatches the merge decision for each conflicting sibling, once GitHub computed it', async () => {
    const pulls = [sibling(5), sibling(8), sibling(9), sibling(10, { draft: true }), sibling(11, { head: { ref: 'release/x', sha: HEAD, repo: { full_name: REPO } } }), sibling(12, { head: { ref: 'feature/f', sha: HEAD, repo: { full_name: 'fork/app' } } })];
    const api = siblingRepo(pulls, { reads: { 8: [{ mergeable: null }, { mergeable: false, mergeable_state: 'dirty' }], 9: [{ mergeable: true }] } });
    const result = await siblingConflicts(ctx(), api, async () => {});
    const dispatches = api.calls.filter((call) => call.method === 'POST');
    assert.deepEqual(dispatches.map((call) => call.body), [{ ref: 'main', inputs: { pr_number: '8' } }]);
    assert.equal(result.outputs.conflicting, '8');
    assert.ok(!api.calls.some((call) => /pulls\/(5|10|11|12)$/.test(call.path)));
    assert.match(result.summary.join('\n'), /PR #8 conflicts with release\/v1: dispatched merge-decision\.yml/);
  });

  it('dispatches nothing for clean siblings, and the decision for those GitHub has not computed', async () => {
    const api = siblingRepo([sibling(8), sibling(9)], { reads: { 8: [{ mergeable: true }], 9: [{ mergeable: null }] } });
    const result = await siblingConflicts(ctx(), api, async () => {});
    assert.deepEqual(api.calls.filter((call) => call.method === 'POST').map((call) => call.body.inputs.pr_number), ['9']);
    assert.match(result.summary.join('\n'), /#9 merge; dispatching the decision for them too[\s\S]*PR #9 may conflict/);
  });

  it('reports a failed dispatch without failing the others', async () => {
    const api = fakeApi([
      ['GET', /pulls\?state=open/, [sibling(8), sibling(9)]],
      ['GET', /^\/repos\/octo\/app\/pulls\/(\d+)$/, (match) => sibling(Number(match[1]), { mergeable: false })],
      ['GET', /^\/repos\/octo\/app$/, { default_branch: 'main' }],
      ['POST', /dispatches$/, (match, body) => { if (body.inputs.pr_number === '8') throw Object.assign(new Error('nope'), { status: 403 }); return {}; }]
    ]);
    const result = await siblingConflicts(ctx(), api, async () => {});
    assert.match(result.notice, /Could not dispatch merge-decision\.yml for conflicting PR #8 \(403\)/);
    assert.match(result.summary.join('\n'), /PR #9 conflicts/);
  });

  it('needs a base and does nothing without a merge workflow', async () => {
    await assert.rejects(siblingConflicts(ctx({ 'base-ref': '' }), fakeApi([]), async () => {}), /'base-ref' is required/);
    const api = fakeApi([]);
    assert.match((await siblingConflicts(ctx({ 'merge-workflow': '' }), api, async () => {})).summary[0], /No merge workflow/);
    assert.equal(api.calls.length, 0);
    await assert.rejects(siblingConflicts(ctx({ 'merge-workflow': '../x.yml' }), api, async () => {}), /workflow file name/);
  });
});

describe('merge-dispatch', () => {
  const dispatchRepo = (dispatch = {}) => fakeApi([
    ['GET', /^\/repos\/octo\/app$/, { default_branch: 'main' }],
    ['POST', /^\/repos\/octo\/app\/actions\/workflows\/merge-decision\.yml\/dispatches$/, dispatch]
  ]);

  it('dispatches the merge workflow on the default branch', async () => {
    const api = dispatchRepo();
    const result = await mergeDispatch(ctxFor({ 'pr-number': '#7', 'merge-workflow': 'merge-decision.yml' }), api);
    assert.deepEqual(api.calls.at(-1).body, { ref: 'main', inputs: { pr_number: '7' } });
    assert.match(result.summary[0], /Dispatched merge-decision\.yml for PR #7/);
  });

  it('dispatches nothing without a merge workflow', async () => {
    const api = dispatchRepo();
    const result = await mergeDispatch(ctxFor({ 'pr-number': '7' }), api);
    assert.equal(api.calls.length, 0);
    assert.match(result.summary[0], /No merge workflow/);
  });

  it('skips with a notice when the workflow is not on the default branch', async () => {
    const api = fakeApi([['GET', /^\/repos\/octo\/app$/, { default_branch: 'main' }]]);
    const result = await mergeDispatch(ctxFor({ 'pr-number': '7', 'merge-workflow': 'merge-decision.yml' }), api);
    assert.match(result.notice, /not on main/);
  });

  it('fails on dispatch errors other than a missing workflow', async () => {
    const api = dispatchRepo(() => { throw Object.assign(new Error('boom'), { status: 500 }); });
    await assert.rejects(mergeDispatch(ctxFor({ 'pr-number': '7', 'merge-workflow': 'merge-decision.yml' }), api), /boom/);
  });

  it('refuses a workflow that is not a file name', async () => {
    await assert.rejects(mergeDispatch(ctxFor({ 'pr-number': '7', 'merge-workflow': '../x.yml' }), dispatchRepo()), /workflow file name/);
  });
});

describe('feedback-dispatch', () => {
  const feedbackRepo = ({ comments = [], threads = [], dispatch = {} } = {}) => fakeApi([
    ['GET', /^\/repos\/octo\/app\/pulls\/7\/reviews\/5\/comments$/, comments],
    ['POST', /^\/repos\/octo\/app\/actions\/workflows\/[^/]+\/dispatches$/, dispatch]
  ], threads);
  const reviewCtx = (review, values = {}) => ({
    ...ctxFor({ 'fix-workflow': 'pr-fix.yml', 'merge-workflow': 'merge-decision.yml', 'ignore-reply-authors': 'agent[bot]', ...values }),
    eventName: 'pull_request_review',
    event: {
      repository: { default_branch: 'main' },
      review: { id: 5, user: { login: 'agent[bot]', type: 'Bot' }, ...review },
      pull_request: { number: 7, head: { repo: { full_name: REPO } } }
    }
  });
  const dispatched = (api) => api.calls.filter((call) => call.method === 'POST').map((call) => call.path.split('/').at(-2));
  const route = async (review, options = {}, values = {}) => {
    const api = feedbackRepo(options);
    const result = await feedbackDispatch(reviewCtx(review, values), api);
    return { api, result, targets: dispatched(api) };
  };

  it('sends a comment of a bot without a new inline comment to the merge gate, which reads the verdict, whatever its grade', async () => {
    for (const body of ['★★★★★', '★★★★☆\nfix x', '★★★★★\nCovered: a\nNot covered: b', 'No issues found.']) {
      assert.deepEqual((await route({ state: 'commented', body })).targets, ['merge-decision.yml'], body);
    }
  });

  it('sends a new inline comment of a bot, and any comment of a person, to the fixer, whatever the grade', async () => {
    assert.deepEqual((await route({ state: 'commented', body: '★★★★★' }, { comments: [{ id: 1 }] })).targets, ['pr-fix.yml']);
    assert.deepEqual((await route({ state: 'commented', body: '★★★★★', user: { login: 'alice', type: 'User' } })).targets, ['pr-fix.yml']);
  });

  it('keeps changes requested, reply-only, empty, and approved reviews as before', async () => {
    assert.deepEqual((await route({ state: 'changes_requested', body: '' })).targets, ['pr-fix.yml']);
    assert.deepEqual((await route({ state: 'changes_requested', body: '' }, { comments: [{ in_reply_to_id: 2 }] })).targets, ['pr-fix.yml']);
    assert.deepEqual((await route({ state: 'commented', body: '' }, { comments: [{ in_reply_to_id: 2 }] })).targets, []);
    assert.deepEqual((await route({ state: 'commented', body: '' })).targets, []);
    assert.deepEqual((await route({ state: 'approved', body: '' })).targets, ['merge-decision.yml']);
    assert.deepEqual((await route({ state: 'commented', body: 'nit' }, {}, { 'ignore-authors': 'agent[bot]' })).targets, []);
  });

  it('skips forks and reports a workflow missing on the default branch', async () => {
    const api = feedbackRepo();
    const ctx = reviewCtx({ state: 'approved' });
    ctx.event.pull_request.head.repo.full_name = 'evil/app';
    assert.match((await feedbackDispatch(ctx, api)).summary[0], /fork/);
    const missing = fakeApi([], []);
    assert.match((await feedbackDispatch(reviewCtx({ state: 'approved' }), missing)).notice, /not on main/);
  });

  it('dispatches the merge workflow for a successful merge check run', async () => {
    const api = feedbackRepo();
    const ctx = {
      ...ctxFor({ 'merge-workflow': 'merge-decision.yml', 'merge-check-name': 'Code Review' }),
      eventName: 'check_run',
      event: {
        repository: { default_branch: 'main' },
        check_run: { name: 'Code Review', status: 'completed', conclusion: 'success', pull_requests: [
          { number: 7, head: { repo: { id: 1 } }, base: { repo: { id: 1 } } },
          { number: 8, head: { repo: { id: 2 } }, base: { repo: { id: 1 } } }
        ] }
      }
    };
    await feedbackDispatch(ctx, api);
    assert.deepEqual(api.calls.filter((call) => call.method === 'POST').map((call) => call.body.inputs.pr_number), ['7']);
  });
});

describe('quality-join', () => {
  const check = (id, name, conclusion, overrides = {}) => ({
    id, name, status: conclusion ? 'completed' : 'in_progress', conclusion, started_at: `2026-01-0${id % 9 || 1}T00:00:00Z`,
    external_id: String(id), details_url: `https://github.com/octo/app/runs/${id + 900}`, html_url: `https://qa/${id}`, ...overrides
  });
  const runs = {
    9: { path: '.github/workflows/code-review.yml', head_branch: 'main', event: 'workflow_dispatch', run_attempt: 1, repository: { full_name: REPO } },
    11: { path: '.github/workflows/code-review.yml', head_branch: 'main', event: 'workflow_dispatch', run_attempt: 1, repository: { full_name: REPO } },
    21: { path: '.github/workflows/qa.yml', head_branch: 'main', event: 'workflow_dispatch', run_attempt: 1, repository: { full_name: REPO } },
    22: { path: '.github/workflows/qa.yml', head_branch: 'main', event: 'workflow_dispatch', run_attempt: 1, repository: { full_name: REPO } },
    31: { path: '.github/workflows/forged.yml', head_branch: 'feat/x', event: 'pull_request', repository: { full_name: REPO } }
  };
  const joinRepo = ({ pr = pull(), reviewCheck = check(11, 'Code Review', 'success'), qa = [check(21, 'AI QA', 'success')], reviews = [], reviewComments = {}, comments = [], dispatch = {}, verdict = 'approve', artifacts = verdictArtifacts(verdict), permission = 'write' } = {}) => fakeApi([
    ['GET', /^\/repos\/octo\/app\/actions\/runs\/11\/artifacts\?/, artifacts],
    ['GET', /^\/repos\/octo\/app\/actions\/runs\/9\/artifacts\?/, verdictArtifacts('approve')],
    ['GET', /^\/repos\/octo\/app\/collaborators\/[^/]+\/permission$/, { permission, role_name: permission }],
    ['GET', /^\/repos\/octo\/app\/pulls\/7$/, pr],
    ['GET', /^\/repos\/octo\/app$/, { default_branch: 'main' }],
    ['GET', /^\/repos\/octo\/app\/commits\/a{40}\/check-runs\?check_name=Code%20Review/, { check_runs: reviewCheck ? [{ output: verdictOutput(verdict), ...reviewCheck }] : [] }],
    ['GET', /^\/repos\/octo\/app\/commits\/a{40}\/check-runs\?check_name=AI%20QA/, { check_runs: qa }],
    ['GET', /^\/repos\/octo\/app\/actions\/runs\/(\d+)$/, (match) => {
      if (!runs[match[1]]) throw Object.assign(new Error('not found'), { status: 404 });
      return runs[match[1]];
    }],
    ['GET', /^\/repos\/octo\/app\/pulls\/7\/reviews$/, reviews],
    ['GET', /^\/repos\/octo\/app\/pulls\/7\/reviews\/(\d+)\/comments$/, (match) => reviewComments[match[1]] ?? []],
    ['GET', /^\/repos\/octo\/app\/issues\/7\/comments$/, comments],
    ['POST', /^\/repos\/octo\/app\/issues\/7\/comments$/, {}],
    ['POST', /^\/repos\/octo\/app\/actions\/workflows\/[^/]+\/dispatches$/, dispatch]
  ]);
  const values = { 'qa-check-name': 'AI QA', 'fix-workflow': 'pr-fix.yml', 'merge-workflow': 'merge-decision.yml', 'ignore-authors': 'fixer[bot]', 'pr-number': '7' };
  const review = (id, state, body = '', overrides = {}) => ({ id, state, body, commit_id: HEAD, submitted_at: `2026-01-0${id}T00:00:00Z`, user: { login: 'agent[bot]', type: 'Bot' }, ...overrides });
  const person = (login = 'person') => ({ user: { login, type: 'User' } });
  const targets = (api) => api.calls.filter((call) => call.path.endsWith('/dispatches')).map((call) => call.path.split('/').at(-2));
  const markers = (api) => api.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/comments')).map((call) => call.body.body);
  const join = async (options) => {
    const api = joinRepo(options);
    const result = await qualityJoinCommand(ctxFor(values), api);
    return { api, result, targets: targets(api) };
  };

  it('waits until both the code review and QA checks of the head have completed', async () => {
    const reviewRunning = await join({ reviewCheck: check(11, 'Code Review', null), reviews: [review(1, 'APPROVED')] });
    assert.deepEqual(reviewRunning.targets, []);
    assert.match(reviewRunning.result.summary[0], /Waiting for Code Review/);
    const qaRunning = await join({ qa: [check(21, 'AI QA', null)], reviews: [review(1, 'APPROVED')] });
    assert.deepEqual(qaRunning.targets, []);
    assert.match(qaRunning.result.summary[0], /Waiting for AI QA/);
    assert.deepEqual((await join({ qa: [], reviews: [review(1, 'APPROVED')] })).targets, []);
  });

  it('finds the creating run from the external id, since GitHub rewrites the details url of Actions-token checks', async () => {
    const legacy = check(11, 'Code Review', 'success', { external_id: null, details_url: 'https://github.com/octo/app/actions/runs/11' });
    assert.deepEqual((await join({ reviewCheck: legacy, reviews: [review(1, 'APPROVED')] })).targets, ['merge-decision.yml']);
    const rewritten = check(11, 'Code Review', 'success', { external_id: null });
    const untrusted = await join({ reviewCheck: rewritten, reviews: [review(1, 'APPROVED')] });
    assert.deepEqual(untrusted.targets, []);
    assert.match(untrusted.result.summary[0], /Waiting for Code Review/);
  });

  it('dispatches the merge only when the review side and QA both approve', async () => {
    const both = await join({ reviews: [review(1, 'APPROVED')] });
    assert.deepEqual(both.targets, ['merge-decision.yml']);
    assert.match(markers(both.api)[0], new RegExp(`<!-- quality-join head=${HEAD} review-check=11 qa-check=21 reviews=1 -->`));
    assert.deepEqual((await join({ reviews: [review(1, 'COMMENTED', '★★☆☆☆')] })).targets, ['merge-decision.yml'], 'the verdict decides, not the grade');
  });

  it('approves the review side when the reviewer published nothing new on the head', async () => {
    const { api, targets: sent } = await join({ reviews: [review(1, 'CHANGES_REQUESTED', '', { commit_id: OLD })] });
    assert.deepEqual(sent, ['merge-decision.yml']);
    assert.match(markers(api)[0], /reviews=0 -->/);
  });

  it('dispatches one fix when either side asks for changes', async () => {
    const qaFailed = await join({ qa: [check(21, 'AI QA', 'failure')], reviews: [review(1, 'APPROVED')] });
    assert.deepEqual(qaFailed.targets, ['pr-fix.yml']);
    assert.match(markers(qaFailed.api)[0], /findings of AI QA/);
    const reviewFailed = await join({ reviews: [review(1, 'CHANGES_REQUESTED')] });
    assert.deepEqual(reviewFailed.targets, ['pr-fix.yml']);
    assert.match(markers(reviewFailed.api)[0], /changes requested by agent\[bot\]/);
    const bothFailed = await join({ verdict: 'changes', qa: [check(21, 'AI QA', 'failure')], reviews: [review(1, 'COMMENTED', '★★★★★')] });
    assert.match(markers(bothFailed.api)[0], /the review and AI QA/);
  });

  it('never lets replies or a later approval hide a request for changes', async () => {
    const replies = await join({
      reviews: [review(1, 'APPROVED'), review(2, 'COMMENTED', '', person())],
      reviewComments: { 2: [{ in_reply_to_id: 9 }] }
    });
    assert.deepEqual(replies.targets, ['merge-decision.yml'], 'a reply resolving a thread is not a request for changes');
    const overridden = await join({ reviews: [review(1, 'CHANGES_REQUESTED'), review(2, 'APPROVED', '', person())] });
    assert.deepEqual(overridden.targets, ['pr-fix.yml'], "another reviewer's approval never hides a request for changes");
    const changedMind = await join({ reviews: [review(1, 'CHANGES_REQUESTED', '', person()), review(2, 'APPROVED', '', person())] });
    assert.deepEqual(changedMind.targets, ['merge-decision.yml'], 'the same reviewer approving the head later withdraws its request');
    const askedAgain = await join({ reviews: [review(1, 'APPROVED'), review(2, 'CHANGES_REQUESTED')] });
    assert.deepEqual(askedAgain.targets, ['pr-fix.yml']);
    assert.deepEqual((await join({ reviews: [review(1, 'COMMENTED', 'nit', { user: { login: 'fixer[bot]' } })] })).targets, ['merge-decision.yml']);
  });

  it('trusts only check runs of the QA and review workflows dispatched on the default branch', async () => {
    const forged = check(31, 'AI QA', 'success', { started_at: '2026-02-01T00:00:00Z' });
    const result = await join({ qa: [forged, check(21, 'AI QA', 'failure')], reviews: [review(1, 'APPROVED')] });
    assert.deepEqual(result.targets, ['pr-fix.yml']);
    assert.deepEqual((await join({ qa: [check(99, 'AI QA', 'success')], reviews: [review(1, 'APPROVED')] })).targets, []);
    assert.deepEqual((await join({ reviewCheck: check(31, 'Code Review', 'success'), reviews: [review(1, 'APPROVED')] })).targets, []);
  });

  it('decides once per state, again after a QA rerun or a new review, and ignores markers people post', async () => {
    const marker = `<!-- quality-join head=${HEAD} review-check=11 qa-check=21 reviews=1 -->`;
    const repeated = await join({ reviews: [review(1, 'APPROVED')], comments: [{ body: marker, user: { type: 'Bot' } }] });
    assert.deepEqual(repeated.targets, []);
    assert.match(repeated.result.summary[0], /Already joined/);
    assert.deepEqual((await join({ reviews: [review(1, 'APPROVED')], comments: [{ body: marker, user: { type: 'User' } }] })).targets, ['merge-decision.yml']);
    const rerun = await join({ qa: [check(22, 'AI QA', 'success')], reviews: [review(1, 'APPROVED')], comments: [{ body: marker, user: { type: 'Bot' } }] });
    assert.deepEqual(rerun.targets, ['merge-decision.yml']);
    const newer = await join({ reviews: [review(1, 'APPROVED'), review(2, 'CHANGES_REQUESTED', '', person())], comments: [{ body: marker, user: { type: 'Bot' } }] });
    assert.deepEqual(newer.targets, ['pr-fix.yml']);
  });

  it('records nothing when the dispatch fails, so the next join retries it', async () => {
    const api = joinRepo({ reviews: [review(1, 'APPROVED')], dispatch: () => { throw Object.assign(new Error('boom'), { status: 500 }); } });
    await assert.rejects(qualityJoinCommand(ctxFor(values), api), /boom/);
    assert.deepEqual(markers(api), []);
  });

  it('stops on a check without a verdict, and on a closed or fork pull request', async () => {
    const neutral = await join({ qa: [check(21, 'AI QA', 'neutral')], reviews: [review(1, 'APPROVED')] });
    assert.deepEqual(neutral.targets, []);
    assert.match(neutral.result.notice, /without a verdict/);
    const reviewFailed = await join({ reviewCheck: check(11, 'Code Review', 'failure') });
    assert.match(reviewFailed.result.notice, /ended failure/);
    assert.deepEqual((await join({ pr: pull({ state: 'closed' }) })).targets, []);
    assert.deepEqual((await join({ pr: pull({ head: { ref: 'x', sha: HEAD, repo: { full_name: 'evil/app' } } }) })).targets, []);
  });

  it('joins from every review event instead of dispatching directly', async () => {
    const ctx = {
      ...ctxFor(values),
      eventName: 'pull_request_review',
      event: {
        repository: { default_branch: 'main' },
        review: review(5, 'APPROVED'),
        pull_request: { number: 7, head: { repo: { full_name: REPO } } }
      }
    };
    const qaFailed = joinRepo({ qa: [check(21, 'AI QA', 'failure')], reviews: [review(5, 'APPROVED')] });
    await feedbackDispatch(ctx, qaFailed);
    assert.deepEqual(targets(qaFailed), ['pr-fix.yml']);
    const reviewRunning = joinRepo({ reviewCheck: check(11, 'Code Review', null), reviews: [review(5, 'APPROVED')] });
    await feedbackDispatch(ctx, reviewRunning);
    assert.deepEqual(targets(reviewRunning), []);
  });

  it('routes the verdict: changes to the fixer, partial and missing to the gate that hands off', async () => {
    assert.deepEqual((await join({ verdict: 'changes' })).targets, ['pr-fix.yml']);
    for (const options of [{ verdict: 'partial' }, { artifacts: { artifacts: [] } }, { reviewCheck: check(11, 'Code Review', 'success', { output: { summary: 'The AI harness completed the pull request review.' } }) }]) {
      const { api, targets: sent } = await join(options);
      assert.deepEqual(sent, ['merge-decision.yml']);
      assert.match(markers(api)[0], /whose gate hands the pull request to a person/);
    }
  });

  it('counts an approval with a new inline comment as changes, but not one the review started after', async () => {
    const reviewCheck = check(11, 'Code Review', 'success', { started_at: '2026-01-03T00:00:00Z' });
    const options = (id) => ({ reviewCheck, reviews: [review(id, 'COMMENTED', '★★★★★')], reviewComments: { [id]: [{ id: 1 }] } });
    assert.deepEqual((await join(options(4))).targets, ['pr-fix.yml']);
    assert.deepEqual((await join(options(2))).targets, ['merge-decision.yml']);
  });

  it('takes neither the verdict nor an approval once the pull request has another base branch', async () => {
    const retargeted = pull({ base: { ref: 'main', sha: OLD } });
    for (const verdict of ['approve', 'partial']) {
      const { api, targets: sent } = await join({ pr: retargeted, verdict, reviews: [review(5, 'APPROVED', '', person())] });
      assert.deepEqual(sent, ['merge-decision.yml']);
      assert.match(markers(api)[0], /is for the base branch feat\/jira-dev-1, not main, so an approval counts only after a new review/);
    }
    const moved = await join({ pr: pull({ base: { ref: 'feat/jira-dev-1', sha: 'c'.repeat(40) } }) });
    assert.doesNotMatch(markers(moved.api)[0], /base branch/, 'the base branch only moved forward');
  });

  it('lets an approval by a person with write access override the verdict, but never a failed QA', async () => {
    const reviews = [review(5, 'APPROVED', '', person())];
    assert.deepEqual((await join({ verdict: 'changes', reviews })).targets, ['merge-decision.yml']);
    assert.deepEqual((await join({ verdict: 'changes', reviews, permission: 'read' })).targets, ['pr-fix.yml']);
    assert.deepEqual((await join({ verdict: 'changes', reviews, qa: [check(21, 'AI QA', 'failure')] })).targets, ['pr-fix.yml']);
  });

  it('takes the newest review run, so an edited or later check cannot bring back an older verdict', async () => {
    const older = check(11, 'Code Review', 'success', { id: 99, external_id: '9', started_at: '2026-03-01T00:00:00Z', output: verdictOutput('approve') });
    const api = joinRepo({ verdict: 'changes' });
    const request = api.request;
    api.request = async (method, path, body) => {
      const result = await request(method, path, body);
      return path.includes('check_name=Code%20Review') ? { ...result, data: { check_runs: [older, ...result.data.check_runs] } } : result;
    };
    await qualityJoinCommand(ctxFor(values), api);
    assert.deepEqual(targets(api), ['pr-fix.yml']);
  });

  it('classifies a review event without reading grades', () => {
    const byBot = { user: { login: 'agent[bot]', type: 'Bot' } };
    assert.equal(reviewOutcome({ state: 'APPROVED' }).outcome, 'merge');
    assert.equal(reviewOutcome({ state: 'commented', body: '★★★★☆', ...byBot }).outcome, 'merge');
    assert.equal(reviewOutcome({ state: 'commented', body: '★★★★★', ...byBot }, [{ id: 1 }]).outcome, 'fix');
    assert.equal(reviewOutcome({ state: 'commented', body: '★★★★★', user: { login: 'alice', type: 'User' } }).outcome, 'fix');
    assert.equal(reviewOutcome({ state: 'commented', body: '' }).outcome, null);
    assert.equal(reviewOutcome({ state: 'dismissed' }).outcome, null);
  });
});

describe('merge-outcome', () => {
  it('reads the last merge-risk-result line', () => {
    assert.equal(parseMergeOutcome('PR #7: HOLD (risk 3/5)\nmerge-risk-result: held\n'), 'held');
    assert.equal(parseMergeOutcome('merge-risk-result: held\n**merge-risk-result: merged**'), 'merged');
    assert.equal(parseMergeOutcome('PR #7: NOT EVALUATED (not rated)\nmerge-risk-result: not-evaluated'), 'not-evaluated');
  });

  it('falls back to the verdict line of older skills', () => {
    assert.equal(parseMergeOutcome('**PR #7: MERGE (risk 1/5, max 2, auto-merge on)**'), 'merged');
    assert.equal(parseMergeOutcome('PR #7: HOLD (risk 4/5)'), 'held');
    assert.equal(parseMergeOutcome('I could not load the PR.'), 'not-evaluated');
  });

  it('treats a failed harness without a result as not evaluated', () => {
    assert.equal(parseMergeOutcome('PR #7: HOLD (no decision made)', 'failure'), 'not-evaluated');
    assert.equal(parseMergeOutcome('merge-risk-result: merged', 'failure'), 'merged');
  });

  it('reads the harness output file and reports missing output as not evaluated', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'merge-outcome-'));
    try {
      const file = join(dir, 'out');
      writeFileSync(file, 'merge-risk-result: held\n');
      assert.equal((await mergeOutcome(ctxFor({ 'output-file': file, outcome: 'success' }))).outputs.result, 'held');
      const missing = await mergeOutcome(ctxFor({ 'output-file': join(dir, 'none'), outcome: 'failure' }));
      assert.equal(missing.outputs.result, 'not-evaluated');
      assert.match(missing.notice, /could not be evaluated/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function mergeRepo({ pr = pull(), runs = [], checks = [], status = { total_count: 0, state: 'pending' }, reviews = [], comments = [], threads = [], fixRuns = null, reviewComments = [] } = {}) {
  return fakeApi([
    ['GET', /^\/repos\/octo\/app\/pulls\/7\/comments$/, reviewComments],
    ...(fixRuns ? [['GET', /^\/repos\/octo\/app\/actions\/workflows\/pr-fix\.yml\/runs\?/, { workflow_runs: fixRuns }]] : []),
    ['GET', /^\/repos\/octo\/app\/pulls\/7$/, pr],
    ['GET', /^\/repos\/octo\/app\/actions\/runs\?head_sha=/, { workflow_runs: runs }],
    ['GET', /^\/repos\/octo\/app\/commits\/[0-9a-f]+\/check-runs/, { check_runs: checks }],
    ['GET', /^\/repos\/octo\/app\/commits\/[0-9a-f]+\/status$/, status],
    ['GET', /^\/repos\/octo\/app\/pulls\/7\/reviews$/, reviews],
    ['GET', /^\/repos\/octo\/app\/issues\/7\/comments$/, comments],
    ['POST', /^\/repos\/octo\/app\/issues\/7\/comments$/, {}]
  ], threads);
}

const approval = (login, type = 'User', commit = HEAD) => ({ user: { login, type }, state: 'APPROVED', commit_id: commit });
const noSleep = async () => {};

describe('pr-gate outputs', () => {
  it('declares every gate output the reusable workflows read', async () => {
    const { readFile } = await import('node:fs/promises');
    const root = new URL('../../', import.meta.url);
    const action = await readFile(new URL('actions/pr-gate/action.yml', root), 'utf8');
    const declared = new Set([...action.matchAll(/^  ([a-z_]+):\n    description:/gm)].map((match) => match[1]));
    for (const file of ['merge-decision.yml', 'pr-fix.yml']) {
      const workflow = await readFile(new URL(`.github/workflows/${file}`, root), 'utf8');
      for (const [, name] of workflow.matchAll(/steps\.gate\.outputs\.([a-z_]+)/g)) {
        assert.ok(declared.has(name), `${file} reads steps.gate.outputs.${name}, which actions/pr-gate/action.yml does not declare`);
      }
    }
  });
});

describe('expected QA check', () => {
  const decide = (values = {}) => mergeGate(ctxFor({ 'pr-number': '7', 'human-approval-exempt-base-prefixes': 'feat/', ...values }), mergeRepo(), noSleep);

  it('waits and names the missing check, unless the input is empty', async () => {
    for (const [values, name] of [[{}, 'AI QA'], [{ 'qa-check-name': 'auto' }, 'AI QA'], [{ 'qa-check-name': 'E2E' }, 'E2E']]) {
      const { outputs, notice } = await decide(values);
      assert.deepEqual(outputs, { action: 'skip' });
      assert.ok(notice.startsWith(`no QA reported on ${HEAD} (check ${name}); run the QA workflow`), notice);
    }
    assert.equal((await decide({ 'qa-check-name': '' })).outputs.action, 'decide');
  });

  it('joins no review of a feedback dispatch that did not set it', async () => {
    const event = { review: { id: 1, state: 'approved', user: { login: 'bob', type: 'User' } }, pull_request: { number: 7, head: { repo: { full_name: REPO } } }, repository: { default_branch: 'main' } };
    const api = fakeApi([['POST', /\/dispatches$/, {}]]);
    await feedbackDispatch({ ...ctxFor({ 'qa-check-name': 'auto', 'merge-workflow': 'merge-decision.yml' }), eventName: 'pull_request_review', event }, api);
    assert.deepEqual(api.calls.map((call) => call.path), [`/repos/${REPO}/actions/workflows/merge-decision.yml/dispatches`]);
  });
});

describe('merge-gate', () => {
  const base = { 'pr-number': '7', 'branch-prefixes': 'feat/', 'required-human-approvals': '1', 'hold-labels': 'hold', 'qa-check-name': '' };

  it('decides on a task pull request into an exempt base without human approvals', async () => {
    const result = await mergeGate(ctxFor({ ...base, 'human-approval-exempt-base-prefixes': 'feat/' }), mergeRepo(), noSleep);
    assert.equal(result.outputs.action, 'decide');
    assert.equal(result.outputs.required_approvals, '0');
    assert.equal(result.outputs.head_sha, HEAD);
    assert.equal(result.outputs.base_sha, OLD);
  });

  it('keeps human approval for a person, or an author not listed, into an exempt base', async () => {
    const human = pull({ user: { login: 'alice', type: 'User' } });
    const ctx = ctxFor({ ...base, 'human-approval-exempt-base-prefixes': 'feat/' });
    assert.equal((await mergeGate(ctx, mergeRepo({ pr: human }), noSleep)).outputs.required_approvals, '1');
    const listed = ctxFor({ ...base, 'human-approval-exempt-base-prefixes': 'feat/', 'human-approval-exempt-authors': 'other[bot]' });
    assert.equal((await mergeGate(listed, mergeRepo(), noSleep)).outputs.required_approvals, '1');
    const agent = ctxFor({ ...base, 'human-approval-exempt-base-prefixes': 'feat/', 'human-approval-exempt-authors': 'Agent[bot]' });
    assert.equal((await mergeGate(agent, mergeRepo(), noSleep)).outputs.required_approvals, '0');
  });

  it('requests a review when a pull request into the default branch lacks a human approval', async () => {
    const pr = pull({ head: { ref: 'feat/jira-dev-1', sha: HEAD, repo: { full_name: REPO } }, base: { ref: 'master', sha: OLD } });
    const result = await mergeGate(ctxFor({ ...base, 'human-approval-exempt-base-prefixes': 'feat/' }), mergeRepo({ pr, reviews: [approval('agent[bot]', 'Bot')] }), noSleep);
    assert.equal(result.outputs.action, 'skip');
    assert.equal(result.outputs.request_review, 'true');
    assert.equal(result.outputs.required_approvals, '1');
  });

  it('decides once a human approved the head commit', async () => {
    const pr = pull({ base: { ref: 'master', sha: OLD } });
    const result = await mergeGate(ctxFor(base), mergeRepo({ pr, reviews: [approval('alice')] }), noSleep);
    assert.equal(result.outputs.action, 'decide');
  });

  it('needs a human approval of the head commit when an approval label cancels the exemption', async () => {
    const ctx = ctxFor({ ...base, 'human-approval-exempt-base-prefixes': 'feat/', 'approval-labels': 'ai:needs-approval legal' });
    const labelled = pull({ labels: [{ name: 'ai:needs-approval' }] });
    const waiting = await mergeGate(ctx, mergeRepo({ pr: labelled, reviews: [approval('agent[bot]', 'Bot')] }), noSleep);
    assert.equal(waiting.outputs.action, 'skip');
    assert.equal(waiting.outputs.request_review, 'true');
    assert.equal(waiting.outputs.required_approvals, '1');
    assert.match(waiting.summary[0], /the ai:needs-approval label needs one/);
    const stale = await mergeGate(ctx, mergeRepo({ pr: labelled, reviews: [approval('alice', 'User', OLD)] }), noSleep);
    assert.equal(stale.outputs.action, 'skip');
    const approved = await mergeGate(ctx, mergeRepo({ pr: labelled, reviews: [approval('alice')] }), noSleep);
    assert.equal(approved.outputs.action, 'decide');
    const zero = ctxFor({ ...base, 'required-human-approvals': '0', 'approval-labels': 'legal' });
    const legal = await mergeGate(zero, mergeRepo({ pr: pull({ labels: [{ name: 'legal' }] }) }), noSleep);
    assert.equal(legal.outputs.required_approvals, '1');
  });

  it('ignores an approval of an older commit', async () => {
    const pr = pull({ base: { ref: 'master', sha: OLD } });
    const result = await mergeGate(ctxFor(base), mergeRepo({ pr, reviews: [approval('alice', 'User', OLD)] }), noSleep);
    assert.equal(result.outputs.request_review, 'true');
  });

  it('skips on hold labels, foreign prefixes, conflicts, and changes requested', async () => {
    assert.equal((await mergeGate(ctxFor(base), mergeRepo({ pr: pull({ labels: [{ name: 'hold' }] }) }), noSleep)).outputs.action, 'skip');
    assert.equal((await mergeGate(ctxFor({ ...base, 'branch-prefixes': 'ai/' }), mergeRepo(), noSleep)).outputs.action, 'skip');
    assert.equal((await mergeGate(ctxFor(base), mergeRepo({ pr: pull({ mergeable: false }) }), noSleep)).outputs.action, 'skip');
    const reviews = [{ user: { login: 'alice', type: 'User' }, state: 'CHANGES_REQUESTED', commit_id: HEAD }];
    const result = await mergeGate(ctxFor({ ...base, 'human-approval-exempt-base-prefixes': 'feat/' }), mergeRepo({ reviews }), noSleep);
    assert.match(result.summary[0], /changes requested by alice/);
  });

  it('routes a pull request with conflicts to a fix pass, or to a person when no pass can run', async () => {
    const conflicted = pull({ mergeable: false, mergeable_state: 'dirty', labels: [{ name: 'ai:auto-fix' }] });
    const fixCtx = ctxFor({ ...base, 'fix-workflow': 'pr-fix.yml', 'opt-in-label': 'ai:auto-fix', 'escalation-label': 'ai:needs-human' });
    const fix = await mergeGate(fixCtx, mergeRepo({ pr: conflicted, fixRuns: [{ status: 'in_progress' }] }), noSleep);
    assert.equal(fix.outputs.action, 'skip');
    assert.equal(fix.outputs.repair, 'fix');
    assert.match(fix.outputs.repair_reason, /has merge conflicts/);
    assert.equal(fix.outputs.head_sha, HEAD);
    const dispatched = [{ user: { type: 'Bot', login: 'merger[bot]' }, created_at: '2026-01-01T00:00:00Z', body: `<!-- merge-decision repair-dispatched head=${HEAD} -->` }];
    const queued = await mergeGate(fixCtx, mergeRepo({ pr: conflicted, comments: dispatched }), noSleep);
    assert.equal(queued.outputs.repair, undefined);
    assert.match(queued.summary[0], /pr-fix\.yml pass dispatched for/);
    const legacy = [{ ...dispatched[0], body: `<!-- merge-decision conflicts-dispatched head=${HEAD} -->` }];
    assert.equal((await mergeGate(fixCtx, mergeRepo({ pr: conflicted, comments: legacy }), noSleep)).outputs.repair, undefined);
    const forged = [{ ...dispatched[0], user: { type: 'User', login: 'mallory' } }];
    assert.equal((await mergeGate(fixCtx, mergeRepo({ pr: conflicted, comments: forged }), noSleep)).outputs.repair, 'fix');
    const fixedHere = [{ user: { type: 'Bot', login: 'fixer[bot]' }, created_at: '2026-01-01T00:00:00Z', body: `<!-- pr-fix round=1 head=${HEAD} -->` }];
    assert.equal((await mergeGate(fixCtx, mergeRepo({ pr: conflicted, comments: fixedHere, fixRuns: [] }), noSleep)).outputs.repair, 'handoff');
    const escalated = pull({ mergeable: false, labels: [{ name: 'ai:auto-fix' }, { name: 'ai:needs-human' }] });
    assert.equal((await mergeGate(fixCtx, mergeRepo({ pr: escalated, fixRuns: [] }), noSleep)).outputs.repair, 'handoff');
    const optedOut = await mergeGate(fixCtx, mergeRepo({ pr: pull({ mergeable: false }), fixRuns: [] }), noSleep);
    assert.equal(optedOut.outputs.repair, 'handoff');
    assert.match(optedOut.notice, /has merge conflicts/);
    assert.equal((await mergeGate(ctxFor(base), mergeRepo({ pr: conflicted }), noSleep)).outputs.repair, 'handoff');
  });

  it('leaves a conflicting pull request to the fix pass already running on its head', async () => {
    const conflicted = pull({ mergeable: false, mergeable_state: 'dirty', labels: [{ name: 'ai:auto-fix' }] });
    const fixCtx = ctxFor({ ...base, 'fix-workflow': 'pr-fix.yml', 'opt-in-label': 'ai:auto-fix', 'escalation-label': 'ai:needs-human' });
    const running = [{ name: 'PR Fix', status: 'in_progress', app: { id: 1 }, check_suite: { id: 9 } }];
    const result = await mergeGate(fixCtx, mergeRepo({ pr: conflicted, checks: running }), noSleep);
    assert.equal(result.outputs.repair, undefined);
    assert.match(result.summary[0], /the PR Fix pass running on a{40} merges the base/);
    const done = [{ ...running[0], status: 'completed', conclusion: 'success' }];
    assert.equal((await mergeGate(fixCtx, mergeRepo({ pr: conflicted, checks: done }), noSleep)).outputs.repair, 'fix');
  });

  it('sends red CI to a fix pass but a failed AI check or a person\'s request for changes to a person', async () => {
    const optedIn = pull({ labels: [{ name: 'ai:auto-fix' }] });
    const fixCtx = ctxFor({ ...base, 'human-approval-exempt-base-prefixes': 'feat/', 'fix-workflow': 'pr-fix.yml', 'opt-in-label': 'ai:auto-fix' });
    const check = (name, conclusion) => ({ name, status: 'completed', conclusion, app: { id: 1 }, check_suite: { id: 9 } });
    const red = await mergeGate(fixCtx, mergeRepo({ pr: optedIn, checks: [check('tests', 'failure'), check('Code Review', 'success')] }), noSleep);
    assert.equal(red.outputs.repair, 'fix');
    assert.match(red.outputs.repair_reason, /checks not successful .*tests \(failure\)/);
    const review = await mergeGate(fixCtx, mergeRepo({ pr: optedIn, checks: [check('Code Review', 'failure')] }), noSleep);
    assert.equal(review.outputs.repair, 'handoff');
    const statuses = await mergeGate(fixCtx, mergeRepo({ pr: optedIn, status: { total_count: 1, state: 'failure' } }), noSleep);
    assert.equal(statuses.outputs.repair, 'fix');
    const pending = await mergeGate(fixCtx, mergeRepo({ pr: optedIn, status: { total_count: 1, state: 'pending' } }), noSleep);
    assert.equal(pending.outputs.repair, undefined);
    const person = [{ user: { login: 'alice', type: 'User' }, state: 'CHANGES_REQUESTED', commit_id: OLD }];
    const asked = await mergeGate(fixCtx, mergeRepo({ pr: optedIn, reviews: person }), noSleep);
    assert.equal(asked.outputs.repair, 'handoff');
    assert.match(asked.notice, /changes requested by alice/);
    const staleBot = [{ user: { login: 'agent[bot]', type: 'Bot' }, state: 'CHANGES_REQUESTED', commit_id: OLD }];
    assert.equal((await mergeGate(fixCtx, mergeRepo({ pr: optedIn, reviews: staleBot }), noSleep)).outputs.action, 'decide');
    const currentBot = [{ ...staleBot[0], commit_id: HEAD }];
    const answered = await mergeGate(fixCtx, mergeRepo({ pr: optedIn, reviews: currentBot }), noSleep);
    assert.equal(answered.outputs.repair, undefined);
    assert.match(answered.summary[0], /a fix pass on .* answers it/);
    const fixedHere = [{ user: { type: 'Bot', login: 'fixer[bot]' }, created_at: '2026-01-01T00:00:00Z', body: `<!-- pr-fix round=1 head=${HEAD} -->` }];
    assert.equal((await mergeGate(fixCtx, mergeRepo({ pr: optedIn, reviews: currentBot, comments: fixedHere }), noSleep)).outputs.repair, 'handoff');
  });

  it('waits for checks but ignores those of dispatcher runs', async () => {
    const ctx = ctxFor({ ...base, 'human-approval-exempt-base-prefixes': 'feat/' });
    const pending = await mergeGate(ctx, mergeRepo({ checks: [{ name: 'CI', status: 'in_progress', check_suite: { id: 1 } }] }), noSleep);
    assert.match(pending.summary[0], /checks still running/);
    const dispatcher = await mergeGate(ctx, mergeRepo({
      runs: [{ event: 'pull_request_review', check_suite_id: 2 }],
      checks: [{ name: 'PR Feedback', status: 'in_progress', check_suite: { id: 2 } }, { name: 'CI', status: 'completed', conclusion: 'success', check_suite: { id: 1 } }]
    }), noSleep);
    assert.equal(dispatcher.outputs.action, 'decide');
    const failed = await mergeGate(ctx, mergeRepo({ checks: [{ name: 'CI', status: 'completed', conclusion: 'failure', check_suite: { id: 1 } }] }), noSleep);
    assert.match(failed.summary[0], /CI \(failure\)/);
  });

  it('keeps only the newest check run of a workflow: cancelled then success, same name', async () => {
    const ctx = ctxFor({ ...base, 'human-approval-exempt-base-prefixes': 'feat/' });
    const check = (id, conclusion, at, suite) => ({ id, name: 'Quality Checks', status: 'completed', conclusion, started_at: at, app: { id: 15368 }, check_suite: { id: suite } });
    const runs = [{ event: 'pull_request', check_suite_id: 1, path: '.github/workflows/ci.yml' }, { event: 'pull_request', check_suite_id: 2, path: '.github/workflows/ci.yml' }];
    const cancelledThenSuccess = [check(10, 'cancelled', '2026-01-01T00:00:00Z', 1), check(11, 'success', '2026-01-01T00:01:00Z', 2)];
    assert.equal((await mergeGate(ctx, mergeRepo({ runs, checks: cancelledThenSuccess }), noSleep)).outputs.action, 'decide');
    assert.equal((await mergeGate(ctx, mergeRepo({ runs, checks: [...cancelledThenSuccess].reverse() }), noSleep)).outputs.action, 'decide');
    const successThenFailure = [check(10, 'success', '2026-01-01T00:00:00Z', 1), check(11, 'failure', '2026-01-01T00:01:00Z', 2)];
    assert.match((await mergeGate(ctx, mergeRepo({ runs, checks: successThenFailure }), noSleep)).summary[0], /Quality Checks \(failure\)/);
    const sameStart = [check(12, 'success', '2026-01-01T00:00:00Z', 1), check(13, 'cancelled', '2026-01-01T00:00:00Z', 2)];
    assert.match((await mergeGate(ctx, mergeRepo({ runs, checks: sameStart }), noSleep)).summary[0], /cancelled/);
  });

  it('keeps same-named jobs of different workflows apart', async () => {
    const ctx = ctxFor({ ...base, 'human-approval-exempt-base-prefixes': 'feat/' });
    const check = (id, conclusion, at, suite) => ({ id, name: 'build', status: 'completed', conclusion, started_at: at, app: { id: 15368 }, check_suite: { id: suite } });
    const runs = [{ event: 'pull_request', check_suite_id: 1, path: '.github/workflows/lint.yml' }, { event: 'pull_request', check_suite_id: 2, path: '.github/workflows/test.yml' }];
    const checks = [check(10, 'failure', '2026-01-01T00:00:00Z', 1), check(11, 'success', '2026-01-01T00:01:00Z', 2)];
    assert.match((await mergeGate(ctx, mergeRepo({ runs, checks }), noSleep)).summary[0], /build \(failure\)/);
    // Suites without a known workflow run, or of another App, are never merged with each other.
    assert.match((await mergeGate(ctx, mergeRepo({ checks }), noSleep)).summary[0], /build \(failure\)/);
    const otherApp = [check(10, 'failure', '2026-01-01T00:00:00Z', 1), { ...check(11, 'success', '2026-01-01T00:01:00Z', 1), app: { id: 99 } }];
    assert.match((await mergeGate(ctx, mergeRepo({ runs, checks: otherApp }), noSleep)).summary[0], /build \(failure\)/);
  });

  it('hands off unresolved threads unless a fix run is queued for new feedback', async () => {
    const values = { ...base, 'human-approval-exempt-base-prefixes': 'feat/', 'fix-workflow': 'pr-fix.yml', 'opt-in-label': 'ai:auto-fix', 'fix-branch-prefixes': 'feat/', 'max-rounds': '3', 'escalation-label': 'ai:needs-human' };
    const ctx = ctxFor(values);
    const threads = [{ isResolved: false }];
    const round = (n, at = '2026-01-02T00:00:00Z') => bot(`<!-- pr-fix round=${n} head=${OLD} -->`, at);
    const newer = [{ user: { login: 'reviewer[bot]' }, created_at: '2026-01-03T00:00:00Z' }];
    const older = [{ user: { login: 'reviewer[bot]' }, created_at: '2026-01-01T00:00:00Z' }];
    const fixerReply = [{ user: { login: 'fixer[bot]' }, created_at: '2026-01-03T00:00:00Z' }];
    const repo = (options) => mergeRepo({ threads, comments: [round(1)], ...options });
    const idle = await mergeGate(ctx, repo({ reviewComments: newer, fixRuns: [{ status: 'completed' }, { status: 'in_progress' }] }), noSleep);
    assert.equal(idle.outputs.action, 'skip');
    assert.equal(idle.outputs.handoff, 'true');
    assert.match(idle.summary[0], /1 unresolved/);
    for (const status of ['queued', 'pending', 'waiting']) {
      const queued = await mergeGate(ctx, repo({ reviewComments: newer, fixRuns: [{ status }] }), noSleep);
      assert.equal(queued.outputs.handoff, undefined);
      assert.match(queued.summary[0], /pr-fix\.yml run is queued/);
    }
    // A queued run for another pull request: this one has nothing new since its last round.
    for (const reviewComments of [older, fixerReply]) {
      assert.equal((await mergeGate(ctx, repo({ reviewComments, fixRuns: [{ status: 'queued' }] }), noSleep)).outputs.handoff, 'true');
    }
    const missing = await mergeGate(ctx, repo({ reviewComments: newer }), noSleep);
    assert.equal(missing.outputs.handoff, 'true');
    const noFixWorkflow = await mergeGate(ctxFor({ ...values, 'fix-workflow': '' }), repo({ reviewComments: newer }), noSleep);
    assert.equal(noFixWorkflow.outputs.handoff, 'true');
  });

  it('hands off when this pull request could not get the queued fix pass', async () => {
    const values = { ...base, 'human-approval-exempt-base-prefixes': 'feat/', 'fix-workflow': 'pr-fix.yml', 'opt-in-label': 'ai:auto-fix', 'fix-branch-prefixes': 'feat/', 'max-rounds': '3', 'escalation-label': 'ai:needs-human' };
    const threads = [{ isResolved: false }];
    const newer = [{ user: { login: 'reviewer[bot]' }, created_at: '2026-01-09T00:00:00Z' }];
    const fixRuns = [{ status: 'queued' }];
    const round = (n) => bot(`<!-- pr-fix round=${n} head=${OLD} -->`, `2026-01-0${n}T00:00:00Z`);
    const handoff = async (ctxValues, options) => (await mergeGate(ctxFor({ ...values, ...ctxValues }), mergeRepo({ threads, fixRuns, reviewComments: newer, ...options }), noSleep)).outputs.handoff;
    assert.equal(await handoff({}, { comments: [round(1), round(2), round(3)] }), 'true');
    assert.equal(await handoff({}, { pr: pull({ labels: [{ name: 'ai:needs-human' }] }) }), 'true');
    assert.equal(await handoff({ 'fix-branch-prefixes': 'ai/' }), 'true');
    assert.equal(await handoff({ 'ignore-authors': 'reviewer[bot]' }), 'true');
    assert.equal(await handoff({}, { comments: [round(1)] }), undefined);
  });

  it('skips with unresolved threads or a decision already recorded for the head', async () => {
    const ctx = ctxFor({ ...base, 'human-approval-exempt-base-prefixes': 'feat/' });
    assert.match((await mergeGate(ctx, mergeRepo({ threads: [{ isResolved: false }] }), noSleep)).summary[0], /1 unresolved/);
    const comments = [bot(`<!-- merge-decision head=${HEAD} -->`)];
    assert.match((await mergeGate(ctx, mergeRepo({ comments }), noSleep)).summary[0], /already made/);
  });

  it('decides again once after a redecide marker newer than the decision', async () => {
    const ctx = ctxFor({ ...base, 'human-approval-exempt-base-prefixes': 'feat/' });
    const decision = bot(`<!-- merge-decision head=${HEAD} -->`, '2026-01-02T00:00:00Z');
    const redecide = bot('<!-- merge-decision redecide -->\n@alice resumed', '2026-01-03T00:00:00Z');
    assert.equal((await mergeGate(ctx, mergeRepo({ comments: [decision, redecide] }), noSleep)).outputs.action, 'decide');
    const again = bot(`<!-- merge-decision head=${HEAD} -->`, '2026-01-04T00:00:00Z');
    assert.match((await mergeGate(ctx, mergeRepo({ comments: [decision, redecide, again] }), noSleep)).summary[0], /already made/);
    const byPerson = { ...redecide, user: { login: 'mallory', type: 'User' } };
    assert.match((await mergeGate(ctx, mergeRepo({ comments: [decision, byPerson] }), noSleep)).summary[0], /already made/);
  });

  it('retries while GitHub computes mergeability', async () => {
    let calls = 0;
    const api = fakeApi([
      ['GET', /^\/repos\/octo\/app\/pulls\/7$/, () => (++calls < 3 ? pull({ mergeable: null }) : pull())],
      ['GET', /^\/repos\/octo\/app\/actions\/runs\?head_sha=/, { workflow_runs: [] }],
      ['GET', /^\/repos\/octo\/app\/commits\/[0-9a-f]+\/check-runs/, { check_runs: [] }],
      ['GET', /^\/repos\/octo\/app\/commits\/[0-9a-f]+\/status$/, { total_count: 0 }],
      ['GET', /^\/repos\/octo\/app\/pulls\/7\/reviews$/, []],
      ['GET', /^\/repos\/octo\/app\/issues\/7\/comments$/, []]
    ]);
    const result = await mergeGate(ctxFor({ ...base, 'human-approval-exempt-base-prefixes': 'feat/' }), api, noSleep);
    assert.equal(calls, 3);
    assert.equal(result.outputs.action, 'decide');
  });

  it('records the decision marker for the head', async () => {
    const api = mergeRepo();
    await mergeRecord(ctxFor({ 'pr-number': '7', 'head-sha': HEAD }), api);
    assert.match(api.calls.at(-1).body.body, new RegExp(`<!-- merge-decision head=${HEAD} -->`));
  });
});

describe('quality-failure', () => {
  const values = { 'fix-workflow': 'pr-fix.yml', 'branch-prefixes': 'feat/', 'max-rounds': '3', 'escalation-label': 'ai:needs-human', 'opt-in-label': 'ai:auto-fix', 'ignore-jobs': '^Quality Checks$' };
  const workflowRun = (overrides = {}) => ({
    id: 500, name: 'Quality Checks', workflow_id: 9, run_attempt: 1, event: 'pull_request', conclusion: 'failure',
    head_sha: HEAD, head_repository: { full_name: REPO }, html_url: 'https://github.com/octo/app/actions/runs/500',
    pull_requests: [{ number: 7, head: { sha: HEAD } }], ...overrides
  });
  const ctxOf = (run = workflowRun(), extra = {}) => ({ ...ctxFor({ ...values, ...extra }), eventName: 'workflow_run', event: { workflow_run: run } });
  const job = (name, conclusion, steps = []) => ({ name, conclusion, html_url: `https://github.com/octo/app/actions/jobs/${name}`, steps: steps.map(([stepName, stepConclusion]) => ({ name: stepName, conclusion: stepConclusion })) });
  const phpstan = job('Quality Jobs / phpstan', 'failure', [['Set up job', 'success'], ['Run command', 'failure']]);
  const aggregate = job('Quality Checks', 'failure', [['Validate quality result', 'failure']]);

  function qualityRepo({ pr = pull(), comments = [], jobs = [phpstan, aggregate], baseRuns = [], baseJobs = [], fixRuns = [], dispatch = {} } = {}) {
    return fakeApi([
      ['GET', /^\/repos\/octo\/app\/pulls\/7$/, pr],
      ['GET', /^\/repos\/octo\/app\/issues\/7\/comments$/, comments],
      ['GET', /^\/repos\/octo\/app\/commits\/[0-9a-f]+\/check-runs\?check_name=PR%20Fix/, { check_runs: fixRuns }],
      ['GET', /^\/repos\/octo\/app\/actions\/runs\/500\/attempts\/1\/jobs/, { jobs }],
      ['GET', /^\/repos\/octo\/app\/actions\/runs\/600\/attempts\/1\/jobs/, { jobs: baseJobs }],
      ['GET', /^\/repos\/octo\/app\/actions\/workflows\/9\/runs\?branch=feat%2Fjira-dev-1&status=completed/, { workflow_runs: baseRuns }],
      ['GET', /^\/repos\/octo\/app$/, { default_branch: 'main' }],
      ['POST', /^\/repos\/octo\/app\/actions\/workflows\/pr-fix\.yml\/dispatches$/, (match, body) => {
        if (dispatch.status) throw Object.assign(new Error('dispatch failed'), { status: dispatch.status(body) });
        return {};
      }],
      ['POST', /^\/repos\/octo\/app\/issues\/7\/comments$/, {}]
    ]);
  }
  const dispatches = (api) => api.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/dispatches'));

  it('dispatches the fix workflow with the failed jobs as instructions', async () => {
    const api = qualityRepo();
    const result = await qualityFailure(ctxOf(), api);
    assert.equal(result.outputs.action, 'fix');
    assert.equal(result.outputs.round, '1');
    const [call] = dispatches(api);
    assert.equal(call.body.ref, 'main');
    assert.equal(call.body.inputs.pr_number, '7');
    assert.match(call.body.inputs.instructions, /`Quality Jobs \/ phpstan`, failed step `Run command`/);
    assert.match(call.body.inputs.instructions, /gh run view 500 --repo octo\/app --log-failed/);
    assert.doesNotMatch(call.body.inputs.instructions, /Validate quality result/);
    const marker = api.calls.find((item) => item.method === 'POST' && item.path.endsWith('/comments'));
    assert.match(marker.body.body, new RegExp(`<!-- quality-failure dispatched head=${HEAD} -->`));
    assert.match(marker.body.body, /fix round 1 of 3/);
  });

  it('finds the pull request from the commit when the event lists none', async () => {
    const api = qualityRepo();
    api.request = ((request) => async (method, path, body) => (path === `/repos/octo/app/commits/${HEAD}/pulls`
      ? { status: 200, data: [{ number: 8, state: 'closed', head: { sha: HEAD } }, { number: 7, state: 'open', head: { sha: HEAD } }], headers: new Headers() }
      : request(method, path, body)))(api.request);
    const result = await qualityFailure(ctxOf(workflowRun({ pull_requests: [] })), api);
    assert.equal(result.outputs.pr_number, '7');
    assert.equal(result.outputs.action, 'fix');
  });

  it('counts the rounds and still dispatches once they are used up, so PR Fix escalates', async () => {
    const round = (n) => bot(`<!-- pr-fix round=${n} head=${OLD} -->`, `2026-01-0${n}T00:00:00Z`);
    const second = await qualityFailure(ctxOf(), qualityRepo({ comments: [round(1)] }));
    assert.equal(second.outputs.round, '2');
    const api = qualityRepo({ comments: [round(1), round(2), round(3)] });
    const spent = await qualityFailure(ctxOf(), api);
    assert.equal(spent.outputs.action, 'fix');
    assert.equal(dispatches(api).length, 1);
    assert.match(spent.summary[0], /the 3 fix rounds are used up, so it escalates/);
    const reset = await qualityFailure(ctxOf(), qualityRepo({ comments: [round(1), round(2), round(3), bot('<!-- pr-fix escalated -->', '2026-01-05T00:00:00Z')] }));
    assert.equal(reset.outputs.round, '1');
  });

  it('dispatches nothing for a cancelled or successful run, another event, or a fork', async () => {
    for (const run of [workflowRun({ conclusion: 'cancelled' }), workflowRun({ conclusion: 'success' }), workflowRun({ event: 'push' }), workflowRun({ head_repository: { full_name: 'evil/app' } })]) {
      const api = qualityRepo();
      const result = await qualityFailure(ctxOf(run), api);
      assert.equal(result.outputs.action, 'skip');
      assert.equal(api.calls.length, 0);
    }
  });

  it('skips a pull request that is not opted in, escalated, or moved on', async () => {
    const cases = [
      pull({ head: { ref: 'chore/deps', sha: HEAD, repo: { full_name: REPO } } }),
      pull({ labels: [{ name: 'ai:needs-human' }] }),
      pull({ head: { ref: 'feat/jira-dev-1-login', sha: OLD, repo: { full_name: REPO } } })
    ];
    for (const pr of cases) {
      const api = qualityRepo({ pr });
      assert.equal((await qualityFailure(ctxOf(), api)).outputs.action, 'skip');
      assert.equal(dispatches(api).length, 0);
    }
    const labelled = pull({ head: { ref: 'chore/deps', sha: HEAD, repo: { full_name: REPO } }, labels: [{ name: 'ai:auto-fix' }] });
    assert.equal((await qualityFailure(ctxOf(), qualityRepo({ pr: labelled }))).outputs.action, 'fix');
  });

  it('waits for a pass already dispatched or running on the head', async () => {
    for (const comments of [[bot(`<!-- quality-failure dispatched head=${HEAD} -->`)], [bot(`<!-- merge-decision repair-dispatched head=${HEAD} -->`)]]) {
      const api = qualityRepo({ comments });
      assert.match((await qualityFailure(ctxOf(), api)).summary[0], /already dispatched/);
      assert.equal(dispatches(api).length, 0);
    }
    const running = qualityRepo({ fixRuns: [{ status: 'in_progress' }] });
    assert.match((await qualityFailure(ctxOf(), running)).summary[0], /PR Fix pass running/);
    assert.equal(dispatches(running).length, 0);
  });

  it('hands off cancelled, timed-out, and runner failures instead of fixing them', async () => {
    const cases = [
      [[job('Quality Jobs / phpstan', 'cancelled'), aggregate], /without a failed job to fix \(Quality Jobs \/ phpstan \(cancelled\)\)/],
      [[job('E2E', 'timed_out'), phpstan], /cannot repair: E2E \(timed_out\)/],
      [[job('E2E', 'failure', [['Set up job', 'failure']])], /E2E \(failed in Set up job\)/],
      [[job('E2E', 'failure')], /E2E \(failed without a failed step\)/],
      [[aggregate], /without a failed job to fix/]
    ];
    for (const [jobs, reason] of cases) {
      const api = qualityRepo({ jobs });
      const result = await qualityFailure(ctxOf(), api);
      assert.equal(result.outputs.action, 'handoff');
      assert.equal(result.outputs.handoff, 'true');
      assert.match(result.outputs.repair_reason, reason);
      assert.equal(dispatches(api).length, 0);
    }
    const custom = qualityRepo({ jobs: [job('Deploy', 'failure', [['Setup AWS', 'failure']])] });
    assert.equal((await qualityFailure(ctxOf(workflowRun(), { 'infrastructure-steps': '^Setup AWS$' }), custom)).outputs.action, 'handoff');
  });

  it('fixes real failures next to jobs that fail-fast cancelled', async () => {
    const api = qualityRepo({ jobs: [phpstan, job('Quality Jobs / pint', 'cancelled'), aggregate] });
    assert.equal((await qualityFailure(ctxOf(), api)).outputs.action, 'fix');
  });

  it('hands off a failure the base branch already has', async () => {
    const baseRuns = [{ id: 500, conclusion: 'failure' }, { id: 601, conclusion: 'cancelled' }, { id: 600, conclusion: 'failure', html_url: 'https://github.com/octo/app/actions/runs/600' }];
    const api = qualityRepo({ baseRuns, baseJobs: [phpstan, aggregate] });
    const result = await qualityFailure(ctxOf(), api);
    assert.equal(result.outputs.action, 'handoff');
    assert.match(result.outputs.repair_reason, /Quality Jobs \/ phpstan, which already fail on feat\/jira-dev-1 \(https:\/\/github\.com\/octo\/app\/actions\/runs\/600\)/);
    assert.equal(dispatches(api).length, 0);
    // Another job failing on the base (only the aggregate job is shared) leaves this failure to a fix pass.
    const other = qualityRepo({ baseRuns, baseJobs: [job('Quality Jobs / pint', 'failure', [['Run command', 'failure']]), aggregate] });
    assert.equal((await qualityFailure(ctxOf(), other)).outputs.action, 'fix');
    const green = qualityRepo({ baseRuns: [{ id: 600, conclusion: 'success' }] });
    assert.equal((await qualityFailure(ctxOf(), green)).outputs.action, 'fix');
  });

  it('hands off a head a fix pass already ran on, once', async () => {
    const ran = bot(`<!-- pr-fix round=1 head=${HEAD} -->`);
    const api = qualityRepo({ comments: [ran] });
    const result = await qualityFailure(ctxOf(), api);
    assert.equal(result.outputs.action, 'handoff');
    assert.match(result.outputs.repair_reason, /a fix pass already ran on/);
    const handedOff = qualityRepo({ comments: [ran, bot(`<!-- quality-failure handoff head=${HEAD} -->\n@alice`)] });
    assert.match((await qualityFailure(ctxOf(), handedOff)).summary[0], /already handed off/);
  });

  it('retries without instructions for a caller without that input, and hands off when the workflow is missing', async () => {
    const api = qualityRepo({ dispatch: { status: (body) => (body.inputs.instructions ? 422 : null) } });
    api.request = ((request) => async (method, path, body) => {
      if (method === 'POST' && path.endsWith('/dispatches') && !body.inputs.instructions) {
        api.calls.push({ method, path, body });
        return { status: 204, data: {}, headers: new Headers() };
      }
      return request(method, path, body);
    })(api.request);
    assert.equal((await qualityFailure(ctxOf(), api)).outputs.action, 'fix');
    assert.deepEqual(dispatches(api).map((call) => Object.keys(call.body.inputs)), [['pr_number', 'instructions'], ['pr_number']]);
    const missing = qualityRepo({ dispatch: { status: () => 404 } });
    const result = await qualityFailure(ctxOf(), missing);
    assert.equal(result.outputs.action, 'handoff');
    assert.match(result.outputs.repair_reason, /pr-fix\.yml is not on main/);
  });

  it('lets merge-gate wait for the pass it dispatched', async () => {
    const values = { 'pr-number': '7', 'human-approval-exempt-base-prefixes': 'feat/', 'fix-workflow': 'pr-fix.yml', 'fix-branch-prefixes': 'feat/' };
    const api = fakeApi([
      ['GET', /^\/repos\/octo\/app\/pulls\/7$/, pull()],
      ['GET', /^\/repos\/octo\/app\/actions\/runs\?head_sha=/, { workflow_runs: [] }],
      ['GET', /^\/repos\/octo\/app\/commits\/[0-9a-f]+\/check-runs/, { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'failure', check_suite: { id: 1 } }] }],
      ['GET', /^\/repos\/octo\/app\/pulls\/7\/reviews$/, []],
      ['GET', /^\/repos\/octo\/app\/issues\/7\/comments$/, [bot(`<!-- quality-failure dispatched head=${HEAD} -->`)]]
    ]);
    const result = await mergeGate(ctxFor(values), api, async () => {});
    assert.equal(result.outputs.repair, undefined);
    assert.match(result.summary[0], /pass dispatched for/);
  });
});

describe('qa-scope', () => {
  const RUN_PATHS = 'src/** prisma/** Dockerfile package.json !src/**/*.md';
  const file = (filename, extra = {}) => ({ filename, status: 'modified', ...extra });
  function scopeRepo({ files = [], pr = pull({ changed_files: files.length }), aheadBy = 2, compare, listFiles } = {}) {
    return fakeApi([
      ['GET', /^\/repos\/octo\/app\/pulls\/7$/, pr],
      ['GET', /^\/repos\/octo\/app\/pulls\/7\/files/, listFiles ?? files],
      ['GET', /^\/repos\/octo\/app$/, { default_branch: 'main' }],
      ['GET', /^\/repos\/octo\/app\/compare\/main\.\.\.a{40}$/, compare ?? { ahead_by: aheadBy, status: aheadBy ? 'diverged' : 'behind' }]
    ]);
  }
  const scope = (values, api) => qaScope(ctxFor({ 'pr-number': '7', ...values }), api);

  it('matches globs like the workflow path filters', () => {
    assert.ok(globToRegExp('src/**').test('src/app/page.tsx'));
    assert.ok(globToRegExp('**/*.sql').test('prisma/migrations/1/migration.sql'));
    assert.ok(globToRegExp('**/*.sql').test('seed.sql'));
    assert.ok(globToRegExp('src/**/route.ts').test('src/route.ts'));
    assert.ok(globToRegExp('*.config.{ts,mjs}').test('next.config.ts'));
    assert.ok(globToRegExp('Dockerfile*').test('Dockerfile.ci'));
    assert.ok(globToRegExp('file?.[jt]s').test('file1.ts'));
    assert.ok(!globToRegExp('*.ts').test('src/app.ts'), '* stays in one directory');
    assert.ok(!globToRegExp('src/*').test('src/app/page.tsx'));
    assert.ok(!globToRegExp('package.json').test('packageXjson'), 'dots are literal');
    assert.ok(!globToRegExp('src/**').test('docs/src/a.md'), 'anchored at the root');
  });

  it('lets a later ! pattern take paths out and a later pattern put them back', () => {
    const inScope = pathMatcher(['src/**', '!src/**/*.test.ts', 'src/critical/*.test.ts', './Dockerfile']);
    assert.ok(inScope('src/app.ts'));
    assert.ok(!inScope('src/lib/app.test.ts'));
    assert.ok(inScope('src/critical/pay.test.ts'));
    assert.ok(inScope('Dockerfile'));
    assert.ok(!inScope('docs/readme.md'));
  });

  it('runs QA when a changed file matches run-paths', async () => {
    const result = await scope({ 'run-paths': RUN_PATHS }, scopeRepo({ files: [file('CHANGELOG.md'), file('src/app/page.tsx')] }));
    assert.equal(result.outputs.action, 'run');
    assert.equal(result.outputs.result, 'run');
    assert.match(result.outputs.reason, /changes src\/app\/page\.tsx/);
  });

  it('skips QA when no changed file matches run-paths', async () => {
    const files = [file('CHANGELOG.md'), file('.github/workflows/qa.yml'), file('docs/flows.md'), file('src/app/README.md')];
    const result = await scope({ 'run-paths': RUN_PATHS }, scopeRepo({ files }));
    assert.equal(result.outputs.action, 'skip');
    assert.equal(result.outputs.result, 'no-runtime-changes');
    assert.match(result.outputs.reason, /none of the 4 files/);
    assert.ok(result.notice);
  });

  it('checks both names of a renamed file', async () => {
    const into = await scope({ 'run-paths': RUN_PATHS }, scopeRepo({ files: [file('docs/old.ts', { status: 'renamed', previous_filename: 'src/old.ts' })] }));
    assert.equal(into.outputs.action, 'run');
    assert.match(into.outputs.reason, /src\/old\.ts/);
    const out = await scope({ 'run-paths': RUN_PATHS }, scopeRepo({ files: [file('src/new.ts', { status: 'renamed', previous_filename: 'lib/new.ts' })] }));
    assert.equal(out.outputs.action, 'run');
  });

  it('reads every page of the files API', async () => {
    const pages = {
      1: Array.from({ length: 100 }, (_, index) => file(`docs/page-${index}.md`)),
      2: [file('docs/last.md'), file('prisma/schema.prisma')]
    };
    const requests = [];
    const fetchImpl = async (url) => {
      requests.push(String(url));
      const path = new URL(url).pathname;
      let body;
      const headers = new Headers({ 'content-type': 'application/json' });
      if (path === '/repos/octo/app/pulls/7') body = pull({ changed_files: 102 });
      else if (path === '/repos/octo/app/pulls/7/files') {
        const page = Number(new URL(url).searchParams.get('page') ?? 1);
        body = pages[page];
        if (page === 1) headers.set('link', '<https://api.github.com/repos/octo/app/pulls/7/files?per_page=100&page=2>; rel="next"');
      }
      return new Response(JSON.stringify(body), { status: body ? 200 : 404, headers });
    };
    const api = createClient({ token: 't', fetchImpl, sleep: async () => {} });
    const result = await scope({ 'run-paths': RUN_PATHS }, api);
    assert.equal(result.outputs.action, 'run');
    assert.match(result.outputs.reason, /prisma\/schema\.prisma/);
    assert.equal(requests.filter((url) => url.includes('/files')).length, 2);
  });

  it('runs every pull request when neither input is set', async () => {
    const api = scopeRepo({ files: [file('CHANGELOG.md')] });
    const result = await scope({}, api);
    assert.equal(result.outputs.action, 'run');
    assert.equal(api.calls.length, 0, 'no API call');
  });

  it('skips a pull request whose commits are all on the default branch', async () => {
    const api = scopeRepo({ files: [file('src/app.ts')], aheadBy: 0 });
    const result = await scope({ 'run-paths': RUN_PATHS, 'skip-synced-from-default': 'true' }, api);
    assert.equal(result.outputs.action, 'skip');
    assert.equal(result.outputs.result, 'synced');
    assert.match(result.outputs.reason, /already on main/);
    assert.ok(!api.calls.some((call) => call.path.includes('/files')), 'no files listed');
  });

  it('runs a synced-skip pull request that brings its own commits', async () => {
    const result = await scope({ 'skip-synced-from-default': 'true' }, scopeRepo({ files: [file('CHANGELOG.md')], aheadBy: 1 }));
    assert.equal(result.outputs.action, 'run');
    assert.match(result.outputs.reason, /not on the default branch/);
  });

  it('never compares with the default branch without skip-synced-from-default', async () => {
    const api = scopeRepo({ files: [file('src/app.ts')], aheadBy: 0 });
    assert.equal((await scope({ 'run-paths': RUN_PATHS }, api)).outputs.action, 'run');
    assert.ok(!api.calls.some((call) => call.path.includes('/compare/')));
  });

  it('runs QA when the files API fails', async () => {
    const listFiles = () => { throw Object.assign(new Error('GET files failed with 502'), { status: 502 }); };
    const result = await scope({ 'run-paths': RUN_PATHS }, scopeRepo({ listFiles, pr: pull({ changed_files: 1 }) }));
    assert.equal(result.outputs.action, 'run');
    assert.match(result.outputs.reason, /could not list the files/);
  });

  it('runs QA when the files list is cut short', async () => {
    const result = await scope({ 'run-paths': RUN_PATHS }, scopeRepo({ files: [file('docs/a.md')], pr: pull({ changed_files: 3500 }) }));
    assert.equal(result.outputs.action, 'run');
    assert.match(result.outputs.reason, /listed 1 of the 3500 files/);
  });

  it('falls back to run-paths when the comparison fails', async () => {
    const compare = () => { throw Object.assign(new Error('GET compare failed with 500'), { status: 500 }); };
    const skipped = await scope({ 'run-paths': RUN_PATHS, 'skip-synced-from-default': 'true' }, scopeRepo({ files: [file('docs/a.md')], compare }));
    assert.equal(skipped.outputs.result, 'no-runtime-changes');
    const only = await scope({ 'skip-synced-from-default': 'true' }, scopeRepo({ files: [file('docs/a.md')], compare }));
    assert.equal(only.outputs.action, 'run');
    assert.match(only.outputs.reason, /could not compare/);
  });

  it('is wired into qa.yml before any expensive job, failing open', async () => {
    const { readFile } = await import('node:fs/promises');
    const workflow = await readFile(new URL('../../.github/workflows/qa.yml', import.meta.url), 'utf8');
    const step = workflow.indexOf('- name: Check the QA scope');
    assert.ok(step > 0 && step < workflow.indexOf('\n  qa:\n'), 'in start-qa');
    const block = workflow.slice(step, workflow.indexOf('\n\n', step));
    assert.match(block, /continue-on-error: true/);
    assert.match(block, /command: qa-scope/);
    assert.match(workflow, /skip: \$\{\{ steps\.start\.outputs\.skip == 'true' \|\| steps\.scope\.outputs\.action == 'skip' \}\}/);
    assert.match(workflow, /'no-runtime-changes': `\$\{name\} skipped: no runtime changes`/);
  });
});

describe('risk-based human approval', () => {
  const base = { 'pr-number': '7', 'branch-prefixes': 'feat/', 'required-human-approvals': '1', 'hold-labels': 'hold', 'human-approval-exempt-base-prefixes': 'release/', 'human-approval-min-risk': '4', 'qa-check-name': '' };
  const release = (overrides = {}) => pull({ base: { ref: 'release/v1', sha: OLD }, ...overrides });

  it('lets the decision run on an exempt base whoever the author is, and passes the threshold on', async () => {
    for (const user of [{ login: 'agent[bot]', type: 'Bot' }, { login: 'alice', type: 'User' }]) {
      const result = await mergeGate(ctxFor(base), mergeRepo({ pr: release({ user }) }), noSleep);
      assert.equal(result.outputs.action, 'decide');
      assert.equal(result.outputs.required_approvals, '0');
      assert.equal(result.outputs.risk_min, '4');
      assert.equal(result.outputs.risk_approvals, '1');
    }
  });

  it('still needs the approval before the decision on main, or any base that is not exempt', async () => {
    const main = pull({ base: { ref: 'main', sha: OLD } });
    const result = await mergeGate(ctxFor(base), mergeRepo({ pr: main }), noSleep);
    assert.equal(result.outputs.action, 'skip');
    assert.equal(result.outputs.request_review, 'true');
    assert.equal(result.outputs.required_approvals, '1');
    assert.equal(result.outputs.risk_min, undefined);
    const approved = await mergeGate(ctxFor(base), mergeRepo({ pr: main, reviews: [approval('alice')] }), noSleep);
    assert.equal(approved.outputs.action, 'decide');
    assert.equal(approved.outputs.risk_min, undefined);
  });

  it('keeps the approval label and the hold labels in force', async () => {
    const labelled = release({ labels: [{ name: 'ai:needs-approval' }] });
    const waiting = await mergeGate(ctxFor({ ...base, 'approval-labels': 'ai:needs-approval' }), mergeRepo({ pr: labelled }), noSleep);
    assert.equal(waiting.outputs.action, 'skip');
    assert.equal(waiting.outputs.request_review, 'true');
    assert.equal((await mergeGate(ctxFor(base), mergeRepo({ pr: release({ labels: [{ name: 'hold' }] }) }), noSleep)).outputs.action, 'skip');
  });

  it('keeps the current behavior without the threshold', async () => {
    const human = release({ user: { login: 'alice', type: 'User' } });
    const result = await mergeGate(ctxFor({ ...base, 'human-approval-min-risk': '' }), mergeRepo({ pr: human }), noSleep);
    assert.equal(result.outputs.action, 'skip');
    assert.equal(result.outputs.required_approvals, '1');
    assert.equal(result.outputs.request_review, 'true');
  });

  it('rejects a threshold outside 1-5', async () => {
    await assert.rejects(mergeGate(ctxFor({ ...base, 'human-approval-min-risk': '6' }), mergeRepo({ pr: release() }), noSleep), /1 to 5/);
  });

  it('reads whether a held decision waits for the approval', () => {
    assert.equal(parseHumanApproval('x\nmerge-risk-human-approval: required\nmerge-risk-result: held', 'held'), 'required');
    assert.equal(parseHumanApproval('**merge-risk-human-approval: not-required**', 'held'), 'not-required');
    assert.equal(parseHumanApproval('merge-risk-human-approval: required', 'merged'), '');
    assert.equal(parseHumanApproval('merge-risk-result: held', 'held'), '');
  });

  it('outputs human_approval from the harness output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pr-gate-'));
    try {
      const file = join(dir, 'out.txt');
      writeFileSync(file, 'PR #7: HOLD\nmerge-risk-human-approval: required\nmerge-risk-result: held\n');
      const result = await mergeOutcome(ctxFor({ 'output-file': file }));
      assert.deepEqual(result.outputs, { result: 'held', human_approval: 'required' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('conflict rounds', () => {
  const base = { 'pr-number': '7', 'branch-prefixes': 'feat/', 'max-rounds': '3', 'max-rounds-hard': '3', 'max-conflict-rounds': '2', 'escalation-label': 'ai:needs-human', 'opt-in-label': 'ai:auto-fix' };
  const conflicted = pull({ mergeable: false, mergeable_state: 'dirty' });
  const round = (n, at = '2026-01-02T00:00:00Z', head = OLD) => bot(`<!-- pr-fix round=${n} head=${head} -->`, at);
  const conflictRound = (n, at = '2026-01-02T00:00:00Z', head = OLD) => bot(`<!-- pr-fix conflict-round=${n} head=${head} -->`, at);

  it('counts conflict passes apart from the fix rounds', async () => {
    const used = [round(1), round(2), round(3)];
    const result = await fixGate(ctxFor(base), fixRepo({ pr: conflicted, comments: used }), async () => {});
    assert.deepEqual([result.outputs.action, result.outputs.kind, result.outputs.round, result.outputs.conflicting], ['fix', 'conflict', '1', 'true']);
    const second = await fixGate(ctxFor(base), fixRepo({ pr: conflicted, comments: [...used, conflictRound(1)] }), async () => {});
    assert.deepEqual([second.outputs.action, second.outputs.round], ['fix', '2']);
  });

  it('does not spend fix rounds on a conflict pass', async () => {
    const result = await fixGate(ctxFor({ ...base, 'max-rounds': '1' }), fixRepo({ comments: [conflictRound(1), conflictRound(2)] }));
    assert.deepEqual([result.outputs.action, result.outputs.kind, result.outputs.round], ['fix', 'fix', '1']);
  });

  it('escalates a conflict once the conflict rounds are used, whatever the fix rounds', async () => {
    const result = await fixGate(ctxFor(base), fixRepo({ pr: conflicted, comments: [conflictRound(1), conflictRound(2)] }), async () => {});
    assert.equal(result.outputs.action, 'escalate');
    assert.equal(result.outputs.kind, 'conflict');
    assert.match(result.summary[0], /2 conflict fix rounds/);
    const fixes = await fixGate(ctxFor(base), fixRepo({ comments: [round(1), round(2), round(3)] }));
    assert.deepEqual([fixes.outputs.action, fixes.outputs.kind], ['escalate', 'fix']);
  });

  it('restarts the conflict rounds after an escalation or a resume', async () => {
    const comments = [conflictRound(1, '2026-01-01T00:00:00Z'), conflictRound(2, '2026-01-01T01:00:00Z'), bot('<!-- pr-fix resumed -->', '2026-01-02T00:00:00Z')];
    const result = await fixGate(ctxFor(base), fixRepo({ pr: conflicted, comments }), async () => {});
    assert.deepEqual([result.outputs.action, result.outputs.round], ['fix', '1']);
  });

  it('records the conflict round with the conflicted files', async () => {
    const api = fixRepo();
    await fixRecord(ctxFor({ 'pr-number': '7', round: '2', kind: 'conflict', 'max-conflict-rounds': '2', 'start-sha': HEAD, outcome: 'success', 'conflict-files': 'src/a.ts docs/b.md' }), api);
    const body = api.calls.at(-1).body.body;
    assert.match(body, new RegExp(`^<!-- pr-fix conflict-round=2 head=${HEAD} -->`));
    assert.match(body, /conflict round 2 of 2/);
    assert.match(body, /`src\/a\.ts`, `docs\/b\.md`/);
    assert.doesNotMatch(body, /pr-fix round=/);
  });

  it('lets the merge decision dispatch a conflict pass while conflict rounds are left, and hands off after', async () => {
    const optedIn = pull({ mergeable: false, mergeable_state: 'dirty', labels: [{ name: 'ai:auto-fix' }] });
    const values = { 'pr-number': '7', 'branch-prefixes': 'feat/', 'fix-workflow': 'pr-fix.yml', 'opt-in-label': 'ai:auto-fix', 'escalation-label': 'ai:needs-human', 'max-rounds': '3', 'max-conflict-rounds': '2' };
    const spent = [round(1), round(2), round(3)];
    const fix = await mergeGate(ctxFor(values), mergeRepo({ pr: optedIn, comments: spent, fixRuns: [] }), noSleep);
    assert.equal(fix.outputs.repair, 'fix');
    const used = [conflictRound(1), conflictRound(2)];
    const handoff = await mergeGate(ctxFor(values), mergeRepo({ pr: optedIn, comments: used, fixRuns: [] }), noSleep);
    assert.equal(handoff.outputs.repair, 'handoff');
    const here = await mergeGate(ctxFor(values), mergeRepo({ pr: optedIn, comments: [conflictRound(1, '2026-01-02T00:00:00Z', HEAD)], fixRuns: [] }), noSleep);
    assert.equal(here.outputs.repair, 'handoff');
  });
});

describe('fix-no-change', () => {
  const values = { 'pr-number': '7', 'start-sha': HEAD, 'check-name': 'PR Fix' };
  const check = (name, conclusion, status = 'completed') => ({ name, status, conclusion, app: { id: 1 }, check_suite: { id: 9 } });
  const repo = ({ pr = pull(), checks = [] } = {}) => mergeRepo({ pr, checks });
  const output = (text) => {
    const dir = mkdtempSync(join(tmpdir(), 'pr-gate-'));
    const file = join(dir, 'out.txt');
    writeFileSync(file, text);
    return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  };

  it('posts the marker with the red checks and the classification of what was left', async () => {
    const out = output('Done.\npr-fix-unfixed: environment: ENV-1: the scenario needs the SEFIN Lambda\n');
    try {
      const api = repo({ checks: [check('AI QA', 'failure'), check('Quality Checks', 'success'), check('PR Fix', null, 'in_progress')] });
      const result = await fixNoChange(ctxFor({ ...values, 'output-file': out.file }), api);
      assert.deepEqual(result.outputs, { 'no-change': 'true', classification: 'environment' });
      const body = api.calls.find((call) => call.method === 'POST').body.body;
      assert.match(body, /^<!-- pr-fix no-change -->\n/);
      assert.match(body, /AI QA \(failure\)/);
      assert.match(body, /\*\*environment\*\*/);
      assert.match(body, /- environment: ENV-1: the scenario needs the SEFIN Lambda/);
      assert.doesNotMatch(body, /Quality Checks/);
    } finally {
      out.cleanup();
    }
  });

  it('classifies mixed and unclassified findings', async () => {
    const out = output('pr-fix-unfixed: environment: a\npr-fix-unfixed: defect: b\n');
    try {
      const mixed = await fixNoChange(ctxFor({ ...values, 'output-file': out.file }), repo({ checks: [check('AI QA', 'failure')] }));
      assert.equal(mixed.outputs.classification, 'mixed');
    } finally {
      out.cleanup();
    }
    const none = await fixNoChange(ctxFor({ ...values, 'output-file': '/nonexistent/out.txt' }), repo({ checks: [check('AI QA', 'failure')] }));
    assert.equal(none.outputs.classification, 'unclassified');
  });

  it('posts nothing when the pass pushed or no check is red', async () => {
    const pushed = repo({ pr: pull({ head: { ref: 'feat/x', sha: OLD, repo: { full_name: REPO } } }), checks: [check('AI QA', 'failure')] });
    assert.equal((await fixNoChange(ctxFor(values), pushed)).outputs['no-change'], 'false');
    assert.equal(pushed.calls.some((call) => call.method === 'POST'), false);
    const green = repo({ checks: [check('AI QA', 'success')] });
    assert.equal((await fixNoChange(ctxFor(values), green)).outputs['no-change'], 'false');
    assert.equal(green.calls.some((call) => call.method === 'POST'), false);
  });
});

describe('rounds with a progress budget', () => {
  const base = { 'pr-number': '7', 'branch-prefixes': 'feat/', 'max-rounds': '3', 'max-rounds-hard': '6', 'escalation-label': 'ai:needs-human', 'opt-in-label': 'ai:auto-fix', 'merge-workflow': 'merge-decision.yml' };
  const NEW = 'c'.repeat(40);
  const check = (name, conclusion, status = 'completed') => ({ name, status, conclusion, app: { id: 1 }, check_suite: { id: 9 } });
  const round = (n) => bot(`<!-- pr-fix round=${n} head=${OLD} -->`, `2026-01-0${n}T00:00:00Z`);
  const progress = (n, { start = OLD, end = NEW, mode = 'normal', open = [], question = '' } = {}) =>
    bot(`<!-- pr-fix progress round=${n} start=${start} end=${end} mode=${mode} open=${open.join(',')} -->${question ? `\npr-fix-question: ${question}` : ''}`, `2026-01-0${n}T00:00:01Z`);
  const repo = ({ comments = [], checks = [], threads = [] } = {}) => {
    const api = fakeApi([
      ['GET', /^\/repos\/octo\/app\/pulls\/7$/, pull({ labels: [{ name: 'ai:auto-fix' }] })],
      ['GET', /^\/repos\/octo\/app\/issues\/7\/comments$/, comments],
      ['GET', /^\/repos\/octo\/app\/pulls\/7\/reviews$/, []],
      ['GET', /^\/repos\/octo\/app\/pulls\/7\/comments$/, []],
      ['GET', /^\/repos\/octo\/app\/actions\/runs\?head_sha=/, { workflow_runs: [] }],
      ['GET', /^\/repos\/octo\/app\/commits\/[0-9a-f]+\/check-runs/, { check_runs: checks }],
      ['POST', /^\/repos\/octo\/app\/check-runs$/, { id: 99 }]
    ], threads);
    return api;
  };
  const gate = (values, options) => fixGate(ctxFor({ ...base, ...values }), repo(options), async () => {});
  const used = [round(1), round(2), round(3)];

  it('dispatches the merge decision instead of escalating when the head is clean', async () => {
    const clean = await gate({}, { comments: used, checks: [check('Quality Checks', 'success'), check('Code Review', 'success'), check('AI QA', 'success')] });
    assert.deepEqual([clean.outputs.action, clean.outputs.head_sha], ['merge', HEAD]);
    for (const options of [{ checks: [check('AI QA', 'failure')] }, { checks: [check('AI QA', 'success', 'in_progress')] }, { checks: [] }, { checks: [check('AI QA', 'success')], threads: [{ isResolved: false }] }]) {
      assert.notEqual((await gate({}, { comments: used, ...options })).outputs.action, 'merge');
    }
    assert.notEqual((await gate({ 'merge-workflow': '' }, { comments: used, checks: [check('AI QA', 'success')] })).outputs.action, 'merge');
  });

  it('runs a diagnostic round after the normal ones, then needs progress', async () => {
    const red = [check('AI QA', 'failure')];
    const first = await gate({}, { comments: [...used, progress(3, { open: ['a', 'b'] })], checks: red });
    assert.deepEqual([first.outputs.action, first.outputs.mode, first.outputs.round], ['fix', 'diagnostic', '4']);
    const diagnosed = [...used, progress(3, { open: ['a', 'b'] }), progress(4, { mode: 'diagnostic', open: ['c'] }), bot(`<!-- pr-fix round=4 head=${OLD} -->`, '2026-01-04T00:00:00Z')];
    const more = await gate({}, { comments: diagnosed, checks: red });
    assert.deepEqual([more.outputs.action, more.outputs.mode], ['fix', 'diagnostic']);
    const stuck = [...used, progress(3, { open: ['a', 'b'] }), progress(4, { mode: 'diagnostic', start: OLD, end: OLD, open: ['b', 'c'] }), bot(`<!-- pr-fix round=4 head=${OLD} -->`, '2026-01-04T00:00:00Z')];
    const repeated = await gate({}, { comments: stuck, checks: red });
    assert.equal(repeated.outputs.action, 'escalate');
    assert.match(repeated.summary[0], /stayed open in two rounds in a row/);
  });

  it('stops at once when the diagnostic round did not change the head or reduce the findings', async () => {
    const red = [check('AI QA', 'failure')];
    const flat = [...used, progress(3, { open: ['a'] }), progress(4, { mode: 'diagnostic', start: OLD, end: OLD, open: ['x', 'y'] }), bot(`<!-- pr-fix round=4 head=${OLD} -->`, '2026-01-04T00:00:00Z')];
    const result = await gate({}, { comments: flat, checks: red });
    assert.equal(result.outputs.action, 'escalate');
    assert.match(result.summary[0], /neither changed the head nor reduced/);
  });

  it('caps the rounds at max-rounds-hard, and keeps max-rounds when the cap equals it', async () => {
    const red = [check('AI QA', 'failure')];
    const six = [1, 2, 3, 4, 5, 6].map(round);
    const cap = await gate({}, { comments: [...six, progress(6, { mode: 'diagnostic', open: [] })], checks: red });
    assert.equal(cap.outputs.action, 'escalate');
    assert.equal((await gate({ 'max-rounds-hard': '3' }, { comments: used, checks: red })).outputs.action, 'escalate');
  });

  it('turns a repeated finding into the diagnostic round before the normal rounds are used up', async () => {
    const twice = [round(1), round(2), progress(1, { open: ['ENV-1'] }), progress(2, { open: ['env-1'] })];
    const result = await gate({}, { comments: twice, checks: [check('AI QA', 'failure')] });
    assert.deepEqual([result.outputs.action, result.outputs.mode], ['fix', 'diagnostic']);
  });

  it('escalates with the closed question the diagnostic round asked', async () => {
    const asked = [...used, progress(4, { mode: 'diagnostic', start: OLD, end: OLD, open: ['a'], question: 'A) accept the gap, B) split the scenario. I recommend A.' }), progress(3, { open: ['a'] })];
    const result = await gate({ 'max-rounds-hard': '4' }, { comments: asked, checks: [check('AI QA', 'failure')] });
    assert.equal(result.outputs.action, 'escalate');
    assert.match(result.outputs.question, /^A\) accept the gap, B\) split the scenario\. I recommend A\.$/);
  });

  it('records the ledger of a round from the agent report', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pr-gate-'));
    try {
      const file = join(dir, 'out.txt');
      writeFileSync(file, 'pr-fix-fixed: F-1: added the test\npr-fix-unfixed: environment: ENV-1: no Lambda here\npr-fix-diagnosis: environment\npr-fix-question: A) accept B) split. Recommend A.\n');
      const api = fixRepo();
      await fixRecord(ctxFor({ 'pr-number': '7', round: '4', mode: 'diagnostic', 'start-sha': OLD, outcome: 'success', 'output-file': file }), api);
      const body = api.calls.at(-1).body.body;
      assert.match(body, new RegExp(`<!-- pr-fix progress round=4 start=${OLD} end=${HEAD} mode=diagnostic open=ENV-1 -->`));
      assert.match(body, /- fixed F-1: added the test/);
      assert.match(body, /- open \(environment\) ENV-1: no Lambda here/);
      assert.match(body, /pr-fix-diagnosis: environment/);
      assert.match(body, /pr-fix-question: A\) accept B\) split\. Recommend A\./);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses ids with or without a colon', () => {
    const report = parseAgentReport('pr-fix-unfixed: defect: QA-3: still failing\npr-fix-unfixed: environment: the lambda is missing\n');
    assert.deepEqual(report.unfixed.map((item) => item.id), ['QA-3', 'the-lambda-is-missing']);
  });
});

describe('recheck', () => {
  const base = { 'pr-number': '7', 'dispatch-checks': 'code-review.yml=Code Review\nqa.yml=AI QA' };
  const prRun = (overrides = {}) => ({
    id: 500, name: 'Quality Checks', workflow_id: 1, path: '.github/workflows/quality-checks.yml', event: 'pull_request',
    head_sha: HEAD, status: 'completed', conclusion: 'success', run_attempt: 1, created_at: '2026-01-01T00:00:00Z', ...overrides
  });
  const qualityJob = (conclusion = 'success') => ({ id: 1, name: 'Quality Checks', conclusion, completed_at: '2026-01-01T00:05:00Z' });
  const dispatchedRun = (id, workflow, overrides = {}) => ({
    id, path: `.github/workflows/${workflow}`, head_branch: 'main', event: 'workflow_dispatch', status: 'completed',
    conclusion: 'success', run_attempt: 1, repository: { full_name: REPO }, created_at: '2026-01-01T00:06:00Z', ...overrides
  });
  const check = (id, name, runId, overrides = {}) => ({
    id, name, status: 'completed', conclusion: 'success', external_id: String(runId), started_at: '2026-01-01T00:06:00Z', output: verdictOutput('approve'), ...overrides
  });

  function recheckRepo({ verdict = 'approve', pr = pull(), runs = [prRun()], jobs = [qualityJob()], checks = [], statuses = [], runById = {}, dispatched = [], required = ['Quality Checks', 'Code Review', 'AI QA'], pulls = [], comments = [] } = {}) {
    const byName = (path) => {
      const name = /check_name=([^&]+)/.exec(path)?.[1];
      return name ? checks.filter((item) => item.name === decodeURIComponent(name)) : checks;
    };
    return fakeApi([
      ['GET', /^\/repos\/octo\/app$/, { default_branch: 'main' }],
      ['GET', /^\/repos\/octo\/app\/pulls\?state=open/, pulls],
      ['GET', /^\/repos\/octo\/app\/pulls\/(\d+)$/, (match) => ({ ...pr, number: Number(match[1]) })],
      ['GET', /^\/repos\/octo\/app\/actions\/runs\?head_sha=/, { workflow_runs: runs }],
      ['GET', /^\/repos\/octo\/app\/actions\/runs\/\d+\/jobs/, { jobs }],
      ['GET', /^\/repos\/octo\/app\/actions\/runs\/(\d+)$/, (match) => {
        if (!runById[match[1]]) throw Object.assign(new Error('Not Found'), { status: 404 });
        return runById[match[1]];
      }],
      ['GET', /^\/repos\/octo\/app\/actions\/runs\/\d+\/artifacts\?/, verdictArtifacts(verdict)],
      ['GET', /^\/repos\/octo\/app\/pulls\/\d+\/reviews$/, []],
      ['GET', /^\/repos\/octo\/app\/actions\/workflows\/([^/]+)\/runs\?/, (match) => ({ workflow_runs: dispatched.filter((run) => run.path.endsWith(match[1])) })],
      ['GET', /^\/repos\/octo\/app\/rules\/branches\//, [{ type: 'required_status_checks', parameters: { required_status_checks: required.map((context) => ({ context })) } }]],
      ['GET', /^\/repos\/octo\/app\/commits\/[0-9a-f]{40}\/check-runs/, (match, body) => ({ check_runs: byName(match.input) })],
      ['GET', /^\/repos\/octo\/app\/commits\/[0-9a-f]{40}\/status$/, { statuses }],
      ['GET', /^\/repos\/octo\/app\/issues\/\d+\/comments$/, comments],
      ['POST', /^\/repos\/octo\/app\/actions\/runs\/\d+\/rerun(-failed-jobs)?$/, {}],
      ['POST', /^\/repos\/octo\/app\/actions\/workflows\/[^/]+\/dispatches$/, {}],
      ['POST', /^\/repos\/octo\/app\/issues\/\d+\/comments$/, {}]
    ]);
  }
  const posts = (api) => api.calls.filter((call) => call.method === 'POST' && !call.path.endsWith('/comments')).map((call) => call.path);
  const commented = (api) => api.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/comments')).map((call) => call.body.body);

  it('reruns the quality run that skipped its check while the pull request was a draft', async () => {
    const api = recheckRepo({ jobs: [qualityJob('skipped')] });
    const result = await recheck(ctxFor(base), api);
    assert.deepEqual(posts(api), ['/repos/octo/app/actions/runs/500/rerun']);
    assert.equal(result.outputs.action, 'recheck');
    assert.equal(result.outputs.rechecked, '7');
  });

  it('does not rerun a draft-skipped quality run twice', async () => {
    const api = recheckRepo({ runs: [prRun({ run_attempt: 2 })], jobs: [qualityJob('skipped')] });
    const result = await recheck(ctxFor(base), api);
    assert.deepEqual(posts(api), []);
    assert.match(result.summary.join('\n'), /pr-ready/);
    assert.equal(result.outputs.action, 'skip');
  });

  it('dispatches the review and QA checks that were never reported once quality passed', async () => {
    const api = recheckRepo();
    await recheck(ctxFor(base), api);
    assert.deepEqual(posts(api), ['/repos/octo/app/actions/workflows/code-review.yml/dispatches', '/repos/octo/app/actions/workflows/qa.yml/dispatches']);
    const dispatch = api.calls.find((call) => call.method === 'POST');
    assert.deepEqual(dispatch.body, { ref: 'main', inputs: { pr_number: '7' } });
    const [body] = commented(api);
    assert.match(body, new RegExp(`<!-- pr-recheck dispatch head=${HEAD} workflow=code-review\\.yml -->`));
    assert.match(body, new RegExp(`<!-- pr-recheck dispatch head=${HEAD} workflow=qa\\.yml -->`));
  });

  it('dispatches a caller at most max-attempts times per head', async () => {
    const marker = (workflow, head = HEAD) => ({ user: { type: 'Bot' }, body: `<!-- pr-recheck -->\n<!-- pr-recheck dispatch head=${head} workflow=${workflow} -->` });
    const comments = [marker('code-review.yml'), marker('code-review.yml'), marker('code-review.yml'), marker('qa.yml', OLD), { user: { type: 'User' }, body: marker('qa.yml').body }];
    const api = recheckRepo({ comments });
    const result = await recheck(ctxFor(base), api);
    assert.deepEqual(posts(api), ['/repos/octo/app/actions/workflows/qa.yml/dispatches']);
    assert.match(result.summary.join('\n'), /already dispatched code-review\.yml 3 times on aaaaaaa; dispatch it by hand/);
  });

  it('waits for a dispatched run that has not reported its check yet', async () => {
    const api = recheckRepo({ dispatched: [dispatchedRun(800, 'code-review.yml', { status: 'queued' })] });
    const result = await recheck(ctxFor(base), api);
    assert.deepEqual(posts(api), ['/repos/octo/app/actions/workflows/qa.yml/dispatches']);
    assert.match(result.summary.join('\n'), /code-review\.yml run is queued or running/);
  });

  it('redispatches a check left in progress by a cancelled run and leaves final checks alone', async () => {
    const api = recheckRepo({
      checks: [check(1, 'Code Review', 801, { status: 'in_progress', conclusion: null }), check(2, 'AI QA', 802)],
      runById: { 801: dispatchedRun(801, 'code-review.yml', { conclusion: 'cancelled' }), 802: dispatchedRun(802, 'qa.yml') }
    });
    const result = await recheck(ctxFor(base), api);
    assert.deepEqual(posts(api), ['/repos/octo/app/actions/workflows/code-review.yml/dispatches']);
    assert.match(result.summary.join('\n'), /Code Review stayed in_progress after its run ended cancelled/);
  });

  it('leaves a check whose run is still going', async () => {
    const api = recheckRepo({
      checks: [check(1, 'Code Review', 801, { status: 'in_progress', conclusion: null }), check(2, 'AI QA', 802)],
      runById: { 801: dispatchedRun(801, 'code-review.yml', { status: 'in_progress', conclusion: null }), 802: dispatchedRun(802, 'qa.yml') }
    });
    await recheck(ctxFor(base), api);
    assert.deepEqual(posts(api), []);
  });

  it('redispatches a failed check only with retry-failed', async () => {
    const options = {
      checks: [check(1, 'Code Review', 801, { conclusion: 'failure' }), check(2, 'AI QA', 802)],
      runById: { 801: dispatchedRun(801, 'code-review.yml', { conclusion: 'failure' }), 802: dispatchedRun(802, 'qa.yml') }
    };
    const quiet = recheckRepo(options);
    await recheck(ctxFor(base), quiet);
    assert.deepEqual(posts(quiet), []);
    const retried = recheckRepo(options);
    await recheck(ctxFor({ ...base, 'retry-failed': 'true' }), retried);
    assert.deepEqual(posts(retried), ['/repos/octo/app/actions/workflows/code-review.yml/dispatches']);
  });

  it('reviews again without a usable verdict only when asked, and names it otherwise', async () => {
    for (const [verdict, reason] of [['partial', /is partial/], ['approve', /no valid verdict/]]) {
      const options = {
        verdict,
        checks: [check(1, 'Code Review', 801, { output: verdict === 'partial' ? verdictOutput('partial') : { summary: 'Done.' } }), check(2, 'AI QA', 802)],
        runById: { 801: dispatchedRun(801, 'code-review.yml'), 802: dispatchedRun(802, 'qa.yml') }
      };
      const sweep = recheckRepo(options);
      const result = await recheck(ctxFor(base), sweep);
      assert.deepEqual(posts(sweep), []);
      assert.match(result.summary.join('\n'), reason);
      const asked = recheckRepo(options);
      await recheck(ctxFor({ ...base, 'retry-failed': 'true' }), asked);
      assert.deepEqual(posts(asked), ['/repos/octo/app/actions/workflows/code-review.yml/dispatches']);
    }
  });

  it('reruns the newest cancelled pull request run of each workflow', async () => {
    const api = recheckRepo({
      runs: [
        prRun(),
        prRun({ id: 600, name: 'Terraform', workflow_id: 2, path: '.github/workflows/terraform.yml', conclusion: 'cancelled', created_at: '2026-01-01T00:00:00Z' }),
        prRun({ id: 601, name: 'Lint', workflow_id: 3, path: '.github/workflows/lint.yml', conclusion: 'cancelled', created_at: '2026-01-01T00:00:00Z' }),
        prRun({ id: 602, name: 'Lint', workflow_id: 3, path: '.github/workflows/lint.yml', conclusion: 'success', created_at: '2026-01-01T00:01:00Z' })
      ],
      checks: [check(1, 'Code Review', 801), check(2, 'AI QA', 802)],
      runById: { 801: dispatchedRun(801, 'code-review.yml'), 802: dispatchedRun(802, 'qa.yml') }
    });
    await recheck(ctxFor(base), api);
    assert.deepEqual(posts(api), ['/repos/octo/app/actions/runs/600/rerun']);
  });

  it('reruns a cancelled quality run and dispatches nothing yet', async () => {
    const api = recheckRepo({ runs: [prRun({ conclusion: 'cancelled' })], jobs: [qualityJob('cancelled')] });
    await recheck(ctxFor(base), api);
    assert.deepEqual(posts(api), ['/repos/octo/app/actions/runs/500/rerun']);
  });

  it('stops rerunning after max-attempts', async () => {
    const api = recheckRepo({ runs: [prRun({ conclusion: 'cancelled', run_attempt: 3 })], jobs: [qualityJob('cancelled')] });
    const result = await recheck(ctxFor(base), api);
    assert.deepEqual(posts(api), []);
    assert.match(result.summary.join('\n'), /already ran 3 times/);
  });

  it('explains a head with no quality run', async () => {
    const api = recheckRepo({ runs: [] });
    const result = await recheck(ctxFor(base), api);
    assert.deepEqual(posts(api), []);
    assert.match(result.summary.join('\n'), /No quality-checks\.yml run on aaaaaaa/);
  });

  it('leaves a quality run that just finished time to dispatch the checks itself, except on a comment', async () => {
    const now = Date.parse('2026-01-01T00:08:00Z');
    const api = recheckRepo();
    const result = await recheck({ ...ctxFor(base), now }, api);
    assert.deepEqual(posts(api), []);
    assert.match(result.summary.join('\n'), /just finished/);
  });

  it('dispatches only required checks', async () => {
    const api = recheckRepo({ required: ['Quality Checks', 'Code Review'] });
    const result = await recheck(ctxFor(base), api);
    assert.deepEqual(posts(api), ['/repos/octo/app/actions/workflows/code-review.yml/dispatches']);
    assert.match(result.summary.join('\n'), /AI QA is not a required check/);
  });

  it('names a required check that was never reported and cannot be retried', async () => {
    const api = recheckRepo({
      required: ['Quality Checks', 'Code Review', 'AI QA', 'terraform', 'Lint'],
      checks: [check(1, 'Code Review', 801), check(2, 'AI QA', 802), check(3, 'Lint', 0)],
      runById: { 801: dispatchedRun(801, 'code-review.yml'), 802: dispatchedRun(802, 'qa.yml') }
    });
    const result = await recheck(ctxFor(base), api);
    assert.deepEqual(posts(api), []);
    assert.match(result.summary.join('\n'), /terraform was never reported on aaaaaaa/);
    assert.doesNotMatch(result.summary.join('\n'), /Lint was never/);
  });

  it('leaves drafts and forks alone', async () => {
    for (const pr of [pull({ draft: true }), pull({ head: { ref: 'x', sha: HEAD, repo: { full_name: 'fork/app' } } })]) {
      const api = recheckRepo({ pr, jobs: [qualityJob('skipped')] });
      await recheck(ctxFor(base), api);
      assert.deepEqual(posts(api), []);
    }
  });

  const commentEvent = (body = '/recheck', user = { login: 'dev', type: 'User' }) => ({
    action: 'created', issue: { number: 7, pull_request: {} }, comment: { id: 5, body, user }
  });
  const withPermission = (api, permission) => {
    const request = api.request;
    api.request = (method, path, body) => (path.endsWith('/collaborators/dev/permission')
      ? (api.calls.push({ method, path }), Promise.resolve({ data: { permission, role_name: permission } }))
      : request(method, path, body));
    return api;
  };

  it('posts what it did on a /recheck comment and retries failed checks', async () => {
    const api = withPermission(recheckRepo({ jobs: [qualityJob('skipped')] }), 'write');
    await recheck({ ...ctxFor({ ...base, 'pr-number': '' }), eventName: 'issue_comment', event: commentEvent() }, api);
    const comment = api.calls.find((call) => call.path === '/repos/octo/app/issues/7/comments');
    assert.match(comment.body.body, /^<!-- pr-recheck -->\nRecheck of aaaaaaa \(\[run\]\(https:\/\/github\.com\/octo\/app\/actions\/runs\/42\)\):/);
    assert.match(comment.body.body, /- Re-ran Quality Checks on aaaaaaa/);
  });

  it('refuses /recheck without write permission and ignores other comments', async () => {
    const api = withPermission(recheckRepo({ jobs: [qualityJob('skipped')] }), 'read');
    const result = await recheck({ ...ctxFor(base), eventName: 'issue_comment', event: commentEvent() }, api);
    assert.equal(result.outputs.action, 'skip');
    assert.deepEqual(posts(api), []);
    assert.equal(commented(api).length, 1);
    assert.match(api.calls.at(-1).body.body, /needs write, maintain, or admin permission; you have read/);
    for (const event of [commentEvent('/recheck please'), commentEvent('/recheck', { login: 'ci[bot]', type: 'Bot' }), { ...commentEvent(), action: 'edited' }]) {
      const quiet = withPermission(recheckRepo({ jobs: [qualityJob('skipped')] }), 'write');
      await recheck({ ...ctxFor(base), eventName: 'issue_comment', event }, quiet);
      assert.deepEqual(posts(quiet), []);
      assert.deepEqual(commented(quiet), []);
    }
  });

  it('sweeps the open ready pull requests of this repository without commenting', async () => {
    const pulls = [pull({ number: 7 }), pull({ number: 8, draft: true }), pull({ number: 9, head: { ref: 'x', sha: HEAD, repo: { full_name: 'fork/app' } } })];
    const api = recheckRepo({ pulls, jobs: [qualityJob('skipped')] });
    const result = await recheck({ ...ctxFor({ ...base, 'pr-number': '' }), eventName: 'schedule' }, api);
    assert.deepEqual(posts(api), ['/repos/octo/app/actions/runs/500/rerun']);
    assert.deepEqual(commented(api), []);
    assert.equal(result.outputs.rechecked, '7');
  });

  it('rejects malformed dispatch-checks', () => {
    assert.deepEqual(parseDispatchChecks('a.yml = A b\n\n'), [{ workflow: 'a.yml', check: 'A b' }]);
    assert.throws(() => parseDispatchChecks('Code Review'), /dispatch-checks/);
    assert.throws(() => parseDispatchChecks('a b.yml=X'), /dispatch-checks/);
  });
});

describe('pr-ready', () => {
  it('reads the live draft state, not the event payload', async () => {
    const api = fakeApi([['GET', /^\/repos\/octo\/app\/pulls\/7$/, pull({ draft: false })]]);
    const result = await prReady({ ...ctxFor({}), event: { pull_request: { number: 7, draft: true } } }, api);
    assert.equal(result.outputs.ready, 'true');
    assert.equal(result.outputs.draft, 'false');
    assert.equal(result.outputs.head_sha, HEAD);
  });

  it('is not ready for a draft', async () => {
    const api = fakeApi([['GET', /^\/repos\/octo\/app\/pulls\/7$/, pull({ draft: true })]]);
    const result = await prReady(ctxFor({ 'pr-number': '7' }), api);
    assert.equal(result.outputs.ready, 'false');
  });

  it('is ready outside a pull request', async () => {
    const api = fakeApi([]);
    const result = await prReady({ ...ctxFor({}), event: {} }, api);
    assert.equal(result.outputs.ready, 'true');
    assert.equal(api.calls.length, 0);
  });
});
