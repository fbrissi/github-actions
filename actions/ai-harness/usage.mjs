#!/usr/bin/env node
// Writes what a harness run took, as numbers only: seconds, cost, and tokens as the harness reports them.
//   usage.mjs <usage file> <seconds> <exit status> [<result file of Claude Code>]
// Costs and tokens already in the file are added to: an earlier attempt with another credential, or the OpenCode sessions
// opened-files.mjs exported. A number the harness did not report is null, and a failure here never changes the run.
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseResult } from './claude-result.mjs';

const KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const number = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
const sum = (values) => values.reduce((total, value) => total + (number(value) ?? 0), 0);
const tokensOf = (items, fields) => Object.fromEntries(KEYS.map((key, index) => [key, Math.round(sum(items.map((item) => item?.[fields[index]])))]));

// `modelUsage` includes the subagents; `usage` is only the main conversation.
export function claudeUsage(result) {
  if (!result) return { costUsd: null, tokens: null };
  const models = Object.values(result.modelUsage ?? {});
  const tokens = models.length > 0
    ? tokensOf(models, ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'])
    : result.usage ? tokensOf([result.usage], ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) : null;
  return { costUsd: number(result.total_cost_usd), tokens };
}

// The assistant messages of `opencode export`. The reasoning tokens are output tokens.
export function opencodeUsage(sessions) {
  const infos = sessions.flatMap((session) => session.messages ?? []).map((message) => message?.info).filter((info) => info?.role === 'assistant');
  if (infos.length === 0) return { costUsd: null, tokens: null };
  const tokens = infos.map(({ tokens: item }) => ({ input: item?.input, output: sum([item?.output, item?.reasoning]), cacheRead: item?.cache?.read, cacheWrite: item?.cache?.write }));
  return { costUsd: sum(infos.map((info) => info.cost)), tokens: tokensOf(tokens, KEYS) };
}

export function addUsage(a, b) {
  return {
    costUsd: number(a?.costUsd) === null ? number(b.costUsd) : a.costUsd + (number(b.costUsd) ?? 0),
    tokens: a?.tokens ? tokensOf([a.tokens, b.tokens], KEYS) : b.tokens
  };
}

export function writeUsage(file, usage) {
  rmSync(file, { force: true });
  writeFileSync(file, `${JSON.stringify({ schema: 1, ...usage })}\n`);
}

export function main([file, seconds, status, resultFile]) {
  const readIf = (name, parse) => {
    try {
      return parse(readFileSync(name, 'utf8'));
    } catch {
      return null;
    }
  };
  const usage = addUsage(readIf(file, JSON.parse), claudeUsage(resultFile ? readIf(resultFile, parseResult) : null));
  // timeout(1) exits 124, or 137 after --kill-after.
  writeUsage(file, { seconds: Number(seconds), timedOut: ['124', '137'].includes(status), ...usage });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.log(`::notice::The usage of the run could not be written (${error.code ?? error.name}).`);
  }
}
