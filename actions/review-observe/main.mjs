#!/usr/bin/env node
// Writes the records of the observation: what v4 would decide next to what v3 decided. It only reads GitHub, and it never
// fails: the work runs in a child process with a time limit, and this process always ends with success.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createClient } from '../ai-delivery/github.mjs';
import { settleReport } from '../pr-gate/review-verdict.mjs';
import { SECOND_PASS, coverage, partsOf, readResult } from '../review-parts/results.mjs';
import { observeGate, v3Decision } from './decide.mjs';
import { PREFIX, VERDICTS, clean, isCoverage, fixArtifact, fixSuffix } from './records.mjs';

const LIMIT_MS = 20_000;
const SHA = /^[0-9a-f]{40}$/;

const read = (file) => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};
const parseJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const readJson = (file) => parseJson(read(file));
const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const secondsSince = (start) => (Number.isNaN(Date.parse(start)) ? null : Math.max(0, Math.round((Date.now() - Date.parse(start)) / 1000)));

// The verdict as the v4 workflow reads it: only an exact last line of the output counts. `problem` says why there is none.
export function readVerdictLine(text) {
  const lines = text.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => line.trim());
  const verdict = /^review-verdict: (approve|changes|partial)$/.exec(lines.at(-1) ?? '')?.[1] ?? '';
  if (verdict) return { verdict, problem: '' };
  if (lines.length === 0) return { verdict, problem: 'no-output' };
  return { verdict, problem: lines.some((line) => line.includes('review-verdict:')) ? 'not-last-line' : 'no-line' };
}

// The failure a partial review names in its `Not covered:` lines, as a word: the text itself stays out of the record.
export function partialCauses(text) {
  const lines = text.split('\n').filter((line) => /^[\s*_>-]*Not covered:/i.test(line));
  const stated = lines.filter((line) => !/Not covered:[\s*_]*none\b/i.test(line));
  if (stated.length === 0) return ['not-stated'];
  const all = stated.join('\n');
  const found = [['timeout', /tim(?:ed|e)[ -]?(?:out|limit)/i], ['access', /\baccess\b|permission|denied|forbidden|unauthori[sz]ed|\b40[134]\b/i], ['diff', /\bdiff\b/i]]
    .filter(([, pattern]) => pattern.test(all)).map(([cause]) => cause);
  return found.length > 0 ? found : ['other'];
}

// Why files of a review in parts are left, from the results themselves.
export function coverageCauses({ missing, invalid, results }) {
  if (missing.length === 0) return [];
  const words = { 'its run failed': 'run-failed', 'it returned no result': 'no-result', 'it returned no readable result': 'no-result' };
  const causes = invalid.map(({ reason }) => words[reason] ?? 'invalid-result');
  if (results.some((result) => result.failure !== null)) causes.push('failure-reported');
  return [...new Set(causes.length > 0 ? causes : ['files-not-reviewed'])];
}

// How many files the results declare as reviewed that the harness did not see the agent open, after each pass.
export function coverageCounts(scope, root, prefix, covered) {
  const again = new Set(covered.secondPass);
  const first = partsOf(scope).map((part) => ({ part, ...readResult(root, prefix, part.id, part.files) })).filter(({ result }) => result);
  const listed = first.filter(({ opened }) => opened).length;
  return {
    files: scope.files.length,
    unopenedFirst: first.flatMap(({ part, result }) => part.files.filter((path) => again.has(path) && result.filesReviewed.includes(path))).length,
    unopenedSecond: covered.unopened.length,
    lists: listed === 0 ? 'none' : listed === first.length ? 'all' : 'some',
    secondPass: again.size === 0 ? 'not-needed' : readResult(root, prefix, SECOND_PASS, covered.secondPass).opened ? 'list' : 'no-list'
  };
}

// Changed files and lines between the two commits, or null. The checkout belongs to a pull request: no command its
// configuration names may run.
function changeSize(base, head, cwd) {
  if (!SHA.test(base ?? '') || !SHA.test(head ?? '')) return null;
  const { status, stdout } = spawnSync('git', ['-c', 'core.fsmonitor=false', 'diff', '--shortstat', '--no-ext-diff', '--no-textconv', `${base}...${head}`], { cwd, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' });
  if (status !== 0) return null;
  const number = (pattern) => Number(pattern.exec(stdout)?.[1] ?? 0);
  return { files: number(/(\d+) files? changed/), additions: number(/(\d+) insertion/), deletions: number(/(\d+) deletion/) };
}

// --- Commands ------------------------------------------------------------------------------------------------------

const COMMANDS = {
  async gate(env, api) {
    const decision = readJson(env.DECISION_FILE);
    const record = decision && await observeGate(decision, { api, repo: env.GITHUB_REPOSITORY, reviewWorkflow: env.REVIEW_WORKFLOW, reviewCheckName: env.REVIEW_CHECK_NAME });
    return { record, name: record && `gate-${record.gate}` };
  },

  agent(env) {
    const usage = readJson(env.USAGE_FILE) ?? {};
    const text = read(env.OUTPUT_FILE);
    const { verdict, problem } = readVerdictLine(text);
    const record = {
      kind: 'agent', pr: Number(env.PR_NUMBER), head: env.HEAD_SHA, role: env.ROLE, part: env.PART ?? '',
      outcome: env.OUTCOME === 'success' ? 'success' : 'failure',
      harness: env.HARNESS || 'claude', timedOut: usage.timedOut ?? null, seconds: usage.seconds ?? null, costUsd: usage.costUsd ?? null, tokens: usage.tokens ?? null,
      size: changeSize(env.BASE_SHA, env.HEAD_SHA, env.GITHUB_WORKSPACE)
    };
    return { record, name: `agent-${env.ROLE}-${env.PART || '1'}`, outputs: { verdict, causes: (verdict === 'partial' ? partialCauses(text) : [problem].filter(Boolean)).join(' ') } };
  },

  coverage(env) {
    const root = join(env.RUNNER_TEMP, 'review-parts');
    const scope = JSON.parse(readFileSync(join(root, 'scope', 'scope.json'), 'utf8'));
    const covered = coverage(scope, join(root, 'parts'), env.PREFIX);
    return { outputs: { causes: coverageCauses(covered).join(' '), coverage: JSON.stringify(coverageCounts(scope, join(root, 'parts'), env.PREFIX, covered)) } };
  },

  review(env) {
    const result = env.STALE === 'true' ? 'stale' : env.RESULT === 'success' ? 'success' : 'failure';
    const said = VERDICTS.includes(env.VERDICT) ? env.VERDICT : '';
    const planned = env.PARTS ? JSON.parse(env.PARTS).length : 1;
    const counts = parseJson(env.COVERAGE);
    const mode = env.IN_PARTS === 'true' ? env.MODE || 'unknown' : 'whole';
    const causes = (env.CAUSES ?? '').split(' ').filter(Boolean);
    const record = {
      kind: 'review', pr: Number(env.PR_NUMBER), head: env.HEAD_SHA, result, mode, parts: planned,
      verdict: result === 'success' ? said || 'missing' : 'none',
      causes: mode === 'person' ? [planned > 1 ? 'over-limit' : 'nothing-to-review'] : causes.length > 0 ? causes : said === 'partial' ? ['unknown'] : [],
      seconds: secondsSince(env.STARTED_AT),
      coverage: isCoverage(counts) ? counts : null
    };
    // The artifact v4 trusts as the proof of a verdict, with the name it gives it.
    const proof = record.verdict === 'missing' || record.verdict === 'none' ? '' : `code-review-verdict-${record.pr}-${record.head}-${env.GITHUB_RUN_ATTEMPT}-${record.verdict}`;
    return { record, name: 'review', outputs: { proof } };
  },

  // A conflict round is not a fix pass for the v4 rules.
  fix(env) {
    if (env.KIND === 'conflict') return {};
    const { state, findings } = env.OUTCOME === 'success' ? settleReport(read(env.OUTPUT_FILE)) : { state: 'failed', findings: 0 };
    const record = { kind: 'fix', pr: Number(env.PR_NUMBER), head: env.HEAD_SHA, state, findings };
    return { record, name: 'fix', artifact: fixArtifact(record.pr, record.head, fixSuffix(record)) };
  }
};

const directory = (env) => join(env.RUNNER_TEMP, 'review-observe');

function write(env, { record, name, artifact, outputs = {} }) {
  const result = { ...outputs };
  if (record) {
    const complete = clean({ schema: 1, run: Number(env.GITHUB_RUN_ID), attempt: Number(env.GITHUB_RUN_ATTEMPT), at: now(), ...record });
    if (!complete) throw new Error('the record is not valid');
    writeFileSync(join(directory(env), 'record.json'), `${JSON.stringify(complete)}\n`);
    result.artifact = artifact ?? `${PREFIX}${name}-${env.GITHUB_RUN_ATTEMPT}`;
    console.log(`Recorded for the observation: ${JSON.stringify(complete)}`);
  }
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, Object.entries(result).map(([key, value]) => `${key}=${value}\n`).join(''));
}

export async function work(env, api = null) {
  const command = COMMANDS[env.COMMAND];
  if (!command) throw new Error('unknown command');
  const client = api ?? createClient({ token: env.GITHUB_TOKEN ?? '', apiUrl: env.GITHUB_API_URL || undefined, graphqlUrl: env.GITHUB_GRAPHQL_URL || '' });
  write(env, await command(env, client));
}

// A gate whose observation was cut short still counts, as one that was not read.
function writeUnread(env, reason) {
  const decision = readJson(env.DECISION_FILE);
  const v3 = decision && v3Decision({ outputs: {}, summary: [], ...decision });
  const head = [decision?.outputs?.head_sha, `${'0'.repeat(40)}`].find((sha) => SHA.test(sha ?? ''));
  if (v3) write(env, { name: `gate-${v3.gate}`, record: { kind: 'gate', gate: v3.gate, pr: v3.pr, head, v3: { decision: v3.decision }, v4: { decision: 'unknown', code: 'unread' }, verdict: 'unknown', reviewRun: 0, unread: [reason] } });
}

export function supervise(env, { limit = LIMIT_MS, script = fileURLToPath(import.meta.url) } = {}) {
  try {
    rmSync(directory(env), { recursive: true, force: true });
    mkdirSync(directory(env), { recursive: true });
    const { status, error } = spawnSync(process.execPath, [script, 'work'], { env, stdio: 'inherit', timeout: limit, killSignal: 'SIGKILL' });
    if (status === 0) return;
    const reason = error?.code === 'ETIMEDOUT' ? 'timeout' : 'internal';
    console.log(`The observation did not finish (${reason}). No decision changes.`);
    if (env.COMMAND === 'gate' && !existsSync(join(directory(env), 'record.json'))) writeUnread(env, reason);
  } catch (error) {
    console.log(`Nothing was recorded for the observation (${error.code ?? error.name}). No decision changes.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'work') {
    work(process.env).catch((error) => {
      console.log(`The observation failed (${error.unread ?? error.code ?? error.name}).`);
      process.exitCode = 1;
    });
  } else {
    supervise(process.env);
  }
}
