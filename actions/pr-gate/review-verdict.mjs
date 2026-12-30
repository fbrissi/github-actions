// What to do next with a pull request head: `decideReview` takes facts and returns one decision with its reason. The
// quality join, the PR Fix gate, the merge decision gate, and the recheck all call it, so they cannot disagree about the
// same facts. Pure and without imports; `review-facts.mjs` reads the facts from GitHub. The decision table is in
// docs/workflows/review-verdict.md.

const VERDICT_LINE = /^review-verdict: (approve|changes|partial)$/gm;
const COMMIT_LINE = /^reviewed-commit: ([0-9a-f]{40})$/gm;
const BASE_LINE = /^reviewed-base: (\S+)$/gm;
const PROOF = /^code-review-verdict-(\d+)-([0-9a-f]{40})-([0-9a-f]{12})-(\d+)-(approve|changes|partial)$/;

const only = (text, pattern) => {
  const found = [...String(text ?? '').matchAll(pattern)];
  return found.length === 1 ? found[0][1] : '';
};

// The verdict of a completed `Code Review` check: what its output says, confirmed by the artifact its run uploaded. Any
// workflow of the repository, one on a pull request branch included, can create or edit a check run as the same GitHub
// Actions App and point it at a real review run, but only the review run itself can upload its artifacts. `attempt` is
// the run's own attempt: the number in an artifact name is only a claim. `baseKey` is the hash of `base` in that name.
// `rebased` means that the pull request got another base branch since the review.
export function confirmedVerdict({ output = '', artifacts = [], head = '', number = 0, attempt = 0, base = '', baseKey = '' } = {}) {
  const verdict = only(output, VERDICT_LINE);
  const commit = only(output, COMMIT_LINE);
  const reviewedBase = only(output, BASE_LINE);
  if (reviewedBase && reviewedBase !== base) return { verdict: '', rebased: true, problem: `the code review is for the base branch ${reviewedBase}, not ${base}, so an approval counts only after a new review` };
  if (!verdict) return { verdict: '', problem: 'the code review recorded no valid verdict' };
  if (commit !== head) return { verdict: '', problem: `the code review verdict is for ${commit ? commit.slice(0, 7) : 'an unknown commit'}, not this commit` };
  if (!reviewedBase) return { verdict: '', problem: 'the code review verdict names no base branch' };
  const proofs = artifacts.map((name) => PROOF.exec(name)).filter((match) => match && Number(match[1]) === Number(number) && match[2] === head && match[3] === baseKey);
  const confirmed = [...new Set(proofs.filter((match) => Number(match[4]) === Number(attempt)).map((match) => match[5]))];
  if (confirmed.length !== 1 || confirmed[0] !== verdict) return { verdict: '', problem: 'the code review verdict of the check does not match its review run' };
  return { verdict, problem: '' };
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_.#-]{0,39}$/;
const STATE_LINE = /^[ \t>*`_-]*pr-fix-(findings|fixed|refused|unfixed):[ \t*`_]*(.*)$/gim;
const bare = (value) => value.replace(/^[\s*`_]+|[\s*`_]+$/g, '');

// The final state of every finding of a fix pass: `settled` when each listed finding has exactly one state, fixed, or
// refused with a reason; `open` when one has not; `missing` without a `pr-fix-findings:` line; `invalid` otherwise.
export function settleReport(text = '') {
  const lines = [...String(text).matchAll(STATE_LINE)].map(([, name, value]) => ({ name: name.toLowerCase(), value: value.trim() }));
  const lists = lines.filter((line) => line.name === 'findings');
  const result = (state, reason, findings = 0) => ({ state, reason, findings });
  if (lists.length === 0) return result('missing', 'the fix pass did not report the state of its findings (no `pr-fix-findings:` line)');
  if (lists.length > 1) return result('invalid', 'the fix pass listed its findings more than once');
  const listed = bare(lists[0].value);
  const ids = listed.toLowerCase() === 'none' ? [] : listed.split(',').map(bare);
  if (ids.some((id) => !ID.test(id))) return result('invalid', 'the fix pass listed a finding without a valid id');
  const states = new Map(ids.map((id) => [id.toLowerCase(), new Set()]));
  for (const { name, value } of lines) {
    if (name === 'findings') continue;
    const line = name === 'unfixed' ? /^(?:environment|defect)\b[ \t*`_]*:[ \t*`_]*(.*)$/i.exec(value)?.[1] : value;
    const [, id = '', detail = ''] = /^([A-Za-z0-9][\w.#-]{0,39})[ \t*`_]*:(.*)$/.exec(line ?? '') ?? [];
    const known = states.get(id.toLowerCase());
    if (!known) return result('invalid', `the fix pass reported a state for a finding it did not list${id ? ` (${id})` : ''}`, states.size);
    known.add(name === 'refused' && !/[\p{L}\p{N}]/u.test(detail) ? 'refused without a reason' : name);
  }
  for (const [id, found] of states) {
    if (found.size === 0) return result('open', `finding ${id} has no final state`, states.size);
    if (found.size > 1) return result('open', `finding ${id} has more than one state`, states.size);
    const [state] = found;
    if (state === 'unfixed') return result('open', `finding ${id} is still open`, states.size);
    if (state === 'refused without a reason') return result('open', `finding ${id} was refused without a reason`, states.size);
  }
  return result('settled', '', states.size);
}

// The first finding the ledger comment of the fixer leaves open, or an empty string: the agent can omit a finding from
// its report. The status is the last cell of a row.
export function openLedgerFinding(body = '') {
  for (const line of String(body ?? '').split(/\r?\n/)) {
    if (!/^\s*\|/.test(line)) continue;
    const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => bare(cell));
    if (/^(open|env|escalated)\b/i.test(cells.at(-1) ?? '')) return cells[0].slice(0, 40) || 'unnamed';
  }
  return '';
}

const time = (value) => Date.parse(value ?? '') || 0;
const DECIDING = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);

// facts:
//   pull    { state, draft, author }
//   head    commit SHA
//   holds   hold labels present (optional)
//   checks  { pending: [text], failed: [{ text, fixable }] } of the head, review and QA aside (optional: not read)
//   review  { status: 'none' | 'untrusted' | 'pending' | 'completed' | 'off' (none configured), conclusion, verdict, problem, startedAt, completedAt }
//   qa      { status, conclusion }, status `none` with its check `name` when it is expected but missing (optional: no QA)
//   reviews [{ login, person, ignored, state, commit, at, body, findings, mayWrite }]; `body` and `findings` (new inline
//           comments, replies aside) count for commented reviews, `mayWrite` for approvals
//   fix     { at, state, reason, findings } of the newest fix pass that ended on this head without a push (optional)
//   threads unresolved review threads (optional: not read)
//
// Returns { decision, code, reason, sources }. decision: `merge` (the merge decision), `fix` (PR Fix), `person`, or `wait`
// (something still running or missing will decide again).
export function decideReview({ pull, head, holds = [], checks, review, qa, reviews = [], fix, threads }) {
  const answer = (decision, code, reason, sources = []) => ({ decision, code, reason, sources });
  if (pull.state !== 'open') return answer('wait', 'closed', 'the pull request is not open');
  if (pull.draft) return answer('wait', 'draft', 'the pull request is a draft');
  if (holds.length > 0) return answer('wait', 'hold', `the pull request has the ${holds.join(', ')} label`);

  if (checks?.pending.length > 0) return answer('wait', 'checks-pending', `checks still running on ${head}: ${checks.pending.join(', ')}`);
  if (checks?.failed.length > 0) {
    const reason = `checks not successful on ${head}: ${checks.failed.map((check) => check.text).join(', ')}`;
    return checks.failed.some((check) => check.fixable) ? answer('fix', 'checks-failed', reason, ['checks']) : answer('person', 'checks-failed', reason);
  }
  if (review.status === 'untrusted') return answer('person', 'review-untrusted', `the code review check on ${head} does not come from the code review workflow; check the review workflow file name, and that its runs start with \`workflow_dispatch\` on the default branch`);
  const off = review.status === 'off';
  if (review.status === 'none') return answer('wait', 'review-none', `no code review reported on ${head}`);
  if (!off && review.status !== 'completed') return answer('wait', 'review-pending', `the code review is still running on ${head}`);
  if (!off && review.conclusion !== 'success') return answer('person', 'review-failed', `the code review ended ${review.conclusion} on ${head}`);
  if (qa?.status === 'none') return answer('wait', 'qa-none', `no QA reported on ${head} (check ${qa.name}); run the QA workflow, or set \`qa-check-name: ""\` when the repository has no QA`);
  if (qa && qa.status !== 'completed') return answer('wait', 'qa-pending', `QA has not finished on ${head}`);
  if (qa && !['success', 'failure'].includes(qa.conclusion)) return answer('person', 'qa-no-verdict', `QA ended ${qa.conclusion} without a verdict on ${head}`);

  const own = (item) => item.login.toLowerCase() === String(pull.author ?? '').toLowerCase();
  // Ignored logins (the fixer, whose replies are reviews too) only lose their comments.
  const active = reviews.filter((item) => item.login && !(item.ignored && item.state === 'COMMENTED')).sort((a, b) => time(a.at) - time(b.at));
  const latest = (items) => [...new Map(items.map((item) => [item.login.toLowerCase(), item])).values()];
  const names = (items) => items.map((item) => item.login).join(', ');
  const newest = (items) => Math.max(0, ...items.map((item) => time(item.at)));
  const standing = latest(active.filter((item) => DECIDING.has(item.state)));
  const reviewed = time(review.completedAt);
  const approver = standing.find((item) => item.state === 'APPROVED' && item.person && item.mayWrite && !own(item)
    && item.commit === head && time(item.at) > reviewed);
  // A person's request for changes stands on every later commit until that person withdraws it; a bot reviews again.
  const requested = standing.filter((item) => item.state === 'CHANGES_REQUESTED' && (item.person || item.commit === head));

  // The report of a pass answers this review only when the pass ran after it.
  const report = fix && time(fix.at) > reviewed ? fix : null;
  const settled = report?.state === 'settled';
  const said = latest(active.filter((item) => item.commit === head && (DECIDING.has(item.state) || item.body || item.findings > 0)))
    .filter((item) => item.state === 'COMMENTED' && !(settled && time(item.at) <= time(report.at)));
  const people = said.filter((item) => item.person);
  // The verdict covers what bots posted before this review started, not what they post since.
  const bots = said.filter((item) => !item.person && item.findings > 0 && time(item.at) >= time(review.startedAt));
  const here = requested.filter((item) => item.commit === head);

  // What a fix pass can answer on this head, each with the time it was asked.
  const asks = [];
  const usable = off || ['approve', 'changes'].includes(review.verdict);
  if (here.some((item) => item.person) || here.length > 0 && (usable || approver)) asks.push({ source: 'review', at: newest(here), text: `changes requested by ${names(here)}` });
  if (people.length > 0) asks.push({ source: 'review', at: newest(people), text: `comments by ${names(people)}` });
  if (!approver && review.verdict === 'changes' && !(settled && report.findings > 0)) {
    const posted = active.filter((item) => !item.person && item.commit === head);
    asks.push({ source: 'review', at: newest(posted), text: 'the code review asks for changes' });
  }
  if (!approver && review.verdict === 'approve' && bots.length > 0) asks.push({ source: 'review', at: newest(bots), text: `new findings by ${names(bots)}` });
  if (qa?.conclusion === 'failure') asks.push({ source: 'qa', at: 0, text: `QA failed on ${head}` });
  const sources = [...new Set(asks.map((ask) => ask.source))];
  const reason = asks.map((ask) => ask.text).join('; ');

  // A pass that changed nothing on this head is not repeated for what it already saw: a person takes over.
  if (asks.length > 0 && (!fix || asks.some((ask) => ask.at > time(fix.at)))) {
    return answer('fix', sources.includes('review') ? 'review-changes' : 'qa-failed', reason, sources);
  }
  const unsettled = report && !settled && !approver;
  if (asks.length > 0 || unsettled) {
    const why = unsettled ? report.reason : report && review.verdict === 'changes' && report.findings === 0 ? 'it listed no finding' : 'this is still open';
    return answer('person', 'fix-open', `${reason ? `${reason}; ` : ''}a fix pass already ran on ${head} without a new commit, and ${why}`, sources);
  }
  const older = requested.filter((item) => item.commit !== head);
  if (older.length > 0) return answer('person', 'changes-requested', `changes requested by ${names(older)} on an earlier commit`);
  if (!approver && !usable) {
    const again = 'reply `/ai-resume code-review` to review it again';
    const next = review.rebased ? again : `approve this commit, or ${again}`;
    return review.verdict === 'partial'
      ? answer('person', 'review-partial', `the code review of ${head} is partial; ${next}`)
      : answer('person', 'review-missing', `${review.problem || 'the code review recorded no valid verdict'} (${head}); ${next}`);
  }
  if (threads > 0) return answer('person', 'open-threads', `${threads} unresolved review thread(s)`);
  if (approver) return answer('merge', 'approved-by-person', `${approver.login} approved ${head} after the code review`);
  if (off) return answer('merge', 'approved', `nothing blocks ${head}, and no code review is configured`);
  return review.verdict === 'approve'
    ? answer('merge', 'approved', `the code review approves ${head}`)
    : answer('merge', 'settled', `the fix pass on ${head} fixed or refused every finding`);
}
