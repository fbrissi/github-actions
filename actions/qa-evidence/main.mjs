#!/usr/bin/env node
// Attaches the screenshots and recordings an AI QA run saved to the pull request, with the official GitHub CLI upload
// (`gh pr comment --attach`, 2.103.2 or newer for App installation tokens), then puts the same comment, with the
// uploaded links, on the open issues the pull request closes. Nothing is committed to the repository.
//
// The evidence comes from an agent that may be prompt-injected, so it is treated as untrusted: only regular files
// whose bytes are a known image or video format are copied into a private directory and uploaded from there, and no
// file name or caption the agent wrote reaches the comment except as plain, reduced text.
import { execFile } from 'node:child_process';
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { closingRefs } from '../ai-delivery/main.mjs';
import { createClient } from '../ai-delivery/github.mjs';

export const MARKER = 'qa-evidence';
export const MAX_FILES = 10;
export const MAX_BYTES = 10 * 1024 * 1024;
const MAX_CAPTION = 120;
const MAX_CAPTIONS_BYTES = 16 * 1024;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const NAMES = ['dir', 'pr-number', 'head-sha', 'result', 'check-name'];
export const VIDEO_TYPES = ['mp4', 'mov', 'webm'];

export const envName = (name) => `QA_EVIDENCE_${name.toUpperCase().replaceAll('-', '_')}`;

export function readContext(env = process.env) {
  const ctx = Object.fromEntries(NAMES.map((name) => [name, (env[envName(name)] ?? '').trim()]));
  ctx.repo = env.GITHUB_REPOSITORY ?? '';
  ctx.serverUrl = env.GITHUB_SERVER_URL || 'https://github.com';
  ctx.runUrl = env.GITHUB_RUN_ID ? `${ctx.serverUrl}/${ctx.repo}/actions/runs/${env.GITHUB_RUN_ID}` : '';
  ctx.tempDir = env.RUNNER_TEMP || tmpdir();
  return ctx;
}

// The format of a file from its first bytes, never from its name: png, jpeg, gif, webp, mp4, mov, webm, or null.
export function sniffType(bytes) {
  const b = Buffer.from(bytes);
  const ascii = (start, end) => b.subarray(start, end).toString('latin1');
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 6 && ['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return 'gif';
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'webm';
  if (b.length >= 12 && ascii(4, 8) === 'ftyp') return ascii(8, 10) === 'qt' ? 'mov' : 'mp4';
  return null;
}

const EXTENSION = { png: 'png', jpeg: 'jpg', gif: 'gif', webp: 'webp', mp4: 'mp4', mov: 'mov', webm: 'webm' };

// Captions become Markdown alt text: letters, digits, spaces, and basic punctuation only (no `:` or `/`, so no URL), on
// one line.
export const cleanCaption = (text) => String(text ?? '')
  .normalize('NFKC')
  .replace(/[^\p{L}\p{N} .,;!?'"+=%-]+/gu, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, MAX_CAPTION);

// `captions.txt`: `<file name>: <caption>` per line.
export function parseCaptions(text = '') {
  const captions = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const index = line.indexOf(':');
    if (index <= 0) continue;
    const caption = cleanCaption(line.slice(index + 1));
    if (caption) captions.set(line.slice(0, index).trim(), caption);
  }
  return captions;
}

// Reads a regular file through one descriptor opened without following a link (and without blocking on a FIFO), so
// the bytes checked are the bytes uploaded.
export function readEvidenceFile(source) {
  const fd = openSync(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { error: 'not a regular file' };
    if (stat.size === 0 || stat.size > MAX_BYTES) return { error: 'size' };
    const bytes = readFileSync(fd);
    if (bytes.length > MAX_BYTES) return { error: 'size' };
    const type = sniffType(bytes.subarray(0, 16));
    return type ? { type, bytes } : { error: 'not an image or video' };
  } finally {
    closeSync(fd);
  }
}

// Validates the evidence directory and copies each accepted file into `privateDir` under a generated name. Returns
// the files to attach and the number of entries it skipped; it never returns the skipped names.
export function collectEvidence(dir, privateDir, read = readEvidenceFile) {
  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch {
    return { files: [], skipped: 0 };
  }
  if (!dirStat.isDirectory()) return { files: [], skipped: 1 };
  let captions = new Map();
  try {
    const stat = lstatSync(join(dir, 'captions.txt'));
    if (stat.isFile() && stat.size <= MAX_CAPTIONS_BYTES) captions = parseCaptions(readFileSync(join(dir, 'captions.txt'), 'utf8'));
  } catch {
    // no captions
  }
  const files = [];
  let skipped = 0;
  for (const name of readdirSync(dir).sort()) {
    if (name === 'captions.txt') continue;
    if (!SAFE_NAME.test(name) || files.length >= MAX_FILES) {
      skipped += 1;
      continue;
    }
    const index = files.length + 1;
    let result;
    try {
      result = read(join(dir, name));
    } catch {
      result = { error: 'unreadable' };
    }
    if (result.error) {
      skipped += 1;
      continue;
    }
    const path = join(privateDir, `evidence-${index}.${EXTENSION[result.type]}`);
    writeFileSync(path, result.bytes, { flag: 'wx', mode: 0o600 });
    files.push({ path, type: result.type, caption: captions.get(name) || `Evidence ${index}` });
  }
  return { files, skipped };
}

const verdictText = (result) => ({ approved: 'approved', 'changes-required': 'changes required' }[result] ?? 'no verdict');
const prMarker = (pr) => `<!-- ${MARKER} pr=${pr} -->`;

export function commentBody(ctx, files, skipped = 0) {
  const sha = /^[0-9a-f]{7,40}$/i.test(ctx['head-sha']) ? ctx['head-sha'] : '';
  const name = cleanCaption(ctx['check-name']) || 'AI QA';
  const videos = files.filter((file) => VIDEO_TYPES.includes(file.type));
  return [
    prMarker(Number(ctx['pr-number'])),
    `**${name} evidence** for ${sha ? `\`${sha.slice(0, 7)}\`` : 'this commit'} (${verdictText(ctx.result)})${ctx.runUrl ? `: [run](${ctx.runUrl})` : ''}.`,
    // gh takes no alt text on a video, so recordings are captioned here.
    ...(videos.length > 0 ? ['', ...videos.map((file) => `- Recording: ${file.caption}`)] : []),
    ...(skipped > 0 ? ['', `${skipped} saved ${skipped === 1 ? 'entry was' : 'entries were'} not attached (not a regular image or video file, an unsupported name, too large, or over the limit of ${MAX_FILES}).`] : []),
    ''
  ].join('\n');
}

const run = promisify(execFile);
export const runGh = async (args, env) => (await run('gh', args, { env, maxBuffer: 10 * 1024 * 1024, timeout: 5 * 60 * 1000 })).stdout;

const CLOSING_ISSUES = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) { closingIssuesReferences(first: 10) { nodes { number repository { nameWithOwner } } } }
  }
}`;

// The open issues of this repository the pull request closes: linked by GitHub, or named in its body (a pull request
// into a release branch links none).
export async function closingIssues(api, repo, prNumber, log) {
  const [owner, name] = repo.split('/');
  const numbers = new Set();
  try {
    const data = await api.graphql(CLOSING_ISSUES, { owner, repo: name, number: prNumber });
    for (const node of data?.repository?.pullRequest?.closingIssuesReferences?.nodes ?? []) {
      if (node.repository?.nameWithOwner?.toLowerCase() === repo.toLowerCase()) numbers.add(node.number);
    }
  } catch (error) {
    log.warning(`Could not read the issues PR #${prNumber} closes: ${error.message}`);
  }
  const { data: pr } = await api.request('GET', `/repos/${repo}/pulls/${prNumber}`);
  for (const number of closingRefs(pr?.body)) numbers.add(number);
  const open = [];
  for (const number of [...numbers].sort((a, b) => a - b)) {
    try {
      const { data: issue } = await api.request('GET', `/repos/${repo}/issues/${number}`);
      if (issue && !issue.pull_request && issue.state === 'open') open.push(number);
    } catch (error) {
      log.warning(`Could not read issue #${number}: ${error.message}`);
    }
  }
  return open;
}

export async function publish(ctx, api, gh, log) {
  const prNumber = Number(ctx['pr-number']);
  if (!Number.isInteger(prNumber) || prNumber <= 0) throw new Error(`Invalid pull request number '${ctx['pr-number']}'.`);
  const privateDir = mkdtempSync(join(ctx.tempDir, 'qa-evidence-'));
  const { files, skipped } = collectEvidence(ctx.dir, privateDir);
  if (files.length === 0) {
    return { attached: 0, issues: [], summary: [`No evidence to attach${skipped > 0 ? ` (${skipped} entries skipped)` : ''}.`] };
  }
  const bodyFile = join(privateDir, 'comment.md');
  writeFileSync(bodyFile, commentBody(ctx, files, skipped));
  const args = ['pr', 'comment', String(prNumber), '--repo', ctx.repo, '--body-file', bodyFile];
  for (const file of files) args.push('--attach', VIDEO_TYPES.includes(file.type) ? file.path : `${file.path}#${file.caption}`);
  const output = await gh(args);
  const url = /https:\/\/\S+#issuecomment-(\d+)/.exec(output ?? '');
  const summary = [`Attached ${files.length} evidence file${files.length === 1 ? '' : 's'} to PR #${prNumber}${url ? `: ${url[0]}` : ''}${skipped > 0 ? `; ${skipped} skipped` : ''}.`];

  // The issue comments reuse the uploaded links, so each file is uploaded once. One comment per pull request on each
  // issue, updated by later runs.
  const issues = [];
  if (url) {
    const { data: comment } = await api.request('GET', `/repos/${ctx.repo}/issues/comments/${url[1]}`);
    const body = `${comment.body}\n\nFrom PR #${prNumber}.\n`;
    const author = comment.user?.login ?? '';
    for (const issue of await closingIssues(api, ctx.repo, prNumber, log)) {
      try {
        const existing = (await api.paginate(`/repos/${ctx.repo}/issues/${issue}/comments`))
          .filter((item) => item.user?.login === author && (item.body ?? '').startsWith(prMarker(prNumber)))
          .at(-1);
        if (existing) await api.request('PATCH', `/repos/${ctx.repo}/issues/comments/${existing.id}`, { body });
        else await api.request('POST', `/repos/${ctx.repo}/issues/${issue}/comments`, { body });
        issues.push(issue);
      } catch (error) {
        log.warning(`Could not post the QA evidence on issue #${issue}: ${error.message}`);
      }
    }
    if (issues.length > 0) summary.push(`Posted it on ${issues.map((issue) => `#${issue}`).join(', ')}.`);
  } else {
    log.warning('gh did not print the comment URL; the evidence was not copied to the issues.');
  }
  return { attached: files.length, issues, summary };
}

export const log = {
  info: (message) => console.log(message),
  warning: (message) => console.log(`::warning::${message.replace(/\r?\n/g, ' ')}`)
};

export async function main(env = process.env, api = null, gh = null) {
  const ctx = readContext(env);
  const client = api ?? createClient({ token: env.GITHUB_TOKEN ?? '', apiUrl: env.GITHUB_API_URL || undefined, graphqlUrl: env.GITHUB_GRAPHQL_URL || '' });
  const ghEnv = { ...env, GH_TOKEN: env.GITHUB_TOKEN ?? '', GH_PROMPT_DISABLED: '1' };
  const result = await publish(ctx, client, gh ?? ((args) => runGh(args, ghEnv)), log);
  for (const line of result.summary) log.info(line);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `attached=${result.attached}\n`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${result.summary.join('\n\n')}\n`);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.log(`::error::${String(error.message).replace(/\r?\n/g, '%0A')}`);
    process.exitCode = 1;
  });
}
