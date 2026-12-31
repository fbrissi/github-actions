// Optional Slack notifications of the social content workflows: a small Web API client (bot token, `chat.postMessage`,
// `chat.update` with `file_ids`, and the `files.getUploadURLExternal` / `files.completeUploadExternal` upload flow) and
// the pure message builders. Scopes: `chat:write` and `files:write` only. The token never leaves the Authorization header and never appears in errors or logs.
import { failedRules } from './failure.mjs';
import { PLATFORM_NAMES, repeatChanges } from './social-content.mjs';

export class SlackError extends Error {}

const API = 'https://slack.com/api';

/** A Slack client, or null when the token or the channel is missing (notifications are opt-in). */
export function slackFor(token, channel, { fetch = globalThis.fetch, api = API } = {}) {
  if (!String(token ?? '').trim() || !String(channel ?? '').trim()) return null;
  return createSlack({ token: String(token).trim(), channel: String(channel).trim(), fetch, api });
}

export function createSlack({ token, channel, fetch = globalThis.fetch, api = API }) {
  async function call(method, params, { form = false } = {}) {
    const body = form
      ? new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== null).map(([key, value]) => [key, String(value)]))
      : JSON.stringify(params);
    let response;
    try {
      response = await fetch(`${api}/${method}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8' },
        body
      });
    } catch (error) {
      throw new SlackError(`Slack ${method} failed: ${error.message}`);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new SlackError(`Slack ${method} failed: ${data.error ?? `HTTP ${response.status}`}`);
    return data;
  }

  return {
    channel,
    /** With `parse: 'none'`, Slack links nothing by itself: only the links the message writes. */
    async post(text, { threadTs, parse } = {}) {
      const data = await call('chat.postMessage', { channel, text, thread_ts: threadTs, parse, unfurl_links: false, unfurl_media: false });
      return { channel: data.channel ?? channel, ts: data.ts };
    },
    /** Edits a message of the bot; `fileIds` (uploaded with `share: false`) are attached to the message itself. */
    async update(ts, text, { channel: target = channel, fileIds } = {}) {
      await call('chat.update', { channel: target, ts, text, ...(fileIds?.length ? { file_ids: fileIds } : {}) });
    },
    /** Deletes a file the bot uploaded (`files.delete`, `files:write`). */
    async remove(id) {
      await call('files.delete', { file: id }, { form: true });
    },
    /**
     * Uploads bytes: get an upload URL, send, complete. Shared to the channel (in a thread when `threadTs` is set), or,
     * with `share: false`, kept private to the bot until `update` attaches it to a message.
     */
    async upload({ bytes, filename, title, threadTs, comment, share = true }) {
      const { upload_url: url, file_id: id } = await call('files.getUploadURLExternal', { filename, length: bytes.length }, { form: true });
      let sent;
      try {
        sent = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: bytes });
      } catch (error) {
        throw new SlackError(`Slack file upload failed: ${error.message}`);
      }
      if (!sent.ok) throw new SlackError(`Slack file upload failed: HTTP ${sent.status}`);
      await call('files.completeUploadExternal', {
        files: JSON.stringify([{ id, title: title ?? filename }]),
        channel_id: share ? channel : undefined,
        thread_ts: share ? threadTs : undefined,
        initial_comment: share ? comment : undefined
      }, { form: true });
      return id;
    }
  };
}

/** Slack mrkdwn escaping: only `&`, `<`, and `>` are control characters. */
export const escape = (text) => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A `<url|label>` link, or the label alone when the URL is not a plain http(s) URL. */
export function link(url, label) {
  const target = String(url ?? '');
  if (!/^https?:\/\/[^\s<>|]+$/.test(target)) return escape(label);
  return `<${target}|${escape(label).replace(/\|/g, '/')}>`;
}

const clip = (text, max) => {
  const value = String(text ?? '').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

const nameOf = (platform) => PLATFORM_NAMES[platform] ?? platform ?? 'Social';
const textOf = (item) => item?.caption ?? item?.description ?? '';
const quote = (text) => escape(text).split(/\r?\n/).map((line) => `> ${line}`).join('\n');
export const SLACK_TEXT_LIMIT = 3900;

/** The first line a person recognizes an item by: its title, else the first line of its text, else its id. */
export function headline(item) {
  const first = String(item?.title || textOf(item)).split(/\r?\n/).find((line) => line.trim()) ?? '';
  return clip(first || item?.id || '', 90);
}

/** The batch week: the first and the last item date. */
export function batchWeek(manifest) {
  const dates = (manifest?.items ?? []).map((item) => item.date).filter(Boolean).sort();
  const first = manifest?.publication_date ?? dates[0] ?? '';
  const last = dates.at(-1) ?? first;
  return last && last !== first ? `${first} to ${last}` : first;
}

/** Distinct Drive folders of the batch items, in item order. */
export function driveFolders(manifest) {
  const seen = new Map();
  for (const item of manifest?.items ?? []) {
    const url = item.drive?.folder_url;
    if (url && !seen.has(url)) seen.set(url, item.date ?? item.id);
  }
  return [...seen].map(([url, label]) => ({ url, label }));
}

/**
 * The approval-channel message of one review issue: batch week, revision, issue and Drive links, the commands, and
 * each item's caption. `approval` (`{by, revision}`) marks it approved.
 */
export function reviewMessage({ manifest, issueUrl, issueNumber, commands = {}, approval = null, large = [] }) {
  const name = nameOf(manifest?.platform);
  const revision = manifest?.review?.revision ?? 1;
  const lines = [];
  if (approval) lines.push(`*Approved* by ${escape(approval.by ?? 'a writer')} (revision ${approval.revision ?? revision}).`, '');
  lines.push(`*${escape(name)} batch ready for review*: week of ${escape(batchWeek(manifest))}, revision ${revision}, ${(manifest?.items ?? []).length} items.`);
  const folders = driveFolders(manifest);
  const links = [link(issueUrl, `Review issue #${issueNumber}`)];
  if (folders.length) links.push(`Drive: ${folders.map((folder) => link(folder.url, folder.label)).join(', ')}`);
  lines.push(links.join(' | '));
  if (!approval) lines.push(`Approve with \`${escape(commands.approve ?? '/aprove')}\` or ask for changes with \`${escape(commands.adjust ?? '/adjust')} <id>: <change>\` on the issue.`);
  const failed = Array.isArray(manifest?.failed_items) ? manifest.failed_items : [];
  if (failed.length) {
    const rules = failedRules(failed);
    lines.push(`${failed.length} ${failed.length === 1 ? 'item was' : 'items were'} left out by the copy guard${rules.length ? ` (${rules.join(', ')})` : ''}; see the issue.`);
  }
  const tooLarge = largeNote(manifest, large);
  if (tooLarge) lines.push(tooLarge);
  const head = lines.join('\n');
  const items = (manifest?.items ?? []).map((item) => {
    const when = item.publish_at ?? item.date ?? '';
    const title = item.title ? `\n*${escape(clip(item.title, 100))}*` : '';
    const text = textOf(item) ? `\n${quote(clip(textOf(item), 400))}` : '';
    return `\n\`${escape(item.id)}\` ${escape(item.type ?? '')}, ${escape(when)}${title}${text}`;
  });
  let body = head;
  for (const [index, part] of items.entries()) {
    if (body.length + part.length > SLACK_TEXT_LIMIT) {
      body += `\n\n…and ${items.length - index} more items on the issue.`;
      break;
    }
    body += `\n${part}`;
  }
  return body;
}

/** A link to where an item too large for Slack can be seen: its media's Drive link, else the item's Drive folder. */
export function driveLink(item) {
  const media = (item?.media ?? []).map((entry) => entry?.drive?.url ?? entry?.drive_url ?? entry?.url).find((url) => /^https?:\/\//.test(String(url ?? '')));
  return media ?? item?.drive?.folder_url ?? '';
}

/** One line naming the items whose media is over the Slack size cap, each with its Drive link. */
export function largeNote(manifest, ids = []) {
  const items = (manifest?.items ?? []).filter((item) => ids.includes(item.id));
  if (!items.length) return '';
  return `Too large for Slack, open on Drive: ${items.map((item) => `\`${escape(item.id)}\`${driveLink(item) ? ` ${link(driveLink(item), 'Drive')}` : ''}`).join(', ')}`;
}

/**
 * Hidden issue comment that records where the review message of a revision was posted, so an approval can mark it:
 * the files attached to the message (`files`) and the items too large for Slack (`large`) are kept so the edit
 * shows the same message.
 */
export const REVIEW_MARKER = /<!-- social-content:slack-review channel=([A-Za-z0-9_-]+) ts=([0-9.]+) revision=(\d+)(?: files=([A-Za-z0-9,]*))?(?: large=([A-Za-z0-9._,-]*))? -->/;
export const reviewMarker = ({ channel, ts, revision, files = [], large = [] }) => `<!-- social-content:slack-review channel=${channel} ts=${ts} revision=${revision}${files.length ? ` files=${files.join(',')}` : ''}${large.length ? ` large=${large.join(',')}` : ''} -->`;

/** The last review marker of a revision in a list of issue comments, or null. */
export function findReviewMarker(comments, revision) {
  let found = null;
  const list = (text) => String(text ?? '').split(',').filter(Boolean);
  for (const comment of comments ?? []) {
    const match = REVIEW_MARKER.exec(String(comment?.body ?? ''));
    if (match && Number(match[3]) === Number(revision)) found = { channel: match[1], ts: match[2], revision: Number(match[3]), files: list(match[4]), large: list(match[5]) };
  }
  return found;
}

/**
 * Published-channel events of one run: each item whose status changed to `published`, `failed`, or `unknown`, each
 * item published again (`repeated`: a `trigger: "repeat"` history entry the run added or settled as out), or whose
 * repetition may be live (`repeat-unknown`: `pending` or `unknown`) or failed (`repeat-failed`), and each item whose
 * live check newly reported it missing. Manual hand-overs (`manual`) go to the manual channel instead.
 */
export function transitions(before, manifest) {
  const events = [];
  for (const item of manifest?.items ?? []) {
    const entry = manifest.state?.[item.id];
    const previous = before?.state?.[item.id];
    if (!entry) continue;
    const change = entry.status === 'manual' ? null : repeatChanges(previous, entry).at(-1);
    if (change) {
      const kind = change.outcome === 'out' ? 'repeated' : change.outcome === 'check' ? 'repeat-unknown' : 'repeat-failed';
      events.push({ kind, item, entry, repeat: change.entry });
    } else if (entry.status !== previous?.status) {
      if (entry.status === 'published') events.push({ kind: 'published', item, entry });
      else if (entry.status === 'failed' || entry.status === 'unknown') events.push({ kind: entry.status, item, entry });
    } else if (entry.extra?.live_alert_at && !previous?.extra?.live_alert_at) {
      events.push({ kind: 'not-live', item, entry });
    }
  }
  return events;
}

/**
 * One published-channel message: an item went live (`extra` when it was published now, outside its date), was
 * published again (`repeated`, with the new and the original link), failed, may be live, or did not go live. `large`
 * names an item whose media is over the Slack size cap (a Drive link instead of the files).
 */
export function eventMessage({ platform, event, issueUrl, issueNumber, runUrl = '', large = false }) {
  const name = escape(nameOf(platform));
  const { item, entry } = event;
  const id = `\`${escape(item.id)}\``;
  const issue = link(issueUrl, `issue #${issueNumber}`);
  const run = runUrl ? ` | ${link(runUrl, 'run')}` : '';
  const tooLarge = large ? `\n${largeNote({ items: [item] }, [item.id])}` : '';
  if (event.kind === 'repeated') {
    const fresh = /^https?:\/\//.test(String(event.repeat?.url ?? '')) ? ` | ${link(event.repeat.url, 'open new post')}` : event.repeat?.url ? ` | new post \`${escape(event.repeat.url)}\`` : '';
    const original = entry.url ? ` | ${link(entry.url, 'original post')}` : '';
    return `*${name}: published again (repeat)* ${id} (${escape(item.type ?? '')}) at ${escape(event.repeat?.published_at ?? event.repeat?.at ?? '')}\n${escape(headline(item))}\n${issue}${fresh}${original}${tooLarge}`;
  }
  if (event.kind === 'repeat-unknown' || event.kind === 'repeat-failed') {
    const original = entry.url ? ` | ${link(entry.url, 'original post')}` : '';
    const error = event.repeat?.error ? `\n${quote(clip(event.repeat.error, 300))}` : '';
    const what = event.kind === 'repeat-unknown'
      ? `*${name}: repeat uncertain* ${id} may already be live (\`${escape(event.repeat?.status ?? 'unknown')}\`: no response to the final call); check it on ${name} before repeating it again.`
      : `*${name}: repeat failed* ${id} was not published again.`;
    return `${what}${error}\n${issue}${original}${run}`;
  }
  if (event.kind === 'published') {
    const post = entry.url ? ` | ${link(entry.url, 'open post')}` : '';
    const what = event.extra ? 'published now (extra, outside its date)' : 'published';
    return `*${name}: ${what}* ${id} (${escape(item.type ?? '')}) at ${escape(entry.at ?? entry.publish_at ?? '')}\n${escape(headline(item))}\n${issue}${post}${tooLarge}`;
  }
  if (event.kind === 'not-live') {
    return `*${name}: not live yet* ${id} was scheduled for ${escape(entry.publish_at ?? item.publish_at ?? '')} but the platform does not show it as live. Check it on ${name}.\n${escape(headline(item))}\n${issue}${run}`;
  }
  const what = event.kind === 'unknown' ? 'may be live (no response to the final call); check it before any retry' : 'failed';
  const error = entry.error ? `\n${quote(clip(entry.error, 300))}` : '';
  return `*${name}: publishing ${event.kind === 'unknown' ? 'uncertain' : 'failed'}* ${id} ${what}.${error}\n${issue}${run}`;
}

/** Published-channel message for a run that failed without any item recording the error. */
export function runFailureMessage({ platform, issueUrl, issueNumber, runUrl = '', detail = '' }) {
  const name = escape(nameOf(platform));
  const lines = [`*${name}: publishing run failed* for ${link(issueUrl, `issue #${issueNumber}`)}.`];
  if (detail) lines.push(quote(clip(detail, 500)));
  if (runUrl) lines.push(link(runUrl, 'Workflow run'));
  return lines.join('\n');
}

/**
 * Approval-channel notice of a generate job that failed or opened no review issue. `reasons` are the fixed sentences of
 * failure.mjs; `failed` is false for a job that succeeded without a batch; `week` is empty when neither the run nor a
 * batch names a date.
 */
export function generateFailureMessage({ platform, failed = true, week = '', reasons, runUrl = '' }) {
  const when = week ? `for the week of ${escape(week)}` : 'for the next week (no start date set)';
  const lines = [`*${escape(nameOf(platform))}: ${failed ? 'content generation failed' : 'no review issue opened'}* ${when}.`, ...reasons.map((reason) => `• ${escape(reason)}`)];
  if (runUrl) lines.push(link(runUrl, 'Workflow run'));
  return lines.join('\n');
}

/** Insights-channel notice of a weekly run that failed. `reasons` are the fixed sentences of failure.mjs. */
export function weeklyFailureMessage({ name, reasons, runUrl = '' }) {
  const lines = [`*${escape(name)} failed*`, ...reasons.map((reason) => `• ${escape(reason)}`)];
  if (runUrl) lines.push(link(runUrl, 'Workflow run'));
  return lines.join('\n');
}

const SOURCE_NAMES = {
  meta_ads: ['Meta Ad Library', 'META_AD_LIBRARY_TOKEN'],
  instagram: ['Instagram', 'INSTAGRAM_DISCOVERY_TOKEN'],
  youtube: ['YouTube', 'YOUTUBE_API_KEY'],
  x: ['X', 'X_BEARER_TOKEN'],
  threads: ['Threads', 'needs the publishing token, never given to this workflow']
};

const count = (number, one, many) => `${number} ${number === 1 ? one : many}`;

/** Insights-channel summary of a competitor watch, from `watchSummary` of weekly.mjs. A brief nobody checked is not shown. */
export function watchMessage(summary, { runUrl = '', registryRead = true, leftOut = 0 } = {}) {
  const { checked, followed, added, patterns } = summary;
  const more = ({ count: total, names }) => `${names.map(escape).join(', ')}${total > names.length ? ` and ${total - names.length} more` : ''}`;
  const known = (sources) => sources.filter((name) => Object.hasOwn(SOURCE_NAMES, name)).map((name) => SOURCE_NAMES[name]);
  const lines = [];
  if (checked) {
    lines.push(`*Competitor watch ${escape(summary.week)}*: ${count(summary.items, 'piece', 'pieces')} from ${count(followed.count, 'competitor', 'competitors')}.`);
    if (followed.count) lines.push(`Followed: ${more(followed)}`);
    // Without the saved list every competitor looks new.
    if (registryRead) lines.push(`New: ${added.count ? more(added) : 'none'}`);
  } else {
    lines.push('*Competitor watch*: the brief of this run was not checked, so nothing of it is shown here.');
  }
  if (!registryRead) lines.push('The saved competitor list could not be read: the discoveries of this run are not saved, and the next run recovers.');
  if (checked && patterns.length) {
    const result = ({ lift, small }) => (lift === null ? '' : ` (${Math.round(lift * 10) / 10}x the usual result${small ? ', small sample' : ''})`);
    lines.push('Best patterns of the week:', ...patterns.map((pattern) => `• ${escape(pattern.text)}${result(pattern)}`));
  } else if (checked) {
    lines.push('No pattern above the usual results this week.');
  }
  const skipped = known(summary.skipped);
  if (skipped.length) lines.push(`Skipped, no key: ${skipped.map(([name, key]) => `${name} (${key})`).join(', ')}`);
  const failed = known(summary.failed);
  if (checked && leftOut) lines.push(`Left out of the saved brief by its checks: ${count(leftOut, 'entry', 'entries')}, listed in the run log`);
  if (failed.length) lines.push(`With errors: ${failed.map(([name]) => name).join(', ')}`);
  if (runUrl) lines.push(link(runUrl, 'Workflow run'));
  return lines.join('\n');
}

/** Insights-channel summary of the results of our posts, from `resultsSummary` of weekly.mjs. */
export function resultsMessage(summary, { runUrl = '' } = {}) {
  const { failed, refused, missed, unreadable, skipped, learnings } = summary;
  const ids = (entry) => `${entry.count}${entry.ids.length ? ` (${entry.ids.map((id) => `\`${escape(id)}\``).join(', ')}${entry.count > entry.ids.length ? ', ...' : ''})` : ''}`;
  const lines = [`*Results of our posts ${escape(summary.week)}*: ${summary.read} of ${count(summary.due, 'due reading', 'due readings')} stored.`];
  for (const { platform, posts, needs } of skipped) lines.push(`Skipped ${escape(nameOf(platform))} (${count(posts, 'post', 'posts')})${needs.length ? `: needs ${needs.map(escape).join(', ')}` : ''}`);
  if (failed.count) lines.push(`Failed, read again next week when still in time: ${ids(failed)}`);
  for (const { id, needs } of refused) lines.push(`\`${escape(id)}\` needs ${needs.map(escape).join(', ')}`);
  if (missed) lines.push(`Missed in the last 14 days, no longer readable: ${missed}`);
  if (unreadable.count) lines.push(`Cannot be read: ${ids(unreadable)}`);
  lines.push(`Learnings: ${learnings.confirmed} confirmed, ${count(learnings.candidate, 'candidate', 'candidates')}, ${learnings.expired} expired`);
  if (summary.warnings) lines.push(`${count(summary.warnings, 'warning', 'warnings')} in the run log`);
  if (runUrl) lines.push(link(runUrl, 'Workflow run'));
  return lines.join('\n');
}

const PLACEMENTS = {
  text: 'already at the end of the text',
  in_text: 'already in the text',
  preview: 'paste it in the post to get the link preview',
  reply: 'in the reply to your own post',
  none: 'not in the post (no clickable link)'
};

const block = (text) => `\`\`\`${escape(String(text ?? '').trim().replaceAll('```', "'''"))}\`\`\``;

/**
 * Manual-channel message from an ai-skills manual package (`social-manual-package/v1`, written by the publisher in
 * manual mode): the text to paste, the self-reply (X), the link and where it goes, the AI label, and the issue link.
 */
export function manualMessage({ pkg, issueUrl, issueNumber, trigger = '' }) {
  const name = escape(nameOf(pkg.platform));
  const when = pkg.publish_at ?? `${pkg.date ?? ''} (next run)`;
  const what = trigger === 'repeat' ? 'time to post again (repeat, a new post)' : trigger === 'extra' ? 'time to post now (extra, outside its date)' : 'time to post';
  const lines = [`*${name}: ${what}* \`${escape(pkg.item_id)}\` (${escape(pkg.type ?? '')}), planned for ${escape(when)}. Post it by hand; the media follow in the thread.`];
  if (pkg.title) lines.push(`Title: ${escape(pkg.title)}`);
  if (pkg.text) lines.push(`Text to paste:\n${block(pkg.text)}`);
  if (pkg.reply) lines.push(`Then reply to your own post with:\n${block(pkg.reply)}`);
  if (pkg.link) lines.push(`Link (${escape(PLACEMENTS[pkg.link_placement] ?? pkg.link_placement ?? 'link')}): ${escape(pkg.link)}`);
  if (pkg.ai_label) lines.push("Turn on the platform's AI-generated content label.");
  lines.push(link(pkg.review_issue || issueUrl, `Review issue #${issueNumber}`));
  return lines.join('\n');
}

/** Published-channel message when a rotated refresh token could not be saved: the platform needs a new authorization. */
export function reauthorizeMessage({ platform, issueUrl, issueNumber, runUrl = '' }) {
  const name = escape(nameOf(platform));
  const lines = [`*${name}: re-authorization needed* The refresh token was rotated but could not be saved to the repository secret, so ${name} publishing stops until someone authorizes the app again and updates the secret.`];
  lines.push([link(issueUrl, `issue #${issueNumber}`), runUrl ? link(runUrl, 'run') : ''].filter(Boolean).join(' | '));
  return lines.join('\n');
}

/** Published-channel notice: Threads refreshed its token but it could not be saved (the stored one still works). */
export function tokenNotSavedMessage({ platform, issueUrl, issueNumber, runUrl = '' }) {
  const name = escape(nameOf(platform));
  return [`*${name}: token not saved* The access token was refreshed but could not be saved to the repository secret. The stored token keeps working until it expires; check the secrets GitHub App so the next refresh is saved.`, [link(issueUrl, `issue #${issueNumber}`), runUrl ? link(runUrl, 'run') : ''].filter(Boolean).join(' | ')].join('\n');
}

/** Published-channel reminder: the stored token expires soon and was not refreshed. */
export function tokenExpiryMessage({ platform, days, issueUrl, issueNumber, runUrl = '' }) {
  const name = escape(nameOf(platform));
  return [`*${name}: token expires in about ${Math.max(0, Math.floor(days))} days* It could not be refreshed and saved. Refresh or re-authorize it and update the secret before it expires, or ${name} publishing stops.`, [link(issueUrl, `issue #${issueNumber}`), runUrl ? link(runUrl, 'run') : ''].filter(Boolean).join(' | ')].join('\n');
}
