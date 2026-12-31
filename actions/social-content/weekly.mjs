// Steps of the weekly learning workflows (competitor watch and our own results) and of the generation that uses what
// they learned: they run the scripts of ai-skills that read and write the social memory (a Drive folder), take over the
// files the competitor watch agent left, and build the summaries for Slack. That agent reads public content anyone can
// write, so its files are data here: only known names are taken, their size and shape are checked, and only bounded
// plain text of them reaches a message.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { uploadCode } from './failure.mjs';
import { PLATFORM_NAMES, isRepoPath, profileConfig } from './social-content.mjs';

export class WeeklyError extends Error {
  constructor(message, ...codes) {
    super(message);
    this.outputs = { failures: JSON.stringify(codes.map((code) => ({ code }))) };
  }
}

const required = (ctx, name) => {
  if (!ctx[name]) throw new Error(`'${name}' is required.`);
  return resolve(ctx[name]);
};
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value : []);
const tail = (text) => String(text ?? '').trim().split(/\r?\n/).slice(-5).join(' | ');

function profileOf(ctx) {
  const path = isRepoPath(ctx.profile) ? resolve(ctx.cwd, ctx.profile) : '';
  return path && existsSync(path) ? profileConfig(readFileSync(path, 'utf8')) : null;
}

/** Whether the profile keeps a social memory. */
export const hasMemory = (ctx) => isObject(profileOf(ctx)?.social_memory);

// ---------- social-memory.mjs ----------

const MEMORY_SKILLS = ['competitor-watch', 'social-content-plan'];

function runMemory(ctx, run, args) {
  const script = MEMORY_SKILLS.map((skill) => resolve(ctx['skills-dir'], skill, 'scripts', 'social-memory.mjs')).find((path) => existsSync(path));
  // An ai-skills version without the script, or without the command (exit 2: usage).
  if (!ctx['skills-dir'] || !script) return { ok: false, unsupported: true, status: '', error: 'the fetched skills have no social-memory.mjs' };
  const result = run([script, args[0], '--profile', ctx.profile, ...args.slice(1)], { cwd: ctx.cwd });
  let report = {};
  try {
    report = JSON.parse(result.stdout);
  } catch {
    // A usage or profile error prints no JSON.
  }
  const status = String(report.status ?? '');
  // `pull` exits 0 also when the read failed.
  return { ok: result.code === 0 && !['disabled', 'unavailable'].includes(status), unsupported: result.code === 2, status, result, parts: isObject(report.parts) ? report.parts : {}, error: tail(result.stderr || result.stdout) };
}

/** What a push did not save, part by part. The reasons are read, never repeated: they can quote the files of the agent. */
function partCodes({ brief, registry }) {
  const kept = { unavailable: true, missing: true };
  const codes = [];
  if (brief?.status === 'conflict') codes.push('memory-brief-conflict');
  else if (kept[brief?.status]) codes.push('memory-brief');
  if (registry?.status === 'conflict') codes.push(/removes registry\.json/.test(registry.reason) ? 'memory-registry-loss' : 'memory-registry-conflict');
  else if (kept[registry?.status]) codes.push('memory-registry');
  return codes;
}

function memoryCodes({ unsupported, status, result, parts }, code) {
  if (unsupported) return ['memory-unsupported'];
  if (status === 'disabled') return ['memory-off'];
  if (status === 'incomplete') return ['memory-incomplete'];
  if (result.code === 1 && code !== 'memory-record') return ['profile'];
  const codes = code === 'memory-push' ? partCodes(parts) : [];
  return [...(uploadCode(result, '') === 'drive-auth' ? ['drive-auth'] : []), ...(codes.length ? codes : [code])];
}

function pullParts(ctx, run, parts) {
  const pulled = runMemory(ctx, run, ['pull', '--only', parts]);
  return { ...pulled, codes: pulled.ok ? [] : memoryCodes(pulled, 'memory-read') };
}

/**
 * Before the generate agent: downloads the brief and the learnings to where the planner reads them. Never fails: with
 * an ai-skills version without the command, a profile without a memory, or a failed read, the agent plans without them.
 */
export function memoryPull(ctx, log, { run }) {
  if (!hasMemory(ctx)) {
    log.info('The profile keeps no social memory; nothing to read.');
    return { pulled: 'false' };
  }
  const pulled = pullParts(ctx, run, 'brief,learnings');
  if (!pulled.ok) log.notice(`The social memory was not read: ${pulled.unsupported ? 'this skills-ref has no command to pull it' : pulled.error}. The run goes on without it.`);
  else log.info(`Social memory, pull: ${pulled.status}.`);
  return { pulled: String(pulled.ok) };
}

/**
 * Before the watch agent: downloads the competitor registry. A profile, skills version, or Drive credential that
 * cannot save the run stops it here, before the agent; after any other failed read the run goes on without the saved
 * registry, and the push then keeps the saved one.
 */
export function watchPull(ctx, log, { run }) {
  if (!hasMemory(ctx)) throw new WeeklyError(`${ctx.profile} is missing, has no valid Parameters, or sets no social_memory.`, 'memory-off');
  const dir = watchDir(ctx);
  const pulled = pullParts(ctx, run, 'registry');
  if (!pulled.ok && pulled.codes[0] !== 'memory-read') throw new WeeklyError(`The social memory cannot be used: ${pulled.error}`, ...pulled.codes);
  if (!pulled.ok) log.warning(`The competitor registry was not read (${pulled.error}). This run's discoveries will not be saved; the next run recovers.`);
  else log.info(`Social memory, pull: ${pulled.status}.`);
  return { 'output-dir': dir, registry: String(existsSync(resolve(ctx.cwd, dir, 'competitors.json'))), pulled: String(pulled.ok) };
}

/** Records the new ideas of each batch in `handoff-dir` (its `manifest.json` files). Never fails. */
export function memoryExperiments(ctx, log, { run }) {
  const root = required(ctx, 'handoff-dir');
  const found = existsSync(root) ? readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && entry.name === 'manifest.json') : [];
  let recorded = 0;
  for (const path of found.map((entry) => join(entry.parentPath, entry.name)).sort()) {
    const done = lstatSync(path).size > MAX_FILE_BYTES ? { ok: false, error: 'the manifest is too large' } : runMemory(ctx, run, ['experiments', '--manifest', path]);
    if (done.ok) recorded += 1;
    else log.warning(`The new ideas of a batch were not recorded: ${done.unsupported ? 'this skills-ref has no command to record them' : done.error}`);
  }
  log.info(`Recorded the new ideas of ${recorded} of ${found.length} batches.`);
  return { recorded: String(recorded) };
}

// ---------- the files of the watch ----------

const DAY = 86400000;
/** What the agent's job hands over, from `competitor_watch.output_dir`: data only, and nothing else is ever taken. */
const WATCH_FILES = ['latest.json', 'latest-memory.json', 'competitors.json'];
export const MAX_FILE_BYTES = 5 * 1024 * 1024;

/** `competitor_watch.output_dir` of the profile, inside the repository. */
export function watchDir(ctx) {
  const dir = String(profileOf(ctx)?.competitor_watch?.output_dir ?? 'docs/ai/competitive').replace(/\/+$/, '');
  if (!isRepoPath(dir) || dir.split('/').includes('.git')) throw new WeeklyError('competitor_watch.output_dir must be a relative path inside the repository.', 'profile');
  return dir;
}

function isoWeek(at) {
  const day = Math.floor(at / DAY) * DAY;
  const thursday = new Date(day + (3 - ((new Date(day).getUTCDay() + 6) % 7)) * DAY);
  const year = thursday.getUTCFullYear();
  return `${year}-W${String(1 + Math.floor((thursday - Date.UTC(year, 0, 1)) / (7 * DAY))).padStart(2, '0')}`;
}

const invalid = (name, problem) => new WeeklyError(`The competitor watch left an invalid ${name}: ${problem}.`, 'watch-output');

function parseObject(name, bytes) {
  let value;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    value = null;
  }
  if (!isObject(value)) throw invalid(name, 'it is not a JSON object');
  return value;
}

/**
 * The files of the run that started at `since` (epoch seconds) in a directory. Links, large files, other shapes, and a
 * brief of another run are refused; the scripts check the content again before they write it.
 */
export function readWatch(root, since) {
  if (!/^[1-9][0-9]*$/.test(String(since))) throw new Error(`'since' must be epoch seconds, got '${since}'.`);
  const files = new Map();
  const data = {};
  for (const name of WATCH_FILES) {
    const stat = lstatSync(join(root, name), { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile()) throw invalid(name, 'it is not a regular file');
    if (stat.size > MAX_FILE_BYTES) throw invalid(name, 'it is too large');
    files.set(name, readFileSync(join(root, name)));
    data[name] = parseObject(name, files.get(name));
  }
  const brief = data['latest.json'];
  if (!brief || !(Date.parse(brief.generated_at) >= Number(since) * 1000)) throw new WeeklyError('The agent left no competitive brief built in this run.', 'no-brief');
  if (!files.has('latest-memory.json')) throw invalid('run', 'latest-memory.json is missing');
  const { kind, week } = data['latest-memory.json'];
  // The week is in the time zone of the profile, at most a day from UTC.
  const weeks = [-DAY, 0, DAY].map((offset) => isoWeek(Number(since) * 1000 + offset)).concat(isoWeek(Date.parse(brief.generated_at)));
  if (kind !== 'competitors' || !weeks.includes(week)) throw invalid('latest-memory.json', 'it is not the competitors file of this week');
  return { files, week, brief };
}

function writeFiles(root, files) {
  mkdirSync(root, { recursive: true });
  for (const [name, bytes] of files) {
    rmSync(join(root, name), { force: true });
    writeFileSync(join(root, name), bytes);
  }
}

/** In the agent's job: copies the files of the run to `handoff-dir`, which the next job receives as an artifact. */
export function watchCollect(ctx, log) {
  const target = required(ctx, 'handoff-dir');
  const { files, week } = readWatch(resolve(ctx.cwd, watchDir(ctx)), ctx.since);
  rmSync(target, { recursive: true, force: true });
  writeFiles(target, files);
  log.info(`Collected ${files.size} files of ${week}.`);
  return { week };
}

/**
 * In a job without the agent, on a fresh checkout: checks the files in `handoff-dir` again, puts them where the scripts
 * read them. The scripts check their content before they write it.
 */
export function watchRestore(ctx, log) {
  const { files, week } = readWatch(required(ctx, 'handoff-dir'), ctx.since);
  const target = resolve(ctx.cwd, watchDir(ctx));
  // A copy committed to the repository must not pass for one of this run.
  for (const name of WATCH_FILES) rmSync(join(target, name), { force: true });
  writeFiles(target, files);
  log.info(`Restored ${files.size} files of ${week}.`);
  return {};
}

/** The restored brief, or null; only the state of its sources is read from it. */
function restoredBrief(ctx) {
  try {
    return JSON.parse(readFileSync(resolve(ctx.cwd, watchDir(ctx), 'latest.json'), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * One write of the memory, `mode`: `record` (the week), `rebuild` (the learnings), or `push` (brief and registry). A push
 * also gives the `summary`, from the brief it checked, even when a part was not saved.
 */
export function memoryWrite(ctx, log, { run }) {
  if (!['record', 'rebuild', 'push'].includes(ctx.mode)) throw new Error(`'mode' must be record, rebuild, or push, got '${ctx.mode}'.`);
  const done = runMemory(ctx, run, [ctx.mode]);
  const warnings = list(done.parts?.brief?.warnings).filter((line) => typeof line === 'string');
  // Positions of the entries left out of the brief, never their text.
  for (const line of warnings) log.info(`Saved brief: ${line}`);
  const outputs = ctx.mode === 'push' ? { 'left-out': String(warnings.length), summary: JSON.stringify(watchSummary(done.parts?.brief?.published, restoredBrief(ctx))) } : {};
  if (!done.ok) {
    const error = new WeeklyError(`The social memory was not updated by ${ctx.mode}: ${done.error}`, ...memoryCodes(done, `memory-${ctx.mode}`));
    Object.assign(error.outputs, outputs);
    throw error;
  }
  log.info(`Social memory, ${ctx.mode}: ${done.status}.`);
  return outputs;
}

// ---------- our own results ----------

/** Collects the results of our own posts, which the script records in the memory itself. */
export function resultsCollect(ctx, log, { run }) {
  if (!isRepoPath(ctx.profile)) throw new WeeklyError(`profile must be a relative path inside the repository, got '${ctx.profile}'.`, 'results-input');
  const script = resolve(required(ctx, 'skills-dir'), 'social-results', 'scripts', 'collect-results.mjs');
  const result = run([script, '--profile', ctx.profile], { cwd: ctx.cwd });
  let report = {};
  try {
    report = JSON.parse(result.stdout);
  } catch {
    // A usage or input error prints no JSON.
  }
  if (result.code !== 0) {
    const code = { 1: 'results-input', 2: 'results-unsupported' }[result.code] ?? (report.status === 'incomplete' ? 'memory-incomplete' : 'results-unavailable');
    const auth = code === 'results-unavailable' && uploadCode(result, '') === 'drive-auth' ? ['drive-auth'] : [];
    const error = new WeeklyError(`The results were not fully recorded: ${tail(result.stderr)}`, ...auth, code);
    if (code === 'memory-incomplete') error.outputs.summary = JSON.stringify(resultsSummary(report));
    throw error;
  }
  if (report.status === 'disabled') {
    log.notice('The profile keeps no social memory; no results were read.');
    return { summary: '' };
  }
  if (report.status === 'partial') log.warning(`Partial results: ${tail(result.stderr)}`);
  log.info(`Results: ${report.status}.`);
  return { summary: JSON.stringify(resultsSummary(report)) };
}

// ---------- summary ----------

const MAX_NAMES = 10;
const MAX_NEW = 5;
const MAX_PATTERNS = 3;

/** Bounded plain text: one line, without links, mentions, control characters, or Slack formatting. */
export function plain(value, max) {
  const text = (typeof value === 'string' ? value : '').slice(0, 2000)
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S*/gi, ' ').replace(/\p{C}/gu, ' ').replace(/[<>*_~`|@]/g, ' ').replace(/\s+/g, ' ').trim();
  const letters = [...text];
  return letters.length > max ? `${letters.slice(0, max - 1).join('').trimEnd()}…` : text;
}

const number = (value) => (Number.isInteger(value) && value >= 0 ? value : 0);
const weekName = (value) => (/^\d{4}-W\d{2}$/.test(String(value ?? '')) ? value : '');
const names = (entries, max) => {
  const found = list(entries).map((entry) => plain(entry, 40)).filter(Boolean);
  return { count: found.length, names: found.slice(0, max) };
};

// Sources of the brief, and the key each one needs. Their reasons and errors are never copied.
const SOURCES = { meta_ads: 'META_AD_LIBRARY_TOKEN', instagram: 'INSTAGRAM_DISCOVERY_TOKEN', youtube: 'YOUTUBE_API_KEY', x: 'X_BEARER_TOKEN', threads: 'THREADS_ACCESS_TOKEN' };

/**
 * What the Slack summary says of a watch. Names, patterns, and numbers come only from `published`, the brief as `push`
 * checked it; without it `checked` is false and nothing of the brief is shown. Of the agent's own `brief` only the state
 * of each known source is read, which the message turns into fixed names.
 */
export function watchSummary(published, brief) {
  const sources = Object.keys(SOURCES).filter((name) => isObject(brief?.sources?.[name]));
  const states = {
    skipped: sources.filter((name) => brief.sources[name].status === 'skipped' && String(brief.sources[name].reason).includes(SOURCES[name])),
    failed: sources.filter((name) => ['error', 'partial'].includes(brief.sources[name].status))
  };
  if (!isObject(published)) return { checked: false, ...states };
  const best = (pattern) => list(pattern?.evidence).filter((entry) => Number.isFinite(entry?.lift)).sort((a, b) => Boolean(a.small_sample) - Boolean(b.small_sample) || b.lift - a.lift)[0];
  return {
    checked: true,
    week: weekName(published.week),
    items: number(published.items),
    followed: names(published.competitors, MAX_NAMES),
    added: names(published.added, MAX_NEW),
    patterns: list(published.patterns)
      .map((pattern) => ({ text: plain(pattern?.pattern, 160), ...(({ lift = null, small_sample: small } = {}) => ({ lift, small: Boolean(small) }))(best(pattern)) }))
      .filter((pattern) => pattern.text)
      .sort((a, b) => a.small - b.small || (b.lift ?? 0) - (a.lift ?? 0))
      .slice(0, MAX_PATTERNS),
    ...states
  };
}

const POST_ID = /^[a-z]{1,20}:[a-z0-9][a-z0-9-]{0,80}$/;
const NEED = /^[A-Za-z][\w.,:"[\] -]{0,79}$/;
const MAX_IDS = 5;
const posts = (entries) => ({ count: list(entries).length, ids: [...new Set(list(entries).map((entry) => entry?.id).filter((id) => POST_ID.test(id)))].slice(0, MAX_IDS) });

const needsOf = (entry) => list(entry?.needs).filter((need) => typeof need === 'string' && NEED.test(need)).slice(0, MAX_IDS);

/** What the Slack summary says of a results report: counts, ids, and the names of the missing credentials and scopes. */
export function resultsSummary(report) {
  const learnings = isObject(report.learnings) ? report.learnings : {};
  return {
    week: weekName(report.week),
    due: list(report.due).length,
    read: list(report.results).length,
    failed: posts(report.failed),
    refused: list(report.failed).filter((entry) => POST_ID.test(entry?.id) && needsOf(entry).length).slice(0, MAX_IDS).map((entry) => ({ id: entry.id, needs: needsOf(entry) })),
    missed: list(report.missed).length,
    unreadable: posts(report.skipped_posts),
    skipped: list(report.skipped_platforms).filter((entry) => typeof entry?.platform === 'string' && Object.hasOwn(PLATFORM_NAMES, entry.platform)).map((entry) => ({ platform: entry.platform, posts: number(entry.posts), needs: needsOf(entry) })),
    learnings: { confirmed: number(learnings.confirmed), candidate: number(learnings.candidate), expired: number(learnings.expired) },
    warnings: list(report.warnings).length
  };
}
