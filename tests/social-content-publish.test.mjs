// The publish workflow routes approval and item comments: an empty command input must never match every comment, a
// comment must not pick up the manual-run `retry` input, and the mode step classifies the first word of the comment.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const text = readFileSync(join(root, '.github', 'workflows', 'social-content-publish.yml'), 'utf8');
const selectJob = text.slice(text.indexOf('\n  select:\n'), text.indexOf('\n  publish:\n'));

describe('social-content-publish comment routing', () => {
  it('guards every command against an empty input in the select filter', () => {
    const filter = selectJob.slice(selectJob.indexOf('if: >-'), selectJob.indexOf('runs-on:'));
    for (const input of ['command', 'publish-command', 'republish-command']) {
      assert.match(filter, new RegExp(`\\(inputs\\.${input} != '' && startsWith\\(github\\.event\\.comment\\.body, inputs\\.${input}\\)\\)`));
    }
    assert.doesNotMatch(filter.replace(/inputs\.[\w-]+ != '' && startsWith/g, ''), /startsWith/);
  });

  it('passes the retry input only to manual runs', () => {
    assert.match(text, /retry: \$\{\{ github\.event_name == 'issue_comment' && steps\.gate\.outputs\.retry \|\| github\.event_name != 'issue_comment' && inputs\.retry \|\| '' \}\}/);
  });

  // The mode step uses bash 4+ case conversion (GitHub runners have bash 5); skipped on an older bash.
  const bash4 = spawnSync('bash', ['-c', 'x=A; echo "${x,,}"'], { encoding: 'utf8' }).stdout.trim() === 'a';
  it('classifies comments and refuses empty commands', { skip: !bash4 && 'needs bash 4+' }, () => {
    const step = selectJob.slice(selectJob.indexOf('- name: Resolve mode'));
    const script = step.slice(step.indexOf('run: |') + 'run: |'.length, step.indexOf('\n      # ')).split('\n').map((line) => line.replace(/^ {10}/, '')).join('\n');
    const run = (env) => {
      const output = join(mkdtempSync(join(tmpdir(), 'social-select-')), 'out');
      const result = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, EVENT_NAME: 'issue_comment', EVENT_ISSUE: '7', APPROVE_COMMAND: '/aprove', PUBLISH_COMMAND: '/publicar', REPUBLISH_COMMAND: '/republicar', ISSUE: '', ITEM: '', REPEAT: 'false', ...env } });
      assert.equal(result.status, 0, result.stderr);
      return Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map((line) => line.split('=')));
    };
    assert.deepEqual(run({ COMMENT_BODY: '/Republicar a retry\nmore' }), { mode: 'item', issue: '7', issues: '[7]', command: '/republicar', repeat: 'true' });
    assert.equal(run({ COMMENT_BODY: '/aprove' }).mode, 'approve');
    assert.equal(run({ COMMENT_BODY: '/publicar\r\n' }).mode, 'item');
    assert.equal(run({ COMMENT_BODY: '/aprovex' }).mode, 'skip');
    assert.equal(run({ COMMENT_BODY: '\nhello', APPROVE_COMMAND: '', PUBLISH_COMMAND: '', REPUBLISH_COMMAND: '' }).mode, 'skip');
  });
});
