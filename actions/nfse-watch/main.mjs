// Deterministic side of nfse-watch.yml. `detect` crawls the official NFS-e Nacional pages, compares them with the state
// kept in a GitHub issue (no file is committed to the caller), and tracks each official item in exactly one issue at a
// time (rules in README.md, "No duplicate issues"); `prompt` builds the nfse-compliance agent prompt for one issue.

import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { FILE_KINDS, digests, itemId } from './items.mjs';
import { DEFAULT_ROOTS, SITE, crawl, diff, hash } from './sources.mjs';

export const STATE_MARKER = 'nfse-watch-state:v1:';
export const ITEM_MARKER = 'nfse-watch-item';
export const RECORD_MARKER = 'nfse-watch-record';
export const DATA_MARKER = 'nfse-watch-data';
export const DEADLINE_MARKER = 'nfse-watch-deadline';
export const FAILURE_MARKER = 'nfse-watch-failure';
export const STATE_TITLE = 'NFS-e watch state';
export const MAX_BODY = 65000;
const USER_AGENT = 'Mozilla/5.0 (compatible; fbrissi-github-actions-nfse-watch)';
const MAX_DOWNLOAD = 100 * 1024 * 1024;
const RELEASE_WINDOW_DAYS = 3;

export function readContext(env) {
  const list = (value) => String(value ?? '').split(/[\s,]+/).filter(Boolean);
  const int = (value, fallback) => (/^\d+$/.test(String(value ?? '').trim()) ? Number(value) : fallback);
  return {
    command: env.NFSE_WATCH_COMMAND ?? '',
    repo: env.GITHUB_REPOSITORY ?? '',
    runUrl: `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${env.GITHUB_REPOSITORY ?? ''}/actions/runs/${env.GITHUB_RUN_ID ?? ''}`,
    roots: list(env.NFSE_WATCH_ROOTS).length ? list(env.NFSE_WATCH_ROOTS) : DEFAULT_ROOTS,
    watchLabel: env.NFSE_WATCH_LABEL || 'nfse-watch',
    pendingLabel: env.NFSE_WATCH_PENDING_LABEL || 'nfse-watch:pending',
    stateLabel: env.NFSE_WATCH_STATE_LABEL || 'nfse-watch:state',
    maxChanges: int(env.NFSE_WATCH_MAX_CHANGES, 25),
    maxAgentRuns: int(env.NFSE_WATCH_MAX_AGENT_RUNS, 5),
    maxPages: int(env.NFSE_WATCH_MAX_PAGES, 80),
    owner: String(env.NFSE_WATCH_OWNER ?? '').replace(/^@/, '').trim(),
    dryRun: env.NFSE_WATCH_DRY_RUN === 'true',
    issue: String(env.NFSE_WATCH_ISSUE ?? '').replace(/^#/, '').trim(),
    today: env.NFSE_WATCH_TODAY || new Date().toISOString().slice(0, 10),
    profile: env.NFSE_WATCH_PROFILE || 'docs/ai/nfse-technical-note-analysis.md',
    milestonePolicy: String(env.NFSE_WATCH_MILESTONE_POLICY ?? '').trim(),
    labels: String(env.NFSE_WATCH_LABELS ?? '').trim(),
    deliveryLabel: String(env.NFSE_WATCH_DELIVERY_LABEL ?? '').trim(),
    rolloutStrategy: String(env.NFSE_WATCH_ROLLOUT_STRATEGY ?? '').trim(),
    autoMerge: env.NFSE_WATCH_AUTO_MERGE === 'true',
    maxRisk: String(env.NFSE_WATCH_MAX_RISK ?? '').trim(),
    workspace: env.GITHUB_WORKSPACE || process.cwd()
  };
}

// --- Markers -------------------------------------------------------------------------------------------------------

// JSON inside an HTML comment must never contain `--`.
const json = (data) => JSON.stringify(data).replace(/--/g, '-\\u002d');

export function encodeState(state) {
  const payload = gzipSync(Buffer.from(JSON.stringify({ v: 1, entities: state.entities, items: state.items ?? {} }))).toString('base64');
  return `<!-- ${STATE_MARKER}${payload} -->`;
}

export function decodeState(body) {
  const match = new RegExp(`<!-- ${STATE_MARKER}([A-Za-z0-9+/=]+) -->`).exec(String(body ?? ''));
  if (!match) return null;
  const data = JSON.parse(gunzipSync(Buffer.from(match[1], 'base64')).toString('utf8'));
  if (data?.v !== 1 || typeof data.entities !== 'object') throw new Error('the watch state issue holds an unknown state version');
  return { entities: data.entities, items: data.items ?? {} };
}

export function stateBody(state, { runUrl, today }) {
  const counts = {};
  for (const entity of Object.values(state.entities)) counts[entity.kind] = (counts[entity.kind] ?? 0) + 1;
  const body = [
    'State of the NFS-e Nacional watcher (`nfse-watch.yml`). Do not edit or close this issue: the next run compares the official pages with it. Deleting it makes the next run record a new baseline without opening issues.',
    '',
    `Last update: ${today} by ${runUrl}`,
    '',
    '| Kind | Tracked |',
    '| --- | --- |',
    ...Object.entries(counts)
      .sort()
      .map(([kind, count]) => `| ${kind} | ${count} |`),
    `| issues | ${Object.keys(state.items ?? {}).length} items |`,
    '',
    encodeState(state)
  ].join('\n');
  if (body.length > MAX_BODY) throw new Error(`the watch state needs ${body.length} characters, above the issue body limit; narrow the roots`);
  return body;
}

export const dataMarker = (change) => `<!-- ${DATA_MARKER} ${json(change)} -->`;

export function parseDataMarkers(text) {
  return [...String(text ?? '').matchAll(new RegExp(`<!-- ${DATA_MARKER} (\\{[\\s\\S]*?\\}) -->`, 'g'))].map((match) => JSON.parse(match[1]));
}

export const itemMarker = (item) => `<!-- ${ITEM_MARKER} id=${item} -->`;

export function itemIds(body) {
  return [...String(body ?? '').matchAll(new RegExp(`<!-- ${ITEM_MARKER} id=(\\S+) -->`, 'g'))].map((match) => match[1]);
}

export function parseRecord(body) {
  const match = new RegExp(`<!-- ${RECORD_MARKER} (\\{[\\s\\S]*?\\}) -->`).exec(String(body ?? ''));
  if (!match) return { applied: [], files: {} };
  try {
    const record = JSON.parse(match[1]);
    return { applied: record.applied ?? [], files: record.files ?? {}, dates: record.dates, follows: record.follows };
  } catch {
    return { applied: [], files: {} };
  }
}

export const recordMarker = (record) => `<!-- ${RECORD_MARKER} ${json(record)} -->`;

function deadlineMarker(dates) {
  if (!dates?.restrictedProduction && !dates?.production) return '';
  return `<!-- ${DEADLINE_MARKER}${dates.restrictedProduction ? ` restricted=${dates.restrictedProduction}` : ''}${dates.production ? ` production=${dates.production}` : ''} -->`;
}

// Replaces (or appends) the record and deadline markers of an issue body.
export function withRecord(body, record) {
  let text = String(body ?? '')
    .replace(new RegExp(`\\n?<!-- ${RECORD_MARKER} \\{[\\s\\S]*?\\} -->`), '')
    .replace(new RegExp(`\\n?<!-- ${DEADLINE_MARKER}[^>]*-->`), '');
  const deadline = deadlineMarker(record.dates);
  text = `${text}${deadline ? `\n${deadline}` : ''}\n${recordMarker(record)}`;
  return text.length > MAX_BODY ? text.slice(text.length - MAX_BODY) : text;
}

// --- Issue text ----------------------------------------------------------------------------------------------------

const cell = (text, limit = 600) => {
  const value = String(text ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  return value.length > limit ? `${value.slice(0, limit)}…` : value || '-';
};

const noteLabel = (change) => (change.note !== undefined ? `NT ${String(change.note).padStart(3, '0')}${change.version ? ` v${change.version}` : ''}` : '');

function changeLines(change) {
  const after = change.after ?? {};
  const before = change.before ?? {};
  const facts = [
    ['Change', `${change.change}${change.cosmetic ? ' (cosmetic: same canonical content)' : ''}`],
    ['Kind', change.kind],
    ['Official link', change.url],
    ['Page', change.page]
  ];
  if (noteLabel(change)) facts.push(['Technical note', noteLabel(change)]);
  else if (change.version) facts.push(['Version', change.version]);
  if (change.date) facts.push(['Date', change.date]);
  if (after.modified || before.modified) facts.push(['Modified', [before.modified, after.modified].filter(Boolean).join(' -> ')]);
  if (after.size || before.size) facts.push(['Size', [before.size, after.size].filter(Boolean).join(' -> ')]);
  if (after.sha256 || before.sha256) facts.push(['SHA-256', [before.sha256, after.sha256].filter(Boolean).join(' -> ')]);
  if (change.dates?.restrictedProduction) facts.push(['Restricted production (homologation)', change.dates.restrictedProduction]);
  if (change.dates?.production) facts.push(['Production', change.dates.production]);
  const lines = [`#### ${cell(change.title.replace(/^NFS-e: /, ''), 200)}`, '', '| Field | Value |', '| --- | --- |', ...facts.map(([name, value]) => `| ${name} | ${cell(value)} |`)];
  const beforeCells = before.cells ?? [];
  const afterCells = after.cells ?? [];
  if (beforeCells.length || afterCells.length) {
    lines.push('', '| Column | Before | After |', '| --- | --- | --- |');
    for (let index = 0; index < Math.max(beforeCells.length, afterCells.length); index += 1) {
      const header = afterCells[index]?.header || beforeCells[index]?.header || `Column ${index + 1}`;
      lines.push(`| ${cell(header, 120)} | ${cell(beforeCells[index]?.text)} | ${cell(afterCells[index]?.text)} |`);
    }
  }
  return [...lines, '', dataMarker(change), ''];
}

export function groupTitle(group) {
  const main = group.changes.find((change) => change.kind === 'technical-note' && change.change !== 'removed') ?? group.changes[0];
  if (group.item.startsWith('nt:')) {
    const label = noteLabel(main) || `NT ${group.item.slice(3)}`;
    return `NFS-e: ${label} - ${main.after?.title ?? main.before?.title ?? ''}`.slice(0, 240);
  }
  return main.title.slice(0, 240);
}

function itemFiles(group, previous = {}) {
  const files = { ...previous };
  for (const change of group.changes) {
    if (!FILE_KINDS.has(change.kind)) continue;
    if (change.change === 'removed') files[change.url] = { ...(files[change.url] ?? {}), removed: true };
    else files[change.url] = Object.fromEntries(Object.entries({ version: change.version, modified: change.after?.modified, sha256: change.after?.sha256 }).filter(([, value]) => value));
  }
  return files;
}

function groupDates(group, previous) {
  const dated = group.changes.filter((change) => change.change !== 'removed' && (change.dates?.production || change.dates?.restrictedProduction));
  return dated.length ? { restrictedProduction: dated.at(-1).dates.restrictedProduction, production: dated.at(-1).dates.production } : previous;
}

export function issueBody(group, ctx, follows) {
  const record = { items: [group.item], applied: group.changes.map((change) => change.id), files: itemFiles(group), dates: groupDates(group), ...(follows ? { follows } : {}) };
  const lines = [
    itemMarker(group.item),
    `Official NFS-e Nacional item \`${group.item}\`, found by the weekly watcher on ${ctx.today} (${ctx.runUrl}).${follows ? ` Follows #${follows}, which was closed before this change: this issue holds only the change since then.` : ''} Later changes of this item update this issue while it is open.`,
    '',
    '### Changes',
    '',
    ...group.changes.flatMap(changeLines),
    `Next: the \`nfse-compliance\` agent reads the official material, decides what it requires, and tracks it as dated work. It removes the \`${ctx.pendingLabel}\` label once the item is tracked.`
  ];
  return withRecord(lines.join('\n').slice(0, MAX_BODY - 2000), record);
}

export function bulkBody(groups, ctx) {
  const changes = groups.flatMap((group) => group.changes);
  const record = { items: groups.map((group) => group.item), applied: changes.map((change) => change.id), files: {} };
  const lines = [
    ...groups.map((group) => itemMarker(group.item)),
    `The weekly watcher found ${groups.length} new official NFS-e Nacional items on ${ctx.today} (${ctx.runUrl}), more than \`max-changes\` (${ctx.maxChanges}), so they are listed here instead of one issue each. A site-wide republication can cause this: check the official links before splitting the real changes into issues.`,
    '',
    '| # | Item | Change | Kind | Official link |',
    '| --- | --- | --- | --- | --- |',
    ...changes.map((change, index) => `| ${index + 1} | ${cell(change.item, 80)} | ${change.change} | ${change.kind} | ${cell(change.url, 300)} |`),
    '',
    `Next: the \`nfse-compliance\` agent triages each listed change and removes the \`${ctx.pendingLabel}\` label once every one is tracked.`,
    ''
  ];
  let text = lines.join('\n');
  for (const change of changes) {
    const marker = dataMarker(change);
    if (text.length + marker.length + 2000 > MAX_BODY) break;
    text += `\n${marker}`;
  }
  return withRecord(text, record);
}

function updateComment(group, ctx, note) {
  return [
    `<!-- nfse-watch-update ids=${group.changes.map((change) => change.id).join(',')} -->`,
    `${note} (${ctx.today}, ${ctx.runUrl})`,
    '',
    ...group.changes.flatMap(changeLines)
  ]
    .join('\n')
    .slice(0, MAX_BODY);
}

export function failureBody(failure, ctx) {
  return [
    `<!-- ${FAILURE_MARKER} page=${failure.page} -->`,
    `${ctx.owner ? `@${ctx.owner} ` : ''}The NFS-e watcher could not read ${failure.page} on ${ctx.today} (${ctx.runUrl}). Every other page was still compared, and the items of this page keep their previous state until it can be read again. A page that keeps failing usually means gov.br changed its layout: update the watcher or its \`roots\`. The watcher closes this issue when the page is read again.`,
    '',
    `Error: ${cell(failure.error, 1000)}`
  ].join('\n');
}

// --- GitHub --------------------------------------------------------------------------------------------------------

export function createClient({ token, apiUrl = 'https://api.github.com', fetchImpl = globalThis.fetch }) {
  const base = apiUrl.replace(/\/$/, '');
  async function request(method, path, body) {
    const url = path.startsWith('http') ? path : `${base}${path}`;
    const response = await fetchImpl(url, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'user-agent': 'fbrissi-github-actions-nfse-watch',
        'x-github-api-version': '2022-11-28',
        ...(body === undefined ? {} : { 'content-type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;
    if (!response.ok) throw Object.assign(new Error(`${method} ${path} failed with ${response.status}: ${data?.message ?? text}`), { status: response.status });
    return { status: response.status, data, headers: response.headers };
  }
  async function paginate(path) {
    let url = `${path}${path.includes('?') ? '&' : '?'}per_page=100`;
    const items = [];
    while (url) {
      const { data, headers } = await request('GET', url);
      items.push(...(Array.isArray(data) ? data : []));
      const next = /<([^>]+)>;\s*rel="next"/.exec(headers?.get?.('link') ?? '');
      url = next ? next[1] : '';
    }
    return items;
  }
  return { request, paginate };
}

const issuesOnly = (items) => items.filter((item) => !item.pull_request);

// The issues REST listing, not search: a just-created issue is listed at once.
export async function labeledIssues(api, repo, label, state = 'all') {
  return issuesOnly(await api.paginate(`/repos/${repo}/issues?labels=${encodeURIComponent(label)}&state=${state}&sort=created&direction=asc`));
}

export async function loadState(api, ctx) {
  for (const issue of await labeledIssues(api, ctx.repo, ctx.stateLabel)) {
    const state = decodeState(issue.body);
    if (state) return { issue: issue.number, ...state };
  }
  return null;
}

export async function saveState(api, ctx, issueNumber, state) {
  const body = stateBody(state, ctx);
  if (issueNumber) {
    await api.request('PATCH', `/repos/${ctx.repo}/issues/${issueNumber}`, { body });
    return issueNumber;
  }
  const { data } = await api.request('POST', `/repos/${ctx.repo}/issues`, { title: STATE_TITLE, body, labels: [ctx.stateLabel] });
  return data.number;
}

// Newest issue per item, open or closed, from the issue markers and the state registry (an issue whose label a person
// removed is still found through the registry).
export async function itemIndex(api, ctx, registry = {}) {
  const index = new Map();
  const keep = (item, issue) => {
    if (!index.has(item) || index.get(item).number < issue.number) index.set(item, issue);
  };
  for (const issue of await labeledIssues(api, ctx.repo, ctx.watchLabel)) for (const item of itemIds(issue.body)) keep(item, issue);
  for (const [item, number] of Object.entries(registry)) {
    if (index.get(item)?.number >= number) continue;
    try {
      const { data } = await api.request('GET', `/repos/${ctx.repo}/issues/${number}`);
      if (itemIds(data.body).includes(item)) keep(item, data);
    } catch (error) {
      if (error.status !== 404 && error.status !== 410) throw error;
    }
  }
  return index;
}

// --- Official files ------------------------------------------------------------------------------------------------

export function govFetcher(fetchImpl = globalThis.fetch, { retries = 2, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  async function get(url) {
    if (!url.startsWith(SITE)) throw new Error(`refusing ${url}: only ${SITE} is fetched`);
    for (let attempt = 0; ; attempt += 1) {
      try {
        const response = await fetchImpl(url, { headers: { 'user-agent': USER_AGENT, accept: 'application/json, */*' }, redirect: 'follow', signal: AbortSignal.timeout(120000) });
        if (!response.ok) throw Object.assign(new Error(`GET ${url} failed with HTTP ${response.status}`), { status: response.status });
        if (response.url && !response.url.startsWith(SITE)) throw Object.assign(new Error(`GET ${url} redirected outside ${SITE}: ${response.url}`), { status: 400 });
        return response;
      } catch (error) {
        const transient = error.status === undefined || error.status >= 500 || error.status === 429;
        if (!transient || attempt >= retries) throw error;
        await sleep(3000 * (attempt + 1));
      }
    }
  }
  return {
    async json(url) {
      const response = await get(url);
      try {
        return JSON.parse(await response.text());
      } catch {
        throw new Error(`GET ${url} did not return JSON (layout changed?)`);
      }
    },
    async file(url) {
      const response = await get(`${url}/@@download/file`);
      if (Number(response.headers.get('content-length') ?? 0) > MAX_DOWNLOAD) throw new Error(`file is larger than ${MAX_DOWNLOAD} bytes`);
      return Buffer.from(await response.arrayBuffer());
    }
  };
}

async function fileDigests(gov, url, log) {
  try {
    return digests(url, await gov.file(url), gov.digestOptions);
  } catch (error) {
    log.warning(`Could not download ${url}: ${error.message}`);
    return {};
  }
}

async function pool(items, size, worker) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => {
    while (queue.length) await worker(queue.shift());
  }));
}

// --- Change resolution ---------------------------------------------------------------------------------------------

const subject = (change) => ({ ...(change.after ?? {}), ...(change.before && !change.after ? change.before : {}), key: change.key, kind: change.kind, url: change.url, page: change.page, note: change.note, table: change.table, row: change.row, dates: change.dates, title: change.after?.title ?? change.before?.title ?? change.title });

// Downloads the files that changed and drops what is not a content change: a file republished with the same bytes
// (same URL or another one, on any page) is nothing; the same canonical content is cosmetic.
export async function resolveContent(changes, next, gov, log) {
  const files = changes.filter((change) => FILE_KINDS.has(change.kind) && change.change !== 'removed');
  await pool(files, 4, async (change) => {
    const found = await fileDigests(gov, change.url, log);
    change.after = { ...(change.after ?? {}), ...found };
    const entry = next[change.key];
    if (entry) Object.assign(entry, found);
  });
  // Bytes already known before this run (a file added twice in this run is one item, not a republication).
  const added = new Set(files.filter((change) => change.change === 'added').map((change) => change.key));
  const known = new Map();
  for (const [key, entity] of Object.entries(next)) if (entity.sha256 && !added.has(key)) known.set(entity.sha256, [...(known.get(entity.sha256) ?? []), key]);
  const removedBySha = new Map(changes.filter((change) => change.change === 'removed' && change.before?.sha256).map((change) => [change.before.sha256, change]));
  const dropped = new Set();
  for (const change of files) {
    const sha = change.after?.sha256;
    if (!sha) continue;
    if (change.change === 'changed' && change.before?.sha256 === sha) dropped.add(change);
    else if (change.change === 'added' && (removedBySha.has(sha) || (known.get(sha) ?? []).some((key) => key !== change.key))) {
      dropped.add(change);
      if (removedBySha.has(sha)) dropped.add(removedBySha.get(sha));
    } else if (change.change === 'changed' && change.after.canonical && change.after.canonical === change.before?.canonical) change.cosmetic = true;
  }
  return changes.filter((change) => !dropped.has(change));
}

const days = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;

// Groups the changes of a run by item. Files added in the same release as a new technical note (same page, published
// within a few days of it) join the note's item, so one announcement is one issue.
export function groupByItem(changes) {
  for (const change of changes) change.item = itemId(subject(change));
  const notes = changes.filter((change) => change.kind === 'technical-note' && change.change === 'added' && change.after?.modified);
  for (const change of changes) {
    if (change.item.startsWith('nt:') || change.change !== 'added' || !FILE_KINDS.has(change.kind) || !change.after?.modified) continue;
    const note = notes.find((candidate) => candidate.page === change.page && days(candidate.after.modified, change.after.modified) <= RELEASE_WINDOW_DAYS);
    if (note) change.item = note.item;
  }
  const groups = new Map();
  for (const change of changes) groups.set(change.item, [...(groups.get(change.item) ?? []), change]);
  return [...groups].map(([item, list]) => ({ item, changes: list }));
}

// --- Commands ------------------------------------------------------------------------------------------------------

async function addLabels(api, ctx, number, labels) {
  await api.request('POST', `/repos/${ctx.repo}/issues/${number}/labels`, { labels });
}

// What to do with one item group given its newest issue (rules in README.md, "No duplicate issues").
export function decide(group, issue, today) {
  const real = group.changes.filter((change) => !change.cosmetic && change.change !== 'removed');
  const removed = group.changes.filter((change) => change.change === 'removed');
  if (!issue) return real.length ? 'create' : 'skip';
  const record = parseRecord(issue.body);
  const fresh = group.changes.filter((change) => !record.applied.includes(change.id));
  if (!fresh.length) return 'skip';
  if (!real.length) return removed.length ? 'note-removed' : 'note-cosmetic';
  if (issue.state === 'open') return 'update';
  // A schedule change of an item already delivered and live in production is history, not new work.
  const live = (date) => date && date < today;
  if (real.every((change) => change.kind === 'schedule' && live(change.dates?.production) && live(change.before?.dates?.production ?? change.dates?.production))) return 'note-history';
  return 'follow-up';
}

async function track(api, ctx, groups, index, registry, summary) {
  const toCreate = [];
  for (const group of groups) {
    const issue = index.get(group.item);
    const action = decide(group, issue, ctx.today);
    const record = issue ? parseRecord(issue.body) : null;
    if (action === 'skip') continue;
    if (action === 'create' || action === 'follow-up') {
      toCreate.push({ group, follows: action === 'follow-up' ? issue.number : undefined });
      continue;
    }
    const note = {
      update: 'This item changed again while its work is still open. The changes below were added; review the plan and the due date.',
      'note-removed': 'The official page no longer lists part of this item. Nothing was closed; check whether it was withdrawn or replaced.',
      'note-cosmetic': 'Cosmetic change only: the file was republished with the same canonical content. Low risk; no new work is expected.',
      'note-history': 'The schedule of this item changed after it went live in production. Recorded for history; no new work is expected.'
    }[action];
    await api.request('POST', `/repos/${ctx.repo}/issues/${issue.number}/comments`, { body: updateComment(group, ctx, note) });
    const merged = { ...record, items: itemIds(issue.body), applied: [...record.applied, ...group.changes.map((change) => change.id)], files: itemFiles(group, record.files), dates: groupDates(group, record.dates) };
    await api.request('PATCH', `/repos/${ctx.repo}/issues/${issue.number}`, { body: withRecord(issue.body, merged) });
    if (action === 'update' || (action === 'note-removed' && issue.state === 'open')) await addLabels(api, ctx, issue.number, [ctx.pendingLabel]);
    registry[group.item] = issue.number;
    summary.push(`Updated #${issue.number} (${group.item}): ${action}.`);
  }
  if (toCreate.length > ctx.maxChanges) {
    const groupsToCreate = toCreate.map((entry) => entry.group);
    const { data } = await api.request('POST', `/repos/${ctx.repo}/issues`, { title: `NFS-e: ${groupsToCreate.length} official items changed on ${ctx.today}`, body: bulkBody(groupsToCreate, ctx), labels: [ctx.watchLabel, ctx.pendingLabel] });
    for (const group of groupsToCreate) registry[group.item] = data.number;
    summary.push(`Opened #${data.number} for ${groupsToCreate.length} items (above max-changes ${ctx.maxChanges}).`);
    return;
  }
  for (const { group, follows } of toCreate) {
    const { data } = await api.request('POST', `/repos/${ctx.repo}/issues`, { title: groupTitle(group), body: issueBody(group, ctx, follows), labels: [ctx.watchLabel, ctx.pendingLabel] });
    registry[group.item] = data.number;
    if (follows) await api.request('POST', `/repos/${ctx.repo}/issues/${follows}/comments`, { body: `This item changed after this issue was closed; the change is tracked in #${data.number}.` });
    summary.push(`Opened #${data.number}${follows ? ` (follows #${follows})` : ''}: ${groupTitle(group)}`);
  }
}

// One failure issue per page: commented on later failures, closed when the page is read again.
async function reportFailures(api, ctx, failures, pages, summary) {
  const open = new Map();
  for (const issue of await labeledIssues(api, ctx.repo, ctx.watchLabel, 'open')) {
    const page = new RegExp(`<!-- ${FAILURE_MARKER} page=(\\S+) -->`).exec(issue.body ?? '')?.[1];
    if (page) open.set(page, issue);
  }
  for (const failure of failures) {
    const issue = open.get(failure.page);
    if (issue) {
      await api.request('POST', `/repos/${ctx.repo}/issues/${issue.number}/comments`, { body: `Still failing on ${ctx.today} (${ctx.runUrl}): ${cell(failure.error, 1000)}` });
      summary.push(`Commented the failure of ${failure.page} on #${issue.number}.`);
    } else {
      const title = `NFS-e watch: cannot read ${failure.page.replace(SITE, '')}`.slice(0, 240);
      const { data } = await api.request('POST', `/repos/${ctx.repo}/issues`, { title, body: failureBody(failure, ctx), labels: [ctx.watchLabel], ...(ctx.owner ? { assignees: [ctx.owner] } : {}) });
      summary.push(`Opened #${data.number} for the failure of ${failure.page}.`);
    }
  }
  const failed = new Set(failures.map((failure) => failure.page));
  for (const [page, issue] of open) {
    if (failed.has(page) || !pages.includes(page)) continue;
    await api.request('POST', `/repos/${ctx.repo}/issues/${issue.number}/comments`, { body: `${page} was read again on ${ctx.today} (${ctx.runUrl}). Closing.` });
    await api.request('PATCH', `/repos/${ctx.repo}/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' });
    summary.push(`Closed #${issue.number}: ${page} was read again.`);
  }
}

export async function selectPending(api, ctx) {
  const pending = await labeledIssues(api, ctx.repo, ctx.pendingLabel, 'open');
  return pending.slice(0, ctx.maxAgentRuns).map((issue) => issue.number);
}

function inventory(entities) {
  const notes = Object.values(entities)
    .filter((entity) => entity.kind === 'technical-note')
    .map((entity) => `NT ${String(entity.note).padStart(3, '0')}${entity.version ? ` v${entity.version}` : ''} ${entity.url}`)
    .sort();
  return notes.length ? ['Technical notes known:', ...notes.map((note) => `- ${note}`)] : [];
}

export async function detect(ctx, api, gov, log) {
  const summary = [];
  const outputs = { issues: '[]', changes: '0', bootstrap: 'false', failed: 'false' };
  if (ctx.issue) {
    if (!/^\d+$/.test(ctx.issue)) throw new Error(`issue must be an issue number, got '${ctx.issue}'`);
    const { data } = await api.request('GET', `/repos/${ctx.repo}/issues/${ctx.issue}`);
    if (data.pull_request || data.state !== 'open') throw new Error(`#${ctx.issue} is not an open issue`);
    outputs.issues = JSON.stringify([Number(ctx.issue)]);
    summary.push(`Handing #${ctx.issue} to the agent; detection skipped.`);
    return { outputs, summary };
  }
  const state = await loadState(api, ctx);
  const result = await crawl({ roots: ctx.roots, fetchJson: (url) => gov.json(url), maxPages: ctx.maxPages });
  for (const failure of result.failures) log.error(`Official page ${failure.page} failed: ${failure.error}`);
  outputs.failed = result.failures.length ? 'true' : 'false';
  if (result.failures.length >= result.pages.length) {
    summary.push(`No official page could be read (${result.failures.length} failures); the state is unchanged.`);
  } else if (!state && result.failures.length) {
    // A baseline without some pages would report everything on them as new once they can be read again.
    summary.push(`No watch state yet, and ${result.failures.length} page(s) failed: the baseline is recorded on the first run that reads every page.`);
  } else if (!state) {
    const { state: entities } = diff({}, result.entities, result.failures);
    outputs.bootstrap = 'true';
    summary.push(`No watch state yet: ${Object.keys(entities).length} official items become the baseline${ctx.dryRun ? ' (dry run, not saved)' : ''}. Later runs track each change.`, ...inventory(entities));
    if (!ctx.dryRun) {
      // The file hashes of the baseline let a later republication under another URL be recognized.
      await pool(
        Object.entries(entities).filter(([, entity]) => FILE_KINDS.has(entity.kind)),
        4,
        async ([, entity]) => Object.assign(entity, await fileDigests(gov, entity.url, log))
      );
      const number = await saveState(api, ctx, null, { entities, items: {} });
      summary.push(`State saved in #${number}.`);
    }
  } else {
    const { changes: raw, state: next } = diff(state.entities, result.entities, result.failures);
    const changes = ctx.dryRun ? raw : await resolveContent(raw, next, gov, log);
    const groups = groupByItem(changes);
    outputs.changes = String(changes.length);
    summary.push(`${changes.length} change(s) in ${groups.length} item(s) across ${result.pages.length} pages.`, ...changes.map((change) => `- [${change.item}] ${change.title} (${change.url})`));
    if (ctx.dryRun) {
      summary.push('Dry run: nothing written.', ...inventory(next));
    } else {
      const registry = { ...state.items };
      if (groups.length) await track(api, ctx, groups, await itemIndex(api, ctx, registry), registry, summary);
      await saveState(api, ctx, state.issue, { entities: next, items: registry });
    }
  }
  if (!ctx.dryRun) {
    await reportFailures(api, ctx, result.failures, result.pages, summary);
    outputs.issues = JSON.stringify(await selectPending(api, ctx));
  }
  return { outputs, summary };
}

// A rollout strategy is a path when it is one line naming a file of the repository.
export function rolloutStrategy(value, workspace) {
  if (!value) return { kind: 'none' };
  if (!/\s/.test(value) && /\.(md|markdown|txt|ya?ml|json)$/i.test(value) && !value.includes('..') && existsSync(join(workspace, value))) return { kind: 'path', value };
  return { kind: 'text', value };
}

export function buildPrompt(ctx, issue) {
  if (!/^\d+$/.test(String(issue))) throw new Error(`issue must be an issue number, got '${issue}'`);
  const strategy = rolloutStrategy(ctx.rolloutStrategy, ctx.workspace);
  const lines = [
    `Handle the official NFS-e Nacional item tracked by issue #${issue} end to end. The watcher keeps one issue per item (\`${ITEM_MARKER}\` marker): the body holds the changes that opened it and the newer comments the changes added since, each with a \`${DATA_MARKER}\` marker (change type, kind, official links, hashes, dates, before/after); work on the changes not handled yet. Read the official material itself (download the files, unzip XSD packages, read annexes and pages); never describe a change from memory. Never open a second issue for the same item: update the existing dated issues instead.`,
    'Run: non-interactive (GitHub Actions). Never wait for input: put questions on the issue or PR and stop for that item.',
    `Profile: ${ctx.profile} (with its Automation section). Analysis: the nfse-technical-note-analysis skill, for every change kind (technical note, new version, XSD package, annex, document, regulation, schedule row, API page or table, page, news).`
  ];
  if (ctx.owner) lines.push(`Owner: @${ctx.owner}. Mention them when a change needs a person (a merge held above the risk limit, a question) and in the merge and deploy note of every regulatory change that ships.`);
  if (ctx.milestonePolicy) lines.push(`Milestone policy (from the caller, wins over the profile): ${ctx.milestonePolicy}`);
  if (ctx.labels) lines.push(`Labels for the issues you create (from the caller, added to the profile's): ${ctx.labels}`);
  if (ctx.deliveryLabel) {
    lines.push(`Delivery: create or update the dated issues with the label \`${ctx.deliveryLabel}\` and stop there; the caller's delivery flow refines, implements, reviews, and merges them. Do not branch or open a PR in this run.`);
  } else {
    lines.push('Delivery: implement what the change requires yourself (branch, quality cycle, PR, follow-up, merge decision), as the nfse-compliance agent describes.');
  }
  lines.push(`Auto-merge: ${ctx.autoMerge ? 'on' : 'off'}.${ctx.maxRisk ? ` Max risk to merge: ${ctx.maxRisk}.` : ''} Merge only through the merge-risk skill within that limit; above it, hold and mention the owner.`);
  if (strategy.kind === 'path') lines.push(`Rollout strategy: read ${strategy.value} in this repository before planning, and plan and implement every change by it.`);
  else if (strategy.kind === 'text') lines.push(`Rollout strategy (from the caller; plan and implement every change by it):\n<<<\n${strategy.value}\n>>>`);
  else lines.push('Rollout strategy: none given; use the generic default (implement for the official dates, homologation first, no project-specific switch).');
  lines.push(
    `When the item is tracked (dated issues created or updated, recorded as not applicable, or its PR merged), comment the outcome on #${issue} and remove its \`${ctx.pendingLabel}\` label. Keep the label while work of this item is still yours to resume (an open PR you follow, a merge you hold); the next weekly run resumes it. Close #${issue} as completed only when the change is delivered (merged and deployed), or as not planned when it requires nothing.`,
    'Never deploy, never edit .github/workflows/**, and never push to the default branch.'
  );
  return lines.join('\n');
}

export const log = {
  info: (message) => console.log(message),
  warning: (message) => console.log(`::warning::${String(message).replace(/\r?\n/g, ' ')}`),
  error: (message) => console.log(`::error::${String(message).replace(/\r?\n/g, ' ')}`)
};

function writeOutputs(env, outputs) {
  if (!env.GITHUB_OUTPUT) return;
  for (const [name, value] of Object.entries(outputs)) {
    const delimiter = `EOF_${hash(`${name}${value}${Math.random()}`, 12)}`;
    appendFileSync(env.GITHUB_OUTPUT, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
  }
}

export async function main(env = process.env, { api = null, gov = null } = {}) {
  const ctx = readContext(env);
  let summary;
  if (ctx.command === 'detect') {
    const client = api ?? createClient({ token: env.GITHUB_TOKEN ?? '', apiUrl: env.GITHUB_API_URL || undefined });
    const result = await detect(ctx, client, gov ?? govFetcher(), log);
    writeOutputs(env, result.outputs);
    summary = result.summary;
  } else if (ctx.command === 'prompt') {
    writeOutputs(env, { prompt: buildPrompt(ctx, ctx.issue) });
    summary = [`Built the agent prompt for #${ctx.issue}.`];
  } else {
    throw new Error(`Unsupported command '${ctx.command}'. Use detect or prompt.`);
  }
  for (const line of summary) log.info(line);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary.join('\n')}\n`);
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.log(`::error::${String(error.message).replace(/\r?\n/g, '%0A')}`);
    process.exitCode = 1;
  });
}
