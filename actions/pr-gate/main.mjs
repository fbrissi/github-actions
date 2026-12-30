#!/usr/bin/env node
// Deterministic gates and markers of the PR follow-up: whether pr-fix may run a pass or must escalate, whether a merge
// decision may run, the bot comments that record each pass and decision, and the merge decision dispatch after a pass. Every GitHub call goes through the
// injected client so the commands are testable.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { canWrite } from '../ai-complement/main.mjs';
import { createClient } from '../ai-delivery/github.mjs';

const NAMES = [
  'command', 'fix-branch-prefixes', 'pr-number', 'opt-in-label', 'branch-prefixes', 'max-rounds', 'escalation-label', 'check-name',
  'required-human-approvals', 'human-approval-exempt-base-prefixes', 'human-approval-exempt-authors', 'approval-labels', 'hold-labels', 'round', 'start-sha', 'outcome',
  'head-sha', 'result', 'check-run-id', 'merge-workflow', 'fix-workflow', 'ignore-authors', 'ignore-reply-authors',
  'merge-check-name', 'output-file', 'qa-check-name', 'review-check-name', 'qa-workflow', 'review-workflow', 'base-ref',
  'infrastructure-steps', 'ignore-jobs', 'run-paths', 'skip-synced-from-default', 'human-approval-min-risk',
  'max-conflict-rounds', 'kind', 'conflict-files', 'max-rounds-hard', 'mode', 'quality-workflow', 'quality-check-name',
  'dispatch-checks', 'retry-failed', 'max-attempts', 'decision-file'
];

export const envName = (name) => `PR_GATE_${name.toUpperCase().replaceAll('-', '_')}`;
const words = (value = '') => value.split(/\s+/).filter(Boolean);
const FIX_MARKER = /<!-- pr-fix round=(\d+) head=([0-9a-f]{40}) -->/;
// Conflict passes have their own rounds, so a conflict never uses up the rounds of the review, QA, and CI fixes.
const CONFLICT_MARKER = /<!-- pr-fix conflict-round=(\d+) head=([0-9a-f]{40}) -->/;
const NO_CHANGE_MARKER = '<!-- pr-fix no-change -->';
const FIX_ESCALATED = '<!-- pr-fix escalated -->';
const FIX_RESUMED = '<!-- pr-fix resumed -->';
const SHA = /^[0-9a-f]{40}$/;
const REDECIDE_MARKER = '<!-- merge-decision redecide -->';
const WORKFLOW_FILE = /^[A-Za-z0-9_.-]+\.ya?ml$/;

export function readContext(env = process.env) {
  const ctx = Object.fromEntries(NAMES.map((name) => [name, (env[envName(name)] ?? '').trim()]));
  ctx.repo = env.GITHUB_REPOSITORY ?? '';
  ctx.eventName = env.GITHUB_EVENT_NAME ?? '';
  ctx.runUrl = env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL || 'https://github.com'}/${ctx.repo}/actions/runs/${env.GITHUB_RUN_ID}` : '';
  return ctx;
}

function prNumber(ctx) {
  const value = ctx['pr-number'].replace(/^#/, '');
  if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`Invalid pull request number: ${ctx['pr-number']}`);
  return Number(value);
}

// Paginates list endpoints that wrap their items in an object, such as check runs and workflow runs.
async function paginateKey(api, path, key) {
  let url = `${path}${path.includes('?') ? '&' : '?'}per_page=100`;
  const items = [];
  while (url) {
    const { data, headers } = await api.request('GET', url);
    items.push(...(data?.[key] ?? []));
    const next = /<([^>]+)>;\s*rel="next"/.exec(headers?.get?.('link') ?? '');
    url = next ? next[1] : '';
  }
  return items;
}

const skip = (reason) => ({ outputs: { action: 'skip' }, summary: [`skipped: ${reason}`], notice: reason });

// Whether pr-fix may run on the pull request at all, and its fix rounds since the last escalation or `/ai-resume pr-fix`.
// Shared by fix-gate and by merge-gate, which only waits for a queued fix pass the pull request could actually get.
export function fixStanding(ctx, pr, comments, prefixes) {
  const number = pr.number;
  const labels = pr.labels.map((label) => label.name);
  const optInLabel = ctx['opt-in-label'];
  const escalationLabel = ctx['escalation-label'];
  if (pr.state !== 'open') return { reason: `PR #${number} is not open.` };
  if (pr.draft) return { reason: `PR #${number} is a draft.` };
  if (pr.head.repo?.full_name !== ctx.repo) return { reason: `PR #${number} comes from a fork.` };
  const qualifies = (optInLabel && labels.includes(optInLabel)) || prefixes.some((prefix) => pr.head.ref.startsWith(prefix));
  if (!qualifies) return { reason: `PR #${number} has no ${optInLabel || 'opt-in'} label or matching branch prefix.` };
  if (escalationLabel && labels.includes(escalationLabel)) return { reason: `PR #${number} has the ${escalationLabel} label.` };
  // Markers only count when a bot posted them, so a person cannot fake or reset rounds.
  const botComments = comments.filter((comment) => comment.user?.type === 'Bot');
  // A resume restarts the rounds even when the last round ended without an escalation comment.
  const boundary = botComments.filter((comment) => comment.body?.includes(FIX_ESCALATED) || comment.body?.includes(FIX_RESUMED)).at(-1);
  const inWindow = (comment) => !boundary || new Date(comment.created_at) > new Date(boundary.created_at);
  const markers = botComments.filter((comment) => FIX_MARKER.test(comment.body ?? '') && inWindow(comment));
  const conflictMarkers = botComments.filter((comment) => CONFLICT_MARKER.test(comment.body ?? '') && inWindow(comment));
  if (boundary?.body.includes(FIX_ESCALATED) && !escalationLabel) return { reason: `PR #${number} was already escalated to a human.` };
  const progress = botComments.filter((comment) => PROGRESS_MARKER.test(comment.body ?? '') && inWindow(comment))
    .map((comment) => {
      const [, round, start, end, mode, open] = PROGRESS_MARKER.exec(comment.body);
      const question = /^pr-fix-question: (.+)$/m.exec(comment.body)?.[1]?.trim() ?? '';
      return { round: Number(round), start, end, diagnostic: mode === 'diagnostic', open: open ? open.split(',') : [], question };
    })
    .sort((a, b) => a.round - b.round);
  return { markers, rounds: markers.length, conflictMarkers, conflictRounds: conflictMarkers.length, progress };
}

// What a fix round left behind, written by `fix-record` from the agent's report: the head before and after, the mode,
// and the ids of the findings still open. The gate reads it to spend extra rounds only on progress.
const PROGRESS_MARKER = /<!-- pr-fix progress round=(\d+) start=([0-9a-f]{40}) end=([0-9a-f]{40}) mode=(normal|diagnostic) open=([^ >]*) -->/;

const markerHead = (comment) => (FIX_MARKER.exec(comment.body) ?? CONFLICT_MARKER.exec(comment.body))[2];
const markerRound = (comment) => (FIX_MARKER.exec(comment.body) ?? CONFLICT_MARKER.exec(comment.body))[1];

// The pull request once GitHub has computed whether it merges (it does so lazily, after the first read).
async function readMergeable(api, repo, number, sleep, attempts = 5) {
  let pr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    ({ data: pr } = await api.request('GET', `/repos/${repo}/pulls/${number}`));
    if (pr.state !== 'open' || pr.mergeable !== null) break;
    if (attempt < attempts) await sleep(3000);
  }
  return pr;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Whether every check of the head is complete and green (the review and QA check runs included, the fix pass itself
// aside) and no review thread is open: nothing left for a fix pass, so the merge decision should decide instead.
async function headIsClean(ctx, api, pr) {
  const { repo } = ctx;
  const sha = pr.head.sha;
  const fixName = ctx['check-name'] || 'PR Fix';
  let runs;
  try {
    runs = await paginateKey(api, `/repos/${repo}/actions/runs?head_sha=${sha}`, 'workflow_runs');
  } catch (error) {
    // The gate job's token has no `actions: read` (callers do not grant it), so the head cannot be shown clean: the
    // round limit then decides (an extra round or an escalation) instead of the job failing with no handoff.
    if (error.status === 403) return false;
    throw error;
  }
  const ignoredSuites = new Set(runs.filter((run) => DISPATCHER_EVENTS.has(run.event)).map((run) => run.check_suite_id));
  const checks = newestPerWorkflow((await paginateKey(api, `/repos/${repo}/commits/${sha}/check-runs?filter=latest`, 'check_runs'))
    .filter((check) => !ignoredSuites.has(check.check_suite?.id) && check.name !== fixName), runs);
  if (checks.length === 0 || checks.some((check) => check.status !== 'completed' || !['success', 'neutral', 'skipped'].includes(check.conclusion))) return false;
  return (await unresolvedThreads(api, repo, pr.number)) === 0;
}

// Past `max-rounds`, an extra round needs a reason: the first one is the diagnostic round (it classifies why the pass
// does not converge), later ones need progress. A finding that stays open in two rounds in a row stops them at once.
export function extraRound(progress, rounds, maxRounds, hard) {
  const last = progress.at(-1);
  const before = progress.at(-2);
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const repeated = Boolean(last && before && last.open.some((id) => before.open.some((other) => same(id, other))));
  const diagnosed = progress.some((item) => item.diagnostic);
  if (rounds >= hard) return { allowed: false, reason: `the ${hard} rounds of max-rounds-hard are used up` };
  if (!diagnosed) return { allowed: true, mode: 'diagnostic', reason: repeated ? 'a finding stayed open in two rounds in a row' : `the ${maxRounds} normal rounds are used up` };
  if (repeated) return { allowed: false, reason: `finding ${last.open.find((id) => before.open.some((other) => same(id, other)))} stayed open in two rounds in a row` };
  const progressed = Boolean(last) && (last.end !== last.start || (before ? last.open.length < before.open.length : false));
  if (!progressed) return { allowed: false, reason: 'the last round neither changed the head nor reduced the open findings' };
  return { allowed: true, mode: 'diagnostic', reason: 'the last round made progress' };
}

export async function fixGate(ctx, api, sleep = pause) {
  const { repo, runUrl } = ctx;
  const number = prNumber(ctx);
  const maxRounds = Number(ctx['max-rounds'] || 3);
  const pr = await readMergeable(api, repo, number, sleep);
  const comments = await api.paginate(`/repos/${repo}/issues/${number}/comments`);
  const standing = fixStanding(ctx, pr, comments, words(ctx['branch-prefixes']));
  if (standing.reason) return skip(standing.reason);
  const { markers, rounds, conflictMarkers, conflictRounds } = standing;
  // A conflicting pull request is fixed by a conflict pass with its own rounds (`max-conflict-rounds`); every other
  // pass spends `max-rounds`.
  const conflicting = pr.mergeable === false;
  const maxConflictRounds = Number(ctx['max-conflict-rounds'] || 2);
  const used = conflicting ? conflictRounds : rounds;
  const limit = conflicting ? maxConflictRounds : maxRounds;
  const kind = conflicting ? 'conflict' : 'fix';

  const sameHead = [...markers, ...(conflicting ? conflictMarkers : [])]
    .filter((comment) => markerHead(comment) === pr.head.sha)
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at)).at(-1);
  if (sameHead) {
    const since = new Date(sameHead.created_at);
    const fixer = sameHead.user.login;
    const reviews = await api.paginate(`/repos/${repo}/pulls/${number}/reviews`);
    const reviewComments = await api.paginate(`/repos/${repo}/pulls/${number}/comments`);
    const feedback = [
      ...reviews.map((item) => ({ login: item.user?.login, at: item.submitted_at })),
      ...reviewComments.map((item) => ({ login: item.user?.login, at: item.created_at })),
      ...comments.map((item) => ({ login: item.user?.login, at: item.created_at }))
    ].filter((item) => item.login && item.login !== fixer && item.at && new Date(item.at) > since);
    if (feedback.length === 0) return skip(`no new feedback since fix round ${markerRound(sameHead)} on ${pr.head.sha}.`);
  }

  const outputs = {
    action: 'skip',
    pr_number: String(pr.number),
    head_ref: pr.head.ref,
    base_ref: pr.base.ref,
    base_sha: pr.base.sha,
    // GitHub runs no pull_request checks on a conflicting head, so the pass must merge the base for its push to be tested.
    conflicting: String(conflicting),
    kind,
    round: String(used + 1)
  };
  let mode = 'normal';
  let stop = used >= limit ? `PR #${number} reached ${limit} ${conflicting ? 'conflict ' : ''}fix rounds` : '';
  if (!conflicting) {
    // Past `max-rounds` (or when a finding repeats), an extra round needs a reason: see extraRound. Before escalating,
    // a head whose checks, review, and QA are all green goes to the merge decision instead.
    const hard = Number(ctx['max-rounds-hard'] || 6);
    const repeated = standing.progress.length >= 2 && standing.progress.at(-1).open.some((id) => standing.progress.at(-2).open.some((other) => other.toLowerCase() === id.toLowerCase()));
    if (rounds >= maxRounds || repeated) {
      if (ctx['merge-workflow'] && await headIsClean(ctx, api, pr)) {
        const reason = `PR #${number} is clean on ${pr.head.sha} (checks, code review, and QA); dispatching the merge decision instead of escalating.`;
        return { outputs: { ...outputs, action: 'merge', head_sha: pr.head.sha }, summary: [reason], notice: reason };
      }
      const extra = hard > maxRounds || repeated ? extraRound(standing.progress, rounds, maxRounds, hard) : { allowed: false, reason: `${maxRounds} rounds used` };
      if (extra.allowed) {
        stop = '';
        mode = extra.mode;
      } else {
        stop = `PR #${number} stops fixing (${extra.reason})`;
      }
    }
  }
  outputs.mode = mode;
  if (stop) {
    const question = standing.progress.map((item) => item.question).filter(Boolean).at(-1) ?? '';
    return { outputs: { ...outputs, action: 'escalate', question: question.replace(/\s+/g, ' ').slice(0, 800) }, summary: [`${stop}; escalating.`], notice: `${stop}; escalating.` };
  }

  const checkName = ctx['check-name'] || 'PR Fix';
  const { data: checkRun } = await api.request('POST', `/repos/${repo}/check-runs`, {
    name: checkName,
    head_sha: pr.head.sha,
    status: 'in_progress',
    started_at: new Date().toISOString(),
    ...(runUrl ? { details_url: runUrl } : {}),
    output: { title: `${checkName} in progress`, summary: `${conflicting ? 'Conflict round' : 'Fix round'} ${used + 1} of ${limit} for PR #${number}${mode === 'diagnostic' ? ' (diagnostic)' : ''}.` }
  });
  return { outputs: { ...outputs, action: 'fix', check_run_id: String(checkRun.id) }, summary: [`${conflicting ? 'Conflict round' : 'Fix round'} ${used + 1} of ${limit} for PR #${number}${mode === 'diagnostic' ? ' (diagnostic)' : ''}.`] };
}

export async function fixRecord(ctx, api) {
  const number = prNumber(ctx);
  const startSha = ctx['start-sha'];
  if (!SHA.test(startSha)) throw new Error(`'start-sha' must be a full commit SHA, got '${startSha}'.`);
  const round = ctx.round || '1';
  const conflict = ctx.kind === 'conflict';
  const files = words(ctx['conflict-files']).slice(0, 50).map((file) => `\`${file.replace(/`/g, '')}\``).join(', ');
  const body = conflict
    ? `<!-- pr-fix conflict-round=${round} head=${startSha} -->\nAutomatic conflict round ${round} of ${ctx['max-conflict-rounds'] || 2} on ${startSha}: ${ctx.outcome || 'unknown'}.${files ? ` Conflicted files: ${files}.` : ''}`
    : `<!-- pr-fix round=${round} head=${startSha} -->\nAutomatic fix round ${round} of ${ctx['max-rounds'] || 3} on ${startSha}: ${ctx.outcome || 'unknown'}.`;
  const lines = [body];
  if (!conflict) {
    // The ledger of the round (what the pass fixed and left open, and the head it ended on), for the progress budget
    // and for the diagnostic round.
    const report = parseAgentReport(readReport(ctx));
    let end = startSha;
    try {
      end = (await api.request('GET', `/repos/${ctx.repo}/pulls/${number}`)).data?.head?.sha ?? startSha;
    } catch {
      // Without the head after the pass, the round counts as unchanged.
    }
    const mode = ctx.mode === 'diagnostic' ? 'diagnostic' : 'normal';
    lines.push(`<!-- pr-fix progress round=${round} start=${startSha} end=${SHA.test(end) ? end : startSha} mode=${mode} open=${report.unfixed.map((item) => item.id).join(',')} -->`);
    for (const item of report.fixed.slice(0, 30)) lines.push(`- fixed ${item.id}: ${item.text}`);
    for (const item of report.unfixed.slice(0, 30)) lines.push(`- open (${item.kind}) ${item.id}: ${item.text}`);
    if (report.diagnosis) lines.push(`pr-fix-diagnosis: ${report.diagnosis}`);
    if (report.question) lines.push(`pr-fix-question: ${report.question}`);
  }
  await api.request('POST', `/repos/${ctx.repo}/issues/${number}/comments`, { body: lines.join('\n') });
  return { outputs: {}, summary: [`Recorded ${conflict ? 'conflict' : 'fix'} round ${round} on PR #${number}.`] };
}

function readReport(ctx) {
  try {
    return readFileSync(ctx['output-file'] || `${process.env.RUNNER_TEMP ?? ''}/ai-harness-output`, 'utf8');
  } catch {
    return '';
  }
}

// What the agent reports at the end of a pass, one line each: `pr-fix-unfixed: environment|defect: <id>: <reason>`,
// `pr-fix-fixed: <id>: <what>`, and in the diagnostic round `pr-fix-diagnosis: <class>` and `pr-fix-question: <closed
// question with options A and B and a recommendation>`.
export function parseAgentReport(text = '') {
  const clean = (value, length = 200) => plain(value, length);
  const idOf = (value) => (/^([A-Za-z0-9][\w.#-]{0,39})\s*:/.exec(value.trim())?.[1] ?? clean(value, 30).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')) || 'finding';
  const split = (value) => { const id = idOf(value); return { id, text: clean(value.replace(/^[^:]{1,40}:\s*/, (head) => (head.trim().replace(/:$/, '') === id ? '' : head))) }; };
  const unfixed = [...text.matchAll(UNFIXED_LINE)].map((match) => ({ kind: match[1].toLowerCase(), ...split(match[2]) }));
  const fixed = [...text.matchAll(/^[\s>*`_-]*pr-fix-fixed:[\s*`_]*(.+)$/gim)].map((match) => split(match[1]));
  const last = (name) => [...text.matchAll(new RegExp(`^[\\s>*\`_-]*${name}:[\\s*\`_]*(.+)$`, 'gim'))].at(-1)?.[1]?.trim() ?? '';
  return { unfixed, fixed, diagnosis: clean(last('pr-fix-diagnosis'), 60), question: clean(last('pr-fix-question'), 800) };
}

// The agent reports what it did not fix, one line each: `pr-fix-unfixed: environment|defect: <id>: <reason>`.
const UNFIXED_LINE = /^[\s>*`_-]*pr-fix-unfixed:[\s*`_]*(environment|defect)\b[\s*`_:]*(.*)$/gim;

// A pass that ended `success` without a push leaves the pull request exactly as it was: when a required check is still
// red, nothing else would say why. This posts the `<!-- pr-fix no-change -->` marker with the failing checks and the
// agent's classification of what it left unfixed (an environment limit, or a defect it could not fix), so the merge
// decision that follows can decide or hand off with the facts. Nothing is posted when the pass pushed or no check is red.
export async function fixNoChange(ctx, api) {
  const { repo } = ctx;
  const number = prNumber(ctx);
  const startSha = ctx['start-sha'];
  if (!SHA.test(startSha)) throw new Error(`'start-sha' must be a full commit SHA, got '${startSha}'.`);
  const { data: pr } = await api.request('GET', `/repos/${repo}/pulls/${number}`);
  if (pr.head.sha !== startSha) return { outputs: { 'no-change': 'false' }, summary: [`The pass pushed ${pr.head.sha}; no no-change marker.`] };
  const fixName = ctx['check-name'] || 'PR Fix';
  const runs = await paginateKey(api, `/repos/${repo}/actions/runs?head_sha=${startSha}`, 'workflow_runs');
  const ignoredSuites = new Set(runs.filter((run) => DISPATCHER_EVENTS.has(run.event)).map((run) => run.check_suite_id));
  const checkRuns = newestPerWorkflow((await paginateKey(api, `/repos/${repo}/commits/${startSha}/check-runs?filter=latest`, 'check_runs'))
    .filter((check) => !ignoredSuites.has(check.check_suite?.id) && check.name !== fixName), runs);
  const red = checkRuns.filter((check) => check.status === 'completed' && !['success', 'neutral', 'skipped'].includes(check.conclusion))
    .map((check) => `${plain(check.name)} (${check.conclusion})`);
  if (red.length === 0) return { outputs: { 'no-change': 'false' }, summary: ['The pass pushed nothing, but no check is red; no no-change marker.'] };

  const unfixed = parseAgentReport(readReport(ctx)).unfixed.map((item) => ({ kind: item.kind, text: `${item.id}${item.text ? `: ${item.text}` : ''}` }));
  const kinds = new Set(unfixed.map((item) => item.kind));
  const classification = kinds.size === 0 ? 'unclassified' : kinds.size > 1 ? 'mixed' : [...kinds][0];
  const body = [
    NO_CHANGE_MARKER,
    `Automatic fix pass on ${startSha.slice(0, 7)} finished without a push, and these checks are still red: ${red.join(', ')}.`,
    `Classification of what it left unfixed: **${classification}**${classification === 'environment' ? ' (a limit outside the repository, such as a test environment that cannot run the scenario)' : classification === 'defect' ? ' (a defect in the pull request the pass could not fix)' : ''}.`,
    ...unfixed.slice(0, 20).map((item) => `- ${item.kind}: ${item.text || 'no detail'}`),
    'The merge decision runs next: it decides on the checks, or hands the pull request to a person.'
  ].join('\n');
  await api.request('POST', `/repos/${repo}/issues/${number}/comments`, { body });
  return { outputs: { 'no-change': 'true', classification }, summary: [`Posted the no-change marker on PR #${number} (${classification}); red checks: ${red.join(', ')}.`] };
}

export async function fixFinish(ctx, api) {
  const id = ctx['check-run-id'];
  if (!/^[1-9][0-9]*$/.test(id)) return { outputs: {}, summary: ['No check run to finish.'] };
  const checkName = ctx['check-name'] || 'PR Fix';
  const conclusion = ctx.result === 'success' ? 'success' : 'failure';
  await api.request('PATCH', `/repos/${ctx.repo}/check-runs/${id}`, {
    status: 'completed',
    conclusion,
    completed_at: new Date().toISOString(),
    output: {
      title: conclusion === 'success' ? `${checkName} completed` : `${checkName} failed`,
      summary: conclusion === 'success'
        ? 'The AI harness completed one fix pass.'
        : 'The AI harness failed before completing the fix pass.'
    }
  });
  return { outputs: {}, summary: [`${checkName} ${conclusion}.`] };
}

// After a successful fix pass, starts the merge decision again: a decision skipped while the pass was running is never
// retried otherwise. Bounded by the fix rounds, since a merge decision never dispatches a fix.
export async function mergeDispatch(ctx, api) {
  const { repo } = ctx;
  const number = prNumber(ctx);
  const workflow = ctx['merge-workflow'];
  if (!workflow) return { outputs: {}, summary: ['No merge workflow to dispatch.'] };
  if (!WORKFLOW_FILE.test(workflow)) throw new Error(`'merge-workflow' must be a workflow file name, got '${workflow}'.`);
  const { data: repository } = await api.request('GET', `/repos/${repo}`);
  try {
    await api.request('POST', `/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
      ref: repository.default_branch,
      inputs: { pr_number: String(number) }
    });
  } catch (error) {
    if (error.status !== 404) throw error;
    const reason = `${workflow} is not on ${repository.default_branch}; PR #${number} was not dispatched.`;
    return { outputs: {}, summary: [reason], notice: reason };
  }
  return { outputs: {}, summary: [`Dispatched ${workflow} for PR #${number}.`] };
}

const REVIEW_THREADS = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        nodes { isResolved }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

export async function unresolvedThreads(api, repo, number) {
  const [owner, name] = repo.split('/');
  let unresolved = 0;
  let cursor = null;
  do {
    const result = await api.graphql(REVIEW_THREADS, { owner, repo: name, number, cursor });
    const threads = result.repository.pullRequest.reviewThreads;
    unresolved += threads.nodes.filter((thread) => !thread.isResolved).length;
    cursor = threads.pageInfo.hasNextPage ? threads.pageInfo.endCursor : null;
  } while (cursor);
  return unresolved;
}

// `filter=latest` is per check suite, and each workflow run has its own suite, so a cancelled run that a newer run of
// the same workflow superseded is still listed. Check runs are grouped by App, workflow file (from the run that owns
// the suite), and name, and only the newest of each group counts (latest start, then highest id). Same-named jobs of
// different workflows stay separate; a suite with no known workflow run is its own group.
export function newestPerWorkflow(checkRuns, runs = []) {
  const pathBySuite = new Map(runs.filter((run) => run.path).map((run) => [run.check_suite_id, run.path]));
  const group = (check) => {
    const suite = check.check_suite?.id;
    const source = pathBySuite.get(suite) ?? `suite:${suite ?? check.id}`;
    return JSON.stringify([check.app?.id ?? null, source, check.name]);
  };
  const order = (check) => [Date.parse(check.started_at ?? '') || 0, Number(check.id) || 0];
  const newest = new Map();
  for (const check of checkRuns) {
    const key = group(check);
    const current = newest.get(key);
    const [at, id] = order(check);
    const [currentAt, currentId] = current ? order(current) : [-1, -1];
    if (!current || at > currentAt || (at === currentAt && id > currentId)) newest.set(key, check);
  }
  return [...newest.values()];
}

// A fix pass that has not started yet (queued, waiting for the concurrency group or an environment) will answer the
// open threads, and its follow-up dispatches the decision again. A running pass shows as the running PR Fix check.
// Dispatched runs do not say which pull request they are for, so a queued run only counts when this pull request has
// review feedback newer than its last fix round (by anyone but that round's fixer), which a queued pass would answer.
const WAITING_RUN = new Set(['queued', 'pending', 'requested', 'waiting']);

async function fixQueued(ctx, api, pr, reviews, comments) {
  const { repo } = ctx;
  const workflow = ctx['fix-workflow'];
  if (!workflow) return false;
  if (!WORKFLOW_FILE.test(workflow)) throw new Error(`'fix-workflow' must be a workflow file name, got '${workflow}'.`);
  // Only a pull request that fix-gate would let run (opted in, not escalated, rounds left) can be what a run waits for.
  const standing = fixStanding(ctx, pr, comments, words(ctx['fix-branch-prefixes']));
  if (standing.reason || standing.rounds >= Number(ctx['max-rounds'] || 3)) return false;
  const lastRound = standing.markers.at(-1);
  const since = lastRound ? new Date(lastRound.created_at) : null;
  const fixer = lastRound?.user?.login;
  const ignored = new Set(words(ctx['ignore-authors']).map((login) => login.toLowerCase()));
  const reviewComments = await api.paginate(`/repos/${repo}/pulls/${pr.number}/comments`);
  const unanswered = [
    ...reviews.map((item) => ({ login: item.user?.login, at: item.submitted_at })),
    ...reviewComments.map((item) => ({ login: item.user?.login, at: item.created_at }))
  ].some((item) => item.login && item.login !== fixer && !ignored.has(item.login.toLowerCase())
    && item.at && (!since || new Date(item.at) > since));
  if (!unanswered) return false;
  try {
    const { data } = await api.request('GET', `/repos/${repo}/actions/workflows/${workflow}/runs?per_page=50`);
    return (data?.workflow_runs ?? []).some((run) => WAITING_RUN.has(run.status));
  } catch (error) {
    if (error.status === 404) return false;
    throw error;
  }
}

// A blocked pull request gets a fix pass (which merges the base and repairs CI) when fix-gate would let one run on this
// head. The dispatch leaves a bot marker of the head, so a later decision on the same head waits for that pass (its push
// starts the checks, review, and QA again) instead of dispatching another; dispatched runs do not say which pull
// request they serve, so the marker, not the fix workflow's queue, is what ties the pass to this pull request.
// Otherwise (no fix workflow, not opted in, escalated, out of rounds, or a pass already ran on this head and left the
// block) a person is told instead of the pull request waiting silently.
const REPAIR_DISPATCHED = (head) => [
  `<!-- merge-decision repair-dispatched head=${head} -->`,
  `<!-- merge-decision conflicts-dispatched head=${head} -->`,
  `<!-- quality-failure dispatched head=${head} -->`
];
export async function repairRoute(ctx, pr, comments, kind = 'fix') {
  const workflow = ctx['fix-workflow'];
  if (!workflow) return 'handoff';
  if (!WORKFLOW_FILE.test(workflow)) throw new Error(`'fix-workflow' must be a workflow file name, got '${workflow}'.`);
  const standing = fixStanding(ctx, pr, comments, words(ctx['fix-branch-prefixes']));
  // Conflict passes have their own rounds: a conflict is repaired while `max-conflict-rounds` are left, whatever the
  // other fix rounds used.
  const conflict = kind === 'conflict';
  const used = conflict ? standing.conflictRounds : standing.rounds;
  const limit = conflict ? Number(ctx['max-conflict-rounds'] || 2) : Number(ctx['max-rounds'] || 3);
  if (standing.reason || used >= limit) return 'handoff';
  if ([...standing.markers, ...(conflict ? standing.conflictMarkers : [])].some((comment) => markerHead(comment) === pr.head.sha)) return 'handoff';
  const markers = REPAIR_DISPATCHED(pr.head.sha);
  if (comments.some((comment) => comment.user?.type === 'Bot' && markers.some((marker) => comment.body?.includes(marker)))) return 'queued';
  return 'fix';
}

// Runs started by review or check events (such as the feedback dispatcher) are not CI; their checks are ignored.
export const DISPATCHER_EVENTS = new Set(['pull_request_review', 'pull_request_review_comment', 'check_run', 'workflow_run']);

export async function mergeGate(ctx, api, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))) {
  const { repo } = ctx;
  const number = prNumber(ctx);
  let pr;
  for (let attempt = 1; attempt <= 5; attempt++) {
    ({ data: pr } = await api.request('GET', `/repos/${repo}/pulls/${number}`));
    if (pr.state !== 'open' || pr.mergeable !== null) break;
    if (attempt < 5) await sleep(3000);
  }
  const headSha = pr.head.sha;
  if (pr.state !== 'open') return skip(`PR #${number} is not open.`);
  if (pr.draft) return skip(`PR #${number} is a draft.`);
  const prefixes = words(ctx['branch-prefixes']);
  if (prefixes.length > 0 && !prefixes.some((prefix) => pr.head.ref.startsWith(prefix))) {
    return skip(`PR #${number} head branch ${pr.head.ref} matches no branch-prefixes.`);
  }
  const holdLabels = words(ctx['hold-labels']);
  const heldBy = pr.labels.map((label) => label.name).filter((name) => holdLabels.includes(name));
  if (heldBy.length > 0) return skip(`PR #${number} has the ${heldBy.join(', ')} label.`);
  if (pr.mergeable === null) return skip(`GitHub has not computed whether PR #${number} is mergeable.`);
  // A blocked pull request that nothing else moves (conflicts, red checks, a standing request for changes) is sent to a
  // fix pass or to a person, never left waiting silently.
  let issueComments;
  const repair = async (reason, fixable, kind = 'fix') => {
    issueComments ??= await api.paginate(`/repos/${repo}/issues/${number}/comments`);
    const route = fixable ? await repairRoute(ctx, pr, issueComments, kind) : 'handoff';
    const outputs = { action: 'skip', pr_number: String(pr.number), head_sha: headSha };
    if (route === 'queued') return { ...skip(`${reason}; the ${ctx['fix-workflow']} pass dispatched for ${headSha} handles it.`), outputs };
    if (route === 'fix') return { outputs: { ...outputs, repair: 'fix', repair_reason: reason }, summary: [`skipped: ${reason}; dispatching ${ctx['fix-workflow']}.`] };
    return { outputs: { ...outputs, repair: 'handoff', repair_reason: reason }, summary: [`skipped: ${reason}.`], notice: `${reason}.` };
  };
  if (pr.mergeable === false || pr.mergeable_state === 'dirty') {
    // A fix pass already running on this head (dispatched by the join, say) merges the base itself: another one would
    // only spend a round on the head it pushes.
    const fixName = ctx['check-name'] || 'PR Fix';
    const fixRuns = await paginateKey(api, `/repos/${repo}/commits/${headSha}/check-runs?check_name=${encodeURIComponent(fixName)}&filter=latest`, 'check_runs');
    if (fixRuns.some((check) => check.status !== 'completed')) {
      return skip(`PR #${number} has merge conflicts; the ${fixName} pass running on ${headSha} merges the base.`);
    }
    return repair(`PR #${number} has merge conflicts`, true, 'conflict');
  }

  const runs = await paginateKey(api, `/repos/${repo}/actions/runs?head_sha=${headSha}`, 'workflow_runs');
  const ignoredSuites = new Set(runs.filter((run) => DISPATCHER_EVENTS.has(run.event)).map((run) => run.check_suite_id));
  const checkRuns = newestPerWorkflow((await paginateKey(api, `/repos/${repo}/commits/${headSha}/check-runs?filter=latest`, 'check_runs'))
    .filter((check) => !ignoredSuites.has(check.check_suite?.id)), runs);
  const pending = checkRuns.filter((check) => check.status !== 'completed').map((check) => check.name);
  if (pending.length > 0) return skip(`checks still running on ${headSha}: ${pending.join(', ')}.`);
  const failed = checkRuns
    .filter((check) => !['success', 'neutral', 'skipped'].includes(check.conclusion))
    .map((check) => `${check.name} (${check.conclusion})`);
  if (failed.length > 0) {
    // A fix pass can repair CI; a failed AI check (the review, QA, or a fix pass itself) needs its own rerun or a person.
    const aiChecks = new Set(['Code Review', 'AI QA', 'PR Fix', ctx['review-check-name'], ctx['qa-check-name'], ctx['check-name']].filter(Boolean));
    const fixable = checkRuns.some((check) => !['success', 'neutral', 'skipped'].includes(check.conclusion) && !aiChecks.has(check.name));
    return repair(`checks not successful on ${headSha}: ${failed.join(', ')}`, fixable);
  }
  const { data: status } = await api.request('GET', `/repos/${repo}/commits/${headSha}/status`);
  if (status.total_count > 0 && status.state === 'pending') return skip(`commit statuses are pending on ${headSha}.`);
  if (status.total_count > 0 && status.state !== 'success') return repair(`commit statuses are ${status.state} on ${headSha}`, true);

  const reviews = await api.paginate(`/repos/${repo}/pulls/${number}/reviews`);
  const latest = new Map();
  for (const review of reviews) {
    if (!review.user || !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) continue;
    latest.set(review.user.login, review);
  }
  // An AI reviewer publishes nothing on a head with nothing new, so its request for changes counts only on the head it
  // reviewed; the join already weighed that review. A person's request stands until that person reviews again.
  const requests = [...latest.values()]
    .filter((review) => review.state === 'CHANGES_REQUESTED' && (review.user.type !== 'Bot' || review.commit_id === headSha));
  const changesRequested = requests.map((review) => review.user.login);
  if (changesRequested.length > 0) {
    const reason = `changes requested by ${changesRequested.join(', ')}`;
    // An AI reviewer's request on this head is what the join sends to a fix pass; while such a pass can still run on the
    // head, it answers the request, so only a pass that cannot run (or already ran here) needs a person.
    if (requests.every((review) => review.user.type === 'Bot')) {
      issueComments ??= await api.paginate(`/repos/${repo}/issues/${number}/comments`);
      if ((await repairRoute(ctx, pr, issueComments)) !== 'handoff') return skip(`${reason}; a fix pass on ${headSha} answers it.`);
    }
    return repair(reason, false);
  }
  const approvals = [...latest.values()].filter((review) => review.state === 'APPROVED'
    && review.commit_id === headSha
    && review.user.type === 'User'
    && !review.user.login.endsWith('[bot]')).length;
  // The exemption needs both: a matching base and an exempt author (by default any GitHub App bot, never a person).
  const exemptPrefixes = words(ctx['human-approval-exempt-base-prefixes']);
  const exemptAuthors = words(ctx['human-approval-exempt-authors']).map((login) => login.toLowerCase());
  const author = pr.user?.login ?? '';
  const exemptBase = exemptPrefixes.some((prefix) => pr.base.ref.startsWith(prefix));
  const exemptAuthor = exemptAuthors.length > 0
    ? exemptAuthors.includes(author.toLowerCase())
    : pr.user?.type === 'Bot' && /\[bot\]$/i.test(author);
  // An approval label (for example legal text that needs a person's sign-off) cancels the exemption, so only a human
  // approval of the head commit lets the decision run, while the fix passes keep working on the pull request.
  const approvalLabels = words(ctx['approval-labels']);
  const approvalLabel = pr.labels.map((label) => label.name).find((name) => approvalLabels.includes(name));
  const configured = Number(ctx['required-human-approvals'] || 1);
  // With `human-approval-min-risk`, an exempt base needs no approval before the decision whoever the author is: the
  // decision rates the risk first and asks for the approval only at or above that rating.
  const minRisk = ctx['human-approval-min-risk'];
  if (minRisk && !/^[1-5]$/.test(minRisk)) throw new Error(`'human-approval-min-risk' must be an integer from 1 to 5, got '${minRisk}'.`);
  const riskGate = Boolean(minRisk) && exemptBase && !approvalLabel;
  const required = approvalLabel ? Math.max(1, configured) : riskGate ? 0 : exemptBase && exemptAuthor ? 0 : configured;
  const outputs = {
    action: 'skip',
    pr_number: String(pr.number),
    required_approvals: String(required),
    ...(riskGate ? { risk_min: minRisk, risk_approvals: String(Math.max(1, configured)) } : {})
  };
  if (approvals < required) {
    const reason = `${approvals} of ${required} human approvals on ${headSha}${approvalLabel ? ` (the ${approvalLabel} label needs one)` : ''}.`;
    return { outputs: { ...outputs, request_review: 'true' }, summary: [`skipped: ${reason}`], notice: reason };
  }

  const unresolved = await unresolvedThreads(api, repo, number);
  const comments = await api.paginate(`/repos/${repo}/issues/${number}/comments`);
  if (unresolved > 0) {
    if (await fixQueued(ctx, api, pr, reviews, comments)) {
      return { ...skip(`${unresolved} unresolved review thread(s); a ${ctx['fix-workflow']} run is queued.`), outputs };
    }
    // Nothing else will resolve them, so a person is told instead of the pull request waiting silently.
    const reason = `${unresolved} unresolved review thread(s).`;
    return { outputs: { ...outputs, handoff: 'true' }, summary: [`skipped: ${reason}`], notice: reason };
  }

  const marker = `<!-- merge-decision head=${headSha} -->`;
  const decided = comments.filter((comment) => comment.user?.type === 'Bot' && comment.body?.includes(marker)).at(-1);
  // `/ai-resume merge-decision` leaves a redecide marker: one new decision on the current head, since the next decision
  // record is newer than it.
  const redecide = decided && comments.some((comment) => comment.user?.type === 'Bot'
    && comment.body?.includes(REDECIDE_MARKER)
    && new Date(comment.created_at) > new Date(decided.created_at));
  if (decided && !redecide) {
    return { ...skip(`a merge decision was already made for ${headSha}.`), outputs };
  }

  return {
    outputs: { ...outputs, action: 'decide', head_sha: headSha, base_ref: pr.base.ref, base_sha: pr.base.sha },
    summary: [`Merge gates passed for PR #${number} on ${headSha}.`]
  };
}

// The merge-risk skill ends its output with `merge-risk-result: merged | held | not-evaluated`. Older skills only print
// `PR #<n>: MERGE | HOLD`. Anything else, or a failed harness without a result, could not be evaluated.
export function parseMergeOutcome(text = '', harnessOutcome = 'success') {
  const results = [...text.matchAll(/^[\s>*`_]*merge-risk-result:[\s*`_]*(merged|held|not-evaluated)\b/gim)];
  if (results.length > 0) return results.at(-1)[1].toLowerCase();
  if (harnessOutcome !== 'success') return 'not-evaluated';
  const verdicts = [...text.matchAll(/PR #\d+:[\s*`_]*(MERGE|HOLD|NOT EVALUATED)\b/g)];
  const verdict = verdicts.at(-1)?.[1];
  if (verdict === 'MERGE') return 'merged';
  if (verdict === 'HOLD') return 'held';
  return 'not-evaluated';
}

// With `human-approval-min-risk`, a held decision ends with `merge-risk-human-approval: required` when its rating needs
// a person's approval of the head. Only a held decision can need one.
export function parseHumanApproval(text = '', result = '') {
  if (result !== 'held') return '';
  const lines = [...text.matchAll(/^[\s>*`_]*merge-risk-human-approval:[\s*`_]*(required|not-required|satisfied)\b/gim)];
  return lines.at(-1)?.[1].toLowerCase() ?? '';
}

export async function mergeOutcome(ctx) {
  const file = ctx['output-file'] || `${process.env.RUNNER_TEMP ?? ''}/ai-harness-output`;
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    // No output: the harness did not run far enough to decide.
  }
  const result = parseMergeOutcome(text, ctx.outcome || 'success');
  const humanApproval = parseHumanApproval(text, result);
  const summary = [`Merge decision result: ${result}.`];
  if (result === 'not-evaluated') {
    const reason = 'the merge decision could not be evaluated; it is handed to a person and the head is not marked as decided.';
    return { outputs: { result }, summary, notice: reason };
  }
  if (humanApproval === 'required') summary.push('The risk rating needs a human approval of the head commit before the merge.');
  return { outputs: { result, human_approval: humanApproval }, summary };
}

export async function mergeRecord(ctx, api) {
  const number = prNumber(ctx);
  const headSha = ctx['head-sha'];
  if (!SHA.test(headSha)) throw new Error(`'head-sha' must be a full commit SHA, got '${headSha}'.`);
  const body = `<!-- merge-decision head=${headSha} -->\nMerge decision recorded for ${headSha}; a new commit triggers a new decision.`;
  await api.request('POST', `/repos/${ctx.repo}/issues/${number}/comments`, { body });
  return { outputs: {}, summary: [`Recorded the merge decision on PR #${number}.`] };
}

// A reviewer that cannot approve (for example on its own pull request) leaves a clean grade as a comment: the top grade
// alone, plus `Ticket:` lines.
export function isCleanGrade(body = '') {
  const lines = (body ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines[0] === '★★★★★' && lines.slice(1).every((line) => /^Ticket:/i.test(line));
}

// What a review asks for: `merge` (an approval or a clean grade), `fix` (changes requested or actionable comments), or
// nothing, with the reason.
export function reviewOutcome(review = {}, comments = [], { ignored = new Set(), replyIgnored = new Set(), allReplies = false } = {}) {
  const author = (review.user?.login ?? '').toLowerCase();
  const state = String(review.state).toLowerCase();
  if (state === 'approved') return { outcome: 'merge', reason: 'the review approves' };
  if (state !== 'changes_requested' && state !== 'commented') return { outcome: null, reason: `review state ${state}.` };
  const hasBody = Boolean(review.body?.trim());
  const actionable = state === 'changes_requested' || hasBody || comments.length > 0;
  const replyOnly = state === 'commented' && !hasBody && comments.length > 0 && comments.every((comment) => comment.in_reply_to_id);
  // A clean grade asks for no change, so it never dispatches a fix, even with threads still open: the merge gate
  // hands those to a person. Two clean reviews of one head then never start two fix passes.
  if (state === 'commented' && comments.length === 0 && isCleanGrade(review.body)) return { outcome: 'merge', reason: 'the review is a clean grade' };
  if (ignored.has(author)) return { outcome: null, reason: `reviews by ${review.user?.login} are ignored.` };
  if (replyOnly && (allReplies || replyIgnored.has(author))) return { outcome: null, reason: `the review by ${review.user?.login} only replies to existing threads.` };
  if (!actionable) return { outcome: null, reason: 'the review has no body and no inline comments.' };
  return { outcome: 'fix', reason: 'the review asks for changes' };
}

export const JOIN_MARKER = /<!-- quality-join (head=[0-9a-f]{40} review-check=\d+ qa-check=\d+ reviews=\d+) -->/;
const RUN_ID = /\/actions\/runs\/(\d+)/;

// The newest completed check run of that name on the head whose run is the given workflow, dispatched on the default
// branch of this repository. Any App with `checks: write`, or a workflow added on a pull request branch, can create a
// check run with the same name; only the run that created it tells the real one apart. GitHub replaces the
// `details_url` of a check run created with the Actions token by the check's own page, so the creating run records its
// id in `external_id`; a `details_url` that points at a run is the fallback.
async function trustedCheck(api, repo, head, name, workflow, defaultBranch) {
  return (await trustedCheckRun(api, repo, head, name, workflow, defaultBranch))?.check ?? null;
}

// The newest check run of `name` on the head that a `workflow` run dispatched on the default branch reported, with that
// run.
async function trustedCheckRun(api, repo, head, name, workflow, defaultBranch) {
  const checks = (await paginateKey(api, `/repos/${repo}/commits/${head}/check-runs?check_name=${encodeURIComponent(name)}`, 'check_runs'))
    .filter((check) => check.name === name)
    .sort((a, b) => (Date.parse(b.started_at ?? '') || 0) - (Date.parse(a.started_at ?? '') || 0) || b.id - a.id);
  for (const check of checks) {
    const id = /^\d+$/.test(check.external_id ?? '') ? check.external_id : RUN_ID.exec(check.details_url ?? '')?.[1];
    if (!id) continue;
    let run;
    try {
      ({ data: run } = await api.request('GET', `/repos/${repo}/actions/runs/${id}`));
    } catch (error) {
      if (error.status === 404) continue;
      throw error;
    }
    if (String(run.path ?? '').split('@')[0] === `.github/workflows/${workflow}` && run.head_branch === defaultBranch
      && run.event === 'workflow_dispatch' && run.repository?.full_name === repo) return { check, run };
  }
  return null;
}

// Joins the code review and the QA check of one head commit, which run as separate workflows. It runs when either
// check completes and on every review, and decides only once both checks of the head have completed: the review side
// asks for a fix when the newest substantive review of the head by any reviewer (not a reply to existing threads,
// not by `ignore-authors`) does, and otherwise approves, even with no review at all (a reviewer with nothing new publishes none; the merge gate
// still hands open threads to a person). Both approving dispatches the merge workflow; otherwise the fix workflow, which
// handles the review threads and the QA report together. Each decision is recorded with a bot marker of the head, both
// check runs, and the newest substantive review, so it is dispatched once, and a QA rerun or a new review decides again.
// Callers serialize joins per pull request with a concurrency group; every join reads the whole state, so a join the
// group drops is made up by the next one.
export async function qualityJoin(ctx, api, number) {
  const { repo } = ctx;
  const qaName = ctx['qa-check-name'];
  const reviewName = ctx['review-check-name'] || 'Code Review';
  const qaWorkflow = ctx['qa-workflow'] || 'qa.yml';
  const reviewWorkflow = ctx['review-workflow'] || 'code-review.yml';
  if (!qaName) throw new Error("'qa-check-name' is required to join the review and QA.");
  for (const name of ['fix-workflow', 'merge-workflow']) {
    if (!WORKFLOW_FILE.test(ctx[name])) throw new Error(`'${name}' must be a workflow file name, got '${ctx[name]}'.`);
  }
  for (const [name, value] of [['qa-workflow', qaWorkflow], ['review-workflow', reviewWorkflow]]) {
    if (!WORKFLOW_FILE.test(value)) throw new Error(`'${name}' must be a workflow file name, got '${value}'.`);
  }
  const lower = (value) => words(value).map((login) => login.toLowerCase());
  const { data: pr } = await api.request('GET', `/repos/${repo}/pulls/${number}`);
  if (pr.state !== 'open') return { summary: [`Skipped: PR #${number} is not open.`] };
  if (pr.head.repo?.full_name !== repo) return { summary: [`Skipped: PR #${number} comes from a fork.`] };
  const head = pr.head.sha;
  const short = head.slice(0, 7);
  const { data: repository } = await api.request('GET', `/repos/${repo}`);
  const defaultBranch = repository.default_branch;

  const review = await trustedCheck(api, repo, head, reviewName, reviewWorkflow, defaultBranch);
  if (!review || review.status !== 'completed') return { summary: [`Waiting for ${reviewName} on ${short}; its end joins ${qaName}.`] };
  if (review.conclusion !== 'success') {
    const reason = `${reviewName} on ${short} ended ${review.conclusion}; rerun it to continue.`;
    return { summary: [reason], notice: reason };
  }
  const qa = await trustedCheck(api, repo, head, qaName, qaWorkflow, defaultBranch);
  if (!qa || qa.status !== 'completed') return { summary: [`Waiting for ${qaName} on ${short}; its end joins ${reviewName}.`] };
  if (!['success', 'failure'].includes(qa.conclusion)) {
    const reason = `${qaName} on ${short} ended ${qa.conclusion} without a verdict; rerun it to continue.`;
    return { summary: [reason], notice: reason };
  }

  const options = { ignored: new Set(lower(ctx['ignore-authors'])), allReplies: true };
  const reviews = (await api.paginate(`/repos/${repo}/pulls/${number}/reviews`))
    .filter((item) => item.commit_id === head && item.submitted_at);
  // Each reviewer's newest substantive review of the head is what that reviewer asks for now: a person who requested
  // changes and then approved the same head after discussion no longer asks for a fix.
  let newest = 0;
  const latest = new Map();
  for (const item of [...reviews].sort((x, y) => Date.parse(x.submitted_at) - Date.parse(y.submitted_at) || x.id - y.id)) {
    const state = String(item.state).toLowerCase();
    const comments = ['changes_requested', 'commented'].includes(state)
      ? await api.paginate(`/repos/${repo}/pulls/${number}/reviews/${item.id}/comments`)
      : [];
    const { outcome } = reviewOutcome(item, comments, options);
    if (!outcome) continue;
    newest = Math.max(newest, Number(item.id));
    latest.set((item.user?.login ?? '').toLowerCase(), { login: item.user?.login ?? 'someone', outcome });
  }
  const askers = [...latest.values()].filter((item) => item.outcome === 'fix').map((item) => item.login);

  const key = `head=${head} review-check=${review.id} qa-check=${qa.id} reviews=${newest}`;
  const comments = await api.paginate(`/repos/${repo}/issues/${number}/comments`);
  if (comments.some((comment) => comment.user?.type === 'Bot' && JOIN_MARKER.exec(comment.body ?? '')?.[1] === key)) {
    return { summary: [`Already joined ${reviewName} and ${qaName} of ${short} with these reviews.`] };
  }

  const qaPassed = qa.conclusion === 'success';
  const merge = askers.length === 0 && qaPassed;
  const workflow = merge ? ctx['merge-workflow'] : ctx['fix-workflow'];
  // Dispatch before recording, so a failed dispatch is retried by the next join instead of being marked done.
  try {
    await api.request('POST', `/repos/${repo}/actions/workflows/${workflow}/dispatches`, { ref: defaultBranch, inputs: { pr_number: String(number) } });
  } catch (error) {
    if (error.status !== 404) throw error;
    const reason = `${workflow} is not on ${defaultBranch}; PR #${number} was not dispatched.`;
    return { summary: [reason], notice: reason };
  }
  const reviewText = askers.length > 0 ? `changes requested by ${askers.join(', ')}` : 'approved';
  const body = [
    `<!-- quality-join ${key} -->`,
    `Quality join for ${short}: code review ${reviewText}, [${qaName}](${qa.html_url ?? qa.details_url ?? ''}) ${qaPassed ? 'approved' : 'changes required'}.`,
    merge ? `Both approved: dispatched ${workflow}.` : `Dispatched ${workflow} to fix the findings of ${[askers.length > 0 && 'the review', !qaPassed && qaName].filter(Boolean).join(' and ')}.`
  ].join('\n');
  await api.request('POST', `/repos/${repo}/issues/${number}/comments`, { body });
  return { summary: [`Joined ${reviewName} and ${qaName} of ${short}: dispatched ${workflow} for PR #${number}.`] };
}

export async function qualityJoinCommand(ctx, api) {
  const result = await qualityJoin(ctx, api, prNumber(ctx));
  return { outputs: {}, ...result };
}

// Turns a review or a check run into a fix or merge workflow dispatch on the default branch, so a pull request can
// never change its own fixer or merger.
export async function feedbackDispatch(ctx, api) {
  const { repo, event = {}, eventName } = ctx;
  const ref = event.repository?.default_branch ?? '';
  const fixWorkflow = ctx['fix-workflow'];
  const mergeWorkflow = ctx['merge-workflow'];
  const mergeCheckName = ctx['merge-check-name'];
  for (const [name, value] of [['fix-workflow', fixWorkflow], ['merge-workflow', mergeWorkflow]]) {
    if (value && !WORKFLOW_FILE.test(value)) throw new Error(`'${name}' must be a workflow file name, got '${value}'.`);
  }
  const lower = (value) => words(value).map((login) => login.toLowerCase());
  const ignored = new Set(lower(ctx['ignore-authors']));
  const replyIgnored = new Set(lower(ctx['ignore-reply-authors']));
  const summary = [];
  const notices = [];

  async function dispatch(workflow, number) {
    try {
      await api.request('POST', `/repos/${repo}/actions/workflows/${workflow}/dispatches`, { ref, inputs: { pr_number: String(number) } });
      summary.push(`Dispatched ${workflow} for PR #${number}.`);
    } catch (error) {
      if (error.status !== 404) throw error;
      const reason = `${workflow} is not on ${ref}; PR #${number} was not dispatched.`;
      summary.push(reason);
      notices.push(reason);
    }
  }

  if (eventName === 'pull_request_review') {
    const { review = {}, pull_request: pullRequest = {} } = event;
    if (pullRequest.head?.repo?.full_name !== repo) {
      summary.push(`Skipped: PR #${pullRequest.number} comes from a fork.`);
    } else if (ctx['qa-check-name']) {
      // Every review event joins from the pull request's state, so a join that the concurrency group dropped (it keeps
      // one pending run) is made up by the next one, whatever review triggered it.
      const joined = await qualityJoin(ctx, api, pullRequest.number);
      summary.push(...joined.summary);
      if (joined.notice) notices.push(joined.notice);
    } else {
      const comments = ['changes_requested', 'commented'].includes(String(review.state).toLowerCase())
        ? await api.paginate(`/repos/${repo}/pulls/${pullRequest.number}/reviews/${review.id}/comments`)
        : [];
      const { outcome, reason } = reviewOutcome(review, comments, { ignored, replyIgnored });
      const workflow = outcome === 'merge' ? mergeWorkflow : outcome === 'fix' ? fixWorkflow : '';
      if (!outcome) summary.push(`Skipped: ${reason}`);
      else if (!workflow) summary.push(`Skipped: ${reason}, and ${outcome === 'merge' ? 'merge' : 'fix'}-workflow is empty.`);
      else await dispatch(workflow, pullRequest.number);
    }
  } else if (eventName === 'check_run') {
    const checkRun = event.check_run ?? {};
    if (!mergeWorkflow || !mergeCheckName) {
      summary.push('Skipped: merge-workflow or merge-check-name is empty.');
    } else if (checkRun.name !== mergeCheckName || checkRun.status !== 'completed' || checkRun.conclusion !== 'success') {
      summary.push(`Skipped: check run ${checkRun.name} (${checkRun.status}/${checkRun.conclusion}) is not a successful ${mergeCheckName}.`);
    } else {
      // pull_requests only lists same-repository pull requests whose head matches the check run.
      const numbers = (checkRun.pull_requests ?? []).filter((pr) => pr.head?.repo?.id === pr.base?.repo?.id).map((pr) => pr.number);
      if (numbers.length === 0) summary.push('Skipped: the check run has no same-repository pull request.');
      for (const number of numbers) await dispatch(mergeWorkflow, number);
    }
  } else {
    summary.push(`Skipped: unsupported event ${eventName}.`);
  }
  return { outputs: {}, summary, ...(notices.length > 0 ? { notice: notices.join(' ') } : {}) };
}

// After a pull request merged into `base-ref`, the other open pull requests into it may conflict now. GitHub runs no
// pull_request checks on a conflicting head, so their review and QA would never finish and nothing would move them:
// each conflicting one gets `merge-workflow`, whose gate sends it to a fix pass that merges the base (or hands it off).
export async function siblingConflicts(ctx, api, sleep = pause) {
  const { repo } = ctx;
  const base = ctx['base-ref'];
  const workflow = ctx['merge-workflow'];
  if (!base) throw new Error("'base-ref' is required.");
  if (!workflow) return { outputs: { conflicting: '' }, summary: ['No merge workflow to dispatch.'] };
  if (!WORKFLOW_FILE.test(workflow)) throw new Error(`'merge-workflow' must be a workflow file name, got '${workflow}'.`);
  const prefixes = words(ctx['branch-prefixes']);
  const merged = /^[1-9][0-9]*$/.test(ctx['pr-number'].replace(/^#/, '')) ? prNumber(ctx) : null;
  const open = (await api.paginate(`/repos/${repo}/pulls?state=open&base=${encodeURIComponent(base)}&per_page=100`))
    .filter((pr) => pr.number !== merged && !pr.draft && pr.head?.repo?.full_name === repo
      && (prefixes.length === 0 || prefixes.some((prefix) => pr.head.ref.startsWith(prefix))));
  const summary = [];
  const conflicting = [];
  const unknown = [];
  for (const item of open) {
    const pr = await readMergeable(api, repo, item.number, sleep, 10);
    if (pr.state !== 'open') continue;
    if (pr.mergeable === false) conflicting.push(pr.number);
    else if (pr.mergeable === null) unknown.push(pr.number);
  }
  // A conflicting head gets no checks, so nothing else would decide these again: the merge decision reads them again
  // and skips unless they conflict.
  if (unknown.length > 0) summary.push(`GitHub has not computed whether ${unknown.map((n) => `#${n}`).join(', ')} merge; dispatching the decision for them too.`);
  conflicting.push(...unknown);
  if (conflicting.length === 0) {
    summary.unshift(`No open pull request into ${base} conflicts (${open.length} checked).`);
    return { outputs: { conflicting: '' }, summary };
  }
  const { data: repository } = await api.request('GET', `/repos/${repo}`);
  const notices = [];
  for (const number of conflicting) {
    try {
      await api.request('POST', `/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
        ref: repository.default_branch,
        inputs: { pr_number: String(number) }
      });
      summary.push(`PR #${number} ${unknown.includes(number) ? 'may conflict' : 'conflicts'} with ${base}: dispatched ${workflow}.`);
    } catch (error) {
      notices.push(`Could not dispatch ${workflow} for conflicting PR #${number} (${error.status ?? error.message}).`);
    }
  }
  summary.push(...notices);
  return { outputs: { conflicting: conflicting.join(',') }, summary, ...(notices.length > 0 ? { notice: notices.join(' ') } : {}) };
}

const DEFAULT_INFRASTRUCTURE_STEPS = '^(Set up job|Initialize containers|Complete job|Post .+)$';
const MAX_LISTED_JOBS = 20;
const QUALITY_HANDOFF = (head) => `<!-- quality-failure handoff head=${head} -->`;
const plain = (text = '', length = 120) => {
  const value = String(text).replace(/[`\r\n]+/g, ' ').trim();
  return value.length > length ? `${value.slice(0, length - 1)}…` : value;
};

function pattern(ctx, name, fallback = '') {
  const source = ctx[name] || fallback;
  if (!source) return null;
  try {
    return new RegExp(source);
  } catch (error) {
    throw new Error(`'${name}' is not a valid regular expression: ${error.message}`);
  }
}

// Failed jobs of the attempt of a run, split into failures a fix pass can repair (a failed step that runs project
// code) and failures of the runner or the infrastructure: a job that was cancelled, timed out, or failed in a setup
// step or without a failed step. Jobs matching `ignore-jobs` (an aggregate job that fails whenever another does) never
// count.
async function runFailures(api, repo, run, ignoreJobs, infrastructureSteps) {
  const attempt = run.run_attempt ?? 1;
  const jobs = (await paginateKey(api, `/repos/${repo}/actions/runs/${run.id}/attempts/${attempt}/jobs`, 'jobs'))
    .filter((job) => !ignoreJobs?.test(job.name ?? ''));
  const failures = [];
  const cancelled = [];
  const infrastructure = [];
  for (const job of jobs) {
    if (job.conclusion === 'cancelled') {
      cancelled.push(`${plain(job.name)} (cancelled)`);
      continue;
    }
    if (['timed_out', 'startup_failure'].includes(job.conclusion)) {
      infrastructure.push(`${plain(job.name)} (${job.conclusion})`);
      continue;
    }
    if (job.conclusion !== 'failure') continue;
    const steps = (job.steps ?? []).filter((step) => step.conclusion === 'failure').map((step) => step.name ?? '');
    const project = steps.filter((name) => !infrastructureSteps.test(name));
    if (project.length > 0) failures.push({ name: job.name ?? '', steps: project, url: job.html_url ?? '' });
    else infrastructure.push(`${plain(job.name)} (${steps.length > 0 ? `failed in ${steps.map((step) => plain(step)).join(', ')}` : 'failed without a failed step'})`);
  }
  return { failures, cancelled, infrastructure };
}

// The newest completed run of the same workflow on the base branch (its pushes, or the pull requests from it), so a
// failure the base already has is never sent to a fix pass of a pull request that cannot repair it.
async function baseRun(api, repo, run, base) {
  if (!run.workflow_id || !base) return null;
  const { data } = await api.request('GET', `/repos/${repo}/actions/workflows/${run.workflow_id}/runs?branch=${encodeURIComponent(base)}&status=completed&per_page=20`);
  return (data?.workflow_runs ?? []).find((item) => item.id !== run.id && ['success', 'failure'].includes(item.conclusion)) ?? null;
}

function failureInstructions(run, repo, head, failures) {
  const listed = failures.slice(0, MAX_LISTED_JOBS).map((failure) => `- \`${plain(failure.name)}\`, failed step ${failure.steps.map((step) => `\`${plain(step)}\``).join(', ')}${failure.url ? `: ${failure.url}` : ''}`);
  if (failures.length > MAX_LISTED_JOBS) listed.push(`- and ${failures.length - MAX_LISTED_JOBS} more failed jobs in the run.`);
  return [
    `The \`${plain(run.name || 'quality')}\` workflow failed on the head commit ${head} (${run.html_url ?? `run ${run.id}`}). Failed jobs:`,
    ...listed,
    '',
    `Read the log of each failed job (\`gh run view ${run.id} --repo ${repo} --log-failed\`), find the root cause in this pull request's code, tests, or dependencies, fix it with the smallest change, run the same check locally where you can, and push. Never skip, weaken, or delete a check or a test to make it pass. When a failure is not caused by the repository (an advisory without a fixed version, a runner, network, or credential problem), push nothing for it and say so in one pull request comment.`
  ].join('\n');
}

// A failed quality workflow of an opted-in pull request otherwise stalls the flow: its success is what dispatches the
// review and QA whose join dispatches the fix. The workflow_run event of that failure dispatches `fix-workflow` with the
// failed jobs as instructions, within the fix rounds (fix-gate escalates once they are used up). It hands off instead of
// fixing what a pass cannot repair (a cancelled, timed-out, or runner failure, a failure the base branch already has,
// or a head a pass already ran on), and does nothing for a cancelled run (a newer push superseded it).
export async function qualityFailure(ctx, api) {
  const { repo, eventName, event = {} } = ctx;
  const run = event.workflow_run ?? {};
  const name = plain(run.name || 'The workflow');
  if (eventName && eventName !== 'workflow_run') return skip(`unsupported event ${eventName}.`);
  if (run.conclusion !== 'failure') return skip(`${name} ended ${run.conclusion ?? 'without a conclusion'}; only a failure dispatches a fix.`);
  if (run.event !== 'pull_request') return skip(`${name} ran for a ${run.event} event, not a pull request.`);
  if (run.head_repository?.full_name && run.head_repository.full_name !== repo) return skip(`${name} ran for a fork.`);
  const fixWorkflow = ctx['fix-workflow'];
  if (!WORKFLOW_FILE.test(fixWorkflow)) throw new Error(`'fix-workflow' must be a workflow file name, got '${fixWorkflow}'.`);
  const ignoreJobs = pattern(ctx, 'ignore-jobs');
  const infrastructureSteps = pattern(ctx, 'infrastructure-steps', DEFAULT_INFRASTRUCTURE_STEPS);
  const head = run.head_sha;

  let number = (run.pull_requests ?? []).find((item) => item.head?.sha === head)?.number;
  if (!number) {
    const { data } = await api.request('GET', `/repos/${repo}/commits/${head}/pulls`);
    number = (data ?? []).find((item) => item.state === 'open' && item.head?.sha === head)?.number;
  }
  if (!number) return skip(`no open pull request has ${head} as its head.`);
  const { data: pr } = await api.request('GET', `/repos/${repo}/pulls/${number}`);
  if (pr.head.sha !== head) return skip(`PR #${number} moved on from ${head}; its new head runs ${name} again.`);
  const comments = await api.paginate(`/repos/${repo}/issues/${number}/comments`);
  const standing = fixStanding(ctx, pr, comments, words(ctx['branch-prefixes']));
  if (standing.reason) return skip(standing.reason);

  const outputs = { action: 'skip', pr_number: String(number), head_sha: head };
  const botMarked = (markers) => comments.some((comment) => comment.user?.type === 'Bot' && markers.some((marker) => comment.body?.includes(marker)));
  if (botMarked([QUALITY_HANDOFF(head)])) return { ...skip(`PR #${number} was already handed off for ${head}.`), outputs };
  const handoff = (reason) => ({
    outputs: { ...outputs, action: 'handoff', handoff: 'true', repair_reason: reason },
    summary: [`handoff: ${reason}.`],
    notice: `${reason}.`
  });
  if (standing.markers.some((comment) => comment.body.match(FIX_MARKER)[2] === head)) {
    return handoff(`${name} still fails on ${head}, which a fix pass already ran on`);
  }
  if (botMarked(REPAIR_DISPATCHED(head))) return { ...skip(`a fix pass was already dispatched for ${head}.`), outputs };
  const fixName = ctx['check-name'] || 'PR Fix';
  const fixRuns = await paginateKey(api, `/repos/${repo}/commits/${head}/check-runs?check_name=${encodeURIComponent(fixName)}&filter=latest`, 'check_runs');
  if (fixRuns.some((check) => check.status !== 'completed')) return { ...skip(`the ${fixName} pass running on ${head} pushes a new head.`), outputs };

  const { failures, cancelled, infrastructure } = await runFailures(api, repo, run, ignoreJobs, infrastructureSteps);
  if (infrastructure.length > 0) {
    return handoff(`${name} failed on ${head} for reasons a fix pass cannot repair: ${infrastructure.join('; ')}`);
  }
  if (failures.length === 0) {
    return handoff(`${name} failed on ${head} without a failed job to fix${cancelled.length > 0 ? ` (${cancelled.join('; ')})` : ''}`);
  }
  const base = await baseRun(api, repo, run, pr.base.ref);
  if (base?.conclusion === 'failure') {
    const onBase = await runFailures(api, repo, base, ignoreJobs, infrastructureSteps);
    const baseJobs = new Set([...onBase.failures.map((failure) => failure.name)]);
    const shared = failures.filter((failure) => baseJobs.has(failure.name)).map((failure) => plain(failure.name));
    if (shared.length > 0) {
      return handoff(`${name} fails on ${head} in ${shared.join(', ')}, which already fail on ${pr.base.ref} (${base.html_url ?? `run ${base.id}`}); fix the base branch first`);
    }
  }

  const maxRounds = Number(ctx['max-rounds'] || 3);
  const instructions = failureInstructions(run, repo, head, failures);
  const { data: repository } = await api.request('GET', `/repos/${repo}`);
  const dispatch = (inputs) => api.request('POST', `/repos/${repo}/actions/workflows/${fixWorkflow}/dispatches`, { ref: repository.default_branch, inputs });
  try {
    try {
      await dispatch({ pr_number: String(number), instructions });
    } catch (error) {
      // A caller without an `instructions` input rejects it; its pass still reads the failed checks.
      if (error.status !== 422) throw error;
      await dispatch({ pr_number: String(number) });
    }
  } catch (error) {
    if (error.status !== 404) throw error;
    return handoff(`${name} failed on ${head}, and ${fixWorkflow} is not on ${repository.default_branch}, so no fix pass was dispatched`);
  }
  const round = standing.rounds >= maxRounds
    ? `the ${maxRounds} fix rounds are used up, so it escalates`
    : `fix round ${standing.rounds + 1} of ${maxRounds}`;
  const jobs = failures.slice(0, MAX_LISTED_JOBS).map((failure) => `\`${plain(failure.name)}\``).join(', ');
  const body = `<!-- quality-failure dispatched head=${head} -->\n${name} failed on ${head.slice(0, 7)} (${jobs}): dispatched ${fixWorkflow}, ${round}.`;
  await api.request('POST', `/repos/${repo}/issues/${number}/comments`, { body });
  return {
    outputs: { ...outputs, action: 'fix', round: String(standing.rounds + 1) },
    summary: [`${name} failed on ${head}: dispatched ${fixWorkflow} for PR #${number}, ${round}.`]
  };
}


// Glob of `run-paths` as a regular expression over a repository path: `**` crosses directories, `*` and `?` stay in
// one, `[...]` is a character class, and `{a,b}` an alternative.
export function globToRegExp(glob) {
  let source = '';
  let braces = 0;
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === '*') {
      if (glob[index + 1] === '*') {
        const slash = glob[index + 2] === '/';
        index += slash ? 2 : 1;
        source += slash ? '(?:.*/)?' : '.*';
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else if (char === '[') {
      const end = glob.indexOf(']', index + 2);
      if (end < 0) {
        source += '\\[';
      } else {
        const body = glob.slice(index + 1, end).replace(/\\/g, '\\\\');
        source += `[${body.startsWith('!') ? `^${body.slice(1)}` : body}]`;
        index = end;
      }
    } else if (char === '{') {
      braces += 1;
      source += '(?:';
    } else if (char === '}' && braces > 0) {
      braces -= 1;
      source += ')';
    } else if (char === ',' && braces > 0) {
      source += '|';
    } else {
      source += char.replace(/[.+^$()|\\/]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}${')'.repeat(braces)}$`);
}

// Whether a path is in scope: the last pattern that matches it decides, and a `!` pattern takes it out again.
export function pathMatcher(patterns) {
  const rules = patterns.map((pattern) => {
    const negated = pattern.startsWith('!');
    return { negated, regexp: globToRegExp((negated ? pattern.slice(1) : pattern).replace(/^\.?\//, '')) };
  });
  return (path) => {
    let matched = false;
    for (const rule of rules) if (rule.regexp.test(path)) matched = !rule.negated;
    return matched;
  };
}

// The pulls files API lists at most 3000 files.
const MAX_PULL_FILES = 3000;

// Whether QA runs on a pull request at all. With `skip-synced-from-default`, a pull request whose commits are all on the
// default branch (a sync of `main` into a release branch) is skipped: they had their QA there. With `run-paths`, QA runs
// only when a file the pull request changes (either name of a rename) is in scope. Anything it cannot read runs QA.
export async function qaScope(ctx, api) {
  const { repo } = ctx;
  const number = prNumber(ctx);
  const patterns = words(ctx['run-paths']);
  const syncSkip = ctx['skip-synced-from-default'] === 'true';
  const outputs = { pr_number: String(number) };
  const run = (reason) => ({ outputs: { ...outputs, action: 'run', result: 'run', reason }, summary: [`run: ${reason}`] });
  const skipQa = (result, reason) => ({ outputs: { ...outputs, action: 'skip', result, reason }, summary: [`skipped: ${reason}`], notice: reason });
  if (patterns.length === 0 && !syncSkip) return run('no `run-paths` and no `skip-synced-from-default`, so QA tests every pull request.');

  const { data: pr } = await api.request('GET', `/repos/${repo}/pulls/${number}`);
  const notes = [];
  if (syncSkip) {
    try {
      const { data: repository } = await api.request('GET', `/repos/${repo}`);
      const base = repository.default_branch;
      const { data: compare } = await api.request('GET', `/repos/${repo}/compare/${encodeURIComponent(base)}...${pr.head.sha}`);
      if (compare.ahead_by === 0) {
        return skipQa('synced', `every commit of PR #${number} is already on ${base}, where it had its QA.`);
      }
    } catch (error) {
      notes.push(`could not compare PR #${number} with the default branch (${error.message})`);
    }
  }
  if (patterns.length === 0) return run(notes.length > 0 ? `${notes[0]}, so QA runs.` : `PR #${number} brings commits that are not on the default branch.`);

  let files;
  try {
    files = await api.paginate(`/repos/${repo}/pulls/${number}/files`);
  } catch (error) {
    return run(`could not list the files of PR #${number} (${error.message}), so QA runs.`);
  }
  if (files.length >= MAX_PULL_FILES || (pr.changed_files ?? 0) > files.length) {
    return run(`the files API listed ${files.length} of the ${pr.changed_files ?? 'unknown number of'} files of PR #${number}, so QA runs.`);
  }
  const inScope = pathMatcher(patterns);
  for (const file of files) {
    const path = [file.filename, file.previous_filename].find((name) => name && inScope(name));
    if (path) return run(`PR #${number} changes ${path}, which matches \`run-paths\`.`);
  }
  return skipQa('no-runtime-changes', `none of the ${files.length} files PR #${number} changes matches \`run-paths\`, so it has no runtime change to test.`);
}

// Whether a pull request is ready for its checks right now. A rerun keeps the event payload of its first attempt, so a
// run that started while the pull request was a draft still reads `draft: true` after it was marked ready; jobs gated
// on this live state run on a rerun instead.
export async function prReady(ctx, api) {
  const { repo, event = {} } = ctx;
  const fromEvent = event.pull_request?.number;
  if (!ctx['pr-number'] && !fromEvent) {
    return { outputs: { ready: 'true', draft: 'false' }, summary: ['Not a pull request: ready.'] };
  }
  const number = ctx['pr-number'] ? prNumber(ctx) : Number(fromEvent);
  const { data: pr } = await api.request('GET', `/repos/${repo}/pulls/${number}`);
  const ready = !pr.draft;
  return {
    outputs: { ready: String(ready), draft: String(Boolean(pr.draft)), pr_number: String(number), head_sha: pr.head?.sha ?? '' },
    summary: [ready ? `PR #${number} is ready for review.` : `PR #${number} is a draft.`]
  };
}

const ACTIVE_RUN = new Set(['queued', 'in_progress', 'pending', 'requested', 'waiting']);
// Check conclusions that carry no verdict: the check is run again.
const NO_VERDICT = new Set(['cancelled', 'timed_out', 'stale', 'action_required']);
const RECHECK_MARKER = '<!-- pr-recheck -->';
const RECHECK_COMMAND = '/recheck';
const dispatchMarker = (head, workflow) => `<!-- pr-recheck dispatch head=${head} workflow=${workflow} -->`;
const RECHECK_SWEEP_LIMIT = 50;
const RECHECK_GRACE_MS = 10 * 60 * 1000;

// `workflow=check name` lines: each workflow is dispatched with `pr_number` on the default branch and reports the
// check of that name on the pull request head.
export function parseDispatchChecks(value = '') {
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const at = line.indexOf('=');
    const workflow = at > 0 ? line.slice(0, at).trim() : '';
    const check = at > 0 ? line.slice(at + 1).trim() : '';
    if (!WORKFLOW_FILE.test(workflow) || !check) throw new Error(`'dispatch-checks' lines must be 'workflow.yml=Check name', got '${line}'.`);
    return { workflow, check };
  });
}

// Required status check contexts of the base branch from its rulesets; null when none are readable, so every
// configured check counts.
async function requiredChecks(api, repo, base) {
  try {
    const rules = await api.paginate(`/repos/${repo}/rules/branches/${encodeURIComponent(base)}`);
    const contexts = rules.filter((rule) => rule.type === 'required_status_checks')
      .flatMap((rule) => rule.parameters?.required_status_checks ?? []).map((item) => item.context);
    return contexts.length > 0 ? new Set(contexts) : null;
  } catch (error) {
    if (error.status === 403 || error.status === 404) return null;
    throw error;
  }
}

const newer = (a, b) => (Date.parse(a.created_at ?? '') || 0) - (Date.parse(b.created_at ?? '') || 0) || Number(a.id) - Number(b.id);

// Brings the checks of one pull request head to a final state: reruns its newest cancelled `pull_request` runs, reruns
// the quality run that skipped its check while the pull request was a draft, and once the quality check passed,
// dispatches each `dispatch-checks` workflow whose check is missing, stuck behind a finished run, or ended with no
// verdict. A run in progress is left alone.
async function recheckPull(ctx, api, pr, options) {
  const { repo } = ctx;
  const { defaultBranch, qualityWorkflow, qualityName, dispatchChecks, retryFailed, maxAttempts, graceMs, now } = options;
  const number = pr.number;
  const head = pr.head.sha;
  const short = head.slice(0, 7);
  const actions = [];
  const notes = [];
  const dispatched = [];
  const result = () => ({ number, head, actions, notes, dispatched });
  if (pr.state !== 'open') return notes.push(`PR #${number} is not open.`), result();
  if (pr.draft) return notes.push(`PR #${number} is a draft; its checks run once it is ready for review.`), result();
  if (pr.head.repo?.full_name !== repo) return notes.push(`PR #${number} comes from a fork.`), result();

  const runs = (await paginateKey(api, `/repos/${repo}/actions/runs?head_sha=${head}`, 'workflow_runs'))
    .filter((run) => run.head_sha === head && run.event === 'pull_request');
  const newest = new Map();
  for (const run of runs) {
    const current = newest.get(run.workflow_id);
    if (!current || newer(run, current) > 0) newest.set(run.workflow_id, run);
  }
  const attempts = (run) => Number(run.run_attempt) || 1;
  const rerun = async (run, path, why) => {
    if (attempts(run) >= maxAttempts) {
      notes.push(`${run.name} on ${short} ${why}, but it already ran ${attempts(run)} times; rerun it by hand.`);
      return false;
    }
    await api.request('POST', `/repos/${repo}/actions/runs/${run.id}/${path}`);
    actions.push(`re-ran ${run.name} on ${short} (${why})`);
    return true;
  };
  for (const run of newest.values()) {
    if (run.status !== 'completed') continue;
    if (run.conclusion === 'cancelled') await rerun(run, 'rerun', 'it was cancelled');
    else if (retryFailed && ['failure', 'timed_out'].includes(run.conclusion)) await rerun(run, 'rerun-failed-jobs', `it ended ${run.conclusion}`);
  }

  // A required check whose workflow reached the base after the last pull request event has nothing to rerun.
  const required = await requiredChecks(api, repo, pr.base.ref);
  if (required) {
    const reported = new Set([
      ...(await paginateKey(api, `/repos/${repo}/commits/${head}/check-runs`, 'check_runs')).map((check) => check.name),
      ...((await api.request('GET', `/repos/${repo}/commits/${head}/status`)).data?.statuses ?? []).map((status) => status.context)
    ]);
    const dispatchable = new Set(dispatchChecks.map((item) => item.check));
    for (const context of required) {
      if (reported.has(context) || dispatchable.has(context) || context === qualityName) continue;
      notes.push(`${context} was never reported on ${short} and no run of it can be retried: its workflow may have reached ${pr.base.ref} after the last push. Update the branch or push a commit.`);
    }
  }

  const qualityPath = `.github/workflows/${qualityWorkflow}`;
  const quality = [...newest.values()].find((run) => String(run.path ?? '').split('@')[0] === qualityPath);
  if (!quality) {
    notes.push(`No ${qualityWorkflow} run on ${short}: GitHub started none for its pull request event (a push with the job's GITHUB_TOKEN starts no workflow). Push a commit, or convert PR #${number} to draft and mark it ready again.`);
    return result();
  }
  if (quality.status !== 'completed') return notes.push(`${quality.name} is still running on ${short}.`), result();
  if (actions.length > 0 && ['cancelled', 'failure', 'timed_out'].includes(quality.conclusion)) return result();
  const jobs = await paginateKey(api, `/repos/${repo}/actions/runs/${quality.id}/jobs`, 'jobs');
  const job = jobs.filter((item) => item.name === qualityName).sort(newer).at(-1);
  if (!job) {
    notes.push(`${quality.name} on ${short} has no '${qualityName}' job; check 'quality-check-name'.`);
    return result();
  }
  if (job.conclusion === 'skipped') {
    // A pull request event of a draft skips the quality job; marked ready, it needs a run that is not a draft.
    if (attempts(quality) > 1) {
      notes.push(`${qualityName} on ${short} was still skipped after a rerun: gate its jobs on the live draft state (pr-gate \`pr-ready\`), or convert PR #${number} to draft and mark it ready again.`);
    } else {
      await rerun(quality, 'rerun', `${qualityName} was skipped while PR #${number} was a draft`);
    }
    return result();
  }
  if (job.conclusion !== 'success') {
    if (!actions.length) notes.push(`${qualityName} on ${short} ended ${job.conclusion}.`);
    return result();
  }

  // The quality run dispatches the checks itself right after its job; a sweep leaves it that time.
  if (dispatchChecks.length > 0 && now - (Date.parse(job.completed_at ?? '') || 0) < graceMs) {
    notes.push(`${qualityName} on ${short} just finished; its own dispatch of ${dispatchChecks.map((item) => item.check).join(' and ')} is left a few minutes.`);
    return result();
  }
  // Each dispatch is recorded on the pull request, so a caller that never reaches a verdict is dispatched at most
  // `max-attempts` times per head.
  let comments;
  const earlier = async (workflow) => {
    comments ??= await api.paginate(`/repos/${repo}/issues/${number}/comments`);
    const marker = dispatchMarker(head, workflow);
    return comments.filter((comment) => comment.user?.type === 'Bot' && String(comment.body ?? '').includes(marker)).length;
  };
  for (const { workflow, check } of dispatchChecks) {
    if (required && !required.has(check)) {
      notes.push(`${check} is not a required check of ${pr.base.ref}; left alone.`);
      continue;
    }
    const found = await trustedCheckRun(api, repo, head, check, workflow, defaultBranch);
    let why = '';
    if (!found) {
      const after = Date.parse(job.completed_at ?? '') || 0;
      // Only runs created since the quality job ended can be for this head; one page of them is enough.
      const since = new Date(after).toISOString();
      const pending = await api.request('GET', `/repos/${repo}/actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=${encodeURIComponent(defaultBranch)}&created=${encodeURIComponent(`>=${since}`)}&per_page=100`)
        .then(({ data }) => data?.workflow_runs ?? [], (error) => { if (error.status === 404) return null; throw error; });
      if (pending === null) {
        notes.push(`${workflow} is not on ${defaultBranch}; ${check} cannot be dispatched.`);
        continue;
      }
      if (pending.some((run) => ACTIVE_RUN.has(run.status) && (Date.parse(run.created_at ?? '') || 0) >= after)) {
        notes.push(`A ${workflow} run is queued or running; waiting for it to report ${check}.`);
        continue;
      }
      why = `${check} was never reported on ${short}`;
    } else if (found.check.status !== 'completed') {
      if (found.run.status !== 'completed') {
        notes.push(`${check} is still running on ${short}.`);
        continue;
      }
      why = `${check} stayed ${found.check.status} after its run ended ${found.run.conclusion}`;
    } else if (NO_VERDICT.has(found.check.conclusion) || (retryFailed && found.check.conclusion === 'failure')) {
      why = `${check} ended ${found.check.conclusion}`;
    } else {
      continue;
    }
    const count = await earlier(workflow);
    if (count >= maxAttempts) {
      notes.push(`${why}, but recheck already dispatched ${workflow} ${count} times on ${short}; dispatch it by hand.`);
      continue;
    }
    try {
      await api.request('POST', `/repos/${repo}/actions/workflows/${workflow}/dispatches`, { ref: defaultBranch, inputs: { pr_number: String(number) } });
      actions.push(`dispatched ${workflow} (${why})`);
      dispatched.push(dispatchMarker(head, workflow));
    } catch (error) {
      if (error.status !== 404) throw error;
      notes.push(`${workflow} is not on ${defaultBranch}; ${check} cannot be dispatched.`);
    }
  }
  return result();
}

// Rechecks `pr-number`, or each open pull request of the repository (newest first) when it is empty, so a required
// check GitHub never started, a cancelled run, or a check left behind by a cancelled run ends in a final state without
// an admin bypass. A `/recheck` comment also posts what it did on the pull request.
export async function recheck(ctx, api) {
  const { repo, event = {} } = ctx;
  const fromComment = ctx.eventName === 'issue_comment';
  if (fromComment) {
    const comment = event.comment ?? {};
    const sender = comment.user?.login ?? '';
    if (event.action !== 'created' || !event.issue?.pull_request) return skip('not a new comment on a pull request');
    if (String(comment.body ?? '').split(/\r?\n/)[0].trim() !== RECHECK_COMMAND) return skip(`not a ${RECHECK_COMMAND} command`);
    if (comment.user?.type === 'Bot' || /\[bot\]$/i.test(sender)) return skip(`written by ${sender || 'unknown'}, not a person`);
    const { data: permission } = await api.request('GET', `/repos/${repo}/collaborators/${encodeURIComponent(sender)}/permission`);
    const { role, allowed } = canWrite(permission);
    if (!allowed) {
      await api.request('POST', `/repos/${repo}/issues/${event.issue.number}/comments`, {
        body: `${RECHECK_MARKER}\n@${sender} \`${RECHECK_COMMAND}\` needs write, maintain, or admin permission; you have ${role}.`
      });
      return skip(`${sender} has ${role} permission`);
    }
    ctx = { ...ctx, 'pr-number': String(event.issue.number) };
  }
  const qualityWorkflow = ctx['quality-workflow'] || 'quality-checks.yml';
  if (!WORKFLOW_FILE.test(qualityWorkflow)) throw new Error(`'quality-workflow' must be a workflow file name, got '${qualityWorkflow}'.`);
  const maxAttempts = Number(ctx['max-attempts'] || 3);
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error(`'max-attempts' must be a positive integer, got '${ctx['max-attempts']}'.`);
  const options = {
    qualityWorkflow,
    qualityName: ctx['quality-check-name'] || 'Quality Checks',
    dispatchChecks: parseDispatchChecks(ctx['dispatch-checks']),
    retryFailed: ctx['retry-failed'] === 'true' || fromComment,
    graceMs: fromComment ? 0 : RECHECK_GRACE_MS,
    now: ctx.now ?? Date.now(),
    maxAttempts
  };
  const { data: repository } = await api.request('GET', `/repos/${repo}`);
  options.defaultBranch = repository.default_branch;

  const single = Boolean(ctx['pr-number']);
  const pulls = single
    ? [(await api.request('GET', `/repos/${repo}/pulls/${prNumber(ctx)}`)).data]
    : (await api.paginate(`/repos/${repo}/pulls?state=open&sort=updated&direction=desc`))
      .filter((pr) => !pr.draft && pr.head?.repo?.full_name === repo).slice(0, RECHECK_SWEEP_LIMIT);
  const results = [];
  for (const pr of pulls) {
    try {
      results.push(await recheckPull(ctx, api, pr, options));
    } catch (error) {
      results.push({ number: pr.number, head: pr.head?.sha ?? '', actions: [], notes: [`Recheck failed: ${error.message}`], dispatched: [] });
    }
  }

  const summary = results.flatMap(({ number, actions, notes }) => [
    ...actions.map((action) => `PR #${number}: ${action}.`),
    ...notes.map((note) => `PR #${number}: ${note}`)
  ]);
  if (summary.length === 0) summary.push(single ? 'Nothing to recheck.' : `No stuck checks on ${pulls.length} open pull requests.`);
  const rechecked = results.filter((item) => item.actions.length > 0).map((item) => item.number);
  // A comment replies with what it did; a sweep records its dispatches, which bound the next ones.
  for (const { number, head, actions, notes, dispatched } of results) {
    if (!(single && fromComment) && dispatched.length === 0) continue;
    const lines = [
      ...actions.map((action) => `- ${action[0].toUpperCase()}${action.slice(1)}.`),
      ...notes.map((note) => `- ${note}`)
    ];
    const body = [
      RECHECK_MARKER,
      ...dispatched,
      `Recheck of ${head ? head.slice(0, 7) : `PR #${number}`}${ctx.runUrl ? ` ([run](${ctx.runUrl}))` : ''}:`,
      '',
      ...(lines.length > 0 ? lines : ['- Every check is running or has a final state; nothing to do.'])
    ].join('\n');
    await api.request('POST', `/repos/${repo}/issues/${number}/comments`, { body });
  }
  return {
    outputs: { action: rechecked.length > 0 ? 'recheck' : 'skip', rechecked: rechecked.join(',') },
    summary,
    notice: rechecked.length > 0 ? `Rechecked PR ${rechecked.map((item) => `#${item}`).join(', ')}.` : undefined
  };
}

const COMMANDS = {
  'pr-ready': prReady,
  recheck,
  'qa-scope': qaScope,
  'quality-failure': qualityFailure,
  'sibling-conflicts': siblingConflicts,
  'fix-gate': fixGate,
  'fix-record': fixRecord,
  'feedback-dispatch': feedbackDispatch,
  'quality-join': qualityJoinCommand,
  'fix-finish': fixFinish,
  'fix-no-change': fixNoChange,
  'merge-dispatch': mergeDispatch,
  'merge-outcome': mergeOutcome,
  'merge-gate': mergeGate,
  'merge-record': mergeRecord
};

export async function main(env = process.env, api = null) {
  const ctx = readContext(env);
  const command = COMMANDS[ctx.command];
  if (!command) throw new Error(`Unsupported command '${ctx.command}'. Use ${Object.keys(COMMANDS).join(', ')}.`);
  const client = api ?? createClient({ token: env.GITHUB_TOKEN ?? '', apiUrl: env.GITHUB_API_URL || undefined, graphqlUrl: env.GITHUB_GRAPHQL_URL || '' });
  if (ctx.command === 'feedback-dispatch' || ctx.command === 'quality-failure') ctx.event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  if ((ctx.command === 'pr-ready' || ctx.command === 'recheck') && env.GITHUB_EVENT_PATH) ctx.event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const result = await command(ctx, client);
  if (result.notice) console.log(`::notice::${result.notice.replace(/\r?\n/g, ' ')}`);
  for (const line of result.summary) console.log(line);
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, Object.entries(result.outputs).map(([key, value]) => `${key}=${value}\n`).join(''));
  }
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${result.summary.join('\n\n')}\n`);
  recordDecision(ctx, result);
  return result;
}

// What `review-observe` compares with the v4 rules. Written last, and a failure to write it changes nothing.
function recordDecision(ctx, { outputs, summary }) {
  if (!ctx['decision-file']) return;
  try {
    const inputs = Object.fromEntries(NAMES.map((name) => [name, ctx[name]]));
    writeFileSync(ctx['decision-file'], JSON.stringify({ command: ctx.command, inputs, outputs, summary }));
  } catch (error) {
    console.log(`The decision was not written for the observation (${error.code ?? error.name}).`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.log(`::error::${String(error.message).replace(/\r?\n/g, '%0A')}`);
    process.exitCode = 1;
  });
}
