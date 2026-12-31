import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { adjustReport, confirm, deliverManual, envName, gate, issueList, main, matrix, newManifests, notifyFailure, notifyReview, openReview, pending, prompt, readContext, report, saveState, target } from './main.mjs';
import { bodyOf, fakeSlack, header, manifestOf, marker } from './test-helpers.mjs';

const REPO = 'octo/app';
const silent = { info() {}, notice() {}, warning() {} };
const here = fileURLToPath(new URL('.', import.meta.url));

// A fake GitHub API: routes are [method, path regex, handler(match, body)] and every call is recorded.
function fakeApi(routes) {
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
    }
  };
  return api;
}

const ctxFor = (values, extra = {}) => readContext({
  ...Object.fromEntries(Object.entries(values).map(([name, value]) => [envName(name), value])),
  GITHUB_REPOSITORY: REPO,
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_RUN_ID: '99',
  ...extra
});

const posted = (api, pattern = /\/comments$/) => api.calls.filter((call) => call.method === 'POST' && pattern.test(call.path));

describe('matrix and prompt', () => {
  it('returns the platforms as JSON', () => {
    assert.deepEqual(matrix(ctxFor({ platforms: 'facebook youtube' })), { platforms: '["facebook","youtube"]' });
    assert.throws(() => matrix(ctxFor({ platforms: 'myspace' })), /Unknown platform/);
  });

  it('defaults the profile and label and keeps multiline instructions', () => {
    const result = prompt(ctxFor({ mode: 'generate', platform: 'instagram', instructions: 'line one\nline two' }));
    assert.equal(result.prompt, 'generate profile docs/ai/social-content.md');
    assert.match(result.instructions, /Review issue label: marketing-content/);
    assert.match(result.instructions, /line one\nline two$/);
    assert.throws(() => prompt(ctxFor({ mode: 'adjust', platform: 'instagram' })), /issue number/);
  });

  it('writes multiline outputs with a delimiter', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'social-out-'));
    const output = join(dir, 'out');
    writeFileSync(output, '');
    await main({ [envName('command')]: 'prompt', [envName('mode')]: 'generate', [envName('platform')]: 'youtube', GITHUB_OUTPUT: output }, fakeApi([]));
    const text = readFileSync(output, 'utf8');
    assert.match(text, /^prompt=generate profile docs\/ai\/social-content\.md$/m);
    assert.match(text, /^instructions<<EOF_[0-9a-f]+\nRun: non-interactive/m);
  });

  it('rejects unknown commands', async () => {
    await assert.rejects(main({ [envName('command')]: 'publish' }, fakeApi([])), /Unsupported command 'publish'/);
  });
});

describe('gate', () => {
  const manifest = manifestOf();
  const issue = { number: 7, state: 'open', labels: [{ name: 'marketing-content' }], body: bodyOf(manifest) };
  const commentOf = (login, body = '/aprove', type = 'User') => ({ id: 55, body, user: { login, type }, issue_url: `https://api.github.com/repos/${REPO}/issues/7` });
  const routes = ({ comment = commentOf('ana'), role = 'write', issueData = issue } = {}) => [
    ['GET', /\/issues\/comments\/55$/, comment],
    ['GET', /\/collaborators\/ana\/permission$/, { role_name: role, permission: role }],
    ['GET', /\/issues\/7$/, issueData],
    ['POST', /\/reactions$/, {}],
    ['POST', /\/issues\/7\/comments$/, {}]
  ];
  const ctx = ctxFor({ issue: '7', 'comment-id': '55', 'slash-command': '/aprove' });

  it('allows a writer and reacts to the comment', async () => {
    const api = fakeApi(routes());
    const result = await gate(ctx, api, silent);
    assert.deepEqual(result, { allowed: 'true', reason: '', platform: 'instagram', batch: '2026-11-30-instagram', revision: '1', actor: 'ana', item: '', retry: '' });
    assert.equal(posted(api, /\/reactions$/)[0].body.content, 'eyes');
  });

  for (const role of ['admin', 'maintain']) {
    it(`allows ${role}`, async () => {
      assert.equal((await gate(ctx, fakeApi(routes({ role })), silent)).allowed, 'true');
    });
  }

  for (const role of ['read', 'triage', 'none']) {
    it(`refuses ${role} silently`, async () => {
      const api = fakeApi(routes({ role }));
      const result = await gate(ctx, api, silent);
      assert.equal(result.allowed, 'false');
      assert.match(result.reason, /no write/);
      assert.equal(posted(api).length, 0);
    });
  }

  it('refuses a non-collaborator (404) silently', async () => {
    const api = fakeApi(routes().filter(([, pattern]) => !String(pattern).includes('collaborators')));
    assert.equal((await gate(ctx, api, silent)).allowed, 'false');
    assert.equal(posted(api).length, 0);
  });

  it('refuses bots without checking their permission', async () => {
    const api = fakeApi(routes({ comment: commentOf('helper[bot]', '/aprove', 'Bot') }));
    const result = await gate(ctx, api, silent);
    assert.equal(result.allowed, 'false');
    assert.match(result.reason, /Bots cannot/);
    assert.equal(api.calls.some((call) => call.path.includes('collaborators')), false);
  });

  it('answers a writer when the review issue cannot take the command', async () => {
    const api = fakeApi(routes({ issueData: { ...issue, state: 'closed' } }));
    const result = await gate(ctx, api, silent);
    assert.equal(result.allowed, 'false');
    const [reply] = posted(api, /\/issues\/7\/comments$/);
    assert.match(reply.body.body, /`\/aprove` was not run: Issue #7 is closed\./);
    assert.match(reply.body.body, /actions\/runs\/99/);
  });

  it('answers an adjust on an approved batch without running it', async () => {
    const approved = { ...issue, body: bodyOf(manifestOf({ approval: { status: 'approved', by: 'ana', revision: 1 } })) };
    const api = fakeApi(routes({ comment: commentOf('ana', '/adjust a: shorter'), issueData: approved }));
    const result = await gate(ctxFor({ issue: '7', 'comment-id': '55', 'slash-command': '/adjust', mode: 'adjust' }), api, silent);
    assert.equal(result.allowed, 'false');
    const [reply] = posted(api, /\/issues\/7\/comments$/);
    assert.match(reply.body.body, /`\/adjust` was not run: revision 1 is already approved by ana/);
    assert.equal(posted(api, /\/reactions$/).length, 0);
  });

  it('stays quiet on an unrelated issue', async () => {
    const api = fakeApi(routes({ issueData: { ...issue, labels: [], body: 'Feature request' } }));
    assert.equal((await gate(ctx, api, silent)).allowed, 'false');
    assert.equal(posted(api).length, 0);
  });

  describe('item commands', () => {
    const approved = manifestOf({ approval: { status: 'approved', by: 'ana', revision: 1 }, state: { a: { status: 'published', url: 'https://instagram.com/p/1' } } });
    const open = { ...issue, body: bodyOf(approved) };
    const itemCtx = (command, repeat = 'false') => ctxFor({ issue: '7', 'comment-id': '55', 'slash-command': command, mode: 'item', repeat, 'approve-command': '/ok' });

    it('allows /publicar <id> on a pending item of an approved batch, even on a closed issue', async () => {
      const api = fakeApi(routes({ comment: commentOf('ana', '/publicar b'), issueData: { ...open, state: 'closed' } }));
      const result = await gate(itemCtx('/publicar'), api, silent);
      assert.equal(result.allowed, 'true');
      assert.equal(result.item, 'b');
      assert.equal(posted(api, /\/reactions$/).length, 1);
    });

    it('passes retry for /republicar <id> retry only', async () => {
      const retried = await gate(itemCtx('/republicar', 'true'), fakeApi(routes({ comment: commentOf('ana', '/republicar a retry'), issueData: open })), silent);
      assert.deepEqual([retried.item, retried.retry], ['a', 'a']);
      const plain = await gate(itemCtx('/publicar'), fakeApi(routes({ comment: commentOf('ana', '/publicar b retry'), issueData: open })), silent);
      assert.deepEqual([plain.item, plain.retry], ['b', '']);
      const noRetry = await gate(itemCtx('/republicar', 'true'), fakeApi(routes({ comment: commentOf('ana', '/republicar a'), issueData: open })), silent);
      assert.deepEqual([noRetry.allowed, noRetry.item, noRetry.retry], ['true', 'a', '']);
    });

    it('allows /republicar <id> on a published item only', async () => {
      assert.equal((await gate(itemCtx('/republicar', 'true'), fakeApi(routes({ comment: commentOf('ana', '/republicar a'), issueData: open })), silent)).item, 'a');
      const api = fakeApi(routes({ comment: commentOf('ana', '/republicar b'), issueData: open }));
      assert.equal((await gate(itemCtx('/republicar', 'true'), api, silent)).allowed, 'false');
      assert.match(posted(api, /\/issues\/7\/comments$/)[0].body.body, /`\/republicar` was not run: `b` is pending, not published.*`\/publicar b`/);
    });

    it('answers a publish of an already published item with the republish command', async () => {
      const api = fakeApi(routes({ comment: commentOf('ana', '/publicar a'), issueData: open }));
      assert.equal((await gate(itemCtx('/publicar'), api, silent)).allowed, 'false');
      assert.match(posted(api, /\/issues\/7\/comments$/)[0].body.body, /`a` is already published\. Use `\/republicar a`/);
    });

    it('answers when the batch is not approved, or the item is missing or unknown', async () => {
      let api = fakeApi(routes({ comment: commentOf('ana', '/publicar a') }));
      assert.equal((await gate(itemCtx('/publicar'), api, silent)).allowed, 'false');
      assert.match(posted(api, /\/issues\/7\/comments$/)[0].body.body, /revision 1 of this batch is not approved yet\. Approve it with `\/ok` first\./);
      assert.equal(posted(api, /\/reactions$/).length, 0);
      api = fakeApi(routes({ comment: commentOf('ana', '/publicar zz'), issueData: open }));
      await gate(itemCtx('/publicar'), api, silent);
      assert.match(posted(api, /\/issues\/7\/comments$/)[0].body.body, /`zz` is not an item of this batch/);
      api = fakeApi(routes({ comment: commentOf('ana', '/publicar'), issueData: open }));
      await gate(itemCtx('/publicar'), api, silent);
      assert.match(posted(api, /\/issues\/7\/comments$/)[0].body.body, /name one item id/);
      const unknown = { ...issue, body: bodyOf(manifestOf({ approval: { status: 'approved', revision: 1 }, state: { b: { status: 'unknown' } } })) };
      api = fakeApi(routes({ comment: commentOf('ana', '/publicar b'), issueData: unknown }));
      await gate(itemCtx('/publicar'), api, silent);
      assert.match(posted(api, /\/issues\/7\/comments$/)[0].body.body, /may already be live/);
    });

    it('applies the same permission rule as the approval', async () => {
      const api = fakeApi(routes({ comment: commentOf('ana', '/publicar b'), role: 'read', issueData: open }));
      assert.equal((await gate(itemCtx('/publicar'), api, silent)).allowed, 'false');
      assert.equal(posted(api).length, 0);
    });
  });

  it('validates its inputs', async () => {
    await assert.rejects(gate(ctxFor({ issue: 'x', 'comment-id': '55', 'slash-command': '/aprove' }), fakeApi([]), silent), /issue number/);
    await assert.rejects(gate(ctxFor({ issue: '7', 'comment-id': 'x', 'slash-command': '/aprove' }), fakeApi([]), silent), /comment-id/);
    await assert.rejects(gate(ctxFor({ issue: '7', 'comment-id': '55', 'slash-command': 'aprove' }), fakeApi([]), silent), /slash-command/);
  });
});

describe('target', () => {
  it('accepts a review issue and refuses others without a comment', async () => {
    const issue = { number: 7, state: 'open', labels: ['marketing-content'], body: bodyOf(manifestOf({ platform: 'youtube', batch_id: 'y' })) };
    let api = fakeApi([['GET', /\/issues\/7$/, issue]]);
    assert.deepEqual(await target(ctxFor({ issue: '7' }), api, silent), { allowed: 'true', reason: '', platform: 'youtube', batch: 'y', revision: '1', item: '' });
    api = fakeApi([['GET', /\/issues\/7$/, { ...issue, state: 'closed' }]]);
    const refused = await target(ctxFor({ issue: '7' }), api, silent);
    assert.equal(refused.allowed, 'false');
    assert.match(refused.reason, /is closed/);
    assert.equal(api.calls.length, 1);
  });
});

describe('pending', () => {
  it('lists approved Instagram issues with items left', async () => {
    const approved = manifestOf({ approval: { status: 'approved', revision: 1 } });
    const api = fakeApi([['GET', /\/issues\?state=open&labels=marketing-content$/, [
      { number: 12, state: 'open', labels: ['marketing-content'], body: bodyOf(approved) },
      { number: 11, state: 'open', labels: ['marketing-content'], body: bodyOf(manifestOf()) }
    ]]]);
    assert.deepEqual(await pending(ctxFor({ platform: 'instagram' }), api, silent), { issues: '[12]', count: '1', mode: 'sweep', publishing: 'api' });
    await assert.rejects(pending(ctxFor({ platform: 'myspace' }), api, silent), /Unknown platform/);
  });

  const workspace = (parameters) => {
    const dir = mkdtempSync(join(tmpdir(), 'social-profile-'));
    mkdirSync(join(dir, 'docs', 'ai'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'ai', 'social-content.md'), `# Social\n\n## Parameters\n\n\`\`\`json\n${JSON.stringify(parameters)}\n\`\`\`\n`);
    return dir;
  };

  it('sweeps open batches of a platform in manual mode, even Facebook', async () => {
    const approved = manifestOf({ platform: 'facebook', batch_id: '2026-11-30-facebook', approval: { status: 'approved', revision: 1 } });
    const api = fakeApi([['GET', /\/issues\?state=open&labels=marketing-content$/, [{ number: 12, state: 'open', labels: ['marketing-content'], body: bodyOf(approved) }]]]);
    const ctx = ctxFor({ platform: 'facebook' }, { GITHUB_WORKSPACE: workspace({ platforms: { facebook: { publishing: 'manual' } } }) });
    assert.deepEqual(await pending(ctx, api, silent), { issues: '[12]', count: '1', mode: 'sweep', publishing: 'manual' });
  });

  it('confirms natively scheduled YouTube items on open and recently closed issues', async () => {
    const now = Date.parse('2026-12-02T15:00:00Z');
    const scheduled = manifestOf({ platform: 'youtube', batch_id: '2026-11-30-youtube', approval: { status: 'approved', revision: 1 }, items: [{ id: 'a', publish_at: '2026-12-02T09:00:00-03:00' }], state: { a: { status: 'scheduled', remote_id: 'v1', publish_at: '2026-12-02T09:00:00-03:00' } } });
    const api = fakeApi([['GET', /\/issues\?state=all&labels=marketing-content&since=2026-10-18T15%3A00%3A00\.000Z$/, [{ number: 9, state: 'closed', labels: ['marketing-content'], body: bodyOf(scheduled) }]]]);
    assert.deepEqual(await pending(ctxFor({ platform: 'youtube' }), api, silent, { now }), { issues: '[9]', count: '1', mode: 'confirm', publishing: 'api' });
  });

  it('refuses an unknown publishing mode', async () => {
    const ctx = ctxFor({ platform: 'x' }, { GITHUB_WORKSPACE: workspace({ platforms: { x: { publishing: 'paste' } } }) });
    await assert.rejects(pending(ctx, fakeApi([]), silent), /platforms\.x\.publishing must be api or manual/);
  });
});

describe('target for one item', () => {
  const approved = manifestOf({ approval: { status: 'approved', revision: 1 }, state: { a: { status: 'published' } } });
  const api = () => fakeApi([['GET', /\/issues\/7$/, { number: 7, state: 'closed', labels: ['marketing-content'], body: bodyOf(approved) }]]);

  it('accepts a closed issue and checks the item of a manual run', async () => {
    assert.deepEqual(await target(ctxFor({ issue: '7', mode: 'item', item: 'b' }), api(), silent), { allowed: 'true', reason: '', platform: 'instagram', batch: '2026-11-30-instagram', revision: '1', item: 'b' });
    assert.equal((await target(ctxFor({ issue: '7', mode: 'item', item: 'a', repeat: 'true' }), api(), silent)).item, 'a');
    const refused = await target(ctxFor({ issue: '7', mode: 'item', item: 'a' }), api(), silent);
    assert.equal(refused.allowed, 'false');
    assert.match(refused.reason, /^Item a of #7: `a` is already published/);
  });

  it('only reads the platform when no item is given (the comment carries it)', async () => {
    assert.equal((await target(ctxFor({ issue: '7', mode: 'item' }), api(), silent)).platform, 'instagram');
  });
});

describe('target for a live check', () => {
  it('accepts a closed review issue in confirm mode only', async () => {
    const manifest = manifestOf({ platform: 'youtube', batch_id: '2026-11-30-youtube' });
    const api = fakeApi([['GET', /\/issues\/9$/, { number: 9, state: 'closed', labels: ['marketing-content'], body: bodyOf(manifest) }]]);
    assert.equal((await target(ctxFor({ issue: '9', mode: 'confirm' }), api, silent)).allowed, 'true');
    assert.equal((await target(ctxFor({ issue: '9', mode: 'sweep' }), api, silent)).allowed, 'false');
  });
});

describe('report', () => {
  const dir = mkdtempSync(join(tmpdir(), 'social-report-'));
  const write = (name, value) => {
    const path = join(dir, name);
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
    return path;
  };
  const routes = [['POST', /\/issues\/7\/comments$/, {}], ['PATCH', /\/issues\/7$/, {}]];
  const facebook = manifestOf({ platform: 'facebook', items: [{ id: 'a', type: 'post', publish_at: '2026-12-01T09:00:00-03:00' }, { id: 'b', type: 'photo', publish_at: '2026-11-01T09:00:00-03:00' }] });

  it('comments and closes when every item is scheduled or stale', async () => {
    const api = fakeApi(routes);
    const manifest = write('done.json', { ...facebook, state: { a: { status: 'scheduled', remote_id: '1' } } });
    const result = await report(ctxFor({ issue: '7', manifest, before: write('before.json', facebook), log: write('log', 'scheduled: a\nstale: b x\n'), 'always-comment': 'true' }), api, silent);
    assert.deepEqual(result, { complete: 'true', commented: 'true' });
    assert.match(posted(api)[0].body.body, /### Facebook publishing/);
    assert.deepEqual(api.calls.find((call) => call.method === 'PATCH').body, { state: 'closed', state_reason: 'completed' });
  });

  it('keeps quiet on a scheduled run with nothing new', async () => {
    const api = fakeApi(routes);
    const manifest = write('same.json', facebook);
    const result = await report(ctxFor({ issue: '7', manifest, before: manifest, log: write('quiet', 'nothing due: every approved item is published or waits for its date\n') }), api, silent);
    assert.deepEqual(result, { complete: 'false', commented: 'false' });
    assert.equal(api.calls.length, 0);
  });

  it('comments a failure without closing', async () => {
    const api = fakeApi(routes);
    const manifest = write('failed.json', { ...facebook, state: { a: { status: 'failed', error: 'OAuthException' } } });
    const result = await report(ctxFor({ issue: '7', manifest, before: write('failed-before.json', facebook), log: write('err', ''), outcome: 'failure' }), api, silent);
    assert.equal(result.complete, 'false');
    assert.match(posted(api)[0].body.body, /publishing failed/);
    assert.doesNotMatch(posted(api)[0].body.body, /```text/);
    assert.equal(api.calls.some((call) => call.method === 'PATCH'), false);
  });

  it('stays quiet when a scheduled run fails the same way again', async () => {
    const api = fakeApi(routes);
    const manifest = write('again.json', { ...facebook, state: { a: { status: 'failed', error: 'OAuthException', attempts: 3, at: '2026-12-01T12:00:00Z' } } });
    const before = write('again-before.json', { ...facebook, state: { a: { status: 'failed', error: 'OAuthException', attempts: 2, at: '2026-12-01T09:00:00Z' } } });
    const result = await report(ctxFor({ issue: '7', manifest, before, log: write('again.log', ''), outcome: 'failure' }), api, silent);
    assert.equal(result.commented, 'false');
    assert.equal(api.calls.length, 0);
  });

  it('warns instead of confirming or closing when the state was not saved', async () => {
    const api = fakeApi(routes);
    const manifest = write('unsaved.json', { ...facebook, state: { a: { status: 'scheduled' }, b: { status: 'scheduled' } } });
    const result = await report(ctxFor({ issue: '7', manifest, before: write('unsaved-before.json', facebook), log: write('unsaved.log', 'issue body has 70000 characters\n'), 'save-outcome': 'failure', mode: 'approved' }), api, silent);
    assert.deepEqual(result, { complete: 'false', commented: 'true' });
    assert.match(posted(api)[0].body.body, /### State not saved/);
    assert.equal(api.calls.some((call) => call.method === 'PATCH'), false);
  });

  it('quotes the publisher error on a failed run', async () => {
    const api = fakeApi(routes);
    const manifest = write('quoted.json', facebook);
    await report(ctxFor({ issue: '7', manifest, before: manifest, log: write('quoted.log', 'invalid manifest:\n- batch is not approved\n'), outcome: 'failure' }), api, silent);
    assert.match(posted(api)[0].body.body, /```text\ninvalid manifest:\n- batch is not approved\n```/);
  });

  it('reports a batch that could not be restored', async () => {
    const api = fakeApi(routes);
    await report(ctxFor({ issue: '7', manifest: join(dir, 'missing.json') }), api, silent);
    assert.match(posted(api)[0].body.body, /was not restored, so nothing was published/);
  });

  it('marks an extra publication and a repetition, keeping the original link', async () => {
    const before = manifestOf({ approval: { status: 'approved', revision: 1 }, state: { a: { status: 'published', url: 'https://instagram.com/p/old' } } });
    let api = fakeApi(routes);
    const extra = write('extra.json', { ...before, state: { ...before.state, b: { status: 'published', url: 'https://instagram.com/p/b' } } });
    await report(ctxFor({ issue: '7', manifest: extra, before: write('extra-before.json', before), log: write('extra.log', 'published: b\n'), 'run-mode': 'item', item: 'b', 'always-comment': 'true' }), api, silent);
    assert.match(posted(api)[0].body.body, /Extra publication of `b`: published now, outside its date\./);
    assert.match(posted(api)[0].body.body, /\| `b` \| reel \| published \|.*\| extra publication, outside its date \|/);
    api = fakeApi(routes);
    const history = [{ post_id: '2', url: 'https://instagram.com/p/new', published_at: '2026-12-08T12:00:00Z', trigger: 'repeat' }];
    const repeated = write('repeat.json', { ...before, state: { a: { ...before.state.a, history } } });
    await report(ctxFor({ issue: '7', manifest: repeated, before: write('repeat-before.json', before), log: write('repeat.log', 'repeat: a https://instagram.com/p/new\n'), 'run-mode': 'item', item: 'a', repeat: 'true', 'always-comment': 'true' }), api, silent);
    const body = posted(api)[0].body.body;
    assert.match(body, /Repeated publication of `a`: a new post \(\[open\]\(https:\/\/instagram\.com\/p\/new\)\); the original link stays/);
    assert.match(body, /\| `a` \| photo \| published \|.*\| \[open\]\(https:\/\/instagram\.com\/p\/old\) \| published again \(repeat\): \[new post\]\(https:\/\/instagram\.com\/p\/new\); original link kept \|/);
  });

  it('reports a manual repetition with its package and a repetition with only a media id', async () => {
    const before = manifestOf({ platform: 'x', batch_id: 'b', approval: { status: 'approved', revision: 1 }, state: { a: { status: 'manual', extra: { package: 'manual/a.json' } } } });
    let api = fakeApi(routes);
    const manual = write('manual-repeat.json', { ...before, state: { a: { ...before.state.a, history: [{ trigger: 'repeat', published_at: '2026-12-08T12:00:00Z', package: 'manual/a.repeat-1.json' }] } } });
    await report(ctxFor({ issue: '7', manifest: manual, before: write('manual-repeat-before.json', before), log: write('manual-repeat.log', 'repeat: a /tmp/w/manual/a.repeat-1.json\n'), 'run-mode': 'item', item: 'a', repeat: 'true', 'always-comment': 'true' }), api, silent);
    assert.match(posted(api)[0].body.body, /Repeated publication of `a`: handed out again for manual posting \(`manual\/a\.repeat-1\.json`\)/);
    assert.match(posted(api)[0].body.body, /handed out again \(repeat\): `manual\/a\.repeat-1\.json`; original link kept/);
    api = fakeApi(routes);
    const ig = manifestOf({ approval: { status: 'approved', revision: 1 }, state: { a: { status: 'published', url: 'https://instagram.com/p/1' } } });
    const media = write('media-repeat.json', { ...ig, state: { a: { ...ig.state.a, history: [{ trigger: 'repeat', post_id: '1789', url: '1789' }] } } });
    await report(ctxFor({ issue: '7', manifest: media, before: write('media-repeat-before.json', ig), log: write('media-repeat.log', 'repeat: a 1789\n'), 'run-mode': 'item', item: 'a', repeat: 'true', 'always-comment': 'true' }), api, silent);
    assert.match(posted(api)[0].body.body, /a new post \(`1789`\)/);
  });

  it('surfaces a publisher refusal of one item (a scheduled Facebook Reel) on the issue and in Slack', async () => {
    const api = fakeApi(routes);
    const slack = fakeSlack();
    const reel = manifestOf({ platform: 'facebook', items: [{ id: 'r', type: 'reel', publish_at: '2026-12-20T09:00:00-03:00' }], approval: { status: 'approved', revision: 1 }, state: { r: { status: 'scheduled', remote_id: 'v1' } } });
    const manifest = write('reel.json', reel);
    const log = write('reel.log', 'r: a scheduled Reel cannot be published early through the API; publish it in Meta Business Suite\n');
    await report(ctxFor({ issue: '7', manifest, before: manifest, log, outcome: 'failure', 'run-mode': 'item', item: 'r', 'always-comment': 'true', 'slack-published-channel': 'C1' }, { SLACK_BOT_TOKEN: 'xoxb-test' }), api, silent, { fetch: slack.fetch });
    const body = posted(api)[0].body.body;
    assert.match(body, /### Facebook publishing failed\n\nExtra publication of `r` requested; it was not published\./);
    assert.match(body, /```text\nr: a scheduled Reel cannot be published early.*Meta Business Suite\n```/);
    const message = slack.calls.find((call) => call.method === 'chat.postMessage').body.text;
    assert.match(message, /^\*Facebook: publishing run failed\* .*\n> r: a scheduled Reel cannot be published early/);
  });

  it('asks for a check of a repetition that got no response and says how to continue', async () => {
    const api = fakeApi(routes);
    const slack = fakeSlack();
    const yt = manifestOf({ platform: 'youtube', items: [{ id: 'v', type: 'short' }], approval: { status: 'approved', revision: 1 }, state: { v: { status: 'published', url: 'https://youtu.be/1' } } });
    const manifest = write('open-repeat.json', { ...yt, state: { v: { ...yt.state.v, history: [{ trigger: 'repeat', status: 'unknown', post_id: null, url: null, published_at: '2026-12-08T12:00:00Z', error: 'socket hang up' }] } } });
    const log = write('open-repeat.log', 'needs a manual check: v repeat of 2026-12-08T12:00:00Z may already be live (socket hang up); confirm on the platform, then rerun with --item v --repeat --retry v if it is not\n');
    await report(ctxFor({ issue: '7', manifest, before: write('open-repeat-before.json', yt), log, 'run-mode': 'item', item: 'v', repeat: 'true', 'always-comment': 'true', 'republish-command': '/again', 'slack-published-channel': 'C1' }, { SLACK_BOT_TOKEN: 'xoxb-test' }), api, silent, { fetch: slack.fetch });
    const body = posted(api)[0].body.body;
    assert.match(body, /Repetition of `v` may already be live \(`unknown`/);
    assert.match(body, /\| `v` \|.*\| needs a manual check before a retry \|/);
    assert.match(body, /if it is not live, comment `\/again <id> retry` \(or run the publish workflow with `issue`, `item`, `repeat`, and `retry`/);
    assert.doesNotMatch(body, /on the platform before retrying, since the last call/);
    const message = slack.calls.find((call) => call.method === 'chat.postMessage').body.text;
    assert.match(message, /^\*YouTube: repeat uncertain\* `v` may already be live \(`unknown`.*\n> socket hang up\n.*<https:\/\/youtu\.be\/1\|original post>/s);
  });

  it('quotes a duplicate-copy refusal and points to a new batch', async () => {
    const api = fakeApi(routes);
    const slack = fakeSlack();
    const x = manifestOf({ platform: 'x', items: [{ id: 'a', type: 'post' }], approval: { status: 'approved', revision: 1 }, state: { a: { status: 'published', url: 'https://x.com/i/1' } } });
    const manifest = write('dup.json', { ...x, state: { a: { ...x.state.a, history: [{ trigger: 'repeat', status: 'failed', error: 'duplicate content' }] } } });
    const log = write('dup.log', 'a: repeat refused: the platform rejects copy identical to an earlier post (X 403 duplicate content). Put the new copy in a new batch\n');
    await report(ctxFor({ issue: '7', manifest, before: write('dup-before.json', x), log, outcome: 'failure', 'run-mode': 'item', item: 'a', repeat: 'true', 'always-comment': 'true', 'slack-published-channel': 'C1' }, { SLACK_BOT_TOKEN: 'xoxb-test' }), api, silent, { fetch: slack.fetch });
    const body = posted(api)[0].body.body;
    assert.match(body, /Repetition of `a` failed: duplicate content\./);
    assert.match(body, /`a` cannot be repeated with the same text.*put the new copy in a new batch/);
    assert.match(body, /```text\na: repeat refused: the platform rejects copy identical/);
    const messages = slack.calls.filter((call) => call.method === 'chat.postMessage').map((call) => call.body.text);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /^\*X: repeat failed\* `a` was not published again\.\n> duplicate content/);
  });

  it('says when the item was already published', async () => {
    const api = fakeApi(routes);
    const manifest = write('already.json', manifestOf({ state: { a: { status: 'published' } } }));
    await report(ctxFor({ issue: '7', manifest, before: manifest, log: write('already.log', 'already published: a\n'), 'run-mode': 'item', item: 'a', 'always-comment': 'true' }), api, silent);
    assert.match(posted(api)[0].body.body, /`a` was already published; nothing was published again\./);
  });

  it('confirms an Instagram approval or its failure', async () => {
    const approved = write('ig.json', manifestOf({ approval: { status: 'approved', by: 'ana', revision: 2 } }));
    let api = fakeApi(routes);
    await report(ctxFor({ issue: '7', manifest: approved, mode: 'approved' }), api, silent);
    assert.match(posted(api)[0].body.body, /Revision 2 was approved by ana/);
    api = fakeApi(routes);
    await report(ctxFor({ issue: '7', manifest: join(dir, 'none.json'), mode: 'approved', outcome: 'failure', log: write('approve.err', 'comment 55 predates revision 2; approve the current revision\n') }), api, silent);
    assert.match(posted(api)[0].body.body, /Approval not recorded/);
    assert.match(posted(api)[0].body.body, /```text\ncomment 55 predates revision 2/);
  });
});

describe('adjustReport', () => {
  const issueAt = (revision) => [['GET', /\/issues\/7$/, { body: `${header('youtube', 'b', revision)}\n` }], ['POST', /\/issues\/7\/comments$/, {}]];

  it('reports a new revision, no revision, or a failure', async () => {
    let api = fakeApi(issueAt(3));
    assert.deepEqual(await adjustReport(ctxFor({ issue: '7', 'before-revision': '2' }), api), { revision: '3', changed: 'true' });
    assert.match(posted(api)[0].body.body, /now at revision 3/);
    api = fakeApi(issueAt(2));
    await adjustReport(ctxFor({ issue: '7', 'before-revision': '2' }), api);
    assert.match(posted(api)[0].body.body, /without a new revision/);
    api = fakeApi(issueAt(2));
    await adjustReport(ctxFor({ issue: '7', 'before-revision': '2', outcome: 'failure' }), api);
    assert.match(posted(api)[0].body.body, /Adjust failed/);
  });
});

describe('openReview', () => {
  function workspace() {
    const root = mkdtempSync(join(tmpdir(), 'social-open-'));
    mkdirSync(join(root, 'docs/ai'), { recursive: true });
    writeFileSync(join(root, 'docs/ai/social-content.md'), '# profile\n');
    const write = (platform, batch, manifest, mtime = null) => {
      const dir = join(root, 'out/batches', platform, batch);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, 'manifest.json');
      writeFileSync(path, JSON.stringify(manifest));
      if (mtime) utimesSync(path, mtime, mtime);
      return path;
    };
    return { root, write };
  }

  // A fake runner for the ai-skills scripts: answers by script name and records each call.
  function fakeRun(overrides = {}) {
    const calls = [];
    const run = (args) => {
      calls.push(args);
      const name = `${args[0].split('/').at(-1)} ${args[1]}`;
      if (overrides[name]) return overrides[name](args);
      if (name === 'social-manifest.mjs config') return { code: 0, stdout: 'out/batches\n', stderr: '' };
      if (name === 'review-batch.mjs issue-body') return { code: 0, stdout: 'BODY', stderr: '' };
      return { code: 0, stdout: 'ok\n', stderr: '' };
    };
    return { run, calls };
  }

  const baseCtx = (root, extra = {}) => ({ ...ctxFor({ platform: 'youtube', 'skills-dir': '/skills', since: '1000', 'drive-root': 'Brand', ...extra }), cwd: root });
  const manifest = manifestOf({ platform: 'youtube', batch_id: '2026-12-01-youtube', publication_date: '2026-12-01', review: { revision: 1 } });

  it('opens, labels, and records a batch the agent left without an issue', async () => {
    const { root, write } = workspace();
    write('youtube', '2026-12-01-youtube', manifest);
    write('youtube', 'old', { ...manifest, batch_id: 'old' }, 500);
    const api = fakeApi([
      ['GET', /\/issues\?state=open&labels=marketing-content$/, []],
      ['POST', /\/labels$/, {}],
      ['POST', /\/issues$/, { number: 21, html_url: 'https://github.com/octo/app/issues/21' }],
      ['PATCH', /\/issues\/21$/, {}]
    ]);
    const { run, calls } = fakeRun();
    const result = await openReview(baseCtx(root), api, silent, { run });
    assert.deepEqual(result, { opened: '[21]', tracked: '[]', batches: 'out/batches/youtube/2026-12-01-youtube/manifest.json' });
    const scripts = calls.map((args) => `${args[0].split('/').at(-1)} ${args[1]}`);
    assert.deepEqual(scripts, ['social-manifest.mjs config', 'copy-guard.mjs --manifest', 'social-manifest.mjs validate', 'review-batch.mjs upload', 'review-batch.mjs issue-body', 'review-batch.mjs set-issue', 'review-batch.mjs issue-body']);
    assert.deepEqual(calls[3].slice(-2), ['--root', 'Brand']);
    assert.deepEqual(calls[5].slice(-4), ['--issue', '21', '--url', 'https://github.com/octo/app/issues/21']);
    const created = api.calls.find((call) => call.method === 'POST' && call.path.endsWith('/issues'));
    assert.deepEqual(created.body, { title: 'YouTube: 2026-12-01 (2 items)', body: 'BODY', labels: ['marketing-content'] });
    assert.equal(api.calls.find((call) => call.path.endsWith('/labels')).body.name, 'marketing-content');
  });

  it('leaves a batch alone when an open issue already tracks it', async () => {
    const { root, write } = workspace();
    write('youtube', '2026-12-01-youtube', { ...manifest, review: { issue_number: 30, revision: 1 } });
    const api = fakeApi([['GET', /\/issues\/30$/, { number: 30, state: 'open', body: header('youtube', '2026-12-01-youtube') }]]);
    const { run, calls } = fakeRun();
    assert.deepEqual(await openReview(baseCtx(root), api, silent, { run }), { opened: '[]', tracked: '[30]', batches: 'out/batches/youtube/2026-12-01-youtube/manifest.json' });
    assert.equal(calls.length, 1);
  });

  it('finds an issue the agent opened but did not record', async () => {
    const { root, write } = workspace();
    write('youtube', '2026-12-01-youtube', manifest);
    const api = fakeApi([['GET', /\/issues\?state=open/, [{ number: 31, state: 'open', body: header('youtube', '2026-12-01-youtube') }]]]);
    assert.deepEqual(await openReview(baseCtx(root), api, silent, { run: fakeRun().run }), { opened: '[]', tracked: '[31]', batches: 'out/batches/youtube/2026-12-01-youtube/manifest.json' });
  });

  it('opens one issue after the agent could not, and none when it runs again or the agent opened one unrecorded', async () => {
    const { root, write } = workspace();
    write('youtube', '2026-12-01-youtube', { ...manifest, review: { revision: 1, issue_number: null, drive_run_folder: { id: 'F1' } } });
    const issues = [];
    const api = fakeApi([
      ['GET', /\/issues\?state=open/, () => issues],
      ['GET', /\/labels\//, {}],
      ['POST', /\/issues$/, (match, body) => {
        issues.push({ number: 21 + issues.length, state: 'open', body: body.body, html_url: 'https://github.com/octo/app/issues/21' });
        return issues.at(-1);
      }],
      ['PATCH', /\/issues\/21$/, {}]
    ]);
    const { run } = fakeRun({ 'review-batch.mjs issue-body': () => ({ code: 0, stdout: header('youtube', '2026-12-01-youtube'), stderr: '' }) });
    const ctx = baseCtx(root, { 'agent-outcome': 'failure' });
    assert.deepEqual(await openReview(ctx, api, silent, { run }), { opened: '[21]', tracked: '[]', batches: 'out/batches/youtube/2026-12-01-youtube/manifest.json' });
    assert.deepEqual(await openReview(ctx, api, silent, { run }), { opened: '[]', tracked: '[21]', batches: 'out/batches/youtube/2026-12-01-youtube/manifest.json' });
    assert.equal(issues.length, 1);
  });

  it('never opens a batch that fails the copy guard', async () => {
    const { root, write } = workspace();
    write('youtube', '2026-12-01-youtube', manifest);
    const api = fakeApi([['GET', /\/issues\?state=open/, []]]);
    const { run } = fakeRun({ 'copy-guard.mjs --manifest': () => ({ code: 1, stdout: 'ERROR em-dash in a\n', stderr: '' }) });
    await assert.rejects(openReview(baseCtx(root), api, silent, { run }), /copy guard failed \(ERROR em-dash in a\)/);
    assert.equal(api.calls.some((call) => call.method === 'POST'), false);
  });

  it('fails when the agent failed and left no batch, and only notes it otherwise', async () => {
    const { root } = workspace();
    await assert.rejects(openReview(baseCtx(root, { 'agent-outcome': 'failure' }), fakeApi([]), silent, { run: fakeRun().run }), /agent failed and wrote no batch/);
    assert.deepEqual(await openReview(baseCtx(root), fakeApi([]), silent, { run: fakeRun().run }), { opened: '[]', tracked: '[]', batches: '' });
  });

  it('classifies each failure in its outputs, without the script output', async () => {
    const failureOf = async (overrides, { routes = [['GET', /\/issues\?state=open/, []]], data = manifest, extra = {} } = {}) => {
      const { root, write } = workspace();
      if (data !== null) write('youtube', '2026-12-01-youtube', data);
      const error = await openReview(baseCtx(root, extra), fakeApi(routes), silent, { run: fakeRun(overrides).run }).then(() => assert.fail('opened'), (failure) => failure);
      return { ...error.outputs, failures: JSON.parse(error.outputs.failures) };
    };
    const answer = (code, stdout, stderr = '') => () => ({ code, stdout, stderr });
    const week = '2026-11-30 to 2026-12-02';
    const dated = { ...manifest, publication_date: '2026-11-30' };
    const guard = answer(1, 'ERROR a.text: em-dash "one — two" (rewrite)\nWARN a.text: vague-benefit "x" (y)\nERROR b.alt:my card.png: relative-day "hoje" (z)\n');
    assert.deepEqual(await failureOf({ 'copy-guard.mjs --manifest': guard }, { data: dated }), { failures: [{ code: 'copy-guard', rules: ['em-dash', 'relative-day'] }], week });
    assert.deepEqual((await failureOf({ 'social-manifest.mjs validate': answer(1, '', 'bad') })).failures, [{ code: 'validation' }]);
    assert.deepEqual((await failureOf({ 'review-batch.mjs upload': answer(1, '', 'Google OAuth 400: invalid_grant') })).failures, [{ code: 'drive-auth' }]);
    assert.deepEqual((await failureOf({ 'review-batch.mjs upload': answer(1, '', 'Drive upload 503') })).failures, [{ code: 'drive' }]);
    assert.deepEqual((await failureOf({ 'review-batch.mjs issue-body': answer(1, '', 'x') })).failures, [{ code: 'issue-body' }]);
    assert.deepEqual((await failureOf({}, { data: { ...manifest, platform: 'x' } })).failures, [{ code: 'manifest' }]);
    assert.deepEqual(await failureOf({}, { data: { platform: 'x', items: {}, publication_date: '<!channel>' } }), { failures: [{ code: 'manifest' }], week: '' });
    assert.deepEqual((await failureOf({}, { data: null, extra: { 'agent-outcome': 'failure' } })).failures, [{ code: 'no-batch' }]);
    const refused = (status) => [['GET', /\/issues\?state=open/, () => { throw Object.assign(new Error('refused'), { status }); }]];
    assert.deepEqual((await failureOf({}, { routes: refused(401) })).failures, [{ code: 'github-auth' }]);
    assert.deepEqual(await failureOf({}, { routes: refused(403), data: dated }), { failures: [{ code: 'github' }], week });
    assert.deepEqual((await failureOf({ 'review-batch.mjs upload': answer(4, '', 'refused') })).failures, [{ code: 'copy-guard-stale' }]);
    assert.deepEqual((await failureOf({ 'review-batch.mjs issue-body': answer(4, '', 'refused') })).failures, [{ code: 'copy-guard-stale' }]);
    assert.deepEqual((await failureOf({ 'review-batch.mjs upload': answer(1, '', 'template error') })).failures, [{ code: 'upload' }]);
    assert.deepEqual((await failureOf({ 'copy-guard.mjs --manifest': answer(1, '', 'TypeError: x') })).failures, [{ code: 'copy-guard-error', rules: [] }]);

    const recorded = [['GET', /\/issues\?state=open/, []], ['GET', /\/labels\//, {}], ['POST', /\/issues$/, { number: 21, html_url: 'https://github.com/octo/app/issues/21' }]];
    assert.deepEqual((await failureOf({ 'review-batch.mjs set-issue': answer(1, '', 'x') }, { routes: recorded })).failures, [{ code: 'issue-body' }]);
    const { root, write } = workspace();
    writeFileSync(write('youtube', 'broken', {}), '{');
    await assert.rejects(openReview(baseCtx(root), fakeApi([]), silent, { run: fakeRun().run }), (error) => error.outputs.failures === '[{"code":"manifest"}]');
  });

  it('fails on a copy guard report that did not pass, whatever the agent outcome, and opens a partial batch', async () => {
    const failed_items = [{ id: 'c', failures: [{ rule: 'em-dash', reason: 'r', excerpt: 'e' }] }];
    const open = async (status, tracked = []) => {
      const { root, write } = workspace();
      const path = write('youtube', '2026-12-01-youtube', { ...manifest, items: status === 'failed' ? [] : manifest.items, failed_items });
      writeFileSync(path.replace('manifest.json', 'copy-guard.json'), JSON.stringify({ schema: 'social-copy-guard-report/v1', status, batch_id: manifest.batch_id, rejected: [], failed_items }));
      const api = fakeApi([['GET', /\/issues\?state=open/, tracked], ['GET', /\/labels\//, {}], ['POST', /\/issues$/, { number: 21, html_url: 'https://github.com/octo/app/issues/21' }], ['PATCH', /\/issues\/21$/, {}]]);
      const warnings = [];
      const log = { ...silent, warning: (message) => warnings.push(message) };
      const result = await openReview(baseCtx(root), api, log, { run: fakeRun().run }).catch((error) => error);
      return { result, api, warnings };
    };
    for (const [status, code] of [['failed', 'copy-guard-all'], ['correcting', 'copy-guard-correcting']]) {
      const { result, api } = await open(status);
      assert.ok(result instanceof Error, status);
      assert.deepEqual(JSON.parse(result.outputs.failures), [{ code, rules: ['em-dash'] }]);
      assert.match(result.outputs.week, /^2026-1/);
      assert.equal(api.calls.some((call) => call.method !== 'GET'), false);
      const reviewed = await open(status, [{ number: 31, state: 'open', body: header('youtube', '2026-12-01-youtube') }]);
      assert.deepEqual(reviewed.result, { opened: '[]', tracked: '[31]', batches: 'out/batches/youtube/2026-12-01-youtube/manifest.json' });
      assert.match(reviewed.warnings.join('\n'), /Ignored the copy guard report of 2026-12-01-youtube, which is already in review/);
    }
    assert.deepEqual((await open('passed')).result, { opened: '[21]', tracked: '[]', batches: 'out/batches/youtube/2026-12-01-youtube/manifest.json' });
  });

  it('reads the report of a guard that could not read the manifest, also when the manifest is missing', async () => {
    for (const text of ['{', null]) {
      const { root, write } = workspace();
      const path = write('youtube', '2026-12-01-youtube', manifest);
      if (text === null) rmSync(path);
      else writeFileSync(path, text);
      writeFileSync(path.replace('manifest.json', 'copy-guard.json'), JSON.stringify({ schema: 'social-copy-guard-report/v1', status: 'correcting', platform: null, batch_id: null, error: 'secret text' }));
      await assert.rejects(openReview(baseCtx(root), fakeApi([]), silent, { run: fakeRun().run }), (error) => {
        assert.deepEqual(error.outputs, { failures: '[{"code":"copy-guard-error","rules":[]}]', week: '' });
        assert.doesNotMatch(error.message, /secret text/);
        return true;
      });
    }
  });

  it('fails on a report without a manifest only when the run left no other batch, and warns about each one it ignores', async () => {
    let warnings;
    const open = async (status, { issues = null, extra = {} } = {}) => {
      warnings = [];
      const { root, write } = workspace();
      const orphan = write('youtube', 'orphan', manifest);
      rmSync(orphan);
      writeFileSync(orphan.replace('manifest.json', 'copy-guard.json'), JSON.stringify({ schema: 'social-copy-guard-report/v1', status, batch_id: null, rejected: [], failed_items: [] }));
      if (issues) write('youtube', '2026-12-01-youtube', manifest);
      const api = fakeApi([['GET', /\/issues\?state=open/, issues ?? []], ['GET', /\/labels\//, {}], ['POST', /\/issues$/, { number: 21, html_url: 'https://github.com/octo/app/issues/21' }], ['PATCH', /\/issues\/21$/, {}]]);
      return openReview(baseCtx(root, extra), api, { ...silent, warning: (message) => warnings.push(message) }, { run: fakeRun().run }).catch((error) => JSON.parse(error.outputs.failures).map(({ code }) => code));
    };
    const ignored = () => warnings.filter((message) => /^Ignored the copy guard report of out\/batches\/youtube\/orphan, which has no manifest: /.test(message)).length;
    assert.deepEqual(await open('correcting'), ['copy-guard-correcting']);
    assert.equal(ignored(), 0, 'reported as the failure');
    assert.deepEqual(await open('passed'), { opened: '[]', tracked: '[]', batches: '' });
    assert.equal(ignored(), 1);
    assert.deepEqual(await open('passed', { extra: { 'agent-outcome': 'failure' } }), ['no-batch']);
    assert.equal(ignored(), 1);
    assert.deepEqual(await open('correcting', { issues: [] }), { opened: '[21]', tracked: '[]', batches: 'out/batches/youtube/2026-12-01-youtube/manifest.json' });
    assert.equal(ignored(), 1);
    assert.deepEqual(await open('failed', { issues: [{ number: 31, state: 'open', body: header('youtube', '2026-12-01-youtube') }] }), { opened: '[]', tracked: '[31]', batches: 'out/batches/youtube/2026-12-01-youtube/manifest.json' });
    assert.equal(ignored(), 1);
  });

  it('names the copy guard gate, not the upload, when the gate refused the batch', async () => {
    for (const [code, expected] of [[4, /the copy guard gate refused the batch \(no\)/], [1, /the upload failed \(no\)/]]) {
      const { root, write } = workspace();
      write('youtube', '2026-12-01-youtube', manifest);
      const { run } = fakeRun({ 'review-batch.mjs upload': () => ({ code, stdout: '', stderr: 'no' }) });
      await assert.rejects(openReview(baseCtx(root), fakeApi([['GET', /\/issues\?state=open/, []]]), silent, { run }), expected);
    }
  });

  it('writes the classified failure to GITHUB_OUTPUT and still fails', async () => {
    const { root } = workspace();
    const output = join(root, 'output');
    const env = { GITHUB_OUTPUT: output, GITHUB_WORKSPACE: root, GITHUB_REPOSITORY: REPO, SOCIAL_COMMAND: 'open-review', SOCIAL_PLATFORM: 'youtube', SOCIAL_SKILLS_DIR: '/skills', SOCIAL_SINCE: '1000', SOCIAL_AGENT_OUTCOME: 'failure' };
    await assert.rejects(main(env, fakeApi([]), { run: fakeRun().run }), /wrote no batch/);
    assert.equal(readFileSync(output, 'utf8'), 'failures=[{"code":"no-batch"}]\nweek=\n');
    await assert.rejects(main({ ...env, SOCIAL_COMMAND: 'matrix', SOCIAL_PLATFORMS: 'nope' }, fakeApi([])));
  });

  it('rejects an unsafe batches directory from the profile', async () => {
    const { root } = workspace();
    const { run } = fakeRun({ 'social-manifest.mjs config': () => ({ code: 0, stdout: '../outside\n', stderr: '' }) });
    await assert.rejects(openReview(baseCtx(root), fakeApi([]), silent, { run }), /batches_dir must be a relative path/);
  });

  it('selects only manifests written since the start', () => {
    const { root, write } = workspace();
    write('youtube', 'new', manifest);
    write('youtube', 'old', manifest, 500);
    assert.deepEqual(newManifests(root, 'out/batches', 'youtube', 1000 * 1000).map((path) => path.split('/').at(-2)), ['new']);
    assert.deepEqual(newManifests(root, 'missing', 'youtube', 0), []);
  });
});

describe('fetch-skills.sh', () => {
  it('extracts only the named skills from the pinned archive', () => {
    const dir = mkdtempSync(join(tmpdir(), 'social-fetch-'));
    const source = join(dir, 'src/ai-skills-v1');
    for (const skill of ['social-review', 'other']) {
      mkdirSync(join(source, '.rulesync/skills', skill, 'scripts'), { recursive: true });
      writeFileSync(join(source, '.rulesync/skills', skill, 'SKILL.md'), `# ${skill}\n`);
    }
    const archive = join(dir, 'archive/owner/repo/tar.gz');
    mkdirSync(archive, { recursive: true });
    assert.equal(spawnSync('tar', ['-czf', join(archive, 'v1'), '-C', join(dir, 'src'), 'ai-skills-v1']).status, 0);
    const env = { ...process.env, SKILLS_REPOSITORY: 'owner/repo', SKILLS_REF: 'v1', SKILLS: 'social-review', SKILLS_TARGET: join(dir, 'out'), SKILLS_BASE_URL: `file://${join(dir, 'archive')}`, GITHUB_OUTPUT: join(dir, 'output') };
    const ok = spawnSync('bash', [join(here, 'fetch-skills.sh')], { env, encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(readFileSync(join(dir, 'out/social-review/SKILL.md'), 'utf8'), '# social-review\n');
    assert.match(readFileSync(join(dir, 'output'), 'utf8'), /^skills-dir=.*\/out$/m);
    const missing = spawnSync('bash', [join(here, 'fetch-skills.sh')], { env: { ...env, SKILLS: 'youtube-publish' }, encoding: 'utf8' });
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /Skill 'youtube-publish' was not found/);
    const branch = spawnSync('bash', [join(here, 'fetch-skills.sh')], { env: { ...env, SKILLS_REF: 'feat/x' }, encoding: 'utf8' });
    assert.equal(branch.status, 1);
    assert.match(branch.stdout, /Invalid skills-ref/);
  });
});

describe('saveState', () => {
  const dir = mkdtempSync(join(tmpdir(), 'social-save-'));
  const approved = manifestOf({ approval: { status: 'approved', by: 'ana', revision: 1 } });
  const files = (name, ours, before = approved) => {
    const folder = join(dir, name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'manifest.json'), JSON.stringify(ours));
    writeFileSync(join(folder, 'before.json'), JSON.stringify(before));
    return { manifest: join(folder, 'manifest.json'), before: join(folder, 'before.json'), folder };
  };
  const runner = () => {
    const calls = [];
    return { calls, run: (args) => { calls.push(args); return { code: 0, stdout: `BODY ${readFileSync(args[2], 'utf8').length}`, stderr: '' }; } };
  };
  const ctx = (paths) => ({ ...ctxFor({ issue: '7', 'skills-dir': '/skills', ...paths }), cwd: dir });

  it('merges this run into the body a concurrent run wrote', async () => {
    const ours = { ...approved, state: { a: { status: 'published', remote_id: '1' } } };
    const live = { ...approved, state: { b: { status: 'failed', error: 'x' } } };
    const paths = files('merge', ours);
    const api = fakeApi([['GET', /\/issues\/7$/, { body: bodyOf(live) }], ['PATCH', /\/issues\/7$/, {}]]);
    const { run, calls } = runner();
    assert.deepEqual(await saveState(ctx(paths), api, silent, { run }), { saved: 'true', reason: '' });
    const merged = JSON.parse(readFileSync(join(paths.folder, 'merged.json'), 'utf8'));
    assert.deepEqual(Object.keys(merged.state).sort(), ['a', 'b']);
    assert.deepEqual(calls[0].slice(1), ['issue-body', join(paths.folder, 'merged.json')]);
    assert.deepEqual(calls[1].slice(1, 3), ['readme', join(paths.folder, 'merged.json')]);
    assert.match(api.calls.find((call) => call.method === 'PATCH').body.body, /^BODY \d+$/);
  });

  it('saves the state even when the run folder README cannot be refreshed', async () => {
    const ours = { ...approved, state: { a: { status: 'published', remote_id: '1' } } };
    const api = fakeApi([['GET', /\/issues\/7$/, { body: bodyOf(approved) }], ['PATCH', /\/issues\/7$/, {}]]);
    const warnings = [];
    const log = { ...silent, warning: (message) => warnings.push(message) };
    const run = (args) => (args[1] === 'readme' ? { code: 1, stdout: '', stderr: 'drive down' } : { code: 0, stdout: 'BODY', stderr: '' });
    assert.deepEqual(await saveState(ctx(files('readme-fail', ours)), api, log, { run }), { saved: 'true', reason: '' });
    assert.match(warnings.join('\n'), /README of #7 was not refreshed: drive down/);
  });

  it('writes nothing when an adjust moved the batch to another revision', async () => {
    const ours = { ...approved, state: { a: { status: 'published', remote_id: '1' } } };
    const live = { ...approved, approval: { status: 'pending' }, review: { issue_number: 7, revision: 2 } };
    const api = fakeApi([['GET', /\/issues\/7$/, { body: bodyOf(live) }]]);
    const result = await saveState(ctx(files('conflict', ours)), api, silent, { run: runner().run });
    assert.equal(result.saved, 'conflict');
    assert.match(result.reason, /revision 2/);
    assert.equal(api.calls.some((call) => call.method === 'PATCH'), false);
  });

  it('writes nothing while the header and marker disagree', async () => {
    const api = fakeApi([['GET', /\/issues\/7$/, { body: `${header('instagram', approved.batch_id, 2)}\n${marker(approved)}` }]]);
    assert.equal((await saveState(ctx(files('midway', approved)), api, silent, { run: runner().run })).saved, 'conflict');
  });

  it('skips a batch that was never restored and an unchanged state', async () => {
    assert.equal((await saveState(ctx({ manifest: join(dir, 'none.json') }), fakeApi([]), silent)).saved, 'skipped');
    const api = fakeApi([['GET', /\/issues\/7$/, { body: bodyOf(approved) }]]);
    assert.equal((await saveState(ctx(files('same', approved)), api, silent, { run: runner().run })).saved, 'unchanged');
    assert.equal(api.calls.length, 1);
  });

  it('fails when the body cannot be rendered', async () => {
    const ours = { ...approved, state: { a: { status: 'published' } } };
    const api = fakeApi([['GET', /\/issues\/7$/, { body: bodyOf(approved) }]]);
    const run = () => ({ code: 1, stdout: '', stderr: 'issue body has 70000 characters' });
    await assert.rejects(saveState(ctx(files('big', ours)), api, silent, { run }), /70000 characters/);
  });
});

describe('report after a save conflict', () => {
  it('leaves this run\'s results as a note and does not close', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'social-note-'));
    const manifest = join(dir, 'm.json');
    writeFileSync(manifest, JSON.stringify(manifestOf({ state: { a: { status: 'published', remote_id: '9' }, b: { status: 'published' } } })));
    const api = fakeApi([['POST', /\/issues\/7\/comments$/, {}], ['PATCH', /\/issues\/7$/, {}]]);
    const result = await report(ctxFor({ issue: '7', manifest, 'save-outcome': 'conflict', 'save-reason': 'the batch moved to revision 2' }), api, silent);
    assert.deepEqual(result, { complete: 'false', commented: 'true' });
    const body = api.calls[0].body.body;
    assert.match(body, /State not saved: the batch changed/);
    assert.match(body, /because the batch moved to revision 2/);
    assert.match(body, /\| `a` \| photo \| published/);
    assert.doesNotMatch(body, /this issue is closed/);
    assert.equal(api.calls.some((call) => call.method === 'PATCH'), false);
  });
});

describe('Slack notifications', () => {
  const dir = mkdtempSync(join(tmpdir(), 'social-slack-'));
  const write = (name, value) => {
    const path = join(dir, name);
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
    return path;
  };
  const slackEnv = { SLACK_BOT_TOKEN: 'xoxb-test-token' };
  const posts = (slack) => slack.calls.filter((call) => call.method === 'chat.postMessage');
  const routes = [['POST', /\/issues\/7\/comments$/, {}], ['PATCH', /\/issues\/7$/, {}]];
  const x = manifestOf({ platform: 'x', batch_id: '2026-11-30-x', items: [{ id: 'a', type: 'post', date: '2026-11-30', caption: 'Hello', publish_at: null }, { id: 'b', type: 'post', date: '2026-12-02', publish_at: null }], approval: { status: 'approved', by: 'ana', revision: 1 } });

  it('sends nothing without the token, whatever the channels', async () => {
    const slack = fakeSlack();
    const manifest = write('off.json', { ...x, state: { a: { status: 'published', url: 'https://x.com/i/1' } } });
    await report(ctxFor({ issue: '7', manifest, before: write('off-before.json', x), 'slack-published-channel': 'C1', 'slack-approval-channel': 'C2', 'run-mode': 'approve' }), fakeApi(routes), silent, { fetch: slack.fetch });
    assert.equal(slack.calls.length, 0);
    const result = await notifyReview(ctxFor({ issue: '7', 'slack-approval-channel': 'C2' }), fakeApi([]), silent, { fetch: slack.fetch });
    assert.deepEqual(result, { notified: '[]' });
    assert.equal(slack.calls.length, 0);
  });

  it('tells the published channel about items that went live or failed', async () => {
    const slack = fakeSlack();
    const manifest = write('pub.json', { ...x, state: { a: { status: 'published', url: 'https://x.com/i/1', at: '2026-11-30T12:00:00Z' }, b: { status: 'failed', error: 'HTTP 403' } } });
    await report(ctxFor({ issue: '7', manifest, before: write('pub-before.json', x), outcome: 'failure', 'slack-published-channel': 'C1' }, slackEnv), fakeApi(routes), silent, { fetch: slack.fetch });
    assert.deepEqual(posts(slack).map((call) => call.body.channel), ['C1', 'C1']);
    assert.match(posts(slack)[0].body.text, /^\*X: published\* `a`.*\n.*<https:\/\/x\.com\/i\/1\|open post>$/s);
    assert.match(posts(slack)[1].body.text, /^\*X: publishing failed\* `b`/);
  });

  it('reports a run failure no item records, and only warns when Slack fails', async () => {
    const slack = fakeSlack();
    const manifest = write('runfail.json', x);
    await report(ctxFor({ issue: '7', manifest, before: manifest, outcome: 'failure', log: write('runfail.log', 'X OAuth 401\n'), 'slack-published-channel': 'C1' }, slackEnv), fakeApi(routes), silent, { fetch: slack.fetch });
    assert.match(posts(slack)[0].body.text, /^\*X: publishing run failed\* for .*\n> X OAuth 401/);
    const warnings = [];
    const broken = fakeSlack({ 'chat.postMessage': { ok: false, error: 'channel_not_found' } });
    const result = await report(ctxFor({ issue: '7', manifest, before: manifest, outcome: 'failure', 'slack-published-channel': 'C9' }, slackEnv), fakeApi(routes), { ...silent, warning: (message) => warnings.push(message) }, { fetch: broken.fetch });
    assert.equal(result.commented, 'true');
    assert.match(warnings[0], /Slack published notification failed: Slack chat\.postMessage failed: channel_not_found/);
  });

  it('marks the review message of the approved revision', async () => {
    const slack = fakeSlack();
    const api = fakeApi([...routes, ['GET', /\/issues\/7\/comments$/, [{ body: '<!-- social-content:slack-review channel=C2 ts=5.5 revision=1 -->' }]]]);
    const manifest = write('approved.json', x);
    await report(ctxFor({ issue: '7', manifest, before: manifest, mode: 'approved', publishing: 'manual', 'run-mode': 'approve', 'slack-approval-channel': 'C2' }, slackEnv), api, silent, { fetch: slack.fetch });
    const update = slack.calls.find((call) => call.method === 'chat.update');
    assert.equal(update.body.channel, 'C2');
    assert.equal(update.body.ts, '5.5');
    assert.match(update.body.text, /^\*Approved\* by ana \(revision 1\)\./);
    assert.match(posted(api)[0].body.body, /X is published by hand: each scheduled run sends the items whose time has come to the Slack manual channel/);
  });

  const reviewBatch = () => {
    const cwd = mkdtempSync(join(tmpdir(), 'social-review-'));
    const batch = join(cwd, 'social', 'batches', 'instagram', '2026-11-30-instagram');
    mkdirSync(join(batch, 'media'), { recursive: true });
    writeFileSync(join(batch, 'media', 'a.jpg'), 'jpeg');
    writeFileSync(join(batch, 'media', 'b.mp4'), 'video-bytes-over-the-cap');
    writeFileSync(join(batch, 'media', 'c.mp4'), 'mp4');
    const manifest = manifestOf({ items: [
      { id: 'a', type: 'photo', date: '2026-11-30', caption: 'Hi', media: [{ path: 'media/a.jpg', kind: 'image' }] },
      { id: 'b', type: 'reel', date: '2026-12-02', media: [{ path: 'media/b.mp4', kind: 'video' }], drive: { folder_url: 'https://drive.google.com/drive/folders/B' } },
      { id: 'c', type: 'reel', date: '2026-12-03', media: [{ path: 'media/c.mp4', kind: 'video' }, { path: 'media/missing.mp4', kind: 'video' }] }
    ] });
    const api = fakeApi([['GET', /\/issues\/7$/, { number: 7, html_url: 'https://github.com/octo/app/issues/7', body: bodyOf(manifest) }], ['POST', /\/issues\/7\/comments$/, {}]]);
    // 20 bytes: a.jpg and c.mp4 fit, b.mp4 does not.
    const ctx = ctxFor({ issues: '[7] []', 'slack-approval-channel': 'C2', 'slack-media-max-mb': String(20 / 1024 / 1024) }, { ...slackEnv, GITHUB_WORKSPACE: cwd });
    return { api, ctx };
  };

  it('posts one review message per issue with its images and videos in the message and records it on the issue', async () => {
    const { api, ctx } = reviewBatch();
    const slack = fakeSlack();
    const result = await notifyReview(ctx, api, silent, { fetch: slack.fetch });
    assert.deepEqual(result, { notified: '[7]' });
    assert.match(posts(slack)[0].body.text, /^\*Instagram batch ready for review\*/);
    assert.match(posts(slack)[0].body.text, /Too large for Slack, open on Drive: `b` <https:\/\/drive\.google\.com\/drive\/folders\/B\|Drive>/);
    const uploads = slack.calls.filter((call) => call.method === 'files.getUploadURLExternal').map((call) => call.body.filename);
    assert.deepEqual(uploads, ['a--a.jpg', 'c--c.mp4']);
    // Private uploads (no channel, no thread), then attached to the posted message itself.
    assert.ok(slack.calls.filter((call) => call.method === 'files.completeUploadExternal').every((call) => call.body.channel_id === undefined && call.body.thread_ts === undefined));
    const update = slack.calls.find((call) => call.method === 'chat.update');
    assert.deepEqual({ channel: update.body.channel, ts: update.body.ts, files: update.body.file_ids }, { channel: 'C2', ts: '100.1', files: ['F2', 'F5'] });
    assert.equal(update.body.text, posts(slack)[0].body.text);
    assert.match(posted(api)[0].body.body, /<!-- social-content:slack-review channel=C2 ts=100\.1 revision=1 files=F2,F5 large=b -->/);
  });

  it('puts the files in the thread when they cannot be attached to the message', async () => {
    const { api, ctx } = reviewBatch();
    const slack = fakeSlack({ 'chat.update': { ok: false, error: 'invalid_arguments' } });
    const warnings = [];
    await notifyReview(ctx, api, { ...silent, warning: (message) => warnings.push(message) }, { fetch: slack.fetch });
    const shared = slack.calls.filter((call) => call.method === 'files.completeUploadExternal' && call.body.channel_id === 'C2');
    assert.deepEqual(shared.map((call) => call.body.thread_ts), ['100.1', '100.1']);
    assert.match(warnings[0], /could not attach the files to the message \(Slack chat\.update failed: invalid_arguments\)/);
    // The private copies are deleted instead of being left orphaned.
    assert.deepEqual(slack.calls.filter((call) => call.method === 'files.delete').map((call) => call.body.file), ['F2', 'F5']);
    assert.match(posted(api)[0].body.body, /ts=100\.1 revision=1 large=b -->/);
  });

  it('keeps the attached files and the large-file note when the approval marks the message', async () => {
    const slack = fakeSlack();
    const marker = '<!-- social-content:slack-review channel=C2 ts=5.5 revision=1 files=F1,F2 large=b -->';
    const api = fakeApi([...routes, ['GET', /\/issues\/7\/comments$/, [{ body: marker }]]]);
    const manifest = write('approved-media.json', x);
    await report(ctxFor({ issue: '7', manifest, before: manifest, mode: 'approved', 'run-mode': 'approve', 'slack-approval-channel': 'C2' }, slackEnv), api, silent, { fetch: slack.fetch });
    const update = slack.calls.find((call) => call.method === 'chat.update');
    assert.deepEqual(update.body.file_ids, ['F1', 'F2']);
    assert.match(update.body.text, /Too large for Slack, open on Drive: `b`/);
    const retry = fakeSlack({ 'chat.update': { ok: false, error: 'cant_update_message' } });
    const warnings = [];
    await report(ctxFor({ issue: '7', manifest, before: manifest, mode: 'approved', 'run-mode': 'approve', 'slack-approval-channel': 'C2' }, slackEnv), api, { ...silent, warning: (message) => warnings.push(message) }, { fetch: retry.fetch });
    assert.deepEqual(retry.calls.filter((call) => call.method === 'chat.update').map((call) => call.body.file_ids), [['F1', 'F2'], undefined]);
  });

  it('shows the published item media in the published message and marks an extra or repeated publication', async () => {
    const work = mkdtempSync(join(tmpdir(), 'social-pubmedia-'));
    mkdirSync(join(work, 'media'));
    writeFileSync(join(work, 'media', 'a.jpg'), 'jpeg');
    const withMedia = { ...x, items: [{ ...x.items[0], media: [{ path: 'media/a.jpg', kind: 'image' }] }, x.items[1]] };
    const before = join(work, 'before.json');
    writeFileSync(before, JSON.stringify(withMedia));
    const manifest = join(work, 'manifest.json');
    writeFileSync(manifest, JSON.stringify({ ...withMedia, state: { a: { status: 'published', url: 'https://x.com/i/1', at: '2026-12-08T12:00:00Z' } } }));
    let slack = fakeSlack();
    await report(ctxFor({ issue: '7', manifest, before, 'run-mode': 'item', item: 'a', 'slack-published-channel': 'C1' }, slackEnv), fakeApi(routes), silent, { fetch: slack.fetch });
    assert.match(posts(slack)[0].body.text, /^\*X: published now \(extra, outside its date\)\* `a`/);
    assert.deepEqual(slack.calls.find((call) => call.method === 'chat.update').body.file_ids, ['F2']);

    writeFileSync(before, JSON.stringify({ ...withMedia, state: { a: { status: 'published', url: 'https://x.com/i/1' } } }));
    writeFileSync(manifest, JSON.stringify({ ...withMedia, state: { a: { status: 'published', url: 'https://x.com/i/1', history: [{ post_id: '2', url: 'https://x.com/i/2', published_at: '2026-12-08T13:00:00Z', trigger: 'repeat' }] } } }));
    slack = fakeSlack();
    await report(ctxFor({ issue: '7', manifest, before, 'run-mode': 'item', item: 'a', repeat: 'true', 'slack-published-channel': 'C1' }, slackEnv), fakeApi(routes), silent, { fetch: slack.fetch });
    assert.equal(posts(slack).length, 1);
    assert.match(posts(slack)[0].body.text, /^\*X: published again \(repeat\)\* `a` \(post\) at 2026-12-08T13:00:00Z\n.*<https:\/\/x\.com\/i\/2\|open new post> \| <https:\/\/x\.com\/i\/1\|original post>$/s);

    // A repetition only the publisher log reports still reaches the channel.
    writeFileSync(manifest, JSON.stringify({ ...withMedia, state: { a: { status: 'published', url: 'https://x.com/i/1' } } }));
    slack = fakeSlack();
    await report(ctxFor({ issue: '7', manifest, before, log: write('rep.log', 'repeat: a https://x.com/i/3\n'), 'run-mode': 'item', item: 'a', repeat: 'true', 'slack-published-channel': 'C1' }, slackEnv), fakeApi(routes), silent, { fetch: slack.fetch });
    assert.match(posts(slack)[0].body.text, /<https:\/\/x\.com\/i\/3\|open new post>/);
  });

  it('asks for a new X authorization when the rotated refresh token was not saved', async () => {
    const slack = fakeSlack();
    const api = fakeApi(routes);
    const manifest = write('xrot.json', x);
    await report(ctxFor({ issue: '7', manifest, before: manifest, outcome: 'failure', 'secret-outcome': 'failure', 'slack-published-channel': 'C1' }, slackEnv), api, silent, { fetch: slack.fetch });
    assert.match(posted(api)[0].body.body, /### X needs a new authorization\n\nThe publisher refreshed the OAuth token.*`X_REFRESH_TOKEN` could not be saved/s);
    assert.ok(posts(slack).some((call) => /^\*X: re-authorization needed\*/.test(call.body.text)));
  });

  it('warns about a Threads token that was refreshed but not saved, and reminds before it expires', async () => {
    const threads = manifestOf({ platform: 'threads', batch_id: '2026-11-30-threads' });
    const manifest = write('th.json', threads);
    const warnings = [];
    let slack = fakeSlack();
    await report(ctxFor({ issue: '7', manifest, before: manifest, 'threads-token-saved': 'failed', 'threads-token-days-left': '5', 'slack-published-channel': 'C1' }, slackEnv), fakeApi(routes), { ...silent, warning: (message) => warnings.push(message) }, { fetch: slack.fetch });
    assert.deepEqual(posts(slack).map((call) => call.body.text.split('*')[1]), ['Threads: token not saved', 'Threads: token expires in about 5 days']);
    assert.equal(warnings.length, 2);
    slack = fakeSlack();
    await report(ctxFor({ issue: '7', manifest, before: manifest, 'threads-token-saved': 'true', 'threads-token-days-left': '5', 'slack-published-channel': 'C1' }, slackEnv), fakeApi(routes), silent, { fetch: slack.fetch });
    await report(ctxFor({ issue: '7', manifest, before: manifest, 'threads-token-saved': 'false', 'threads-token-days-left': '20', 'slack-published-channel': 'C1' }, slackEnv), fakeApi(routes), silent, { fetch: slack.fetch });
    assert.equal(slack.calls.length, 0);
  });

  it('parses issue lists in any form', () => {
    assert.deepEqual(issueList('[7,9] [] #12 7'), [7, 9, 12]);
  });
});

describe('notifyFailure', () => {
  const context = (values = {}) => Object.entries({
    'job-status': 'failure', 'timeout-minutes': '90', settings: 'success', 'app-token': 'skipped', prompt: 'success', setup: 'success',
    agent: 'failure', 'agent-failure': 'timeout', scripts: 'success', open: 'failure', 'open-failures': '[{"code":"no-batch"}]', week: '', ...values
  }).map(([name, value]) => `${name}=${value}`).join('\n');
  const ctx = (values, extra = {}, env = { SLACK_BOT_TOKEN: 'xoxb-test-token' }) => ctxFor({ platform: 'youtube', 'slack-approval-channel': 'C2', 'failure-context': context(values), ...extra }, env);

  it('posts the platform, the week, the reasons, and the run link', async () => {
    const slack = fakeSlack();
    assert.deepEqual(await notifyFailure(ctx({}, { start: '2027-01-04' }), silent, { fetch: slack.fetch }), { notified: 'true' });
    assert.equal(slack.calls.length, 1);
    assert.equal(slack.calls[0].body.channel, 'C2');
    assert.equal(slack.calls[0].body.text, [
      '*YouTube: content generation failed* for the week of 2027-01-04.',
      '• The agent stopped at its time limit (90 minutes).',
      '• No batch was written, so no review issue was opened.',
      '<https://github.com/octo/app/actions/runs/99|Workflow run>'
    ].join('\n'));
  });

  it('prefers the week of the batch and says when no date is known', async () => {
    const slack = fakeSlack();
    await notifyFailure(ctx({ week: '2027-01-05 to 2027-01-08' }, { start: '2027-01-04' }), silent, { fetch: slack.fetch });
    await notifyFailure(ctx({ week: '<!here>' }, { start: '<!channel>' }), silent, { fetch: slack.fetch });
    assert.match(slack.calls[0].body.text, /for the week of 2027-01-05 to 2027-01-08\.\n/);
    assert.match(slack.calls[1].body.text, /failed\* for the next week \(no start date set\)\.\n/);
    assert.doesNotMatch(slack.calls[1].body.text, /<!/);
  });

  it('does not call a green job without a review issue a failure', async () => {
    const slack = fakeSlack();
    await notifyFailure(ctx({ 'job-status': 'success', agent: 'success', open: 'success', reviewed: 'false' }), silent, { fetch: slack.fetch });
    assert.match(slack.calls[0].body.text, /^\*YouTube: no review issue opened\* .*\n• The agent finished without a new batch/);
  });

  it('sends nothing without the token or the channel, or for a run a person cancelled', async () => {
    const slack = fakeSlack();
    for (const off of [ctx({}, {}, {}), ctx({}, { 'slack-approval-channel': '' }), ctx({ 'job-status': 'cancelled' })]) {
      assert.deepEqual(await notifyFailure(off, silent, { fetch: slack.fetch }), { notified: 'false' });
    }
    assert.equal(slack.calls.length, 0);
  });

  it('only warns when Slack fails', async () => {
    const warnings = [];
    const slack = fakeSlack({ 'chat.postMessage': { ok: false, error: 'not_in_channel' } });
    const env = { SOCIAL_COMMAND: 'notify-failure', SOCIAL_PLATFORM: 'x', SOCIAL_SLACK_APPROVAL_CHANNEL: 'C2', SOCIAL_FAILURE_CONTEXT: context(), SLACK_BOT_TOKEN: 'xoxb-test-token' };
    assert.deepEqual(await main(env, null, { fetch: slack.fetch }), { notified: 'false' });
    assert.deepEqual(await notifyFailure(ctx(), { ...silent, warning: (message) => warnings.push(message) }, { fetch: slack.fetch }), { notified: 'false' });
    assert.deepEqual(warnings, ['Slack failure notice failed: Slack chat.postMessage failed: not_in_channel']);
  });
});

describe('manual hand-over', () => {
  // The publisher (manual mode) already wrote the packages and recorded the items as `manual`.
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), 'social-manual-'));
    mkdirSync(join(dir, 'media'));
    mkdirSync(join(dir, 'manual'));
    writeFileSync(join(dir, 'media', 'a.jpg'), 'jpeg');
    const pkg = (id, media) => ({ schema: 'social-manual-package/v1', platform: 'x', item_id: id, type: 'post', date: '2026-12-01', publish_at: null, text: `Text ${id}`, reply: id === 'a' ? 'Link: https://example.com/?utm_source=x' : null, link: 'https://example.com/?utm_source=x', link_placement: 'reply', media, thumbnail: null, ai_label: false, review_issue: null });
    writeFileSync(join(dir, 'manual', 'a.json'), JSON.stringify(pkg('a', [{ path: 'media/a.jpg', file: join(dir, 'media', 'a.jpg'), kind: 'image' }])));
    writeFileSync(join(dir, 'manual', 'b.json'), JSON.stringify(pkg('b', [])));
    const items = [{ id: 'a', type: 'post' }, { id: 'b', type: 'post' }, { id: 'c', type: 'post' }];
    const before = manifestOf({ platform: 'x', items, state: { c: { status: 'manual', extra: { package: 'manual/c.json' } } } });
    const after = { ...before, state: { ...before.state, a: { status: 'manual', extra: { package: 'manual/a.json' } }, b: { status: 'manual', extra: { package: 'manual/b.json' } } } };
    const path = join(dir, 'manifest.json');
    writeFileSync(path, JSON.stringify(after));
    const beforePath = join(dir, 'before.json');
    writeFileSync(beforePath, JSON.stringify(before));
    return { path, beforePath };
  };
  const slackEnv = { SLACK_BOT_TOKEN: 'xoxb-test-token' };

  it('sends each newly handed-out package with its media to the manual channel', async () => {
    const { path, beforePath } = setup();
    const slack = fakeSlack();
    await deliverManual(ctxFor({ issue: '7', manifest: path, before: beforePath, 'slack-manual-channel': 'C3' }, slackEnv), silent, { fetch: slack.fetch });
    const messages = slack.calls.filter((call) => call.method === 'chat.postMessage');
    assert.deepEqual(messages.map((call) => call.body.channel), ['C3', 'C3']);
    assert.match(messages[0].body.text, /Text to paste:\n```Text a```\nThen reply to your own post with:\n```Link: https:\/\/example\.com\/\?utm_source=x```/);
    assert.equal(slack.calls.find((call) => call.method === 'files.getUploadURLExternal').body.filename, 'a--a.jpg');
    const state = JSON.parse(readFileSync(path, 'utf8')).state;
    assert.equal(state.a.status, 'manual');
    assert.deepEqual(state.a.extra, { package: 'manual/a.json', slack_channel: 'C3', slack_ts: '100.1' });
    assert.equal(state.c.extra.slack_ts, undefined);
  });

  it('hands a repeated item out again and records the delivery in its history entry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'social-manual-repeat-'));
    mkdirSync(join(dir, 'manual'));
    writeFileSync(join(dir, 'manual', 'a-2.json'), JSON.stringify({ schema: 'social-manual-package/v1', platform: 'x', item_id: 'a', type: 'post', date: '2026-12-01', text: 'Again', media: [] }));
    const before = manifestOf({ platform: 'x', items: [{ id: 'a', type: 'post' }], state: { a: { status: 'manual', extra: { package: 'manual/a.json', slack_ts: '1.1' } } } });
    const after = { ...before, state: { a: { ...before.state.a, history: [{ trigger: 'repeat', extra: { package: 'manual/a-2.json' } }] } } };
    const path = join(dir, 'manifest.json');
    writeFileSync(path, JSON.stringify(after));
    writeFileSync(join(dir, 'before.json'), JSON.stringify(before));
    const slack = fakeSlack();
    await deliverManual(ctxFor({ issue: '7', manifest: path, before: join(dir, 'before.json'), 'slack-manual-channel': 'C3', item: 'a', repeat: 'true' }, slackEnv), silent, { fetch: slack.fetch });
    assert.match(slack.calls[0].body.text, /^\*X: time to post again \(repeat, a new post\)\* `a`/);
    const state = JSON.parse(readFileSync(path, 'utf8')).state.a;
    assert.equal(state.extra.slack_ts, '1.1');
    assert.deepEqual(state.history[0].extra, { package: 'manual/a-2.json', slack_channel: 'C3', slack_ts: '100.1' });
  });

  it('marks an item handed out now by an item run as extra', async () => {
    const { path, beforePath } = setup();
    const slack = fakeSlack();
    await deliverManual(ctxFor({ issue: '7', manifest: path, before: beforePath, 'slack-manual-channel': 'C3', item: 'a' }, slackEnv), silent, { fetch: slack.fetch });
    const messages = slack.calls.filter((call) => call.method === 'chat.postMessage');
    assert.match(messages[0].body.text, /^\*X: time to post now \(extra, outside its date\)\* `a`/);
    assert.match(messages[1].body.text, /^\*X: time to post\* `b`/);
  });

  it('gives an undelivered package and the later ones their previous state back', async () => {
    const { path, beforePath } = setup();
    const slack = fakeSlack({ 'files.getUploadURLExternal': { ok: false, error: 'missing_scope' } });
    await assert.rejects(deliverManual(ctxFor({ issue: '7', manifest: path, before: beforePath, 'slack-manual-channel': 'C3' }, slackEnv), silent, { fetch: slack.fetch }), /a was not delivered to Slack.*missing_scope/);
    const state = JSON.parse(readFileSync(path, 'utf8')).state;
    assert.deepEqual(Object.keys(state).sort(), ['c']);
    const { path: second, beforePath: secondBefore } = setup();
    await assert.rejects(deliverManual(ctxFor({ issue: '7', manifest: second, before: secondBefore }), silent, {}), /needs the SLACK_BOT_TOKEN secret/);
  });
});

describe('live check', () => {
  const now = Date.parse('2026-12-02T15:00:00Z');
  const write = (manifest) => {
    const path = join(mkdtempSync(join(tmpdir(), 'social-live-')), 'manifest.json');
    writeFileSync(path, JSON.stringify(manifest));
    return path;
  };
  const respond = (handler) => {
    const calls = [];
    return { calls, fetch: async (url, options = {}) => { calls.push({ url: String(url), authorization: options.headers?.authorization }); return handler(String(url)); } };
  };

  it('publishes a YouTube item the public oEmbed sees and flags one still private an hour later', async () => {
    const path = write(manifestOf({ platform: 'youtube', items: [{ id: 'live', publish_at: '2026-12-02T11:00:00-03:00' }, { id: 'late', publish_at: '2026-12-02T10:00:00-03:00' }, { id: 'fresh', publish_at: '2026-12-02T11:30:00-03:00' }], state: {
      live: { status: 'scheduled', remote_id: 'v1', url: 'https://youtu.be/v1', publish_at: '2026-12-02T11:00:00-03:00' },
      late: { status: 'scheduled', remote_id: 'v2', publish_at: '2026-12-02T10:00:00-03:00' },
      fresh: { status: 'scheduled', remote_id: 'v3', publish_at: '2026-12-02T11:30:00-03:00' }
    } }));
    const http = respond((url) => new Response('{}', { status: url.includes('v1') ? 200 : 401 }));
    await confirm(ctxFor({ manifest: path }), silent, { fetch: http.fetch, now, env: {} });
    const state = JSON.parse(readFileSync(path, 'utf8')).state;
    assert.equal(state.live.status, 'published');
    assert.equal(state.live.url, 'https://youtu.be/v1');
    assert.equal(state.live.extra.live_confirmed_at, '2026-12-02T15:00:00.000Z');
    assert.equal(state.late.status, 'scheduled');
    assert.equal(state.late.extra.live_alert_at, '2026-12-02T15:00:00.000Z');
    assert.equal(state.fresh.extra, undefined);
    assert.ok(http.calls.every((call) => call.url.startsWith('https://www.youtube.com/oembed?format=json&url=') && !call.authorization));
  });

  it('reads Facebook is_published or published with the Page token and skips without one', async () => {
    const manifest = manifestOf({ platform: 'facebook', items: [{ id: 'post', type: 'photo', publish_at: '2026-12-02T11:00:00-03:00' }, { id: 'reel', type: 'reel', publish_at: '2026-12-02T11:00:00-03:00' }], state: {
      post: { status: 'scheduled', remote_id: '1_2', publish_at: '2026-12-02T11:00:00-03:00' },
      reel: { status: 'scheduled', remote_id: '3', publish_at: '2026-12-02T11:00:00-03:00' }
    } });
    const path = write(manifest);
    const http = respond((url) => new Response(JSON.stringify(url.includes('/1_2?') ? { is_published: true, permalink_url: 'https://www.facebook.com/p/1' } : { published: false }), { status: 200 }));
    await confirm(ctxFor({ manifest: path }), silent, { fetch: http.fetch, now, env: { FACEBOOK_PAGE_ACCESS_TOKEN: 'page-token' } });
    assert.deepEqual(http.calls.map((call) => call.url), ['https://graph.facebook.com/v24.0/1_2?fields=is_published,permalink_url', 'https://graph.facebook.com/v24.0/3?fields=published,permalink_url']);
    assert.ok(http.calls.every((call) => call.authorization === 'Bearer page-token'));
    const state = JSON.parse(readFileSync(path, 'utf8')).state;
    assert.equal(state.post.status, 'published');
    assert.equal(state.post.url, 'https://www.facebook.com/p/1');
    assert.equal(state.reel.status, 'scheduled');
    const skipped = write(manifest);
    const warnings = [];
    await confirm(ctxFor({ manifest: skipped }), { ...silent, warning: (message) => warnings.push(message) }, { fetch: http.fetch, now, env: {} });
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /FACEBOOK_PAGE_ACCESS_TOKEN is not set/);
  });
});
