#!/usr/bin/env node
// Deterministic steps of the social content workflows: platform matrix, agent prompt, the /adjust and /aprove gate,
// the Instagram schedule sweep, the publishing report, the adjust report, and the review issue fallback when the
// generate agent did not open one. GitHub calls go through an injected client and ai-skills scripts through an
// injected runner, so every command is testable without network.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient } from '../ai-delivery/github.mjs';
import {
  NATIVE_PLATFORMS,
  PLATFORM_NAMES,
  buildPrompt,
  confirmIssues,
  decodeMarker,
  gateDecision,
  issueDecision,
  isCommandName,
  isRepoPath,
  liveCandidates,
  mergeState,
  parseHeader,
  parsePlatforms,
  pendingIssues,
  profileConfig,
  publishingMode,
  summarize
} from './social-content.mjs';
import { eventMessage, findReviewMarker, manualMessage, reauthorizeMessage, reviewMarker, reviewMessage, runFailureMessage, slackFor, tokenExpiryMessage, tokenNotSavedMessage, transitions } from './slack.mjs';

const NAMES = ['command', 'platforms', 'platform', 'mode', 'start', 'profile', 'issue', 'comment-id', 'slash-command', 'label',
  'drive-root', 'instructions', 'manifest', 'before', 'log', 'outcome', 'save-outcome', 'save-reason', 'always-comment', 'before-revision', 'skills-dir', 'since',
  'agent-outcome', 'issues', 'run-mode', 'publishing', 'slack-approval-channel', 'slack-published-channel', 'slack-manual-channel', 'secret-outcome', 'threads-token-saved', 'threads-token-days-left'];

export const envName = (name) => `SOCIAL_${name.toUpperCase().replaceAll('-', '_')}`;

export function readContext(env = process.env) {
  const ctx = Object.fromEntries(NAMES.map((name) => [name, (env[envName(name)] ?? '').trim()]));
  ctx.instructions = env[envName('instructions')] ?? '';
  ctx.repo = env.GITHUB_REPOSITORY ?? '';
  ctx.issue = ctx.issue.replace(/^#/, '');
  ctx.label = ctx.label || 'marketing-content';
  ctx.profile = ctx.profile || 'docs/ai/social-content.md';
  ctx.outcome = ctx.outcome || 'success';
  ctx['agent-outcome'] = ctx['agent-outcome'] || 'success';
  ctx.cwd = env.GITHUB_WORKSPACE || process.cwd();
  const server = env.GITHUB_SERVER_URL || 'https://github.com';
  ctx.runUrl = env.GITHUB_RUN_ID && ctx.repo ? `${server}/${ctx.repo}/actions/runs/${env.GITHUB_RUN_ID}` : '';
  ctx.issueUrl = (number) => (ctx.repo ? `${server}/${ctx.repo}/issues/${number}` : '');
  // Kept out of the enumerable context so a logged context never shows it.
  Object.defineProperty(ctx, 'slackToken', { value: (env.SLACK_BOT_TOKEN ?? '').trim(), enumerable: false });
  return ctx;
}

const issueNumber = (value) => {
  if (!/^[1-9][0-9]*$/.test(String(value ?? ''))) throw new Error(`'issue' must be an issue number, got '${value}'.`);
  return Number(value);
};

export function writeOutputs(env, outputs) {
  if (!env.GITHUB_OUTPUT) return;
  for (const [name, value] of Object.entries(outputs)) {
    const text = String(value ?? '');
    if (/[\r\n]/.test(text)) {
      const delimiter = `EOF_${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
      appendFileSync(env.GITHUB_OUTPUT, `${name}<<${delimiter}\n${text}\n${delimiter}\n`);
    } else {
      appendFileSync(env.GITHUB_OUTPUT, `${name}=${text}\n`);
    }
  }
}

async function getOrNull(api, path) {
  try {
    return (await api.request('GET', path)).data;
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function comment(api, repo, issue, body) {
  await api.request('POST', `/repos/${repo}/issues/${issue}/comments`, { body });
}

export function matrix(ctx) {
  const { platforms, errors } = parsePlatforms(ctx.platforms);
  if (errors.length) throw new Error(errors.join('\n'));
  return { platforms: JSON.stringify(platforms) };
}

export function prompt(ctx) {
  const result = buildPrompt({
    mode: ctx.mode, platform: ctx.platform, start: ctx.start, profile: ctx.profile, issue: ctx.issue, label: ctx.label,
    driveRoot: ctx['drive-root'], instructions: ctx.instructions
  });
  if (result.errors.length) throw new Error(result.errors.join('\n'));
  return { prompt: result.prompt, instructions: result.instructions };
}

/**
 * Lets an /adjust or /aprove comment through only when a person with write access wrote it on an open review issue.
 * Strangers and bots are only logged; a writer whose command cannot run gets a reply with the reason.
 */
export async function gate(ctx, api, log) {
  const command = ctx['slash-command'];
  if (!isCommandName(command)) throw new Error(`'slash-command' must look like /name, got '${command}'.`);
  const issue = issueNumber(ctx.issue);
  if (!/^[1-9][0-9]*$/.test(ctx['comment-id'])) throw new Error(`'comment-id' must be a number, got '${ctx['comment-id']}'.`);
  const repo = ctx.repo;
  const data = await getOrNull(api, `/repos/${repo}/issues/comments/${ctx['comment-id']}`);
  const login = data?.user?.login ?? '';
  const permission = login && !/\[bot\]$/i.test(login)
    ? await getOrNull(api, `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`)
    : null;
  const issueData = await getOrNull(api, `/repos/${repo}/issues/${issue}`);
  const decision = gateDecision({ comment: data, issue: issueData, permission, command, label: ctx.label, issueNumber: issue, adjust: ctx.mode === 'adjust' });
  if (!decision.allowed) {
    log.notice(`${command} ignored: ${decision.reason}`);
    if (decision.kind === 'issue' && issueData && !issueData.pull_request) {
      await comment(api, repo, issue, `\`${command}\` was not run: ${decision.reason}${ctx.runUrl ? ` ([run](${ctx.runUrl}))` : ''}`);
    }
    return { allowed: 'false', reason: decision.reason, platform: '', batch: '', revision: '', actor: login };
  }
  try {
    await api.request('POST', `/repos/${repo}/issues/comments/${ctx['comment-id']}/reactions`, { content: 'eyes' });
  } catch (error) {
    log.warning(`Could not react to the comment: ${error.message}`);
  }
  log.info(`${command} by ${login} on #${issue}: ${decision.platform} batch ${decision.batch}, revision ${decision.revision}.`);
  return { allowed: 'true', reason: '', platform: decision.platform, batch: decision.batch, revision: String(decision.revision), actor: login };
}

/** Checks a review issue named by a manual run (no comment): open, labeled, with a consistent batch marker. */
export async function target(ctx, api, log) {
  const issue = issueNumber(ctx.issue);
  const issueData = await getOrNull(api, `/repos/${ctx.repo}/issues/${issue}`);
  const decision = issueDecision({ issue: issueData, label: ctx.label, issueNumber: issue, allowClosed: ctx.mode === 'confirm' });
  if (!decision.allowed) {
    log.warning(decision.reason);
    return { allowed: 'false', reason: decision.reason, platform: '', batch: '', revision: '' };
  }
  return { allowed: 'true', reason: '', platform: decision.platform, batch: decision.batch, revision: String(decision.revision) };
}

/** The profile's Parameters config, or null when the profile is missing or has none. */
export function readProfile(ctx) {
  if (!isRepoPath(ctx.profile)) return null;
  return profileConfig(readText(resolve(ctx.cwd, ctx.profile)));
}

/**
 * Approved batches a scheduled run works on, and how (`mode`): `sweep` publishes (or, for a platform in `manual`
 * publishing mode, hands over) the due items of open batches; `confirm`, for Facebook and YouTube in API mode, checks
 * that the items they scheduled natively went live, on open and recently closed issues.
 */
export async function pending(ctx, api, log, { now = Date.now() } = {}) {
  if (!PLATFORM_NAMES[ctx.platform]) throw new Error(`Unknown platform '${ctx.platform}'.`);
  const publishing = publishingMode(readProfile(ctx), ctx.platform);
  if (publishing === 'api' && NATIVE_PLATFORMS.includes(ctx.platform)) {
    const since = new Date(now - 45 * 24 * 60 * 60 * 1000).toISOString();
    const issues = await api.paginate(`/repos/${ctx.repo}/issues?state=all&labels=${encodeURIComponent(ctx.label)}&since=${encodeURIComponent(since)}`);
    const numbers = confirmIssues(issues, { platform: ctx.platform, label: ctx.label, now });
    log.info(numbers.length ? `Scheduled ${ctx.platform} items to confirm live: ${numbers.map((n) => `#${n}`).join(', ')}.` : `No scheduled ${ctx.platform} item is due for a live check.`);
    return { issues: JSON.stringify(numbers), count: String(numbers.length), mode: 'confirm', publishing };
  }
  const issues = await api.paginate(`/repos/${ctx.repo}/issues?state=open&labels=${encodeURIComponent(ctx.label)}`);
  const numbers = pendingIssues(issues, { platform: ctx.platform, label: ctx.label });
  log.info(numbers.length ? `Approved ${ctx.platform} batches to publish: ${numbers.map((n) => `#${n}`).join(', ')}.` : `No approved ${ctx.platform} batch has items left to publish.`);
  return { issues: JSON.stringify(numbers), count: String(numbers.length), mode: 'sweep', publishing };
}

const readJson = (path) => (path && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null);
const readText = (path) => (path && existsSync(path) ? readFileSync(path, 'utf8') : '');

/**
 * Writes the run's manifest back to the issue body without losing what a concurrent run wrote: re-reads the body just
 * before writing and merges per item (see mergeState). When an adjust moved the batch to another revision, nothing is
 * written (`saved=conflict`) and the report leaves the run's results as a note instead.
 */
export async function saveState(ctx, api, log, { run = runNode } = {}) {
  const issue = issueNumber(ctx.issue);
  const ours = readJson(ctx.manifest);
  if (!ours) {
    log.info('No restored manifest; the issue body is unchanged.');
    return { saved: 'skipped', reason: '' };
  }
  if (!ctx['skills-dir']) throw new Error("'skills-dir' is required.");
  const before = readJson(ctx.before) ?? ours;
  const data = await getOrNull(api, `/repos/${ctx.repo}/issues/${issue}`);
  const header = parseHeader(data?.body);
  const live = decodeMarker(data?.body);
  const result = header && live && header.revision !== (live.review?.revision ?? 1)
    ? { action: 'conflict', reason: 'the issue header and marker disagree (an adjust is updating it)' }
    : mergeState({ ours, before, live });
  if (result.action === 'conflict') {
    log.warning(`State of #${issue} not saved: ${result.reason}.`);
    return { saved: 'conflict', reason: result.reason };
  }
  if (result.action === 'unchanged') {
    log.info(`The body of #${issue} already holds this state.`);
    return { saved: 'unchanged', reason: '' };
  }
  const merged = join(dirname(ctx.manifest), 'merged.json');
  writeFileSync(merged, `${JSON.stringify(result.manifest, null, 2)}\n`);
  const args = [join(ctx['skills-dir'], 'social-review', 'scripts', 'review-batch.mjs'), 'issue-body', merged];
  if (existsSync(resolve(ctx.cwd, ctx.profile))) args.push('--profile', ctx.profile);
  const body = run(args, { cwd: ctx.cwd });
  if (body.code !== 0) throw new Error(`Could not render the issue body: ${tail(body.stderr || body.stdout)}`);
  await api.request('PATCH', `/repos/${ctx.repo}/issues/${issue}`, { body: body.stdout });
  log.info(`Saved the state of ${result.changed.length ? result.changed.join(', ') : 'the approval'} in #${issue}.`);
  // The run folder README.md (ai-skills v0.17.0+) shows each item's status; a failed refresh never fails the save.
  const readmeArgs = [args[0], 'readme', merged];
  if (existsSync(resolve(ctx.cwd, ctx.profile))) readmeArgs.push('--profile', ctx.profile);
  const readme = run(readmeArgs, { cwd: ctx.cwd });
  if (readme.code !== 0) log.warning(`The run folder README of #${issue} was not refreshed: ${tail(readme.stderr || readme.stdout)}`);
  return { saved: 'true', reason: '' };
}

/**
 * Published-channel notifications of a run (items that went live, failed, may be live, or did not go live, and a
 * failure no item records), and, after an approval, the approval mark on the review message. Never fails the report.
 */
async function notifyRun(ctx, api, log, { issue, manifest, before, outcome, unattributed, fetch }) {
  const published = slackFor(ctx.slackToken, ctx['slack-published-channel'], { fetch });
  if (published) {
    try {
      const platform = manifest?.platform ?? ctx.platform;
      const events = manifest ? transitions(before, manifest) : [];
      for (const event of events) {
        await published.post(eventMessage({ platform, event, issueUrl: ctx.issueUrl(issue), issueNumber: issue, runUrl: ctx.runUrl }));
      }
      if (unattributed && !events.some((event) => event.kind === 'failed' || event.kind === 'unknown')) {
        const detail = readText(ctx.log).trim().split(/\r?\n/).filter(Boolean).slice(-3).join('\n');
        await published.post(runFailureMessage({ platform, issueUrl: ctx.issueUrl(issue), issueNumber: issue, runUrl: ctx.runUrl, detail }));
      }
    } catch (error) {
      log.warning(`Slack published notification failed: ${error.message}`);
    }
  }
  const approval = manifest?.approval;
  if (ctx['run-mode'] !== 'approve' || outcome !== 'success' || approval?.status !== 'approved') return;
  const channel = slackFor(ctx.slackToken, ctx['slack-approval-channel'], { fetch });
  if (!channel) return;
  try {
    const comments = await api.paginate(`/repos/${ctx.repo}/issues/${issue}/comments`);
    const marker = findReviewMarker(comments, approval.revision ?? manifest.review?.revision ?? 1);
    if (!marker) {
      log.info(`No Slack review message recorded for revision ${approval.revision ?? 1} of #${issue}; nothing to mark.`);
      return;
    }
    const commands = readProfile(ctx)?.review?.commands ?? {};
    await channel.update(marker.ts, reviewMessage({ manifest, issueUrl: ctx.issueUrl(issue), issueNumber: issue, commands, approval }), { channel: marker.channel });
  } catch (error) {
    log.warning(`Slack approval mark failed: ${error.message}`);
  }
}

/**
 * The publisher refreshed X's OAuth 2.0 token (which rotates the refresh token) but the new refresh token could not be
 * saved: the stored secret is dead until someone authorizes again. Says so on the issue and in the published channel.
 */
async function reauthorize(ctx, api, log, { issue, platform, fetch }) {
  const run = ctx.runUrl ? `\n\n[Workflow run](${ctx.runUrl})` : '';
  await comment(api, ctx.repo, issue, `### ${PLATFORM_NAMES[platform] ?? platform} needs a new authorization\n\nThe publisher refreshed the OAuth token, which rotates the refresh token, but the new \`X_REFRESH_TOKEN\` could not be saved to the repository secret, so the stored one no longer works. Authorize the X app again, update the \`X_REFRESH_TOKEN\` secret, and check the secrets GitHub App (Secrets write on this repository) before the next run.${run}\n`);
  const slack = slackFor(ctx.slackToken, ctx['slack-published-channel'], { fetch });
  if (!slack) return;
  try {
    await slack.post(reauthorizeMessage({ platform, issueUrl: ctx.issueUrl(issue), issueNumber: issue, runUrl: ctx.runUrl }));
  } catch (error) {
    log.warning(`Slack re-authorization notice failed: ${error.message}`);
  }
}

/** Days left before the Threads token expires at which a run that could not refresh and save it reminds. */
export const TOKEN_REMINDER_DAYS = 7;

/**
 * Threads long-lived tokens: a refreshed token that could not be saved is only a warning (the stored one works until it
 * expires); a stored token within TOKEN_REMINDER_DAYS of expiry that this run did not replace gets a reminder. Both go to
 * the published channel.
 */
async function threadsToken(ctx, log, { issue, fetch }) {
  const saved = ctx['threads-token-saved'];
  const left = ctx['threads-token-days-left'] === '' ? NaN : Number(ctx['threads-token-days-left']);
  const notices = [];
  const common = { platform: 'threads', issueUrl: ctx.issueUrl(issue), issueNumber: issue, runUrl: ctx.runUrl };
  if (saved === 'failed') {
    log.warning('The refreshed Threads token was not saved; the stored THREADS_ACCESS_TOKEN keeps working until it expires.');
    notices.push(tokenNotSavedMessage(common));
  }
  if (saved !== 'true' && Number.isFinite(left) && left <= TOKEN_REMINDER_DAYS) {
    log.warning(`THREADS_ACCESS_TOKEN expires in about ${Math.max(0, Math.floor(left))} days and was not refreshed; refresh it and update the secret.`);
    notices.push(tokenExpiryMessage({ ...common, days: left }));
  }
  const slack = notices.length ? slackFor(ctx.slackToken, ctx['slack-published-channel'], { fetch }) : null;
  if (!slack) return;
  try {
    for (const text of notices) await slack.post(text);
  } catch (error) {
    log.warning(`Slack Threads token notice failed: ${error.message}`);
  }
}

/** Comments the outcome of a publisher run and closes the issue once every item is done or stale. */
export async function report(ctx, api, log, { fetch = globalThis.fetch } = {}) {
  const issue = issueNumber(ctx.issue);
  const manifest = readJson(ctx.manifest);
  const before = readJson(ctx.before);
  const outcome = ctx.outcome;
  const failedItems = outcome !== 'success' && manifest ? summarize({ manifest, before, outcome }).items : [];
  const runFailed = outcome !== 'success' && ctx.mode !== 'approved' && !failedItems.some((item) => item.error);
  await notifyRun(ctx, api, log, { issue, manifest, before, outcome, unattributed: runFailed, fetch });
  if (ctx['secret-outcome'] === 'failure') await reauthorize(ctx, api, log, { issue, platform: manifest?.platform ?? 'x', fetch });
  await threadsToken(ctx, log, { issue, fetch });
  const run = ctx.runUrl ? `\n\n[Workflow run](${ctx.runUrl})` : '';
  const detail = () => {
    const lines = readText(ctx.log).trim().split(/\r?\n/).filter(Boolean).slice(-3).map((line) => line.slice(0, 300));
    return lines.length ? `\n\n\`\`\`text\n${lines.join('\n').replaceAll('```', "'''")}\n\`\`\`` : '';
  };
  if (ctx['save-outcome'] === 'failure') {
    await comment(api, ctx.repo, issue, `### State not saved\n\nThe publishing state could not be written back to this issue body, so the issue may not show what is already scheduled or published. Fix the cause (see the run) before running or approving this batch again, or items may be published twice.${detail()}${run}\n`);
    return { complete: 'false', commented: 'true' };
  }
  if (ctx['save-outcome'] === 'conflict') {
    const results = manifest ? summarize({ manifest, log: readText(ctx.log), outcome }).body.replace(/^### .*\n\n/, '').replace(/\n(Every item|The publisher stopped)[^\n]*\n?/, '\n') : '';
    await comment(api, ctx.repo, issue, `### State not saved: the batch changed\n\nThis run's results were not written to the issue body because ${ctx['save-reason'] || 'the batch changed while it ran'}. They are listed here so they are not lost: check these items on the platform before approving the batch again.\n\n${results.trim()}${run}\n`);
    return { complete: 'false', commented: 'true' };
  }
  if (ctx.mode === 'approved') {
    const approval = manifest?.approval ?? {};
    const name = PLATFORM_NAMES[manifest?.platform] ?? 'Instagram';
    const how = ctx.publishing === 'manual'
      ? `${name} is published by hand: each scheduled run sends the items whose time has come to the Slack manual channel, ready to paste.`
      : `${name} has no scheduling API, so each scheduled run publishes the items whose date has come.`;
    const body = outcome === 'success' && manifest
      ? `### ${name} batch approved\n\nRevision ${approval.revision ?? 1} was approved by ${approval.by ?? 'a writer'}. ${how}${run}\n`
      : `### Approval not recorded\n\nThe batch was not approved, so nothing will be published.${detail()}\n\nFix the batch with \`/adjust\` or approve the current revision again.${run}\n`;
    await comment(api, ctx.repo, issue, body);
    return { complete: 'false', commented: 'true' };
  }
  if (!manifest) {
    await comment(api, ctx.repo, issue, `### Publishing failed\n\nThe batch was not restored, so nothing was published.${detail()}${run}\n`);
    return { complete: 'false', commented: 'true' };
  }
  const result = summarize({ manifest, before, log: readText(ctx.log), outcome, runUrl: ctx.runUrl });
  const always = ctx['always-comment'] === 'true';
  // A scheduled run that fails the same way again (an Instagram item stays failed with the same error) stays quiet;
  // a failure no item records is always reported.
  const unattributed = outcome !== 'success' && !result.items.some((item) => item.error);
  const noteworthy = always || result.changed || unattributed || result.stale.length > 0 || result.manual.length > 0;
  if (noteworthy) await comment(api, ctx.repo, issue, outcome === 'success' ? result.body : `${result.body.trimEnd()}${detail()}\n`);
  if (result.complete) {
    await api.request('PATCH', `/repos/${ctx.repo}/issues/${issue}`, { state: 'closed', state_reason: 'completed' });
    log.info(`Closed #${issue}: every item is scheduled, published, or stale.`);
  }
  return { complete: String(result.complete), commented: String(noteworthy) };
}

/** Says whether an adjust run produced a new revision, so a silent agent failure is visible on the issue. */
export async function adjustReport(ctx, api) {
  const issue = issueNumber(ctx.issue);
  const before = Number(ctx['before-revision'] || 0);
  const data = await getOrNull(api, `/repos/${ctx.repo}/issues/${issue}`);
  const after = parseHeader(data?.body)?.revision ?? 0;
  const run = ctx.runUrl ? ` ([run](${ctx.runUrl}))` : '';
  let body;
  if (after > before) body = `Adjust finished: the batch is now at revision ${after}. Review it, then comment \`/adjust\` again or approve it.${run}`;
  else if (ctx.outcome === 'success') body = `Adjust finished without a new revision (still ${after || before}). The agent comment above, if any, says what was declined or missing.${run}`;
  else body = `Adjust failed; the batch stays at revision ${after || before}. Check the run, then comment \`/adjust\` again.${run}`;
  await comment(api, ctx.repo, issue, body);
  return { revision: String(after || before), changed: String(after > before) };
}

const MAX_THUMBNAIL_BYTES = 5 * 1024 * 1024;
const MAX_THUMBNAILS = 10;
const IMAGE = /\.(jpe?g|png|gif|webp)$/i;

/** Issue numbers in any form: JSON arrays, `#7`, spaces or commas. */
export const issueList = (text) => [...new Set([...String(text ?? '').matchAll(/[1-9][0-9]*/g)].map((match) => Number(match[0])))];

/** Local preview images of a batch (an item's thumbnail, else its first image), when the batch directory exists. */
export function thumbnails(manifest, batchDir) {
  const files = [];
  for (const item of manifest?.items ?? []) {
    const image = item.thumbnail ?? item.media?.find((media) => media.kind === 'image' || IMAGE.test(media.path ?? ''))?.path;
    if (!image || !IMAGE.test(image)) continue;
    const full = resolve(batchDir, image);
    if (!full.startsWith(`${resolve(batchDir)}/`) || !existsSync(full) || statSync(full).size > MAX_THUMBNAIL_BYTES) continue;
    files.push({ item, path: full });
    if (files.length >= MAX_THUMBNAILS) break;
  }
  return files;
}

/**
 * Posts one approval-channel message per review issue (batch week, revision, captions, issue and Drive links), the
 * thumbnails in its thread, and a hidden comment on the issue that records it so the approval can mark it. Opt-in:
 * without `SLACK_BOT_TOKEN` or the channel it does nothing; a Slack failure only warns.
 */
export async function notifyReview(ctx, api, log, { fetch = globalThis.fetch } = {}) {
  const slack = slackFor(ctx.slackToken, ctx['slack-approval-channel'], { fetch });
  if (!slack) {
    log.info('Slack approval notifications are off (no SLACK_BOT_TOKEN or approval channel).');
    return { notified: '[]' };
  }
  const config = readProfile(ctx);
  const batchesDir = String(config?.batches_dir ?? 'social/batches').replace(/\/+$/, '');
  const numbers = issueList(ctx.issues || ctx.issue);
  const notified = [];
  for (const number of numbers) {
    try {
      const data = await getOrNull(api, `/repos/${ctx.repo}/issues/${number}`);
      const header = parseHeader(data?.body);
      const manifest = decodeMarker(data?.body);
      if (!header || !manifest || manifest.batch_id !== header.batch) {
        log.warning(`#${number} has no readable batch; no Slack message.`);
        continue;
      }
      const issueUrl = data.html_url ?? ctx.issueUrl(number);
      const posted = await slack.post(reviewMessage({ manifest, issueUrl, issueNumber: number, commands: config?.review?.commands ?? {} }));
      const dir = isRepoPath(batchesDir) && isRepoPath(manifest.batch_id) ? resolve(ctx.cwd, batchesDir, manifest.platform, manifest.batch_id) : '';
      for (const file of dir ? thumbnails(manifest, dir) : []) {
        try {
          await slack.upload({ bytes: readFileSync(file.path), filename: file.path.split('/').at(-1), title: file.item.id, threadTs: posted.ts });
        } catch (error) {
          log.warning(`Slack thumbnail of ${file.item.id} failed: ${error.message}`);
        }
      }
      await comment(api, ctx.repo, number, `Sent to Slack for review (revision ${header.revision}).\n\n${reviewMarker({ channel: posted.channel, ts: posted.ts, revision: header.revision })}`);
      notified.push(number);
      log.info(`Slack review message for #${number} posted.`);
    } catch (error) {
      log.warning(`Slack review message for #${number} failed: ${error.message}`);
    }
  }
  return { notified: JSON.stringify(notified) };
}

const saveManifest = (path, manifest) => writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);

/**
 * Manual publishing mode, after the platform publisher ran with `--manual`: it wrote one ai-skills package per due item
 * (`extra.package`, relative to the batch) and recorded the item as `manual`. Sends each newly handed-out package to the
 * Slack manual channel with its media in the thread. A package that cannot be delivered gets its previous state back,
 * with every later one, so the next run hands it out again, and the run fails.
 */
export async function deliverManual(ctx, log, { fetch = globalThis.fetch } = {}) {
  const manifest = readJson(ctx.manifest);
  if (!manifest) throw new Error('No restored manifest to deliver.');
  const before = readJson(ctx.before) ?? { state: {} };
  const slack = slackFor(ctx.slackToken, ctx['slack-manual-channel'], { fetch });
  const issue = issueNumber(ctx.issue);
  const dir = dirname(resolve(ctx.manifest));
  const handed = (manifest.items ?? []).filter((item) => manifest.state?.[item.id]?.status === 'manual' && before.state?.[item.id]?.status !== 'manual');
  if (!handed.length) return {};
  const inside = (path) => {
    const full = resolve(dir, path);
    if (!full.startsWith(`${dir}/`)) throw new Error(`path outside the batch: ${path}`);
    return full;
  };
  for (const [index, item] of handed.entries()) {
    try {
      if (!slack) throw new Error(`${PLATFORM_NAMES[manifest.platform] ?? manifest.platform} is in manual publishing mode, which needs the SLACK_BOT_TOKEN secret and the slack-manual-channel input.`);
      const pkg = JSON.parse(readFileSync(inside(manifest.state[item.id].extra?.package ?? ''), 'utf8'));
      const posted = await slack.post(manualMessage({ pkg, issueUrl: ctx.issueUrl(issue), issueNumber: issue }));
      for (const file of [...(pkg.media ?? []), pkg.thumbnail].filter(Boolean)) {
        const full = inside(file.path);
        if (!existsSync(full)) throw new Error(`${item.id}: media not found: ${file.path}`);
        await slack.upload({ bytes: readFileSync(full), filename: `${item.id}--${file.path.split('/').at(-1)}`, title: `${item.id}: ${file.path.split('/').at(-1)}`, threadTs: posted.ts });
      }
      const entry = manifest.state[item.id];
      manifest.state[item.id] = { ...entry, extra: { ...(entry.extra ?? {}), slack_channel: posted.channel, slack_ts: posted.ts } };
      saveManifest(ctx.manifest, manifest);
      console.log(`sent to Slack: ${item.id}`);
    } catch (error) {
      for (const pending of handed.slice(index)) {
        if (before.state?.[pending.id]) manifest.state[pending.id] = before.state[pending.id];
        else delete manifest.state[pending.id];
      }
      saveManifest(ctx.manifest, manifest);
      throw new Error(`${item.id} was not delivered to Slack, so it and the items after it will be handed out again: ${error.message}`);
    }
  }
  return {};
}

/** Minutes after `publish_at` before an item that is still not live is reported once to the published channel. */
export const LIVE_GRACE_MS = 60 * 60 * 1000;

/**
 * Whether a natively scheduled item is live: `live`, `pending` (not yet), or `unknown` (the check could not tell).
 * YouTube: the public oEmbed endpoint answers 200 only for a public video. Facebook: the Graph API `is_published`
 * (posts) or `published` (Reels) field, read with the Page token.
 */
export async function liveStatus({ platform, item, entry, env, fetch }) {
  const id = entry?.remote_id;
  if (!id) return { status: 'unknown', reason: 'no remote id recorded' };
  if (platform === 'youtube') {
    const watch = `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
    const response = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watch)}`);
    if (response.ok) return { status: 'live', url: entry.url ?? watch };
    if ([401, 403, 404].includes(response.status)) return { status: 'pending' };
    return { status: 'unknown', reason: `YouTube oEmbed HTTP ${response.status}` };
  }
  if (platform === 'facebook') {
    const token = (env.FACEBOOK_PAGE_ACCESS_TOKEN ?? '').trim();
    if (!token) return { status: 'unknown', reason: 'FACEBOOK_PAGE_ACCESS_TOKEN is not set' };
    const version = (env.FACEBOOK_GRAPH_VERSION ?? '').trim() || 'v24.0';
    const field = item.type === 'reel' ? 'published' : 'is_published';
    const response = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(id)}?fields=${field},permalink_url`, { headers: { authorization: `Bearer ${token}` } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) return { status: 'unknown', reason: `Graph API HTTP ${response.status}${data?.error?.code ? ` (code ${data.error.code})` : ''}` };
    if (data[field] === true) return { status: 'live', url: data.permalink_url ? (String(data.permalink_url).startsWith('http') ? data.permalink_url : `https://www.facebook.com${data.permalink_url}`) : entry.url };
    if (data[field] === false) return { status: 'pending' };
    return { status: 'unknown', reason: `Graph API returned no ${field}` };
  }
  return { status: 'unknown', reason: `${platform} has no live check` };
}

/**
 * Live check of a natively scheduled batch (Facebook, YouTube): an item whose `publish_at` passed and that the platform
 * shows as live moves from `scheduled` to `published` (`extra.live_confirmed_at`); one still not live an hour later
 * gets `extra.live_alert_at` once, which the report sends to the published channel. Never calls a publisher.
 */
export async function confirm(ctx, log, { fetch = globalThis.fetch, now = Date.now(), env = process.env } = {}) {
  const manifest = readJson(ctx.manifest);
  if (!manifest) throw new Error('No restored manifest to check.');
  const at = new Date(now).toISOString();
  for (const item of liveCandidates(manifest, now)) {
    const entry = manifest.state[item.id];
    let result;
    try {
      result = await liveStatus({ platform: manifest.platform, item, entry, env, fetch });
    } catch (error) {
      result = { status: 'unknown', reason: error.message };
    }
    if (result.status === 'live') {
      manifest.state[item.id] = { ...entry, status: 'published', url: result.url ?? entry.url ?? null, at, extra: { ...(entry.extra ?? {}), live_confirmed_at: at } };
      console.log(`live: ${item.id} ${result.url ?? ''}`.trim());
    } else if (result.status === 'pending') {
      const late = now - Date.parse(entry.publish_at ?? item.publish_at) >= LIVE_GRACE_MS;
      if (late && !entry.extra?.live_alert_at) {
        manifest.state[item.id] = { ...entry, extra: { ...(entry.extra ?? {}), live_alert_at: at } };
        console.log(`not live: ${item.id}`);
      } else {
        console.log(`not live yet: ${item.id}`);
      }
    } else {
      log.warning(`Live check of ${item.id} skipped: ${result.reason}.`);
    }
  }
  saveManifest(ctx.manifest, manifest);
  return {};
}

export function runNode(args, { cwd }) {
  const child = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { code: child.status ?? 1, stdout: child.stdout ?? '', stderr: child.stderr ?? String(child.error ?? '') };
}

/** Manifests of one platform under the batches directory written at or after `since` (ms since the epoch). */
export function newManifests(root, batchesDir, platform, since) {
  const dir = join(root, batchesDir, platform);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dir, entry.name, 'manifest.json'))
    .filter((path) => existsSync(path) && statSync(path).mtimeMs >= since)
    .sort();
}

const tail = (text) => String(text ?? '').trim().split(/\r?\n/).slice(-5).join(' | ');

async function trackingIssue(api, repo, label, manifest) {
  const recorded = manifest.review?.issue_number;
  const matches = (issue) => {
    const header = parseHeader(issue?.body);
    return issue?.state === 'open' && header?.platform === manifest.platform && header?.batch === manifest.batch_id;
  };
  if (recorded) {
    const issue = await getOrNull(api, `/repos/${repo}/issues/${recorded}`);
    if (matches(issue)) return issue.number;
  }
  const open = await api.paginate(`/repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}`);
  return open.find((issue) => !issue.pull_request && matches(issue))?.number ?? null;
}

async function ensureLabel(api, repo, label) {
  if (await getOrNull(api, `/repos/${repo}/labels/${encodeURIComponent(label)}`)) return;
  try {
    await api.request('POST', `/repos/${repo}/labels`, { name: label, color: '0e8a16', description: 'Social content batch waiting for review' });
  } catch (error) {
    if (error.status !== 422) throw error;
  }
}

/**
 * Fallback after the generate agent: each batch it wrote in this run that no open issue tracks is opened for review
 * here, but only after the copy guard and the manifest validation pass, as the agent would have done.
 */
export async function openReview(ctx, api, log, { run = runNode, now = Date.now() } = {}) {
  const platform = ctx.platform;
  if (!PLATFORM_NAMES[platform]) throw new Error(`Unknown platform '${platform}'.`);
  if (!isRepoPath(ctx.profile)) throw new Error(`profile must be a relative path inside the repository, got '${ctx.profile}'.`);
  const skills = ctx['skills-dir'];
  if (!skills) throw new Error("'skills-dir' is required.");
  const script = (skill, file) => join(skills, skill, 'scripts', file);
  const since = /^[0-9]+$/.test(ctx.since) ? Number(ctx.since) * 1000 : Date.parse(ctx.since);
  if (Number.isNaN(since)) throw new Error(`'since' must be epoch seconds or an ISO date, got '${ctx.since}'.`);
  const options = { cwd: ctx.cwd };

  let batchesDir = 'social/batches';
  if (existsSync(resolve(ctx.cwd, ctx.profile))) {
    const config = run([script('social-review', 'social-manifest.mjs'), 'config', ctx.profile, '--key', 'batches_dir'], options);
    const value = config.stdout.trim();
    if (config.code === 0 && value && value !== 'null') batchesDir = value.replace(/\/+$/, '');
  }
  if (!isRepoPath(batchesDir)) throw new Error(`batches_dir must be a relative path inside the repository, got '${batchesDir}'.`);

  const manifests = newManifests(ctx.cwd, batchesDir, platform, since);
  if (!manifests.length) {
    if (ctx['agent-outcome'] !== 'success') throw new Error(`The ${platform} agent failed and wrote no batch under ${batchesDir}/${platform}; nothing to open.`);
    log.notice(`No new ${platform} batch under ${batchesDir}/${platform}; nothing to open.`);
    return { opened: '[]', tracked: '[]' };
  }

  const opened = [];
  const tracked = [];
  const failures = [];
  for (const path of manifests) {
    const relative = path.slice(ctx.cwd.length + 1);
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      failures.push(`${relative}: unreadable manifest (${error.message})`);
      continue;
    }
    if (manifest.platform !== platform) {
      failures.push(`${relative}: platform is ${manifest.platform}, expected ${platform}`);
      continue;
    }
    const existing = await trackingIssue(api, ctx.repo, ctx.label, manifest);
    if (existing) {
      tracked.push(existing);
      log.info(`${manifest.batch_id} is tracked by #${existing}.`);
      continue;
    }
    log.warning(`The ${platform} agent did not open a review issue for ${manifest.batch_id}; opening it deterministically.`);
    const guard = run([script('copy-guard', 'copy-guard.mjs'), '--manifest', relative, '--profile', ctx.profile], options);
    if (guard.code !== 0) {
      failures.push(`${relative}: the copy guard failed (${tail(guard.stdout || guard.stderr)})`);
      continue;
    }
    const valid = run([script('social-review', 'social-manifest.mjs'), 'validate', relative, '--profile', ctx.profile], options);
    if (valid.code !== 0) {
      failures.push(`${relative}: validation failed (${tail(valid.stderr || valid.stdout)})`);
      continue;
    }
    const uploadArgs = [script('social-review', 'review-batch.mjs'), 'upload', relative, '--profile', ctx.profile];
    if (ctx['drive-root']) uploadArgs.push('--root', ctx['drive-root']);
    const upload = run(uploadArgs, options);
    if (upload.code !== 0) {
      failures.push(`${relative}: the Drive upload failed (${tail(upload.stderr || upload.stdout)})`);
      continue;
    }
    const body = run([script('social-review', 'review-batch.mjs'), 'issue-body', relative, '--profile', ctx.profile], options);
    if (body.code !== 0) {
      failures.push(`${relative}: the issue body failed (${tail(body.stderr)})`);
      continue;
    }
    await ensureLabel(api, ctx.repo, ctx.label);
    const count = manifest.items?.length ?? 0;
    const title = `${PLATFORM_NAMES[platform]}: ${manifest.publication_date} (${count} ${count === 1 ? 'item' : 'items'})`;
    const { data: created } = await api.request('POST', `/repos/${ctx.repo}/issues`, { title, body: body.stdout, labels: [ctx.label] });
    opened.push(created.number);
    const recorded = run([script('social-review', 'review-batch.mjs'), 'set-issue', relative, '--issue', String(created.number), '--url', created.html_url], options);
    const final = recorded.code === 0
      ? run([script('social-review', 'review-batch.mjs'), 'issue-body', relative, '--profile', ctx.profile], options)
      : recorded;
    if (final.code !== 0) {
      failures.push(`${relative}: opened #${created.number} but could not record it in the marker (${tail(final.stderr)})`);
      continue;
    }
    await api.request('PATCH', `/repos/${ctx.repo}/issues/${created.number}`, { body: final.stdout });
    log.info(`Opened #${created.number} for ${manifest.batch_id}.`);
  }
  if (failures.length) throw new Error(`Could not open every ${platform} review issue:\n${failures.join('\n')}`);
  return { opened: JSON.stringify(opened), tracked: JSON.stringify(tracked) };
}

export const log = {
  info: (message) => console.log(message),
  notice: (message) => console.log(`::notice::${String(message).replace(/\r?\n/g, ' ')}`),
  warning: (message) => console.log(`::warning::${String(message).replace(/\r?\n/g, ' ')}`)
};

export async function main(env = process.env, api = null, options = {}) {
  const ctx = readContext(env);
  const client = api ?? createClient({ token: env.GITHUB_TOKEN ?? '', apiUrl: env.GITHUB_API_URL || undefined });
  const commands = {
    matrix: () => matrix(ctx),
    prompt: () => prompt(ctx),
    gate: () => gate(ctx, client, log),
    target: () => target(ctx, client, log),
    'save-state': () => saveState(ctx, client, log, options),
    pending: () => pending(ctx, client, log, options),
    report: () => report(ctx, client, log, options),
    'adjust-report': () => adjustReport(ctx, client),
    'open-review': () => openReview(ctx, client, log, options),
    'notify-review': () => notifyReview(ctx, client, log, options),
    'deliver-manual': () => deliverManual(ctx, log, options),
    confirm: () => confirm(ctx, log, options)
  };
  if (!commands[ctx.command]) throw new Error(`Unsupported command '${ctx.command}'. Use ${Object.keys(commands).join(', ')}.`);
  const outputs = await commands[ctx.command]();
  writeOutputs(env, outputs);
  return outputs;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.log(`::error::${String(error.message).replace(/\r?\n/g, '%0A')}`);
    process.exitCode = 1;
  });
}
