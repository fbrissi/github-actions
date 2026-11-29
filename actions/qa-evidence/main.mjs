#!/usr/bin/env node
// Publishes the screenshots and recordings an AI QA run saved: `prepare` validates them into a private directory that
// the action uploads as an artifact of the run, and `publish` comments on the pull request, and on the open issues it
// closes, with the download link and a caption per file. GitHub's inline attachment upload accepts only a person's
// token (the `gh auth login` OAuth token or a classic personal access token), never a GitHub App installation token,
// so nothing is uploaded inline and nothing is committed to the repository.
//
// The evidence comes from an agent that may be prompt-injected, so it is treated as untrusted: only regular files
// whose bytes are a known image or video format are copied, under generated names, and no file name or caption the
// agent wrote reaches the comment except as plain, reduced text.
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { closingRefs } from '../ai-delivery/main.mjs';
import { createClient } from '../ai-delivery/github.mjs';

export const MARKER = 'qa-evidence';
export const MAX_FILES = 10;
export const MAX_BYTES = 10 * 1024 * 1024;
const MAX_CAPTION = 120;
const MAX_CAPTIONS_BYTES = 16 * 1024;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const NAMES = ['command', 'dir', 'pr-number', 'head-sha', 'result', 'check-name', 'manifest', 'artifact-url', 'retention-days'];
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
// the files to publish and the number of entries it skipped; it never returns the skipped names.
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

export const TYPE_NAMES = { png: 'PNG', jpeg: 'JPEG', gif: 'GIF', webp: 'WebP', mp4: 'MP4', mov: 'MOV', webm: 'WebM' };
const ARTIFACT_URL = /^https:\/\/[^\s/]+\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+\/artifacts\/\d+$/;

export function commentBody(ctx, manifest) {
  const sha = /^[0-9a-f]{7,40}$/i.test(ctx['head-sha']) ? ctx['head-sha'] : '';
  const name = cleanCaption(ctx['check-name']) || 'AI QA';
  const days = /^[1-9][0-9]?$/.test(ctx['retention-days']) ? Number(ctx['retention-days']) : 7;
  const { files = [], skipped = 0 } = manifest;
  const count = `${files.length} ${files.length === 1 ? 'file' : 'files'}`;
  return [
    prMarker(Number(ctx['pr-number'])),
    `**${name} evidence** for ${sha ? `\`${sha.slice(0, 7)}\`` : 'this commit'} (${verdictText(ctx.result)})${ctx.runUrl ? `, [run](${ctx.runUrl})` : ''}.`,
    '',
    `[Download the ${count}](${ctx['artifact-url']}) (a zip, kept up to ${days} days; it needs read access to the repository).`,
    '',
    ...files.map((file) => `- \`${file.name}\` (${TYPE_NAMES[file.type]}): ${file.caption}`),
    ...(skipped > 0 ? ['', `${skipped} saved ${skipped === 1 ? 'entry was' : 'entries were'} left out (not a regular image or video file, an unsupported name, too large, or over the limit of ${MAX_FILES}).`] : []),
    ''
  ].join('\n');
}

// Validates the evidence into a new private directory and writes its manifest there. Returns what the action uploads.
export function prepare(ctx) {
  const privateDir = mkdtempSync(join(ctx.tempDir, 'qa-evidence-'));
  const { files, skipped } = collectEvidence(ctx.dir, privateDir);
  const manifest = { files: files.map((file) => ({ name: file.path.slice(privateDir.length + 1), type: file.type, caption: file.caption })), skipped };
  const manifestFile = join(mkdtempSync(join(ctx.tempDir, 'qa-evidence-manifest-')), 'manifest.json');
  writeFileSync(manifestFile, JSON.stringify(manifest));
  return {
    outputs: { dir: privateDir, count: String(files.length), manifest: manifestFile },
    summary: [`Validated ${files.length} evidence file${files.length === 1 ? '' : 's'}${skipped > 0 ? `; ${skipped} entries left out` : ''}.`]
  };
}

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

export async function publish(ctx, api, log) {
  const prNumber = Number(ctx['pr-number']);
  if (!Number.isInteger(prNumber) || prNumber <= 0) throw new Error(`Invalid pull request number '${ctx['pr-number']}'.`);
  if (!ARTIFACT_URL.test(ctx['artifact-url'])) throw new Error(`'artifact-url' must be the URL of an artifact of a run, got '${ctx['artifact-url']}'.`);
  const raw = JSON.parse(readFileSync(ctx.manifest, 'utf8'));
  // The manifest was written by `prepare`, but it is checked again: only generated names, known types, clean captions.
  const files = (raw.files ?? []).filter((file) => /^evidence-[0-9]+\.[a-z0-9]+$/.test(file.name) && TYPE_NAMES[file.type])
    .map((file) => ({ name: file.name, type: file.type, caption: cleanCaption(file.caption) }));
  const manifest = { files, skipped: Number.isInteger(raw.skipped) ? raw.skipped : 0 };
  if (files.length === 0) return { posted: 0, issues: [], summary: ['No evidence to publish.'] };
  const body = commentBody(ctx, manifest);
  const { data: comment } = await api.request('POST', `/repos/${ctx.repo}/issues/${prNumber}/comments`, { body });
  const summary = [`Linked ${files.length} evidence file${files.length === 1 ? '' : 's'} on PR #${prNumber}${comment?.html_url ? `: ${comment.html_url}` : ''}.`];

  // One comment per pull request on each issue, updated by later runs.
  const issueBody = `${body}\nFrom PR #${prNumber}.\n`;
  const author = comment?.user?.login ?? '';
  const issues = [];
  for (const issue of await closingIssues(api, ctx.repo, prNumber, log)) {
    try {
      const existing = author ? (await api.paginate(`/repos/${ctx.repo}/issues/${issue}/comments`))
        .filter((item) => item.user?.login === author && (item.body ?? '').startsWith(prMarker(prNumber)))
        .at(-1) : null;
      if (existing) await api.request('PATCH', `/repos/${ctx.repo}/issues/comments/${existing.id}`, { body: issueBody });
      else await api.request('POST', `/repos/${ctx.repo}/issues/${issue}/comments`, { body: issueBody });
      issues.push(issue);
    } catch (error) {
      log.warning(`Could not post the QA evidence on issue #${issue}: ${error.message}`);
    }
  }
  if (issues.length > 0) summary.push(`Posted it on ${issues.map((issue) => `#${issue}`).join(', ')}.`);
  return { posted: files.length, issues, summary };
}

export const log = {
  info: (message) => console.log(message),
  warning: (message) => console.log(`::warning::${message.replace(/\r?\n/g, ' ')}`)
};

export async function main(env = process.env, api = null) {
  const ctx = readContext(env);
  let result;
  if (ctx.command === 'prepare') {
    result = prepare(ctx);
  } else if (ctx.command === 'publish') {
    const client = api ?? createClient({ token: env.GITHUB_TOKEN ?? '', apiUrl: env.GITHUB_API_URL || undefined, graphqlUrl: env.GITHUB_GRAPHQL_URL || '' });
    const published = await publish(ctx, client, log);
    result = { outputs: { posted: String(published.posted) }, summary: published.summary };
  } else {
    throw new Error(`Unsupported command '${ctx.command}'. Use prepare or publish.`);
  }
  for (const line of result.summary) log.info(line);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, Object.entries(result.outputs).map(([key, value]) => `${key}=${value}\n`).join(''));
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${result.summary.join('\n\n')}\n`);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.log(`::error::${String(error.message).replace(/\r?\n/g, '%0A')}`);
    process.exitCode = 1;
  });
}
