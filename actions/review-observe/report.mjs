#!/usr/bin/env node
// Collects the records of the observation with `gh`, from one or more repositories, and prints what they say. It only
// sends GET requests. See docs/workflows/review-observation.md.
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import { PREFIX, VERDICTS, clean } from './records.mjs';

const USAGE = 'Usage: node report.mjs --repo <owner/name> [--repo <owner/name> ...] [--days 14] [--json]';
const MAX_RECORD = 64 * 1024;
const PARTIAL_LIMIT = 0.02;
const LISTED = 40;
const SIZES = [['1-100', 100], ['101-400', 400], ['401-1000', 1000], ['over 1000', Infinity]];

// --- Reading -------------------------------------------------------------------------------------------------------

export function gh(path) {
  return new Promise((resolve, reject) => {
    execFile('gh', ['api', '--method', 'GET', path], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) resolve(stdout);
      else reject(Object.assign(new Error('gh failed'), { status: /\(HTTP (\d+)\)/.exec(stderr?.toString() ?? '')?.[1] ?? (error.code === 'ENOENT' ? 'gh is not installed' : 'gh failed') }));
    });
  });
}

// The first file of a zip archive, from its central directory.
export function unzipFirst(zip) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (end < 0) throw new Error('not a zip archive');
  const entry = zip.readUInt32LE(end + 16);
  if (zip.readUInt32LE(entry) !== 0x02014b50) throw new Error('no central directory');
  const method = zip.readUInt16LE(entry + 10);
  const size = zip.readUInt32LE(entry + 20);
  const local = zip.readUInt32LE(entry + 42);
  const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
  const data = zip.subarray(start, start + size);
  if (method === 0 && size <= MAX_RECORD) return data;
  if (method !== 8) throw new Error('unknown compression');
  return inflateRawSync(data, { maxOutputLength: MAX_RECORD });
}

async function pool(items, size, run) {
  const queue = items.entries();
  await Promise.all(Array.from({ length: size }, async () => {
    for (const [, item] of queue) await run(item);
  }));
}

// The records of one repository since a date, and what could not be read. An artifact proves which run uploaded it: one
// from a fork is left out, and one from another branch than the default one, which a pull request can write, is counted.
export async function collect(repo, since, request = gh) {
  const json = async (path) => JSON.parse(await request(path));
  const result = { repo, records: [], otherBranch: 0, unread: {}, error: null };
  const unread = (reason) => { result.unread[reason] = (result.unread[reason] ?? 0) + 1; };
  try {
    const { id, default_branch: defaultBranch } = await json(`repos/${repo}`);
    const found = [];
    for (let page = 1; ; page += 1) {
      const { artifacts } = await json(`repos/${repo}/actions/artifacts?per_page=100&page=${page}`);
      const recent = artifacts.filter((artifact) => Date.parse(artifact.created_at) >= since);
      found.push(...recent.filter((artifact) => artifact.name.startsWith(PREFIX)));
      if (artifacts.length < 100 || recent.length === 0) break;
    }
    await pool(found, 6, async (artifact) => {
      const run = artifact.workflow_run ?? {};
      if (run.head_repository_id !== id) return unread('from a fork, ignored');
      if (artifact.expired) return unread('expired');
      let record;
      try {
        record = clean(JSON.parse(unzipFirst(await request(`repos/${repo}/actions/artifacts/${artifact.id}/zip`)).toString('utf8')));
      } catch (error) {
        return unread(error.status ? `download failed (${error.status})` : 'not a readable record');
      }
      if (!record || record.run !== run.id) return unread('not a valid record');
      if (run.head_branch !== defaultBranch) result.otherBranch += 1;
      result.records.push({ repo, ...record });
    });
  } catch (error) {
    result.error = String(error.status ?? 'unexpected answer');
  }
  return result;
}

// --- Counting ------------------------------------------------------------------------------------------------------

const tally = (items, key) => {
  const counts = new Map();
  for (const item of items) for (const value of [key(item)].flat()) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
};
const sum = (values) => values.reduce((total, value) => total + value, 0);
const quantile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length > 0 ? sorted[Math.ceil(q * sorted.length) - 1] : null;
};
const runKey = (record) => `${record.repo} ${record.run}`;
const sizeOf = (size) => (size ? SIZES.find(([, max]) => size.additions + size.deletions <= max)[0] : 'unknown');

export function analyze(collected) {
  const records = collected.flatMap((item) => item.records);
  const kind = (name) => records.filter((record) => record.kind === name);
  // A rerun replaces the result of the same run. Its agents were paid for either way.
  const byRun = new Map();
  for (const review of kind('review').sort((a, b) => a.attempt - b.attempt)) byRun.set(runKey(review), review);
  const agents = Map.groupBy(kind('agent'), runKey);
  const reviews = [...byRun.values()].map((review) => {
    const own = agents.get(runKey(review)) ?? [];
    const costs = own.map((agent) => agent.costUsd).filter((cost) => cost !== null);
    const tokens = own.map((agent) => agent.tokens).filter(Boolean);
    return {
      ...review,
      size: own.find((agent) => agent.size)?.size ?? null,
      agents: own.length,
      timedOut: own.some((agent) => agent.timedOut),
      // The sum is the cost of the review only when every agent reported one.
      costUsd: own.length > 0 && costs.length === own.length ? sum(costs) : null,
      tokens: own.length > 0 && tokens.length === own.length ? sum(tokens.flatMap((item) => Object.values(item))) : null
    };
  });
  const finished = reviews.filter((review) => review.result === 'success');
  const partial = finished.filter((review) => review.verdict === 'partial');
  const missing = finished.filter((review) => review.verdict === 'missing');

  const gates = kind('gate').map((gate) => {
    const review = byRun.get(`${gate.repo} ${gate.reviewRun}`);
    // The review ends its check before it uploads the verdict, so a gate in between sees none. v4 has no such gap.
    const early = gate.verdict === 'missing' && VERDICTS.includes(review?.verdict);
    return early ? { ...gate, v4: { decision: 'unknown', code: 'unread' }, unread: ['verdict-not-uploaded-yet'] } : gate;
  });
  const known = gates.filter((gate) => gate.v4.decision !== 'unknown');
  const differ = known.filter((gate) => gate.v3.decision !== gate.v4.decision);
  return {
    records, reviews, finished, partial, missing, gates, known, differ,
    toPerson: known.filter((gate) => gate.v4.decision === 'person'),
    v4Merges: differ.filter((gate) => gate.v4.decision === 'merge'),
    v3Merges: differ.filter((gate) => gate.v3.decision === 'merge'),
    fixes: kind('fix'),
    withoutAgents: reviews.filter((review) => review.agents === 0 && review.mode !== 'person').length,
    withoutReview: [...agents.keys()].filter((key) => !byRun.has(key)).length
  };
}

// --- Printing ------------------------------------------------------------------------------------------------------

const share = (part, all) => (all === 0 ? 'no data' : `${part} of ${all} (${(100 * part / all).toFixed(1)}%)`);
const minutes = (seconds) => (seconds === null ? '-' : (seconds / 60).toFixed(1));
const dollars = (cost) => (cost === null ? '-' : `$${cost.toFixed(2)}`);
const present = (values) => values.filter((value) => value !== null);
const table = (head, rows) => (rows.length === 0 ? ['None.'] : [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((row) => `| ${row.join(' | ')} |`)]);
const counts = (entries) => entries.map(([name, number]) => `${name}: ${number}`).join(', ');
const GATES = { join: 'quality join', fix: 'PR Fix gate', merge: 'merge gate' };

// One row per pull request and commit, with every gate that said so.
function pullRows(gates) {
  const groups = [...Map.groupBy(gates, (gate) => `${gate.repo}#${gate.pr} ${gate.head}`).values()].sort((a, b) => b.at(-1).at.localeCompare(a.at(-1).at));
  const rows = groups.slice(0, LISTED).map((group) => [`${group[0].repo}#${group[0].pr}`, group[0].head.slice(0, 7), counts(tally(group, (gate) => `${GATES[gate.gate]} ${gate.v3.decision} -> ${gate.v4.decision} (${gate.v4.code})`))]);
  if (groups.length > LISTED) rows.push([`${groups.length - LISTED} more`, '', 'use --json for all']);
  return table(['Pull request', 'Commit', 'Gates: v3 -> v4 (reason)'], rows);
}
const pulls = (gates) => new Set(gates.map((gate) => `${gate.repo}#${gate.pr}`)).size;

export function render(collected, { days }) {
  const data = analyze(collected);
  const { reviews, finished, partial, missing, gates, known, differ } = data;
  const failed = reviews.filter((review) => review.result === 'failure');
  const lines = [
    `# What v4 would have decided, last ${days} days`,
    '',
    `Sample: ${reviews.length} code reviews and ${gates.length} gate decisions on ${pulls([...reviews, ...gates])} pull requests of ${collected.filter((item) => !item.error).length} repositories.`,
    '',
    '## Reviews',
    '',
    `- Finished: ${share(finished.length, reviews.length)}. Failed: ${failed.length}. Discarded because the head moved: ${reviews.filter((review) => review.result === 'stale').length}.`,
    `- Partial: ${share(partial.length, finished.length)}.`,
    `- Without a verdict: ${share(missing.length, finished.length)}.`,
    ''
  ];
  const troubled = [...partial, ...missing, ...failed];
  if (troubled.length > 0) {
    lines.push(...table(['Result', 'Cause', 'Reviews', 'Runs to read'], [...Map.groupBy(troubled, (review) => `${review.result === 'failure' ? 'failed' : review.verdict} | ${[...review.causes, ...(review.timedOut ? ['agent-timed-out'] : [])].join(', ') || 'not known'}`)]
      .map(([key, group]) => [key, group.length, group.slice(0, 5).map((review) => `${review.repo}/actions/runs/${review.run}`).join(', ')])), '');
  }

  lines.push('## Decisions', '');
  lines.push(...table(['Gate', 'Decisions', 'Compared', 'Different', 'v4 not known'], Object.entries(GATES).map(([gate, name]) => {
    const of = (items) => items.filter((item) => item.gate === gate).length;
    return [name, of(gates), of(known), share(of(differ), of(known)), of(gates) - of(known)];
  })), '');
  lines.push('Differences by reason:', '', ...table(['Gate', 'v3', 'v4', 'Reason', 'Decisions', 'Pull requests'], [...Map.groupBy(differ, (gate) => [GATES[gate.gate], gate.v3.decision, gate.v4.decision, gate.v4.code].join(' | '))]
    .sort((a, b) => b[1].length - a[1].length).map(([key, group]) => [key, group.length, pulls(group)])), '');
  lines.push(`## Pull requests v4 would hand to a person: ${pulls(data.toPerson)}`, '', ...pullRows(data.toPerson), '');
  lines.push(`## Pull requests v4 would send to the merge decision and v3 did not: ${pulls(data.v4Merges)}`, '', ...pullRows(data.v4Merges), '');
  lines.push(`## Pull requests v3 sent to the merge decision and v4 would not: ${pulls(data.v3Merges)}`, '', ...pullRows(data.v3Merges), '');

  lines.push('## Duration and cost by size of the change', '');
  lines.push(...table(['Changed lines', 'Reviews', 'Median parts', 'Median minutes', 'p90 minutes', 'Cost known', 'Median cost', 'p90 cost', 'Total cost'], [...SIZES.map(([name]) => name), 'unknown'].flatMap((name) => {
    const group = reviews.filter((review) => sizeOf(review.size) === name);
    if (group.length === 0) return [];
    const times = present(group.map((review) => review.seconds));
    const costs = present(group.map((review) => review.costUsd));
    return [[name, group.length, quantile(group.map((review) => review.parts), 0.5), minutes(quantile(times, 0.5)), minutes(quantile(times, 0.9)), `${costs.length} of ${group.length}`, dollars(quantile(costs, 0.5)), dollars(quantile(costs, 0.9)), costs.length > 0 ? dollars(sum(costs)) : '-']];
  })), '');
  const costs = present(reviews.map((review) => review.costUsd));
  const costed = reviews.filter((review) => review.costUsd !== null);
  lines.push(costs.length > 0 ? `Known cost: ${dollars(sum(costs))} for ${costs.length} reviews of ${pulls(costed)} pull requests, ${dollars(sum(costs) / pulls(costed))} for each pull request. The harness estimates it at API prices.` : 'No review reported a cost.', '');

  lines.push('## Files not seen being opened, in reviews in parts', '');
  // Without the harness list of every part, no unopened file is not known from no list.
  const inParts = finished.filter((review) => review.coverage);
  const listed = inParts.filter((review) => review.coverage.lists === 'all');
  const after = (group) => group.filter((review) => review.coverage.secondPass !== 'no-list');
  const unopened = (group, key) => share(group.filter((review) => review.coverage[key] > 0).length, group.length);
  lines.push(...table(['Changed lines', 'Reviews with a list', 'With an unopened file, first pass', 'With an unopened file, second pass', 'Files in scope', 'Unopened, first pass', 'Unopened, second pass'], [...SIZES.map(([name]) => name), 'unknown', 'all'].flatMap((name) => {
    const group = listed.filter((review) => name === 'all' || sizeOf(review.size) === name);
    if (group.length === 0) return [];
    const files = (items, key) => sum(items.map((review) => review.coverage[key]));
    return [[name, group.length, unopened(group, 'unopenedFirst'), unopened(after(group), 'unopenedSecond'), files(group, 'files'), files(group, 'unopenedFirst'), files(after(group), 'unopenedSecond')]];
  })), '');
  lines.push(`Unknown: ${finished.length - inParts.length} finished reviews have no counts (not in parts), ${inParts.length - listed.length} have no harness list for every part, and ${listed.length - after(listed).length} have none for the second pass only.`,
    'An unopened file is a signal, not proof: the agent may have read it another way, for example in the diff or with a shell command.', '');
  lines.push('## Not read', '');
  const gaps = collected.flatMap(({ repo, error, unread, otherBranch }) => [
    ...(error ? [`- ${repo}: nothing could be read (${error}).`] : []),
    ...Object.entries(unread).map(([reason, number]) => `- ${repo}: ${number} artifacts, ${reason}.`),
    ...(otherBranch > 0 ? [`- ${repo}: ${otherBranch} counted records come from runs of another branch (review events), which a pull request of the repository can write.`] : [])
  ]);
  const unknown = tally(gates.filter((gate) => gate.v4.decision === 'unknown'), (gate) => gate.unread.map((reason) => `${GATES[gate.gate]} ${reason}`));
  if (unknown.length > 0) gaps.push(`- v4 decisions not known, by gate and missing fact: ${counts(unknown)}.`);
  if (data.withoutAgents > 0) gaps.push(`- ${data.withoutAgents} reviews have no record of their agent, so their size and cost are not known.`);
  if (data.withoutReview > 0) gaps.push(`- ${data.withoutReview} review runs have an agent record but no end, for example cancelled ones. They are not in the counts.`);
  lines.push(...(gaps.length > 0 ? gaps : ['Everything found was read.']), '');

  const verdicts = finished.length === 0 ? 'NO DATA' : partial.length / finished.length < PARTIAL_LIMIT ? 'PASS' : 'BLOCKS';
  lines.push('## Before the v4 release', '',
    `- ${verdicts}: fewer than 2% partial reviews, here ${share(partial.length, finished.length)}.${finished.length > 0 && finished.length < 50 ? ' With fewer than 50 reviews, one more partial review would exceed the limit: collect more.' : ''}`,
    `- ${finished.length === 0 ? 'NO DATA' : missing.length === 0 ? 'PASS' : 'BLOCKS'}: no finished review without a verdict, here ${missing.length}.`,
    '- PERSON: every partial review above has a real cause.',
    '- PERSON: every pull request that only v4 would send to the merge decision is right.',
    '- PERSON: the maintainer approves the cost.');
  return `${lines.join('\n')}\n`;
}

export async function main(args, { request = gh, write = (text) => process.stdout.write(text), now = Date.now() } = {}) {
  const { values } = parseArgs({ args, options: { repo: { type: 'string', multiple: true, default: [] }, days: { type: 'string', default: '14' }, json: { type: 'boolean', default: false } } });
  const days = Number(values.days);
  const repos = [...new Set(values.repo)];
  if (repos.length === 0 || !repos.every((repo) => /^[\w.-]+\/[\w.-]+$/.test(repo)) || !Number.isInteger(days) || days < 1) throw new Error(USAGE);
  const collected = [];
  for (const repo of repos) collected.push(await collect(repo, now - days * 86_400_000, request));
  if (values.json) {
    const { reviews, gates, fixes } = analyze(collected);
    write(`${JSON.stringify({ days, reviews, gates, fixes, repositories: collected.map(({ records, ...item }) => ({ ...item, records: records.length })) }, null, 2)}\n`);
  } else {
    write(render(collected, { days }));
  }
  return collected.some((item) => item.error) ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
