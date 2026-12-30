import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { lines, main, readClaudeStream, readOpencodeExport, repositoryPaths } from './opened-files.mjs';

const stream = (...events) => Buffer.from(events.map((event) => `${typeof event === 'string' ? event : JSON.stringify(event)}\n`).join(''));
const use = (id, name, input, parent = null) => ({ type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'tool_use', id, name, input }] } });
const answer = (id, extra = {}, parent = null) => ({ type: 'user', parent_tool_use_id: parent, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'file body', ...extra }] } });
const result = { type: 'result', subtype: 'success', is_error: false, result: 'done' };

describe('readClaudeStream', () => {
  it('lists the reads that returned, of the main agent and of subagents', () => {
    const { paths, available } = readClaudeStream(stream(
      { type: 'system', subtype: 'init' },
      use('1', 'Read', { file_path: '/r/a.js' }), answer('1'),
      use('2', 'Read', { file_path: '/r/missing.js' }), answer('2', { is_error: true }),
      use('3', 'Bash', { command: 'cat secret.js' }), answer('3'),
      use('4', 'Agent', { prompt: 'x' }), use('5', 'Read', { file_path: '/r/b.js' }, '4'), answer('5', {}, '4'), answer('4'),
      use('6', 'Read', { file_path: '/r/cut.js' })
    ));
    assert.deepEqual(paths, ['/r/a.js', '/r/b.js']);
    assert.equal(available, true);
  });

  it('keeps only the CLI lines and the last result event, which other events can follow', () => {
    const run = readClaudeStream(stream('a warning', use('1', 'Read', { file_path: '/r/a.js' }), { ...result, result: 'first' }, result, { type: 'system', subtype: 'task_summary' }));
    assert.equal(run.result, `a warning\n${JSON.stringify(result)}\n`);
  });

  it('never returns transcript text as output when the run was cut before its result', () => {
    const run = readClaudeStream(stream(use('1', 'Read', { file_path: '/r/a.js' }), answer('1'), '{"type":"assistant","message":{"content":"secr'));
    assert.equal(run.result, '');
    assert.deepEqual(run.paths, ['/r/a.js']);
  });

  it('reports an empty stream as unavailable, not as nothing read', () => {
    assert.equal(readClaudeStream(Buffer.from('')).available, false);
    assert.equal(readClaudeStream(stream('boom')).available, false);
  });

  it('splits lines on the newline byte only', () => {
    const text = JSON.stringify({ ...result, result: 'one\u2028two' });
    assert.deepEqual([...lines(Buffer.from(`${text}\nlast`))], [text, 'last']);
  });
});

describe('readOpencodeExport', () => {
  it('lists completed file reads and the sessions of subagents', () => {
    const tool = (name, state) => ({ type: 'tool', tool: name, state });
    const { paths, children } = readOpencodeExport({ messages: [{ parts: [{ type: 'text', text: 'hi' }] }, { parts: [
      tool('read', { status: 'completed', input: { filePath: '/r/a.js' }, metadata: { display: { type: 'file' } } }),
      tool('read', { status: 'completed', input: { filePath: '/r/image.png' }, metadata: {} }),
      tool('read', { status: 'completed', input: { filePath: '/r/dir' }, metadata: { display: { type: 'directory' } } }),
      tool('read', { status: 'error', input: { filePath: '/r/missing.js' } }),
      tool('bash', { status: 'completed', input: { command: 'cat b.js' } }),
      tool('task', { status: 'completed', input: {}, metadata: { sessionId: 'ses_child' } })
    ] }] });
    assert.deepEqual(paths, ['/r/a.js', '/r/image.png']);
    assert.deepEqual(children, ['ses_child']);
  });
});

describe('repository paths and output', () => {
  let dir;
  let root;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'opened-files-'));
    root = join(dir, 'repo');
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(dir, 'repo-other'));
    writeFileSync(join(root, 'src/a.js'), '');
    writeFileSync(join(dir, 'outside.txt'), '');
    symlinkSync(join(dir, 'outside.txt'), join(root, 'escape.txt'));
    symlinkSync('src/a.js', join(root, 'link.js'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('returns sorted, unique, repository-relative paths and drops everything outside the checkout', () => {
    const paths = [
      join(root, 'src/a.js'), 'src/a.js', join(root, 'link.js'), join(root, 'src/deleted.js'), join(root, '..foo'),
      join(root, 'escape.txt'), join(dir, 'outside.txt'), join(dir, 'repo-other/x'), '../outside.txt', '/etc/hosts', '~/.netrc',
      join(root, '.git/config'), root, '', undefined, 7
    ];
    assert.deepEqual(repositoryPaths(paths, { root, cwd: root }), ['..foo', 'src/a.js', 'src/deleted.js']);
  });

  it('only warns, without a path, when the stream cannot be read', () => {
    const logs = [];
    main(['claude', join(dir, 'missing'), join(dir, 'result'), join(dir, 'out.json')], (line) => logs.push(line));
    assert.deepEqual(logs, ['::warning::The opened files could not be listed (ENOENT).']);
  });

  it('still leaves the run result when the list cannot be written', () => {
    const logs = [];
    writeFileSync(join(dir, 'stream'), stream(result));
    main(['claude', join(dir, 'stream'), join(dir, 'result'), join(dir, 'outside.txt/out.json')], (line) => logs.push(line));
    assert.match(logs[0], /^::warning::/);
    assert.equal(readFileSync(join(dir, 'result'), 'utf8'), `${JSON.stringify(result)}\n`);
  });
});
