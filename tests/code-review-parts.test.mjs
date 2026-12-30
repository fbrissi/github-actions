// The wiring of `review-in-parts` in code-review.yml: which jobs run in each situation, that nothing changes without the
// input, and that no job with an agent or pull request code can reach the App key.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const text = readFileSync(join(root, '.github/workflows/code-review.yml'), 'utf8');
const body = text.slice(text.indexOf('\njobs:\n'));
const starts = [...body.matchAll(/\n {2}([a-z-]+):\n/g)];
const jobs = Object.fromEntries(starts.map((match, index) => [match[1], body.slice(match.index, starts[index + 1]?.index ?? body.length)]));
const PARTS = ['previous-review', 'scope', 'dependency-sources', 'review-part', 'check-coverage', 'review-missing', 'consolidate-review'];
const AGENTS = ['review-part', 'review-missing', 'consolidate-review'];
const conditionOf = (job) => /\n {4}if: (?:>-\n\s+)?\$\{\{([^]*?)\}\}\n/.exec(jobs[job])?.[1] ?? null;
const needsOf = (job) => (/\n {4}needs: (.*)\n/.exec(jobs[job])?.[1] ?? '').replace(/[[\]]/g, '').split(',').map((name) => name.trim()).filter(Boolean);

// GitHub's expression syntax as far as this workflow uses it.
function evaluate(expression, context) {
  const js = expression.replace(/'(?:[^']|'')*'|(inputs|needs)\.[\w.-]+|==|!=(?!=)|cancelled\(\)|always\(\)/g, (token, name) => {
    if (name) return `get(${JSON.stringify(token)})`;
    if (token === '==' || token === '!=') return `${token}=`;
    if (token.endsWith('()')) return token === 'always()' ? 'true' : 'false';
    return token;
  });
  const get = (path) => {
    const [first, second, ...rest] = path.split('.');
    const value = first === 'inputs' ? context.inputs[second] : context.needs[second]?.[rest.join('.')];
    return value ?? '';
  };
  return new Function('get', `return (${js});`)(get);
}

const INPUTS = { 'review-in-parts': true, 'app-role-to-assume': 'role', 'install-command': 'npm ci', 'dependency-cache-path': '' };

// The jobs that run, given what each one ends with (`success` when not named).
function simulate(outcomes = {}, inputs = {}) {
  const needs = {};
  const context = { inputs: { ...INPUTS, ...inputs }, needs };
  const ran = [];
  for (const job of Object.keys(jobs)) {
    const condition = conditionOf(job);
    const visible = Object.fromEntries(needsOf(job).map((name) => [name, needs[name] ?? assert.fail(`${job} needs ${name}, which comes later`)]));
    const status = /cancelled\(\)|always\(\)/.test(condition ?? '') || Object.values(visible).every((item) => item.result === 'success');
    const runs = status && (condition === null || Boolean(evaluate(condition, { ...context, needs: visible })));
    needs[job] = runs ? { result: 'success', ...outcomes[job] } : { result: 'skipped' };
    if (runs) ran.push(job);
  }
  const visible = Object.fromEntries(needsOf('finish-review').map((name) => [name, needs[name]]));
  const env = (name) => evaluate(new RegExp(`\\n {6}${name}: \\$\\{\\{ (.*) \\}\\}`).exec(jobs['finish-review'])[1], { ...context, needs: visible });
  return { ran, result: env('REVIEW_RESULT'), stale: env('REVIEW_STALE'), person: env('REVIEW_PERSON') };
}

const single = { scope: { 'outputs.mode': 'single' }, 'review-part': { 'outputs.result_artifact': 'review' }, 'check-coverage': { 'outputs.stale': 'false', 'outputs.second_pass': 'false', 'outputs.consolidate': 'false' } };
const parts = { scope: { 'outputs.mode': 'parts' }, 'check-coverage': { 'outputs.stale': 'false', 'outputs.second_pass': 'false', 'outputs.consolidate': 'true' } };
const agents = ({ ran }) => ran.filter((job) => AGENTS.includes(job));

describe('code-review without review-in-parts', () => {
  it('is off by default', () => {
    assert.match(text, /\n {6}review-in-parts:\n(?: {8}.*\n)*? {8}type: boolean\n {8}default: true\n/);
  });

  it('runs exactly the jobs it ran before', () => {
    for (const role of ['', 'role']) {
      for (const review of ['success', 'failure']) {
        for (const publish of ['success', 'failure']) {
          const { ran, result, stale, person } = simulate({ review: { result: review }, 'publish-review': { result: publish } }, { 'review-in-parts': false, 'app-role-to-assume': role });
          const published = role !== '' && review === 'success';
          assert.deepEqual(ran, ['start-review', 'review', ...(published ? ['publish-review'] : []), 'finish-review']);
          assert.equal(result, review === 'success' && (role === '' || publish === 'success') ? 'success' : 'failure');
          assert.deepEqual([stale, person], [false, '']);
        }
      }
    }
  });
});

describe('code-review with review-in-parts', () => {
  it('uses one agent run for a small pull request, with and without a dependency install', () => {
    assert.deepEqual(simulate(single).ran, ['start-review', 'previous-review', 'scope', 'dependency-sources', 'review-part', 'check-coverage', 'publish-review', 'finish-review']);
    const bare = simulate(single, { 'install-command': '', 'app-role-to-assume': '' });
    assert.deepEqual([agents(bare), bare.ran.includes('dependency-sources'), bare.result], [['review-part'], false, 'success']);
  });

  it('consolidates several parts, also when a part job fails, and adds the second pass only for missing files', () => {
    assert.deepEqual(agents(simulate(parts)), ['review-part', 'consolidate-review']);
    const failed = { ...parts, 'review-part': { result: 'failure' }, 'check-coverage': { ...parts['check-coverage'], 'outputs.second_pass': 'true' }, 'review-missing': { result: 'failure' } };
    const run = simulate(failed);
    assert.deepEqual(agents(run), AGENTS);
    assert.ok(run.ran.includes('publish-review'), 'the publish job decides that the review is partial');
  });

  it('starts nothing else once the head moved, and never reports success or a failure to hand off', () => {
    const early = simulate({ ...parts, 'check-coverage': { 'outputs.stale': 'true' } });
    assert.deepEqual([agents(early), early.ran.includes('publish-review'), early.stale], [['review-part'], false, true]);
    const late = simulate({ ...parts, 'consolidate-review': { 'outputs.stale': 'true' } });
    assert.deepEqual([late.ran.includes('publish-review'), late.stale], [false, true]);
    assert.equal(simulate({ ...parts, 'publish-review': { result: 'failure', 'outputs.stale': 'true' } }).stale, true);
    assert.match(jobs['finish-review'], /const conclusion = stale \? 'cancelled' :/);
    for (const name of ['Load secrets from AWS', 'Generate GitHub App token']) {
      assert.match(jobs['finish-review'].split(`name: ${name}\n`)[1].split('\n')[name.startsWith('Load') ? 0 : 1], /env\.REVIEW_RESULT != 'success' && env\.REVIEW_STALE != 'true'/, name);
    }
  });

  it('starts no agent for a scope that needs a person, and hands it off', () => {
    const run = simulate({ scope: { 'outputs.mode': 'person', 'outputs.reason': 'too large' } });
    assert.deepEqual([agents(run), run.ran.includes('publish-review'), run.result, run.person], [[], false, 'failure', 'too large']);
    assert.match(jobs['finish-review'], /\$\{\{ env\.REVIEW_PERSON \|\| /);
  });

  it('does not publish for a single reviewer that handed over no review', () => {
    const run = simulate({ ...single, 'review-part': { result: 'failure' } });
    assert.deepEqual([run.ran.includes('publish-review'), run.result], [false, 'failure']);
  });

  it('never publishes after a failed setup, install, coverage check, or conclusion', () => {
    for (const job of ['previous-review', 'scope', 'dependency-sources', 'check-coverage', 'consolidate-review']) {
      const run = simulate({ ...parts, [job]: { ...parts[job], result: 'failure' } });
      assert.equal(run.ran.includes('publish-review'), false, job);
      assert.equal(run.result, 'failure', job);
    }
  });
});

describe('code-review in parts keeps credentials apart', () => {
  const permissions = (job) => Object.fromEntries([...(/\n {4}permissions:\n((?: {6}.*\n)+)/.exec(jobs[job])?.[1] ?? '').matchAll(/ {6}([a-z-]+): (\w+)/g)].map((match) => [match[1], match[2]]));

  it('never gives the App key to a job with an agent or pull request code', () => {
    for (const job of [...AGENTS, 'scope', 'dependency-sources', 'check-coverage']) {
      assert.doesNotMatch(jobs[job], /AGENT_APP_PRIVATE_KEY|app-secrets-(?:id|map)|create-github-app-token@/, job);
    }
  });

  it('installs with no secret, environment, OIDC token, or stored git credential, and only there', () => {
    const job = jobs['dependency-sources'];
    assert.deepEqual(permissions('dependency-sources'), { contents: 'read' });
    assert.doesNotMatch(job, /secrets\.|\n {4}environment:|github\.token|cache\/save@/);
    assert.match(job, /persist-credentials: false/);
    for (const name of PARTS.filter((item) => item !== 'dependency-sources')) assert.doesNotMatch(jobs[name], /INSTALL_COMMAND/, name);
  });

  it('plans and checks the coverage without secrets', () => {
    for (const job of ['scope', 'check-coverage']) assert.doesNotMatch(jobs[job], /secrets\.|\n {4}environment:|id-token/, job);
  });

  it('gives agents a read-only token and no publishing one', () => {
    for (const job of AGENTS) {
      assert.deepEqual(permissions(job), { checks: 'read', contents: 'read', 'id-token': 'write', 'pull-requests': 'read' }, job);
      assert.match(jobs[job], /\n {10}github-token: \$\{\{ github\.token \}\}\n/);
    }
  });

  it('keeps the results of the install job out of the names of the part results', () => {
    assert.deepEqual(needsOf('dependency-sources'), ['start-review']);
  });

  it('asks for no permission the workflow did not request before', () => {
    const granted = { checks: 'write', contents: 'read', 'id-token': 'write', 'pull-requests': 'read' };
    for (const job of Object.keys(jobs)) {
      for (const [scope, level] of Object.entries(permissions(job))) assert.ok(granted[scope] === level || granted[scope] === 'write', `${job}: ${scope}: ${level}`);
    }
  });

  it('gives an App token that writes contents only to the publish job, which runs no agent and no pull request code', () => {
    const writers = Object.keys(jobs).filter((job) => /permission-contents: write/.test(jobs[job]));
    assert.deepEqual(writers, ['publish-review']);
    assert.match(jobs['publish-review'], /mutation=resolveReviewThread/);
    assert.doesNotMatch(jobs['publish-review'], /actions\/ai-harness@|install-command|push-branch|actions\/checkout@/);
  });

  it('keeps the configuration of the pull request away from every agent that reviews it', () => {
    for (const job of ['review', ...AGENTS]) assert.match(jobs[job], /actions\/ai-harness@[^]*\n {10}project-settings: "false"\n/, job);
  });

  it('compares the base branch before every agent and before it publishes', () => {
    for (const job of [...AGENTS, 'check-coverage', 'publish-review']) assert.match(jobs[job], /\n {10}base-ref: \$\{\{ needs\.start-review\.outputs\.base_ref \}\}\n/, job);
  });

  it('writes the record only for a successful review', () => {
    assert.match(jobs['finish-review'], /conclusion === 'success' && process\.env\.REVIEW_RECORD \? \{ text: process\.env\.REVIEW_RECORD \}/);
  });
});
