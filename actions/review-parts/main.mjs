#!/usr/bin/env node
// The scripted side of a review in parts: what is assigned to whom, what was really covered, and what may be published.
// No command runs or trusts pull request code; see README.md for the job each one belongs to.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createClient } from '../ai-delivery/github.mjs';
import { readRequests, unsafeEntries } from '../ai-publish/main.mjs';
import { buildPrompt } from './prompts.mjs';
import { previousRecord, sealRecord } from './record.mjs';
import { sourceReviews } from './releases.mjs';
import { SECOND_PASS, coverage, extractObject, partsOf, readJson } from './results.mjs';
import { pack, sourceRoots, sourcesNote, unpack } from './sources.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const OUTPUT_NAME = 'ai-harness-output';
const LIST_LIMIT = 50;
const VERDICT = /^review-verdict: (approve|changes|partial)$/;

const fail = (message) => {
  throw new Error(message);
};
const read = (file) => (file && existsSync(file) ? readFileSync(file, 'utf8') : '');
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value)}\n`);
// Paths come from the pull request: they must not break out of a code span or start a workflow command.
const code = (path) => `\`${path.replace(/[`\r\n]/g, '?')}\``;
const listed = (paths) => `${paths.slice(0, LIST_LIMIT).map(code).join(', ')}${paths.length > LIST_LIMIT ? `, and ${paths.length - LIST_LIMIT} more` : ''}`;
const plainLines = (text) => text.replace(/\u001b\[[0-9;]*m/g, '').trimEnd().split('\n');

// The verdict in the last line of an agent's output, or null.
export const verdictOf = (text) => VERDICT.exec(plainLines(text).at(-1).trim())?.[1] ?? null;

async function pullRequest(api, env) {
  const { data } = await api.request('GET', `/repos/${env.GITHUB_REPOSITORY}/pulls/${env.PR_NUMBER}`);
  // A review is of the change against one base branch: the branch may move forward, the pull request may not get another.
  return { data, stale: data.head.sha !== env.HEAD_SHA || Boolean(env.BASE_REF) && data.base.ref !== env.BASE_REF };
}

const staleNotice = (env) => `::notice::Pull request #${env.PR_NUMBER} moved from ${env.HEAD_SHA} or got another base branch: this review is discarded.`;

// --- Trusted job with the App key ----------------------------------------------------------------------------------

export async function readRecord(env, api, log = console.log) {
  const options = { key: env.APP_PRIVATE_KEY, repo: env.GITHUB_REPOSITORY, pull: env.PR_NUMBER, head: env.HEAD_SHA, checkName: env.CHECK_NAME };
  let record = null;
  try {
    record = await previousRecord(api, options);
  } catch (error) {
    log(`::warning::The record of the last complete review could not be read, so every file is reviewed (${error.status ?? error.name}).`);
  }
  log(record ? `The last complete review is of ${record.head}.` : 'No earlier complete review: every file is reviewed.');
  let sources = [];
  try {
    sources = await sourceReviews(api, options);
  } catch (error) {
    log(`::warning::The reviews of the source pull requests are not used, so their files are reviewed again (${error.status ?? String(error.message).replace(/\s+/g, ' ')}).`);
  }
  if (sources.length) log(`${sources.filter((source) => source.approved).length} of ${sources.length} source pull requests have the record of a complete, approving review of their final head.`);
  return { record: record ? JSON.stringify(record) : '', sources: sources.length ? JSON.stringify(sources) : '' };
}

// --- Scope job -----------------------------------------------------------------------------------------------------

function fetchCommits(env, extra = '') {
  const { status } = spawnSync('bash', [join(here, 'fetch.sh')], { env: { ...env, EXTRA_SHAS: extra }, stdio: 'inherit' });
  if (status !== 0) fail('The commits of the pull request could not be prepared.');
}

export function fetchForScope(env, fetch = fetchCommits) {
  const record = env.RECORD ? JSON.parse(env.RECORD) : null;
  const sources = env.SOURCES ? JSON.parse(env.SOURCES) : null;
  fetch(env, [...new Set([record ?? [], sources ?? []].flat().flatMap((review) => [review.base, review.head]))].join(' '));
  const written = (name, value) => {
    if (!value) return '';
    const file = join(env.DIRECTORY, name);
    writeJson(file, value);
    return file;
  };
  return { 'previous-review-path': written('previous-review.json', record), 'source-reviews-path': written('source-reviews.json', sources) };
}

// Who reviews: `person` (no agent starts), `single` (one agent reviews and concludes), or `parts`.
export function plan(env) {
  const scope = JSON.parse(readFileSync(env.SCOPE_PATH, 'utf8'));
  copyFileSync(env.SCOPE_PATH, join(env.DIRECTORY, 'scope.json'));
  copyFileSync(env.RECORD_PATH, join(env.DIRECTORY, 'record.json'));
  const parts = partsOf(scope);
  let mode = parts.length === 1 ? 'single' : 'parts';
  let reason = '';
  if (scope.overLimit) {
    mode = 'person';
    reason = `The change needs ${parts.length} review parts, more than the limit, so no agent reviewed it. A person must review it, split the pull request, or raise maxParts in the review scope configuration of the base branch; then resume.`;
  } else if (!scope.files.length && !scope.excluded.length) {
    mode = 'person';
    reason = 'The pull request changes no file compared with its base branch, so there is nothing to review and nothing was approved. A person must decide what to do with it.';
  }
  return {
    mode,
    reason,
    parts: JSON.stringify(parts.map((part) => part.id)),
    // The names of the part results are unknown to the job that runs the install, so it cannot upload one first.
    prefix: `review-part-${randomBytes(8).toString('hex')}-`,
    'started-at': new Date().toISOString().replace(/\.\d+Z$/, 'Z')
  };
}

// --- Dependency job ------------------------------------------------------------------------------------------------

export async function packSources(env, log = console.log) {
  const roots = sourceRoots(env.SOURCE_PATHS, { home: homedir(), cwd: env.GITHUB_WORKSPACE });
  const result = await pack(roots.filter((root) => root.name), join(env.DIRECTORY, 'sources'));
  log(`Packed ${result.files} dependency files${result.skipped ? `; ${result.skipped} were too large or too many` : ''}.`);
  return {};
}

// --- Agent jobs ----------------------------------------------------------------------------------------------------

async function unpackSources(env, log) {
  const roots = sourceRoots(env.SOURCE_PATHS);
  const names = roots.filter((root) => root.name).map((root) => root.name);
  const file = join(env.DIRECTORY, 'sources-pack', 'sources');
  const target = join(env.RUNNER_TEMP, 'dependency-sources');
  rmSync(target, { recursive: true, force: true });
  if (names.length && existsSync(file)) {
    try {
      await unpack(file, target, names);
    } catch (error) {
      log(`::warning::The dependency sources were refused: ${String(error.message).replace(/\s+/g, ' ')}.`);
    }
  }
  const available = roots.filter((root) => root.name && existsSync(join(target, root.name))).map((root) => ({ label: root.label, directory: join(target, root.name) }));
  const unavailable = roots.filter((root) => !available.some((item) => item.label === root.label)).map((root) => root.label);
  const note = sourcesNote(env.SOURCES_STATUS || 'none', available, unavailable);
  log(note.warn ? `::warning::${note.note}` : note.note);
  return note;
}

export async function prepare(env, api, { log = console.log, fetch = fetchCommits } = {}) {
  const { data, stale } = await pullRequest(api, env);
  if (stale) {
    log(staleNotice(env));
    return { stale };
  }
  if (env.HARNESS === 'opencode' && !env.OPENCODE_MODEL) fail('The opencode harness requires the opencode-model input or the OPENCODE_MODEL variable.');
  fetch(env);

  const agent = env.AGENT;
  const scope = JSON.parse(readFileSync(join(env.DIRECTORY, 'scope', 'scope.json'), 'utf8'));
  const { sourceApproved } = JSON.parse(readFileSync(join(env.DIRECTORY, 'scope', 'record.json'), 'utf8'));
  const directory = join(env.RUNNER_TEMP, 'review-input');
  const resultFile = join(env.RUNNER_TEMP, 'review-result.json');
  rmSync(directory, { recursive: true, force: true });
  rmSync(resultFile, { force: true });
  mkdirSync(directory, { recursive: true });
  writeJson(join(directory, 'scope.json'), scope);
  writeJson(join(directory, 'pull-request.json'), { number: data.number, title: data.title, body: data.body ?? '' });

  let part = null;
  let covered = null;
  if (agent === 'part') part = partsOf(scope).find((item) => item.id === env.PART) ?? fail(`The scope has no part ${env.PART}.`);
  else {
    covered = coverage(scope, join(env.DIRECTORY, 'parts'), env.PREFIX);
    if (agent === SECOND_PASS) part = { id: SECOND_PASS, files: covered.secondPass };
    else if (!covered.results.length) fail(`No reviewer returned a valid result, so there is nothing to conclude: ${covered.invalid.map(({ part, reason }) => `part ${part}: ${reason}`).join('; ')}.`);
    else writeJson(join(directory, 'results.json'), { results: covered.results, missing: covered.missing, invalid: covered.invalid });
  }
  if (part) writeJson(join(directory, 'part.json'), { id: part.id, files: scope.files.filter((file) => part.files.includes(file.path)) });

  const sources = await unpackSources(env, log);
  return {
    stale,
    prompt: buildPrompt({
      agent,
      single: env.MODE === 'single',
      part: part?.id,
      parts: scope.parts.length,
      pull: env.PR_NUMBER,
      repo: env.GITHUB_REPOSITORY,
      directory,
      resultFile,
      empty: scope.files.length === 0,
      release: sourceApproved.length > 0,
      missing: (covered?.missing.length ?? 0) > 0
    }),
    instructions: [env.INSTRUCTIONS, sources.instructions].filter(Boolean).join('\n\n'),
    'result-file': resultFile
  };
}

export function stage(env) {
  const output = read(env.OUTPUT_FILE);
  writeJson(join(env.DIRECTORY, 'status.json'), { schema: 1, part: env.PART, outcome: env.OUTCOME, verdict: output ? verdictOf(output) : null });
  const result = existsSync(env.RESULT_FILE) ? readJson(env.RESULT_FILE) : extractObject(output);
  if (result !== null) writeJson(join(env.DIRECTORY, 'result.json'), result);
  const opened = readJson(env.OPENED_FILES_FILE);
  if (opened !== null) writeJson(join(env.DIRECTORY, 'opened-files.json'), opened);
  return {};
}

// --- Coverage job --------------------------------------------------------------------------------------------------

export function coverageSummary(scope, covered) {
  const count = (severity) => covered.results.flatMap((result) => result.findings).filter((finding) => finding.severity === severity).length;
  const lines = [
    '### Review coverage',
    '',
    `${scope.files.length - covered.missing.length} of ${scope.files.length} files reviewed in ${partsOf(scope).length} part(s). The reviewers reported ${count('critical')} critical, ${count('high')} high, ${count('medium')} medium, and ${count('low')} low findings, before consolidation.`
  ];
  for (const { part, reason } of covered.invalid) lines.push('', `Part ${part} does not count: ${code(reason)}.`);
  if (covered.missing.length) lines.push('', `Not reviewed: ${listed(covered.missing)}.`);
  if (covered.unopened.length) lines.push('', `Declared as reviewed, but not seen being opened: ${listed(covered.unopened)}. They may have been read in another way.`);
  return `${lines.join('\n')}\n`;
}

export async function checkCoverage(env, api, log = console.log) {
  const { stale } = await pullRequest(api, env);
  if (stale) {
    log(staleNotice(env));
    return { stale };
  }
  const scope = JSON.parse(readFileSync(join(env.DIRECTORY, 'scope', 'scope.json'), 'utf8'));
  const root = join(env.DIRECTORY, 'parts');
  const covered = coverage(scope, root, env.PREFIX);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, coverageSummary(scope, covered));
  // One reviewer that covered everything and gave its verdict already concluded the review.
  const [part] = partsOf(scope);
  const status = [join(root, `${env.PREFIX}${part.id}`), root].map((directory) => readJson(join(directory, 'status.json'))).find(Boolean);
  const concluded = env.MODE === 'single' && covered.results.length === 1 && Boolean(status?.verdict);
  return { stale, 'second-pass': covered.secondPass.length > 0, consolidate: covered.secondPass.length > 0 || !concluded };
}

// --- Publish job ---------------------------------------------------------------------------------------------------

const isReview = (request) => request.method === 'POST' && /^repos\/[^/]+\/[^/]+\/pulls\/\d+\/reviews$/.test(request.path ?? '');

// An approval, or its form for a reviewer that cannot approve: five stars with at most a `Ticket:` line.
export function isApproval(body) {
  if (body?.event === 'APPROVE') return true;
  const lines = String(body?.body ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  return lines[0] === '★★★★★' && lines.slice(1).every((line) => line.startsWith('Ticket:')) && !body?.comments?.length;
}

const withoutVerdict = (text) => text.split('\n').filter((line) => !VERDICT.test(line.trim())).join('\n').trim();

// The script writes this line from the coverage, so one an agent wrote would repeat or contradict it.
const withoutNotCovered = (text) => text.split('\n').filter((line) => !/^\W*not covered:/i.test(line)).join('\n').trim();

// What may be published. The coverage computed here decides, never the text of an agent: with a file left, no approval
// goes out and the verdict is `partial`. An agent that contradicts itself publishes nothing.
//
// An approval also stops at a critical or high finding that its reviewer confirmed, unless the text of the concluding
// agent names the id of the finding next to a reason: dropping it in silence is not a conclusion.
export function settle({ requests, output, missing, unreadable = new Map(), findings = [], repo, pull }) {
  const agentVerdict = verdictOf(output) ?? fail('The agent gave no `review-verdict:` line, so nothing is published.');
  const reviews = requests.filter(isReview);
  if (reviews.length > 1) fail(`The agent queued ${reviews.length} reviews instead of one, so nothing is published.`);
  for (const review of reviews) if (typeof review.body?.body === 'string') review.body.body = withoutVerdict(review.body.body);
  const said = [...plainLines(output), ...String(reviews[0]?.body?.body ?? '').split('\n')];
  const isSettled = ({ id }) => said.some((line) => {
    const at = line.search(new RegExp(`(?<![\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`));
    return at >= 0 && (line.slice(0, at) + line.slice(at + id.length)).match(/\p{L}{2,}/gu)?.length >= 3;
  });
  const open = agentVerdict === 'approve' ? findings.filter((finding) => finding.confirmed && ['critical', 'high'].includes(finding.severity) && !isSettled(finding)) : [];
  if (!missing.length && !open.length) {
    if (reviews.length && isApproval(reviews[0].body) !== (agentVerdict === 'approve')) fail(`The agent's verdict is ${agentVerdict}, but the review it queued says otherwise, so nothing is published.`);
    return { requests, output, verdict: agentVerdict };
  }
  let [review] = reviews;
  const result = [...requests];
  if (!review) {
    review = { method: 'POST', path: `repos/${repo}/pulls/${pull}/reviews`, body: { event: 'COMMENT', body: 'This review is incomplete.' } };
    result.push(review);
  }
  if (review.body.event === 'APPROVE' && !review.body.body) review.body.body = '★★★★★';
  review.body.event = 'COMMENT';
  const left = missing.filter((path) => !unreadable.has(path));
  const reasons = [
    ...(left.length ? [`${listed(left)} (no reviewer returned a valid result for them after two passes)`] : []),
    ...(unreadable.size ? [`${listed([...unreadable.keys()])} (no agent can read them in full: ${[...new Set(unreadable.values())].join(', ')})`] : [])
  ];
  const notes = [
    ...(missing.length ? [`Not covered: ${reasons.join('; ')}`] : []),
    ...(open.length ? [`Confirmed by a reviewer, but neither published nor refused with a reason: ${open.slice(0, LIST_LIMIT).map(({ id, severity, path, title }) => `${code(id)} (${severity}) in ${code(path)}: ${code(title)}`).join('; ')}`] : [])
  ];
  review.body.body = [withoutNotCovered(review.body.body ?? ''), ...notes].filter(Boolean).join('\n\n');
  const text = withoutNotCovered(plainLines(output).slice(0, -1).join('\n'));
  return { requests: result, output: `${[text, ...notes].join('\n')}\nreview-verdict: partial\n`, verdict: 'partial' };
}

export async function conclude(env, api, log = console.log) {
  const { stale } = await pullRequest(api, env);
  if (stale) {
    log(staleNotice(env));
    return { stale };
  }
  const scopeDirectory = join(env.DIRECTORY, 'scope');
  const scope = JSON.parse(readFileSync(join(scopeDirectory, 'scope.json'), 'utf8'));
  const record = JSON.parse(readFileSync(join(scopeDirectory, 'record.json'), 'utf8'));
  if (scope.head !== env.HEAD_SHA || record.head !== env.HEAD_SHA) fail('The scope is of another commit.');
  const agent = join(env.DIRECTORY, 'agent');
  if (unsafeEntries(agent).length) fail('The agent result has links or special files, so nothing is published.');
  const entries = readRequests(agent);
  const broken = entries.find((entry) => entry.error);
  if (broken) fail(`The agent queued an invalid request (${broken.name}: ${broken.error}), so nothing is published.`);

  const covered = coverage(scope, join(env.DIRECTORY, 'parts'), env.PREFIX);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, coverageSummary(scope, covered));
  if (covered.unopened.length) log(`::warning::${covered.unopened.length} file(s) declared as reviewed were not seen being opened; see the job summary.`);
  const settled = settle({
    requests: entries.map((entry) => entry.value),
    output: read(join(agent, 'files', OUTPUT_NAME)),
    missing: covered.missing,
    unreadable: covered.unreadable,
    findings: covered.results.flatMap((result) => result.findings),
    repo: env.GITHUB_REPOSITORY,
    pull: env.PR_NUMBER
  });

  const final = join(env.DIRECTORY, 'final');
  mkdirSync(join(final, 'requests'), { recursive: true });
  mkdirSync(join(final, 'files'), { recursive: true });
  settled.requests.forEach((request, index) => writeJson(join(final, 'requests', `${String(index + 1).padStart(4, '0')}.json`), request));
  writeFileSync(join(final, 'files', OUTPUT_NAME), settled.output);
  const text = settled.verdict === 'partial' ? '' : sealRecord({ ...record, complete: true, verdict: settled.verdict }, { key: env.APP_PRIVATE_KEY, repo: env.GITHUB_REPOSITORY, pull: env.PR_NUMBER });
  if (settled.verdict !== 'partial' && !text) log('::notice::The review record is too large to keep, so the next review reads every file.');
  log(`Review verdict: ${settled.verdict}.`);
  return { stale, verdict: settled.verdict, record: text };
}

// --- Command -------------------------------------------------------------------------------------------------------

const COMMANDS = { 'read-record': readRecord, fetch: fetchForScope, plan, 'pack-sources': packSources, prepare, stage, coverage: checkCoverage, conclude };
const NEEDS_API = new Set(['read-record', 'prepare', 'coverage', 'conclude']);

export async function main(env = process.env, api = null) {
  const run = COMMANDS[env.COMMAND] ?? fail(`Unsupported command '${env.COMMAND}'. Use ${Object.keys(COMMANDS).join(', ')}.`);
  if (NEEDS_API.has(env.COMMAND)) {
    if (!/^[1-9][0-9]*$/.test(env.PR_NUMBER ?? '') || !/^[0-9a-f]{40}$/.test(env.HEAD_SHA ?? '')) fail('pr-number and head-sha are required.');
    api ??= createClient({ token: env.GITHUB_TOKEN ?? '', apiUrl: env.GITHUB_API_URL || undefined, graphqlUrl: env.GITHUB_GRAPHQL_URL || '' });
  }
  const outputs = await (NEEDS_API.has(env.COMMAND) ? run(env, api) : run(env));
  if (env.GITHUB_OUTPUT) {
    for (const [name, value] of Object.entries(outputs)) {
      const delimiter = `END_${randomBytes(16).toString('hex')}`;
      appendFileSync(env.GITHUB_OUTPUT, `${name}<<${delimiter}\n${value ?? ''}\n${delimiter}\n`);
    }
  }
  return outputs;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.log(`::error::${String(error.message).replace(/%/g, '%25').replace(/\r?\n/g, '%0A')}`);
    process.exitCode = 1;
  });
}
