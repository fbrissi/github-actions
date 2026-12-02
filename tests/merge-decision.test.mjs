// The decision reads the merge-risk profile from a checkout: it must be the current tip of the base branch, not the
// pull request's base.sha (which only moves when the head is pushed) and never the pull request head.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const text = readFileSync(join(root, '.github', 'workflows', 'merge-decision.yml'), 'utf8');

describe('merge-decision base checkout', () => {
  const job = text.slice(text.indexOf('\n  decide:\n'));
  const end = job.slice(1).search(/\n  [a-z][\w-]*:\n/);
  const decideJob = end === -1 ? job : job.slice(0, end + 1);

  it('resolves the base branch tip from base_ref', () => {
    assert.match(decideJob, /BASE_REF: \$\{\{ needs\.gate\.outputs\.base_ref \}\}/);
    assert.match(decideJob, /gh api "repos\/\$\{GITHUB_REPOSITORY\}\/git\/ref\/heads\/\$\{BASE_REF\}" --jq \.object\.sha/);
  });

  it('checks out the resolved tip, never base_sha or the head', () => {
    const refs = [...decideJob.matchAll(/^ +ref: (.+)$/gm)].map((match) => match[1].trim());
    assert.deepEqual(refs, ['${{ steps.base.outputs.sha }}']);
    assert.doesNotMatch(text, /base_sha/);
  });
});
