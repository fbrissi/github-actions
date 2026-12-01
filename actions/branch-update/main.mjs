#!/usr/bin/env node
// Brings one branch up to date with another, on demand: `inspect` measures what would change with git (up to date,
// fast-forward, merge, or conflict) and builds the agent prompt; `decide` reads the agent's safe/unsafe verdict; and
// `apply` fast-forwards or merges through the GitHub API, never forcing a ref. Git and GitHub calls are injected so the
// commands are testable.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient } from '../ai-delivery/github.mjs';

const NAMES = [
  'command', 'source', 'target', 'status', 'decision', 'source-sha', 'target-sha', 'merge-base', 'conflicts',
  'dry-run', 'output-file', 'reason', 'mention'
];
const BRANCH = /^(?!\/)(?!.*\/\/)(?!.*\.\.)(?!.*\/$)[A-Za-z0-9._/-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const LIST_LIMIT = 100;
const REASON_LIMIT = 6000;
export const RESULT_LINE = /^\s*branch-update-result:\s*(safe|unsafe)\s*$/gim;

export const envName = (name) => `BRANCH_UPDATE_${name.toUpperCase().replaceAll('-', '_')}`;

export function readContext(env = process.env) {
  const ctx = Object.fromEntries(NAMES.map((name) => [name, (env[envName(name)] ?? '').trim()]));
  ctx.repo = env.GITHUB_REPOSITORY ?? '';
  ctx.actor = env.GITHUB_ACTOR ?? '';
  ctx.temp = env.RUNNER_TEMP || '/tmp';
  ctx.runUrl = env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL || 'https://github.com'}/${ctx.repo}/actions/runs/${env.GITHUB_RUN_ID}` : '';
  return ctx;
}

export function branches(ctx) {
  const source = ctx.source || 'main';
  const target = ctx.target;
  if (!target) throw new Error('The target branch is required.');
  for (const branch of [source, target]) {
    if (!BRANCH.test(branch)) throw new Error(`Invalid branch name '${branch}'.`);
  }
  if (source === target) throw new Error(`The source and target are the same branch '${source}'.`);
  return { source, target };
}

export function runGit(args) {
  try {
    return { code: 0, stdout: execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }) };
  } catch (error) {
    if (typeof error.status !== 'number') throw error;
    return { code: error.status, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
  }
}

function must(git, args) {
  const result = git(args);
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed (${result.code}): ${(result.stderr || result.stdout).trim()}`);
  return result.stdout;
}

const lines = (text) => text.split('\n').map((line) => line.trim()).filter(Boolean);
const capped = (items) => (items.length > LIST_LIMIT ? [...items.slice(0, LIST_LIMIT), `... and ${items.length - LIST_LIMIT} more`] : items);
const bullets = (items) => (items.length ? capped(items).map((item) => `- ${item}`).join('\n') : '- none');
const isAncestor = (git, ancestor, descendant) => git(['merge-base', '--is-ancestor', ancestor, descendant]).code === 0;

// Every conflicting path of a three-way merge, from `git merge-tree --write-tree` (git 2.38+), which merges without
// touching the work tree. Exit status 1 means conflicts; the conflicting paths follow the tree id.
function conflictsOf(git, sourceSha, targetSha) {
  const result = git(['merge-tree', '--write-tree', '--name-only', '--no-messages', targetSha, sourceSha]);
  if (result.code === 0) return [];
  if (result.code !== 1) throw new Error(`git merge-tree failed (${result.code}): ${(result.stderr || '').trim()}. It needs git 2.38 or later.`);
  return [...new Set(lines(result.stdout).slice(1))];
}

export function buildPrompt({ repo, source, target, status, factsFile }) {
  const how = status === 'fast-forward'
    ? `\`${target}\` has no commits of its own, so it would be fast-forwarded to \`${source}\`.`
    : `Both branches have their own commits and git merges them without conflicts, so \`${source}\` would be merged into \`${target}\` with a merge commit.`;
  return [
    `Decide whether it is safe to bring branch \`${source}\` into branch \`${target}\` in ${repo} now. ${how}`,
    `The facts measured by the workflow (commits and files on each side since their merge base, and the files both sides changed) are in ${factsFile}; read it first. The checkout has both branches as origin/${source} and origin/${target}.`,
    'Read the incoming changes with git (`git log`, `git diff`, `git show`) and judge the risk for the work in progress on the target: files both sides changed, dependency manifests and lock files, database migrations and schema, CI and build configuration, public contracts, and changes that look unrelated to what the target is preparing. A clean merge is not enough: say unsafe when the incoming changes would likely break or silently change the target\'s work, or when bringing them in needs a decision by a person.',
    'This run is read-only: never edit files, commit, push, merge, change refs, or call write APIs. The workflow applies the update only after a safe verdict.',
    'Answer in a short report: what comes in, the risks you checked, and your verdict with the reason. End with exactly one final line `branch-update-result: safe` or `branch-update-result: unsafe`.'
  ].join('\n\n');
}

export function inspect(ctx, git = runGit) {
  const { source, target } = branches(ctx);
  must(git, ['fetch', '--no-tags', '--quiet', 'origin', `+refs/heads/${source}:refs/remotes/origin/${source}`, `+refs/heads/${target}:refs/remotes/origin/${target}`]);
  const sourceSha = must(git, ['rev-parse', '--verify', `refs/remotes/origin/${source}^{commit}`]).trim();
  const targetSha = must(git, ['rev-parse', '--verify', `refs/remotes/origin/${target}^{commit}`]).trim();
  const outputs = { status: '', source: source, target: target, 'source-sha': sourceSha, 'target-sha': targetSha, 'merge-base': '', conflicts: '', 'incoming-commits': '0', prompt: '', 'facts-file': '' };

  if (sourceSha === targetSha || isAncestor(git, sourceSha, targetSha)) {
    outputs.status = 'up-to-date';
    return { outputs, summary: [`\`${target}\` already contains \`${source}\` (${sourceSha.slice(0, 7)}): nothing to do.`] };
  }

  const base = must(git, ['merge-base', sourceSha, targetSha]).trim();
  const incoming = lines(must(git, ['log', '--format=%h %s', `${targetSha}..${sourceSha}`]));
  const own = lines(must(git, ['log', '--format=%h %s', `${sourceSha}..${targetSha}`]));
  const incomingFiles = lines(must(git, ['diff', '--name-status', base, sourceSha]));
  const ownFiles = lines(must(git, ['diff', '--name-only', base, targetSha]));
  const incomingPaths = new Set(incomingFiles.map((line) => line.split('\t').pop()));
  const overlap = ownFiles.filter((path) => incomingPaths.has(path));
  const conflicts = isAncestor(git, targetSha, sourceSha) ? [] : conflictsOf(git, sourceSha, targetSha);
  outputs.status = isAncestor(git, targetSha, sourceSha) ? 'fast-forward' : conflicts.length ? 'conflict' : 'merge';
  outputs['merge-base'] = base;
  outputs.conflicts = conflicts.join(' ');
  outputs['incoming-commits'] = String(incoming.length);

  const facts = [
    `# Bring ${source} into ${target}`,
    `- Source \`${source}\`: ${sourceSha}`,
    `- Target \`${target}\`: ${targetSha}`,
    `- Merge base: ${base}`,
    `- Mode: ${outputs.status}`,
    `## Commits coming from ${source} (${incoming.length})`, bullets(incoming),
    `## Files changed on ${source} since the merge base (${incomingFiles.length})`, bullets(incomingFiles),
    `## Commits only on ${target} (${own.length})`, bullets(own),
    `## Files changed on ${target} since the merge base (${ownFiles.length})`, bullets(ownFiles),
    `## Files changed on both sides (${overlap.length})`, bullets(overlap),
    `## Conflicting files (${conflicts.length})`, bullets(conflicts)
  ].join('\n\n');
  const factsFile = join(ctx.temp, 'branch-update-facts.md');
  writeFileSync(factsFile, `${facts}\n`);
  outputs['facts-file'] = factsFile;
  if (outputs.status !== 'conflict') outputs.prompt = buildPrompt({ repo: ctx.repo, source, target, status: outputs.status, factsFile });

  const summary = [`\`${source}\` → \`${target}\`: **${outputs.status}**, ${incoming.length} incoming commit(s), ${own.length} target-only commit(s), ${overlap.length} file(s) changed on both sides.`];
  if (conflicts.length) summary.push(`Conflicting files, so nothing is applied and no agent runs:\n\n${bullets(conflicts)}`);
  return { outputs, summary };
}

// The agent's verdict is its last `branch-update-result:` line; anything else is undecided and never applied.
export function decide(ctx) {
  const file = ctx['output-file'];
  const text = file && existsSync(file) ? readFileSync(file, 'utf8') : '';
  const matches = [...text.matchAll(RESULT_LINE)];
  const decision = matches.length ? matches[matches.length - 1][1].toLowerCase() : 'undecided';
  const report = text.replace(RESULT_LINE, '').trim();
  const reason = report.length > REASON_LIMIT ? `${report.slice(0, REASON_LIMIT)}\n\n(truncated)` : report;
  return { outputs: { decision, reason }, summary: [`Agent verdict: **${decision}**.`] };
}

const human = (login) => login && !/\[bot\]$/i.test(login) && login !== 'github-actions';

async function currentSha(api, repo, branch) {
  const { data } = await api.request('GET', `/repos/${repo}/git/ref/heads/${encodeURIComponent(branch).replaceAll('%2F', '/')}`);
  return data.object.sha;
}

async function write(api, attempt) {
  try {
    return { ok: true, value: await attempt() };
  } catch (error) {
    if ([403, 409, 422].includes(error.status)) return { ok: false, status: error.status, message: error.data?.message ?? error.message };
    throw error;
  }
}

const OUTCOMES = {
  'up-to-date': { failed: false, text: 'already up to date; nothing changed' },
  'fast-forwarded': { failed: false, text: 'fast-forwarded' },
  merged: { failed: false, text: 'merged with a merge commit' },
  'dry-run': { failed: false, text: 'dry run: the update was safe to apply but was not applied' },
  conflict: { failed: true, text: 'not updated: the branches conflict and need a person to merge them' },
  unsafe: { failed: true, text: 'not updated: the agent judged the update unsafe' },
  undecided: { failed: true, text: 'not updated: the agent gave no verdict' },
  stale: { failed: true, text: 'not updated: a branch moved after the inspection; run it again' },
  blocked: { failed: true, text: 'not updated: GitHub refused the update' }
};

export async function apply(ctx, api) {
  const { source, target } = branches(ctx);
  const sourceSha = ctx['source-sha'];
  const targetSha = ctx['target-sha'];
  const status = ctx.status;
  if (!['up-to-date', 'fast-forward', 'merge', 'conflict'].includes(status)) throw new Error(`Unknown inspection status '${status}'.`);
  if (!SHA.test(sourceSha) || !SHA.test(targetSha)) throw new Error('The inspected source and target SHAs are required.');
  const dryRun = ctx['dry-run'] === 'true';
  let result;
  let detail = '';

  if (status === 'up-to-date') {
    result = 'up-to-date';
  } else if (status === 'conflict') {
    result = 'conflict';
    detail = ctx.conflicts ? `Conflicting files: ${ctx.conflicts.split(/\s+/).map((path) => `\`${path}\``).join(', ')}.` : '';
  } else if (ctx.decision !== 'safe') {
    result = ctx.decision === 'unsafe' ? 'unsafe' : 'undecided';
  } else if (await currentSha(api, ctx.repo, source) !== sourceSha || await currentSha(api, ctx.repo, target) !== targetSha) {
    result = 'stale';
  } else if (dryRun) {
    result = 'dry-run';
  } else if (status === 'fast-forward') {
    const done = await write(api, () => api.request('PATCH', `/repos/${ctx.repo}/git/refs/heads/${target}`, { sha: sourceSha, force: false }));
    result = done.ok ? 'fast-forwarded' : 'blocked';
    detail = done.ok ? '' : `GitHub answered ${done.status}: ${done.message}`;
  } else {
    const message = `chore: merge ${source} into ${target}`;
    const done = await write(api, () => api.request('POST', `/repos/${ctx.repo}/merges`, { base: target, head: sourceSha, commit_message: message }));
    if (done.ok) {
      result = 'merged';
      detail = done.value.data?.sha ? `Merge commit ${done.value.data.sha.slice(0, 7)}.` : '';
    } else {
      result = done.status === 409 ? 'conflict' : 'blocked';
      detail = `GitHub answered ${done.status}: ${done.message}`;
    }
  }

  const outcome = OUTCOMES[result];
  const mention = [...new Set([ctx.actor, ...ctx.mention.split(/\s+/)].filter(human))].map((login) => `@${login}`).join(' ');
  const reason = ctx.reason;
  const header = `\`${source}\` (${sourceSha.slice(0, 7)}) → \`${target}\` (${targetSha.slice(0, 7)}): ${outcome.text}.`;
  const body = [
    `<!-- branch-update source=${source} target=${target} -->`,
    `${outcome.failed && mention ? `${mention} ` : ''}${header}${detail ? ` ${detail}` : ''}`,
    reason ? `<details><summary>Agent report</summary>\n\n${reason}\n\n</details>` : '',
    ctx.runUrl ? `Run: ${ctx.runUrl}` : ''
  ].filter(Boolean).join('\n\n');

  // A target that is the head of open pull requests gets the result there too, where its authors look. The update may
  // already be done, so a failed comment only warns: the result must still reach the outputs.
  const warnings = [];
  if (result !== 'up-to-date') {
    try {
      const [owner] = ctx.repo.split('/');
      const { data: pulls } = await api.request('GET', `/repos/${ctx.repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${target}`)}&per_page=100`);
      for (const pull of pulls ?? []) {
        await api.request('POST', `/repos/${ctx.repo}/issues/${pull.number}/comments`, { body });
      }
    } catch (error) {
      warnings.push(`Could not comment the result on the pull requests of ${target}: ${error.message}`);
    }
  }

  return {
    outputs: { result },
    warnings,
    summary: [header, detail, reason ? `### Agent report\n\n${reason}` : ''].filter(Boolean),
    failed: outcome.failed ? `${target}: ${outcome.text}.${detail ? ` ${detail}` : ''}` : ''
  };
}

const COMMANDS = { inspect: (ctx) => inspect(ctx), decide: (ctx) => decide(ctx), apply };

function setOutputs(file, outputs) {
  const text = Object.entries(outputs).map(([key, value]) => {
    const raw = String(value);
    if (!raw.includes('\n')) return `${key}=${raw}\n`;
    const delimiter = `EOF_${randomBytes(12).toString('hex')}`;
    return `${key}<<${delimiter}\n${raw}\n${delimiter}\n`;
  }).join('');
  appendFileSync(file, text);
}

export async function main(env = process.env, api = null) {
  const ctx = readContext(env);
  const command = COMMANDS[ctx.command];
  if (!command) throw new Error(`Unsupported command '${ctx.command}'. Use ${Object.keys(COMMANDS).join(', ')}.`);
  const client = api ?? createClient({ token: env.GITHUB_TOKEN ?? '', apiUrl: env.GITHUB_API_URL || undefined });
  const result = await command(ctx, client);
  for (const warning of result.warnings ?? []) console.log(`::warning::${warning.replace(/\r?\n/g, ' ')}`);
  for (const line of result.summary) console.log(line);
  if (env.GITHUB_OUTPUT) setOutputs(env.GITHUB_OUTPUT, result.outputs);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${result.summary.join('\n\n')}\n`);
  if (result.failed) throw new Error(result.failed);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.log(`::error::${String(error.message).replace(/\r?\n/g, '%0A')}`);
    process.exitCode = 1;
  });
}
