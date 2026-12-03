#!/usr/bin/env node
// Turns a `claude --print --output-format json` run into the harness output file and an exit status.
// The CLI can exit 0 after a run that did not finish: print mode stops background work still running at its wait
// ceiling and drops it. A run counts as finished only with a `success` result and no stopped background work.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const STOPPED_BACKGROUND = /Background tasks still running[^\n]*stopping them/;
// Subscription usage limit, as documented in https://code.claude.com/docs/en/costs.md and errors.md:
// "You've hit your session limit · resets 3:45pm" (also weekly, Opus, Sonnet), "You've reached your ... limit", and
// "You're out of extra usage". The transient throttle says "(not your usage limit)" and an API key's own 429 says
// "Request rejected (429)"; neither is the plan limit. Print mode returns at once instead of waiting for the reset.
export const PLAN_LIMIT = /You(?:'|’)ve (?:hit|reached) your [^\n·]{0,40}?limit|You(?:'|’)re out of extra usage/;
export const NOT_PLAN_LIMIT = /not your usage limit/i;
// timeout(1) exits 124, or 137 after --kill-after: a run cut short by the harness timeout never counts as a plan limit.
const TIMEOUT_STATUSES = new Set([124, 137]);

export function parseResult(stdout) {
  const text = stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // Anything printed before the result object: take the last line that parses as one.
    for (const line of text.split('\n').reverse()) {
      if (!line.trim().startsWith('{')) continue;
      try {
        return JSON.parse(line);
      } catch {
        // keep looking
      }
    }
    return null;
  }
}

export function evaluate({ stdout, stderr, status }) {
  const result = parseResult(stdout);
  const output = typeof result?.result === 'string' ? result.result : stdout;
  const errors = [];
  if (status !== 0) errors.push(`Claude Code exited with status ${status}.`);
  if (!result) errors.push('Claude Code printed no JSON result.');
  else if (result.is_error || result.subtype !== 'success') {
    errors.push(`Claude Code ended with ${result.subtype ?? 'an unknown result'}${result.is_error ? ' (is_error)' : ''}.`);
  }
  // Search the CLI's own lines only: the result text may quote the message (a review of this very check).
  const cliLines = stdout.split('\n').filter((line) => !line.trim().startsWith('{')).join('\n');
  const stopped = `${cliLines}\n${stderr}`.match(STOPPED_BACKGROUND);
  if (stopped) {
    errors.push(`Claude Code stopped unfinished background work, so the run did not finish: ${stopped[0]}`);
  }
  return { output, errors };
}

// True when the run failed only because the claude.ai plan usage limit was reached: an error result (or no result)
// whose own text or the CLI's stderr carries the documented plan-limit message.
export function isPlanLimit({ stdout, stderr, status }) {
  if (TIMEOUT_STATUSES.has(status)) return false;
  const result = parseResult(stdout);
  if (result && !result.is_error && result.subtype === 'success' && status === 0) return false;
  const cliLines = stdout.split('\n').filter((line) => !line.trim().startsWith('{')).join('\n');
  const texts = [cliLines, stderr];
  if (result) {
    if (typeof result.result === 'string') texts.push(result.result);
    if (Array.isArray(result.errors)) texts.push(...result.errors.map(String));
  }
  const text = texts.join('\n');
  return PLAN_LIMIT.test(text) && !NOT_PLAN_LIMIT.test(text);
}

export function main([stdoutFile, stderrFile, outputFile, status], write = console.log) {
  const read = (file) => {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  };
  const { output, errors } = evaluate({ stdout: read(stdoutFile), stderr: read(stderrFile), status: Number(status) });
  writeFileSync(outputFile, output.endsWith('\n') || !output ? output : `${output}\n`);
  write(output);
  for (const error of errors) write(`::error::${error}`);
  return errors.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args[0] === '--plan-limit') {
    const [stdoutFile, stderrFile, status] = args.slice(1);
    const read = (file) => {
      try {
        return readFileSync(file, 'utf8');
      } catch {
        return '';
      }
    };
    process.exitCode = isPlanLimit({ stdout: read(stdoutFile), stderr: read(stderrFile), status: Number(status) }) ? 0 : 1;
  } else {
    process.exitCode = main(args);
  }
}
