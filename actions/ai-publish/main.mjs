#!/usr/bin/env node
// `prepare` writes what the agent's read-only token cannot read (closing issues, failed check logs) next to the
// repository bundle. `publish` validates the agent's queued GitHub requests against the workflow's `allow` lines, pushes
// its commits (push.sh), and sends the requests with the GitHub App token. Nothing is written when any request is
// refused.
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createClient } from '../ai-delivery/github.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const METHODS = ['POST', 'PATCH', 'PUT', 'DELETE'];
export const MAX_BODY = 256 * 1024;
export const MAX_TOTAL = 1024 * 1024;
const MAX_LOG = 200 * 1024;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const fail = (message) => {
  throw new Error(message);
};

// `METHOD path [field=value | !field ...]`, or `POST graphql mutation=a,b`. Placeholders are filled from `values`;
// `{id}` stays a numeric wildcard.
export function parseRules(text = '', values = {}) {
  const rules = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [method, path, ...extras] = line.split(/\s+/);
    if (!METHODS.includes(method) || !path) fail(`Invalid allow line: ${line}`);
    const fill = (value) => value.replace(/\{(repo|pr|head)\}/g, (match, name) => {
      if (!values[name]) fail(`Allow line needs ${match}, which this run does not have: ${line}`);
      return values[name];
    });
    if (path === 'graphql') {
      const mutations = extras.find((extra) => extra.startsWith('mutation='))?.slice('mutation='.length).split(',').filter(Boolean) ?? [];
      if (method !== 'POST' || mutations.length === 0 || !mutations.every((name) => NAME.test(name))) fail(`Invalid GraphQL allow line: ${line}`);
      rules.push({ method, graphql: true, mutations, line });
      continue;
    }
    const pattern = fill(path).split('/').map((segment) => {
      if (segment === '{id}') return '[1-9][0-9]*';
      if (segment === '{name}') return '[A-Za-z0-9._~%-]+';
      if (!/^[A-Za-z0-9._~%-]+$/.test(segment)) fail(`Invalid path in allow line: ${line}`);
      return segment.replace(/[.]/g, '\\.');
    }).join('/');
    const pins = {};
    const forbidden = [];
    for (const extra of extras) {
      if (extra.startsWith('!') && NAME.test(extra.slice(1))) forbidden.push(extra.slice(1));
      else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(extra)) pins[extra.slice(0, extra.indexOf('='))] = fill(extra.slice(extra.indexOf('=') + 1));
      else fail(`Invalid field in allow line: ${line}`);
    }
    rules.push({ method, path: new RegExp(`^${pattern}$`), pins, forbidden, line });
  }
  return rules;
}

// The only GraphQL documents publish sends, byte for byte, with each thread id a named `ID!` variable. ai-outbox writes
// exactly these, so no query is ever parsed: anything else (another document, a literal id, an extra variable) is refused.
export const MUTATIONS = JSON.parse(readFileSync(join(here, 'mutations.json'), 'utf8'));

// The canonical mutation a GraphQL body is, with its checked variables, or an error.
export function canonicalMutation(body) {
  const query = typeof body?.query === 'string' ? body.query.trim() : null;
  const name = Object.keys(MUTATIONS).find((key) => MUTATIONS[key].query === query);
  if (!name) return { error: 'GraphQL body is not one of the supported mutations (queue it with ai-outbox resolve-thread or reply-thread)' };
  const variables = body.variables;
  if (!variables || typeof variables !== 'object' || Array.isArray(variables)) return { error: `GraphQL ${name} needs its variables` };
  const expected = Object.keys(MUTATIONS[name].variables);
  const keys = Object.keys(variables);
  if (keys.length !== expected.length || !expected.every((key) => keys.includes(key))) return { error: `GraphQL ${name} takes exactly the variables ${expected.join(', ')}` };
  if (!expected.every((key) => typeof variables[key] === 'string' && variables[key] !== '')) return { error: `GraphQL ${name} variables must be non-empty strings` };
  const threads = expected.filter((key) => MUTATIONS[name].variables[key] === 'ID').map((key) => variables[key]);
  return { name, query: MUTATIONS[name].query, variables: Object.fromEntries(expected.map((key) => [key, variables[key]])), threads };
}

export function checkRequest(request, rules) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return { error: 'not a JSON object' };
  const { method, path } = request;
  const body = request.body ?? null;
  if (!METHODS.includes(method)) return { error: 'unsupported method' };
  if (typeof path !== 'string' || !/^[A-Za-z0-9._~%/-]+$/.test(path) || path.includes('..') || path.startsWith('/')) return { error: `invalid path (${String(path ?? '').length} characters)` };
  if (body !== null && (typeof body !== 'object' || Array.isArray(body))) return { error: 'the body is not a JSON object' };
  const size = Buffer.byteLength(JSON.stringify(body ?? {}));
  if (size > MAX_BODY) return { error: `the body has ${size} bytes, more than ${MAX_BODY}` };
  if (path === 'graphql') {
    const mutation = canonicalMutation(body);
    if (mutation.error) return { error: mutation.error };
    if (!rules.some((item) => item.graphql && item.method === method && item.mutations.includes(mutation.name))) return { error: `GraphQL ${mutation.name} is not allowed` };
    return { request: { method, path, body: { query: mutation.query, variables: mutation.variables }, threads: mutation.threads }, size };
  }
  const reasons = [];
  for (const rule of rules) {
    if (rule.graphql || rule.method !== method || !rule.path.test(path)) continue;
    const normalized = { ...(body ?? {}) };
    const forbidden = rule.forbidden.find((field) => field in normalized);
    if (forbidden) {
      reasons.push(`field ${forbidden} is not allowed`);
      continue;
    }
    const mismatch = Object.entries(rule.pins).find(([field, value]) => field in normalized && String(normalized[field]) !== value);
    if (mismatch) {
      reasons.push(`field ${mismatch[0]} must be ${mismatch[1]}`);
      continue;
    }
    for (const [field, value] of Object.entries(rule.pins)) normalized[field] = value;
    return { request: { method, path, body: body === null && Object.keys(rule.pins).length === 0 ? null : normalized }, size };
  }
  return { error: `${method} ${path} is not allowed${reasons.length ? ` (${reasons.join('; ')})` : ''}` };
}

const THREAD_QUERY = `query($id: ID!) {
  node(id: $id) {
    ... on PullRequestReviewThread { pullRequest { number repository { nameWithOwner } } }
  }
}`;

// Every comment an update targets, and every review thread a mutation targets, must belong to this pull request; a
// comment must also be the App's own. Checked with the App token before anything is sent.
export async function scopeViolations(requests, api, { repo, pr, bot }) {
  const errors = [];
  for (const request of requests) {
    const issueComment = new RegExp(`^repos/${repo.replaceAll('.', '\\.')}/issues/comments/([0-9]+)$`).exec(request.path);
    const reviewComment = new RegExp(`^repos/${repo.replaceAll('.', '\\.')}/pulls/comments/([0-9]+)$`).exec(request.path);
    if (issueComment || reviewComment) {
      if (!pr || !bot) {
        errors.push(`${request.name}: a comment update needs pr-number and app-slug`);
        continue;
      }
      const kind = issueComment ? 'issues' : 'pulls';
      let data;
      try {
        ({ data } = await api.request('GET', `/repos/${repo}/${kind}/comments/${(issueComment ?? reviewComment)[1]}`));
      } catch (error) {
        errors.push(`${request.name}: could not read the comment (${error.status ?? 'error'})`);
        continue;
      }
      const owner = issueComment ? data?.issue_url : data?.pull_request_url;
      if (!String(owner ?? '').endsWith(`/repos/${repo}/${kind}/${pr}`)) errors.push(`${request.name}: the comment is not on pull request #${pr}`);
      else if (data?.user?.login !== bot) errors.push(`${request.name}: the comment is not by ${bot}`);
      continue;
    }
    if (request.path !== 'graphql') continue;
    if (!pr || !request.threads?.length) {
      errors.push(`${request.name}: the GraphQL mutation names no review thread of pull request #${pr || '?'}`);
      continue;
    }
    for (const id of request.threads) {
      let node;
      try {
        ({ node } = await api.graphql(THREAD_QUERY, { id }));
      } catch (error) {
        errors.push(`${request.name}: could not read its review thread (${error.status ?? 'error'})`);
        continue;
      }
      if (node?.pullRequest?.repository?.nameWithOwner !== repo || String(node?.pullRequest?.number) !== pr) {
        errors.push(`${request.name}: its review thread is not on pull request #${pr}`);
      }
    }
  }
  return errors;
}

// Regular files only: a link or anything else in the artifact is refused, and a file's content is never printed.
export function readRequests(dir) {
  const folder = join(dir, 'requests');
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .sort()
    .map((name) => {
      const file = join(folder, name);
      const stat = lstatSync(file);
      if (!/^[A-Za-z0-9._-]+\.json$/.test(name) || !stat.isFile()) return { name: name.replace(/[^A-Za-z0-9._-]/g, '?'), error: 'not a regular .json file' };
      try {
        return { name, value: JSON.parse(readFileSync(file, 'utf8')) };
      } catch {
        return { name, error: `not valid JSON (${stat.size} bytes)` };
      }
    });
}

// Refuses an artifact holding a link or a special file anywhere.
export function unsafeEntries(dir, base = dir) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) found.push(...unsafeEntries(path, base));
    else if (!stat.isFile()) found.push(path.slice(base.length + 1).replace(/[^A-Za-z0-9._/-]/g, '?'));
  }
  return found;
}

// Every request must be allowed, within the limits, before any is sent.
export function validateRequests(entries, rules, maxRequests = 30) {
  const errors = [];
  if (entries.length > maxRequests) errors.push(`${entries.length} requests queued, more than ${maxRequests}`);
  const requests = [];
  let total = 0;
  for (const entry of entries) {
    if (entry.error) {
      errors.push(`${entry.name}: ${entry.error}`);
      continue;
    }
    const result = checkRequest(entry.value, rules);
    if (result.error) errors.push(`${entry.name}: ${result.error}`);
    else {
      total += result.size;
      requests.push({ name: entry.name, ...result.request });
    }
  }
  if (total > MAX_TOTAL) errors.push(`the requests have ${total} bytes, more than ${MAX_TOTAL}`);
  return { requests, errors };
}

function writeOutputs(env, outputs) {
  if (!env.GITHUB_OUTPUT) return;
  for (const [name, value] of Object.entries(outputs)) appendFileSync(env.GITHUB_OUTPUT, `${name}=${String(value ?? '').replace(/[\r\n]/g, ' ')}\n`);
}

const log = {
  info: (message) => console.log(message),
  warning: (message) => console.log(`::warning::${message.replace(/\r?\n/g, ' ')}`)
};

// Lines a review comment can anchor to, per file and side, from the pull request's file patches.
export function diffLines(files) {
  const lines = new Map();
  for (const file of files ?? []) {
    const sides = { LEFT: new Set(), RIGHT: new Set() };
    lines.set(file.filename, sides);
    let left = 0;
    let right = 0;
    for (const row of (file.patch ?? '').split('\n')) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
      if (hunk) {
        left = Number(hunk[1]);
        right = Number(hunk[2]);
      } else if (row.startsWith('+')) sides.RIGHT.add(right++);
      else if (row.startsWith('-')) sides.LEFT.add(left++);
      else if (row.startsWith(' ')) {
        sides.LEFT.add(left++);
        sides.RIGHT.add(right++);
      }
    }
  }
  return lines;
}

const anchored = (comment, lines) => {
  if (comment.position !== undefined && comment.position !== null) return true;
  const file = lines.get(comment.path);
  const side = comment.side ?? 'RIGHT';
  if (!file || !file[side]?.has(comment.line)) return false;
  if (comment.start_line === undefined || comment.start_line === null) return true;
  return Boolean(file[comment.start_side ?? side]?.has(comment.start_line));
};

// A review whose inline comment points outside the diff is refused whole (422). Keep the review: move those comments
// into its body, with their file and line.
export function anchorReviewComments(body, lines) {
  const comments = Array.isArray(body?.comments) ? body.comments : [];
  const kept = comments.filter((comment) => anchored(comment, lines));
  const moved = comments.filter((comment) => !anchored(comment, lines));
  if (!moved.length) return { body, moved: 0 };
  const notes = moved.map((comment) => {
    const where = comment.start_line ? `${comment.start_line}-${comment.line}` : comment.line;
    return `- \`${comment.path}:${where}\`: ${String(comment.body ?? '').trim()}`;
  });
  const text = [body.body ?? '', '**Comments outside the diff** (their line is not in this pull request\'s diff):', ...notes]
    .filter(Boolean)
    .join('\n\n');
  return { body: { ...body, body: text, comments: kept }, moved: moved.length };
}

export async function publish(env, api, push = runPush) {
  const dir = env.AI_PUBLISH_DIR;
  const repo = env.GITHUB_REPOSITORY;
  const pr = (env.AI_PUBLISH_PR_NUMBER ?? '').trim();
  const head = (env.AI_PUBLISH_HEAD_SHA ?? '').trim();
  if (pr && !/^[1-9][0-9]*$/.test(pr)) fail(`Invalid pull request number '${pr}'.`);
  if (head && !/^[0-9a-f]{40}$/.test(head)) fail(`Invalid head commit '${head}'.`);
  const unsafe = unsafeEntries(dir);
  if (unsafe.length) fail(`Refused the agent result, nothing was published: links or special files in it (${unsafe.join(', ')}).`);
  const max = Number(env.AI_PUBLISH_MAX_REQUESTS || 30);
  const rules = parseRules(env.AI_PUBLISH_ALLOW ?? '', { repo, pr, head });
  const { requests, errors } = validateRequests(readRequests(dir), rules, Number.isInteger(max) && max >= 0 ? max : 30);
  if (errors.length) fail(`Refused the agent result, nothing was published:\n- ${errors.join('\n- ')}`);

  if (pr && head) {
    const { data } = await api.request('GET', `/repos/${repo}/pulls/${pr}`);
    if (data?.head?.sha !== head) fail(`Pull request #${pr} moved from ${head} to ${data?.head?.sha}; nothing was published.`);
  }

  const slug = (env.AI_PUBLISH_APP_SLUG ?? '').trim();
  const scope = await scopeViolations(requests, api, { repo, pr, bot: slug ? `${slug}[bot]` : '' });
  if (scope.length) fail(`Refused the agent result, nothing was published:\n- ${scope.join('\n- ')}`);

  const outputs = { 'pushed-sha': '', 'base-merged': '', requests: 0 };
  const summary = [];
  if (existsSync(join(dir, 'commits.bundle'))) {
    const result = push(env);
    Object.assign(outputs, result);
    summary.push(`Pushed ${result['pushed-sha']} to ${env.AI_PUBLISH_PUSH_BRANCH}.`);
  }

  let lines = null;
  for (const request of requests) {
    if (request.method === 'POST' && /^repos\/[^/]+\/[^/]+\/pulls\/[0-9]+\/reviews$/.test(request.path) && request.body?.comments?.length) {
      const files = `/${request.path.replace(/\/reviews$/, '/files')}`;
      lines ??= diffLines(api.paginate ? await api.paginate(files) : (await api.request('GET', `${files}?per_page=100`)).data);
      const { body, moved } = anchorReviewComments(request.body, lines);
      request.body = body;
      if (moved) summary.push(`Moved ${moved} review comment(s) outside the diff into the review body.`);
    }
    if (request.path === 'graphql') await api.graphql(request.body.query, request.body.variables);
    else await api.request(request.method, `/${request.path}`, request.body === null ? undefined : request.body);
    outputs.requests += 1;
    summary.push(`Sent ${request.method} ${request.path}.`);
  }
  if (requests.length === 0) summary.push('The agent queued no GitHub request.');
  return { outputs, summary };
}

function runPush(env) {
  const result = join(env.RUNNER_TEMP || dirname(env.AI_PUBLISH_DIR), `ai-publish-push-${process.pid}`);
  rmSync(result, { force: true });
  const run = spawnSync('bash', [join(here, 'push.sh')], { env: { ...env, AI_PUBLISH_RESULT: result }, stdio: 'inherit' });
  if (run.status !== 0) fail('The commits were not pushed; nothing was published.');
  const outputs = {};
  for (const line of readFileSync(result, 'utf8').split('\n')) {
    const index = line.indexOf('=');
    if (index > 0) outputs[line.slice(0, index)] = line.slice(index + 1);
  }
  rmSync(result, { force: true });
  return outputs;
}

const ISSUES_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: 10) {
        nodes { number title body url parent { number title body url } }
      }
    }
  }
}`;

const issueMarkdown = (issue, parentOf) => [
  `# #${issue.number}: ${issue.title}`,
  '',
  `URL: ${issue.url}`,
  ...(parentOf ? [`Parent issue of #${parentOf}.`] : []),
  '',
  issue.body ?? ''
].join('\n');

export async function prepare(env, api) {
  const dir = env.AI_PUBLISH_DIR;
  const repo = env.GITHUB_REPOSITORY;
  const pr = (env.AI_PUBLISH_PR_NUMBER ?? '').trim();
  const sha = (env.AI_PUBLISH_FAILED_LOGS_SHA ?? '').trim();
  const summary = [];
  // Keeps the artifact non-empty when there is nothing to hand over.
  writeFileSync(join(dir, 'prepared-at'), `${new Date().toISOString()}\n`);
  if (env.AI_PUBLISH_CLOSING_ISSUES === 'true') {
    if (!/^[1-9][0-9]*$/.test(pr)) fail('closing-issues needs pr-number.');
    const [owner, name] = repo.split('/');
    const data = await api.graphql(ISSUES_QUERY, { owner, name, number: Number(pr) });
    const nodes = data?.repository?.pullRequest?.closingIssuesReferences?.nodes ?? [];
    mkdirSync(join(dir, 'issues'), { recursive: true });
    for (const issue of nodes) {
      writeFileSync(join(dir, 'issues', `${issue.number}.md`), issueMarkdown(issue));
      if (issue.parent) writeFileSync(join(dir, 'issues', `${issue.parent.number}.md`), issueMarkdown(issue.parent, issue.number));
    }
    summary.push(`Exported ${nodes.length} closing issue(s).`);
  }
  if (sha) {
    if (!/^[0-9a-f]{40}$/.test(sha)) fail(`Invalid commit '${sha}'.`);
    const { data } = await api.request('GET', `/repos/${repo}/commits/${sha}/check-runs?per_page=100&filter=latest`);
    const failed = (data?.check_runs ?? []).filter((run) => ['failure', 'timed_out', 'cancelled'].includes(run.conclusion) && run.app?.slug === 'github-actions');
    mkdirSync(join(dir, 'ci-logs'), { recursive: true });
    for (const run of failed.slice(0, 10)) {
      const file = join(dir, 'ci-logs', `${run.id}-${String(run.name).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80)}.log`);
      try {
        const { data: text } = await api.request('GET', `/repos/${repo}/actions/jobs/${run.id}/logs`);
        const content = typeof text === 'string' ? text : JSON.stringify(text);
        writeFileSync(file, `${run.name} (${run.conclusion}): ${run.html_url}\n\n${content.slice(-MAX_LOG)}`);
      } catch (error) {
        log.warning(`Could not read the log of ${run.name}: ${error.message}`);
      }
    }
    summary.push(`Saved the logs of ${Math.min(failed.length, 10)} failed check run(s).`);
  }
  return { summary };
}

export async function main(env = process.env, api = null, command = process.argv[2]) {
  const client = api ?? createClient({ token: env.GITHUB_TOKEN ?? '', apiUrl: env.GITHUB_API_URL || undefined, graphqlUrl: env.GITHUB_GRAPHQL_URL || '' });
  let result;
  if (command === 'prepare') result = await prepare(env, client);
  else if (command === 'publish') {
    if (!env.GITHUB_TOKEN) fail('publish needs github-token.');
    result = await publish(env, client);
    writeOutputs(env, result.outputs);
  } else fail(`Unsupported command '${command}'.`);
  for (const line of result.summary) log.info(line);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${result.summary.join('\n\n')}\n`);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.log(`::error::${String(error.message).replace(/\r?\n/g, '%0A')}`);
    process.exitCode = 1;
  });
}
