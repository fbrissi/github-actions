// The reviews of the pull requests a release pull request collects, as the list review-scope compares file by file.
// Only a signed record counts as an approval. Everything else here decides which pull requests are in the list, and a
// file whose pull request is missing from it stays in the review.
import { openRecord } from './record.mjs';

const PER_PAGE = 100;
const MAX_PAGES = 10;
const CONCURRENCY = 5;
export const MAX_SOURCES = 100;
// The list travels through an environment variable, which Linux limits to 128 KiB.
const MAX_LIST = 100_000;
const DAY = 24 * 60 * 60 * 1000;
const SHA = /^[0-9a-f]{40}$/;

// Every commit of the release pull request, and when the oldest one was made.
async function releaseCommits(api, repo, base, head) {
  const shas = new Set();
  let oldest = Infinity;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const { data } = await api.request('GET', `/repos/${repo}/compare/${base}...${head}?per_page=${PER_PAGE}&page=${page}`);
    for (const { sha, commit } of data.commits) {
      shas.add(sha);
      oldest = Math.min(oldest, Date.parse(commit.committer.date));
    }
    if (shas.size >= data.total_commits) return { shas, oldest };
    if (data.commits.length === 0) break;
  }
  throw new Error(`it has more than ${MAX_PAGES * PER_PAGE} commits`);
}

// The pull requests merged into the release branch whose merge is a commit of the release. The newest updates come
// first and a merge is an update, so the ones updated before the oldest commit cannot belong to it.
async function sourcePulls(api, repo, release) {
  const list = (page) => api.request('GET', `/repos/${repo}/pulls?state=closed&base=${encodeURIComponent(release.head.ref)}&sort=updated&direction=desc&per_page=${PER_PAGE}&page=${page}`);
  let { data } = await list(1);
  // Almost every pull request ends here: nothing was merged into its branch.
  if (data.length < PER_PAGE && !data.some((pull) => pull.merged_at)) return [];
  const { shas, oldest } = await releaseCommits(api, repo, release.base.sha, release.head.sha);
  const sources = new Map();
  for (let page = 1; ; page += 1) {
    for (const pull of data) if (pull.merged_at && shas.has(pull.merge_commit_sha)) sources.set(pull.number, pull);
    if (data.length < PER_PAGE || !(Date.parse(data.at(-1).updated_at) >= oldest - DAY)) return [...sources.values()];
    if (page === MAX_PAGES) throw new Error('its branch has too many closed pull requests');
    ({ data } = await list(page + 1));
  }
}

// The record of the newest review of a merged pull request's final head, when that review was complete and approved.
// A later review that failed, was cancelled, or ended otherwise withdraws an earlier approval.
async function approval(api, source, { key, repo, checkName }) {
  const { data } = await api.request('GET', `/repos/${repo}/commits/${source.head.sha}/check-runs?check_name=${encodeURIComponent(checkName)}&filter=all&per_page=${PER_PAGE}`);
  if (data.total_count > data.check_runs.length) return null;
  const [run] = data.check_runs
    .filter((item) => item.app?.slug === 'github-actions')
    .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at) || b.id - a.id);
  if (run?.status !== 'completed' || run.conclusion !== 'success') return null;
  const record = openRecord(run.output?.text, { key, repo, pull: source.number });
  return record?.head === source.head.sha && record.verdict === 'approve' ? record : null;
}

// The list for review-scope's `source-reviews-path`, or empty when no source pull request has an approval to use.
export async function sourceReviews(api, options) {
  const { repo, pull, head } = options;
  const { data: release } = await api.request('GET', `/repos/${repo}/pulls/${pull}`);
  // A fork can name its branch like one of this repository.
  if (release.head.sha !== head || release.head.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) return [];
  const sources = (await sourcePulls(api, repo, release)).sort((a, b) => a.number - b.number);
  if (sources.length > MAX_SOURCES) throw new Error(`it has ${sources.length} source pull requests and the limit is ${MAX_SOURCES}`);
  const list = [];
  for (let start = 0; start < sources.length; start += CONCURRENCY) {
    list.push(...await Promise.all(sources.slice(start, start + CONCURRENCY).map(async (source) => {
      if (![source.base.sha, source.head.sha].every((sha) => SHA.test(sha))) throw new Error(`#${source.number} has no commits`);
      const record = await approval(api, source, options);
      return record ? { ...record, pull: source.number, approved: true } : { pull: source.number, approved: false, base: source.base.sha, head: source.head.sha };
    })));
  }
  if (!list.some((item) => item.approved)) return [];
  if (Buffer.byteLength(JSON.stringify(list)) > MAX_LIST) throw new Error('the records of its source pull requests are too large');
  return list;
}
