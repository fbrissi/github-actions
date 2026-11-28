// Runs the inline install-retry script of each reusable workflow that installs dependencies before the harness. The
// script stays inline because callers of a reusable workflow do not check out this repository.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOWS = ['ai-task.yml', 'code-review.yml', 'pr-fix.yml', 'qa.yml'];

export function installScript(text) {
  const lines = text.split('\n');
  const env = lines.findIndex((line) => line.trim() === 'INSTALL_COMMAND: ${{ inputs.install-command }}');
  assert.ok(env >= 0, 'install step not found');
  assert.equal(lines[env + 1].trim(), 'run: |');
  const indent = lines[env + 2].match(/^ */)[0];
  const body = [];
  for (const line of lines.slice(env + 2)) {
    if (line.trim() && !line.startsWith(indent)) break;
    body.push(line.slice(indent.length));
  }
  return body.join('\n');
}

const dir = mkdtempSync(join(tmpdir(), 'install-retry-'));
after(() => rmSync(dir, { recursive: true, force: true }));

// A command that fails until it ran `succeedOn` times (0: never succeeds).
function run(script, succeedOn, name) {
  const counter = join(dir, `${name}-${succeedOn}`);
  const command = `n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > '${counter}'; [ ${succeedOn} -ne 0 ] && [ "$n" -ge ${succeedOn} ]`;
  const result = spawnSync('bash', ['-e', '-c', script], { env: { ...process.env, INSTALL_COMMAND: command, INSTALL_RETRY_DELAY: '0' }, encoding: 'utf8' });
  return { status: result.status, out: result.stdout, attempts: Number(readFileSync(counter, 'utf8').trim()) };
}

describe('install retry', () => {
  for (const workflow of WORKFLOWS) {
    const script = installScript(readFileSync(join(root, '.github/workflows', workflow), 'utf8'));

    it(`${workflow} retries a failing install command and succeeds when a retry works`, () => {
      const first = run(script, 1, workflow);
      assert.deepEqual([first.status, first.attempts], [0, 1]);
      assert.doesNotMatch(first.out, /::warning::/);
      const third = run(script, 3, workflow);
      assert.deepEqual([third.status, third.attempts], [0, 3]);
      assert.equal(third.out.match(/::warning::The install command failed \(attempt \d of 3\)/g).length, 2);
    });

    it(`${workflow} fails after the third failed attempt`, () => {
      const never = run(script, 0, workflow);
      assert.deepEqual([never.status, never.attempts], [1, 3]);
      assert.match(never.out, /::error::The install command failed 3 times\./);
    });
  }
});
