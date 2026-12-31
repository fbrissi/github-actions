// Every job that picks its runner from the `runs-on` input or the `CI_RUNNER` variable accepts a plain label or a JSON
// runs-on value (for example {"group":"my-runners"}), so callers can target self-hosted runner groups.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const workflows = join(root, '.github', 'workflows');
const BASE = "startsWith(vars.CI_RUNNER, '{') && fromJson(vars.CI_RUNNER) || vars.CI_RUNNER || 'ubuntu-latest' }}";
const INPUT = "runs-on: ${{ startsWith(inputs.runs-on, '{') && fromJson(inputs.runs-on) || inputs.runs-on || ";
const stage = (variable) => `startsWith(${variable}, '{') && fromJson(${variable}) || ${variable} || `;
const RUNNER = INPUT + BASE;
const TASK_STAGES = {
  'business-refinement': 'BUSINESS_REFINEMENT',
  'technical-refinement': 'TECHNICAL_REFINEMENT',
  'readiness-review': 'READINESS_REVIEW',
  orchestrate: 'ORCHESTRATE',
  implement: 'IMPLEMENT',
  'issue-intake': 'ISSUE_INTAKE',
  'issue-resolve': 'ISSUE_RESOLVE',
  'dependency-update': 'DEPENDENCY_UPDATE',
};
const TASK_VARIABLE = `vars[format('CI_RUNNER_{0}', fromJSON('${JSON.stringify(TASK_STAGES)}')[inputs.task])]`;
// Runner variable of each stage workflow, per job; a job not listed (and every other workflow) reads only CI_RUNNER.
const STAGE_RUNNERS = {
  'qa.yml': { '*': 'vars.CI_RUNNER_QA' },
  'code-review.yml': { '*': 'vars.CI_RUNNER_CODE_REVIEW' },
  'pr-fix.yml': { '*': 'vars.CI_RUNNER_PR_FIX' },
  'merge-decision.yml': { '*': 'vars.CI_RUNNER_MERGE_DECISION' },
  'ai-complement.yml': { '*': 'vars.CI_RUNNER_COMPLEMENT' },
  'branch-update.yml': { '*': 'vars.CI_RUNNER_BRANCH_UPDATE' },
  'social-content-generate.yml': { '*': 'vars.CI_RUNNER_SOCIAL_CONTENT_GENERATE' },
  'social-content-adjust.yml': { '*': 'vars.CI_RUNNER_SOCIAL_CONTENT_ADJUST' },
  'social-competitor-watch.yml': { '*': 'vars.CI_RUNNER_SOCIAL_COMPETITOR_WATCH' },
  'ai-task.yml': { task: TASK_VARIABLE, 'follow-up': TASK_VARIABLE },
};

// Jobs whose runner can first switch to a fallback runner, before the usual input and variable.
const FALLBACK = {
  'terraform.yml': {
    apply:
      "fromJson(needs.apply-runners.outputs.fallback || '{}')[matrix.root.name] && (startsWith(inputs.apply-fallback-runs-on, '{') && fromJson(inputs.apply-fallback-runs-on) || inputs.apply-fallback-runs-on) || ",
  },
};

const expected = (name, job) => {
  const fallback = FALLBACK[name]?.[job];
  if (fallback) return 'runs-on: ${{ ' + fallback + INPUT.slice('runs-on: ${{ '.length) + BASE;
  const jobs = STAGE_RUNNERS[name];
  const variable = jobs && (jobs[job] ?? jobs['*']);
  return variable ? INPUT + stage(variable) + BASE : RUNNER;
};

describe('runner selection', () => {
  const files = readdirSync(workflows).filter((name) => name.endsWith('.yml'));

  it('resolves the runner with the JSON-aware expression in every job that reads the input', () => {
    let jobs = 0;
    for (const name of files) {
      let job = '';
      for (const line of readFileSync(join(workflows, name), 'utf8').split('\n')) {
        const header = /^ {2}([a-z0-9-]+):$/.exec(line);
        if (header) job = header[1];
        if (!/^\s+runs-on: .*inputs\.runs-on/.test(line)) continue;
        jobs += 1;
        assert.equal(line.trim(), expected(name, job), `${name} (${job}): ${line.trim()}`);
      }
    }
    assert.ok(jobs > 30, `expected the reusable workflows' jobs, found ${jobs}`);
  });

  it('covers every ai-task task with a stage runner variable', () => {
    const description = readFileSync(join(workflows, 'ai-task.yml'), 'utf8').match(/Task to run, (.*)\./)[1];
    const tasks = [...description.matchAll(/`([a-z-]+)`/g)].map((match) => match[1]);
    assert.deepEqual(tasks.sort(), Object.keys(TASK_STAGES).sort());
  });

  it('keeps the pause check of ai-task on CI_RUNNER', () => {
    assert.equal(expected('ai-task.yml', 'gate'), RUNNER);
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
