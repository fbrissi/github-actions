import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { analyze, collect, main, render, unzipFirst } from './report.mjs';

const HEAD = 'a'.repeat(40);
const NOW = Date.parse('2026-01-15T00:00:00Z');

// One file, as actions/upload-artifact writes it: sizes only after the data and in the central directory.
function zip(text, { stored = false } = {}) {
  const data = stored ? Buffer.from(text) : deflateRawSync(text);
  const name = Buffer.from('record.json');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 6);
  local.writeUInt16LE(stored ? 0 : 8, 8);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(stored ? 0 : 8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(text.length, 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(30 + name.length + data.length, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}

const common = (kind, run, extra) => ({ schema: 1, kind, pr: 7, head: HEAD, run, attempt: 1, at: '2026-01-10T00:00:00Z', ...extra });
const review = (run, extra) => common('review', run, { result: 'success', verdict: 'approve', mode: 'whole', parts: 1, causes: [], seconds: 600, coverage: null, ...extra });
const agent = (run, extra) => common('agent', run, { role: 'review', part: '', outcome: 'success', harness: 'claude', timedOut: false, seconds: 500, costUsd: 1.5, tokens: null, size: { files: 1, additions: 100, deletions: 50 }, ...extra });
const gate = (run, name, v3, v4, code, extra) => common('gate', run, { gate: name, v3: { decision: v3 }, v4: { decision: v4, code }, verdict: 'approve', reviewRun: 0, unread: [], ...extra });
const data = (records, extra) => [{ repo: 'acme/app', records: records.map((record) => ({ repo: 'acme/app', ...record })), otherBranch: 0, unread: {}, error: null, ...extra }];

const artifact = (id, record, extra = {}) => ({ id, name: `review-observation-${record?.kind}-1`, created_at: '2026-01-10T00:00:00Z', expired: false, workflow_run: { id: record?.run, repository_id: 1, head_repository_id: 1, head_branch: 'main' }, record, ...extra });
const fake = (artifacts, paths = []) => async (path) => {
  paths.push(path);
  if (path === 'repos/acme/app') return Buffer.from(JSON.stringify({ id: 1, default_branch: 'main' }));
  const id = /artifacts\/(\d+)\/zip$/.exec(path)?.[1];
  if (id) return artifacts.find((item) => item.id === Number(id)).zip ?? zip(JSON.stringify(artifacts.find((item) => item.id === Number(id)).record));
  const page = Number(/page=(\d+)$/.exec(path)?.[1]);
  if (page) return Buffer.from(JSON.stringify({ artifacts: artifacts.slice((page - 1) * 100, page * 100) }));
  throw Object.assign(new Error('gh failed'), { status: '404' });
};

describe('collect', () => {
  it('reads the zip of an artifact, and not one that is too large', () => {
    assert.equal(unzipFirst(zip('{"a":1}')).toString(), '{"a":1}');
    assert.equal(unzipFirst(zip('{"a":1}', { stored: true })).toString(), '{"a":1}');
    assert.throws(() => unzipFirst(zip('0'.repeat(1_000_000))));
    assert.throws(() => unzipFirst(Buffer.from('nothing')));
  });

  it('counts what it did not read, by reason', async () => {
    const [collected] = await Promise.all([collect('acme/app', NOW - 14 * 86_400_000, fake([
      artifact(1, review(1)),
      artifact(2, review(2), { expired: true }),
      artifact(3, review(3), { workflow_run: { id: 3, repository_id: 1, head_repository_id: 9, head_branch: 'main' } }),
      artifact(4, { ...review(4), verdict: 'Ada Lovelace' }),
      artifact(5, review(5), { workflow_run: { id: 6, head_repository_id: 1, head_branch: 'main' } }),
      artifact(6, review(6), { zip: Buffer.from('broken') }),
      artifact(7, gate(7, 'join', 'merge', 'merge', 'approved'), { workflow_run: { id: 7, head_repository_id: 1, head_branch: 'feat/x' } }),
      artifact(8, review(8), { name: 'coverage' }),
      artifact(9, review(9), { created_at: '2025-12-01T00:00:00Z' })
    ]))]);
    assert.deepEqual(collected.records.map(({ run }) => run).sort(), [1, 7]);
    assert.equal(collected.otherBranch, 1);
    assert.deepEqual(collected.unread, { expired: 1, 'from a fork, ignored': 1, 'not a valid record': 2, 'not a readable record': 1 });
  });

  it('follows the pages, and says when a repository cannot be read', async () => {
    const many = Array.from({ length: 150 }, (_, index) => artifact(index + 1, review(index + 1)));
    assert.equal((await collect('acme/app', 0, fake(many))).records.length, 150);
    assert.equal((await collect('acme/other', 0, fake([]))).error, '404');
  });
});

describe('the report', () => {
  const sample = [
    ...Array.from({ length: 8 }, (_, index) => [review(index + 1), agent(index + 1)]).flat(),
    review(20, { pr: 8, verdict: 'partial', causes: ['timeout'], seconds: 1200 }), agent(20, { pr: 8, costUsd: null, size: { files: 9, additions: 900, deletions: 300 } }),
    review(21, { pr: 9, verdict: 'missing', causes: ['no-line'] }), agent(21, { pr: 9 }),
    review(22, { result: 'failure', verdict: 'none' }), review(23, { result: 'stale', verdict: 'none' }),
    gate(31, 'join', 'merge', 'merge', 'approved'),
    gate(32, 'merge', 'merge', 'person', 'review-partial', { pr: 8, verdict: 'partial' }),
    gate(33, 'fix', 'person', 'merge', 'settled', { pr: 9 }),
    gate(34, 'fix', 'person', 'unknown', 'unread', { unread: ['actions-403'] })
  ];

  it('shows the sample, the shares, the differences, and what it could not read', () => {
    const text = render(data(sample, { unread: { expired: 3 } }), { days: 14 });
    assert.match(text, /Sample: 12 code reviews and 4 gate decisions on 3 pull requests of 1 repositories/);
    assert.match(text, /Finished: 10 of 12 \(83\.3%\)\. Failed: 1\. Discarded because the head moved: 1/);
    assert.match(text, /Partial: 1 of 10 \(10\.0%\)/);
    assert.match(text, /Without a verdict: 1 of 10 \(10\.0%\)/);
    assert.match(text, /\| partial \| timeout \| 1 \| acme\/app\/actions\/runs\/20 \|/);
    assert.match(text, /\| merge gate \| merge \| person \| review-partial \| 1 \| 1 \|/);
    assert.match(text, /\| PR Fix gate \| 2 \| 1 \| 1 of 1 \(100\.0%\) \| 1 \|/);
    assert.match(text, /hand to a person: 1\n\n.*\n.*\n\| acme\/app#8 /);
    assert.match(text, /merge decision and v3 did not: 1\n\n.*\n.*\n\| acme\/app#9 /);
    assert.match(text, /v4 would not: 1\n\n.*\n.*\n\| acme\/app#8 /);
    assert.match(text, /\| 101-400 \| 9 \| 1 \| 10\.0 \| 10\.0 \| 9 of 9 \| \$1\.50 \| \$1\.50 \| \$13\.50 \|/);
    assert.match(text, /\| over 1000 \| 1 \| 1 \| 20\.0 \| 20\.0 \| 0 of 1 \| - \| - \| - \|/);
    assert.match(text, /3 artifacts, expired/);
    assert.match(text, /PR Fix gate actions-403: 1/);
    assert.match(text, /BLOCKS: fewer than 2% partial reviews, here 1 of 10/);
  });

  it('passes the partial limit only below 2%, and says when the sample is small or empty', () => {
    const many = (partials) => data(Array.from({ length: 100 }, (_, index) => review(index + 1, index < partials ? { verdict: 'partial' } : {})));
    assert.match(render(many(1), { days: 14 }), /PASS: fewer than 2%/);
    assert.match(render(many(2), { days: 14 }), /BLOCKS: fewer than 2%/);
    assert.match(render(data([review(1)]), { days: 14 }), /PASS: fewer than 2%.*collect more/);
    assert.match(render(data([]), { days: 14 }), /NO DATA: fewer than 2%/);
  });

  it('shows the unopened files of reviews in parts by size, and counts the rest as unknown', () => {
    const counts = (extra) => ({ files: 10, unopenedFirst: 0, unopenedSecond: 0, lists: 'all', secondPass: 'not-needed', ...extra });
    const text = render(data([
      review(1, { coverage: counts() }), agent(1),
      review(2, { coverage: counts({ unopenedFirst: 3, unopenedSecond: 1, secondPass: 'list' }) }), agent(2),
      review(3, { coverage: counts({ unopenedFirst: 2, unopenedSecond: 2, secondPass: 'no-list' }) }), agent(3),
      review(4, { coverage: counts({ lists: 'none' }) }), agent(4),
      review(5), agent(5)
    ]), { days: 14 });
    assert.match(text, /\| 101-400 \| 3 \| 2 of 3 \(66\.7%\) \| 1 of 2 \(50\.0%\) \| 30 \| 5 \| 1 \|/);
    assert.match(text, /Unknown: 1 finished reviews have no counts \(not in parts\), 1 have no harness list for every part, and 1 have none for the second pass only/);
    assert.match(text, /a signal, not proof/);
  });

  it('counts a rerun once, with the cost of both attempts', () => {
    const { reviews } = analyze(data([review(1, { result: 'failure', verdict: 'none' }), agent(1), review(1, { attempt: 2 }), agent(1, { attempt: 2 })]));
    assert.deepEqual([reviews.length, reviews[0].result, reviews[0].costUsd], [1, 'success', 3]);
  });

  it('does not count a verdict the gate read before it was uploaded as missing', () => {
    const { gates, differ } = analyze(data([review(1), gate(2, 'join', 'merge', 'person', 'review-missing', { verdict: 'missing', reviewRun: 1 })]));
    assert.deepEqual([gates[0].v4.decision, gates[0].unread, differ.length], ['unknown', ['verdict-not-uploaded-yet'], 0]);
  });
});

describe('the command', () => {
  it('prints the report or JSON, and fails when a repository cannot be read', async () => {
    let text = '';
    const options = { request: fake([artifact(1, review(1))]), write: (part) => { text += part; }, now: NOW };
    assert.equal(await main(['--repo', 'acme/app'], options), 0);
    assert.match(text, /last 14 days/);
    text = '';
    assert.equal(await main(['--repo', 'acme/app', '--repo', 'acme/other', '--json'], options), 1);
    assert.deepEqual(JSON.parse(text).repositories.map(({ repo, error, records }) => [repo, error, records]), [['acme/app', null, 1], ['acme/other', '404', 0]]);
    for (const args of [[], ['--repo', 'acme'], ['--repo', 'acme/app', '--days', '0']]) await assert.rejects(main(args, options), /Usage/);
  });
});
