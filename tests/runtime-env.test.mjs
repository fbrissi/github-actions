// ai-task.yml, qa.yml, and pr-fix.yml declare the optional RUNTIME_ENV secret and load it with the runtime-env action
// after the dependencies are installed and before the setup command and the agent, so only those see the variables.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const workflows = join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows');
const CASES = {
  'ai-task.yml': { before: ['- name: Set up test environment', 'uses: fbrissi/github-actions/actions/ai-task@v3'] },
  'qa.yml': { before: ['- name: Set up test environment', '- name: Run AI QA'] },
  'pr-fix.yml': { before: ['- name: Run AI fix'] }
};

describe('runtime environment wiring', () => {
  for (const [name, { before }] of Object.entries(CASES)) {
    const text = readFileSync(join(workflows, name), 'utf8');

    it(`${name} declares RUNTIME_ENV as an optional, documented secret`, () => {
      const match = /\n {6}RUNTIME_ENV:\n {8}description: (.+)\n {8}required: false\n/.exec(text);
      assert.ok(match, 'RUNTIME_ENV secret');
      assert.match(match[1], /development/);
      assert.match(match[1], /never from mass/);
    });

    it(`${name} loads it after installing dependencies and before the setup command and the agent`, () => {
      const load = text.indexOf('- name: Load runtime environment');
      assert.ok(load > 0, 'load step');
      assert.equal(text.indexOf('- name: Load runtime environment', load + 1), -1, 'one load step');
      assert.match(text.slice(load, load + 400), /uses: fbrissi\/github-actions\/actions\/runtime-env@v3/);
      assert.match(text.slice(load, load + 400), /secrets\.RUNTIME_ENV/);
      assert.ok(text.indexOf('- name: Install dependencies') < load, 'after install');
      for (const step of before) assert.ok(load < text.indexOf(step), `before ${step}`);
    });
  }

  it('ai-task.yml never gives it to dependency-update', () => {
    const text = readFileSync(join(workflows, 'ai-task.yml'), 'utf8');
    assert.match(text, /env: \$\{\{ inputs\.task != 'dependency-update' && \(secrets\.RUNTIME_ENV \|\| env\.RUNTIME_ENV\) \|\| '' \}\}/);
  });
});
