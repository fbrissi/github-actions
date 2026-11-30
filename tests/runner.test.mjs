// Every job that picks its runner from the `runs-on` input or the `CI_RUNNER` variable accepts a plain label or a JSON
// runs-on value (for example {"group":"my-runners"}), so callers can target self-hosted runner groups.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const workflows = join(root, '.github', 'workflows');
const RUNNER =
  "runs-on: ${{ startsWith(inputs.runs-on, '{') && fromJson(inputs.runs-on) || inputs.runs-on" +
  " || startsWith(vars.CI_RUNNER, '{') && fromJson(vars.CI_RUNNER) || vars.CI_RUNNER || 'ubuntu-latest' }}";

describe('runner selection', () => {
  const files = readdirSync(workflows).filter((name) => name.endsWith('.yml'));

  it('resolves the runner with the JSON-aware expression in every job that reads the input', () => {
    let jobs = 0;
    for (const name of files) {
      for (const line of readFileSync(join(workflows, name), 'utf8').split('\n')) {
        if (!/^\s+runs-on: .*inputs\.runs-on/.test(line)) continue;
        jobs += 1;
        assert.equal(line.trim(), RUNNER, `${name}: ${line.trim()}`);
      }
    }
    assert.ok(jobs > 30, `expected the reusable workflows' jobs, found ${jobs}`);
  });

  it('documents both forms on every runs-on input', () => {
    for (const name of files) {
      const lines = readFileSync(join(workflows, name), 'utf8').split('\n');
      lines.forEach((line, index) => {
        if (line !== '      runs-on:') return;
        assert.match(lines[index + 1], /JSON runs-on value/, `${name}:${index + 2}`);
      });
    }
  });
});
