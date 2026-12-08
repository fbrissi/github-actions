// Optional Slack notifications of the social content workflows: a small Web API client (bot token, `chat.postMessage`,
// `chat.update`, and the `files.getUploadURLExternal` / `files.completeUploadExternal` upload flow) and the pure
// message builders. The token never leaves the Authorization header and never appears in errors or logs.
import { PLATFORM_NAMES } from './social-content.mjs';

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
    async post(text, { threadTs } = {}) {
      const data = await call('chat.postMessage', { channel, text, thread_ts: threadTs, unfurl_links: false, unfurl_media: false });
      return { channel: data.channel ?? channel, ts: data.ts };
    },
    async update(ts, text, { channel: target = channel } = {}) {
      await call('chat.update', { channel: target, ts, text });
    },
    /** Uploads bytes to the channel (in a thread when `threadTs` is set): get an upload URL, send, complete. */
    async upload({ bytes, filename, title, threadTs, comment }) {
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
        channel_id: channel,
        thread_ts: threadTs,
        initial_comment: comment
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
export function reviewMessage({ manifest, issueUrl, issueNumber, commands = {}, approval = null }) {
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

/** Hidden issue comment that records where the review message of a revision was posted, so an approval can mark it. */
export const REVIEW_MARKER = /<!-- social-content:slack-review channel=([A-Za-z0-9_-]+) ts=([0-9.]+) revision=(\d+) -->/;
export const reviewMarker = ({ channel, ts, revision }) => `<!-- social-content:slack-review channel=${channel} ts=${ts} revision=${revision} -->`;

/** The last review marker of a revision in a list of issue comments, or null. */
export function findReviewMarker(comments, revision) {
  let found = null;
  for (const comment of comments ?? []) {
    const match = REVIEW_MARKER.exec(String(comment?.body ?? ''));
    if (match && Number(match[3]) === Number(revision)) found = { channel: match[1], ts: match[2], revision: Number(match[3]) };
  }
  return found;
}

/**
 * Published-channel events of one run: each item whose status changed to `published` (manual hand-overs excluded),
 * `failed`, or `unknown`, and each item whose live check newly reported it missing.
 */
export function transitions(before, manifest) {
  const events = [];
  for (const item of manifest?.items ?? []) {
    const entry = manifest.state?.[item.id];
    const previous = before?.state?.[item.id];
    if (!entry) continue;
    if (entry.status !== previous?.status) {
      if (entry.status === 'published' && !entry.extra?.manual) events.push({ kind: 'published', item, entry });
      else if (entry.status === 'failed' || entry.status === 'unknown') events.push({ kind: entry.status, item, entry });
    } else if (entry.extra?.live_alert_at && !previous?.extra?.live_alert_at) {
      events.push({ kind: 'not-live', item, entry });
    }
  }
  return events;
}

/** One published-channel message: an item went live, failed, may be live, or did not go live. */
export function eventMessage({ platform, event, issueUrl, issueNumber, runUrl = '' }) {
  const name = escape(nameOf(platform));
  const { item, entry } = event;
  const id = `\`${escape(item.id)}\``;
  const issue = link(issueUrl, `issue #${issueNumber}`);
  const run = runUrl ? ` | ${link(runUrl, 'run')}` : '';
  if (event.kind === 'published') {
    const post = entry.url ? ` | ${link(entry.url, 'open post')}` : '';
    return `*${name}: published* ${id} (${escape(item.type ?? '')}) at ${escape(entry.at ?? entry.publish_at ?? '')}\n${escape(headline(item))}\n${issue}${post}`;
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

/** Manual-channel message: the ready-to-paste text (in a code block), title, UTM link, and the issue link. */
export function manualMessage({ platform, item, text, issueUrl, issueNumber }) {
  const name = escape(nameOf(platform));
  const when = item.publish_at ?? item.date ?? '';
  const lines = [`*${name}: time to post* \`${escape(item.id)}\` (${escape(item.type ?? '')}), planned for ${escape(when)}. Post it by hand; the media follow in the thread.`];
  if (item.title) lines.push(`Title: ${escape(item.title)}`);
  const paste = String(text ?? '').trim().replaceAll('```', "'''");
  if (paste) lines.push(`Text to paste:\n\`\`\`${escape(paste)}\`\`\``);
  if (item.link) lines.push(`Link: ${escape(item.link)}`);
  lines.push(link(issueUrl, `Review issue #${issueNumber}`));
  return lines.join('\n');
}

/** Published-channel message when a rotated refresh token could not be saved: the platform needs a new authorization. */
export function reauthorizeMessage({ platform, issueUrl, issueNumber, runUrl = '' }) {
  const name = escape(nameOf(platform));
  const lines = [`*${name}: re-authorization needed* The refresh token was rotated but could not be saved to the repository secret, so ${name} publishing stops until someone authorizes the app again and updates the secret.`];
  lines.push([link(issueUrl, `issue #${issueNumber}`), runUrl ? link(runUrl, 'run') : ''].filter(Boolean).join(' | '));
  return lines.join('\n');
}
