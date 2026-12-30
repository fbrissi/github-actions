// Reads the facts `decideReview` needs from GitHub, through the injected client. Nothing here decides.
import { createHash } from 'node:crypto';
import { canWrite } from '../ai-complement/main.mjs';
import { confirmedVerdict, openLedgerFinding } from './review-verdict.mjs';

const RUN_ID = /\/actions\/runs\/(\d+)/;
const ROUND = /<!-- pr-fix round=\d+ head=([0-9a-f]{40}) -->/;
const ROUND_STATE = /^pr-fix-state: (settled|open|missing|invalid|failed) findings=(\d+)(?:: (.*))?$/m;
const LEDGER = '<!-- ai-pr-fix-ledger v1 -->';

// Paginates list endpoints that wrap their items in an object, such as check runs and workflow runs.
export async function paginateKey(api, path, key) {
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

// The check run of that name on the head from the newest run of the given workflow, dispatched on the default branch of
// this repository, with that run. Any App with `checks: write`, or a workflow added on a pull request branch, can create
// a check run with the same name; only the run that created it tells the real one apart. GitHub replaces the
// `details_url` of a check run created with the Actions token by the check's own page, so the creating run records its
// id in `external_id`; a `details_url` that points at a run is the fallback. The newest run wins, not the newest check, so
// a check created later cannot bring back the verdict of an older run.
export async function trustedCheckRun(api, repo, head, name, workflow, defaultBranch) {
  const checks = (await paginateKey(api, `/repos/${repo}/commits/${head}/check-runs?check_name=${encodeURIComponent(name)}`, 'check_runs'))
    .filter((check) => check.name === name)
    .map((check) => ({ check, id: /^\d+$/.test(check.external_id ?? '') ? check.external_id : RUN_ID.exec(check.details_url ?? '')?.[1] }))
    .filter(({ id }) => id)
    .sort((a, b) => Number(b.id) - Number(a.id) || (Date.parse(b.check.started_at ?? '') || 0) - (Date.parse(a.check.started_at ?? '') || 0) || b.check.id - a.check.id);
  for (const { check, id } of checks) {
    let run;
    try {
      ({ data: run } = await api.request('GET', `/repos/${repo}/actions/runs/${id}`));
    } catch (error) {
      if (error.status === 404) continue;
      throw error;
    }
    if (String(run.path ?? '').split('@')[0] === `.github/workflows/${workflow}` && run.head_branch === defaultBranch
      && run.event === 'workflow_dispatch' && run.repository?.full_name === repo) return { check, run, runId: id };
  }
  return null;
}

// The code review of the head, from its trusted check run (null when none was found) and the artifacts of its run.
export async function readReview(api, repo, pr, trusted) {
  if (!trusted) return { status: 'none' };
  const { check, run, runId } = trusted;
  const review = { status: check.status === 'completed' ? 'completed' : 'pending', conclusion: check.conclusion, startedAt: check.started_at, completedAt: check.completed_at ?? check.started_at };
  if (review.status !== 'completed' || review.conclusion !== 'success') return review;
  const artifacts = (await paginateKey(api, `/repos/${repo}/actions/runs/${runId}/artifacts`, 'artifacts')).map((artifact) => artifact.name);
  const base = pr.base.ref;
  const baseKey = createHash('sha256').update(base).digest('hex').slice(0, 12);
  return { ...review, ...confirmedVerdict({ output: check.output?.summary, artifacts, head: pr.head.sha, number: pr.number, attempt: run.run_attempt, base, baseKey }) };
}

// The submitted reviews of the pull request. The inline comments are read only for the commented reviews of the head,
// and the write permission only for people who approved it.
export async function readReviews(api, repo, pr, ignoredLogins = new Set()) {
  const head = pr.head.sha;
  const reviews = [];
  const permissions = new Map();
  for (const item of await api.paginate(`/repos/${repo}/pulls/${pr.number}/reviews`)) {
    const login = item.user?.login;
    const state = String(item.state ?? '').toUpperCase();
    if (!login || state === 'PENDING') continue;
    const person = item.user.type === 'User' && !/\[bot\]$/i.test(login);
    const review = { id: Number(item.id) || 0, login, person, ignored: ignoredLogins.has(login.toLowerCase()), state, commit: item.commit_id, at: item.submitted_at, body: Boolean(item.body?.trim()), findings: 0, mayWrite: false };
    if (state === 'COMMENTED' && review.commit === head && !review.ignored) {
      const comments = await api.paginate(`/repos/${repo}/pulls/${pr.number}/reviews/${item.id}/comments`);
      review.findings = comments.filter((comment) => !comment.in_reply_to_id).length;
    }
    if (state === 'APPROVED' && person && review.commit === head) {
      if (!permissions.has(login)) {
        permissions.set(login, await api.request('GET', `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`)
          .then(({ data }) => canWrite(data).allowed, (error) => { if (error.status === 404) return false; throw error; }));
      }
      review.mayWrite = permissions.get(login);
    }
    reviews.push(review);
  }
  return reviews;
}

// The newest fix pass that started on this head: the head is still the same, so it pushed nothing. Its state comes from
// the round comment `fix-record` posts with a GitHub App token. `github-actions[bot]` never counts: any workflow, one on a
// pull request branch included, can comment as it.
export function readFixPass(comments, head) {
  const byBot = comments.filter((comment) => comment.user?.type === 'Bot' && comment.user.login !== 'github-actions[bot]');
  const round = byBot.filter((comment) => ROUND.exec(comment.body ?? '')?.[1] === head)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)).at(-1);
  if (!round) return undefined;
  const [, state = 'missing', findings = '0', reason = 'the round comment does not say what happened to its findings'] = ROUND_STATE.exec(round.body) ?? [];
  const pass = { at: round.created_at, state, reason, findings: Number(findings) };
  const open = state === 'settled' ? openLedgerFinding(byBot.filter((comment) => comment.body?.includes(LEDGER)).at(-1)?.body) : '';
  return open ? { ...pass, state: 'open', reason: `the ledger still has finding ${open} open` } : pass;
}

export const fixStateLine = ({ state, findings, reason }) => `pr-fix-state: ${state} findings=${findings}${reason ? `: ${reason}` : ''}`;
