// What v4 would decide where a v3 gate just decided. The decision itself is `decideReview`, and the facts come from
// `review-facts.mjs`, both unchanged from v4; this file does what the v4 gates do around them, without any write. It is
// removed when v4 replaces the v3 gates.
import { DISPATCHER_EVENTS, JOIN_MARKER, extraRound, fixStanding, newestPerWorkflow, repairRoute, unresolvedThreads } from '../pr-gate/main.mjs';
import { fixStateLine, paginateKey, readFixPass, readReview, readReviews, trustedCheckRun } from '../pr-gate/review-facts.mjs';
import { decideReview } from '../pr-gate/review-verdict.mjs';
import { FIX_STATES, VERDICTS, fixArtifact } from './records.mjs';

const words = (value = '') => value.split(/\s+/).filter(Boolean);
const GREEN = new Set(['success', 'neutral', 'skipped']);
const GATES = { 'quality-join': 'join', 'feedback-dispatch': 'join', 'fix-gate': 'fix', 'merge-gate': 'merge' };

// --- What v3 decided -----------------------------------------------------------------------------------------------

const JOINED = /^Joined .+ of ([0-9a-f]{7}): dispatched (\S+) for PR #(\d+)\.$/;

// The gate, its pull request, and what comes next: `merge` (the merge decision), `fix` (a fix pass), `person`, or `wait`
// (nothing starts). Null when the command decided nothing, such as a join that waits for the other check.
export function v3Decision({ command, inputs, outputs, summary }) {
  const gate = GATES[command];
  if (gate === 'join') {
    const [, short, workflow, pr] = summary.map((line) => JOINED.exec(line)).find(Boolean) ?? [];
    return pr ? { gate, pr: Number(pr), short, decision: workflow === inputs['merge-workflow'] ? 'merge' : 'fix' } : null;
  }
  const pr = Number(inputs['pr-number'].replace(/^#/, ''));
  if (gate === 'fix') return { gate, pr, decision: { fix: 'fix', escalate: 'person', merge: 'merge' }[outputs.action] ?? 'wait' };
  if (gate !== 'merge') return null;
  const person = outputs.repair === 'handoff' || outputs.handoff === 'true' || outputs.request_review === 'true';
  return { gate, pr, short: outputs.head_sha?.slice(0, 7), decision: outputs.action === 'decide' ? 'merge' : person ? 'person' : outputs.repair === 'fix' ? 'fix' : 'wait' };
}

class Unknown extends Error {
  constructor(unread) {
    super(unread);
    this.unread = unread;
  }
}

// --- Read-only access ----------------------------------------------------------------------------------------------

const FACTS = [
  [/\/actions\//, 'actions'], [/\/check-runs/, 'checks'], [/\/status$/, 'statuses'], [/\/collaborators\//, 'permission'],
  [/\/issues\//, 'comments'], [/\/pulls\/\d+\/reviews/, 'reviews'], [/\/pulls\//, 'pull']
];

// Refuses every write, reads each address once (so all facts are of one moment), and names the fact that a failed read
// leaves unknown.
export function readOnly(api) {
  const seen = new Map();
  let runNotFound = false;
  const failed = (fact) => (error) => {
    error.unread = `${fact}-${error.status ?? 'network'}`;
    if (error.unread === 'actions-404') runNotFound = true;
    throw error;
  };
  const request = (method, path) => {
    if (method !== 'GET') return Promise.reject(new Error(`The observation never writes (${method}).`));
    const fact = FACTS.find(([pattern]) => pattern.test(path))?.[1] ?? 'repository';
    if (!seen.has(path)) seen.set(path, api.request('GET', path).catch(failed(fact)));
    return seen.get(path);
  };
  return {
    request,
    runNotFound: () => runNotFound,
    async paginate(path) {
      const items = [];
      let url = `${path}${path.includes('?') ? '&' : '?'}per_page=100`;
      while (url) {
        const { data, headers } = await request('GET', url);
        items.push(...(Array.isArray(data) ? data : []));
        url = /<([^>]+)>;\s*rel="next"/.exec(headers?.get?.('link') ?? '')?.[1] ?? '';
      }
      return items;
    },
    graphql(query, variables) {
      if (!/^\s*query\b/.test(query)) return Promise.reject(new Error('The observation never writes (GraphQL).'));
      return api.graphql(query, variables).catch(failed('threads'));
    }
  };
}

// --- What v3 does not publish --------------------------------------------------------------------------------------

// On v4 the check of the review says its verdict. A v3 check does not change, so the verdict is read from the artifact
// that proves it, and handed to the v4 code as the text the check would have.
async function withVerdict(api, repo, pr, trusted) {
  if (trusted?.check.status !== 'completed' || trusted.check.conclusion !== 'success') return trusted;
  const proof = new RegExp(`^code-review-verdict-${pr.number}-${pr.head.sha}-(\\d+)-(${VERDICTS.join('|')})$`);
  const found = (await paginateKey(api, `/repos/${repo}/actions/runs/${trusted.runId}/artifacts`, 'artifacts'))
    .map(({ name }) => proof.exec(name)).filter(Boolean).sort((a, b) => Number(a[1]) - Number(b[1])).at(-1);
  if (!found) return trusted;
  return { ...trusted, check: { ...trusted.check, output: { summary: `review-verdict: ${found[2]}\nreviewed-commit: ${pr.head.sha}` } } };
}

// On v4 the round comment says how the fix pass ended. A v3 comment does not change, so the state is read from an
// artifact of that pass. `known` is false for a pass that was not observed.
async function readFix(api, repo, pr, comments) {
  const head = pr.head.sha;
  const pass = readFixPass(comments, head);
  if (!pass || /^pr-fix-state: /m.test(comments.findLast((comment) => comment.created_at === pass.at)?.body ?? '')) return { fix: pass, known: true };
  let newest = null;
  for (const state of FIX_STATES) {
    for (const item of await paginateKey(api, `/repos/${repo}/actions/artifacts?name=${fixArtifact(pr.number, head, state)}`, 'artifacts')) {
      const at = Date.parse(item.created_at);
      if (at >= Date.parse(pass.at) && !(newest?.at > at)) newest = { at, state };
    }
  }
  if (!newest) return { fix: pass, known: false };
  const line = fixStateLine(newest.state === 'unsettled' ? { state: 'open', findings: 0, reason: 'not settled' } : { state: 'settled', findings: newest.state === 'settled' ? 1 : 0 });
  return { fix: readFixPass(comments.map((comment) => (comment.created_at === pass.at ? { ...comment, body: `${comment.body}\n${line}` } : comment)), head), known: true };
}

// --- The facts, read as the v4 gates read them ---------------------------------------------------------------------

// `headChecks` of the v4 main.mjs.
async function headChecks(ctx, api, head, { own = '' } = {}) {
  const { repo } = ctx;
  const runs = await paginateKey(api, `/repos/${repo}/actions/runs?head_sha=${head}`, 'workflow_runs');
  const ignoredSuites = new Set(runs.filter((run) => DISPATCHER_EVENTS.has(run.event)).map((run) => run.check_suite_id));
  const all = newestPerWorkflow((await paginateKey(api, `/repos/${repo}/commits/${head}/check-runs?filter=latest`, 'check_runs'))
    .filter((check) => !ignoredSuites.has(check.check_suite?.id) && check.name !== own), runs);
  const pending = all.filter((check) => check.status !== 'completed').map((check) => check.name);
  const isQa = (check) => check.name === (ctx['qa-check-name'] || 'AI QA');
  const aiChecks = new Set(['Code Review', 'PR Fix', ctx['review-check-name'] || 'Code Review', ctx['check-name']].filter(Boolean));
  const failed = all.filter((check) => check.status === 'completed' && !GREEN.has(check.conclusion) && !(isQa(check) && check.conclusion === 'failure'))
    .map((check) => ({ text: `${check.name} (${check.conclusion})`, fixable: !isQa(check) && !aiChecks.has(check.name) }));
  const qaChecks = all.filter((check) => isQa(check) && check.status === 'completed').map((check) => (check.conclusion === 'skipped' ? 'success' : check.conclusion));
  const conclusion = ['failure', 'neutral', 'success'].find((item) => qaChecks.includes(item));
  return { names: new Set(all.map((check) => check.name)), checks: { pending, failed }, qa: conclusion ? { status: 'completed', conclusion } : undefined };
}

async function readVerdict(ctx, api, pr, checkNames) {
  const { repo } = ctx;
  const name = ctx['review-check-name'];
  if (!name) return { review: { status: 'off' }, run: 0 };
  const branch = (await api.request('GET', `/repos/${repo}`)).data.default_branch;
  const trusted = await withVerdict(api, repo, pr, await trustedCheckRun(api, repo, pr.head.sha, name, ctx['review-workflow'] || 'code-review.yml', branch));
  // The v4 code skips a run it does not find. Without `actions: read` that would pass for a review that never ran.
  if (!trusted && api.runNotFound()) throw new Unknown('actions-404');
  const review = await readReview(api, repo, pr, trusted);
  if (review.status === 'none' && checkNames.has(name)) return { review: { status: 'untrusted' }, run: 0 };
  return { review, run: Number(trusted?.runId ?? 0) };
}

const verdictOf = (review) => (review.status !== 'completed' || review.conclusion !== 'success' ? 'none' : review.verdict || 'missing');

// `reviewFacts` and `decideReview` of the v4 gates.
async function decide(ctx, api, pr, { comments, checkNames = new Set(), ...extra }, seen) {
  const { review, run } = await readVerdict(ctx, api, pr, checkNames);
  Object.assign(seen, { verdict: verdictOf(review), reviewRun: run });
  const ignored = new Set(words(ctx['ignore-authors']).map((login) => login.toLowerCase()));
  const { fix, known } = await readFix(api, ctx.repo, pr, comments);
  const reviews = await readReviews(api, ctx.repo, pr, ignored);
  const facts = { pull: { state: pr.state, draft: pr.draft, author: pr.user?.login }, head: pr.head.sha, review, reviews, fix, ...extra };
  const verdict = decideReview(facts);
  // A pass that was not observed may have settled every finding. When that changes the decision, it is not known.
  if (!known && decideReview({ ...facts, fix: { ...fix, state: 'settled', findings: 1, reason: '' } }).decision !== verdict.decision) throw new Unknown('fix-report');
  return { ...verdict, reviews };
}

// --- The gates of v4 -----------------------------------------------------------------------------------------------

const comments = (ctx, api, pr) => api.paginate(`/repos/${ctx.repo}/issues/${pr.number}/comments`);
// The v4 gate stops at the same rule as v3, before it looks at the review.
const shared = (v3) => ({ decision: v3.decision, code: 'same-rule' });

async function join(ctx, api, pr, v3, seen) {
  const branch = (await api.request('GET', `/repos/${ctx.repo}`)).data.default_branch;
  const qa = (await trustedCheckRun(api, ctx.repo, pr.head.sha, ctx['qa-check-name'], ctx['qa-workflow'] || 'qa.yml', branch))?.check;
  if (!qa) return { decision: 'wait', code: 'qa-none' };
  return decide({ ...ctx, 'review-check-name': ctx['review-check-name'] || 'Code Review' }, api, pr, { comments: await comments(ctx, api, pr), qa }, seen);
}

async function fixGate(ctx, api, pr, v3, seen, outputs) {
  // Under the round limit both start the pass, and both skip or repair a conflict for the same reasons.
  const past = outputs.kind === 'fix' && (['merge', 'escalate'].includes(outputs.action) || outputs.mode === 'diagnostic');
  if (!past || !ctx['merge-workflow']) return shared(v3);
  const all = await comments(ctx, api, pr);
  const { names, ...facts } = await headChecks(ctx, api, pr.head.sha, { own: ctx['check-name'] || 'PR Fix' });
  let verdict = null;
  if (names.size > 0) verdict = await decide(ctx, api, pr, { ...facts, comments: all, checkNames: names, threads: await unresolvedThreads(api, ctx.repo, pr.number) }, seen);
  if (verdict?.decision === 'merge') return verdict;
  if (['review-partial', 'review-missing'].includes(verdict?.code)) return { decision: 'person', code: verdict.code };
  const code = verdict?.code ?? 'no-checks';
  if (v3.decision !== 'merge') return { decision: v3.decision, code };
  // v3 merges without looking at the rounds, so what they allow is computed here.
  const { progress, rounds = 0 } = fixStanding(ctx, pr, all, words(ctx['branch-prefixes']));
  const max = Number(ctx['max-rounds'] || 3);
  const hard = Number(ctx['max-rounds-hard'] || 6);
  const open = (item) => (item?.open ?? []).map((id) => id.toLowerCase());
  const repeated = open(progress?.at(-1)).some((id) => open(progress?.at(-2)).includes(id));
  return { decision: (hard > max || repeated) && extraRound(progress ?? [], rounds, max, hard).allowed ? 'fix' : 'person', code };
}

async function mergeGate(ctx, api, pr, v3, seen, outputs) {
  const prefixes = words(ctx['branch-prefixes']);
  const held = pr.labels.some((label) => words(ctx['hold-labels']).includes(label.name));
  const outside = prefixes.length > 0 && !prefixes.some((prefix) => pr.head.ref.startsWith(prefix));
  if (pr.state !== 'open' || pr.draft || outside || held || pr.mergeable === null || pr.mergeable === false || pr.mergeable_state === 'dirty') return shared(v3);

  const { names, checks, qa } = await headChecks(ctx, api, pr.head.sha);
  if (checks.pending.length === 0 && checks.failed.length === 0) {
    const { data: status } = await api.request('GET', `/repos/${ctx.repo}/commits/${pr.head.sha}/status`);
    if (status.total_count > 0 && status.state === 'pending') checks.pending.push('commit statuses');
    else if (status.total_count > 0 && status.state !== 'success') checks.failed.push({ text: 'commit statuses', fixable: true });
  }
  const all = await comments(ctx, api, pr);
  const verdict = await decide(ctx, api, pr, { checks, qa, comments: all, checkNames: names, threads: await unresolvedThreads(api, ctx.repo, pr.number) }, seen);
  const { decision, code, reviews } = verdict;
  if (decision === 'fix') {
    const head = pr.head.sha;
    const route = await repairRoute(ctx, pr, all);
    const joined = all.some((comment) => comment.user?.type === 'Bot' && JOIN_MARKER.exec(comment.body ?? '')?.[1].startsWith(`head=${head} `));
    const posted = reviews.some((item) => item.commit === head && !item.ignored
      && (item.state === 'CHANGES_REQUESTED' || item.state === 'COMMENTED' && (item.findings > 0 || item.person && item.body)));
    if (route === 'handoff') return { decision: 'person', code };
    // The pass that answers this was already dispatched.
    return { decision: route === 'queued' || code !== 'checks-failed' && (joined || posted) ? 'wait' : 'fix', code };
  }
  if (decision === 'wait' || decision === 'person' && code !== 'open-threads') return { decision, code };
  // From here on v4 has the rules of v3 (approvals, threads a queued pass answers, one decision per commit), and v3 got
  // to them too: `required_approvals` is set from there on.
  if (outputs.request_review === 'true') return { decision: 'person', code: 'approvals-missing' };
  if (outputs.required_approvals === undefined || outputs.action === 'decide') return { decision, code };
  if (code === 'open-threads') return outputs.handoff === 'true' ? { decision, code } : { decision: 'wait', code: 'fix-queued' };
  return outputs.handoff === 'true' ? { decision, code } : { decision: 'wait', code: 'already-decided' };
}

const V4_GATES = { join, fix: fixGate, merge: mergeGate };

// The record of one gate decision, or null when the gate decided nothing.
export async function observeGate({ command, inputs, outputs = {}, summary = [] }, { api, repo, reviewWorkflow = '', reviewCheckName = '' }) {
  const v3 = v3Decision({ command, inputs, outputs, summary });
  if (!v3) return null;
  const reads = readOnly(api);
  const ctx = { ...inputs, repo, ...(reviewWorkflow ? { 'review-workflow': reviewWorkflow } : {}), ...(reviewCheckName ? { 'review-check-name': reviewCheckName } : {}) };
  const { data: pr } = await reads.request('GET', `/repos/${repo}/pulls/${v3.pr}`);
  const seen = { verdict: 'unknown', reviewRun: 0 };
  const unread = [];
  let v4;
  try {
    if (v3.short && !pr.head.sha.startsWith(v3.short)) throw new Unknown('head-moved');
    const { decision, code } = await V4_GATES[v3.gate](ctx, reads, pr, v3, seen, outputs);
    v4 = { decision, code };
  } catch (error) {
    unread.push(error.unread ?? 'internal');
    v4 = { decision: 'unknown', code: 'unread' };
  }
  if (seen.verdict === 'unknown') {
    // The verdict is worth having also where no v4 rule needed it.
    const found = await readVerdict(ctx, reads, pr, new Set()).catch((error) => { unread.push(error.unread ?? 'internal'); });
    if (found) Object.assign(seen, { verdict: verdictOf(found.review), reviewRun: found.run });
  }
  return { kind: 'gate', gate: v3.gate, pr: v3.pr, head: pr.head.sha, v3: { decision: v3.decision }, v4, ...seen, unread: [...new Set(unread)] };
}
