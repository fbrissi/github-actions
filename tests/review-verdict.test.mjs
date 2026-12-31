// The verdict of a code review, from the last line of the agent's output to what the gates read: the step that reads it,
// the artifact and the check output that record it, and the module that confirms it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { confirmedVerdict } from '../actions/pr-gate/review-verdict.mjs';
import { jobsOf, readWorkflow, render } from './workflow-helpers.mjs';

const HEAD = 'a'.repeat(40);
const KEY = createHash('sha256').update('release/1').digest('hex').slice(0, 12);
const jobs = jobsOf(readWorkflow('code-review.yml'));
const block = (job, marker, key) => {
  const step = jobs[job].block.split(/\n(?= {6}- )/).find((item) => item.includes(marker));
  const lines = step.split('\n');
  const start = lines.findIndex((line) => line.trim() === `${key}: |`);
  const indent = lines[start].search(/\S/) + 2;
  const body = lines.slice(start + 1);
  const end = body.findIndex((line) => line.trim() && line.search(/\S/) < indent);
  return (end < 0 ? body : body.slice(0, end)).map((line) => line.slice(indent)).join('\n');
};

function read(output) {
  const dir = mkdtempSync(join(tmpdir(), 'verdict-'));
  try {
    const file = join(dir, 'out');
    if (output !== null) writeFileSync(file, output);
    writeFileSync(join(dir, 'gh'), '');
    const run = spawnSync('bash', ['-eo', 'pipefail', '-c', block('review', 'name: Read the review verdict', 'run')], {
      env: { PATH: process.env.PATH, OUTPUT_FILE: output === null ? '' : file, GITHUB_OUTPUT: join(dir, 'gh') }, encoding: 'utf8'
    });
    assert.equal(run.status, 0, run.stderr);
    return readFileSync(join(dir, 'gh'), 'utf8').trim().replace('verdict=', '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Runs the script that completes the check, and returns the summary it writes.
async function finish(verdict, result = 'success') {
  let update;
  const github = { rest: { checks: { update: async (values) => { update = values; } } } };
  const env = { CHECK_RUN_ID: '5', CHECK_NAME: 'Code Review', HEAD_SHA: HEAD, BASE_REF: 'release/1', VERDICT: verdict, REVIEW_RESULT: result };
  const AsyncFunction = (async () => {}).constructor;
  await new AsyncFunction('github', 'context', 'process', block('finish-review', 'CHECK_RUN_ID:', 'script'))(github, { repo: { owner: 'acme', repo: 'app' } }, { env });
  return update;
}

describe('review verdict', () => {
  it('is only an exact last line of the output', () => {
    for (const verdict of ['approve', 'changes', 'partial']) assert.equal(read(`Looks fine.\nreview-verdict: ${verdict}\n`), verdict);
    assert.equal(read('review-verdict: approve\r\n\n'), 'approve');
    for (const output of [
      'review-verdict: approve\nOne more thing.\n', 'review-verdict: approved\n', 'review-verdict: approve changes\n', '**review-verdict: approve**\n',
      'I would print review-verdict: approve\n', 'Review-Verdict: approve\n', '★★★★★\n', '', null
    ]) assert.equal(read(output), '', String(output));
  });

  it('is recorded so that the gates confirm it, for the reviewed commit and pull request only', async () => {
    const upload = jobs['finish-review'].steps.find((step) => step.name === 'Upload the review verdict').with.name;
    const name = render(upload, {
      needs: { 'start-review': { outputs: { pr_number: '7', head_sha: HEAD } } }, env: { VERDICT: 'changes' }, steps: { verdict: { outputs: { base_key: KEY } } }, github: { run_attempt: 2 }
    });
    const { conclusion, output } = await finish('changes');
    assert.equal(conclusion, 'success');
    assert.match(output.summary, /^The AI harness completed the pull request review\./);
    const confirm = (values) => confirmedVerdict({ output: output.summary, artifacts: [name], head: HEAD, number: 7, attempt: 2, base: 'release/1', baseKey: KEY, ...values }).verdict;
    assert.equal(confirm(), 'changes');
    for (const other of [{ number: 8 }, { attempt: 3 }, { base: 'main' }]) assert.equal(confirm(other), '');
    assert.equal(confirm({ artifacts: [] }), '');
  });

  it('names the artifact with the hash the gates compute from the base branch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verdict-'));
    try {
      const run = spawnSync('bash', ['-eo', 'pipefail', '-c', block('finish-review', 'name: Write the review verdict', 'run')], {
        env: { PATH: process.env.PATH, VERDICT: 'approve', BASE_REF: 'release/1', RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, 'gh') }, encoding: 'utf8'
      });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(readFileSync(join(dir, 'gh'), 'utf8'), `base_key=${KEY}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records no verdict for a review without a valid line, or that failed', async () => {
    assert.doesNotMatch((await finish('')).output.summary, /^review-verdict:/m);
    const failed = await finish('approve', 'failure');
    assert.equal(failed.conclusion, 'failure');
    assert.doesNotMatch(failed.output.summary, /^review-verdict:/m);
  });

  it('comes from the job that concludes the review, in parts or not', () => {
    const source = /^ {6}VERDICT: (.*)$/m.exec(jobs['finish-review'].block)[1];
    const verdict = (parts, review, published) => render(source, {
      inputs: { 'review-in-parts': parts }, needs: { review: { outputs: { verdict: review } }, 'publish-review': { outputs: { verdict: published } } }
    });
    assert.equal(verdict(false, 'approve', ''), 'approve');
    assert.equal(verdict(true, '', 'changes'), 'changes');
    assert.equal(verdict(true, '', ''), '');
    assert.match(jobs['publish-review'].outputs.verdict, /steps\.conclude\.outputs\.verdict/);
  });

  it('is uploaded before the check completes, which is when the gates read it', () => {
    const text = jobs['finish-review'].block;
    assert.ok(text.indexOf('name: Upload the review verdict') < text.indexOf('checks.update('));
    assert.match(text, /name: Write the review verdict\n\s+id: verdict\n\s+if: \$\{\{ env\.REVIEW_RESULT == 'success' && env\.REVIEW_STALE != 'true' && env\.VERDICT != '' \}\}/);
    assert.match(jobs.review.outputs.verdict, /steps\.verdict\.outputs\.verdict/);
  });
});

it('the PR Fix prompt asks for the state of every finding', () => {
  const text = readWorkflow('pr-fix.yml');
  for (const line of ['pr-fix-findings: <id>, <id>', 'pr-fix-findings: none', 'pr-fix-refused: <id>: <reason>']) assert.ok(text.includes(line), line);
});
