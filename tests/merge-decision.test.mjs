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

describe('merge-decision risk-based approval', () => {
  it('rates the risk before any approval is asked, and asks only when the decision says so', () => {
    assert.match(text, /human-approval-min-risk: \$\{\{ inputs\.human-approval-min-risk \}\}/);
    assert.match(text, /merge-risk-human-approval: required/);
    // A held decision that waits for an approval is neither recorded nor handed off, so the approval decides again.
    assert.match(text, /name: Record decision\n\s+if: .*steps\.outcome\.outputs\.human_approval != 'required'/);
    assert.match(text, /name: Hand off a held pull request\n\s+if: .*steps\.outcome\.outputs\.human_approval != 'required'/);
    const job = text.slice(text.indexOf('\n  request-review-risk:\n'));
    assert.match(job, /needs: \[gate, decide, publish-decision\]/);
    assert.match(job, /\(needs\.decide\.outputs\.human_approval \|\| needs\.publish-decision\.outputs\.human_approval\) == 'required'/);
    assert.match(job, /inputs\.request-human-review/);
  });

  it('keeps the current inputs and defaults, so existing callers behave as before', () => {
    assert.match(text, /human-approval-min-risk:\n(?:.*\n)*?\s+required: false\n\s+type: string\n\s+default: ""/);
    assert.match(text, /fix-max-conflict-rounds:\n(?:.*\n)*?\s+default: 2/);
    assert.match(text, /required-human-approvals:\n(?:.*\n)*?\s+default: 1/);
  });
});
