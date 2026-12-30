// A GitHub of one pull request for the tests: a local HTTP server, so the v3 gates, the observation, and its child
// process all use the real client. `log` keeps every request; `fail` maps a path pattern to a status, or to `hang`.
import { createServer } from 'node:http';

export const REPO = 'octo/app';
export const HEAD = 'a'.repeat(40);
export const OLD = 'b'.repeat(40);
export const REVIEW_RUN = 501;
const QA_RUN = 502;

export const at = (minute) => `2026-01-02T00:${String(minute).padStart(2, '0')}:00Z`;
export const bot = (body, minute = 30) => ({ user: { login: 'fixer[bot]', type: 'Bot' }, body, created_at: at(minute) });
export const round = (number, head = HEAD, minute = 30) => bot(`<!-- pr-fix round=${number} head=${head} -->\nFix pass ${number}.`, minute);

const check = (id, name, run, conclusion, completed) => ({ id, name, status: 'completed', conclusion, external_id: String(run), started_at: at(1), completed_at: at(completed), check_suite: { id: run }, output: { summary: 'Done.' } });
const aiRun = (id, file) => ({ id, path: `.github/workflows/${file}@refs/heads/main`, head_branch: 'main', event: 'workflow_dispatch', repository: { full_name: REPO } });

export function world(changes = {}) {
  const { verdict = 'approve', qa = 'success', review = 'success' } = changes;
  return {
    pr: {
      number: 7, state: 'open', draft: false, labels: [], mergeable: true, mergeable_state: 'clean',
      user: { login: 'agent[bot]', type: 'Bot' },
      head: { ref: 'feat/one', sha: HEAD, repo: { full_name: REPO } },
      base: { ref: 'main', sha: OLD }
    },
    checks: [check(11, 'Code Review', REVIEW_RUN, review, 10), check(12, 'AI QA', QA_RUN, qa, 12), check(13, 'Test', 503, 'success', 5)],
    runs: { [REVIEW_RUN]: aiRun(REVIEW_RUN, 'code-review.yml'), [QA_RUN]: aiRun(QA_RUN, 'qa.yml') },
    headRuns: [],
    runArtifacts: { [REVIEW_RUN]: verdict ? [{ name: `code-review-verdict-7-${HEAD}-1-${verdict}` }] : [] },
    artifacts: [],
    comments: [], reviews: [], reviewComments: {}, threads: 0, status: { total_count: 0, state: 'pending' },
    permission: 'write', fail: [], log: [],
    ...changes
  };
}

function answer(state, method, path, query) {
  const repo = `/repos/${REPO}`;
  const rest = path.startsWith(`${repo}/`) ? path.slice(repo.length) : '';
  let match;
  if (path === '/graphql') {
    return { data: { repository: { pullRequest: { reviewThreads: { nodes: Array.from({ length: state.threads }, () => ({ isResolved: false })), pageInfo: { hasNextPage: false, endCursor: null } } } } } };
  }
  if (method === 'POST' && rest === '/check-runs') return { id: 99 };
  if (method !== 'GET') return {};
  if (path === repo) return { id: 1, default_branch: 'main' };
  if (rest === '/pulls/7') return state.pr;
  if (rest === '/pulls/7/reviews') return state.reviews;
  if (rest === '/pulls/7/comments') return [];
  if ((match = /^\/pulls\/7\/reviews\/(\d+)\/comments$/.exec(rest))) return state.reviewComments[match[1]] ?? [];
  if (rest === '/issues/7/comments') return state.comments;
  if (/^\/commits\/\w+\/check-runs$/.test(rest)) return { check_runs: state.checks.filter((item) => !query.get('check_name') || item.name === query.get('check_name')) };
  if (/^\/commits\/\w+\/status$/.test(rest)) return state.status;
  if (rest === '/actions/runs') return { workflow_runs: state.headRuns };
  if ((match = /^\/actions\/runs\/(\d+)$/.exec(rest))) return state.runs[match[1]];
  if ((match = /^\/actions\/runs\/(\d+)\/artifacts$/.exec(rest))) return { artifacts: state.runArtifacts[match[1]] ?? [] };
  if (rest === '/actions/artifacts') return { artifacts: state.artifacts.filter((item) => item.name === query.get('name')) };
  if (/^\/collaborators\/[^/]+\/permission$/.test(rest)) return { permission: state.permission };
  return undefined;
}

// Runs `work` with the address of the server.
export async function withGitHub(state, work) {
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const { pathname, searchParams } = new URL(request.url, 'http://localhost');
      const body = Buffer.concat(chunks).toString();
      state.log.push({ method: request.method, path: request.url, body });
      const failure = state.fail.find(([pattern]) => pattern.test(request.url))?.[1];
      if (failure === 'hang') return;
      const data = failure ? undefined : answer(state, request.method, pathname, searchParams);
      response.writeHead(failure ?? (data === undefined ? 404 : 200), { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify(data ?? { message: 'refused' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await work(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
