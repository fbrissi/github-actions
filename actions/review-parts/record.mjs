// The record of a complete review, kept in the check run of the review and read by the next one. Any workflow of the
// repository can write a check run, also one that a pull request adds, so the record is signed with a key that only the
// publish job has: the private key of the review App, which no job with an agent or pull request code ever gets.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const MARKER = /<!-- review-record:v1 ([A-Za-z0-9+/=]+) ([0-9a-f]{64}) -->/;
const SHA = /^[0-9a-f]{40}$/;
// A check run holds 65535 characters of text.
const MAX_TEXT = 60_000;
const MAX_COMMITS = 30;

function sign(key, repo, pull, encoded) {
  const pem = String(key ?? '').replace(/\\n/g, '\n').trim();
  if (!pem) throw new Error('The review record needs the App private key.');
  const secret = createHash('sha256').update(`github-actions review record\0${pem}`).digest();
  return createHmac('sha256', secret).update(`v1\0${repo.toLowerCase()}\0${pull}\0${encoded}`).digest();
}

// The text of the check run for a record, or empty when it does not fit.
export function sealRecord(record, { key, repo, pull }) {
  const encoded = Buffer.from(JSON.stringify(record)).toString('base64');
  const text = `Every file of this review's scope was reviewed. The next review of this pull request reads the signed record below.\n\n<!-- review-record:v1 ${encoded} ${sign(key, repo, pull, encoded).toString('hex')} -->`;
  return text.length > MAX_TEXT ? '' : text;
}

// The record in a check run's text, or null unless the key signed it for this pull request.
export function openRecord(text, { key, repo, pull }) {
  const match = MARKER.exec(text ?? '');
  if (!match) return null;
  if (!timingSafeEqual(Buffer.from(match[2], 'hex'), sign(key, repo, pull, match[1]))) return null;
  const record = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
  return record.complete === true && SHA.test(record.base) && SHA.test(record.head) ? record : null;
}

// The newest valid record in the check runs of one commit.
async function recordAt(api, sha, { key, repo, pull, checkName }) {
  const { data } = await api.request('GET', `/repos/${repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(checkName)}&filter=all&per_page=100`);
  const runs = (data?.check_runs ?? [])
    .filter((run) => run.app?.slug === 'github-actions' && run.status === 'completed' && run.conclusion === 'success')
    .sort((a, b) => Date.parse(b.completed_at) - Date.parse(a.completed_at));
  for (const run of runs) {
    const record = openRecord(run.output?.text, { key, repo, pull });
    if (record?.head === sha) return { record, at: Date.parse(run.completed_at) };
  }
  return null;
}

const FORCE_PUSHES = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      timelineItems(last: 50, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) {
        nodes { ... on HeadRefForcePushedEvent { beforeCommit { oid } } }
      }
    }
  }
}`;

// Heads a force push replaced. Without them a review may only be found less often.
async function replacedHeads(api, repo, pull) {
  const [owner, name] = repo.split('/');
  try {
    const { repository } = await api.graphql(FORCE_PUSHES, { owner, name, number: Number(pull) });
    return repository.pullRequest.timelineItems.nodes.map((node) => node?.beforeCommit?.oid);
  } catch {
    return [];
  }
}

// The newest complete review of an earlier head. Reviews and force pushes name heads that are no longer in the branch.
// The current head's own record is left out: who asks for the same commit again wants it reviewed again.
export async function previousRecord(api, options) {
  const { repo, pull, head } = options;
  const [reviews, commits, replaced] = await Promise.all([
    api.paginate(`/repos/${repo}/pulls/${pull}/reviews`),
    api.paginate(`/repos/${repo}/pulls/${pull}/commits`),
    replacedHeads(api, repo, pull)
  ]);
  const newest = [
    ...reviews.map((review) => review.commit_id).reverse(),
    ...commits.map((commit) => commit.sha).reverse(),
    ...replaced.reverse()
  ];
  let found = null;
  for (const sha of [...new Set(newest)].filter((item) => SHA.test(item ?? '') && item !== head).slice(0, MAX_COMMITS)) {
    const candidate = await recordAt(api, sha, options);
    if (candidate && (!found || candidate.at > found.at)) found = candidate;
  }
  return found?.record ?? null;
}
