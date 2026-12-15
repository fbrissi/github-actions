import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkRequest, mutationFields, parseRules, publish, validateRequests } from './main.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const REPO = 'octo/app';
const HEAD = 'a'.repeat(40);
const values = { repo: REPO, pr: '12', head: HEAD };
const ALLOW = [
  'POST repos/{repo}/pulls/{pr}/reviews commit_id={head}',
  'POST repos/{repo}/issues/{pr}/comments',
  'POST repos/{repo}/pulls/{pr}/comments/{id}/replies',
  'PATCH repos/{repo}/issues/{pr} !state',
  'PUT repos/{repo}/pulls/{pr}/merge sha={head}',
  'POST graphql mutation=resolveReviewThread,addPullRequestReviewThreadReply'
].join('\n');
const rules = parseRules(ALLOW, values);

describe('allow rules', () => {
  it('pins a field, sets it when missing, and refuses a different value', () => {
    const ok = checkRequest({ method: 'POST', path: `repos/${REPO}/pulls/12/reviews`, body: { event: 'COMMENT', body: 'x' } }, rules);
    assert.equal(ok.request.body.commit_id, HEAD);
    const bad = checkRequest({ method: 'POST', path: `repos/${REPO}/pulls/12/reviews`, body: { commit_id: 'b'.repeat(40) } }, rules);
    assert.match(bad.error, /commit_id must be a{40}/);
  });

  it('allows only the listed paths of this pull request, with {id} as a number', () => {
    assert.ok(checkRequest({ method: 'POST', path: `repos/${REPO}/pulls/12/comments/99/replies`, body: { body: 'x' } }, rules).request);
    assert.match(checkRequest({ method: 'POST', path: `repos/${REPO}/issues/13/comments`, body: { body: 'x' } }, rules).error, /not allowed/);
    assert.match(checkRequest({ method: 'POST', path: `repos/other/app/issues/12/comments`, body: {} }, rules).error, /not allowed/);
    assert.match(checkRequest({ method: 'POST', path: `repos/${REPO}/pulls/12/comments/x/replies`, body: {} }, rules).error, /not allowed/);
    assert.match(checkRequest({ method: 'DELETE', path: `repos/${REPO}/issues/12/comments`, body: null }, rules).error, /not allowed/);
    assert.match(checkRequest({ method: 'GET', path: `repos/${REPO}/issues/12`, body: null }, rules).error, /unsupported method/);
    assert.match(checkRequest({ method: 'POST', path: `repos/${REPO}/issues/12/comments?x=1`, body: {} }, rules).error, /invalid path/);
    assert.match(checkRequest({ method: 'POST', path: `repos/${REPO}/issues/12/../13/comments`, body: {} }, rules).error, /invalid path/);
  });

  it('refuses a forbidden field', () => {
    assert.ok(checkRequest({ method: 'PATCH', path: `repos/${REPO}/issues/12`, body: { body: 'x' } }, rules).request);
    assert.match(checkRequest({ method: 'PATCH', path: `repos/${REPO}/issues/12`, body: { state: 'closed' } }, rules).error, /state is not allowed/);
  });

  it('pins the merge to the decided head', () => {
    assert.equal(checkRequest({ method: 'PUT', path: `repos/${REPO}/pulls/12/merge`, body: { merge_method: 'squash' } }, rules).request.body.sha, HEAD);
    assert.match(checkRequest({ method: 'PUT', path: `repos/${REPO}/pulls/12/merge`, body: { sha: 'c'.repeat(40) } }, rules).error, /sha must be/);
  });

  it('refuses a line that needs a value the run does not have', () => {
    assert.throws(() => parseRules('POST repos/{repo}/pulls/{pr}/reviews', { repo: REPO }), /needs \{pr\}/);
    assert.throws(() => parseRules('GET repos/{repo}', values), /Invalid allow line/);
  });
});

describe('GraphQL mutations', () => {
  it('reads the top-level fields of one mutation', () => {
    assert.deepEqual(mutationFields('mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { thread { id } } }'), ['resolveReviewThread']);
    assert.deepEqual(mutationFields('mutation { a: resolveReviewThread(input: {threadId: "x { }"}) { thread { id } } }'), ['resolveReviewThread']);
    assert.equal(mutationFields('query { viewer { login } }'), null);
    assert.equal(mutationFields('mutation { ...f }'), null);
    assert.equal(mutationFields('mutation { resolveReviewThread(input: {}) { clientMutationId } } mutation { deleteRef(input: {}) { clientMutationId } }'), null);
  });

  it('allows only the listed mutations', () => {
    const ok = checkRequest({ method: 'POST', path: 'graphql', body: { query: 'mutation { resolveReviewThread(input: {threadId: "T"}) { thread { id } } }' } }, rules);
    assert.ok(ok.request);
    const mixed = checkRequest({ method: 'POST', path: 'graphql', body: { query: 'mutation { resolveReviewThread(input: {threadId: "T"}) { thread { id } } mergePullRequest(input: {pullRequestId: "P"}) { clientMutationId } }' } }, rules);
    assert.match(mixed.error, /mergePullRequest is not allowed/);
    assert.match(checkRequest({ method: 'POST', path: 'graphql', body: { query: 'query { viewer { login } }' } }, rules).error, /not one mutation/);
  });
});

describe('validation', () => {
  it('refuses everything when one request is not allowed, too many are queued, or a file is not JSON', () => {
    const good = { name: '0001.json', value: { method: 'POST', path: `repos/${REPO}/issues/12/comments`, body: { body: 'x' } } };
    const bad = { name: '0002.json', value: { method: 'POST', path: `repos/${REPO}/issues/1/comments`, body: { body: 'x' } } };
    assert.equal(validateRequests([good, bad], rules).errors.length, 1);
    assert.match(validateRequests([good, good, good], rules, 2).errors[0], /3 requests queued, more than 2/);
    assert.match(validateRequests([{ name: 'x.json', error: 'not valid JSON' }], rules).errors[0], /x\.json: not valid JSON/);
    assert.match(validateRequests([{ name: 'big.json', value: { method: 'POST', path: `repos/${REPO}/issues/12/comments`, body: { body: 'x'.repeat(300 * 1024) } } }], rules).errors[0], /more than 262144/);
  });
});

function fakeApi(head = HEAD) {
  const calls = [];
  return {
    calls,
    async request(method, path, body) {
      calls.push({ method, path, body });
      if (method === 'GET') return { data: { head: { sha: head } } };
      return { data: {} };
    },
    async graphql(query, variables) {
      calls.push({ method: 'GRAPHQL', query, variables });
      return {};
    }
  };
}

describe('publish', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ai-publish-'));
    mkdirSync(join(dir, 'requests'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const env = (extra = {}) => ({ AI_PUBLISH_DIR: dir, GITHUB_REPOSITORY: REPO, AI_PUBLISH_ALLOW: ALLOW, AI_PUBLISH_PR_NUMBER: '12', AI_PUBLISH_HEAD_SHA: HEAD, ...extra });
  const queue = (name, value) => writeFileSync(join(dir, 'requests', name), typeof value === 'string' ? value : JSON.stringify(value));

  it('sends the allowed requests in order, with the pinned fields', async () => {
    queue('0002.json', { method: 'POST', path: `repos/${REPO}/issues/12/comments`, body: { body: 'second' } });
    queue('0001.json', { method: 'POST', path: `repos/${REPO}/pulls/12/reviews`, body: { event: 'COMMENT', body: 'first' } });
    const api = fakeApi();
    const { outputs } = await publish(env(), api);
    assert.equal(outputs.requests, 2);
    assert.deepEqual(api.calls.map((call) => `${call.method} ${call.path}`), [`GET /repos/${REPO}/pulls/12`, `POST /repos/${REPO}/pulls/12/reviews`, `POST /repos/${REPO}/issues/12/comments`]);
    assert.equal(api.calls[1].body.commit_id, HEAD);
  });

  it('writes nothing when a request is refused', async () => {
    queue('0001.json', { method: 'POST', path: `repos/${REPO}/issues/12/comments`, body: { body: 'ok' } });
    queue('0002.json', { method: 'DELETE', path: `repos/${REPO}/git/refs/heads/main` });
    const api = fakeApi();
    await assert.rejects(publish(env(), api), /nothing was published/);
    assert.deepEqual(api.calls, []);
  });

  it('writes nothing when the pull request head moved', async () => {
    queue('0001.json', { method: 'POST', path: `repos/${REPO}/issues/12/comments`, body: { body: 'ok' } });
    const api = fakeApi('b'.repeat(40));
    let pushed = false;
    writeFileSync(join(dir, 'commits.bundle'), '');
    await assert.rejects(publish(env(), api, () => { pushed = true; return {}; }), /moved from a{40}/);
    assert.equal(pushed, false);
    assert.equal(api.calls.filter((call) => call.method !== 'GET').length, 0);
  });

  it('pushes the bundled commits before it sends the requests', async () => {
    queue('0001.json', { method: 'POST', path: `repos/${REPO}/issues/12/comments`, body: { body: 'fixed in abc' } });
    writeFileSync(join(dir, 'commits.bundle'), '');
    const api = fakeApi();
    const order = [];
    const { outputs } = await publish(env({ AI_PUBLISH_PUSH_BRANCH: 'feature/x' }), { ...api, request: async (...args) => { order.push(args[0]); return api.request(...args); } }, () => {
      order.push('push');
      return { 'pushed-sha': 'c'.repeat(40), 'base-merged': 'true' };
    });
    assert.deepEqual(order, ['GET', 'push', 'POST']);
    assert.equal(outputs['pushed-sha'], 'c'.repeat(40));
  });
});

// The shell steps, against a local bare repository standing in for GitHub.
describe('collect, push, prepare, and checkout scripts', () => {
  let root;
  let origin;
  let work;
  const git = (cwd, ...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e' } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = (cwd, file, content) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), content);
    git(cwd, 'add', file);
    git(cwd, 'commit', '-q', '-m', `change ${file}`);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  const script = (name, cwd, env) => spawnSync('bash', [join(here, name)], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: 'x', AI_PUBLISH_URL: origin, RUNNER_TEMP: root, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e', ...env }
  });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ai-publish-git-'));
    origin = join(root, 'origin.git');
    work = join(root, 'work');
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(root, 'clone', '-q', origin, work);
    commit(work, 'README.md', 'hello\n');
    git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/feature/x');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function collect(start, outbox) {
    const stage = join(root, 'stage');
    const result = script('collect.sh', work, { AI_PUBLISH_DIR: stage, AI_PUBLISH_START_SHA: start, AI_PUBLISH_OUTBOX: outbox ?? '', GITHUB_OUTPUT: join(root, 'out') });
    assert.equal(result.status, 0, result.stderr);
    return stage;
  }
  const push = (stage, env = {}) => script('push.sh', root, { AI_PUBLISH_DIR: stage, AI_PUBLISH_RESULT: join(root, 'result'), AI_PUBLISH_PUSH_BRANCH: 'feature/x', ...env });

  it('collects the queued requests and the new commits, and pushes them', () => {
    const start = git(work, 'rev-parse', 'HEAD');
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);
    writeFileSync(join(outbox, '0001.json'), '{}');
    const head = commit(work, 'src/a.txt', 'fix\n');
    const stage = collect(start, outbox);
    assert.deepEqual(readdirSync(join(stage, 'requests')), ['0001.json']);
    assert.match(readFileSync(join(root, 'out'), 'utf8'), /commits=1/);
    const result = push(stage, { AI_PUBLISH_START_SHA: start });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(git(origin, 'rev-parse', 'refs/heads/feature/x'), head);
    assert.match(readFileSync(join(root, 'result'), 'utf8'), new RegExp(`pushed-sha=${head}`));
  });

  it('refuses a branch that moved, a workflow change, and a bundle head that does not match', () => {
    const start = git(work, 'rev-parse', 'HEAD');
    commit(work, '.github/workflows/ci.yml', 'on: push\n');
    let stage = collect(start);
    let result = push(stage, { AI_PUBLISH_START_SHA: start });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /changes to \.github\/workflows are never pushed/);
    assert.equal(git(origin, 'rev-parse', 'refs/heads/feature/x'), start);
    assert.equal(push(stage, { AI_PUBLISH_START_SHA: start, AI_PUBLISH_ALLOW_WORKFLOW_CHANGES: 'true' }).status, 0);

    const moved = git(origin, 'rev-parse', 'refs/heads/feature/x');
    git(work, 'reset', '-q', '--hard', start);
    commit(work, 'src/b.txt', 'b\n');
    stage = collect(start);
    result = push(stage, { AI_PUBLISH_START_SHA: start });
    assert.match(result.stdout, /moved to/);
    assert.equal(git(origin, 'rev-parse', 'refs/heads/feature/x'), moved);

    git(origin, 'update-ref', 'refs/heads/feature/x', start);
    writeFileSync(join(stage, 'head-sha'), 'd'.repeat(40));
    result = push(stage, { AI_PUBLISH_START_SHA: start });
    assert.match(result.stdout, /not the recorded head/);
  });

  it('accepts a workflow file that a base merge brought in and reports the base merge', () => {
    const start = git(work, 'rev-parse', 'HEAD');
    const base = commit(work, '.github/workflows/ci.yml', 'on: push\n');
    git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    git(work, 'checkout', '-q', '-B', 'feature/x', start);
    commit(work, 'src/c.txt', 'c\n');
    git(work, 'merge', '-q', '--no-edit', 'main');
    const stage = collect(start);
    const result = push(stage, { AI_PUBLISH_START_SHA: start, AI_PUBLISH_BASE_SHA: base });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(readFileSync(join(root, 'result'), 'utf8'), /base-merged=true/);
  });

  it('bundles branches and checks them out with origin set up', () => {
    const context = join(root, 'context');
    mkdirSync(context);
    let result = script('bundle.sh', root, { AI_PUBLISH_DIR: context, AI_PUBLISH_REFS: 'feature/x main' });
    assert.equal(result.status, 0, result.stderr);
    const workspace = join(root, 'workspace');
    mkdirSync(workspace);
    writeFileSync(join(workspace, 'stale'), 'x');
    result = script('checkout.sh', workspace, { AI_PUBLISH_DIR: context, GITHUB_WORKSPACE: workspace, AI_PUBLISH_REF: '' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(git(workspace, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature/x');
    assert.equal(git(workspace, 'rev-parse', 'origin/main'), git(origin, 'rev-parse', 'refs/heads/main'));
    assert.equal(readFileSync(join(workspace, 'README.md'), 'utf8'), 'hello\n');
    assert.throws(() => readFileSync(join(workspace, 'stale')));
  });
});
