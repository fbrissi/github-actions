// The PR Fix workflow: conflict passes have their own rounds, and a pass that pushes nothing is recorded and followed by
// the merge decision.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const text = readFileSync(join(root, '.github', 'workflows', 'pr-fix.yml'), 'utf8');

describe('pr-fix conflict rounds', () => {
  it('declares max-conflict-rounds with a default of 2 and passes it to the gate and the record', () => {
    assert.match(text, /max-conflict-rounds:\n(?:.*\n)*?\s+type: number\n\s+default: 2/);
    // The gate, and the record in the fix job or, with app-role-to-assume, in fix-publish.
    assert.equal([...text.matchAll(/max-conflict-rounds: \$\{\{ inputs\.max-conflict-rounds \}\}/g)].length, 3);
    assert.match(text, /kind: \$\{\{ needs\.gate\.outputs\.kind \}\}/);
  });

  it('lists the conflicted files with a merge-tree, and the escalation names them', () => {
    assert.match(text, /git merge-tree --write-tree --name-only --no-messages HEAD/);
    assert.match(text, /Conflicted files: \{2\}/);
    assert.match(text, /needs\.gate\.outputs\.action == 'escalate' && needs\.gate\.outputs\.conflicting == 'true'/);
  });
});

describe('pr-fix pass without a push', () => {
  it('records the no-change marker after a successful pass, before the follow-up dispatches the merge decision', () => {
    const record = text.indexOf('command: fix-no-change');
    assert.ok(record > text.indexOf('command: fix-record'));
    assert.ok(record < text.indexOf('  finish:'));
    assert.match(text, /name: Record a pass without a push\n\s+if: \$\{\{ always\(\) && steps\.fix\.outcome == 'success' && inputs\.app-role-to-assume == '' \}\}/);
    assert.match(text, /name: Record a pass without a push\n\s+if: \$\{\{ always\(\) && steps\.publish\.outcome == 'success' \}\}/);
    assert.match(text, /command: merge-dispatch/);
    assert.match(text, /FIX_RESULT: \$\{\{ \(needs\.fix\.result == 'success' && \(inputs\.app-role-to-assume == '' \|\| needs\.fix-publish\.result == 'success'\) && 'success' \|\| 'failure'\) \}\}/);
    assert.match(text, /if: \$\{\{ env\.FIX_RESULT == 'success' \}\}\n\s+uses: fbrissi\/github-actions\/actions\/pr-gate@v3/);
  });

  it('asks the agent to classify what it leaves unfixed', () => {
    assert.match(text, /pr-fix-unfixed: environment: <id>: <reason>/);
    assert.match(text, /pr-fix-unfixed: defect: <id>: <reason>/);
  });
});

describe('pr-fix extra rounds', () => {
  it('declares the hard cap, the diagnostic model and effort, and a longer timeout, all optional', () => {
    assert.match(text, /max-rounds-hard:\n(?:.*\n)*?\s+type: number\n\s+default: 6/);
    assert.match(text, /fix-escalation-model:\n(?:.*\n)*?\s+default: ""/);
    assert.match(text, /fix-escalation-effort:\n(?:.*\n)*?\s+default: ""/);
    assert.match(text, /timeout-minutes:\n(?:.*\n)*?\s+default: 40/);
    assert.match(text, /max-rounds-hard: \$\{\{ inputs\.max-rounds-hard \}\}\n\s+merge-workflow: \$\{\{ inputs\.merge-workflow \}\}/);
  });

  it('runs the diagnostic rounds with the stronger model and effort only', () => {
    assert.match(text, /claude-model: \$\{\{ needs\.gate\.outputs\.mode == 'diagnostic' && inputs\.fix-escalation-model \|\| inputs\.claude-model/);
    assert.match(text, /claude-effort: \$\{\{ needs\.gate\.outputs\.mode == 'diagnostic' && inputs\.fix-escalation-effort \|\| inputs\.claude-effort/);
  });

  it('dispatches the merge decision for a clean head, never running the fixer', () => {
    const job = text.slice(text.indexOf('\n  merge:\n'), text.indexOf('\n  prepare:\n'));
    assert.match(job, /needs\.gate\.outputs\.action == 'merge' && inputs\.merge-workflow != ''/);
    assert.match(job, /command: merge-dispatch/);
    assert.match(text, /if: \$\{\{ !cancelled\(\) && \(needs\.gate\.outputs\.action == 'fix' \|\| needs\.gate\.outputs\.action == 'escalate' && inputs\.app-role-to-assume == ''\)/);
    assert.match(text, /if: \$\{\{ inputs\.app-role-to-assume != '' && \(needs\.gate\.outputs\.action == 'fix' \|\| needs\.gate\.outputs\.action == 'escalate'\) \}\}/);
  });

  it('tells the fixer to verify before pushing, keep the ledger, and ask a closed question when stuck', () => {
    assert.match(text, /Verify before you push: run what failed on the head/);
    assert.match(text, /<!-- ai-pr-fix-ledger v1 -->/);
    assert.match(text, /pr-fix-fixed: <id>: <what you did>/);
    assert.match(text, /diagnostic round: earlier rounds did not make this pull request converge/);
    assert.match(text, /pr-fix-question: <a closed question for the owner with options A\) and B\) and your recommendation>/);
    assert.match(text, /needs\.gate\.outputs\.question != ''/);
  });
});
