import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildPrompt,
  createClient,
  decodeState,
  detect,
  encodeState,
  govFetcher,
  itemIds,
  main,
  parseDataMarkers,
  parseRecord,
  readContext,
  rolloutStrategy,
  stateBody,
  withRecord
} from './main.mjs';
import { SITE } from './sources.mjs';
import { PAGES, fakeGitHub, fakeGov, zip } from './test-helpers.mjs';

const REPO = 'octo/app';
const silent = { info() {}, warning() {}, error() {} };
const ctxFor = (env = {}) => readContext({ GITHUB_REPOSITORY: REPO, GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '7', NFSE_WATCH_COMMAND: 'detect', NFSE_WATCH_TODAY: '2027-01-10', ...env });
const run = (api, options = {}, files = {}, env = {}) => detect(ctxFor(env), api, fakeGov(options, files), silent);

const NT015 = `${PAGES.rtc}/nt-015-se-cgnfse-v1-00.pdf`;
const NT015_V101 = `${PAGES.rtc}/nt-015-se-cgnfse-v1-01.pdf`;
const XSD_PRODUCTION = `${PAGES.current}/esquemas-xsd-v1.02-20261208.zip`;

// `edits([page, fn], ...)` changes the listed pages before they are served.
const edits = (...list) => ({ edit: (page, data) => list.forEach(([target, fn]) => target === page && fn(data)) });
const addFile = (name, { modified = '2027-01-08T10:00:00+00:00', size = '512.0 KB', title = name } = {}) => (data) => data.items.unshift({ '@id': name.startsWith('http') ? name : `${data['@id']}/${name}`, '@type': 'File', title, modified, getObjSize: size });
const nt015 = (extra = {}) => [PAGES.rtc, addFile(NT015, { title: 'NT 015 - SE-CGNFSe - v1.00.pdf', ...extra })];
const scheduleDates = (restricted, production) => [
  PAGES.nt009Schedule,
  (data) => {
    for (const block of Object.values(data.blocks)) if (block['@type'] === 'html') block.html = block.html.replace(/(Release 4[\s\S]*?)24\/12\/2026([\s\S]*?)24\/12\/2026/, `$1${restricted}$2${production}`);
  }
];
const removeRelease4 = [
  PAGES.nt009Schedule,
  (data) => {
    for (const block of Object.values(data.blocks)) if (block['@type'] === 'html') block.html = block.html.replace(/<tr>(?:(?!<tr>)[\s\S])*?Release 4[\s\S]*?<\/tr>/, '');
  }
];

const watchIssues = (api) => api.issues.filter((issue) => issue.labels.some((label) => label.name === 'nfse-watch') && !/nfse-watch-failure/.test(issue.body));
const stateIssue = (api) => api.issues.find((issue) => issue.labels.some((label) => label.name === 'nfse-watch:state'));
const labels = (issue) => issue.labels.map((label) => label.name);
const close = (issue, reason) => Object.assign(issue, { state: 'closed', state_reason: reason });
const removeLabel = (issue, name) => (issue.labels = issue.labels.filter((label) => label.name !== name));

async function watched() {
  const api = fakeGitHub(REPO);
  await run(api);
  return api;
}

describe('baseline', () => {
  it('records the first state without opening issues, with the hashes of the files', async () => {
    const api = fakeGitHub(REPO);
    const { outputs, summary } = await run(api);
    assert.equal(outputs.bootstrap, 'true');
    assert.deepEqual(watchIssues(api), []);
    const state = decodeState(stateIssue(api).body);
    assert.equal(state.entities[`file:${PAGES.rtc}/nt-011-se-cgnfse-v1-0.pdf`].sha256.length, 64);
    assert.ok(summary.some((line) => line.includes('NT 011 v1.0')));
    assert.ok(summary.some((line) => line.includes('NT 008 v1.03.01')));
  });

  it('opens nothing on a run with no official change', async () => {
    const api = await watched();
    const { outputs } = await run(api);
    assert.deepEqual([outputs.changes, outputs.issues, watchIssues(api).length], ['0', '[]', 0]);
  });

  it('waits for a run that reads every page before recording the baseline', async () => {
    const api = fakeGitHub(REPO);
    const { outputs, summary } = await run(api, { fail: [PAGES.rtc] });
    assert.equal(outputs.bootstrap, 'false');
    assert.equal(stateIssue(api), undefined);
    assert.match(summary[0], /baseline is recorded on the first run that reads every page/);
  });
});

describe('one issue per item', () => {
  it('opens one issue for a new technical note with its item marker, data, and pending label', async () => {
    const api = await watched();
    const { outputs } = await run(api, edits(nt015()));
    const [issue] = watchIssues(api);
    assert.equal(watchIssues(api).length, 1);
    assert.equal(issue.title, 'NFS-e: NT 015 v1.00 - NT 015 - SE-CGNFSe - v1.00.pdf');
    assert.deepEqual(labels(issue), ['nfse-watch', 'nfse-watch:pending']);
    assert.deepEqual(itemIds(issue.body), ['nt:015']);
    const [data] = parseDataMarkers(issue.body);
    assert.deepEqual([data.change, data.kind, data.item, data.note, data.after.sha256.length], ['added', 'technical-note', 'nt:015', 15, 64]);
    assert.equal(outputs.issues, JSON.stringify([issue.number]));
    assert.equal(decodeState(stateIssue(api).body).items['nt:015'], issue.number);
  });

  it('1. finds the item by its marker when the state was not saved, and does not repeat the change', async () => {
    const api = await watched();
    const before = stateIssue(api).body;
    await run(api, edits(nt015()));
    stateIssue(api).body = before; // a run that died after opening the issue
    await run(api, edits(nt015()));
    assert.equal(watchIssues(api).length, 1);
    assert.deepEqual(watchIssues(api)[0].comments, []);
  });

  it('1. finds a closed item issue whose label a person removed through the state registry', async () => {
    const api = await watched();
    await run(api, edits(nt015()));
    const [issue] = watchIssues(api);
    close(issue, 'completed');
    issue.labels = [];
    await run(api, edits(nt015(), [PAGES.rtc, addFile(NT015_V101, { title: 'NT 015 v1.01.pdf' })]));
    const follow = api.issues.filter((entry) => itemIds(entry.body).includes('nt:015'));
    assert.equal(follow.length, 2);
    assert.match(follow[1].body, new RegExp(`Follows #${issue.number}`));
  });

  it('2. updates the open issue of an item that changes again, never a new one', async () => {
    const api = await watched();
    await run(api, edits(nt015()));
    const [issue] = watchIssues(api);
    removeLabel(issue, 'nfse-watch:pending');
    await run(api, edits(nt015(), [PAGES.rtc, addFile(NT015_V101, { title: 'NT 015 - v1.01.pdf' })]));
    assert.equal(watchIssues(api).length, 1);
    assert.equal(issue.comments.length, 1);
    assert.match(issue.comments[0], /changed again while its work is still open/);
    assert.equal(parseDataMarkers(issue.comments[0])[0].version, '1.01');
    assert.ok(labels(issue).includes('nfse-watch:pending'), 'the agent looks at it again');
    assert.equal(parseRecord(issue.body).applied.length, 2);
    assert.ok(parseRecord(issue.body).files[NT015_V101]);
  });

  it('3. opens one follow-up issue, linked both ways, for a change after the item was delivered', async () => {
    const api = await watched();
    await run(api, edits(nt015()));
    const [first] = watchIssues(api);
    close(first, 'completed');
    await run(api, edits(nt015()));
    assert.equal(watchIssues(api).length, 1, 'same content after delivery: nothing');
    await run(api, edits(nt015(), [PAGES.rtc, addFile(NT015_V101)]));
    const second = watchIssues(api)[1];
    assert.match(second.body, new RegExp(`Follows #${first.number}`));
    assert.deepEqual(parseDataMarkers(second.body).map((change) => change.url), [NT015_V101], 'only the delta');
    assert.match(first.comments.at(-1), new RegExp(`tracked in #${second.number}`));
    assert.equal(first.state, 'closed');
    const v102 = `${PAGES.rtc}/nt-015-se-cgnfse-v1-02.pdf`;
    await run(api, edits(nt015(), [PAGES.rtc, addFile(NT015_V101)], [PAGES.rtc, addFile(v102)]));
    assert.equal(watchIssues(api).length, 2, 'the chain continues on the open follow-up');
    assert.equal(second.comments.length, 1);
  });

  it('4. ignores the same bytes republished under another URL, and tracks new bytes at the same URL', async () => {
    const api = await watched();
    await run(api, edits(nt015()));
    const [issue] = watchIssues(api);
    const copy = `${PAGES.restricted}/nt-015-copia.pdf`;
    await run(api, edits(nt015(), [PAGES.restricted, addFile(copy)]), { [copy]: `bytes of ${NT015}` });
    assert.deepEqual([watchIssues(api).length, issue.comments.length], [1, 0]);
    await run(api, edits(nt015({ modified: '2027-01-09T10:00:00+00:00' }), [PAGES.restricted, addFile(copy)]), { [copy]: `bytes of ${NT015}` });
    assert.equal(issue.comments.length, 0, 'new metadata, same bytes: nothing');
    await run(api, edits(nt015({ modified: '2027-01-09T11:00:00+00:00' }), [PAGES.restricted, addFile(copy)]), { [NT015]: 'corrected text', [copy]: `bytes of ${NT015}` });
    assert.equal(watchIssues(api).length, 1);
    assert.equal(issue.comments.length, 1);
    assert.equal(parseDataMarkers(issue.comments[0])[0].change, 'changed');
  });

  it('5. tracks a document listed on several pages as one item', async () => {
    const api = await watched();
    const restrictedCopy = `${PAGES.restricted}/nt-015-se-cgnfse-v1-00.pdf`;
    await run(api, edits(nt015(), [PAGES.restricted, addFile(restrictedCopy, { title: 'NT 015.pdf' })]), { [restrictedCopy]: 'other bytes' });
    assert.equal(watchIssues(api).length, 1);
    assert.deepEqual(parseDataMarkers(watchIssues(api)[0].body).map((change) => change.url).sort(), [restrictedCopy, NT015].sort());
  });

  it('6. tracks a release (note, annex, XSD published together) as one issue, and later files of it update that issue', async () => {
    const api = await watched();
    const annex = addFile('anexo_xi-leiaute-v1-00.xlsx', { modified: '2027-01-08T11:00:00+00:00' });
    const xsd = addFile('esquemas-xsd-rtc-v2-00.zip', { modified: '2027-01-09T09:00:00+00:00' });
    await run(api, edits(nt015(), [PAGES.rtc, annex], [PAGES.rtc, xsd]));
    assert.equal(watchIssues(api).length, 1);
    const [issue] = watchIssues(api);
    assert.deepEqual(parseDataMarkers(issue.body).map((change) => change.kind).sort(), ['annex', 'technical-note', 'xsd']);
    await run(api, edits(nt015(), [PAGES.rtc, annex], [PAGES.rtc, xsd], [PAGES.rtc, addFile('anexo-xii-tabela-v1-00-nt015.xlsx', { modified: '2027-01-20T10:00:00+00:00' })]));
    assert.equal(watchIssues(api).length, 1);
    assert.equal(issue.comments.length, 1);
  });

  it('7. updates a schedule item on a date change or revert, with its deadline, and never closes it when the row disappears', async () => {
    const api = await watched();
    await run(api, edits(scheduleDates('15/01/2027', '01/02/2027')));
    const [issue] = watchIssues(api);
    assert.deepEqual(itemIds(issue.body), ['schedule:nt-009:release-4']);
    assert.match(issue.body, /<!-- nfse-watch-deadline restricted=2027-01-15 production=2027-02-01 -->/);
    await run(api);
    assert.equal(watchIssues(api).length, 1, 'reverted to the original dates: the same issue');
    assert.equal(issue.comments.length, 1);
    assert.match(issue.body, /production=2026-12-24/);
    await run(api, edits(removeRelease4));
    assert.equal(issue.state, 'open');
    assert.match(issue.comments.at(-1), /no longer lists part of this item/);
    assert.equal(watchIssues(api).length, 1);
  });

  it('7. opens a small follow-up for a date change of a delivered item before its go-live, and only notes one after it', async () => {
    const api = await watched();
    await run(api, edits(scheduleDates('15/01/2027', '01/02/2027')));
    const [issue] = watchIssues(api);
    close(issue, 'completed');
    await run(api, edits(scheduleDates('15/01/2027', '15/02/2027')));
    assert.equal(watchIssues(api).length, 2);
    const followUp = watchIssues(api)[1];
    assert.match(followUp.body, /production=2027-02-15/);
    close(followUp, 'completed');
    // Both dates already in the past (today is 2027-01-10): history only.
    await run(api, edits(scheduleDates('15/01/2027', '20/02/2027')), {}, { NFSE_WATCH_TODAY: '2027-03-01' });
    assert.equal(watchIssues(api).length, 2);
    assert.match(followUp.comments.at(-1), /after it went live/);
  });

  it('8. notes a removed or replaced document on its issue without a new issue', async () => {
    const api = await watched();
    await run(api, edits(nt015()));
    const [issue] = watchIssues(api);
    await run(api);
    assert.equal(watchIssues(api).length, 1);
    assert.equal(issue.state, 'open');
    assert.match(issue.comments[0], /no longer lists part of this item/);
  });

  it('9. respects an issue closed as not planned: never reopens or recreates it for the same content', async () => {
    const api = await watched();
    await run(api, edits(nt015()));
    const [issue] = watchIssues(api);
    close(issue, 'not_planned');
    removeLabel(issue, 'nfse-watch:pending');
    await run(api, edits(nt015()));
    await run(api, edits(nt015()));
    assert.deepEqual([watchIssues(api).length, issue.state, issue.comments.length], [1, 'closed', 0]);
    await run(api, edits(nt015(), [PAGES.rtc, addFile(NT015_V101)]));
    assert.equal(watchIssues(api).length, 2);
    assert.equal(issue.state, 'closed');
  });

  it('10. records a cosmetic republication as low risk on the issue, without new work', async () => {
    const schemas = (spacing, name = 'DPS') => zip({ 'DPS_v1.02.xsd': `<xs:schema>${spacing}<xs:element name="${name}"/>${spacing}</xs:schema>` });
    const api = fakeGitHub(REPO);
    await run(api, {}, { [XSD_PRODUCTION]: schemas('\n') });
    const moved = (modified) => edits([PAGES.current, (data) => Object.assign(data.items.find((item) => item['@id'] === XSD_PRODUCTION), { modified })]);
    await run(api, moved('2027-01-08T10:00:00+00:00'), { [XSD_PRODUCTION]: schemas('\n', 'DPS2') });
    const [issue] = watchIssues(api);
    assert.deepEqual(itemIds(issue.body), ['xsd:production']);
    removeLabel(issue, 'nfse-watch:pending');
    await run(api, moved('2027-01-09T10:00:00+00:00'), { [XSD_PRODUCTION]: schemas('\r\n\t', 'DPS2') });
    assert.equal(watchIssues(api).length, 1);
    assert.match(issue.comments[0], /Cosmetic change only/);
    assert.ok(!labels(issue).includes('nfse-watch:pending'));
  });

  it('11. keeps one failure issue per page, comments later failures, and closes it when the page is read again', async () => {
    const api = await watched();
    const failing = { fail: [PAGES.rtc, PAGES.api] };
    const first = await run(api, failing, {}, { NFSE_WATCH_OWNER: '@octocat' });
    assert.equal(first.outputs.failed, 'true');
    const failures = [PAGES.rtc, PAGES.api].map((page) => api.issues.find((issue) => issue.body.includes(`nfse-watch-failure page=${page} `)));
    assert.equal(api.issues.filter((issue) => /nfse-watch-failure/.test(issue.body)).length, 2);
    assert.match(failures[0].body, /@octocat The NFS-e watcher could not read/);
    assert.deepEqual(failures[0].assignees, ['octocat']);
    await run(api, failing);
    assert.equal(api.issues.filter((issue) => /nfse-watch-failure/.test(issue.body)).length, 2);
    assert.match(failures[0].comments[0], /Still failing/);
    await run(api, { fail: [PAGES.api] });
    assert.deepEqual([failures[0].state, failures[1].state], ['closed', 'open']);
    assert.equal(watchIssues(api).length, 0, 'the recovered page reported nothing as new');
  });

  it('keeps the state when no page can be read', async () => {
    const api = await watched();
    const before = stateIssue(api).body;
    const { summary } = await run(api, { fail: [...Object.values(PAGES), `${SITE}pt-br/biblioteca/documentacao-tecnica`, `${SITE}pt-br/nfs-e-via/documentacao-tecnica`, `${SITE}pt-br/biblioteca/portarias-e-resolucoes-cgnfs-e`] });
    assert.match(summary[0], /No official page could be read/);
    assert.equal(stateIssue(api).body, before);
  });

  it('lists many new items in one bulk issue past max-changes, and later changes update it', async () => {
    const api = await watched();
    const env = { NFSE_WATCH_MAX_CHANGES: '1' };
    const news = [PAGES.news, (data) => data.items.unshift({ '@id': `${PAGES.news}/nova`, '@type': 'News Item', title: 'Nova', effective: '2027-01-08T00:00:00+00:00' })];
    await run(api, edits(nt015(), news), {}, env);
    assert.equal(watchIssues(api).length, 1);
    const [bulk] = watchIssues(api);
    assert.deepEqual(itemIds(bulk.body).sort(), ['news:noticias/nova', 'nt:015']);
    await run(api, edits(nt015(), news, [PAGES.rtc, addFile(NT015_V101)]), {}, env);
    assert.equal(watchIssues(api).length, 1);
    assert.equal(bulk.comments.length, 1);
  });

  it('writes nothing in a dry run', async () => {
    const api = await watched();
    const calls = api.calls.length;
    const { outputs, summary } = await run(api, edits(nt015()), {}, { NFSE_WATCH_DRY_RUN: 'true' });
    assert.equal(outputs.issues, '[]');
    assert.ok(summary.some((line) => line.includes('[nt:015]')));
    assert.ok(api.calls.slice(calls).every((call) => call.method === 'GET'));
  });

  it('hands one open issue to the agent without crawling', async () => {
    const api = fakeGitHub(REPO);
    api.seed({ title: 'x', labels: ['nfse-watch'] });
    const { outputs } = await run(api, {}, {}, { NFSE_WATCH_ISSUE: '#1' });
    assert.equal(outputs.issues, '[1]');
    api.issues[0].state = 'closed';
    await assert.rejects(run(api, {}, {}, { NFSE_WATCH_ISSUE: '1' }), /not an open issue/);
    await assert.rejects(run(api, {}, {}, { NFSE_WATCH_ISSUE: 'abc' }), /issue number/);
  });

  it('selects the oldest pending issues up to max-agent-runs', async () => {
    const api = await watched();
    for (const title of ['a', 'b', 'c']) api.seed({ title, labels: ['nfse-watch', 'nfse-watch:pending'] });
    const { outputs } = await run(api, {}, {}, { NFSE_WATCH_MAX_AGENT_RUNS: '2' });
    assert.equal(outputs.issues, '[2,3]');
  });

  it('notes a file it could not download and still tracks it', async () => {
    const api = await watched();
    await run(api, edits(nt015()), { [NT015]: new Error('HTTP 503') });
    const [issue] = watchIssues(api);
    assert.equal(parseDataMarkers(issue.body)[0].after.sha256, undefined);
  });
});

describe('markers', () => {
  it('round-trips the state and refuses an unknown version or a body above the limit', () => {
    const state = { entities: { a: { kind: 'news', fp: 'x' } }, items: { 'nt:015': 3 } };
    assert.deepEqual(decodeState(`x\n${encodeState(state)}`), state);
    assert.equal(decodeState('no state'), null);
    const ctx = { runUrl: 'u', today: 't' };
    assert.match(stateBody(state, ctx), /\| news \| 1 \|/);
    const big = { entities: Object.fromEntries(Array.from({ length: 4000 }, (_, index) => [`k${index}`, { kind: 'page', fp: `${index}`.repeat(30) + Math.random() }])) };
    assert.throws(() => stateBody(big, ctx), /issue body limit/);
  });

  it('keeps `--` out of the JSON markers and replaces the record of a body', () => {
    const body = withRecord('text', { items: ['nt:015'], applied: ['a--b'], files: {}, dates: { production: '2027-02-01' } });
    assert.ok(!/a--b/.test(body));
    assert.deepEqual(parseRecord(body).applied, ['a--b']);
    const updated = withRecord(body, { items: ['nt:015'], applied: ['c'], files: {} });
    assert.deepEqual(parseRecord(updated).applied, ['c']);
    assert.ok(!/nfse-watch-deadline/.test(updated));
    assert.deepEqual(parseRecord('<!-- nfse-watch-record {bad} -->'), { applied: [], files: {} });
  });
});

describe('prompt', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'nfse-watch-prompt-'));
  writeFileSync(join(workspace, 'rollout.md'), 'Ship dormant.');
  const ctx = (env = {}) => ({ ...ctxFor({ GITHUB_WORKSPACE: workspace, ...env }) });

  it('passes the caller inputs and the generic default rollout', () => {
    const prompt = buildPrompt(ctx({ NFSE_WATCH_OWNER: 'octocat', NFSE_WATCH_AUTO_MERGE: 'true', NFSE_WATCH_MAX_RISK: '3', NFSE_WATCH_MILESTONE_POLICY: 'one milestone per note', NFSE_WATCH_LABELS: 'regulatory' }), 12);
    assert.match(prompt, /issue #12/);
    assert.match(prompt, /Owner: @octocat/);
    assert.match(prompt, /Auto-merge: on\. Max risk to merge: 3\./);
    assert.match(prompt, /Milestone policy \(from the caller, wins over the profile\): one milestone per note/);
    assert.match(prompt, /Labels for the issues you create .*: regulatory/);
    assert.match(prompt, /implement what the change requires yourself/);
    assert.match(prompt, /Rollout strategy: none given; use the generic default/);
    assert.match(prompt, /remove its `nfse-watch:pending` label/);
    assert.throws(() => buildPrompt(ctx(), 'x'), /issue number/);
  });

  it('hands off to the delivery flow and reads the rollout strategy as a path or as text', () => {
    assert.match(buildPrompt(ctx({ NFSE_WATCH_DELIVERY_LABEL: 'status:needs-business-refinement' }), 1), /label `status:needs-business-refinement` and stop there/);
    assert.match(buildPrompt(ctx({ NFSE_WATCH_ROLLOUT_STRATEGY: 'rollout.md' }), 1), /read rollout.md in this repository before planning/);
    assert.match(buildPrompt(ctx({ NFSE_WATCH_ROLLOUT_STRATEGY: 'Ship dormant behind a switch.' }), 1), /<<<\nShip dormant behind a switch.\n>>>/);
    assert.deepEqual(rolloutStrategy('missing.md', workspace), { kind: 'text', value: 'missing.md' });
    assert.deepEqual(rolloutStrategy('../rollout.md', workspace).kind, 'text');
  });

  it('writes the prompt output from main and rejects an unknown command', async () => {
    const output = join(workspace, 'output.txt');
    writeFileSync(output, '');
    await main({ NFSE_WATCH_COMMAND: 'prompt', NFSE_WATCH_ISSUE: '5', GITHUB_OUTPUT: output, GITHUB_WORKSPACE: workspace, GITHUB_STEP_SUMMARY: join(workspace, 'summary.md') });
    assert.match(readFileSync(output, 'utf8'), /^prompt<<EOF_[a-f0-9]+\nHandle the official NFS-e Nacional item tracked by issue #5/);
    await assert.rejects(main({ NFSE_WATCH_COMMAND: 'nope' }), /Unsupported command/);
  });

  it('runs detect from main with injected clients', async () => {
    const api = fakeGitHub(REPO);
    const summary = await main({ NFSE_WATCH_COMMAND: 'detect', GITHUB_REPOSITORY: REPO }, { api, gov: fakeGov() });
    assert.match(summary[0], /No watch state yet/);
  });
});

describe('clients', () => {
  const response = (status, body, { url = '', headers = {} } = {}) => ({ ok: status < 300, status, url, headers: new Headers(headers), text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), arrayBuffer: async () => Buffer.from(String(body)) });

  it('fetches gov.br only, retries transient errors, and refuses redirects off the site', async () => {
    let calls = 0;
    const gov = govFetcher(async () => (calls++ < 1 ? response(503, 'busy') : response(200, { ok: 1 })), { sleep: async () => {} });
    assert.deepEqual(await gov.json(`${SITE}pt-br/x`), { ok: 1 });
    await assert.rejects(gov.json('https://example.com/x'), /refusing/);
    await assert.rejects(govFetcher(async () => response(404, 'no'), { sleep: async () => {} }).json(`${SITE}x`), /HTTP 404/);
    await assert.rejects(govFetcher(async () => response(200, '<html>'), { sleep: async () => {} }).json(`${SITE}x`), /did not return JSON/);
    await assert.rejects(govFetcher(async () => response(200, '{}', { url: 'https://evil.example/x' }), { sleep: async () => {} }).json(`${SITE}x`), /redirected outside/);
    assert.equal((await govFetcher(async () => response(200, 'pdf bytes')).file(`${SITE}x.pdf`)).toString(), 'pdf bytes');
    await assert.rejects(govFetcher(async () => response(200, 'x', { headers: { 'content-length': String(200 * 1024 * 1024) } })).file(`${SITE}x.pdf`), /larger than/);
  });

  it('pages through GitHub results and reports API errors', async () => {
    const pages = [response(200, [{ number: 1 }], { headers: { link: '<https://api.github.com/next>; rel="next"' } }), response(200, [{ number: 2 }])];
    const client = createClient({ token: 't', fetchImpl: async () => pages.shift() });
    assert.deepEqual(await client.paginate('/repos/o/r/issues'), [{ number: 1 }, { number: 2 }]);
    const failing = createClient({ token: 't', fetchImpl: async () => response(422, { message: 'Validation Failed' }) });
    await assert.rejects(failing.request('POST', '/x', {}), /422: Validation Failed/);
  });
});
