#!/usr/bin/env node
// Lists the files a harness run opened with the harness's own read tool, as repository-relative paths.
//   opened-files.mjs claude <stream-json file> <result file> <output file>
//   opened-files.mjs opencode <session title> <export directory> <output file>
// A listed path means the read tool returned at least part of that file. A path that is not listed proves nothing:
// files read through shell commands, searches, or MCP tools are not visible here. Only paths leave this script, never
// file contents, commands, or prompts, and a failure here never changes the result of the run.
import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { addUsage, opencodeUsage, writeUsage } from './usage.mjs';

const EXPORT_BUDGET_MS = 120_000;

// Splits on the newline byte only: a transcript can hold U+2028, which readline treats as a line end, and can be longer
// than the longest string Node.js can hold.
export function* lines(buffer) {
  let start = 0;
  while (start < buffer.length) {
    const newline = buffer.indexOf(0x0a, start);
    const end = newline === -1 ? buffer.length : newline;
    yield buffer.toString('utf8', start, end);
    start = end + 1;
  }
}

const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// The documented events of `claude --print --output-format stream-json --verbose`: a `tool_use` block in an assistant
// message, then its `tool_result` in a user message. Subagent calls carry `parent_tool_use_id` and look the same.
// `result` is what `--output-format json` would have printed: the CLI's own lines and the last result event, which is
// not always the last event. Every other event is dropped, so a cut run never passes its transcript off as output.
export function readClaudeStream(buffer) {
  const reads = new Map();
  const paths = [];
  const other = [];
  let result = '';
  let events = 0;
  for (const line of lines(buffer)) {
    if (!line.trim()) continue;
    if (!line.trim().startsWith('{')) {
      other.push(line);
      continue;
    }
    const event = parse(line);
    if (!event) continue;
    events += 1;
    if (event.type === 'result') result = line;
    const content = event.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (event.type === 'assistant' && block?.type === 'tool_use' && block.name === 'Read') {
        reads.set(block.id, block.input?.file_path);
      } else if (event.type === 'user' && block?.type === 'tool_result' && reads.has(block.tool_use_id) && !block.is_error) {
        paths.push(reads.get(block.tool_use_id));
      }
    }
  }
  return { paths, available: events > 0, result: [...other, result].filter(Boolean).map((line) => `${line}\n`).join('') };
}

// `opencode export` prints the session with its tool parts. A subagent runs in its own session, named by the metadata of
// the `task` part that started it.
export function readOpencodeExport(session) {
  const paths = [];
  const children = [];
  for (const part of (session.messages ?? []).flatMap((message) => message.parts ?? [])) {
    if (part?.type !== 'tool') continue;
    const { status, input, metadata } = part.state ?? {};
    if (part.tool === 'read' && status === 'completed' && metadata?.display?.type !== 'directory') paths.push(input?.filePath);
    if (part.tool === 'task' && typeof metadata?.sessionId === 'string') children.push(metadata.sessionId);
  }
  return { paths, children };
}

// Resolves symbolic links also when the file is gone by the end of the run.
function realPath(path) {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPath(parent), basename(path));
  }
}

export function repositoryPaths(paths, { root, cwd }) {
  const realRoot = realPath(root);
  const files = new Set();
  for (const path of paths) {
    if (typeof path !== 'string' || !path || path.startsWith('~')) continue;
    const file = relative(realRoot, realPath(resolve(cwd, path)));
    if (!file || isAbsolute(file)) continue;
    const [first] = file.split(sep);
    if (first === '..' || first === '.git') continue;
    files.add(file.split(sep).join('/'));
  }
  return [...files].sort();
}

// The command writes to a file: OpenCode exits without flushing a pipe, which would cut a long export.
function opencodeJson(args, file, deadline) {
  const descriptor = openSync(file, 'w', 0o600);
  try {
    const timeout = Math.max(1, deadline - Date.now());
    const { status } = spawnSync('opencode', args, { stdio: ['ignore', descriptor, 'ignore'], timeout, killSignal: 'SIGKILL' });
    return status === 0 ? parse(readFileSync(file, 'utf8')) : null;
  } finally {
    closeSync(descriptor);
    rmSync(file, { force: true });
  }
}

export function collectOpencode(title, directory) {
  const deadline = Date.now() + EXPORT_BUDGET_MS;
  const file = join(directory, 'session.json');
  const sessions = opencodeJson(['session', 'list', '--format', 'json'], file, deadline);
  const root = Array.isArray(sessions) ? sessions.find((session) => session.title === title) : null;
  const paths = [];
  const usage = [];
  let exported = 0;
  let missing = 0;
  const queue = root ? [root.id] : [];
  const seen = new Set(queue);
  for (const id of queue) {
    const session = opencodeJson(['export', id], file, deadline);
    if (!session) {
      missing += 1;
      continue;
    }
    exported += 1;
    usage.push(opencodeUsage([session]));
    const found = readOpencodeExport(session);
    paths.push(...found.paths);
    for (const child of found.children) {
      if (seen.has(child)) continue;
      seen.add(child);
      queue.push(child);
    }
  }
  return { paths, available: exported > 0, missing, usage };
}

function repositoryRoot(cwd) {
  const { status, stdout } = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
  return status === 0 && stdout.trim() ? stdout.trim() : cwd;
}

export function main([harness, ...args], write = console.log) {
  const outputFile = args.at(-1);
  const cwd = process.cwd();
  try {
    let run;
    if (harness === 'claude') {
      const [streamFile, resultFile] = args;
      run = readClaudeStream(readFileSync(streamFile));
      writeFileSync(resultFile, run.result);
    } else {
      const [title, directory] = args;
      run = collectOpencode(title, directory);
    }
    const files = repositoryPaths(run.paths, { root: repositoryRoot(cwd), cwd });
    mkdirSync(dirname(outputFile), { recursive: true });
    rmSync(outputFile, { force: true });
    writeFileSync(outputFile, `${JSON.stringify({ schema: 1, harness, available: run.available, files })}\n`);
    if (!run.available) write('::warning::The harness reported no tool calls to read, so the opened files are unknown.');
    else write(`Files opened with the read tool: ${files.length}.`);
    if (run.missing) write(`::warning::${run.missing} OpenCode session(s) could not be exported; the files they opened are not listed.`);
    // For run.sh, which completes the file. Numbers with a session left out would be too low.
    else if (process.env.AI_USAGE_FILE && run.usage?.length) writeUsage(process.env.AI_USAGE_FILE, run.usage.reduce(addUsage));
  } catch (error) {
    // The code only: a message can hold a path outside the checkout.
    write(`::warning::The opened files could not be listed (${error.code ?? error.name}).`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
