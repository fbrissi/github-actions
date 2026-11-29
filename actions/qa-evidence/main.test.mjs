import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { MAX_FILES, cleanCaption, collectEvidence, commentBody, envName, parseCaptions, publish, readContext, sniffType } from './main.mjs';

const REPO = 'octo/app';
const silent = { info() {}, warning() {} };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(8)]);

const temp = (prefix) => mkdtempSync(join(tmpdir(), prefix));
function evidenceDir(files = {}) {
  const dir = temp('qa-evidence-src-');
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

function fakeApi({ pr = { body: '' }, issues = {}, linked = [], comment = { body: '<!-- qa-evidence pr=5 -->\nQA\n![Home](https://github.com/user-attachments/assets/1)', user: { login: 'qa-app[bot]' } }, issueComments = {} } = {}) {
  const calls = [];
  const api = {
    calls,
    async request(method, path, body) {
      calls.push({ method, path, body });
      if (method === 'GET' && /\/issues\/comments\/\d+$/.test(path)) return { data: comment };
      if (method === 'GET' && /\/pulls\/\d+$/.test(path)) return { data: pr };
      const issue = /\/issues\/(\d+)$/.exec(path);
      if (method === 'GET' && issue) {
        if (!issues[issue[1]]) throw Object.assign(new Error('Not Found'), { status: 404 });
        return { data: issues[issue[1]] };
      }
      const list = /\/issues\/(\d+)\/comments$/.exec(path);
      if (method === 'GET' && list) return { data: issueComments[list[1]] ?? [] };
      if (['POST', 'PATCH'].includes(method)) return { data: {} };
      throw new Error(`unexpected ${method} ${path}`);
    },
    async paginate(path) {
      return (await api.request('GET', path)).data;
    },
    async graphql() {
      return { repository: { pullRequest: { closingIssuesReferences: { nodes: linked.map((number) => ({ number, repository: { nameWithOwner: REPO } })) } } } };
    }
  };
  return api;
}

const ctxFor = (dir, values = {}) => readContext({
  [envName('dir')]: dir,
  [envName('pr-number')]: '5',
  [envName('head-sha')]: 'abcdef1234567890',
  [envName('result')]: 'approved',
  [envName('check-name')]: 'AI QA',
  ...Object.fromEntries(Object.entries(values).map(([name, value]) => [envName(name), value])),
  GITHUB_REPOSITORY: REPO,
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_RUN_ID: '42',
  RUNNER_TEMP: temp('qa-evidence-runner-')
});

describe('sniffType', () => {
  it('detects formats from their bytes, never their names', () => {
    assert.equal(sniffType(PNG), 'png');
    assert.equal(sniffType(JPEG), 'jpeg');
    assert.equal(sniffType(Buffer.from('GIF89a......')), 'gif');
    assert.equal(sniffType(Buffer.from('RIFF....WEBPVP8 ')), 'webp');
    assert.equal(sniffType(MP4), 'mp4');
    assert.equal(sniffType(Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  '), Buffer.alloc(4)])), 'mov');
    assert.equal(sniffType(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2])), 'webm');
    assert.equal(sniffType(Buffer.from('-----BEGIN PRIVATE KEY-----')), null);
  });
});

describe('captions', () => {
  it('keeps plain text only, on one line', () => {
    assert.doesNotMatch(cleanCaption('a <!-- b --> @c #d [e] `f` *g*\n::error::h'), /[<>@#[\]`*\n]/);
    assert.equal(cleanCaption('Página inicial, desktop'), 'Página inicial, desktop');
    assert.doesNotMatch(cleanCaption('go to https://evil.example/x'), /https:|\//);
    assert.ok(cleanCaption('x'.repeat(500)).length <= 120);
  });

  it('reads one caption per file', () => {
    assert.deepEqual([...parseCaptions('home.png: Home page\nbad line\nmenu.png: <b>Menu</b>\n')], [['home.png', 'Home page'], ['menu.png', 'b Menu b']]);
  });
});

describe('collectEvidence', () => {
  it('copies valid images and videos under generated names, with their captions', () => {
    const dir = evidenceDir({ 'b-mobile.png': PNG, 'a_home.jpg': JPEG, 'clip.mp4': MP4, 'captions.txt': 'b-mobile.png: Mobile menu\n' });
    const out = temp('qa-evidence-out-');
    const { files, skipped } = collectEvidence(dir, out);
    assert.deepEqual(files.map((file) => [file.path.slice(out.length + 1), file.type, file.caption]), [
      ['evidence-1.jpg', 'jpeg', 'Evidence 1'],
      ['evidence-2.png', 'png', 'Mobile menu'],
      ['evidence-3.mp4', 'mp4', 'Evidence 3']
    ]);
    assert.deepEqual(readFileSync(files[1].path), PNG);
    assert.equal(skipped, 0);
  });

  it('skips links, directories, FIFOs, unsafe names, fake images, empty files, and files over the limit', () => {
    const many = Object.fromEntries(Array.from({ length: MAX_FILES + 2 }, (_, i) => [`shot-${String(i).padStart(2, '0')}.png`, PNG]));
    const dir = evidenceDir({ ...many, 'key.png': '-----BEGIN PRIVATE KEY-----', 'empty.png': '', 'odd#name.png': PNG, '<!-- merge-decision redecide -->': PNG });
    mkdirSync(join(dir, 'nested'));
    symlinkSync(join(dir, 'shot-00.png'), join(dir, 'aaa-link.png'));
    execFileSync('mkfifo', [join(dir, 'aab-fifo.png')]);
    const { files, skipped } = collectEvidence(dir, temp('qa-evidence-out-'));
    assert.equal(files.length, MAX_FILES);
    assert.ok(files.every((file) => file.type === 'png'));
    assert.equal(skipped, 9);
  });

  it('ignores a directory that is a link', () => {
    const real = evidenceDir({ 'home.png': PNG });
    const link = join(temp('qa-evidence-link-'), 'dir');
    symlinkSync(real, link);
    assert.deepEqual(collectEvidence(link, temp('qa-evidence-out-')), { files: [], skipped: 1 });
    assert.deepEqual(collectEvidence(join(tmpdir(), 'qa-evidence-missing'), temp('qa-evidence-out-')), { files: [], skipped: 0 });
  });
});

describe('commentBody', () => {
  it('names the commit, the verdict, and the run, captions recordings, and counts skipped entries', () => {
    const body = commentBody(ctxFor('/x', { result: 'changes-required' }), [{ type: 'mp4', caption: 'Flow' }, { type: 'png', caption: 'Home' }], 2);
    assert.match(body, /^<!-- qa-evidence pr=5 -->/);
    assert.match(body, /\*\*AI QA evidence\*\* for `abcdef1` \(changes required\): \[run\]\(https:\/\/github.com\/octo\/app\/actions\/runs\/42\)\./);
    assert.match(body, /- Recording: Flow/);
    assert.doesNotMatch(body, /Home/);
    assert.match(body, /2 saved entries were not attached/);
  });

  it('never echoes a malformed sha or check name markup', () => {
    const body = commentBody(ctxFor('/x', { 'head-sha': '<!-- x -->', 'check-name': '<!-- y --> QA' }), [], 0);
    assert.doesNotMatch(body.split('\n').slice(1).join('\n'), /<!--/);
  });
});

describe('publish', () => {
  it('uploads once with gh, videos without alt text, then copies the comment to the open closing issues', async () => {
    const dir = evidenceDir({ 'home.png': PNG, 'run.mp4': MP4, 'captions.txt': 'home.png: Home\nrun.mp4: Flow\n' });
    const api = fakeApi({ pr: { body: 'Closes #12\n- Fixes #13\nDoes not fix #14' }, linked: [12], issues: { 12: { state: 'open' }, 13: { state: 'closed' } } });
    const runs = [];
    const result = await publish(ctxFor(dir), api, async (args) => {
      runs.push(args);
      return 'https://github.com/octo/app/pull/5#issuecomment-901\n';
    }, silent);
    assert.equal(runs.length, 1);
    const [cmd, sub, pr, , repo, , bodyFile, ...attach] = runs[0];
    assert.deepEqual([cmd, sub, pr, repo], ['pr', 'comment', '5', REPO]);
    assert.ok(!bodyFile.startsWith(dir));
    assert.match(readFileSync(bodyFile, 'utf8'), /- Recording: Flow/);
    assert.equal(attach.length, 4);
    assert.match(attach[1], /evidence-1\.png#Home$/);
    assert.match(attach[3], /evidence-2\.mp4$/);
    const posts = api.calls.filter((call) => call.method === 'POST');
    assert.deepEqual(posts.map((call) => call.path), ['/repos/octo/app/issues/12/comments']);
    assert.match(posts[0].body.body, /user-attachments\/assets\/1[\s\S]*From PR #5\./);
    assert.deepEqual([result.attached, result.issues], [2, [12]]);
  });

  it('updates its earlier comment on an issue instead of adding one', async () => {
    const dir = evidenceDir({ 'home.png': PNG });
    const api = fakeApi({
      linked: [12],
      issues: { 12: { state: 'open' } },
      issueComments: { 12: [{ id: 70, user: { login: 'qa-app[bot]' }, body: '<!-- qa-evidence pr=5 -->\nold' }, { id: 71, user: { login: 'someone' }, body: '<!-- qa-evidence pr=5 -->\nfake' }] }
    });
    await publish(ctxFor(dir), api, async () => 'https://github.com/octo/app/pull/5#issuecomment-901', silent);
    assert.deepEqual(api.calls.filter((call) => ['POST', 'PATCH'].includes(call.method)).map((call) => `${call.method} ${call.path}`), ['PATCH /repos/octo/app/issues/comments/70']);
  });

  it('does nothing without evidence', async () => {
    const api = fakeApi();
    let called = false;
    const result = await publish(ctxFor(evidenceDir({ 'notes.txt': 'x' })), api, async () => { called = true; }, silent);
    assert.equal(called, false);
    assert.equal(api.calls.length, 0);
    assert.deepEqual(result.summary, ['No evidence to attach (1 entries skipped).']);
  });

  it('fails when gh cannot upload, so the job is marked failed', async () => {
    await assert.rejects(publish(ctxFor(evidenceDir({ 'home.png': PNG })), fakeApi(), async () => { throw new Error('upload refused'); }, silent), /upload refused/);
  });

  it('keeps the pull request comment when gh prints no URL', async () => {
    const api = fakeApi({ linked: [12], issues: { 12: { state: 'open' } } });
    const result = await publish(ctxFor(evidenceDir({ 'home.png': PNG })), api, async () => '', silent);
    assert.deepEqual([result.attached, result.issues, api.calls.length], [1, [], 0]);
  });

  it('rejects an invalid pull request number', async () => {
    await assert.rejects(publish(ctxFor('/x', { 'pr-number': 'abc' }), fakeApi(), async () => '', silent), /Invalid pull request number/);
  });
});
