import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BLOCKED_MARKER, buildHandoff, isOpenHandoff, setHandoffIssues, setHandoffState } from './delivery.mjs';
import { createClient } from './github.mjs';
import { closingRefs, dispatchRequests, dispatchWorkflow, envName, findHandoff, followUp, handoff, isBookkeepingIssue, main, parseResumeEvent, pauseCheck, pullRequestContext, readContext, requestReview, resume, syncProjectStatus } from './main.mjs';

const REPO = 'octo/app';
const silent = { info() {}, notice() {}, warning() {} };

// A fake GitHub API: routes are [method, path regex, handler(match, body)] and every call is recorded.
function fakeApi(routes, graphql = { repository: { pullRequest: { closingIssuesReferences: { nodes: [] } } } }) {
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
    async graphql(query, variables) {
      return typeof graphql === 'function' ? graphql(query, variables) : graphql;
    }
  };
  return api;
}

const ctxFor = (values) => readContext({
  ...Object.fromEntries(Object.entries(values).map(([name, value]) => [envName(name), value])),
  GITHUB_REPOSITORY: REPO,
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_RUN_ID: '42',
  GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/ai-tech.yml@refs/heads/main`
});

const label = (name) => ({ name });
const posts = (api, pattern) => api.calls.filter((call) => call.method === 'POST' && pattern.test(call.path));

// GraphQL answers for parentIssue: issue number -> parent number.
const parents = (map, nameWithOwner = REPO) => (query, variables) => ({
  repository: { issue: { parent: map[variables?.number] ? { number: map[variables.number], repository: { nameWithOwner } } : null } }
});

function milestoneRepo({ description = '', issues = [], comments = [], extra = [], graphql } = {}) {
  const milestone = { number: 3, title: 'JIRA:DEV-1', description };
  return fakeApi([
    ...extra,
    ['GET', /^\/repos\/octo\/app$/, { default_branch: 'main' }],
    ['GET', /^\/repos\/octo\/app\/milestones\?state=all$/, [milestone]],
    ['PATCH', /^\/repos\/octo\/app\/milestones\/3$/, (match, body) => Object.assign(milestone, body)],
    ['GET', /^\/repos\/octo\/app\/issues\?milestone=3&state=open$/, issues],
    ['GET', /^\/repos\/octo\/app\/issues\/(\d+)$/, (match) => issues.find((issue) => issue.number === Number(match[1]))],
    ['GET', /^\/repos\/octo\/app\/issues\/\d+\/comments$/, comments],
    ['POST', /^\/repos\/octo\/app\/issues\/\d+\/comments$/, {}],
    ['POST', /^\/repos\/octo\/app\/issues\/\d+\/labels$/, []],
    ['DELETE', /^\/repos\/octo\/app\/issues\/\d+\/labels\/.+$/, []],
    ['POST', /^\/repos\/octo\/app\/actions\/workflows\/[^/]+\/dispatches$/, { html_url: 'https://github.com/octo/app/actions/runs/77' }]
  ], graphql);
}

describe('followUp', () => {
  it('stores the requester and dispatches the next stage with the counters', async () => {
    const api = milestoneRepo({
      description: 'Goal.',
      issues: [{ number: 4, labels: [label('status:needs-review')] }, { number: 5, labels: [label('status:ready')] }]
    });
    const summary = await followUp(ctxFor({ task: 'technical-refinement', result: 'success', milestone: 'JIRA:DEV-1', 'requested-by': 'alice' }), api, silent);
    const [dispatch] = posts(api, /dispatches$/);
    assert.equal(dispatch.path, '/repos/octo/app/actions/workflows/ai-readiness-review.yml/dispatches');
    assert.deepEqual(dispatch.body, { ref: 'main', inputs: { milestone: 'JIRA:DEV-1', requested_by: 'alice' }, return_run_details: true });
    const patches = api.calls.filter((call) => call.method === 'PATCH');
    assert.equal(patches.at(-1).body.description,
      'Goal.\n\n<!-- ai-delivery requested-by=alice -->\n\n<!-- ai-delivery-dispatches readiness-review=1 -->');
    assert.match(summary.join('\n'), /Dispatched ai-readiness-review\.yml/);
  });

  it('takes the requester from the milestone when the run was started by a bot', async () => {
    const api = milestoneRepo({
      description: '<!-- ai-delivery requested-by=carol -->',
      issues: [{ number: 4, labels: [label('status:needs-technical-refinement')] }]
    });
    await followUp(ctxFor({ task: 'business-refinement', 'result-milestone': 'JIRA:DEV-1', source: 'DEV-1', 'requested-by': 'agent[bot]' }), api, silent);
    assert.deepEqual(posts(api, /dispatches$/)[0].body.inputs, { milestone: 'JIRA:DEV-1', requested_by: 'carol' });
  });

  it('hands off instead of dispatching past the loop limit', async () => {
    const api = milestoneRepo({
      description: '<!-- ai-delivery-dispatches business-refinement=3 -->',
      issues: [{ number: 4, labels: [label('status:needs-business-refinement')] }]
    });
    await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1', 'requested-by': 'alice', 'milestone-template': 'JIRA:{key}' }), api, silent);
    assert.equal(posts(api, /dispatches$/).length, 0);
    const [comment] = posts(api, /issues\/4\/comments$/);
    assert.match(comment.body.body, /^@alice the AI delivery flow stopped at \*\*business-refinement\*\*/);
    assert.match(comment.body.body, /automatically 3 times for this milestone \(limit 3\)/);
    assert.match(comment.body.body, /gh workflow run ai-business-refinement\.yml -f milestone=JIRA:DEV-1 -f jira_key=DEV-1 -f requested_by=alice/);
  });

  it('allows a send-back to an earlier refinement and counts it', async () => {
    const api = milestoneRepo({
      description: '<!-- ai-delivery-dispatches technical-refinement=1 readiness-review=1 -->',
      issues: [{ number: 4, labels: [label('status:needs-technical-refinement')] }]
    });
    await followUp(ctxFor({ task: 'readiness-review', milestone: 'JIRA:DEV-1', 'requested-by': 'alice' }), api, silent);
    assert.equal(posts(api, /dispatches$/)[0].path, '/repos/octo/app/actions/workflows/ai-technical-refinement.yml/dispatches');
    const patches = api.calls.filter((call) => call.method === 'PATCH');
    assert.match(patches.at(-1).body.description, /<!-- ai-delivery-dispatches technical-refinement=2 readiness-review=1 send-backs=1 -->/);
  });

  it('hands off to the requester past max-send-backs', async () => {
    const api = milestoneRepo({
      description: '<!-- ai-delivery-dispatches technical-refinement=2 readiness-review=3 send-backs=3 -->',
      issues: [{ number: 4, labels: [label('status:needs-technical-refinement')] }]
    });
    await followUp(ctxFor({ task: 'readiness-review', milestone: 'JIRA:DEV-1', 'requested-by': 'alice' }), api, silent);
    assert.equal(posts(api, /dispatches$/).length, 0);
    const [comment] = posts(api, /issues\/4\/comments$/);
    assert.match(comment.body.body, /^@alice the AI delivery flow stopped at \*\*technical-refinement\*\*/);
    assert.match(comment.body.body, /sent the issues back to an earlier refinement stage 3 times for this milestone \(limit 3\), and readiness-review wants to send them back to technical-refinement again/);
  });

  it('does not count forward dispatches as send-backs', async () => {
    const api = milestoneRepo({
      description: '<!-- ai-delivery-dispatches send-backs=1 -->',
      issues: [{ number: 4, labels: [label('status:needs-review')] }]
    });
    await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1', 'requested-by': 'alice' }), api, silent);
    assert.equal(posts(api, /dispatches$/)[0].path, '/repos/octo/app/actions/workflows/ai-readiness-review.yml/dispatches');
  });

  it('honors max-send-backs 0', async () => {
    const api = milestoneRepo({ issues: [{ number: 4, labels: [label('status:needs-business-refinement')] }] });
    await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1', 'requested-by': 'alice', 'max-send-backs': '0' }), api, silent);
    assert.equal(posts(api, /dispatches$/).length, 0);
    assert.equal(posts(api, /issues\/4\/comments$/).length, 1);
  });

  it('hands off blocked issues once, linking the questions', async () => {
    const question = { user: { type: 'Bot' }, body: 'Which currency?', html_url: 'https://github.com/octo/app/issues/4#issuecomment-1' };
    const api = milestoneRepo({ issues: [{ number: 4, labels: [label('status:technical-blocked')] }], comments: [question] });
    await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1', 'requested-by': 'alice' }), api, silent);
    const [comment] = posts(api, /issues\/4\/comments$/);
    assert.match(comment.body.body, /Questions and details: https:\/\/github\.com\/octo\/app\/issues\/4#issuecomment-1/);
    // The run's own caller file wins for its own stage.
    assert.match(comment.body.body, /gh workflow run ai-tech\.yml -f milestone=JIRA:DEV-1 -f issue=4 -f requested_by=alice/);

    const again = milestoneRepo({
      issues: [{ number: 4, labels: [label('status:technical-blocked')] }],
      comments: [question, { user: { type: 'Bot' }, body: comment.body.body }]
    });
    await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1' }), again, silent);
    assert.equal(posts(again, /comments$/).length, 0);
  });

  it('blocks only the blocked issues: one handoff on their parent, one on a lone issue, and the rest chains on', async () => {
    const parentQuestion = { user: { type: 'Bot' }, body: '<!-- ai-delivery blocker stage=technical-refinement -->\nBlocked: 2 questions', html_url: 'https://github.com/octo/app/issues/9#issuecomment-5' };
    const api = milestoneRepo({
      issues: [
        { number: 4, labels: [label('status:technical-blocked')] },
        { number: 5, labels: [label('status:technical-blocked')] },
        { number: 6, labels: [label('status:needs-review')] },
        { number: 7, labels: [label('status:technical-blocked')] },
        { number: 9, labels: [] }
      ],
      extra: [['GET', /issues\/9\/comments$/, [{ user: { type: 'User' }, body: 'Original request.' }, parentQuestion]]],
      graphql: parents({ 4: 9, 5: 9 })
    });
    const summary = (await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1', 'requested-by': 'alice' }), api, silent)).join('\n');
    const [parent] = posts(api, /issues\/9\/comments$/);
    assert.match(parent.body.body, /stopped at \*\*technical-refinement\*\* \(milestone `JIRA:DEV-1`, sub-issues #4, #5\)/);
    assert.match(parent.body.body, /Sub-issues #4, #5 are labeled `status:technical-blocked`: technical-refinement needs the answers to the questions on this parent issue \(#9\)/);
    assert.match(parent.body.body, /\*\*Questions\*\*\n\n> Blocked: 2 questions\n\nFull questions and details: https:\/\/github\.com\/octo\/app\/issues\/9#issuecomment-5/);
    assert.match(parent.body.body, /issue= pr= .* issues=4,5 state=open/);
    assert.equal(posts(api, /issues\/(4|5)\/comments$/).length, 0);
    assert.equal(posts(api, /issues\/7\/comments$/).length, 1);
    assert.equal(posts(api, /dispatches$/)[0].path, '/repos/octo/app/actions/workflows/ai-readiness-review.yml/dispatches');
    assert.match(summary, /Handed technical-refinement off on parent #9 for #4, #5/);
  });

  it('adds newly blocked sub-issues to the open handoff on their parent', async () => {
    const open = { id: 70, user: { type: 'Bot' }, body: buildHandoff({ stage: 'technical-refinement', milestone: 'JIRA:DEV-1', workflow: 'ai-tech.yml', issues: [4], markers: [BLOCKED_MARKER] }) };
    const issues = [{ number: 4, labels: [label('status:technical-blocked')] }, { number: 5, labels: [label('status:technical-blocked')] }];
    const api = milestoneRepo({
      issues,
      extra: [['GET', /issues\/9\/comments$/, [open]], ['GET', /issues\/comments\/70$/, open], ['PATCH', /issues\/comments\/70$/, {}]],
      graphql: parents({ 4: 9, 5: 9 })
    });
    const summary = (await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1' }), api, silent)).join('\n');
    assert.equal(posts(api, /comments$/).length, 0);
    const patch = api.calls.find((call) => call.method === 'PATCH' && call.path.endsWith('comments/70'));
    assert.match(patch.body.body, /issues=4,5 state=open/);
    assert.match(summary, /Added #5 to the open technical-refinement handoff on #9/);
    const again = milestoneRepo({
      issues,
      extra: [['GET', /issues\/9\/comments$/, [{ ...open, body: patch.body.body }]], ['GET', /issues\/comments\/70$/, { ...open, body: patch.body.body }]],
      graphql: parents({ 4: 9, 5: 9 })
    });
    await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1' }), again, silent);
    assert.equal(again.calls.filter((call) => call.method === 'PATCH' || (call.method === 'POST' && call.path.endsWith('comments'))).length, 0);
  });

  it('never edits another App\'s handoff on the parent', async () => {
    const other = { id: 72, user: { login: 'reviewer[bot]', type: 'Bot' }, body: buildHandoff({ stage: 'technical-refinement', milestone: 'JIRA:DEV-1', workflow: 'ai-tech.yml', issues: [4], markers: [BLOCKED_MARKER] }) };
    const api = milestoneRepo({
      issues: [{ number: 5, labels: [label('status:technical-blocked')] }],
      extra: [['GET', /issues\/9\/comments$/, [other]]],
      graphql: parents({ 5: 9 })
    });
    await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1', 'bot-login': 'agent[bot]' }), api, silent);
    assert.equal(api.calls.filter((call) => call.method === 'PATCH' && call.path.endsWith('comments/72')).length, 0);
    assert.match(posts(api, /issues\/9\/comments$/)[0].body.body, /issues=5 state=open/);
  });

  it('never adds sub-issues to a failed-run handoff on the parent', async () => {
    const failed = { id: 73, user: { type: 'Bot' }, body: buildHandoff({ stage: 'technical-refinement', milestone: 'JIRA:DEV-1', workflow: 'ai-tech.yml' }) };
    const api = milestoneRepo({
      issues: [{ number: 5, labels: [label('status:technical-blocked')] }],
      extra: [['GET', /issues\/9\/comments$/, [failed]]],
      graphql: parents({ 5: 9 })
    });
    await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1' }), api, silent);
    assert.equal(api.calls.filter((call) => call.method === 'PATCH' && call.path.endsWith('comments/73')).length, 0);
    assert.match(posts(api, /issues\/9\/comments$/)[0].body.body, /^<!-- ai-delivery blocked -->\n.*issues=5 state=open/s);
  });

  it('hands sub-issues off on their own when the parent is in another repository or cannot be read', async () => {
    const issues = [{ number: 4, labels: [label('status:technical-blocked')] }];
    for (const graphql of [parents({ 4: 9 }, 'octo/other'), () => { throw new Error('Field parent does not exist'); }]) {
      const api = milestoneRepo({ issues, graphql });
      await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1' }), api, silent);
      assert.equal(posts(api, /issues\/4\/comments$/).length, 1);
      assert.equal(posts(api, /issues\/9\/comments$/).length, 0);
    }
  });

  it('adds blocked sub-issues to the open handoff of a parent that is blocked too', async () => {
    const own = { id: 71, user: { type: 'Bot' }, body: buildHandoff({ stage: 'technical-refinement', milestone: 'JIRA:DEV-1', issue: 9, workflow: 'ai-tech.yml', markers: [BLOCKED_MARKER] }) };
    const api = milestoneRepo({
      issues: [{ number: 4, labels: [label('status:technical-blocked')] }, { number: 9, labels: [label('status:technical-blocked')] }],
      extra: [['GET', /issues\/9\/comments$/, [own]], ['GET', /issues\/comments\/71$/, own], ['PATCH', /issues\/comments\/71$/, {}]],
      graphql: parents({ 4: 9 })
    });
    await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1' }), api, silent);
    assert.equal(posts(api, /comments$/).length, 0);
    assert.match(api.calls.find((call) => call.method === 'PATCH' && call.path.endsWith('comments/71')).body.body, /issue=9 .*issues=4 state=open/);
  });

  describe('stale handoffs', () => {
    const bot = { login: 'agent[bot]', type: 'Bot' };
    const handoffOn = (id, stage, fields = {}, user = bot) => ({ id, user, body: buildHandoff({ stage, milestone: 'JIRA:DEV-1', workflow: 'ai-tech.yml', markers: [BLOCKED_MARKER], ...fields }) });
    // Comments are read again before each edit: `fresh` overrides what that read returns.
    const repoWith = (issues, commentsByIssue, { fresh = {}, extra = [] } = {}) => {
      const all = Object.values(commentsByIssue).flat();
      return milestoneRepo({
        issues,
        extra: [
          ...extra,
          ['GET', /issues\/(\d+)\/comments$/, (match) => commentsByIssue[match[1]] ?? []],
          ['GET', /issues\/comments\/(\d+)$/, (match) => fresh[match[1]] ?? all.find((comment) => comment.id === Number(match[1]))],
          ['PATCH', /issues\/comments\/\d+$/, {}]
        ]
      });
    };
    const patched = (api, id) => api.calls.filter((call) => call.method === 'PATCH' && call.path.endsWith(`comments/${id}`));

    it('resolves the other per-issue handoffs once the stage ran again, keeping the still blocked one and other stages', async () => {
      const resumed = handoffOn(1, 'technical-refinement', { issue: 4 });
      resumed.body = setHandoffState(resumed.body, 'resumed', 'Resumed by @bob.');
      const api = repoWith(
        [{ number: 4, labels: [label('status:needs-review')] }, { number: 5, labels: [label('status:needs-review')] }, { number: 6, labels: [label('status:technical-blocked')] }],
        {
          4: [resumed],
          5: [handoffOn(2, 'technical-refinement', { issue: 5 }), handoffOn(3, 'business-refinement', { issue: 5 }), handoffOn(4, 'technical-refinement', { issue: 5 }, { login: 'reviewer[bot]', type: 'Bot' })],
          6: [handoffOn(5, 'technical-refinement', { issue: 6 })]
        }
      );
      const summary = (await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1', 'bot-login': 'agent[bot]' }), api, silent)).join('\n');
      const [resolved] = patched(api, 2);
      assert.match(resolved.body.body, /state=resolved -->/);
      assert.match(resolved.body.body, /^Resolved: technical-refinement ran again \(https:\/\/github\.com\/octo\/app\/actions\/runs\/42\) and this issue is no longer blocked\.$/m);
      for (const id of [1, 3, 4, 5]) assert.equal(patched(api, id).length, 0, `comment ${id}`);
      // The still blocked issue keeps its open handoff and gets no new one.
      assert.equal(posts(api, /issues\/6\/comments$/).length, 0);
      assert.match(summary, /Resolved the open technical-refinement handoff on #5/);
    });

    it('drops unblocked sub-issues from a parent handoff and resolves it when none is left', async () => {
      const issues = (blocked) => [
        { number: 4, labels: [label('status:needs-review')] },
        { number: 5, labels: [label(blocked ? 'status:technical-blocked' : 'status:needs-review')] },
        { number: 9, labels: [] }
      ];
      const shrink = repoWith(issues(true), { 9: [handoffOn(7, 'technical-refinement', { issues: [4, 5] })] });
      await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1' }), shrink, silent);
      assert.match(patched(shrink, 7)[0].body.body, /issues=5 state=open/);
      const close = repoWith(issues(false), { 9: [handoffOn(7, 'technical-refinement', { issues: [4, 5] })] });
      await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1' }), close, silent);
      assert.match(patched(close, 7)[0].body.body, /issues=4,5 state=resolved/);
    });

    it('keeps the handoff of a blocked parent while dropping its unblocked sub-issues', async () => {
      const api = repoWith(
        [{ number: 4, labels: [label('status:needs-review')] }, { number: 9, labels: [label('status:technical-blocked')] }],
        { 9: [handoffOn(7, 'technical-refinement', { issue: 9, issues: [4] })] }
      );
      await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1' }), api, silent);
      assert.match(patched(api, 7)[0].body.body, /issue=9 .*issues= state=open/);
    });

    it('leaves handoffs of failed runs, loops, and dispatch problems of the stage open, also in a scoped run', async () => {
      const failed = handoffOn(2, 'technical-refinement', { issue: 5, markers: [] });
      const api = repoWith([{ number: 5, milestone: { title: 'JIRA:DEV-1' }, labels: [label('status:needs-review')] }], { 5: [failed] });
      await followUp(ctxFor({ task: 'technical-refinement', issue: '5' }), api, silent);
      assert.equal(patched(api, 2).length, 0);
    });

    it('resolves the handoff of a blocked parent once its sub-issues and then the parent itself are unblocked', async () => {
      const handoff = handoffOn(7, 'technical-refinement', {
        issues: [4],
        blocker: 'Sub-issue #4 is labeled `status:technical-blocked`: technical-refinement needs the answers to the questions on this parent issue (#9) before it continues. The other issues of the milestone go on.'
      });
      const run = async (parentState) => {
        const api = repoWith(
          [{ number: 4, labels: [label('status:needs-review')] }, { number: 9, labels: [label(parentState)] }],
          { 9: [handoff] }
        );
        await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1' }), api, silent);
        const [edit] = patched(api, 7);
        if (edit) handoff.body = edit.body.body;
        return edit;
      };
      const kept = await run('status:technical-blocked');
      assert.match(kept.body.body, /issues= state=open/);
      assert.match(kept.body.body, /No sub-issue of this parent issue \(#9\) is labeled `status:technical-blocked` for technical-refinement any more\./);
      assert.doesNotMatch(kept.body.body, /a resume here resumes/);
      assert.match((await run('status:needs-review')).body.body, /state=resolved/);
    });

    it('drops a closed sub-issue from the parent handoff in a milestone-wide run', async () => {
      const api = repoWith(
        [{ number: 5, labels: [label('status:technical-blocked')] }, { number: 9, labels: [] }],
        { 9: [handoffOn(7, 'technical-refinement', { issues: [5, 8] })] },
        { extra: [['GET', /^\/repos\/octo\/app\/issues\/8$/, { number: 8, state: 'closed' }]] }
      );
      const summary = (await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1' }), api, silent)).join('\n');
      const [edit] = patched(api, 7);
      assert.match(edit.body.body, /issues=5 state=open/);
      assert.match(summary, /Dropped sub-issues from the open technical-refinement handoff on #9: #8 closed\./);
      assert.match(edit.body.body, /sub-issue #5\) and needs a human/);
    });

    it('decides from the comment as it is right before the edit', async () => {
      const stale = handoffOn(7, 'technical-refinement', { issues: [4, 5, 6] });
      // A resume from #6 removed it meanwhile.
      const fresh = { ...stale, body: setHandoffIssues(stale.body, [4, 5]) };
      const api = repoWith(
        [{ number: 4, labels: [label('status:needs-review')] }, { number: 5, labels: [label('status:technical-blocked')] }, { number: 6, labels: [label('status:technical-blocked')] }, { number: 9, labels: [] }],
        { 9: [stale] },
        { fresh: { 7: fresh } }
      );
      await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1' }), api, silent);
      assert.match(patched(api, 7)[0].body.body, /issues=5 state=open/);
    });

    it('keeps the chain going when a handoff cannot be edited', async () => {
      const api = repoWith(
        [{ number: 5, labels: [label('status:needs-review')] }],
        { 5: [handoffOn(2, 'technical-refinement', { issue: 5 })] },
        { extra: [['PATCH', /issues\/comments\/2$/, () => { throw Object.assign(new Error('Resource not accessible by integration'), { status: 403 }); }]] }
      );
      await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1' }), api, silent);
      assert.equal(posts(api, /dispatches$/)[0].path, '/repos/octo/app/actions/workflows/ai-readiness-review.yml/dispatches');
    });

    it('resolves nothing after readiness review, which does not answer questions', async () => {
      const api = repoWith([{ number: 5, labels: [label('status:ready')] }], { 5: [handoffOn(2, 'technical-refinement', { issue: 5 })] });
      await followUp(ctxFor({ task: 'readiness-review', milestone: 'JIRA:DEV-1' }), api, silent);
      assert.equal(patched(api, 2).length, 0);
    });
  });

  describe('sub-issues of a scoped refinement', () => {
    const milestone = { number: 3, title: 'JIRA:DEV-1' };
    const subIssues = (map) => (query, variables) => (query.includes('subIssues')
      ? { repository: { issue: { subIssues: { nodes: (map[variables.number] ?? []).map((item) => ({ state: 'OPEN', repository: { nameWithOwner: REPO }, ...item })) } } } }
      : { repository: { issue: { parent: null } } });

    it('chains the sub-issues it split, milestone-wide', async () => {
      const issues = [
        { number: 9, milestone, labels: [label('status:ready')] },
        { number: 10, state: 'open', milestone, labels: [label('status:needs-review')] },
        { number: 11, state: 'open', milestone, labels: [label('status:needs-review')] },
        { number: 12, state: 'open', milestone: { number: 4, title: 'other' }, labels: [label('status:needs-review')] }
      ];
      const api = milestoneRepo({ issues, graphql: subIssues({ 9: [{ number: 10 }, { number: 11 }, { number: 12 }, { number: 13, state: 'CLOSED' }] }) });
      await followUp(ctxFor({ task: 'technical-refinement', issue: '9', 'requested-by': 'alice' }), api, silent);
      const [dispatch] = posts(api, /dispatches$/);
      assert.equal(dispatch.path, '/repos/octo/app/actions/workflows/ai-readiness-review.yml/dispatches');
      assert.deepEqual(dispatch.body.inputs, { milestone: 'JIRA:DEV-1', requested_by: 'alice' });
      assert.ok(!api.calls.some((call) => call.path === '/repos/octo/app/issues/13'));
    });

    it('skips a sub-issue it cannot read', async () => {
      const issues = [{ number: 9, milestone, labels: [label('status:ready')] }, { number: 10, state: 'open', milestone, labels: [label('status:needs-review')] }];
      const api = milestoneRepo({ issues, graphql: subIssues({ 9: [{ number: 10 }, { number: 44 }] }) });
      await followUp(ctxFor({ task: 'technical-refinement', issue: '9', 'requested-by': 'alice' }), api, silent);
      assert.deepEqual(posts(api, /dispatches$/)[0].body.inputs, { milestone: 'JIRA:DEV-1', requested_by: 'alice' });
    });

    it('keeps the issue scope when the next stage is only for that issue', async () => {
      const api = milestoneRepo({ issues: [{ number: 9, milestone, labels: [label('status:needs-review')] }], graphql: subIssues({}) });
      await followUp(ctxFor({ task: 'technical-refinement', issue: '9', 'requested-by': 'alice' }), api, silent);
      assert.deepEqual(posts(api, /dispatches$/)[0].body.inputs, { milestone: 'JIRA:DEV-1', issue: '9', requested_by: 'alice' });
    });
  });

  describe('orchestrate follow-up', () => {
    const tracking = [
      ['GET', /^\/repos\/octo\/app\/issues\?state=open&milestone=3$/, []],
      ['POST', /^\/repos\/octo\/app\/issues$/, { number: 20 }]
    ];

    it('sends issues still waiting for readiness back to it', async () => {
      const api = milestoneRepo({ issues: [{ number: 4, labels: [label('status:ready')] }, { number: 5, labels: [label('status:needs-review')] }] });
      await followUp(ctxFor({ task: 'orchestrate', milestone: 'JIRA:DEV-1', 'requested-by': 'alice' }), api, silent);
      const [dispatch] = posts(api, /dispatches$/);
      assert.equal(dispatch.path, '/repos/octo/app/actions/workflows/ai-readiness-review.yml/dispatches');
      assert.deepEqual(dispatch.body.inputs, { milestone: 'JIRA:DEV-1', requested_by: 'alice' });
    });

    it('hands off on a tracking issue when it started nothing', async () => {
      const api = milestoneRepo({ issues: [{ number: 4, labels: [label('status:ready')] }], extra: tracking });
      await followUp(ctxFor({ task: 'orchestrate', milestone: 'JIRA:DEV-1', 'requested-by': 'alice' }), api, silent);
      assert.equal(posts(api, /dispatches$/).length, 0);
      assert.equal(posts(api, /issues$/)[0].body.title, 'JIRA:DEV-1 - orchestrate');
      const { body } = posts(api, /issues\/20\/comments$/)[0].body;
      assert.match(body, /Orchestrate started nothing/);
      assert.match(body, /#4 is open but not startable/);
      assert.match(body, /gh workflow run ai-tech\.yml -f milestone=JIRA:DEV-1 -f requested_by=alice\n/);
      assert.match(body, /<!-- ai-resume stage=orchestrate milestone=JIRA:DEV-1 issue= /);
    });

    it('never names a parent issue as idle work', async () => {
      const graphql = (query, variables) => ({ repository: { issue: { subIssues: { nodes: variables.number === 4 ? [{ number: 5 }] : [] } } } });
      const api = milestoneRepo({ issues: [{ number: 4, labels: [label('status:ready')] }, { number: 5, labels: [label('status:done')] }], extra: tracking, graphql });
      await followUp(ctxFor({ task: 'orchestrate', milestone: 'JIRA:DEV-1' }), api, silent);
      assert.equal(posts(api, /comments$/).length, 0);
    });

    it('resolves its open idle handoff once work runs again', async () => {
      const idle = { id: 70, user: { type: 'Bot', login: 'ai[bot]' }, body: `@alice stopped.\n<!-- ai-delivery idle -->\nReply \`/ai-resume\` to continue.\n<!-- ai-resume stage=orchestrate milestone=JIRA:DEV-1 state=open -->` };
      const api = milestoneRepo({
        issues: [{ number: 4, labels: [label('status:in-progress')] }],
        extra: [
          ['GET', /^\/repos\/octo\/app\/issues\?state=open&milestone=3$/, [{ number: 20, title: 'JIRA:DEV-1 - orchestrate' }]],
          ['GET', /^\/repos\/octo\/app\/issues\/20\/comments$/, [idle]],
          ['PATCH', /^\/repos\/octo\/app\/issues\/comments\/70$/, {}]
        ]
      });
      await followUp(ctxFor({ task: 'orchestrate', milestone: 'JIRA:DEV-1' }), api, silent);
      const patch = api.calls.find((call) => call.method === 'PATCH' && call.path.endsWith('/comments/70'));
      assert.match(patch.body.body, /state=resolved/);
      assert.match(patch.body.body, /Resolved: orchestrate ran again/);
    });

    it('stays quiet while an issue is in progress', async () => {
      const api = milestoneRepo({ issues: [{ number: 4, labels: [label('status:in-progress')] }, { number: 5, labels: [label('status:ready')] }] });
      await followUp(ctxFor({ task: 'orchestrate', milestone: 'JIRA:DEV-1' }), api, silent);
      assert.equal(posts(api, /dispatches$/).length + posts(api, /comments$/).length, 0);
    });
  });

  it('holds orchestration while every ready issue waits for a blocked one', async () => {
    const api = milestoneRepo({
      issues: [
        { number: 4, labels: [label('status:business-blocked')] },
        { number: 5, labels: [label('status:ready')], body: '## Technical plan\n- Depends on #4: the new contract.' }
      ]
    });
    const summary = (await followUp(ctxFor({ task: 'readiness-review', milestone: 'JIRA:DEV-1' }), api, silent)).join('\n');
    assert.equal(posts(api, /dispatches$/).length, 0);
    assert.match(summary, /Held #5: it depends on blocked #4\./);
  });

  it('keeps the loop guard when blocked and unblocked issues mix', async () => {
    const api = milestoneRepo({
      description: '<!-- ai-delivery-dispatches readiness-review=3 -->',
      issues: [{ number: 4, labels: [label('status:technical-blocked')] }, { number: 5, labels: [label('status:needs-review')] }]
    });
    await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1', 'requested-by': 'alice' }), api, silent);
    assert.equal(posts(api, /dispatches$/).length, 0);
    assert.match(posts(api, /issues\/4\/comments$/)[0].body.body, /Issue #4 is labeled `status:technical-blocked`/);
    assert.match(posts(api, /issues\/5\/comments$/)[0].body.body, /dispatched readiness-review automatically 3 times for this milestone \(limit 3\)/);
  });

  it('links the Jira ticket of a technical question for a Jira source', async () => {
    const api = milestoneRepo({ issues: [{ number: 4, labels: [label('status:technical-blocked')] }] });
    await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1', 'milestone-template': 'JIRA:{key}', 'jira-base-url': 'https://acme.atlassian.net/' }), api, silent);
    assert.match(posts(api, /issues\/4\/comments$/)[0].body.body, /https:\/\/acme\.atlassian\.net\/browse\/DEV-1/);
  });

  it('quotes the questions of the blocker comment in the handoff, with its link as secondary', async () => {
    const question = {
      user: { type: 'Bot' },
      body: '<!-- ai-delivery blocker stage=readiness-review -->\nBlocked: the export currency is undecided\n\n@alice two answers are needed.\n\n1. USD or BRL?\n2. Round half up?\n\nReply `/ai-resume` (optionally with instructions on the next lines) to continue.',
      html_url: 'https://github.com/octo/app/issues/4#issuecomment-8'
    };
    const later = { user: { type: 'User' }, body: 'Looking at it.', html_url: 'https://github.com/octo/app/issues/4#issuecomment-9' };
    const api = milestoneRepo({ issues: [{ number: 4, labels: [label('status:business-blocked')] }], comments: [question, later] });
    await followUp(ctxFor({ task: 'readiness-review', milestone: 'JIRA:DEV-1', 'requested-by': 'alice' }), api, silent);
    const { body } = posts(api, /issues\/4\/comments$/)[0].body;
    assert.match(body, /stopped at \*\*business-refinement\*\*/);
    // The readiness run's blocker comment is the question, not the newer comment of a person.
    assert.match(body, /\*\*Questions\*\*\n\n> Blocked: the export currency is undecided\n>\n> @\u200balice two answers are needed\.\n>\n> 1\. USD or BRL\?\n> 2\. Round half up\?\n\nFull questions and details: https:\/\/github\.com\/octo\/app\/issues\/4#issuecomment-8\n/);
    assert.equal(body.match(/^Reply `\/ai-resume`/gm).length, 1);
  });

  it('only links a question comment that is not a blocker comment', async () => {
    const question = { user: { type: 'User' }, body: 'Which currency, @bob?', html_url: 'https://github.com/octo/app/issues/4#issuecomment-1' };
    const api = milestoneRepo({ issues: [{ number: 4, labels: [label('status:technical-blocked')] }], comments: [question] });
    await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1' }), api, silent);
    const { body } = posts(api, /issues\/4\/comments$/)[0].body;
    assert.doesNotMatch(body, /\*\*Questions\*\*|@bob/);
    assert.match(body, /\nQuestions and details: https:\/\/github\.com\/octo\/app\/issues\/4#issuecomment-1\n/);
  });

  it('quotes the blocker comment of an escalated implement run', async () => {
    const blocker = { user: { type: 'Bot' }, body: '<!-- ai-delivery blocker stage=implement -->\nBlocked: the API contract is ambiguous\n\n1. Keep the v1 field?', html_url: 'https://github.com/octo/app/issues/6#issuecomment-3' };
    const api = milestoneRepo({
      issues: [{ number: 6, milestone: { title: 'JIRA:DEV-1' }, labels: [label('status:in-progress'), label('ai:needs-human')] }],
      comments: [blocker],
      extra: [['GET', /^\/repos\/octo\/app\/pulls\?state=open&head=octo%3Afeat%2Fdev-1-6-login$/, []]]
    });
    await followUp(ctxFor({ task: 'implement', issue: '6', branch: 'feat/dev-1-6-login', 'base-branch': 'feat/dev-1', 'escalation-label': 'ai:needs-human' }), api, silent);
    const { body } = posts(api, /issues\/6\/comments$/)[0].body;
    assert.match(body, /The implementation of issue #6 was escalated to a human \(https:\/\/github\.com\/octo\/app\/actions\/runs\/42\)\./);
    assert.match(body, /\*\*Questions\*\*\n\n> Blocked: the API contract is ambiguous\n>\n> 1\. Keep the v1 field\?\n\nFull questions and details: https:\/\/github\.com\/octo\/app\/issues\/6#issuecomment-3\n/);
  });

  it('on failure hands off the run and moves the stuck issue back to ready', async () => {
    const api = milestoneRepo({
      issues: [{ number: 6, milestone: { title: 'JIRA:DEV-1' }, labels: [label('status:in-progress')] }],
      extra: [['GET', /^\/repos\/octo\/app\/pulls\?state=open&head=octo%3Afeat%2Fdev-1-6-login$/, []]]
    });
    await followUp(ctxFor({ task: 'implement', result: 'failure', issue: '6', branch: 'feat/dev-1-6-login', 'base-branch': 'feat/dev-1' }), api, silent);
    assert.ok(api.calls.some((call) => call.method === 'DELETE' && call.path === '/repos/octo/app/issues/6/labels/status%3Ain-progress'));
    assert.deepEqual(posts(api, /issues\/6\/labels$/)[0].body, { labels: ['status:ready'] });
    const [comment] = posts(api, /issues\/6\/comments$/);
    assert.match(comment.body.body, /The implement run failed: https:\/\/github\.com\/octo\/app\/actions\/runs\/42/);
    assert.match(comment.body.body, /-f issue=6 -f branch=feat\/dev-1-6-login -f base_branch=feat\/dev-1/);
  });

  it('on failure without any issue opens a tracking issue', async () => {
    const api = fakeApi([
      ['GET', /^\/repos\/octo\/app$/, { default_branch: 'main' }],
      ['GET', /^\/repos\/octo\/app\/milestones\?state=all$/, []],
      ['GET', /^\/repos\/octo\/app\/issues\?state=open$/, []],
      ['POST', /^\/repos\/octo\/app\/issues$/, { number: 11 }],
      ['GET', /^\/repos\/octo\/app\/issues\/11\/comments$/, []],
      ['POST', /^\/repos\/octo\/app\/issues\/11\/comments$/, {}]
    ]);
    await followUp(ctxFor({ task: 'business-refinement', result: 'cancelled', source: 'DEV-9', 'requested-by': 'alice' }), api, silent);
    assert.equal(posts(api, /issues$/)[0].body.title, 'DEV-9 - business-refinement');
    assert.match(posts(api, /issues\/11\/comments$/)[0].body.body, /was cancelled or timed out/);
  });

  const resolveRuns = (timeline = [], createdAt = '2026-11-27T10:00:00Z') => [
    ['GET', /^\/repos\/octo\/app\/issues\/9\/timeline$/, timeline],
    ['GET', /^\/repos\/octo\/app\/actions\/runs\/42$/, { created_at: createdAt, run_started_at: '2026-11-27T11:00:00Z' }]
  ];
  const openPr = { event: 'cross-referenced', source: { issue: { number: 30, state: 'open', pull_request: {} } } };

  it('only hands off a failed issue-resolve run, without touching its milestone', async () => {
    const api = milestoneRepo({ issues: [{ number: 9, milestone: { title: 'JIRA:DEV-1' }, labels: [] }], extra: resolveRuns([openPr]) });
    assert.match((await followUp(ctxFor({ task: 'issue-resolve', issue: '9', 'requested-by': 'alice' }), api, silent)).join('\n'), /Nothing to do/);
    await followUp(ctxFor({ task: 'issue-resolve', result: 'failure', issue: '9', 'requested-by': 'alice' }), api, silent);
    assert.equal(api.calls.filter((call) => call.method === 'PATCH').length, 0);
    assert.equal(posts(api, /dispatches$/).length, 0);
    const [comment] = posts(api, /issues\/9\/comments$/);
    assert.match(comment.body.body, /stopped at \*\*issue-resolve\*\*/);
    assert.match(comment.body.body, /gh workflow run ai-tech\.yml -f issue=9 -f requested_by=alice/);
  });

  it('hands off a successful issue-resolve run that left no pull request or blocker comment', async () => {
    const closedPr = { event: 'cross-referenced', source: { issue: { number: 31, state: 'closed', pull_request: {} } } };
    const comments = [
      { body: '<!-- ai-delivery blocker stage=issue-resolve -->\nBlocked: earlier run', created_at: '2026-11-27T09:59:00Z' },
      { body: 'resumed **issue-resolve** -> https://github.com/octo/app/actions/runs/42', created_at: '2026-11-27T10:00:05Z' },
      { body: 'Any news?', created_at: '2026-11-27T10:30:00Z' }
    ];
    const api = milestoneRepo({ issues: [{ number: 9, state: 'open', labels: [] }], comments, extra: resolveRuns([closedPr]) });
    const summary = (await followUp(ctxFor({ task: 'issue-resolve', issue: '9', 'requested-by': 'alice' }), api, silent)).join('\n');
    assert.match(summary, /Handed issue-resolve off on #9 \(no-pr\)/);
    const [comment] = posts(api, /issues\/9\/comments$/);
    assert.match(comment.body.body, /ended without a pull request or a blocker comment/);
    assert.equal(posts(api, /dispatches$/).length, 0);
  });

  it('accepts an issue-resolve run that posted a blocker comment or closed the issue', async () => {
    // Posted after the first attempt was created and before a re-run attempt started.
    const blocker = { body: '<!-- ai-delivery blocker stage=issue-resolve -->\nBlocked: questions', created_at: '2026-11-27T10:05:00Z' };
    const commented = milestoneRepo({ issues: [{ number: 9, state: 'open', labels: [] }], comments: [blocker], extra: resolveRuns() });
    assert.match((await followUp(ctxFor({ task: 'issue-resolve', issue: '9' }), commented, silent)).join('\n'), /Nothing to do/);
    const closed = milestoneRepo({ issues: [{ number: 9, state: 'closed', labels: [] }] });
    assert.match((await followUp(ctxFor({ task: 'issue-resolve', issue: '9' }), closed, silent)).join('\n'), /Nothing to do/);
    assert.equal(posts(commented, /comments$/).length + posts(closed, /comments$/).length, 0);
  });

  it('hands off only a failed dependency-update run, on a tracking issue', async () => {
    const api = fakeApi([
      ['GET', /^\/repos\/octo\/app$/, { default_branch: 'main' }],
      ['GET', /^\/repos\/octo\/app\/milestones\?state=all$/, []],
      ['GET', /^\/repos\/octo\/app\/issues\?state=open$/, []],
      ['POST', /^\/repos\/octo\/app\/issues$/, { number: 12 }],
      ['GET', /^\/repos\/octo\/app\/issues\/12\/comments$/, []],
      ['POST', /^\/repos\/octo\/app\/issues\/12\/comments$/, {}]
    ]);
    assert.match((await followUp(ctxFor({ task: 'dependency-update', 'requested-by': 'alice' }), api, silent)).join('\n'), /Nothing to do/);
    assert.equal(posts(api, /issues$/).length, 0);
    await followUp(ctxFor({ task: 'dependency-update', result: 'failure', 'requested-by': 'alice' }), api, silent);
    assert.equal(posts(api, /dispatches$/).length, 0);
    assert.equal(posts(api, /issues$/)[0].body.title, 'AI delivery - dependency-update');
    const [comment] = posts(api, /issues\/12\/comments$/);
    assert.match(comment.body.body, /stopped at \*\*dependency-update\*\*/);
    assert.match(comment.body.body, /gh workflow run ai-tech\.yml -f requested_by=alice/);
  });

  it('does not dispatch with chaining off', async () => {
    const api = milestoneRepo({ issues: [{ number: 4, labels: [label('status:ready')] }] });
    const summary = await followUp(ctxFor({ task: 'readiness-review', milestone: 'JIRA:DEV-1', chain: 'false' }), api, silent);
    assert.equal(posts(api, /dispatches$/).length, 0);
    assert.match(summary.join('\n'), /Chaining is off/);
  });

  it('hands off when the dispatch fails', async () => {
    const api = milestoneRepo({
      issues: [{ number: 4, labels: [label('status:ready')] }],
      extra: [['POST', /dispatches$/, () => { throw Object.assign(new Error('not found'), { status: 404 }); }]]
    });
    await followUp(ctxFor({ task: 'readiness-review', milestone: 'JIRA:DEV-1' }), api, silent);
    assert.match(posts(api, /issues\/4\/comments$/)[0].body.body, /could not dispatch ai-orchestrate\.yml: not found/);
  });
});

describe('dispatchWorkflow', () => {
  it('drops inputs an older caller does not declare', async () => {
    let attempts = 0;
    const api = fakeApi([['POST', /dispatches$/, (match, body) => {
      attempts += 1;
      if (body.inputs.requested_by) throw Object.assign(new Error('failed with 422: Unexpected inputs provided: ["requested_by"]'), { status: 422 });
      return null;
    }]]);
    const result = await dispatchWorkflow(api, REPO, 'ai-orchestrate.yml', 'main', { milestone: 'M1', requested_by: 'alice' }, silent);
    assert.equal(attempts, 2);
    assert.deepEqual(result, { inputs: { milestone: 'M1' }, url: '' });
  });

  it('dispatches without run details when the server rejects them', async () => {
    const api = fakeApi([['POST', /dispatches$/, (match, body) => {
      if (body.return_run_details) throw Object.assign(new Error('failed with 422: "return_run_details" is not a permitted key.'), { status: 422 });
      if (body.inputs.requested_by) throw Object.assign(new Error('failed with 422: Unexpected inputs provided: ["requested_by"]'), { status: 422 });
      return null;
    }]]);
    const result = await dispatchWorkflow(api, REPO, 'ai-orchestrate.yml', 'main', { milestone: 'M1', requested_by: 'alice' }, silent);
    assert.deepEqual(result, { inputs: { milestone: 'M1' }, url: '' });
    assert.equal(api.calls.length, 3);
  });
});

describe('handoff', () => {
  it('escalates a pull request to the requester of its milestone', async () => {
    const api = fakeApi([
      ['GET', /^\/repos\/octo\/app\/pulls\/7$/, { number: 7, user: { login: 'agent[bot]' }, base: { ref: 'feat/m1' }, milestone: { title: 'M1', description: '<!-- ai-delivery requested-by=alice -->' } }],
      ['GET', /^\/repos\/octo\/app\/issues\/7\/comments$/, []],
      ['POST', /^\/repos\/octo\/app\/issues\/7\/comments$/, {}]
    ]);
    const ctx = ctxFor({ command: 'handoff', task: 'pr-fix', pr: '7', marker: '<!-- pr-fix escalated -->', blocker: 'Automatic fixes stopped after 3 rounds.', 'escalation-label': 'ai:needs-human' });
    ctx.ownWorkflow = 'pr-fix.yml';
    await handoff(ctx, api, silent);
    const { body } = posts(api, /comments$/)[0].body;
    assert.match(body, /^<!-- pr-fix escalated -->\n@alice the AI delivery flow stopped at \*\*pr-fix\*\* \(milestone `M1`, pull request #7\)/);
    assert.match(body, /Reply `\/ai-resume` \(optionally with instructions on the next lines\) to continue: pr-fix -> merge decision\./);
    assert.match(body, /gh pr edit 7 --remove-label ai:needs-human && gh workflow run pr-fix\.yml -f pr_number=7/);
  });

  const prRepo = (comments) => fakeApi([
    ['GET', /^\/repos\/octo\/app\/pulls\/7$/, { number: 7, user: { login: 'agent[bot]' }, base: { ref: 'feat/m1' }, milestone: null }],
    ['GET', /^\/repos\/octo\/app\/issues\/7\/comments$/, comments],
    ['POST', /^\/repos\/octo\/app\/issues\/7\/comments$/, {}],
    ['PATCH', /^\/repos\/octo\/app\/issues\/comments\/\d+$/, {}]
  ]);
  const openHandoff = (marker) => ({
    id: 60,
    user: { login: 'agent[bot]', type: 'Bot' },
    body: `${marker}\n${buildHandoff({ stage: 'pr-fix', pr: 7, label: 'ai:needs-human', workflow: 'pr-fix.yml' })}`
  });

  it('supersedes an open handoff with other markers, so the escalation is posted', async () => {
    const api = prRepo([openHandoff('<!-- pr-fix failed -->')]);
    const summary = await handoff(ctxFor({ task: 'pr-fix', pr: '7', marker: '<!-- pr-fix escalated -->', 'escalation-label': 'ai:needs-human' }), api, silent);
    const patch = api.calls.find((call) => call.method === 'PATCH');
    assert.match(patch.path, /comments\/60$/);
    assert.match(patch.body.body, /state=superseded/);
    assert.match(posts(api, /comments$/)[0].body.body, /^<!-- pr-fix escalated -->/);
    assert.match(summary.join('\n'), /Superseded/);
  });

  describe('with head-marker', () => {
    const HEAD = 'a'.repeat(40);
    const headRepo = (comments, pull = {}) => fakeApi([
      ['GET', /^\/repos\/octo\/app\/pulls\/7$/, { number: 7, state: 'open', user: { login: 'agent[bot]' }, head: { sha: HEAD }, base: { ref: 'feat/m1' }, milestone: null, ...pull }],
      ['GET', /^\/repos\/octo\/app\/issues\/7\/comments$/, comments],
      ['POST', /^\/repos\/octo\/app\/issues\/7\/comments$/, {}],
      ['PATCH', /^\/repos\/octo\/app\/issues\/comments\/\d+$/, {}]
    ]);
    const failed = (values = {}) => ctxFor({ task: 'pr-fix', pr: '7', 'head-marker': 'pr-fix gate-failed', blocker: 'The gate failed.', ...values });
    const writes = (api) => api.calls.filter((call) => call.method !== 'GET').map((call) => `${call.method} ${call.path.split('/app/')[1]}`);
    const first = async (values) => {
      const api = headRepo([]);
      await handoff(failed(values), api, silent);
      return { id: 70, user: { login: 'agent[bot]', type: 'Bot' }, body: posts(api, /comments$/)[0].body.body };
    };

    it('starts with the marker of the head, links the run, and names the stage to resume', async () => {
      const { body } = await first();
      assert.ok(body.startsWith(`<!-- pr-fix gate-failed head=${HEAD} -->\n`));
      assert.match(body, /actions\/runs\/42/);
      assert.match(body, /^Reply `\/ai-resume pr-fix` \(optionally/m);
      assert.equal(isOpenHandoff(body), true);
      assert.match(setHandoffState(body, 'resumed', 'Resumed by @alice.'), /^Resumed by @alice\.$/m);
    });

    it('updates that comment on the same commit, open or already resumed, with the newest run', async () => {
      const comment = await first();
      for (const body of [comment.body, setHandoffState(comment.body, 'resumed', 'Resumed by @alice.')]) {
        const api = headRepo([{ ...comment, body }]);
        const ctx = failed();
        ctx.runUrl = 'https://github.com/octo/app/actions/runs/43';
        const summary = await handoff(ctx, api, silent);
        assert.deepEqual(writes(api), ['PATCH issues/comments/70']);
        const updated = api.calls.at(-1).body.body;
        assert.match(updated, /runs\/43/);
        assert.doesNotMatch(updated, /runs\/42|Resumed by/);
        assert.equal(isOpenHandoff(updated), true);
        assert.match(summary.join('\n'), /Updated the pr-fix handoff/);
      }
    });

    it('posts a new one on another commit and supersedes the open one', async () => {
      const comment = await first();
      const api = headRepo([{ ...comment, body: comment.body.replace(HEAD, 'b'.repeat(40)) }]);
      await handoff(failed(), api, silent);
      assert.deepEqual(writes(api), ['PATCH issues/comments/70', 'POST issues/7/comments']);
      assert.match(api.calls.find((call) => call.method === 'PATCH').body.body, /state=superseded/);
    });

    it('supersedes a newer open handoff of the stage when it opens the earlier one again', async () => {
      const comment = await first();
      const resumed = { ...comment, body: setHandoffState(comment.body, 'resumed', 'Resumed by @alice.') };
      const api = headRepo([resumed, { ...openHandoff('<!-- pr-fix failed -->'), id: 80 }]);
      await handoff(failed(), api, silent);
      assert.deepEqual(writes(api), ['PATCH issues/comments/80', 'PATCH issues/comments/70']);
      assert.match(api.calls.find((call) => call.path.endsWith('/80')).body.body, /^Superseded by an updated handoff above\.$/m);
    });

    it('ignores the marker in a comment by a person, and a pull request that is not open', async () => {
      const comment = await first();
      const person = headRepo([{ ...comment, user: { login: 'mallory', type: 'User' } }]);
      await handoff(failed(), person, silent);
      assert.deepEqual(writes(person), ['POST issues/7/comments']);
      const closed = headRepo([], { state: 'closed' });
      assert.match((await handoff(failed(), closed, silent))[0], /not open/);
      assert.deepEqual(writes(closed), []);
    });

    it('needs a pull request and plain words', async () => {
      await assert.rejects(handoff(failed({ 'head-marker': 'x --> y' }), headRepo([]), silent), /'head-marker' must be/);
      await assert.rejects(handoff(ctxFor({ task: 'implement', issue: '7', 'head-marker': 'x' }), headRepo([]), silent), /requires 'pr'/);
    });
  });

  it('does not repeat an open handoff with the same markers', async () => {
    const api = prRepo([openHandoff('<!-- pr-fix failed -->')]);
    const summary = await handoff(ctxFor({ task: 'pr-fix', pr: '7', marker: '<!-- pr-fix failed -->' }), api, silent);
    assert.equal(posts(api, /comments$/).length, 0);
    assert.equal(api.calls.filter((call) => call.method === 'PATCH').length, 0);
    assert.match(summary[0], /already has an open pr-fix handoff/);
  });

  describe('requester of a pull request', () => {
    const withMarker = (title, login) => ({ title, description: `x\n<!-- ai-delivery requested-by=${login} -->` });
    const pull = (overrides = {}) => ({ number: 7, user: { login: 'agent[bot]', type: 'Bot' }, base: { ref: 'release/m1' }, milestone: null, body: '', ...overrides });
    const repoFor = (pr, { issues = {}, closing = [] } = {}) => fakeApi([
      ['GET', /^\/repos\/octo\/app\/pulls\/7$/, pr],
      ['GET', /^\/repos\/octo\/app\/issues\/(\d+)$/, (match) => {
        if (!issues[match[1]]) throw Object.assign(new Error('Not Found'), { status: 404 });
        return issues[match[1]];
      }]
    ], { repository: { pullRequest: { closingIssuesReferences: { nodes: closing } } } });

    it('reads the marker of the pull request milestone', async () => {
      assert.equal((await pullRequestContext(repoFor(pull({ milestone: withMarker('M1', 'alice') })), REPO, 7)).requestedBy, 'alice');
    });

    it('reads the marker of the milestone of a linked closing issue', async () => {
      const context = await pullRequestContext(repoFor(pull(), { closing: [{ number: 3, milestone: withMarker('M2', 'bob') }] }), REPO, 7);
      assert.deepEqual([context.requestedBy, context.milestone], ['bob', 'M2']);
    });

    it('reads the milestone of an issue the body closes when GitHub links none (a pull request into a release branch)', async () => {
      const api = repoFor(pull({ body: '## Ticket\nCloses #224' }), { issues: { 224: { number: 224, milestone: withMarker('v0.1.0-beta.2.2.30', 'fbrissi'), user: { login: 'carol', type: 'User' } } } });
      const context = await pullRequestContext(api, REPO, 7);
      assert.deepEqual([context.requestedBy, context.milestone], ['fbrissi', 'v0.1.0-beta.2.2.30']);
    });

    it('falls back to the issue assignee, then its author, then the pull request author when they are people', async () => {
      const issue = (fields) => ({ issues: { 5: { number: 5, milestone: { title: 'M3', description: '' }, ...fields } } });
      const body = { body: 'Fixes #5' };
      assert.equal((await pullRequestContext(repoFor(pull(body), issue({ assignees: [{ login: 'agent[bot]', type: 'Bot' }, { login: 'dave', type: 'User' }], user: { login: 'erin', type: 'User' } })), REPO, 7)).requestedBy, 'dave');
      assert.equal((await pullRequestContext(repoFor(pull(body), issue({ assignees: [], user: { login: 'erin', type: 'User' } })), REPO, 7)).requestedBy, 'erin');
      assert.equal((await pullRequestContext(repoFor(pull({ ...body, user: { login: 'frank', type: 'User' } }), issue({ user: { login: 'agent[bot]', type: 'Bot' } })), REPO, 7)).requestedBy, 'frank');
      assert.equal((await pullRequestContext(repoFor(pull({ body: 'Closes #99' })), REPO, 7)).requestedBy, '');
    });

    it('opens a handoff without a requester with a capitalized sentence', async () => {
      const api = fakeApi([
        ['GET', /^\/repos\/octo\/app\/pulls\/7$/, pull()],
        ['GET', /^\/repos\/octo\/app\/issues\/7\/comments$/, []],
        ['POST', /^\/repos\/octo\/app\/issues\/7\/comments$/, {}]
      ]);
      await handoff(ctxFor({ task: 'code-review', pr: '7' }), api, silent);
      assert.match(posts(api, /comments$/)[0].body.body, /^The AI delivery flow stopped at \*\*code-review\*\* \(pull request #7\)/);
    });

    it('reads closing keywords from a pull request body', () => {
      assert.deepEqual(closingRefs('Closes #224\n- fixes: #3\nResolved #9 and refs #10\nThis does not fix #12 yet.'), [3, 9, 224]);
      assert.equal(closingRefs(Array.from({ length: 12 }, (item, index) => `Closes #${index + 1}`).join('\n')).length, 10);
    });

    it('keeps the lookup going and warns when an issue read fails for another reason', async () => {
      const warnings = [];
      const api = fakeApi([
        ['GET', /^\/repos\/octo\/app\/pulls\/7$/, pull({ body: 'Closes #5\nCloses #6', user: { login: 'frank', type: 'User' } })],
        ['GET', /^\/repos\/octo\/app\/issues\/5$/, () => { throw Object.assign(new Error('Server Error'), { status: 502 }); }],
        ['GET', /^\/repos\/octo\/app\/issues\/6$/, { number: 6, milestone: withMarker('M6', 'gina') }]
      ], () => { throw new Error('GraphQL down'); });
      const context = await pullRequestContext(api, REPO, 7, { warning: (message) => warnings.push(message) });
      assert.deepEqual([context.requestedBy, context.source], ['gina', 'marker']);
      assert.match(warnings.join('\n'), /Could not read issue #5 of PR #7: Server Error/);
    });

    it('explains the request with the caller\'s text, for an approval that depends on the risk rating', async () => {
      const api = fakeApi([
        ['GET', /^\/repos\/octo\/app\/pulls\/7$/, pull({ body: 'Closes #5' })],
        ['GET', /^\/repos\/octo\/app\/issues\/5$/, { number: 5, milestone: null, user: { login: 'frank', type: 'User' } }],
        ['GET', /^\/repos\/octo\/app\/issues\/7\/comments$/, []],
        ['POST', /^\/repos\/octo\/app\/issues\/7\/comments$/, {}],
        ['POST', /requested_reviewers$/, {}]
      ]);
      await requestReview(ctxFor({ pr: '7', blocker: 'The merge decision rated the risk at 4 or higher,\nwhich needs 1 human approval.' }), api, silent);
      const body = posts(api, /comments$/)[0].body.body;
      assert.match(body, /^<!-- merge-decision review-requested=frank -->\n@frank The merge decision rated the risk at 4 or higher, which needs 1 human approval\. The approval dispatches the merge decision again\./);
      assert.doesNotMatch(body, /before the merge decision can run/);
    });

    it('never asks the author of a pull request to approve it when only a fallback found them', async () => {
      const routes = (pr) => fakeApi([
        ['GET', /^\/repos\/octo\/app\/pulls\/7$/, pr],
        ['GET', /^\/repos\/octo\/app\/issues\/5$/, { number: 5, milestone: null, user: { login: 'frank', type: 'User' } }],
        ['GET', /^\/repos\/octo\/app\/issues\/7\/comments$/, []],
        ['POST', /^\/repos\/octo\/app\/issues\/7\/comments$/, {}],
        ['POST', /requested_reviewers$/, {}]
      ]);
      const own = routes(pull({ body: 'Closes #5', user: { login: 'frank', type: 'User' } }));
      assert.match((await requestReview(ctxFor({ pr: '7' }), own, silent))[0], /No requester found/);
      assert.equal(posts(own, /comments$/).length, 0);
      const other = routes(pull({ body: 'Closes #5' }));
      await requestReview(ctxFor({ pr: '7' }), other, silent);
      assert.deepEqual(posts(other, /requested_reviewers$/)[0].body, { reviewers: ['frank'] });
    });
  });

  it('rejects markers that are not HTML comments', async () => {
    await assert.rejects(handoff(ctxFor({ task: 'pr-fix', pr: '7', marker: 'hello' }), fakeApi([]), silent), /must be HTML comments/);
  });
});

describe('resume', () => {
  const handoffBody = buildHandoff({ stage: 'pr-fix', pr: 7, milestone: 'M1', requestedBy: 'alice', label: 'ai:needs-human', workflow: 'pr-fix.yml' });
  const handoff = { id: 50, user: { login: 'agent[bot]', type: 'Bot' }, body: handoffBody };
  const eventFor = (body = '/ai-resume', overrides = {}) => ({
    action: 'created',
    comment: { id: 99, user: { login: 'bob', type: 'User' }, body },
    issue: { number: 7, pull_request: {}, milestone: { title: 'M1' } },
    repository: { default_branch: 'main' },
    ...overrides
  });
  const routes = (comments = [handoff], extra = []) => [
    ...extra,
    ['POST', /issues\/comments\/99\/reactions$/, {}],
    ['GET', /collaborators\/bob\/permission$/, { permission: 'write', role_name: 'write' }],
    ['GET', /issues\/7\/comments$/, comments],
    ['POST', /issues\/7\/comments$/, {}],
    ['PATCH', /issues\/comments\/50$/, {}],
    ['DELETE', /issues\/7\/labels\/ai%3Aneeds-human$/, []],
    ['GET', /milestones\?state=all$/, [{ number: 1, title: 'M1', description: 'x\n\n<!-- ai-delivery-dispatches orchestrate=3 -->' }]],
    ['PATCH', /milestones\/1$/, {}],
    ['POST', /dispatches$/, { html_url: 'https://github.com/octo/app/actions/runs/5' }]
  ];
  const ctx = () => ctxFor({ 'bot-login': 'agent[bot]' });

  it('acts only on a new /ai-resume comment written by a person', () => {
    assert.deepEqual(parseResumeEvent(eventFor('/ai-resume pr-fix keep the API\nand the tests')).instructions, 'keep the API\nand the tests');
    assert.equal(parseResumeEvent(eventFor('/ai-resume pr-fix')).stage, 'pr-fix');
    assert.equal(parseResumeEvent(eventFor('/ai-resume please hurry')).stage, '');
    assert.match(parseResumeEvent(eventFor('please /ai-resume')).skip, /not an \/ai-resume command/);
    assert.match(parseResumeEvent(eventFor('/ai-resumed')).skip, /not an \/ai-resume command/);
    assert.match(parseResumeEvent({ ...eventFor(), action: 'edited' }).skip, /not a new comment/);
    assert.match(parseResumeEvent(eventFor('/ai-resume', { comment: { id: 1, user: { login: 'agent[bot]', type: 'Bot' }, body: '/ai-resume' } })).skip, /not a person/);
  });

  it('leaves a redecide marker before dispatching a named merge decision', async () => {
    const api = fakeApi(routes([]));
    await resume(ctx(), api, silent, eventFor('/ai-resume merge-decision'));
    const dispatch = api.calls.find((call) => call.path.endsWith('/dispatches'));
    assert.equal(dispatch.path, '/repos/octo/app/actions/workflows/merge-decision.yml/dispatches');
    assert.deepEqual(dispatch.body.inputs, { pr_number: '7' });
    const comments = posts(api, /issues\/7\/comments$/);
    assert.match(comments[0].body.body, /^<!-- merge-decision redecide -->\n@bob asked for a new merge decision/);
    assert.ok(api.calls.indexOf(comments[0]) < api.calls.indexOf(dispatch));
    assert.match(comments[1].body.body, /resumed \*\*merge-decision\*\*/);
  });

  it('resumes a merge-decision handoff on its pull request', async () => {
    const body = buildHandoff({ stage: 'merge-decision', pr: 7, requestedBy: 'alice', workflow: 'merge-decision.yml' });
    const api = fakeApi(routes([{ ...handoff, body }]));
    await resume(ctx(), api, silent, eventFor('/ai-resume'));
    assert.ok(api.calls.some((call) => call.path === '/repos/octo/app/actions/workflows/merge-decision.yml/dispatches'));
    assert.ok(posts(api, /issues\/7\/comments$/).some((call) => call.body.body.startsWith('<!-- merge-decision redecide -->')));
    assert.match(body, /gh workflow run merge-decision\.yml -f pr_number=7/);
  });

  it('lets only its own App name the workflow a handoff resumes', async () => {
    const body = buildHandoff({ stage: 'qa', pr: 7, requestedBy: 'alice', workflow: 'deploy.yml' });
    const reviewer = { id: 50, user: { login: 'reviewer[bot]', type: 'Bot' }, body };
    const trusting = () => ctxFor({ 'bot-login': 'agent[bot]', 'trusted-bots': 'reviewer[bot]' });
    const api = fakeApi(routes([reviewer]));
    await resume(trusting(), api, silent, eventFor('/ai-resume'));
    const dispatches = api.calls.filter((call) => call.path.endsWith('/dispatches')).map((call) => call.path);
    assert.deepEqual(dispatches, ['/repos/octo/app/actions/workflows/qa.yml/dispatches']);
    const own = fakeApi(routes([{ ...reviewer, user: { login: 'agent[bot]', type: 'Bot' }, body: buildHandoff({ stage: 'qa', pr: 7, workflow: 'renamed-qa.yml' }) }]));
    await resume(trusting(), own, silent, eventFor('/ai-resume'));
    assert.ok(own.calls.some((call) => call.path === '/repos/octo/app/actions/workflows/renamed-qa.yml/dispatches'));
  });

  it('marks the open handoff resumed, removes the label, dispatches with the instructions, and replies', async () => {
    const api = fakeApi(routes());
    await resume(ctx(), api, silent, eventFor('/ai-resume\nOnly fix the lint errors.'));
    const dispatch = api.calls.find((call) => call.path.endsWith('/dispatches'));
    assert.equal(dispatch.path, '/repos/octo/app/actions/workflows/pr-fix.yml/dispatches');
    assert.deepEqual(dispatch.body.inputs, { pr_number: '7', instructions: 'Only fix the lint errors.' });
    const edits = api.calls.filter((call) => call.method === 'PATCH' && call.path.endsWith('comments/50'));
    assert.equal(edits.length, 2);
    // Closed before the dispatch, then linked to the run.
    assert.ok(api.calls.indexOf(edits[0]) < api.calls.indexOf(dispatch));
    assert.match(edits[0].body.body, /state=resumed -->/);
    assert.match(edits[1].body.body, /^Resumed by @bob -> https:\/\/github\.com\/octo\/app\/actions\/runs\/5$/m);
    assert.doesNotMatch(edits[1].body.body, /Reply `\/ai-resume`/);
    assert.ok(api.calls.some((call) => call.method === 'DELETE' && /labels\/ai%3Aneeds-human$/.test(call.path)));
    assert.equal(api.calls.find((call) => call.path.endsWith('milestones/1')).body.description, 'x');
    assert.deepEqual(posts(api, /reactions$/).map((call) => call.body.content), ['eyes', 'rocket']);
    const comments = posts(api, /issues\/7\/comments$/);
    assert.match(comments[0].body.body, /^<!-- pr-fix resumed -->\n@bob resumed PR Fix/);
    assert.ok(api.calls.indexOf(comments[0]) < api.calls.indexOf(dispatch));
    assert.match(comments[1].body.body, /^@bob resumed \*\*pr-fix\*\* -> https:\/\/github\.com\/octo\/app\/actions\/runs\/5/);
  });

  it('ignores a handoff that was already resumed and lists the stages', async () => {
    const resumed = { ...handoff, body: setHandoffState(handoffBody, 'resumed', 'Resumed by @carol.') };
    const api = fakeApi(routes([resumed]));
    const summary = await resume(ctx(), api, silent, eventFor());
    assert.match(summary[0], /no open handoff/);
    assert.equal(posts(api, /dispatches$/).length, 0);
    assert.match(posts(api, /issues\/7\/comments$/)[0].body.body, /`\/ai-resume <stage>` with one of `business-refinement`/);
  });

  it('runs a named stage without an open handoff from the issue or pull request', async () => {
    const api = fakeApi(routes([]));
    await resume(ctx(), api, silent, eventFor('/ai-resume pr-fix'));
    assert.deepEqual(posts(api, /dispatches$/)[0].body.inputs, { pr_number: '7' });
  });

  it('resumes in the current milestone of the issue when the handoff names another one', async () => {
    const stale = { ...handoff, body: buildHandoff({ stage: 'readiness-review', milestone: 'M-old', issue: 7, requestedBy: 'alice', workflow: 'ai-readiness-review.yml' }) };
    const event = eventFor('/ai-resume', { issue: { number: 7, milestone: { title: 'M1' } } });
    const api = fakeApi(routes([stale], [['GET', /milestones\?state=all$/, [{ number: 1, title: 'M1', description: 'x' }]]]));
    const summary = await resume(ctx(), api, silent, event);
    assert.deepEqual(posts(api, /dispatches$/)[0].body.inputs, { milestone: 'M1', issue: '7', requested_by: 'alice' });
    assert.match(summary.join('\n'), /handoff names milestone M-old, but #7 is in M1 now/);
    assert.match(posts(api, /issues\/7\/comments$/).at(-1).body.body, /milestone M1, where #7 is/);
  });

  describe('without an open handoff', () => {
    const issueEvent = (labels, body = '/ai-resume') => eventFor(body, { issue: { number: 7, milestone: { title: 'M1' }, labels: labels.map((name) => ({ name })) } });
    const issueRoutes = (comments = []) => [
      ...routes(comments),
      ['DELETE', /issues\/7\/labels\/nfse%3Aaguardando-resposta$/, []]
    ];
    const inputs = (api) => posts(api, /dispatches$/)[0]?.body;

    it('resumes the stage a status label names', async () => {
      for (const [label, workflow] of [['status:needs-business-refinement', 'ai-business-refinement.yml'], ['status:needs-technical-refinement', 'ai-technical-refinement.yml'], ['status:business-blocked', 'ai-business-refinement.yml'], ['status:technical-blocked', 'ai-technical-refinement.yml']]) {
        const api = fakeApi(issueRoutes());
        await resume(ctx(), api, silent, issueEvent([label, 'bug']));
        assert.match(posts(api, /dispatches$/)[0].path, new RegExp(`${workflow}/dispatches$`), label);
        assert.equal(inputs(api).inputs.milestone, 'M1');
        assert.match(posts(api, /issues\/7\/comments$/).at(-1).body.body, /stage inferred from the `status:/);
        assert.equal(api.calls.some((call) => call.method === 'DELETE'), false, 'status labels stay');
      }
    });

    it('resumes the stage of a configured label and removes it', async () => {
      const configured = ctxFor({ 'bot-login': 'agent[bot]', 'resume-label-stages': 'nfse:aguardando-resposta=business-refinement' });
      const api = fakeApi(issueRoutes());
      await resume(configured, api, silent, issueEvent(['nfse:aguardando-resposta']));
      assert.match(posts(api, /dispatches$/)[0].path, /ai-business-refinement\.yml\/dispatches$/);
      assert.ok(api.calls.some((call) => call.method === 'DELETE' && /nfse%3Aaguardando-resposta$/.test(call.path)));
    });

    it('keeps the label that names the stage when the dispatch fails, so a retry still finds it', async () => {
      const configured = ctxFor({ 'bot-login': 'agent[bot]', 'resume-label-stages': 'nfse:aguardando-resposta=business-refinement' });
      const api = fakeApi([
        ['POST', /dispatches$/, () => { throw Object.assign(new Error('POST dispatches failed with 403: Forbidden'), { status: 403 }); }],
        ...issueRoutes()
      ]);
      await assert.rejects(resume(configured, api, silent, issueEvent(['nfse:aguardando-resposta'])));
      assert.equal(api.calls.some((call) => call.method === 'DELETE'), false, 'the label was removed before the dispatch');
      assert.match(posts(api, /issues\/7\/comments$/).at(-1).body.body, /could not dispatch/);
    });

    it('keeps asking for the stage when the labels are ambiguous or absent, and on a pull request', async () => {
      const configured = ctxFor({ 'bot-login': 'agent[bot]', 'resume-label-stages': 'nfse:aguardando-resposta=business-refinement' });
      for (const labels of [[], ['bug'], ['status:needs-business-refinement', 'status:needs-technical-refinement']]) {
        const api = fakeApi(issueRoutes());
        const summary = await resume(configured, api, silent, issueEvent(labels));
        assert.match(summary[0], /no open handoff/, labels.join());
        assert.equal(posts(api, /dispatches$/).length, 0);
      }
      const pr = fakeApi(issueRoutes());
      const onPr = eventFor('/ai-resume', { issue: { number: 7, pull_request: {}, milestone: { title: 'M1' }, labels: [{ name: 'status:needs-business-refinement' }] } });
      assert.match((await resume(ctx(), pr, silent, onPr))[0], /no open handoff/);
    });

    it('prefers a named stage over the labels', async () => {
      const api = fakeApi(issueRoutes());
      await resume(ctx(), api, silent, issueEvent(['status:needs-business-refinement'], '/ai-resume technical-refinement'));
      assert.match(posts(api, /dispatches$/)[0].path, /ai-technical-refinement\.yml\/dispatches$/);
    });

    it('rejects a malformed label-stage line', async () => {
      await assert.rejects(resume(ctxFor({ 'bot-login': 'agent[bot]', 'resume-label-stages': 'oops' }), fakeApi(issueRoutes()), silent, issueEvent([])), /resume-label-stages/);
    });
  });

  it('ignores handoffs of untrusted authors and resumes legacy checkbox handoffs', async () => {
    const legacy = { ...handoff, body: handoffBody.replace(/Answer where[^\n]*\nReply[^\n]*\n/, '- [ ] Resume: pr-fix -> continues automatically to merge decision\n').replace(' state=open', '') };
    assert.equal(findHandoff([{ ...handoff, user: { login: 'mallory' } }], ['agent[bot]'], ''), null);
    assert.equal(findHandoff([legacy], ['agent[bot]'], '').open, true);
    const api = fakeApi(routes([legacy]));
    await resume(ctx(), api, silent, eventFor());
    const edited = api.calls.filter((call) => call.method === 'PATCH' && call.path.endsWith('comments/50')).at(-1).body.body;
    assert.match(edited, /^Resumed by @bob -> /m);
    assert.doesNotMatch(edited, /\[ \] Resume/);
  });

  describe('parent handoffs', () => {
    const parentBody = (issues) => buildHandoff({ stage: 'technical-refinement', milestone: 'M1', requestedBy: 'alice', workflow: 'ai-tech.yml', issues });
    const parentHandoff = (issues) => ({ id: 80, user: { login: 'agent[bot]', type: 'Bot' }, body: parentBody(issues) });
    const issueEvent = (number, body = '/ai-resume') => eventFor(body, { issue: { number, milestone: { title: 'M1' } } });
    // The parent handoff comment is stateful: a resume reads it again before each edit.
    const issueRoutes = (number, ownComments, parentComments) => [
      ['GET', /issues\/comments\/80$/, () => parentComments.find((comment) => comment.id === 80) ?? ownComments.find((comment) => comment.id === 80)],
      ['PATCH', /issues\/comments\/80$/, (match, body) => {
        const comment = parentComments.find((item) => item.id === 80) ?? ownComments.find((item) => item.id === 80);
        comment.body = body.body;
        return comment;
      }],
      ['POST', /issues\/comments\/99\/reactions$/, {}],
      ['GET', /collaborators\/bob\/permission$/, { permission: 'write', role_name: 'write' }],
      ['GET', new RegExp(`issues/${number}/comments$`), ownComments],
      ['GET', /issues\/9\/comments$/, parentComments],
      ['POST', /issues\/\d+\/comments$/, {}],
      ['GET', /milestones\?state=all$/, [{ number: 1, title: 'M1', description: '' }]],
      ['POST', /dispatches$/, { html_url: 'https://github.com/octo/app/actions/runs/6' }]
    ];

    it('resumes every blocked sub-issue from the parent with one milestone-wide run', async () => {
      const api = fakeApi(issueRoutes(9, [parentHandoff([4, 5])], []));
      await resume(ctx(), api, silent, issueEvent(9, '/ai-resume\nUse BRL.'));
      const dispatch = posts(api, /dispatches$/)[0];
      assert.equal(dispatch.path, '/repos/octo/app/actions/workflows/ai-tech.yml/dispatches');
      assert.deepEqual(dispatch.body.inputs, {
        milestone: 'M1',
        requested_by: 'alice',
        instructions: 'Use BRL.\nResume the blocked sub-issues #4, #5 of #9: their questions are answered on #9.'
      });
      const edits = api.calls.filter((call) => call.method === 'PATCH' && call.path.endsWith('comments/80'));
      assert.match(edits.at(-1).body.body, /^Resumed by @bob -> https:\/\/github\.com\/octo\/app\/actions\/runs\/6$/m);
      assert.match(edits.at(-1).body.body, /state=resumed/);
    });

    it('resumes one sub-issue from its parent handoff and keeps the handoff open for the others', async () => {
      const api = fakeApi(issueRoutes(4, [], [parentHandoff([4, 5])]), parents({ 4: 9 }));
      await resume(ctx(), api, silent, issueEvent(4));
      assert.deepEqual(posts(api, /dispatches$/)[0].body.inputs, { milestone: 'M1', issue: '4', requested_by: 'alice' });
      const edits = api.calls.filter((call) => call.method === 'PATCH' && call.path.endsWith('comments/80'));
      assert.equal(edits.length, 1);
      assert.match(edits[0].body.body, /issues=5 state=open/);
      assert.match(posts(api, /issues\/4\/comments$/)[0].body.body, /^@bob resumed \*\*technical-refinement\*\*/);
    });

    it('closes the parent handoff when its last sub-issue resumes', async () => {
      const api = fakeApi(issueRoutes(5, [], [parentHandoff([5])]), parents({ 5: 9 }));
      await resume(ctx(), api, silent, issueEvent(5));
      const edits = api.calls.filter((call) => call.method === 'PATCH' && call.path.endsWith('comments/80'));
      assert.match(edits.at(-1).body.body, /^Resumed by @bob on #5 -> https:\/\/github\.com\/octo\/app\/actions\/runs\/6$/m);
      assert.match(edits.at(-1).body.body, /issues=5 state=resumed/);
    });

    it('puts the sub-issue back on the parent handoff when the dispatch fails, keeping what a sibling resumed', async () => {
      const parentComments = [parentHandoff([4, 5, 6])];
      const failing = [['POST', /dispatches$/, () => {
        // A sibling resumed meanwhile.
        parentComments[0].body = setHandoffIssues(parentComments[0].body, [4]);
        throw Object.assign(new Error('boom'), { status: 500 });
      }], ...issueRoutes(5, [], parentComments)];
      const api = fakeApi(failing, parents({ 5: 9 }));
      await assert.rejects(resume(ctx(), api, silent, issueEvent(5)), /boom/);
      assert.match(parentComments[0].body, /issues=4,5 state=open/);
    });

    it('reopens the parent handoff for the sub-issue when it was closed meanwhile and the dispatch fails', async () => {
      const parentComments = [parentHandoff([4, 5])];
      const failing = [['POST', /dispatches$/, () => {
        parentComments[0].body = setHandoffState(parentComments[0].body, 'resumed', 'Resumed by @carol.');
        throw Object.assign(new Error('boom'), { status: 500 });
      }], ...issueRoutes(4, [], parentComments)];
      const api = fakeApi(failing, parents({ 4: 9 }));
      await assert.rejects(resume(ctx(), api, silent, issueEvent(4)), /boom/);
      assert.match(parentComments[0].body, /issues=4,5 state=open/);
    });

    it('keeps the parent\'s own handoff open when its last sub-issue resumes', async () => {
      const own = { id: 80, user: { login: 'agent[bot]', type: 'Bot' }, body: buildHandoff({ stage: 'technical-refinement', milestone: 'M1', issue: 9, workflow: 'ai-tech.yml', issues: [4] }) };
      const parentComments = [own];
      const api = fakeApi(issueRoutes(4, [], parentComments), parents({ 4: 9 }));
      await resume(ctx(), api, silent, issueEvent(4));
      assert.equal(posts(api, /dispatches$/)[0].body.inputs.issue, '4');
      assert.match(parentComments[0].body, /issue=9 .*issues= state=open/);
    });

    it('rejects a sub-issue a parallel resume already took off the handoff', async () => {
      const listed = parentHandoff([4, 5]);
      const stale = { ...listed, body: listed.body };
      const parentComments = [stale];
      // The listing still shows #4, but the comment read before the edit no longer does.
      const routes = issueRoutes(4, [], parentComments);
      routes[0] = ['GET', /issues\/comments\/80$/, { ...listed, body: setHandoffIssues(listed.body, [5]) }];
      const api = fakeApi(routes, parents({ 4: 9 }));
      const summary = await resume(ctx(), api, silent, issueEvent(4));
      assert.match(summary[0], /#4 was already resumed from the handoff on #9/);
      assert.equal(posts(api, /dispatches$/).length, 0);
    });

    it('resumes a parent that was blocked itself for the whole milestone', async () => {
      const own = { id: 80, user: { login: 'agent[bot]', type: 'Bot' }, body: buildHandoff({ stage: 'technical-refinement', milestone: 'M1', issue: 9, workflow: 'ai-tech.yml', issues: [4] }) };
      const api = fakeApi(issueRoutes(9, [own], []));
      await resume(ctx(), api, silent, issueEvent(9));
      const { inputs } = posts(api, /dispatches$/)[0].body;
      assert.equal(inputs.issue, undefined);
      assert.match(inputs.instructions, /#4 of #9/);
    });

    it('does not resume a sub-issue the parent handoff does not list', async () => {
      const api = fakeApi(issueRoutes(6, [], [parentHandoff([4, 5])]), parents({ 6: 9 }));
      const summary = await resume(ctx(), api, silent, issueEvent(6));
      assert.match(summary[0], /no open handoff/);
      assert.equal(posts(api, /dispatches$/).length, 0);
    });
  });

  it('rejects an unknown stage with the list of stages', async () => {
    const api = fakeApi(routes());
    const summary = await resume(ctx(), api, silent, eventFor('/ai-resume deploy-prod'));
    assert.match(summary[0], /`deploy-prod` is not a stage/);
    assert.equal(posts(api, /dispatches$/).length, 0);
    assert.match(posts(api, /issues\/7\/comments$/)[0].body.body, /`issue-resolve`/);
  });

  it('refuses people without write permission with a reply', async () => {
    const api = fakeApi(routes([handoff], [['GET', /permission$/, { permission: 'read', role_name: 'triage' }]]));
    const summary = await resume(ctx(), api, silent, eventFor());
    assert.match(summary[0], /you have triage/);
    assert.equal(posts(api, /dispatches$/).length, 0);
  });

  it('reopens the handoff and fails when the dispatch fails', async () => {
    const api = fakeApi(routes([handoff], [['POST', /dispatches$/, () => { throw Object.assign(new Error('boom'), { status: 500 }); }]]));
    await assert.rejects(resume(ctx(), api, silent, eventFor()), /boom/);
    const edited = api.calls.filter((call) => call.method === 'PATCH' && call.path.endsWith('comments/50')).at(-1).body.body;
    assert.equal(edited, handoffBody);
    assert.match(posts(api, /issues\/7\/comments$/).at(-1).body.body, /could not dispatch pr-fix\.yml \(500\)/);
  });
});

describe('requestReview', () => {
  const routes = (comments = [], reviews = []) => [
    ['GET', /pulls\/8$/, { number: 8, user: { login: 'agent[bot]' }, head: { sha: 'b'.repeat(40) }, base: { ref: 'main' }, milestone: null }],
    ['GET', /issues\/8\/comments$/, comments],
    ['GET', /pulls\/8\/reviews$/, reviews],
    ['POST', /pulls\/8\/requested_reviewers$/, {}],
    ['POST', /issues\/8\/comments$/, {}]
  ];
  const closing = { repository: { pullRequest: { closingIssuesReferences: { nodes: [{ milestone: { title: 'M1', description: '<!-- ai-delivery requested-by=alice -->' } }] } } } };

  it('requests a review from the requester and mentions them once', async () => {
    const api = fakeApi(routes(), closing);
    await requestReview(ctxFor({ pr: '8', 'required-approvals': '1' }), api, silent);
    assert.deepEqual(posts(api, /requested_reviewers$/)[0].body, { reviewers: ['alice'] });
    assert.match(posts(api, /comments$/)[0].body.body, /^<!-- merge-decision review-requested=alice -->\n@alice this pull request into `main` needs 1 human approval/);

    const again = fakeApi(routes([{ user: { type: 'Bot' }, body: '<!-- merge-decision review-requested=alice -->' }]), closing);
    await requestReview(ctxFor({ pr: '8' }), again, silent);
    assert.equal(posts(again, /./).length, 0);
  });

  it('mentions again when an approval after the mention is on an older commit', async () => {
    const asked = { user: { type: 'Bot' }, body: '<!-- merge-decision review-requested=alice -->', created_at: '2026-11-27T10:00:00Z' };
    const approval = (commit, at, type = 'User', login = 'alice') => ({ state: 'APPROVED', user: { login, type }, commit_id: commit, submitted_at: at });
    const stale = fakeApi(routes([asked], [approval('a'.repeat(40), '2026-11-27T11:00:00Z')]), closing);
    await requestReview(ctxFor({ pr: '8' }), stale, silent);
    assert.match(posts(stale, /comments$/)[0].body.body, /@alice your approval is on an older commit: this pull request/);

    for (const reviews of [
      [approval('b'.repeat(40), '2026-11-27T11:00:00Z')],
      [approval('a'.repeat(40), '2026-11-27T09:00:00Z')],
      [approval('a'.repeat(40), '2026-11-27T11:00:00Z', 'Bot', 'agent[bot]')]
    ]) {
      const api = fakeApi(routes([asked], reviews), closing);
      await requestReview(ctxFor({ pr: '8' }), api, silent);
      assert.equal(posts(api, /comments$/).length, 0);
    }
  });

  it('does nothing without a requester', async () => {
    const api = fakeApi(routes());
    assert.match((await requestReview(ctxFor({ pr: '8' }), api, silent))[0], /No requester found/);
  });
});

describe('createClient', () => {
  it('follows pagination links and raises API errors with the status', async () => {
    const pages = {
      'https://api.test/items?per_page=100': { body: [1, 2], link: '<https://api.test/items?page=2>; rel="next"' },
      'https://api.test/items?page=2': { body: [3], link: '' }
    };
    const fetchImpl = async (url) => {
      const page = pages[url];
      if (!page) return new Response(JSON.stringify({ message: 'Nope' }), { status: 403 });
      return new Response(JSON.stringify(page.body), { status: 200, headers: { link: page.link } });
    };
    const client = createClient({ token: 't', apiUrl: 'https://api.test', fetchImpl });
    assert.deepEqual(await client.paginate('/items'), [1, 2, 3]);
    await assert.rejects(client.request('GET', '/other'), (error) => error.status === 403 && /Nope/.test(error.message));
  });

  it('retries reads on a transient server or network error, never writes or client errors', async () => {
    const waits = [];
    const sleep = async (ms) => { waits.push(ms); };
    const flaky = (failures) => {
      const calls = [];
      const fetchImpl = async (url, init) => {
        calls.push(`${init.method} ${url}`);
        const failure = failures.shift();
        if (failure === 'network') throw new TypeError('fetch failed');
        if (failure) return new Response(JSON.stringify({ message: 'Server Error' }), { status: failure });
        return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
      };
      return { calls, client: createClient({ token: 't', apiUrl: 'https://api.test', fetchImpl, sleep }) };
    };

    const read = flaky([502, 'network']);
    assert.equal((await read.client.request('GET', '/repos/octo/app')).status, 200);
    assert.equal(read.calls.length, 3);
    assert.deepEqual(waits, [2000, 5000]);

    const exhausted = flaky([502, 503, 504]);
    await assert.rejects(exhausted.client.request('GET', '/repos/octo/app'), (error) => error.status === 504);
    assert.equal(exhausted.calls.length, 3);

    const missing = flaky([404]);
    await assert.rejects(missing.client.request('GET', '/repos/octo/app'), (error) => error.status === 404);
    assert.equal(missing.calls.length, 1);

    const write = flaky([502]);
    await assert.rejects(write.client.request('POST', '/repos/octo/app/issues/1/comments', { body: 'x' }), (error) => error.status === 502);
    assert.equal(write.calls.length, 1);

    const query = flaky([502]);
    assert.deepEqual(await query.client.graphql('query { viewer { login } }', {}), { ok: true });
    assert.equal(query.calls.length, 2);

    const mutation = flaky([502]);
    await assert.rejects(mutation.client.graphql('mutation { addComment { id } }', {}), (error) => error.status === 502);
    assert.equal(mutation.calls.length, 1);
  });
});

describe('followUp after an already delivered implement run', () => {
  const BRANCH = 'feature/dev-1-6-login';
  const BASE = 'release/jira-dev-1';
  const deliveredRepo = ({ issue, aheadBy = 0, comments = [], compare = true } = {}) => milestoneRepo({
    description: '<!-- ai-delivery requested-by=alice -->',
    issues: [{ number: 6, state: 'open', milestone: { title: 'JIRA:DEV-1' }, ...issue }],
    comments,
    extra: [
      ['GET', /^\/repos\/octo\/app\/pulls\?state=open&head=octo%3Afeature%2Fdev-1-6-login$/, []],
      ['PATCH', /^\/repos\/octo\/app\/issues\/6$/, {}],
      ...(compare ? [['GET', /^\/repos\/octo\/app\/compare\/release\/jira-dev-1\.\.\.feature\/dev-1-6-login$/, { ahead_by: aheadBy, behind_by: 3 }]] : [])
    ]
  });
  const run = (api, values = {}) => followUp(ctxFor({ task: 'implement', issue: '6', branch: BRANCH, 'base-branch': BASE, 'requested-by': 'agent[bot]', ...values }), api, silent);
  const dispatches = (api) => posts(api, /dispatches$/);

  it('dispatches orchestrate once when the agent closed the issue as done', async () => {
    const api = deliveredRepo({ issue: { state: 'closed', state_reason: 'completed', labels: [label('status:done')] } });
    const summary = await run(api);
    const [dispatch] = dispatches(api);
    assert.equal(dispatch.path, '/repos/octo/app/actions/workflows/ai-orchestrate.yml/dispatches');
    assert.deepEqual(dispatch.body.inputs, { milestone: 'JIRA:DEV-1', requested_by: 'alice' });
    assert.equal(api.calls.filter((call) => call.method === 'PATCH' && call.path === '/repos/octo/app/issues/6').length, 0);
    assert.equal(posts(api, /issues\/6\/labels$/).length, 0);
    const [comment] = posts(api, /issues\/6\/comments$/);
    assert.match(comment.body.body, /^<!-- ai-delivery delivered run=42 -->\n/);
    assert.match(comment.body.body, /Orchestrate is dispatched for milestone `JIRA:DEV-1`/);
    assert.doesNotMatch(api.calls.filter((call) => call.method === 'PATCH').map((call) => call.body.description ?? '').join('\n'), /ai-delivery-dispatches/);
    assert.match(summary.join('\n'), /#6 was already delivered: labeled status:done\.\nDispatched ai-orchestrate\.yml \(orchestrate\)/);
  });

  it('moves an issue left in review with no diff to done, closes it, and dispatches orchestrate', async () => {
    const api = deliveredRepo({ issue: { labels: [label('status:in-review'), label('area:api')] } });
    await run(api);
    assert.ok(api.calls.some((call) => call.method === 'DELETE' && call.path === '/repos/octo/app/issues/6/labels/status%3Ain-review'));
    assert.deepEqual(posts(api, /issues\/6\/labels$/)[0].body, { labels: ['status:done'] });
    const close = api.calls.find((call) => call.method === 'PATCH' && call.path === '/repos/octo/app/issues/6');
    assert.deepEqual(close.body, { state: 'closed', state_reason: 'completed' });
    assert.equal(dispatches(api).length, 1);
  });

  it('mirrors Done on the Project', async () => {
    const api = deliveredRepo({ issue: { labels: [label('status:in-review')] } });
    const updates = [];
    api.graphql = async (query, variables) => {
      if (query.includes('organization(login')) return { organization: { projectV2: { id: 'P', field: { id: 'F', options: [{ id: 'o-done', name: 'Done' }] } } } };
      if (query.includes('repository(owner')) return { repository: { issue: { id: 'N6', projectItems: { nodes: [{ id: 'I6', project: { id: 'P' }, fieldValueByName: { name: 'In review' } }] } } } };
      if (query.includes('updateProjectV2ItemFieldValue')) { updates.push(variables); return {}; }
      throw new Error(`unexpected ${query}`);
    };
    await run(api, { project: 'octo/1' });
    assert.deepEqual(updates, [{ project: 'P', item: 'I6', field: 'F', option: 'o-done' }]);
  });

  it('does not dispatch again when the job is re-run', async () => {
    const api = deliveredRepo({
      issue: { state: 'closed', state_reason: 'completed', labels: [label('status:done')] },
      comments: [{ body: '<!-- ai-delivery delivered run=42 -->\nThe implement run ...', user: { type: 'Bot' } }]
    });
    const summary = await run(api);
    assert.equal(dispatches(api).length, 0);
    assert.equal(posts(api, /issues\/6\/comments$/).length, 0);
    assert.match(summary.join('\n'), /already dispatched after #6/);
  });

  it('keeps the chain off and hands off a failed dispatch', async () => {
    const closed = { state: 'closed', state_reason: 'completed', labels: [label('status:done')] };
    const off = deliveredRepo({ issue: closed });
    assert.match((await run(off, { chain: 'false' })).join('\n'), /Chaining is off; orchestrate was not dispatched after #6/);
    assert.equal(dispatches(off).length, 0);

    const failing = deliveredRepo({ issue: closed });
    failing.request = ((request) => async (method, path, body) => {
      if (/dispatches$/.test(path)) {
        failing.calls.push({ method, path, body });
        throw Object.assign(new Error('Workflow does not have workflow_dispatch trigger'), { status: 422 });
      }
      return request(method, path, body);
    })(failing.request);
    await run(failing);
    const handoff = posts(failing, /issues\/6\/comments$/).at(-1);
    assert.match(handoff.body.body, /could not dispatch ai-orchestrate\.yml: Workflow does not have workflow_dispatch trigger/);
    assert.match(handoff.body.body, /gh workflow run ai-orchestrate\.yml -f milestone=JIRA:DEV-1 -f requested_by=alice/);
  });

  it('hands off and frees the issue when it is in review without a PR but the branch has commits', async () => {
    const api = deliveredRepo({ issue: { labels: [label('status:in-review')] }, aheadBy: 2 });
    await run(api);
    assert.equal(dispatches(api).length, 0);
    assert.ok(api.calls.some((call) => call.method === 'DELETE' && call.path === '/repos/octo/app/issues/6/labels/status%3Ain-review'));
    assert.deepEqual(posts(api, /issues\/6\/labels$/)[0].body, { labels: ['status:ready'] });
    assert.match(posts(api, /issues\/6\/comments$/)[0].body.body, /The implement run of issue #6 ended without a pull request/);
  });

  it('never treats a branch it cannot compare, an in-progress issue, or a not-planned close as delivered', async () => {
    const uncompared = deliveredRepo({ issue: { labels: [label('status:in-review')] }, compare: false });
    await run(uncompared);
    assert.equal(dispatches(uncompared).length, 0);
    assert.match(posts(uncompared, /issues\/6\/comments$/)[0].body.body, /ended without a pull request/);

    const inProgress = deliveredRepo({ issue: { labels: [label('status:in-progress')] } });
    await run(inProgress);
    assert.equal(dispatches(inProgress).length, 0);
    assert.ok(!inProgress.calls.some((call) => call.path.includes('/compare/')));

    const notPlanned = deliveredRepo({ issue: { state: 'closed', state_reason: 'not_planned', labels: [] } });
    await run(notPlanned);
    assert.equal(dispatches(notPlanned).length, 0);
    assert.equal(posts(notPlanned, /comments$/).length, 0);
  });
});

describe('followUp project status', () => {
  it('mirrors the final status labels with the options from the profile', async () => {
    const profile = ['- Project: octo/1', '- Project status options:', '  - ready=Ready', '  - needs-review=Readiness Review'].join('\n');
    const api = milestoneRepo({
      issues: [{ number: 4, labels: [label('status:needs-review')] }],
      extra: [['GET', /^\/repos\/octo\/app\/contents\/docs\/ai\/delivery\.md\?ref=main$/, { content: Buffer.from(profile).toString('base64') }]]
    });
    const updates = [];
    api.graphql = async (query, variables) => {
      if (query.includes('organization(login')) return { organization: { projectV2: { id: 'P', field: { id: 'F', options: [{ id: 'o-rr', name: 'Readiness Review' }] } } } };
      if (query.includes('repository(owner')) return { repository: { issue: { id: 'N4', projectItems: { nodes: [{ id: 'I4', project: { id: 'P' }, fieldValueByName: { name: 'Backlog' } }] } } } };
      if (query.includes('updateProjectV2ItemFieldValue')) { updates.push(variables); return {}; }
      throw new Error(`unexpected ${query}`);
    };
    const summary = await followUp(ctxFor({ task: 'technical-refinement', milestone: 'JIRA:DEV-1', 'requested-by': 'alice', project: 'octo/1' }), api, silent);
    assert.deepEqual(updates, [{ project: 'P', item: 'I4', field: 'F', option: 'o-rr' }]);
    assert.match(summary.join('\n'), /Set Status of #4 to Readiness Review\./);
  });
});

describe('followUp adds created issues to the Project', () => {
  const RUN = ['GET', /^\/repos\/octo\/app\/actions\/runs\/42$/, { created_at: '2026-12-03T10:00:00Z' }];
  const bot = { login: 'agent[bot]', type: 'Bot' };
  const made = (number, labels = [], extra = {}) => ({ number, title: `Issue ${number}`, state: 'open', created_at: '2026-12-03T10:05:00Z', user: bot, labels: labels.map(label), ...extra });
  const created = (issues) => ['GET', /^\/repos\/octo\/app\/issues\?state=all&since=2026-12-03T10%3A00%3A00\.000Z&sort=created&direction=desc$/, issues];
  // Records the Project writes: issue number -> option name ('' when only added).
  function board(api, existing = {}) {
    const writes = {};
    const options = [{ id: 'o-ready', name: 'Ready' }, { id: 'o-review', name: 'In review' }, { id: 'o-blocked', name: 'Blocked' }, { id: 'o-done', name: 'Done' }, { id: 'o-tr', name: 'Technical Refinement' }];
    const byNode = {};
    api.graphql = async (query, variables) => {
      if (query.includes('organization(login')) return { organization: { projectV2: { id: 'P', field: { id: 'F', options } } } };
      if (query.includes('repository(owner')) {
        byNode[`N${variables.number}`] = variables.number;
        const nodes = existing[variables.number] ? [{ id: `I${variables.number}`, project: { id: 'P' }, fieldValueByName: { name: existing[variables.number] } }] : [];
        return { repository: { issue: { id: `N${variables.number}`, projectItems: { nodes } } } };
      }
      if (query.includes('addProjectV2ItemById')) {
        writes[byNode[variables.content]] = '';
        return { addProjectV2ItemById: { item: { id: `I${byNode[variables.content]}` } } };
      }
      if (query.includes('updateProjectV2ItemFieldValue')) {
        writes[Number(variables.item.slice(1))] = options.find((option) => option.id === variables.option).name;
        return {};
      }
      throw new Error(`unexpected ${query}`);
    };
    return writes;
  }
  const projectCtx = { project: 'octo/1', 'project-status-options': 'technical-blocked=Blocked\nneeds-technical-refinement=Technical Refinement', 'escalation-label': 'ai:needs-human' };

  it('adds the issues issue-intake created, mapping ai:resolve to Ready and ai:needs-human to Blocked', async () => {
    const api = fakeApi([
      ['GET', /^\/repos\/octo\/app$/, { default_branch: 'main' }],
      ['GET', /^\/repos\/octo\/app\/milestones\?state=all$/, []],
      RUN,
      created([
        made(17, ['ai:resolve']),
        made(18, ['ai:resolve', 'ai:needs-human']),
        made(19),
        made(20, [], { title: 'AI delivery - issue-intake' }),
        made(21, [], { pull_request: {} }),
        made(22, [], { user: { login: 'alice', type: 'User' } }),
        made(23, [], { created_at: '2026-12-03T09:00:00Z' })
      ])
    ]);
    const writes = board(api);
    const summary = await followUp(ctxFor({ task: 'issue-intake', ...projectCtx }), api, silent);
    assert.deepEqual(writes, { 17: 'Ready', 18: 'Blocked', 19: '' });
    assert.match(summary.join('\n'), /Set Status of #17 to Ready\.[\s\S]*Added #19 to the Project\./);
  });

  it('only takes issues of the given bot-login', async () => {
    const api = fakeApi([
      ['GET', /^\/repos\/octo\/app$/, { default_branch: 'main' }],
      ['GET', /^\/repos\/octo\/app\/milestones\?state=all$/, []],
      RUN,
      created([made(17, ['ai:resolve']), made(18, ['ai:resolve'], { user: { login: 'other[bot]', type: 'Bot' } })])
    ]);
    const writes = board(api);
    await followUp(ctxFor({ task: 'issue-intake', ...projectCtx, 'bot-login': 'Agent[bot]' }), api, silent);
    assert.deepEqual(writes, { 17: 'Ready' });
  });

  it('takes the issues of issue-author-login when it is not the bot that posts handoffs', async () => {
    const api = fakeApi([
      ['GET', /^\/repos\/octo\/app$/, { default_branch: 'main' }],
      ['GET', /^\/repos\/octo\/app\/milestones\?state=all$/, []],
      RUN,
      created([made(17, ['ai:resolve']), made(18, ['ai:resolve'], { user: { login: 'other[bot]', type: 'Bot' } })])
    ]);
    const writes = board(api);
    await followUp(ctxFor({ task: 'issue-intake', ...projectCtx, 'bot-login': 'Agent[bot]', 'issue-author-login': 'Other[bot]' }), api, silent);
    assert.deepEqual(writes, { 18: 'Ready' });
  });

  it('adds sub-issues a refinement created outside the loaded issues with their status label', async () => {
    const api = milestoneRepo({
      issues: [{ number: 4, labels: [label('status:needs-technical-refinement')] }],
      extra: [RUN, created([made(4, ['status:needs-technical-refinement']), made(6, ['status:needs-technical-refinement'], { milestone: null })])]
    });
    const writes = board(api, { 4: 'Technical Refinement' });
    await followUp(ctxFor({ task: 'business-refinement', milestone: 'JIRA:DEV-1', 'requested-by': 'alice', chain: 'false', ...projectCtx }), api, silent);
    assert.deepEqual(writes, { 6: 'Technical Refinement' });
  });

  it('puts the issue of an issue-resolve run with an open pull request In review', async () => {
    const openPr = { event: 'cross-referenced', source: { issue: { number: 30, state: 'open', pull_request: {} } } };
    const api = milestoneRepo({
      issues: [made(9, ['ai:resolve'], { created_at: '2026-11-01T00:00:00Z' })],
      extra: [RUN, created([]), ['GET', /^\/repos\/octo\/app\/issues\/9\/timeline$/, [openPr]]]
    });
    const writes = board(api, { 9: 'Ready' });
    await followUp(ctxFor({ task: 'issue-resolve', issue: '9', ...projectCtx }), api, silent);
    assert.deepEqual(writes, { 9: 'In review' });
  });

  it('puts a blocked issue-resolve issue on Blocked and a closed one on Done', async () => {
    const blocker = { body: '<!-- ai-delivery blocker stage=issue-resolve -->\nBlocked: questions', created_at: '2026-12-03T10:05:00Z' };
    const blocked = milestoneRepo({
      issues: [made(9, ['ai:resolve'])],
      comments: [blocker],
      extra: [RUN, created([]), ['GET', /^\/repos\/octo\/app\/issues\/9\/timeline$/, []]]
    });
    const blockedWrites = board(blocked);
    await followUp(ctxFor({ task: 'issue-resolve', issue: '9', ...projectCtx }), blocked, silent);
    assert.deepEqual(blockedWrites, { 9: 'Blocked' });
    const closed = milestoneRepo({ issues: [made(9, ['ai:resolve'], { state: 'closed' })], extra: [RUN, created([])] });
    const closedWrites = board(closed);
    await followUp(ctxFor({ task: 'issue-resolve', issue: '9', ...projectCtx }), closed, silent);
    assert.deepEqual(closedWrites, { 9: 'Done' });
  });

  it('warns and goes on when the created issues cannot be listed', async () => {
    const warnings = [];
    const api = fakeApi([
      ['GET', /^\/repos\/octo\/app$/, { default_branch: 'main' }],
      ['GET', /^\/repos\/octo\/app\/milestones\?state=all$/, []]
    ]);
    board(api);
    await followUp(ctxFor({ task: 'issue-intake', ...projectCtx }), api, { ...silent, warning: (message) => warnings.push(message) });
    assert.match(warnings.join('\n'), /Could not list the issues to add to the Project/);
  });

  it('touches nothing without a project', async () => {
    const api = fakeApi([
      ['GET', /^\/repos\/octo\/app$/, { default_branch: 'main' }],
      ['GET', /^\/repos\/octo\/app\/milestones\?state=all$/, []]
    ]);
    await followUp(ctxFor({ task: 'issue-intake' }), api, silent);
    assert.ok(!api.calls.some((call) => /actions\/runs|since=/.test(call.path)));
  });

  it('recognizes the bookkeeping issues', () => {
    assert.ok(isBookkeepingIssue('AI delivery - dependency-update'));
    assert.ok(isBookkeepingIssue('JIRA:DEV-1 - business-refinement'));
    assert.ok(isBookkeepingIssue('Branch sync: develop cannot fast-forward to main'));
    assert.ok(!isBookkeepingIssue('TypeError in checkout - implement retry'));
    assert.ok(!isBookkeepingIssue('Crash on login'));
  });
});

describe('syncProjectStatus', () => {
  // Routes GraphQL calls by operation and records them.
  function projectApi({ items = {}, org = true } = {}) {
    const calls = [];
    const field = { id: 'F', options: [{ id: 'o-ready', name: 'Ready' }, { id: 'o-review', name: 'In review' }, { id: 'o-blocked', name: 'Blocked' }] };
    return {
      calls,
      async graphql(query, variables) {
        calls.push({ query, variables });
        if (query.includes('organization(login')) {
          if (!org) throw new Error("GraphQL failed: Could not resolve to an Organization with the login of 'alice'.");
          return { organization: { projectV2: { id: 'P', field } } };
        }
        if (query.includes('user(login')) return { user: { projectV2: { id: 'P', field } } };
        if (query.includes('repository(owner')) {
          const nodes = items[variables.number] ? [{ id: `I${variables.number}`, project: { id: 'P' }, fieldValueByName: { name: items[variables.number] } }] : [];
          return { repository: { issue: { id: `N${variables.number}`, projectItems: { nodes } } } };
        }
        if (query.includes('addProjectV2ItemById')) return { addProjectV2ItemById: { item: { id: `new-${variables.content}` } } };
        if (query.includes('updateProjectV2ItemFieldValue')) return { updateProjectV2ItemFieldValue: { projectV2Item: { id: variables.item } } };
        throw new Error(`unexpected query ${query}`);
      }
    };
  }
  const config = (options = {}) => ({
    project: { owner: 'octo', number: 1 },
    projectField: 'Status',
    projectOptions: { ready: 'Ready', 'in-review': 'In review', 'technical-blocked': 'Blocked', done: 'Done', ...options }
  });
  const warnings = [];
  const log = { ...silent, warning: (message) => warnings.push(message) };

  it('sets the option of each issue state, adding missing items and skipping matching ones', async () => {
    const api = projectApi({ items: { 4: 'Ready', 5: 'Ready' } });
    const summary = await syncProjectStatus(api, REPO, config(), [{ number: 4, state: 'ready' }, { number: 5, state: 'in-review' }, { number: 6, state: 'technical-blocked' }], log);
    const updates = api.calls.filter((call) => call.query.includes('updateProjectV2ItemFieldValue')).map((call) => call.variables);
    assert.deepEqual(updates, [
      { project: 'P', item: 'I5', field: 'F', option: 'o-review' },
      { project: 'P', item: 'new-N6', field: 'F', option: 'o-blocked' }
    ]);
    assert.deepEqual(summary, ['Set Status of #5 to In review.', 'Set Status of #6 to Blocked.']);
  });

  it('falls back to a user project and adds an issue whose option is missing, with a warning', async () => {
    warnings.length = 0;
    const api = projectApi({ org: false });
    const summary = await syncProjectStatus(api, REPO, config(), [{ number: 7, state: 'done' }], log);
    assert.deepEqual(summary, ['Added #7 to the Project.']);
    assert.match(warnings.join('\n'), /no option 'Done' for done; #7 not mirrored/);
    assert.ok(api.calls.some((call) => call.query.includes('user(login')));
  });

  it('adds an issue without a state and leaves an existing item alone', async () => {
    const api = projectApi({ items: { 4: 'Ready' } });
    const summary = await syncProjectStatus(api, REPO, config(), [{ number: 4, state: null }, { number: 8, state: null }], log);
    assert.deepEqual(summary, ['Added #8 to the Project.']);
    assert.equal(api.calls.filter((call) => call.query.includes('addProjectV2ItemById')).length, 1);
    assert.ok(!api.calls.some((call) => call.query.includes('updateProjectV2ItemFieldValue')));
  });

  it('keeps going after one issue fails', async () => {
    warnings.length = 0;
    const api = projectApi();
    const graphql = api.graphql;
    api.graphql = async (query, variables) => {
      if (query.includes('repository(owner') && variables.number === 4) throw new Error('boom');
      return graphql(query, variables);
    };
    const summary = await syncProjectStatus(api, REPO, config(), [{ number: 4, state: 'ready' }, { number: 5, state: 'ready' }], log);
    assert.deepEqual(summary, ['Set Status of #5 to Ready.']);
    assert.match(warnings.join('\n'), /Could not add #4 to the Project or mirror its status: boom/);
  });

  it('does nothing without a project', async () => {
    const api = projectApi();
    assert.deepEqual(await syncProjectStatus(api, REPO, { ...config(), project: null }, [{ number: 4, state: 'ready' }], log), []);
    assert.equal(api.calls.length, 0);
  });
});

describe('milestone pause', () => {
  const PAUSED = 'Goal.\n\n<!-- ai-delivery paused since=2026-12-03T10:00:00Z by=alice reason=release freeze -->';

  it('does not dispatch a work-starting stage for a paused milestone', async () => {
    const api = milestoneRepo({
      description: PAUSED,
      issues: [{ number: 4, labels: [label('status:needs-review')] }]
    });
    const summary = await followUp(ctxFor({ task: 'technical-refinement', result: 'success', milestone: 'JIRA:DEV-1' }), api, silent);
    assert.equal(posts(api, /dispatches$/).length, 0);
    assert.ok(summary.some((line) => /JIRA:DEV-1 is paused \(by @alice since 2026-12-03T10:00:00Z\); readiness-review was not dispatched/.test(line)));
    assert.doesNotMatch(api.calls.filter((call) => call.method === 'PATCH').map((call) => call.body.description).join('\n'), /ai-delivery-dispatches/);
  });

  it('does not dispatch orchestrate after a readiness review of a paused milestone', async () => {
    const api = milestoneRepo({
      description: PAUSED,
      issues: [{ number: 4, labels: [label('status:ready')] }]
    });
    const summary = await followUp(ctxFor({ task: 'readiness-review', result: 'success', milestone: 'JIRA:DEV-1' }), api, silent);
    assert.equal(posts(api, /dispatches$/).length, 0);
    assert.ok(summary.some((line) => /orchestrate was not dispatched/.test(line)));
  });

  it('skips only the stages that start new work', async () => {
    const api = milestoneRepo({ description: PAUSED });
    for (const task of ['business-refinement', 'technical-refinement', 'readiness-review', 'orchestrate']) {
      const result = await pauseCheck(ctxFor({ task, milestone: 'JIRA:DEV-1' }), api, silent);
      assert.equal(result.paused, true, task);
      assert.equal(result.milestone, 'JIRA:DEV-1');
      assert.match(result.summary[0], /is skipped\. Reason: release freeze$/);
    }
    for (const task of ['implement', 'issue-resolve', 'dependency-update']) {
      assert.equal((await pauseCheck(ctxFor({ task, milestone: 'JIRA:DEV-1' }), api, silent)).paused, false, task);
    }
  });

  it('finds the milestone of a scoped issue and lets an unpaused one run', async () => {
    const issue = { number: 4, milestone: { title: 'JIRA:DEV-1' }, labels: [] };
    assert.equal((await pauseCheck(ctxFor({ task: 'technical-refinement', issue: '4' }), milestoneRepo({ description: PAUSED, issues: [issue] }), silent)).paused, true);
    assert.equal((await pauseCheck(ctxFor({ task: 'technical-refinement', issue: '4' }), milestoneRepo({ description: 'Goal.', issues: [issue] }), silent)).paused, false);
    assert.equal((await pauseCheck(ctxFor({ task: 'orchestrate', milestone: 'Other' }), milestoneRepo({ description: PAUSED }), silent)).paused, false);
  });

  it('fails open after one retry when GitHub errors', async () => {
    const warnings = [];
    let calls = 0;
    const api = fakeApi([['GET', /milestones\?state=all$/, () => {
      calls += 1;
      throw Object.assign(new Error('Bad gateway'), { status: 502 });
    }]]);
    const result = await pauseCheck(ctxFor({ task: 'orchestrate', milestone: 'JIRA:DEV-1' }), api, { ...silent, warning: (text) => warnings.push(text) });
    assert.equal(result.paused, false);
    assert.equal(calls, 2);
    assert.match(warnings[0], /Could not check whether the milestone is paused \(Bad gateway\); orchestrate runs/);
  });

  it('writes the paused output for the workflow', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pause-'));
    const output = join(dir, 'output');
    writeFileSync(output, '');
    await main({
      [envName('command')]: 'pause-check',
      [envName('task')]: 'orchestrate',
      [envName('milestone')]: 'JIRA:DEV-1',
      GITHUB_REPOSITORY: REPO,
      GITHUB_OUTPUT: output
    }, milestoneRepo({ description: PAUSED }));
    assert.equal(readFileSync(output, 'utf8'), 'paused=true\nmilestone=JIRA:DEV-1\n');
  });

  it('refuses an issue-scoped resume whose issue is in a paused milestone', async () => {
    const body = buildHandoff({ stage: 'technical-refinement', issue: 7, requestedBy: 'alice', workflow: 'ai-technical-refinement.yml' });
    const handoff = { id: 50, user: { login: 'agent[bot]', type: 'Bot' }, body };
    const api = fakeApi([
      ['POST', /issues\/comments\/99\/reactions$/, {}],
      ['GET', /collaborators\/bob\/permission$/, { permission: 'write', role_name: 'write' }],
      ['GET', /issues\/7\/comments$/, [handoff]],
      ['POST', /issues\/7\/comments$/, {}],
      ['GET', /issues\/7$/, { number: 7, milestone: { title: 'M1' } }],
      ['PATCH', /issues\/comments\/50$/, {}],
      ['GET', /milestones\?state=all$/, [{ number: 1, title: 'M1', description: PAUSED }]],
      ['POST', /dispatches$/, {}]
    ]);
    const event = {
      action: 'created',
      comment: { id: 99, user: { login: 'bob', type: 'User' }, body: '/ai-resume' },
      issue: { number: 7 },
      repository: { default_branch: 'main' }
    };
    const summary = await resume(ctxFor({ 'bot-login': 'agent[bot]' }), api, silent, event);
    assert.equal(posts(api, /dispatches$/).length, 0);
    assert.equal(api.calls.filter((call) => call.method === 'PATCH').length, 0);
    assert.match(summary[0], /Milestone M1 is paused/);
  });

  it('refuses to resume a work-starting stage of a paused milestone', async () => {
    const api = fakeApi([
      ['POST', /issues\/comments\/99\/reactions$/, {}],
      ['GET', /collaborators\/bob\/permission$/, { permission: 'write', role_name: 'write' }],
      ['GET', /issues\/7\/comments$/, []],
      ['POST', /issues\/7\/comments$/, {}],
      ['GET', /milestones\?state=all$/, [{ number: 1, title: 'M1', description: PAUSED }]],
      ['POST', /dispatches$/, {}]
    ]);
    const event = {
      action: 'created',
      comment: { id: 99, user: { login: 'bob', type: 'User' }, body: '/ai-resume orchestrate' },
      issue: { number: 7, milestone: { title: 'M1' } },
      repository: { default_branch: 'main' }
    };
    const summary = await resume(ctxFor({ 'bot-login': 'agent[bot]' }), api, silent, event);
    assert.equal(posts(api, /dispatches$/).length, 0);
    assert.match(summary[0], /Milestone M1 is paused \(by @alice/);
    assert.match(posts(api, /issues\/7\/comments$/)[0].body.body, /Resume the milestone first/);
  });
});

describe('dispatchRequests', () => {
  const inProgress = (number, extra = {}) => ({ number, labels: [label('status:in-progress')], ...extra });
  const BRANCHES = ['release/m1', 'feature/m1-12-login', 'feature/m1-13-signup', 'feature/m1-14-logout', 'feature/m1-15-reset'];
  const repoWith = ({ issues = [inProgress(12), inProgress(13)], description = '', branches = BRANCHES, extra = [] } = {}) => milestoneRepo({
    description,
    issues,
    extra: [
      ...extra,
      ['GET', /^\/repos\/octo\/app\/git\/ref\/heads\/(.+)$/, (match) => {
        if (!branches.includes(match[1].split('/').map(decodeURIComponent).join('/'))) throw Object.assign(new Error('Not Found'), { status: 404 });
        return { ref: `refs/heads/${match[1]}` };
      }]
    ]
  });
  const request = (issue, branch, inputs = {}, overrides = {}) => ({
    workflow: 'ai-implement.yml', ref: 'main', inputs: { issue: String(issue), branch, base_branch: 'release/m1', ...inputs }, ...overrides
  });
  const run = (api, dispatches, values = {}) => dispatchRequests(
    ctxFor({ task: 'orchestrate', result: 'success', milestone: 'JIRA:DEV-1', 'request-file': '/requests.json', 'request-id': 'ai-task-dispatch-requests-42-1', ...values }),
    api,
    silent,
    { readFile: () => (typeof dispatches === 'string' ? dispatches : JSON.stringify({ version: 1, dispatches })) }
  );
  const dispatches = (api) => posts(api, /dispatches$/);
  const released = (api) => posts(api, /issues\/\d+\/labels$/).map((call) => Number(/issues\/(\d+)\//.exec(call.path)[1]));

  it('dispatches valid requests on the default branch with the flow requester, counts them, and claims the file', async () => {
    const api = repoWith({ description: '<!-- ai-delivery requested-by=alice -->' });
    const { summary, failed } = await run(api, [request(12, 'feature/m1-12-login', { requested_by: 'mallory' }), request(13, 'feature/m1-13-signup')]);
    assert.equal(failed, false);
    assert.deepEqual(dispatches(api).map((call) => [call.path, call.body.ref, call.body.inputs]), [
      ['/repos/octo/app/actions/workflows/ai-implement.yml/dispatches', 'main', { issue: '12', branch: 'feature/m1-12-login', base_branch: 'release/m1', requested_by: 'alice' }],
      ['/repos/octo/app/actions/workflows/ai-implement.yml/dispatches', 'main', { issue: '13', branch: 'feature/m1-13-signup', base_branch: 'release/m1', requested_by: 'alice' }]
    ]);
    const description = api.calls.filter((call) => call.method === 'PATCH').at(-1).body.description;
    assert.match(description, /<!-- ai-delivery dispatch-requests=ai-task-dispatch-requests-42-1 -->/);
    assert.match(description, /<!-- ai-delivery-dispatches implement#12=1 implement#13=1 -->/);
    assert.match(summary[1], /^Dispatched `ai-implement.yml` for #12/);
    assert.deepEqual(released(api), []);
  });

  it('dispatches nothing when the task run did not succeed or the file was already handled', async () => {
    const failedRun = repoWith();
    assert.equal((await run(failedRun, [request(12, 'feature/m1-12-login')], { result: 'failure' })).failed, false);
    assert.equal(failedRun.calls.length, 0);
    const again = repoWith({ description: '<!-- ai-delivery dispatch-requests=ai-task-dispatch-requests-42-1 -->' });
    const { summary } = await run(again, [request(12, 'feature/m1-12-login')]);
    assert.match(summary[1], /already handled/);
    assert.equal(dispatches(again).length, 0);
  });

  it('rejects a workflow other than the implement workflow, an unknown input, and an invalid ref, without echoing them', async () => {
    const api = repoWith();
    const { summary, failed } = await run(api, [
      request(12, 'feature/m1-12-login', {}, { workflow: 'release.yml' }),
      request(13, 'feature/m1-13-signup', { instructions: '$(curl evil)' }),
      request(12, 'feature/m1-12-login', {}, { ref: 'feature/m1-12-login' }),
      request(13, 'feature/m1-13-signup', {}, { ref: 'main\n::add-mask::x' })
    ]);
    assert.equal(failed, true);
    assert.equal(dispatches(api).length, 0);
    const text = summary.join('\n');
    assert.match(text, /Rejected request 1: workflow is not the implement workflow `ai-implement.yml`/);
    assert.match(text, /Rejected request 2: inputs other than issue, branch, base_branch, requested_by/);
    assert.match(text, /Rejected request 3: ref is not the default branch `main`/);
    assert.match(text, /Rejected request 4: ref is not a single-line string/);
    assert.doesNotMatch(text, /release\.yml|curl|add-mask/);
    assert.deepEqual(released(api).sort(), [12]);
  });

  it('honors the implement-workflow input over the default', async () => {
    const api = repoWith();
    const { failed } = await run(api, [request(12, 'feature/m1-12-login', {}, { workflow: 'ai-implement.yml' })], { 'implement-workflow': 'build.yml' });
    assert.equal(failed, true);
    assert.equal(dispatches(api).length, 0);
  });

  it('rejects branches outside the conventions or that do not exist, and a closed or foreign issue', async () => {
    const api = repoWith({ issues: [inProgress(12), inProgress(13), { number: 14, labels: [label('status:ready')] }], branches: ['release/m1', 'feature/m1-12-login'] });
    const { summary } = await run(api, [
      request(12, 'hotfix/m1-12-login'),
      request(13, 'feature/m1-13-signup'),
      request(14, 'feature/m1-14-logout'),
      request(99, 'feature/m1-99-other'),
      request(12, 'feature/m1-12-login', { base_branch: 'release/other' })
    ]);
    const text = summary.join('\n');
    assert.match(text, /Rejected request 1: branch does not follow the feature branch template/);
    assert.match(text, /Rejected request 2: branch `feature\/m1-13-signup` does not exist/);
    assert.match(text, /Rejected request 3: #14 is not labeled `status:in-progress`/);
    assert.match(text, /Rejected request 4: #99 is not an open issue of this milestone/);
    assert.match(text, /Rejected request 5: base_branch differs from the milestone branch of the first request/);
    assert.equal(dispatches(api).length, 0);
    // Only the open in-progress issues of the milestone go back to ready; #14 and the foreign #99 are left alone.
    assert.deepEqual(released(api).sort(), [12, 13]);
  });

  it('rejects requests over the parallel limit, duplicates, and a second milestone branch', async () => {
    const api = repoWith({ issues: [inProgress(10), inProgress(12), inProgress(13), inProgress(14)], branches: [...BRANCHES, 'release/m2'] });
    const { summary } = await run(api, [
      request(12, 'feature/m1-12-login'),
      request(12, 'feature/m1-12-login'),
      request(13, 'feature/m1-13-signup', { base_branch: 'release/m2' }),
      request(13, 'feature/m1-13-signup'),
      request(14, 'feature/m1-14-logout')
    ], { 'max-parallel': '3' });
    const text = summary.join('\n');
    assert.deepEqual(dispatches(api).map((call) => call.body.inputs.issue), ['12', '13']);
    assert.match(text, /Rejected request 2: #12 is already requested above/);
    assert.match(text, /Rejected request 3: base_branch differs from the milestone branch of the first request/);
    assert.match(text, /Rejected request 5: over the parallel limit \(3, 1 already running\)/);
    assert.deepEqual(released(api), [14]);
  });

  it('rejects the whole file when it has too many requests or is not JSON', async () => {
    const many = repoWith();
    const { summary, failed } = await run(many, Array.from({ length: 21 }, () => request(12, 'feature/m1-12-login')));
    assert.equal(failed, true);
    assert.match(summary[1], /more than 20\. Nothing was dispatched/);
    assert.equal(dispatches(many).length, 0);
    const garbage = repoWith();
    assert.match((await run(garbage, '{"version":1,"dispatches":[ ::error::x')).summary[1], /not valid JSON/);
  });

  it('hands implement off instead of dispatching past the per-issue loop guard', async () => {
    const api = repoWith({ description: '<!-- ai-delivery-dispatches implement#12=3 -->' });
    const { summary, failed } = await run(api, [request(12, 'feature/m1-12-login'), request(13, 'feature/m1-13-signup')]);
    assert.equal(failed, true);
    assert.deepEqual(dispatches(api).map((call) => call.body.inputs.issue), ['13']);
    const [handoff] = posts(api, /issues\/12\/comments$/);
    assert.match(handoff.body.body, /stopped at \*\*implement\*\*/);
    assert.match(handoff.body.body, /after 3 automatic dispatches \(limit 3\)/);
    assert.match(summary.join('\n'), /#12 reached the loop guard/);
    assert.deepEqual(released(api), []);
  });

  it('dispatches nothing for a paused milestone and moves the issues back to ready', async () => {
    const api = repoWith({ description: '<!-- ai-delivery paused since=2026-01-01 by=alice -->' });
    const { summary } = await run(api, [request(12, 'feature/m1-12-login')]);
    assert.equal(dispatches(api).length, 0);
    assert.match(summary.join('\n'), /is paused/);
    assert.deepEqual(released(api), [12]);
  });

  it('moves the issue back to ready when the dispatch fails', async () => {
    const api = repoWith({ extra: [['POST', /dispatches$/, () => { throw Object.assign(new Error('boom'), { status: 500 }); }]] });
    const { summary, failed } = await run(api, [request(12, 'feature/m1-12-login')]);
    assert.equal(failed, true);
    assert.match(summary.join('\n'), /Rejected request 1: the dispatch failed \(500\)/);
    assert.deepEqual(released(api), [12]);
  });

  it('fails the step through main when a request is rejected, after writing the summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'requests-'));
    const file = join(dir, 'requests.json');
    const summaryFile = join(dir, 'summary');
    writeFileSync(file, JSON.stringify({ version: 1, dispatches: [request(12, 'feature/m1-12-login', {}, { workflow: 'release.yml' })] }));
    writeFileSync(summaryFile, '');
    await assert.rejects(main({
      [envName('command')]: 'dispatch-requests',
      [envName('task')]: 'orchestrate',
      [envName('milestone')]: 'JIRA:DEV-1',
      [envName('request-file')]: file,
      GITHUB_REPOSITORY: REPO,
      GITHUB_STEP_SUMMARY: summaryFile
    }, repoWith()), /rejected/);
    assert.match(readFileSync(summaryFile, 'utf8'), /Rejected request 1: workflow is not the implement workflow/);
  });
});
