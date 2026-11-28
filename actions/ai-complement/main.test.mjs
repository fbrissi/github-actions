import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DISPATCH_PREFIX, MARKER, buildPrompt, canWrite, envName, finish, parseComplementCommand, parseComplementEvent, parseResult, readContext, resolveDispatch, start } from './main.mjs';

const REPO = 'octo/app';
const silent = { info() {}, warning() {} };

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
    async graphql() {
      return graphql;
    }
  };
  return api;
}

const ctxFor = (values = {}) => readContext({
  ...Object.fromEntries(Object.entries(values).map(([name, value]) => [envName(name), value])),
  GITHUB_REPOSITORY: REPO,
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_RUN_ID: '42'
});

const eventFor = (body, { pr = true, login = 'filipe', type = 'User', association = 'OWNER', milestone = null } = {}) => ({
  action: 'created',
  comment: { id: 9, body, html_url: 'https://github.com/octo/app/pull/5#c9', user: { login, type }, author_association: association },
  issue: { number: 5, ...(pr ? { pull_request: {} } : {}), milestone },
  repository: { default_branch: 'main' }
});

const comments = (api, method = 'POST') => api.calls.filter((call) => call.method === method && /comments(\/\d+)?$/.test(call.path) && !/reactions/.test(call.path));
const reactions = (api) => api.calls.filter((call) => /reactions$/.test(call.path)).map((call) => call.body.content);

describe('parseComplementCommand', () => {
  it('takes the rest of the first line and the following lines as the prompt', () => {
    assert.deepEqual(parseComplementCommand('/ai-complement change the button\nto blue'), { prompt: 'change the button\nto blue' });
  });

  it('accepts the Portuguese spelling', () => {
    assert.deepEqual(parseComplementCommand('  /ai-complemente adicione o ícone'), { prompt: 'adicione o ícone' });
  });

  it('rejects other commands and words that only start the same', () => {
    assert.equal(parseComplementCommand('/ai-resume'), null);
    assert.equal(parseComplementCommand('/ai-complementar x'), null);
    assert.equal(parseComplementCommand('please /ai-complement x'), null);
  });

  it('returns an empty prompt for a bare command', () => {
    assert.deepEqual(parseComplementCommand('/ai-complement'), { prompt: '' });
  });
});

describe('parseComplementEvent', () => {
  it('skips bots, outsiders, and other comments', () => {
    assert.match(parseComplementEvent(eventFor('/ai-complement x', { login: 'bot[bot]', type: 'Bot' })).skip, /not a person/);
    assert.match(parseComplementEvent(eventFor('/ai-complement x', { association: 'CONTRIBUTOR' })).skip, /association/);
    assert.match(parseComplementEvent(eventFor('hello')).skip, /not an \/ai-complement/);
    assert.match(parseComplementEvent({ ...eventFor('/ai-complement x'), action: 'edited' }).skip, /not a new comment/);
  });

  it('reads the target from the event', () => {
    const parsed = parseComplementEvent(eventFor('/ai-complement x', { pr: false, milestone: { title: 'v1' } }));
    assert.equal(parsed.number, 5);
    assert.equal(parsed.isPullRequest, false);
    assert.equal(parsed.milestone, 'v1');
    assert.equal(parsed.prompt, 'x');
  });
});

describe('canWrite', () => {
  it('allows write, maintain, and admin only', () => {
    assert.equal(canWrite({ role_name: 'maintain', permission: 'write' }).allowed, true);
    assert.equal(canWrite({ role_name: 'triage', permission: 'read' }).allowed, false);
    assert.equal(canWrite({ permission: 'admin' }).allowed, true);
  });
});

function prRepo({ role = 'write', pr = {}, closing = [] } = {}) {
  return fakeApi([
    ['GET', /\/collaborators\/[^/]+\/permission$/, { role_name: role, permission: role }],
    ['GET', /^\/repos\/octo\/app\/pulls\/5$/, { state: 'open', head: { ref: 'ai/task-1', repo: { full_name: REPO } }, base: { ref: 'milestone/a', sha: 'b'.repeat(40) }, milestone: null, ...pr }],
    ['POST', /\/issues\/comments\/9\/reactions$/, {}],
    ['POST', /^\/repos\/octo\/app\/issues\/5\/comments$/, { id: 77 }]
  ], { repository: { pullRequest: { closingIssuesReferences: { nodes: closing } } } });
}

describe('start', () => {
  it('accepts a command on a same-repo pull request and replies with the run link', async () => {
    const api = prRepo({ closing: [{ number: 12, repository: { nameWithOwner: REPO }, milestone: { title: 'v1' } }, { number: 3, repository: { nameWithOwner: 'other/repo' }, milestone: null }] });
    const { outputs } = await start(ctxFor({ command: 'start' }), api, silent, eventFor('/ai-complement make it blue'));
    assert.equal(outputs.action, 'run');
    assert.equal(outputs.checkout_ref, 'ai/task-1');
    assert.equal(outputs.can_push, 'true');
    const context = JSON.parse(outputs.context);
    assert.deepEqual(context.linkedIssues, [{ number: 12, milestone: 'v1' }]);
    assert.equal(context.milestone, 'v1');
    assert.equal(context.replyId, 77);
    assert.match(outputs.prompt, /Request:\nmake it blue$/);
    assert.match(outputs.prompt, /Issues it closes: #12/);
    assert.match(comments(api)[0].body.body, /working on it: https:\/\/github.com\/octo\/app\/actions\/runs\/42/);
    assert.deepEqual(reactions(api), ['eyes']);
  });

  it('rejects people without write permission', async () => {
    const api = prRepo({ role: 'read' });
    const { outputs } = await start(ctxFor(), api, silent, eventFor('/ai-complement x'));
    assert.equal(outputs.action, 'skip');
    assert.match(comments(api)[0].body.body, /needs write, maintain, or admin permission; you have read/);
    assert.ok(comments(api)[0].body.body.startsWith(MARKER));
  });

  it('rejects an empty prompt', async () => {
    const api = prRepo();
    const { outputs } = await start(ctxFor(), api, silent, eventFor('/ai-complemente'));
    assert.equal(outputs.action, 'skip');
    assert.match(comments(api)[0].body.body, /say what to do/);
  });

  it('never runs on forks', async () => {
    const api = prRepo({ pr: { head: { ref: 'main', repo: { full_name: 'evil/app' } } } });
    const { outputs } = await start(ctxFor(), api, silent, eventFor('/ai-complement x'));
    assert.equal(outputs.action, 'skip');
    assert.match(comments(api)[0].body.body, /forks/);
  });

  it('never pushes to the default branch or a closed pull request', async () => {
    const onMain = await start(ctxFor(), prRepo({ pr: { head: { ref: 'main', repo: { full_name: REPO } } } }), silent, eventFor('/ai-complement x'));
    assert.equal(onMain.outputs.can_push, 'false');
    assert.match(onMain.outputs.prompt, /cannot push code \(the head branch is the default branch\)/);
    const closed = await start(ctxFor(), prRepo({ pr: { state: 'closed' } }), silent, eventFor('/ai-complement x'));
    assert.equal(closed.outputs.can_push, 'false');
  });

  it('runs on an issue from the default branch without pushing', async () => {
    const api = prRepo();
    const { outputs } = await start(ctxFor(), api, silent, eventFor('/ai-complement refine', { pr: false, milestone: { title: 'v2' } }));
    assert.equal(outputs.checkout_ref, 'main');
    assert.equal(outputs.can_push, 'false');
    assert.equal(JSON.parse(outputs.context).milestone, 'v2');
    assert.ok(!api.calls.some((call) => /pulls\/5$/.test(call.path)));
  });
});

const PR_CONTEXT = {
  repo: REPO, number: 5, isPullRequest: true, sender: 'filipe', commentId: 9, defaultBranch: 'main', milestone: 'v1',
  linkedIssues: [{ number: 12, milestone: 'v1' }], headRef: 'ai/task-1', canPush: true, pushBlocked: '', replyId: 77
};
const WORKFLOWS = { 'technical-refinement': 'ai-technical-refinement.yml', 'pr-fix': 'pr-fix.yml', implement: 'ai-implement.yml', orchestrate: 'ai-orchestrate.yml', qa: 'qa.yml' };

describe('parseResult', () => {
  it('splits dispatch lines from the summary', () => {
    const parsed = parseResult(`${DISPATCH_PREFIX} technical-refinement issue=#12 -- use the green WhatsApp icon\nAdded a complement to #12.\n\`${DISPATCH_PREFIX} qa\``);
    assert.equal(parsed.summary, 'Added a complement to #12.');
    assert.deepEqual(parsed.dispatches.map((item) => [item.stage, item.fields, item.instructions]), [
      ['technical-refinement', { issue: '12' }, 'use the green WhatsApp icon'],
      ['qa', {}, '']
    ]);
  });

  it('reports unknown fields instead of dispatching them', () => {
    const parsed = parseResult(`${DISPATCH_PREFIX} implement workflow=evil.yml`);
    assert.equal(parsed.dispatches.length, 0);
    assert.match(parsed.errors[0], /unknown field 'workflow=evil.yml'/);
  });

  it('decodes percent-encoded milestones', () => {
    assert.equal(parseResult(`${DISPATCH_PREFIX} orchestrate milestone=v0.1%20beta`).dispatches[0].fields.milestone, 'v0.1 beta');
  });
});

describe('resolveDispatch', () => {
  const resolve = (line, context = PR_CONTEXT) => resolveDispatch(parseResult(line).dispatches[0], context, WORKFLOWS);

  it('fills the linked issue, its milestone, and the requester', () => {
    assert.deepEqual(resolve(`${DISPATCH_PREFIX} technical-refinement -- add the icon`), {
      stage: 'technical-refinement',
      workflow: 'ai-technical-refinement.yml',
      inputs: { milestone: 'v1', issue: '12', requested_by: 'filipe', instructions: 'add the icon' }
    });
  });

  it('fills this pull request for pull request stages', () => {
    assert.deepEqual(resolve(`${DISPATCH_PREFIX} pr-fix`).inputs, { pr_number: '5' });
  });

  it('rejects unknown stages, other issues, other pull requests, and other milestones', () => {
    assert.match(resolve(`${DISPATCH_PREFIX} deploy`).error, /unknown stage/);
    assert.match(resolve(`${DISPATCH_PREFIX} technical-refinement issue=99`).error, /not an issue this pull request closes/);
    assert.match(resolve(`${DISPATCH_PREFIX} pr-fix pr=6`).error, /not this pull request/);
    assert.match(resolve(`${DISPATCH_PREFIX} orchestrate milestone=other`).error, /not the milestone/);
  });

  it('allows only the issue itself on an issue', () => {
    const context = { ...PR_CONTEXT, isPullRequest: false, number: 12, linkedIssues: [] };
    assert.equal(resolve(`${DISPATCH_PREFIX} technical-refinement`, context).inputs.issue, '12');
    assert.match(resolve(`${DISPATCH_PREFIX} pr-fix`, context).error, /pr-fix needs pr/);
    assert.match(resolve(`${DISPATCH_PREFIX} pr-fix pr=5`, context).error, /not this pull request/);
  });

  it('rejects the default branch and stages missing their targets', () => {
    assert.match(resolve(`${DISPATCH_PREFIX} implement issue=12 branch=main`).error, /default branch/);
    assert.match(resolve(`${DISPATCH_PREFIX} implement issue=12`).error, /implement needs branch/);
    const unlinked = { ...PR_CONTEXT, linkedIssues: [], milestone: '' };
    assert.match(resolve(`${DISPATCH_PREFIX} technical-refinement`, unlinked).error, /needs milestone or issue/);
  });

  it('only dispatches the configured stage workflow', () => {
    assert.equal(resolveDispatch(parseResult(`${DISPATCH_PREFIX} qa`).dispatches[0], PR_CONTEXT, { ...WORKFLOWS, qa: 'ai-qa.yml' }).workflow, 'ai-qa.yml');
  });
});

function finishRepo() {
  return fakeApi([
    ['PATCH', /^\/repos\/octo\/app\/issues\/comments\/77$/, {}],
    ['POST', /\/issues\/comments\/9\/reactions$/, {}],
    ['POST', /^\/repos\/octo\/app\/actions\/workflows\/[^/]+\/dispatches$/, { html_url: 'https://github.com/octo/app/actions/runs/88' }]
  ]);
}

const finishCtx = (values) => ctxFor({ command: 'finish', context: JSON.stringify(PR_CONTEXT), ...values });

describe('finish', () => {
  it('reports the push and the dispatched stage on the reply', async () => {
    const api = finishRepo();
    const result = await finish(finishCtx({
      result: 'success', 'push-result': 'success', 'pushed-sha': 'c'.repeat(40), commits: '2',
      output: `${DISPATCH_PREFIX} technical-refinement issue=12\nChanged the button color.`
    }), api, silent);
    assert.equal(result.failed, false);
    const dispatch = api.calls.find((call) => /dispatches$/.test(call.path));
    assert.match(dispatch.path, /ai-technical-refinement\.yml/);
    assert.deepEqual(dispatch.body.inputs, { milestone: 'v1', issue: '12', requested_by: 'filipe' });
    assert.equal(dispatch.body.ref, 'main');
    const body = comments(api, 'PATCH')[0].body.body;
    assert.match(body, /@filipe done\./);
    assert.match(body, /Changed the button color\./);
    assert.match(body, /Pushed 2 commits to `ai\/task-1`: https:\/\/github.com\/octo\/app\/commit\/c{40}/);
    assert.match(body, /Started \*\*technical-refinement\*\* for #12 -> https:\/\/github.com\/octo\/app\/actions\/runs\/88/);
    assert.deepEqual(reactions(api), ['rocket']);
  });

  it('dispatches nothing after a failed run and says so', async () => {
    const api = finishRepo();
    await finish(finishCtx({ result: 'failure', output: `${DISPATCH_PREFIX} qa` }), api, silent);
    assert.ok(!api.calls.some((call) => /dispatches$/.test(call.path)));
    const body = comments(api, 'PATCH')[0].body.body;
    assert.match(body, /the run failed: https:\/\/github.com\/octo\/app\/actions\/runs\/42/);
    assert.match(body, /Dispatched no stage \(1 requested\)/);
    assert.deepEqual(reactions(api), ['confused']);
  });

  it('dispatches nothing when the push failed', async () => {
    const api = finishRepo();
    await finish(finishCtx({ result: 'success', 'push-result': 'failure', commits: '1', output: `${DISPATCH_PREFIX} qa` }), api, silent);
    assert.ok(!api.calls.some((call) => /dispatches$/.test(call.path)));
    assert.match(comments(api, 'PATCH')[0].body.body, /Could not push 1 new commit to `ai\/task-1`/);
  });

  it('ignores invalid and extra dispatch lines and caps them', async () => {
    const api = finishRepo();
    const output = [
      `${DISPATCH_PREFIX} technical-refinement issue=99`,
      `${DISPATCH_PREFIX} qa`,
      `${DISPATCH_PREFIX} qa`,
      `${DISPATCH_PREFIX} pr-fix`,
      `${DISPATCH_PREFIX} orchestrate`
    ].join('\n');
    await finish(finishCtx({ result: 'success', output }), api, silent);
    const dispatched = api.calls.filter((call) => /dispatches$/.test(call.path)).map((call) => call.path.split('/').at(-2));
    assert.deepEqual(dispatched, ['qa.yml']);
    const body = comments(api, 'PATCH')[0].body.body;
    assert.match(body, /Ignored `ai-complement-dispatch: technical-refinement issue=99`: issue #99/);
    assert.match(body, /Ignored 2 dispatch line\(s\) over the limit of 3/);
  });

  it('fails the job when a dispatch fails', async () => {
    const api = fakeApi([
      ['PATCH', /^\/repos\/octo\/app\/issues\/comments\/77$/, {}],
      ['POST', /\/reactions$/, {}]
    ]);
    const result = await finish(finishCtx({ result: 'success', output: `${DISPATCH_PREFIX} qa` }), api, silent);
    assert.equal(result.failed, true);
    assert.match(comments(api, 'PATCH')[0].body.body, /Could not dispatch qa\.yml \(404\)/);
  });

  it('notes commits that could not be pushed and uncommitted changes', async () => {
    const api = finishRepo();
    const context = JSON.stringify({ ...PR_CONTEXT, canPush: false, pushBlocked: 'the pull request is not open' });
    await finish(ctxFor({ context, result: 'success', commits: '1', dirty: 'true', output: '' }), api, silent);
    const body = comments(api, 'PATCH')[0].body.body;
    assert.match(body, /nothing was pushed: the pull request is not open/);
    assert.match(body, /Uncommitted changes/);
  });
});

describe('buildPrompt', () => {
  it('lists the stages and the allowed targets', () => {
    const prompt = buildPrompt(PR_CONTEXT, 'do it');
    assert.match(prompt, /`technical-refinement issue=<n>`/);
    assert.match(prompt, /Allowed targets: issue #12, pr #5/);
    assert.match(prompt, /Never post `\/ai-resume`/);
    assert.match(prompt, /Do not push/);
  });
});
