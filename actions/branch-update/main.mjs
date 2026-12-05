#!/usr/bin/env node
// Brings one branch up to date with another, on demand: `inspect` measures what would change with git (up to date,
// fast-forward, merge, or conflict) and builds the agent prompt; `decide` reads the agent's safe/unsafe verdict; and
// `apply` fast-forwards or merges through the GitHub API, never forcing a ref. `plan` measures, for a pull request,
// whether its base is behind the source and its head behind its base; `suggest` comments that plan on the pull requests
// of a failed run; `command` reads a `/branch-update` comment and outputs the steps to run; and `handoff` decides, after
// step 1 of a command, whether step 2 runs. A target in `protected-targets` or the default branch is always refused, and
// an update refused by a repository rule becomes a pull request. Git and GitHub calls are injected so the commands are
// testable.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canWrite } from '../ai-complement/main.mjs';
import { createClient } from '../ai-delivery/github.mjs';

const NAMES = [
  'command', 'source', 'target', 'status', 'decision', 'source-sha', 'target-sha', 'merge-base', 'conflicts',
  'dry-run', 'output-file', 'reason', 'mention', 'pull-request', 'base-source', 'base-prefixes', 'protected-targets',
  'base-target', 'base-job', 'base-result', 'base-pull-request-url', 'human-min-risk', 'workflows-permission'
];
const BRANCH = /^(?!\/)(?!.*\/\/)(?!.*\.\.)(?!.*\/$)[A-Za-z0-9._/-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const LIST_LIMIT = 100;
const REASON_LIMIT = 6000;
const INSTRUCTIONS_LIMIT = 2000;
export const COMMAND = '/branch-update';
export const SUGGEST_MARKER = 'branch-update-suggest';
export const COMMAND_MARKER = '<!-- branch-update-command -->';
export const PULL_REQUEST_MARKER = 'branch-update-pull-request';
export const DEFAULT_PROTECTED_TARGETS = 'main develop';
export const RESULT_LINE = /^\s*branch-update-result:\s*(safe|unsafe)\s*$/gim;
export const RESOLUTION_LINE = /^[\s>*`_]*branch-update-resolution:[\s*`_]*(resolved|failed)\b[\s*`_]*$/gim;
export const RISK_LINE = /^[\s>*`_]*branch-update-risk:[\s*`_]*([1-5])\b[\s*`_]*$/gim;
const DEFAULT_HUMAN_MIN_RISK = 4;

export const envName = (name) => `BRANCH_UPDATE_${name.toUpperCase().replaceAll('-', '_')}`;

export function readContext(env = process.env) {
  const ctx = Object.fromEntries(NAMES.map((name) => [name, (env[envName(name)] ?? '').trim()]));
  // An absent `protected-targets` keeps the default list; an empty one protects only the default branch.
  if (env[envName('protected-targets')] === undefined) delete ctx['protected-targets'];
  ctx.repo = env.GITHUB_REPOSITORY ?? '';
  ctx.actor = env.GITHUB_ACTOR ?? '';
  ctx.temp = env.RUNNER_TEMP || '/tmp';
  ctx.eventPath = env.GITHUB_EVENT_PATH ?? '';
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

const words = (text) => (text ?? '').split(/\s+/).filter(Boolean);

// Branches Branch Update never updates: the `protected-targets` list (`main develop` when the input is absent; an empty
// input protects only the default branch) and the repository's default branch.
export function protectedTargets(ctx, defaultBranch) {
  return new Set([...words(ctx['protected-targets'] ?? DEFAULT_PROTECTED_TARGETS), defaultBranch].filter(Boolean));
}

export function protectedReason(ctx, branch, defaultBranch) {
  if (defaultBranch && branch === defaultBranch) return `\`${branch}\` is the repository's default branch`;
  if (protectedTargets(ctx, '').has(branch)) return `\`${branch}\` is in protected-targets (${[...protectedTargets(ctx, '')].join(' ')})`;
  return '';
}

function refuseProtected(ctx, target, defaultBranch) {
  const reason = protectedReason(ctx, target, defaultBranch);
  if (reason) throw new Error(`Branch Update never updates a protected target: ${reason}. Nothing was inspected or changed.`);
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

// The default branch of `origin`, from its HEAD symref.
function defaultBranchOf(git) {
  const head = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(must(git, ['ls-remote', '--symref', 'origin', 'HEAD']));
  if (!head) throw new Error('Could not read the default branch of origin, so the target cannot be checked.');
  return head[1];
}

export function inspect(ctx, git = runGit) {
  const { source, target } = branches(ctx);
  refuseProtected(ctx, target, '');
  refuseProtected(ctx, target, defaultBranchOf(git));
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

// The prompt of the resolving agent, which runs only after the update was refused for a conflict or an unsafe verdict.
// It merges locally and never pushes: the workflow verifies the merge commit and pushes it.
export function buildResolvePrompt({ repo, source, target, conflicts, reason, workflows }) {
  const files = words(conflicts);
  const why = files.length > 0
    ? `The merge conflicts in ${files.length} file(s): ${files.slice(0, 100).map((file) => `\`${file}\``).join(', ')}.`
    : `The read-only safety review judged the plain update unsafe${reason ? `:\n\n${reason.slice(0, 3000)}` : '.'}`;
  return [
    `Bring branch \`${source}\` into branch \`${target}\` in ${repo} by resolving the update yourself. ${why}`,
    `The checkout is \`${target}\` (detached at the inspected commit) and has \`origin/${source}\`. Run \`git merge --no-ff origin/${source}\`, resolve every conflict from the repository context (keep the changes of both sides where both belong; renumber or regenerate migrations, lock files, and generated files instead of editing them by hand), run the narrowest checks of what the merge touches, and commit the result as one merge commit with the message \`chore: merge ${source} into ${target}\`.`,
    'Never rebase, squash, cherry-pick, amend, reset, or force anything: the result must be a merge commit whose parents are the inspected target commit and the inspected source commit. Never push, change refs, or call write APIs: the workflow verifies the merge commit and pushes it. Never skip, weaken, or delete a test or a check to make it pass.',
    workflows === 'write'
      ? 'The App may update `.github/workflows/**`; resolve conflicts there like any other file.'
      : 'The App may not update `.github/workflows/**`: when the merge brings workflow file changes in, or conflicts there, stop and report the resolution as failed instead of resolving them.',
    'Then rate the risk of the resolution from 1 (trivial, mechanical) to 5 (could break the target or change its behavior): weigh the number and kind of conflicted files (shared composition, routing, i18n, migrations, and security or test files weigh more), the size of the diff the resolution added over a plain merge, and the path floors of the repository\'s merge-risk profile (`docs/ai/merge-risk.md` when it exists).',
    'Answer in a short report: the conflicted files and how you resolved each, the checks you ran, and the risk with its reason. End with exactly two final lines: `branch-update-resolution: resolved` (or `failed` when you could not resolve it or the checks fail) and `branch-update-risk: <1-5>`.'
  ].join('\n\n');
}

export function resolvePrompt(ctx) {
  const { source, target } = branches(ctx);
  const prompt = buildResolvePrompt({ repo: ctx.repo, source, target, conflicts: ctx.conflicts, reason: ctx.reason, workflows: ctx['workflows-permission'] });
  return { outputs: { prompt }, summary: [`Resolving \`${source}\` → \`${target}\` with the agent.`] };
}

// The agent's resolution and risk are its last `branch-update-resolution:` and `branch-update-risk:` lines. A person
// reviews the resolution (a pull request) unless it resolved and its risk is below `human-min-risk` (default 4); a
// resolution without a risk is never applied on its own.
export function resolveDecide(ctx) {
  const file = ctx['output-file'];
  const text = file && existsSync(file) ? readFileSync(file, 'utf8') : '';
  const last = (pattern) => { const found = [...text.matchAll(pattern)]; return found.length ? found[found.length - 1][1].toLowerCase() : ''; };
  const raw = ctx['human-min-risk'] || String(DEFAULT_HUMAN_MIN_RISK);
  if (!/^[1-5]$/.test(raw)) throw new Error(`'human-min-risk' must be an integer from 1 to 5, got '${raw}'.`);
  const resolution = last(RESOLUTION_LINE) || 'undecided';
  const risk = last(RISK_LINE);
  const human = resolution !== 'resolved' || risk === '' || Number(risk) >= Number(raw);
  const report = text.replace(RESOLUTION_LINE, '').replace(RISK_LINE, '').trim();
  const reason = report.length > REASON_LIMIT ? `${report.slice(0, REASON_LIMIT)}\n\n(truncated)` : report;
  return {
    outputs: { resolution, risk, human: String(human), reason },
    summary: [`Resolution: **${resolution}**, risk ${risk || 'not rated'}; ${human ? 'a person reviews it in a pull request' : `below ${raw}, so it is applied directly`}.`]
  };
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
  blocked: { failed: true, text: 'not updated: GitHub refused the update' },
  'pull-request': { failed: false, notify: true, text: 'not updated directly: a repository rule requires a pull request, so the update waits in one for review' }
};

// A 403, 409, or 422 that names a repository rule, a protected branch, or a pull request: the update must go through
// review. The merges API answers 409 for both a merge conflict and "Repository rule violations found".
export const isRuleRefusal = (refusal) => [403, 409, 422].includes(refusal?.status) && /rule|protected|pull request/i.test(refusal?.message ?? '');

const mentionsOf = (ctx) => [...new Set([ctx.actor, ...words(ctx.mention)].filter(human))].map((login) => `@${login}`).join(' ');

export function pullRequestBody(ctx, { source, target, sourceSha, targetSha, refusal }) {
  const mention = mentionsOf(ctx);
  return [
    `<!-- ${PULL_REQUEST_MARKER} source=${source} target=${target} -->`,
    `${mention ? `${mention} ` : ''}Branch Update could not update \`${target}\` directly: GitHub answered ${refusal.status}: ${refusal.message}`,
    `This pull request brings \`${source}\` into \`${target}\` for review instead. The AI safety review judged the update safe. Merge it with a merge commit (not squash or rebase), so \`${target}\` keeps the commits of \`${source}\` and is not reported behind again.`,
    `Inspected: \`${source}\` at ${sourceSha}, \`${target}\` at ${targetSha}.`,
    ctx.reason ? `<details><summary>Agent report</summary>\n\n${ctx.reason}\n\n</details>` : '',
    ctx.runUrl ? `Run: ${ctx.runUrl}` : ''
  ].filter(Boolean).join('\n\n');
}

// Opens a pull request `source` → `target` (the source branch itself is the head: no new branch, nothing forced), or
// reuses the open one with that head and base.
async function openPullRequest(ctx, api, update) {
  const { source, target } = update;
  const [owner] = ctx.repo.split('/');
  const found = await write(api, () => api.request('GET', `/repos/${ctx.repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${source}`)}&base=${encodeURIComponent(target)}&per_page=1`));
  const existing = found.ok ? (found.value.data ?? [])[0] : null;
  if (existing) return { ok: true, reused: true, pull: existing };
  const created = await write(api, () => api.request('POST', `/repos/${ctx.repo}/pulls`, {
    title: `chore: merge ${source} into ${target}`, head: source, base: target, body: pullRequestBody(ctx, update)
  }));
  return created.ok ? { ok: true, reused: false, pull: created.value.data } : created;
}

export async function apply(ctx, api) {
  const { source, target } = branches(ctx);
  const sourceSha = ctx['source-sha'];
  const targetSha = ctx['target-sha'];
  const status = ctx.status;
  if (!['up-to-date', 'fast-forward', 'merge', 'conflict'].includes(status)) throw new Error(`Unknown inspection status '${status}'.`);
  if (!SHA.test(sourceSha) || !SHA.test(targetSha)) throw new Error('The inspected source and target SHAs are required.');
  refuseProtected(ctx, target, '');
  const { data: repository } = await api.request('GET', `/repos/${ctx.repo}`);
  refuseProtected(ctx, target, repository?.default_branch || 'main');
  const dryRun = ctx['dry-run'] === 'true';
  let result;
  let detail = '';
  let pullRequestUrl = '';
  let refusal = null;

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
    if (!done.ok) refusal = done;
  } else {
    const message = `chore: merge ${source} into ${target}`;
    const done = await write(api, () => api.request('POST', `/repos/${ctx.repo}/merges`, { base: target, head: sourceSha, commit_message: message }));
    if (done.ok) {
      result = 'merged';
      detail = done.value.data?.sha ? `Merge commit ${done.value.data.sha.slice(0, 7)}.` : '';
    } else {
      const ruleRefusal = isRuleRefusal(done);
      result = done.status === 409 && !ruleRefusal ? 'conflict' : 'blocked';
      detail = `GitHub answered ${done.status}: ${done.message}`;
      if (result === 'blocked') refusal = done;
    }
  }

  // A repository rule or branch protection that requires a pull request: hand the update to review instead of failing.
  if (result === 'blocked' && isRuleRefusal(refusal)) {
    const opened = await openPullRequest(ctx, api, { source, target, sourceSha, targetSha, refusal });
    if (opened.ok) {
      result = 'pull-request';
      pullRequestUrl = opened.pull?.html_url ?? '';
      detail = `GitHub answered ${refusal.status}: ${refusal.message}. ${opened.reused ? 'Reused the open pull request' : 'Opened pull request'} #${opened.pull?.number}${pullRequestUrl ? ` (${pullRequestUrl})` : ''}.`;
    } else {
      detail = `${detail}; GitHub also refused to open a pull request (${opened.status}: ${opened.message}).`;
    }
  }

  const outcome = OUTCOMES[result];
  const mention = mentionsOf(ctx);
  const reason = ctx.reason;
  const header = `\`${source}\` (${sourceSha.slice(0, 7)}) → \`${target}\` (${targetSha.slice(0, 7)}): ${outcome.text}.`;
  const body = [
    `<!-- branch-update source=${source} target=${target} -->`,
    `${(outcome.failed || outcome.notify) && mention ? `${mention} ` : ''}${header}${detail ? ` ${detail}` : ''}`,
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
    outputs: { result, 'pull-request-url': pullRequestUrl },
    warnings,
    summary: [header, detail, reason ? `### Agent report\n\n${reason}` : ''].filter(Boolean),
    failed: outcome.failed ? `${target}: ${outcome.text}.${detail ? ` ${detail}` : ''}` : ''
  };
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

function readEvent(ctx) {
  if (ctx.event) return ctx.event;
  if (!ctx.eventPath || !existsSync(ctx.eventPath)) return null;
  return JSON.parse(readFileSync(ctx.eventPath, 'utf8'));
}

// Commits `to` has that `from` lacks.
async function commitsMissing(api, repo, from, to) {
  if (from === to) return 0;
  const { data } = await api.request('GET', `/repos/${repo}/compare/${from}...${to}?per_page=1`);
  return Number(data?.ahead_by ?? 0);
}

// The people to mention about a pull request: `Requested by @login` in its body, its requested reviewers, and `extra`,
// never bots; the author when nobody else is found and the author is a person.
export function responsible(pr, extra = '') {
  const requested = [...(pr?.body ?? '').matchAll(/Requested by @([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?)/gi)].map((match) => match[1]);
  const reviewers = (pr?.requested_reviewers ?? []).filter((user) => user?.type !== 'Bot').map((user) => user?.login);
  const logins = [...new Set([...requested, ...reviewers, ...words(extra).map((login) => login.replace(/^@/, ''))].filter(human))];
  if (logins.length === 0 && pr?.user?.type !== 'Bot' && human(pr?.user?.login)) logins.push(pr.user.login);
  return logins;
}

const PLAN_OUTPUTS = {
  planned: 'false', reason: '', 'pull-request': '', 'base-update': 'false', 'base-source': '', 'base-target': '', 'base-behind': '0',
  'head-update': 'false', 'head-source': '', 'head-target': '', 'head-behind': '0', 'source-sha': '', 'base-sha': '', 'head-sha': '', mentions: '',
  'base-skipped': ''
};

// Step 1 (`base`) brings the source (`main`) into the pull request's base when the base matches `base-prefixes` and
// lacks commits of the source; step 2 (`head`) brings the base into the head when the head lacks commits of the base or
// step 1 runs. A protected target (`protected-targets` or the default branch) is never planned: a protected base skips
// step 1 with the reason in `base-skipped`, and a protected head gets no plan. Closed or fork pull requests get no plan.
export async function plan(ctx, api, number = ctx['pull-request']) {
  if (!/^[1-9][0-9]*$/.test(String(number ?? ''))) throw new Error(`Invalid pull request number '${number}'.`);
  const outputs = { ...PLAN_OUTPUTS, 'pull-request': String(number) };
  const skip = (reason) => ({ outputs: { ...outputs, reason }, summary: [`Pull request #${number}: nothing planned, ${reason}.`] });
  const { data: pr } = await api.request('GET', `/repos/${ctx.repo}/pulls/${number}`);
  if (pr.state !== 'open') return skip('the pull request is not open');
  const baseRepo = pr.base?.repo?.full_name ?? ctx.repo;
  if ((pr.head?.repo?.full_name ?? '').toLowerCase() !== baseRepo.toLowerCase()) return skip('its head branch is in a fork');

  const base = pr.base.ref;
  const head = pr.head.ref;
  const source = ctx['base-source'] || 'main';
  const defaultBranch = pr.base.repo?.default_branch || 'main';
  const invalid = [source, base, head].find((branch) => !BRANCH.test(branch));
  if (invalid) return skip(`the branch name '${invalid}' is not supported`);
  const headProtected = protectedReason(ctx, head, defaultBranch);
  if (headProtected) return skip(`its head branch is protected: ${headProtected}`);

  const headSha = pr.head.sha;
  const baseSha = await currentSha(api, ctx.repo, base);
  const prefixes = words(ctx['base-prefixes'] || 'release/');
  const baseMatches = base !== source && prefixes.some((prefix) => base.startsWith(prefix));
  const baseProtected = protectedReason(ctx, base, defaultBranch);
  const checksBase = baseMatches && !baseProtected;
  const baseSkipped = baseMatches && baseProtected ? `step 1 (\`${source}\` → \`${base}\`) is skipped because the base is protected: ${baseProtected}` : '';
  let sourceSha = '';
  let baseBehind = 0;
  if (checksBase) {
    sourceSha = await currentSha(api, ctx.repo, source);
    baseBehind = await commitsMissing(api, ctx.repo, baseSha, sourceSha);
  }
  const headBehind = await commitsMissing(api, ctx.repo, headSha, baseSha);
  const baseUpdate = baseBehind > 0;
  const headUpdate = headBehind > 0 || baseUpdate;
  Object.assign(outputs, {
    planned: String(headUpdate),
    'base-update': String(baseUpdate),
    'base-source': baseUpdate ? source : '',
    'base-target': baseUpdate ? base : '',
    'base-behind': String(baseBehind),
    'head-update': String(headUpdate),
    'head-source': headUpdate ? base : '',
    'head-target': headUpdate ? head : '',
    'head-behind': String(headBehind),
    'source-sha': sourceSha,
    'base-sha': baseSha,
    'head-sha': headSha,
    mentions: responsible(pr, ctx.mention).join(' '),
    'base-skipped': baseSkipped
  });
  const branches = { source, base, head, checksBase };
  const note = baseSkipped ? [`Note: ${baseSkipped}.`] : [];
  if (!headUpdate) {
    return { outputs, branches, summary: [`Pull request #${number}: nothing planned, \`${head}\` contains \`${base}\`${checksBase ? ` and \`${base}\` contains \`${source}\`` : ''}.`, ...note] };
  }
  return { outputs, branches, summary: [`Pull request #${number}: ${describePlan(outputs).join(' ')}`, ...note] };
}

const baseNote = (outputs) => (outputs['base-skipped'] ? `\n\nNote: ${outputs['base-skipped']}.` : '');

function describePlan(outputs) {
  const lines = [];
  if (outputs['base-update'] === 'true') {
    lines.push(`\`${outputs['base-target']}\` is ${plural(Number(outputs['base-behind']), 'commit')} behind \`${outputs['base-source']}\`.`);
  }
  if (outputs['head-update'] === 'true') {
    const behind = Number(outputs['head-behind']);
    lines.push(behind > 0
      ? `This branch \`${outputs['head-target']}\` is ${plural(behind, 'commit')} behind \`${outputs['head-source']}\`.`
      : `This branch \`${outputs['head-target']}\` needs \`${outputs['head-source']}\` again once that is updated.`);
  }
  return lines;
}

function describeSteps(outputs) {
  const steps = [];
  if (outputs['base-update'] === 'true') steps.push(`\`${outputs['base-source']}\` → \`${outputs['base-target']}\``);
  if (outputs['head-update'] === 'true') steps.push(`\`${outputs['head-source']}\` → \`${outputs['head-target']}\``);
  return steps.map((step, index) => `${index + 1}. ${step}`).join('\n');
}

export const suggestMarker = (outputs) => `<!-- ${SUGGEST_MARKER} head=${outputs['head-sha']} base=${outputs['base-sha']} source=${outputs['source-sha'] || 'none'} -->`;

export function suggestionBody(outputs, run = {}) {
  const mention = words(outputs.mentions).map((login) => `@${login}`).join(' ');
  const failed = run.url ? `[${run.name || 'The checks'}](${run.url})` : (run.name || 'The checks');
  return [
    suggestMarker(outputs),
    `${mention ? `${mention} ` : ''}${failed} failed on this pull request, and its branches are behind:`,
    describePlan(outputs).map((line) => `- ${line}`).join('\n'),
    'The failing checks may come from that, for example a fix merged into the source that never reached this branch.',
    `To update, someone with write permission comments \`${COMMAND}\` (optionally with instructions for the safety review on the next lines). The steps run in order, and a step that does not update its branch stops the next one:`,
    describeSteps(outputs),
    'Each step is a Branch Update: an AI safety review first, then a fast-forward or a merge commit, never forced. Conflicts are left for a person. When a repository rule requires a pull request for a branch, the step opens one instead and the next step waits: comment `/branch-update` again after that pull request is merged.',
    outputs['base-skipped'] ? `Note: ${outputs['base-skipped']}.` : ''
  ].filter(Boolean).join('\n\n');
}

// On a failed `pull_request` run (a `workflow_run` event), comments the update plan on each of its pull requests that
// is behind, once per head, base, and source state.
export async function suggest(ctx, api) {
  const event = readEvent(ctx);
  const run = event?.workflow_run;
  const skip = (reason) => ({ outputs: { suggested: '' }, summary: [`Skipped: ${reason}.`] });
  if (!run) return skip('not a workflow_run event');
  if (run.conclusion !== 'failure') return skip(`the run concluded ${run.conclusion || 'without a conclusion'}`);
  if (run.event !== 'pull_request') return skip(`the run was triggered by ${run.event || 'an unknown event'}`);
  const numbers = [...new Set((run.pull_requests ?? []).map((pull) => pull.number).filter(Boolean))];
  if (numbers.length === 0) return skip('the run has no pull request of this repository');

  const suggested = [];
  const summary = [];
  const warnings = [];
  for (const number of numbers) {
    try {
      const result = await plan(ctx, api, number);
      summary.push(...result.summary);
      if (result.outputs.planned !== 'true') continue;
      const marker = suggestMarker(result.outputs);
      const comments = await api.paginate(`/repos/${ctx.repo}/issues/${number}/comments`);
      if (comments.some((comment) => comment.user?.type === 'Bot' && (comment.body ?? '').includes(marker))) {
        summary.push(`Pull request #${number}: already suggested for this state.`);
        continue;
      }
      await api.request('POST', `/repos/${ctx.repo}/issues/${number}/comments`, { body: suggestionBody(result.outputs, { name: run.name, url: run.html_url }) });
      suggested.push(number);
    } catch (error) {
      warnings.push(`Could not suggest a branch update on pull request #${number}: ${error.message}`);
    }
  }
  return { outputs: { suggested: suggested.join(' ') }, summary, warnings };
}

// `/branch-update` alone on the first line; the next lines are instructions for the safety review.
export function parseBranchUpdateCommand(body = '') {
  const [first = '', ...rest] = (body ?? '').split(/\r?\n/);
  if (first.replace(/[ \t]+$/, '') !== COMMAND) return null;
  return { instructions: rest.join('\n').trim().slice(0, INSTRUCTIONS_LIMIT) };
}

// On an `issue_comment` event: checks a `/branch-update` command on a pull request and outputs the planned steps. It
// never updates a branch itself; the calling workflow runs Branch Update for each step.
export async function command(ctx, api) {
  const event = readEvent(ctx);
  const outputs = { ...PLAN_OUTPUTS, run: 'false', instructions: '' };
  const skip = (reason, extra = {}) => ({ outputs: { ...outputs, ...extra }, summary: [`Skipped: ${reason}.`] });
  const comment = event?.comment;
  if (event?.action !== 'created' || !comment) return skip('not a new comment');
  if (!event.issue?.pull_request) return skip('not a pull request');
  const parsed = parseBranchUpdateCommand(comment.body);
  if (!parsed) return skip(`not a ${COMMAND} command`);
  const sender = comment.user?.login ?? '';
  if (comment.user?.type === 'Bot' || !human(sender)) return skip(`written by ${sender || 'unknown'}, not a person`);

  const number = event.issue.number;
  const reply = (text) => api.request('POST', `/repos/${ctx.repo}/issues/${number}/comments`, { body: `${COMMAND_MARKER}\n@${sender} ${text}\n` });
  try {
    await api.request('POST', `/repos/${ctx.repo}/issues/comments/${comment.id}/reactions`, { content: 'eyes' });
  } catch {
    // The reaction is a courtesy; the command still runs.
  }
  const { data: permission } = await api.request('GET', `/repos/${ctx.repo}/collaborators/${encodeURIComponent(sender)}/permission`);
  const { role, allowed } = canWrite(permission);
  if (!allowed) {
    await reply(`\`${COMMAND}\` needs write, maintain, or admin permission; you have ${role}.`);
    return skip(`${sender} has ${role} permission`);
  }

  const result = await plan(ctx, api, number);
  if (result.outputs.reason) {
    await reply(`nothing to update: ${result.outputs.reason}.`);
    return skip(result.outputs.reason, result.outputs);
  }
  if (result.outputs.planned !== 'true') {
    const { source, base, head, checksBase } = result.branches;
    await reply(`nothing to update: \`${head}\` already contains \`${base}\`${checksBase ? `, and \`${base}\` already contains \`${source}\`` : ''}.${baseNote(result.outputs)}`);
    return { outputs: { ...outputs, ...result.outputs }, summary: result.summary };
  }

  const mentions = [...new Set([sender, ...words(result.outputs.mentions)])].join(' ');
  await reply(`running Branch Update with an AI safety review for each step:\n\n${describeSteps(result.outputs)}\n\nA step that does not update its branch stops the next one; a step that opens a pull request because a repository rule requires one also stops it.${ctx.runUrl ? ` Run: ${ctx.runUrl}` : ''}${baseNote(result.outputs)}`);
  return {
    outputs: { ...outputs, ...result.outputs, run: 'true', instructions: parsed.instructions, mentions },
    summary: [...result.summary, `Requested by @${sender}.`]
  };
}

// After step 1 of a `/branch-update` command: step 2 runs only when step 1 succeeded or was skipped and did not hand
// its update to a pull request. When it did, the command's pull request is told which pull request to merge first.
export async function handoff(ctx, api) {
  const number = ctx['pull-request'];
  if (!/^[1-9][0-9]*$/.test(number)) throw new Error(`Invalid pull request number '${number}'.`);
  const job = ctx['base-job'];
  const result = ctx['base-result'];
  if (result !== 'pull-request') {
    const runHead = ['success', 'skipped'].includes(job);
    return { outputs: { 'run-head': String(runHead) }, summary: [runHead ? 'Step 2 runs.' : `Step 2 does not run: step 1 ended ${result || job || 'without a result'}.`] };
  }
  const url = ctx['base-pull-request-url'];
  const opened = /\/pull\/(\d+)$/.exec(url)?.[1];
  const link = opened ? `#${opened}` : (url || 'a pull request');
  const mention = [...new Set(words(ctx.mention).map((login) => login.replace(/^@/, '')).filter(human))].map((login) => `@${login}`).join(' ');
  const body = [
    COMMAND_MARKER,
    `${mention ? `${mention} ` : ''}step 1 (\`${ctx['base-source']}\` → \`${ctx['base-target']}\`) did not update \`${ctx['base-target']}\` directly: a repository rule requires a pull request, so it opened ${link}. Step 2 (into this branch) did not run.`,
    `After ${link} is merged, comment \`${COMMAND}\` again to bring \`${ctx['base-target']}\` into this branch.${ctx.runUrl ? ` Run: ${ctx.runUrl}` : ''}`
  ].join('\n');
  const warnings = [];
  try {
    await api.request('POST', `/repos/${ctx.repo}/issues/${number}/comments`, { body: `${body}\n` });
  } catch (error) {
    warnings.push(`Could not comment the handoff on pull request #${number}: ${error.message}`);
  }
  return { outputs: { 'run-head': 'false' }, warnings, summary: [`Step 2 does not run: step 1 opened ${link}.`] };
}

const COMMANDS = { inspect: (ctx) => inspect(ctx), decide: (ctx) => decide(ctx), 'resolve-prompt': (ctx) => resolvePrompt(ctx), 'resolve-decide': (ctx) => resolveDecide(ctx), apply, plan: (ctx, api) => plan(ctx, api), suggest, command, handoff };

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
