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
    assert.equal([...text.matchAll(/max-conflict-rounds: \$\{\{ inputs\.max-conflict-rounds \}\}/g)].length, 2);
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
    assert.match(text, /name: Record a pass without a push\n\s+if: \$\{\{ always\(\) && steps\.fix\.outcome == 'success' \}\}/);
    assert.match(text, /command: merge-dispatch/);
    assert.match(text, /if: \$\{\{ needs\.fix\.result == 'success' \}\}\n\s+uses: fbrissi\/github-actions\/actions\/pr-gate@v1/);
  });

  it('asks the agent to classify what it leaves unfixed', () => {
    assert.match(text, /pr-fix-unfixed: environment: <id>: <reason>/);
    assert.match(text, /pr-fix-unfixed: defect: <id>: <reason>/);
  });
});
