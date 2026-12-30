import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { addUsage, claudeUsage, main, opencodeUsage } from './usage.mjs';

const here = dirname(fileURLToPath(import.meta.url));
let dir;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'usage-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('usage of a run', () => {
  it('counts the subagents of Claude Code, and is null where nothing was reported', () => {
    const usage = { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 };
    assert.deepEqual(claudeUsage({ total_cost_usd: 0.5, usage }), { costUsd: 0.5, tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } });
    const model = { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 30, cacheCreationInputTokens: 40 };
    assert.deepEqual(claudeUsage({ total_cost_usd: 1, usage, modelUsage: { one: model, two: model } }).tokens, { input: 20, output: 40, cacheRead: 60, cacheWrite: 80 });
    assert.deepEqual(claudeUsage(null), { costUsd: null, tokens: null });
    assert.deepEqual(claudeUsage({ result: 'x' }), { costUsd: null, tokens: null });
  });

  it('adds the assistant messages of the OpenCode sessions', () => {
    const message = { info: { role: 'assistant', cost: 0.25, tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } } } };
    const one = opencodeUsage([{ messages: [{ info: { role: 'user' } }, message, message] }]);
    assert.deepEqual(one, { costUsd: 0.5, tokens: { input: 2, output: 10, cacheRead: 8, cacheWrite: 10 } });
    assert.deepEqual(addUsage(one, one).costUsd, 1);
    assert.deepEqual(opencodeUsage([{}]), { costUsd: null, tokens: null });
  });

  it('writes the time and the timeout also when the result is missing', () => {
    main([join(dir, 'usage'), '12', '124', join(dir, 'none')]);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'usage'), 'utf8')), { schema: 1, seconds: 12, timedOut: true, costUsd: null, tokens: null });
  });
});

describe('run.sh with usage-file', () => {
  const stub = (name, body) => { writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`); chmodSync(join(dir, name), 0o755); };
  const run = (env) => {
    stub('timeout', 'shift 3\nexec "$@"');
    stub('opencode', 'echo done');
    // The plan run hits its limit, and the API key answers.
    stub('claude', 'cat >/dev/null\nif [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then echo \'{"type":"result","subtype":"success","is_error":true,"result":"You\\u0027ve hit your session limit \\u00b7 resets 3pm","total_cost_usd":0.25}\'; exit 1; fi\necho \'{"type":"result","subtype":"success","is_error":false,"result":"secret text","total_cost_usd":1}\'');
    const { status, stdout, stderr } = spawnSync('bash', [join(here, 'run.sh')], { cwd: dir, encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, RUNNER_TEMP: dir, AI_HARNESS: 'claude', AI_PROMPT: 'go', AI_OUTPUT_FILE: join(dir, 'output'), CLAUDE_CODE_OAUTH_TOKEN: 'o', ANTHROPIC_API_KEY: 'k', ...env } });
    return { status, stdout, stderr, output: readFileSync(join(dir, 'output'), 'utf8') };
  };

  it('adds the cost of both credentials, without any text', () => {
    const off = run({});
    assert.equal(off.status, 0, off.stderr);
    assert.equal(existsSync(join(dir, 'usage')), false);
    assert.deepEqual(run({ AI_USAGE_FILE: join(dir, 'usage') }), off);
    const text = readFileSync(join(dir, 'usage'), 'utf8');
    assert.equal(JSON.parse(text).costUsd, 1.25);
    assert.doesNotMatch(text, /secret/);
  });

  it('gives the same result when the file cannot be written', () => {
    const { status, output } = run({ AI_USAGE_FILE: join(dir, 'no', 'usage') });
    assert.deepEqual([status, output], [0, run({}).output]);
  });

  it('writes the time of OpenCode, with no cost when it was not exported', () => {
    assert.equal(run({ AI_HARNESS: 'opencode', AI_USAGE_FILE: join(dir, 'usage') }).status, 0);
    const usage = JSON.parse(readFileSync(join(dir, 'usage'), 'utf8'));
    assert.deepEqual([usage.costUsd, usage.tokens, usage.timedOut], [null, null, false]);
  });
});
