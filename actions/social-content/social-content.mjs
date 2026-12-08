// Pure helpers of the social content workflows: platform lists, slash-command parsing, review issue markers,
// the comment gate, the Instagram schedule sweep, and the publishing report. No I/O, so every rule is testable.
import { gunzipSync } from 'node:zlib';

export const PLATFORMS = ['facebook', 'instagram', 'youtube', 'linkedin', 'x', 'threads'];
export const PLATFORM_NAMES = { facebook: 'Facebook', instagram: 'Instagram', youtube: 'YouTube', linkedin: 'LinkedIn', x: 'X', threads: 'Threads' };
/** Platforms without a scheduling API: approval only records the batch and a scheduled sweep publishes it. */
export const UNSCHEDULED_PLATFORMS = ['instagram', 'linkedin', 'x', 'threads'];
/** Platforms the approval schedules natively; a scheduled run can confirm their items went live. */
export const NATIVE_PLATFORMS = ['facebook', 'youtube'];
export const PUBLISHING_MODES = ['api', 'manual'];
export const WRITE_ROLES = ['admin', 'maintain', 'write'];
/** `manual`: handed to a person as a ready-to-paste package (manual publishing mode); never handed out again. */
export const DONE_STATUSES = ['scheduled', 'published', 'skipped', 'manual'];
export const HEADER = /<!-- social-content:batch platform=(\S+) batch=(\S+) revision=(\d+) -->/;
const MARKER = /<!-- social-content-manifest:v1:([A-Za-z0-9+/=]+) -->/g;

/** Whitespace- or comma-separated platform names, deduplicated, in the given order. */
export function parsePlatforms(text) {
  const names = String(text ?? '').split(/[\s,]+/).map((name) => name.trim().toLowerCase()).filter(Boolean);
  const errors = names.filter((name) => !PLATFORMS.includes(name)).map((name) => `Unknown platform '${name}'. Use ${PLATFORMS.join(', ')}.`);
  const platforms = [...new Set(names.filter((name) => PLATFORMS.includes(name)))];
  if (!errors.length && !platforms.length) errors.push(`No platform given. Use ${PLATFORMS.join(', ')}.`);
  return { platforms, errors };
}

/** Same rule as ai-skills review-batch.mjs: the trimmed body starts with the command, then whitespace or the end. */
export function isCommand(body, command) {
  const text = String(body ?? '').trim().toLowerCase();
  const name = String(command ?? '').trim().toLowerCase();
  if (!name) return false;
  return text.startsWith(name) && (text.length === name.length || /\s/.test(text[name.length]));
}

export function isCommandName(command) {
  return /^\/[A-Za-z0-9_-]+$/.test(String(command ?? ''));
}

export function parseHeader(body) {
  const match = HEADER.exec(String(body ?? ''));
  return match ? { platform: match[1], batch: match[2], revision: Number(match[3]) } : null;
}

/** The manifest in the last marker of a text (the last one wins), or null when there is none or it is corrupt. */
export function decodeMarker(text) {
  const matches = [...String(text ?? '').matchAll(MARKER)];
  if (!matches.length) return null;
  try {
    return JSON.parse(gunzipSync(Buffer.from(matches.at(-1)[1], 'base64')).toString('utf8'));
  } catch {
    return null;
  }
}

export const labelNames = (issue) => (issue?.labels ?? []).map((label) => (typeof label === 'string' ? label : label?.name)).filter(Boolean);

export function hasLabel(issue, label) {
  const wanted = String(label ?? '').toLowerCase();
  return labelNames(issue).some((name) => name.toLowerCase() === wanted);
}

/** `role_name` (admin, maintain, write, triage, read) from the collaborator permission endpoint, else `permission`. */
export function canWrite(permission) {
  return WRITE_ROLES.includes(permission?.role_name ?? permission?.permission);
}

export const isBot = (user) => user?.type === 'Bot' || /\[bot\]$/i.test(user?.login ?? '');

/**
 * Checks that a comment may start an adjust or an approval. `commenter` is about who wrote it: a person (never a
 * bot, since the ai-skills scripts never count bot commands) with write, maintain, or admin permission. `issue` is
 * about where: an open issue, not a pull request, with the content label, the batch header, and a manifest marker
 * that agree. Returns the first failure with its kind (`commenter`, `unrelated`, or `issue`), so the caller stays
 * quiet for strangers and unrelated issues and answers writers on a review issue.
 */
export function gateDecision({ comment, issue, permission, command, label, issueNumber, adjust = false, allowClosed = false }) {
  const reject = (kind, reason) => ({ allowed: false, kind, reason });
  if (!comment) return reject('commenter', 'The comment was not found.');
  if (!isCommand(comment.body, command)) return reject('commenter', `The comment does not start with ${command}.`);
  if (isBot(comment.user)) return reject('commenter', `Bots cannot run ${command}.`);
  if (!canWrite(permission)) return reject('commenter', `${comment.user?.login ?? 'The commenter'} has no write, maintain, or admin permission.`);
  const commentIssue = /\/issues\/(\d+)$/.exec(comment.issue_url ?? '')?.[1];
  if (commentIssue && Number(commentIssue) !== Number(issueNumber)) return reject('issue', `The comment is not on issue #${issueNumber}.`);
  const decision = issueDecision({ issue, label, issueNumber, allowClosed });
  if (!decision.allowed || !adjust) return decision;
  const locked = adjustLock(decodeMarker(issue.body));
  return locked ? reject('issue', locked) : decision;
}

export const LOCKED_STATUSES = ['scheduled', 'published', 'unknown', 'manual'];

/**
 * Why a batch can no longer be adjusted, or null. Scheduled runs publish only approved batches, and an approval shares
 * the issue's concurrency group with adjust, so refusing adjusts on approved or partly published batches means an
 * adjust never rewrites a body that a publisher run may be writing at the same time.
 */
export function adjustLock(manifest) {
  if (!manifest) return null;
  const items = Object.entries(manifest.state ?? {}).filter(([, entry]) => LOCKED_STATUSES.includes(entry?.status)).map(([id, entry]) => `${id} (${entry.status})`);
  if (items.length) return `the batch is already being published (${items.join(', ')}), so it cannot be adjusted. Plan the changes in a new batch; check unknown items on the platform first.`;
  if (manifest.approval?.status === 'approved') return `revision ${manifest.approval.revision ?? manifest.review?.revision ?? 1} is already approved by ${manifest.approval.by ?? 'a writer'} and may be publishing, so it cannot be adjusted. Plan the changes in a new batch.`;
  return null;
}

/**
 * The issue half of the gate: an open review issue with the label, a known platform, and a matching marker.
 * `allowClosed` accepts a closed issue (the live check of natively scheduled items runs after the issue closed).
 */
export function issueDecision({ issue, label, issueNumber, allowClosed = false }) {
  const reject = (kind, reason) => ({ allowed: false, kind, reason });
  if (!issue) return reject('issue', `Issue #${issueNumber} was not found.`);
  if (issue.pull_request) return reject('issue', `#${issueNumber} is a pull request, not a review issue.`);
  const header = parseHeader(issue.body);
  const labeled = hasLabel(issue, label);
  if (!labeled && !header) return reject('unrelated', `Issue #${issueNumber} is not a social content review issue.`);
  if (issue.state !== 'open' && !allowClosed) return reject('issue', `Issue #${issueNumber} is ${issue.state}.`);
  if (!labeled) return reject('issue', `Issue #${issueNumber} does not have the ${label} label.`);
  if (!header) return reject('issue', `Issue #${issueNumber} has no social content batch header.`);
  if (!PLATFORMS.includes(header.platform)) return reject('issue', `Issue #${issueNumber} names an unknown platform '${header.platform}'.`);
  const manifest = decodeMarker(issue.body);
  if (!manifest) return reject('issue', `Issue #${issueNumber} has no readable manifest marker.`);
  if (manifest.platform !== header.platform || manifest.batch_id !== header.batch) {
    return reject('issue', `The header and the manifest marker of issue #${issueNumber} disagree.`);
  }
  return { allowed: true, kind: '', reason: '', platform: header.platform, batch: header.batch, revision: header.revision };
}

/** Default review-issue commands of the publish workflow; the profile's `review.commands` may rename them. */
export const DEFAULT_COMMANDS = { approve: '/aprove', adjust: '/adjust', publish: '/publicar', republish: '/republicar' };
export const ITEM_ID = /^[A-Za-z0-9._-]+$/;

/** The item id after an item command (`/publicar <id>`): the first word after the command on its first line, or ''. */
export function itemArgument(body, command) {
  if (!isCommand(body, command)) return '';
  const rest = String(body ?? '').trim().slice(String(command).trim().length).split(/\r?\n/)[0].trim();
  // Trailing punctuation that an item id cannot contain; `.` is valid in an id, so it is kept.
  return rest.split(/\s+/)[0].replace(/[,;:]+$/, '');
}

/**
 * Whether an item command asks to retry an open repetition (`/republicar <id> retry`, also `--retry`): the publisher
 * resolves a repeat it could not confirm (Facebook, YouTube) only with `--retry <id>`, once the person checked that the
 * earlier repeat is not live.
 */
export function itemRetry(body, command) {
  if (!isCommand(body, command)) return false;
  const words = String(body ?? '').trim().slice(String(command).trim().length).split(/\r?\n/)[0].trim().split(/\s+/);
  return ['retry', '--retry'].includes(String(words[1] ?? '').toLowerCase());
}

/** Repetitions recorded in an item's state by `--repeat` (ai-skills publishers): `state.<id>.history`. */
export const historyOf = (entry) => (Array.isArray(entry?.history) ? entry.history : []);

/** History entries a run added to an item's state (newer than `previous`), for example a repetition. */
export function addedHistory(previous, entry) {
  const old = historyOf(previous).length;
  return historyOf(entry).slice(old);
}

/**
 * Repetition entries a run added or settled, with their outcome. ai-skills writes a `pending` entry before the final
 * call and settles it (`published`, `manual`, `unknown`, `failed`), possibly on a later `--repeat`. `out`: the new post
 * went out (`published`, `manual`, or no status, the first contract); `check`: it may be live (`pending`, `unknown`);
 * `failed`: it did not go out.
 */
export function repeatChanges(previous, entry) {
  const old = historyOf(previous);
  const changes = [];
  historyOf(entry).forEach((added, index) => {
    if (added?.trigger && added.trigger !== 'repeat') return;
    if (index < old.length && (old[index]?.status ?? null) === (added?.status ?? null)) return;
    const status = added?.status;
    const outcome = !status || ['published', 'manual'].includes(status) ? 'out' : ['pending', 'unknown'].includes(status) ? 'check' : 'failed';
    changes.push({ entry: added, outcome });
  });
  return changes;
}

/** Statuses an item must have to be published again with `--repeat` (posted through the API or handed out by hand). */
export const REPEATABLE_STATUSES = ['published', 'manual'];

/**
 * Whether an item is already out, as ai-skills `isPublished`: `published`, `manual`, or `scheduled` natively with its
 * `publish_at` passed (it is live or due to be).
 */
export function isOut(entry, now = Date.now()) {
  if (REPEATABLE_STATUSES.includes(entry?.status)) return true;
  return entry?.status === 'scheduled' && Boolean(entry.publish_at) && Date.parse(entry.publish_at) <= now;
}

/**
 * Whether one item of an approved batch can be published now (`repeat` false: an extra publication outside its date)
 * or again (`repeat` true: a new post, the original link stays). The batch must be approved at the revision it shows;
 * an item that may already be live (`unknown`) is refused, a done item needs `repeat`, and `repeat` needs a done item.
 */
export function itemDecision({ manifest, header = null, item, repeat = false, commands = {}, now = Date.now() }) {
  const names = { ...DEFAULT_COMMANDS, ...commands };
  const reject = (reason) => ({ allowed: false, reason });
  if (!ITEM_ID.test(String(item ?? ''))) {
    return reject(`name one item id after the command, for example \`${repeat ? names.republish : names.publish} <id>\`.`);
  }
  if (!manifest) return reject('the issue has no readable batch.');
  const revision = manifest.review?.revision ?? 1;
  const approved = manifest.approval?.status === 'approved' && (manifest.approval.revision ?? 1) === revision && (!header || header.revision === revision);
  if (!approved) return reject(`revision ${revision} of this batch is not approved yet. Approve it with \`${names.approve}\` first.`);
  const found = (manifest.items ?? []).find((entry) => entry.id === item);
  if (!found) return reject(`\`${item}\` is not an item of this batch (items: ${(manifest.items ?? []).map((entry) => `\`${entry.id}\``).join(', ') || 'none'}).`);
  const entry = manifest.state?.[item];
  const status = entry?.status ?? 'pending';
  if (status === 'unknown') return reject(`\`${item}\` may already be live (\`unknown\`: the last call got no response). Check it on the platform first.`);
  const out = isOut(entry, now);
  if (repeat && !out) {
    return reject(`\`${item}\` is ${status === 'scheduled' ? 'scheduled for later' : status}, not published, so there is nothing to repeat. Use \`${names.publish} ${item}\` to publish it now.`);
  }
  if (!repeat && out) {
    return reject(`\`${item}\` is already ${status === 'manual' ? 'handed out' : 'published'}. Use \`${names.republish} ${item}\` to publish it again as a new post.`);
  }
  return { allowed: true, reason: '', status };
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isDate(text) {
  const match = DATE.exec(String(text ?? ''));
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.toISOString().slice(0, 10) === text;
}

/** A relative path inside the repository, with no traversal, spaces, or shell-unsafe characters. */
export function isRepoPath(text) {
  const value = String(text ?? '');
  return /^[A-Za-z0-9._/-]+$/.test(value) && !value.startsWith('/') && !value.split('/').includes('..');
}

const singleLine = (value) => !/[\r\n]/.test(String(value ?? ''));

/**
 * The agent prompt (`generate [start YYYY-MM-DD] [profile <path>]` or `adjust <issue> [profile <path>]`) and the
 * per-run instructions (non-interactive run, label, optional Drive root, then the caller's own instructions).
 */
export function buildPrompt({ mode, platform, start = '', profile = '', issue = '', label = '', driveRoot = '', instructions = '' }) {
  const errors = [];
  if (!['generate', 'adjust'].includes(mode)) errors.push(`Unknown mode '${mode}'. Use generate or adjust.`);
  if (!PLATFORMS.includes(platform)) errors.push(`Unknown platform '${platform}'.`);
  if (start && !isDate(start)) errors.push(`start must be a YYYY-MM-DD date, got '${start}'.`);
  if (profile && !isRepoPath(profile)) errors.push(`profile must be a relative path inside the repository, got '${profile}'.`);
  if (mode === 'adjust' && !/^[1-9][0-9]*$/.test(String(issue))) errors.push(`adjust needs an issue number, got '${issue}'.`);
  if (!label || !singleLine(label) || label.length > 50) errors.push('label must be a single line of at most 50 characters.');
  if (!singleLine(driveRoot) || driveRoot.length > 200 || /["`$\\]/.test(driveRoot)) errors.push('drive-root must be a single line of at most 200 characters without quotes, backticks, $, or backslashes.');
  if (errors.length) return { errors };

  const words = mode === 'generate' ? ['generate'] : ['adjust', String(issue)];
  if (mode === 'generate' && start) words.push('start', start);
  if (profile) words.push('profile', profile);
  const lines = [
    'Run: non-interactive (GitHub Actions); never wait for input. Stop and report what is missing instead of asking.',
    `Platform: ${PLATFORM_NAMES[platform]} only.`,
    `Review issue label: ${label} (create it when it does not exist).`
  ];
  if (driveRoot) lines.push(`Drive root: ${driveRoot} (pass --root "${driveRoot}" to review-batch.mjs upload).`);
  const extra = String(instructions ?? '').trim();
  if (extra) lines.push('', extra);
  return { errors, prompt: words.join(' '), instructions: lines.join('\n') };
}

export const isDone = (manifest, id) => DONE_STATUSES.includes(manifest?.state?.[id]?.status);

/** Approved for the revision the issue shows, with at least one item left to publish. */
export function isPublishable(manifest, header) {
  if (!manifest || manifest.approval?.status !== 'approved') return false;
  const revision = manifest.review?.revision ?? 1;
  if ((manifest.approval.revision ?? 1) !== revision) return false;
  if (header && header.revision !== revision) return false;
  return (manifest.items ?? []).some((item) => !isDone(manifest, item.id));
}

/** Open, labeled review issues of one platform whose approved batch still has items to publish, oldest first. */
export function pendingIssues(issues, { platform, label }) {
  return issues
    .filter((issue) => !issue.pull_request && issue.state === 'open' && hasLabel(issue, label))
    .filter((issue) => {
      const header = parseHeader(issue.body);
      if (header?.platform !== platform) return false;
      const manifest = decodeMarker(issue.body);
      return manifest?.platform === platform && manifest.batch_id === header.batch && isPublishable(manifest, header);
    })
    .map((issue) => issue.number)
    .sort((a, b) => a - b);
}

/** Scheduled items whose time passed less than this ago are checked for being live. */
export const LIVE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Items of a natively scheduled batch still `scheduled` whose `publish_at` is in the live-check window. */
export function liveCandidates(manifest, now = Date.now()) {
  return (manifest?.items ?? []).filter((item) => {
    const entry = manifest.state?.[item.id];
    const at = Date.parse(entry?.publish_at ?? item.publish_at ?? '');
    return entry?.status === 'scheduled' && !Number.isNaN(at) && at <= now && now - at <= LIVE_WINDOW_MS;
  });
}

/** Issues (open or closed) of one natively scheduled platform with an approved batch and items to confirm live. */
export function confirmIssues(issues, { platform, label, now = Date.now() }) {
  return issues
    .filter((issue) => !issue.pull_request && hasLabel(issue, label))
    .filter((issue) => {
      const header = parseHeader(issue.body);
      if (header?.platform !== platform) return false;
      const manifest = decodeMarker(issue.body);
      return manifest?.platform === platform && manifest.batch_id === header.batch && manifest.approval?.status === 'approved' && liveCandidates(manifest, now).length > 0;
    })
    .map((issue) => issue.number)
    .sort((a, b) => a - b);
}

/** The JSON block under `## Parameters` of a profile text (same rule as ai-skills readProfileConfig), or null. */
export function profileConfig(text) {
  const source = String(text ?? '');
  const heading = source.search(/^##\s+Parameters\b/m);
  if (heading < 0) return null;
  const match = source.slice(heading).match(/```json\s*\n([\s\S]*?)\n```/);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

/** `platforms.<platform>.publishing` of a profile config: `api` (default) or `manual`. Throws on any other value. */
export function publishingMode(config, platform) {
  const value = config?.platforms?.[platform]?.publishing ?? 'api';
  if (!PUBLISHING_MODES.includes(value)) throw new Error(`platforms.${platform}.publishing must be ${PUBLISHING_MODES.join(' or ')}, got '${value}'.`);
  return value;
}

const NOTE_LINES = /^(warnings: \S+ repeat|nothing due|publishing limit reached|daily upload limit reached|quota exceeded|call budget reached|thumbnail still pending|warning: LinkedIn returned a new refresh token)\b.*$/gim;

/** An expired or revoked OAuth refresh token (Google `invalid_grant`, also LinkedIn's), explained for the issue. */
export function oauthHint(log) {
  const text = String(log ?? '');
  if (!/invalid_grant/.test(text)) return '';
  const which = /LinkedIn OAuth/.test(text) ? 'LinkedIn' : /YouTube|youtube/.test(text) ? 'YouTube' : 'Google';
  return `The ${which} refresh token was rejected (\`invalid_grant\`): it expired or was revoked. Google tokens from an OAuth consent screen in Testing mode expire after 7 days; publish the app to production, authorize again, and update the secret.`;
}
const cell = (text, max = 160) => {
  const line = String(text ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** Item ids a publisher log reports with a prefix such as `stale:` or `needs a manual check:`. */
export function loggedIds(log, prefix) {
  const ids = new Set();
  for (const line of String(log ?? '').split(/\r?\n/)) {
    if (line.startsWith(prefix)) {
      const id = line.slice(prefix.length).trim().split(/\s+/)[0];
      if (id) ids.add(id);
    }
  }
  return ids;
}

/**
 * The outcome of one publisher run: every item's status (from the manifest state, or `stale` when the log reported
 * it), whether the batch is complete (every item scheduled, published, skipped, or stale), whether the state changed,
 * and the issue comment that reports it.
 */
/**
 * `repeat: <id> <url>` lines of a publisher log (ai-skills `--repeat`), as a map of id to the new post's URL. The
 * value may also be a media id (Instagram or Threads when the permalink read failed) or, in manual mode, the path of
 * the new package.
 */
export function loggedRepeats(log) {
  const repeats = new Map();
  for (const line of String(log ?? '').split(/\r?\n/)) {
    const match = /^repeat:\s+(\S+)(?:\s+(\S+))?/.exec(line);
    if (match) repeats.set(match[1], match[2] ?? '');
  }
  return repeats;
}

/**
 * The repetitions of one run: per item id, the URL of the new post, from the history entries the run added
 * (`trigger: "repeat"`), else from the publisher's `repeat:` log lines.
 */
export function runRepeats({ manifest, before = null, log = '' }) {
  const repeats = loggedRepeats(log);
  for (const item of manifest?.items ?? []) {
    const changes = repeatChanges(before?.state?.[item.id], manifest.state?.[item.id]);
    // A repetition the history records as not (yet) out is never taken from the log.
    if (changes.length) repeats.delete(item.id);
    const out = changes.filter((change) => change.outcome === 'out').at(-1)?.entry;
    if (out) repeats.set(item.id, out.url ?? out.package ?? '');
  }
  return repeats;
}

/** Repetitions of one run that may be live (`check`) or did not go out (`failed`), per item id. */
export function runRepeatIssues({ manifest, before = null }) {
  const issues = new Map();
  for (const item of manifest?.items ?? []) {
    const last = repeatChanges(before?.state?.[item.id], manifest.state?.[item.id]).filter((change) => change.outcome !== 'out').at(-1);
    if (last) issues.set(item.id, last);
  }
  return issues;
}

/**
 * The outcome of one publisher run: every item's status (from the manifest state, or `stale` when the log reported
 * it), whether the batch is complete (every item scheduled, published, skipped, or stale), whether the state changed,
 * and the issue comment that reports it. `item` and `repeat` describe a run for one item (the publish now and publish
 * again commands): its row says whether it was an extra publication outside its date or a repetition.
 */
export function summarize({ manifest, before = null, log = '', outcome = 'success', runUrl = '', item: only = '', repeat = false, commands = {} }) {
  const names = { ...DEFAULT_COMMANDS, ...commands };
  const stale = loggedIds(log, 'stale:');
  const manual = loggedIds(log, 'needs a manual check:');
  const already = loggedIds(log, 'already published:');
  const repeats = runRepeats({ manifest, before, log });
  const repeatIssues = runRepeatIssues({ manifest, before });
  const items = (manifest?.items ?? []).map((item) => {
    const state = manifest.state?.[item.id] ?? {};
    const status = state.status ?? (stale.has(item.id) ? 'stale' : 'pending');
    return { id: item.id, type: item.type, status, url: state.url ?? '', remote: state.remote_id ?? '', error: state.error ?? '', when: state.publish_at ?? item.publish_at ?? item.date ?? '' };
  });
  const complete = items.length > 0 && items.every((item) => DONE_STATUSES.includes(item.status) || item.status === 'stale');
  // Attempts and timestamps change on every retry; only status, result, error, and repetitions count as a change.
  const signature = (data) => JSON.stringify(Object.entries(data?.state ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([id, entry]) => [id, entry?.status ?? null, entry?.remote_id ?? null, entry?.error ?? null, historyOf(entry).map((added) => added?.status ?? null)]));
  const changed = signature(manifest) !== signature(before);
  const notes = [...new Set([...String(log ?? '').matchAll(NOTE_LINES)].map((match) => match[0].trim()))];
  const platform = PLATFORM_NAMES[manifest?.platform] ?? manifest?.platform ?? 'Social';
  const previous = (id) => before?.state?.[id]?.status ?? 'pending';
  const extra = only && !repeat ? items.find((item) => item.id === only && item.status !== previous(item.id) && ['published', 'scheduled', 'manual'].includes(item.status)) : null;

  // A new post's URL is linked; a media id or a manual package path is shown as code.
  const result = (value, label) => (/^https?:\/\/[^\s()]+$/.test(value) ? `[${label}](${value})` : value ? `\`${cell(value, 120).replaceAll('`', "'")}\`` : '');
  const handedOut = (id) => manifest?.state?.[id]?.status === 'manual';

  const lines = [`### ${platform} publishing${outcome === 'success' ? '' : ' failed'}`, ''];
  if (only && repeat) {
    const again = result(repeats.get(only) ?? '', 'open');
    const issue = repeatIssues.get(only);
    lines.push(repeats.has(only)
      ? `Repeated publication of \`${cell(only)}\`: ${handedOut(only) ? 'handed out again for manual posting' : 'a new post'}${again ? ` (${again})` : ''}; the original link stays in the table.`
      : issue?.outcome === 'check'
        ? `Repetition of \`${cell(only)}\` may already be live (\`${issue.entry.status}\`: the last call got no response). Check it on the platform before repeating it again.`
        : issue ? `Repetition of \`${cell(only)}\` failed${issue.entry.error ? `: ${cell(issue.entry.error, 300)}` : ''}.` : `Repetition of \`${cell(only)}\` requested; no new post was recorded.`, '');
  } else if (only) {
    lines.push(extra
      ? `Extra publication of \`${cell(only)}\`: ${extra.status === 'manual' ? 'handed out' : 'published'} now, outside its date.`
      : already.has(only) ? `\`${cell(only)}\` was already published; nothing was published again.` : `Extra publication of \`${cell(only)}\` requested; it was not published.`, '');
  }
  lines.push('| Item | Type | Status | When | Link | Detail |', '|---|---|---|---|---|---|');
  for (const item of items) {
    const link = item.url ? `[open](${item.url})` : cell(item.remote);
    const again = result(repeats.get(item.id) ?? '', 'new post');
    const issue = repeatIssues.get(item.id);
    const repeated = repeats.has(item.id)
      ? `${handedOut(item.id) ? 'handed out again (repeat)' : 'published again (repeat)'}${again ? `: ${again}` : ''}; original link kept`
      : issue?.outcome === 'check' ? `repeat may already be live (${issue.entry.status}); check it on the platform` : issue ? `repeat failed${issue.entry.error ? `: ${cell(issue.entry.error)}` : ''}` : '';
    const detail = manual.has(item.id) ? 'needs a manual check before a retry' : repeated || (extra?.id === item.id ? 'extra publication, outside its date' : '') || (item.status === 'stale' ? 'publish time passed; move it to a new batch' : item.status === 'manual' ? 'handed out for manual posting' : cell(item.error));
    lines.push(`| \`${cell(item.id)}\` | ${cell(item.type)} | ${item.status} | ${cell(item.when)} | ${link} | ${detail} |`);
  }
  if (notes.length) lines.push('', ...notes.map((note) => `- ${cell(note, 200)}`));
  lines.push('');
  if (complete) lines.push('Every item is scheduled, published, handed out, or stale, so this issue is closed.');
  else if (outcome !== 'success') {
    lines.push(UNSCHEDULED_PLATFORMS.includes(manifest?.platform)
      ? 'The publisher stopped with an error; the state of finished items is saved in the issue body. The next scheduled run retries failed items.'
      : 'The publisher stopped with an error; the state of finished items is saved in the issue body. Retry failed items with a manual run of the publish workflow for this issue, or comment the approve command again.');
  }
  const hint = oauthHint(log);
  if (hint) lines.push(hint);
  // ai-skills refuses to repeat copy the platform rejects as a duplicate; an approved batch cannot be adjusted.
  for (const id of loggedIds(log.replace(/^(\S+): repeat refused: .*$/gm, 'duplicate: $1'), 'duplicate:')) {
    lines.push(`\`${cell(id)}\` cannot be repeated with the same text: the platform rejects copy identical to an earlier post. An approved batch cannot be adjusted, so put the new copy in a new batch and publish it from there.`);
  }
  const openRepeats = [...manual].filter((id) => new RegExp(`^needs a manual check: ${id.replace(/[.]/g, '\\.')} repeat of `, 'm').test(log));
  if (openRepeats.length) {
    lines.push(`A repetition of ${openRepeats.map((id) => `\`${cell(id)}\``).join(', ')} got no response and may already be live. Check it on the platform; if it is not live, comment \`${names.republish} <id> retry\` (or run the publish workflow with \`issue\`, \`item\`, \`repeat\`, and \`retry\` set to the item) to post it again.`);
  }
  if (manual.size > openRepeats.length) lines.push(`Check ${[...manual].map((id) => `\`${cell(id)}\``).join(', ')} on the platform before retrying, since the last call got no response.`);
  if (runUrl) lines.push('', `[Workflow run](${runUrl})`);
  return { items, complete, changed, stale: [...stale], manual: [...manual], body: `${lines.join('\n').trim()}\n` };
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Decides how a publisher run writes its manifest back when the issue body may have changed since the run started
 * (`before` is the manifest restored at the start, `live` the one in the body now). Same batch and revision: keep the
 * live manifest and take, per item id, only the state entries this run changed, so a concurrent run's results
 * survive; the approval comes from this run when it stamped one. A different batch or revision (an adjust ran, or the
 * body lost its marker): `conflict`, and nothing is written.
 */
export function mergeState({ ours, before, live }) {
  if (!live) return { action: 'conflict', reason: 'the issue body has no readable manifest marker anymore' };
  const revision = (manifest) => manifest?.review?.revision ?? 1;
  if (live.platform !== ours.platform || live.batch_id !== ours.batch_id) {
    return { action: 'conflict', reason: `the issue now holds batch ${live.batch_id}, not ${ours.batch_id}` };
  }
  if (revision(live) !== revision(ours) || revision(live) !== revision(before)) {
    return { action: 'conflict', reason: `the batch moved to revision ${revision(live)} while this run published revision ${revision(ours)}` };
  }
  const ids = new Set((live.items ?? []).map((item) => item.id));
  const state = { ...(live.state ?? {}) };
  const changed = [];
  for (const [id, entry] of Object.entries(ours.state ?? {})) {
    if (!ids.has(id) || same(entry, before?.state?.[id])) continue;
    state[id] = entry;
    changed.push(id);
  }
  const approval = ours.approval?.status === 'approved' && live.approval?.status !== 'approved' ? ours.approval : live.approval;
  const merged = { ...live, state, approval };
  return { action: same(merged, live) ? 'unchanged' : 'write', manifest: merged, changed };
}
