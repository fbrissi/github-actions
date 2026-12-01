import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

let root;
let home;
let checkout;
let bin;

const write = (path, content, mode) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (mode) chmodSync(path, mode);
};

const agentFile = (mode) => `---\ndescription: Test agent\n${mode ? `mode: ${mode}\n` : ''}---\nBody\n`;

const run = (script, env) => spawnSync('bash', [join(here, script)], {
  cwd: checkout,
  encoding: 'utf8',
  env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, RUNNER_TEMP: root, GITHUB_WORKSPACE: checkout, ...env }
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ai-harness-'));
  home = join(root, 'home');
  checkout = join(root, 'checkout');
  bin = join(root, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(checkout, { recursive: true });
  // Stubs: timeout drops its three options and runs the command; the harnesses print their arguments.
  write(join(bin, 'timeout'), '#!/usr/bin/env bash\nshift 3\nexec "$@"\n', 0o755);
  write(join(bin, 'opencode'), '#!/usr/bin/env bash\nprintf "opencode %s\\n" "$*"\n', 0o755);
  // The claude stub prints a JSON result whose text is its arguments; CLAUDE_STUB picks a failure mode.
  write(join(bin, 'claude'), [
    '#!/usr/bin/env bash',
    'cat >/dev/null',
    'text="claude $* background-disabled=${CLAUDE_CODE_DISABLE_BACKGROUND_TASKS:-}"',
    'json() { node -e \'console.log(JSON.stringify({ type: "result", subtype: process.argv[1], is_error: process.argv[1] !== "success", result: process.argv[2] }))\' "$1" "$2"; }',
    'case "${CLAUDE_STUB:-success}" in',
    '  success) json success "$text" ;;',
    '  error) json error_during_execution partial ;;',
    '  stopped) echo \'Background tasks still running 10m after the last turn (subagent "Implement"); stopping them.\' >&2; json success "I will wait for the subagent." ;;',
    '  crash) echo boom >&2; exit 3 ;;',
    'esac',
    ''
  ].join('\n'), 0o755);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('install-assets.sh', () => {
  it('installs OpenCode agents from opencode-agents-local-dir into ~/.config/opencode/agents', () => {
    const source = join(root, 'opencode-agents');
    write(join(source, 'task-implementer.md'), agentFile('primary'));
    const result = run('install-assets.sh', {
      AI_HARNESS: 'opencode',
      AGENTS: 'task-implementer',
      OPENCODE_AGENTS_LOCAL_DIR: source,
      AGENTS_LOCAL_DIR: join(root, 'claude-agents')
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.ok(existsSync(join(home, '.config/opencode/agents/task-implementer.md')));
    assert.ok(!existsSync(join(home, '.claude/agents')));
  });

  it('installs Claude Code agents from agents-local-dir into ~/.claude/agents', () => {
    const source = join(root, 'claude-agents');
    write(join(source, 'developer.md'), agentFile());
    const result = run('install-assets.sh', { AI_HARNESS: 'claude', AGENTS: 'developer', AGENTS_LOCAL_DIR: source });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.ok(existsSync(join(home, '.claude/agents/developer.md')));
  });

  it('fails when the checkout defines an OpenCode agent with the same name', () => {
    const source = join(root, 'opencode-agents');
    write(join(source, 'developer.md'), agentFile('subagent'));
    write(join(checkout, '.opencode/agent/developer.md'), agentFile('subagent'));
    const result = run('install-assets.sh', { AI_HARNESS: 'opencode', AGENTS: 'developer', OPENCODE_AGENTS_LOCAL_DIR: source });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /\.opencode\/agent\/developer\.md, which would override/);
  });

  it('rejects an absolute opencode-agents-path', () => {
    const result = run('install-assets.sh', { AI_HARNESS: 'opencode', AGENTS: 'developer', OPENCODE_AGENTS_PATH: '/etc' });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /opencode-agents-path must be a relative path/);
  });
});

// The inline run script of an action.yml step, found by its `- name:` line.
const stepScript = (name) => {
  const lines = readFileSync(join(here, 'action.yml'), 'utf8').split('\n');
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.ok(start >= 0, `step '${name}' not found`);
  const runLine = lines.findIndex((line, index) => index > start && line.trim() === 'run: |');
  const indent = lines[runLine + 1].match(/^ */)[0];
  const body = [];
  for (const line of lines.slice(runLine + 1)) {
    if (line.trim() && !line.startsWith(indent)) break;
    body.push(line.slice(indent.length));
  }
  return body.join('\n');
};

describe('Install Claude Code step', () => {
  it('installs into a job-local prefix and adds it to GITHUB_PATH when the global npm prefix is not writable', () => {
    // The npm stub fails like a non-root runner on a global install without --prefix, and with --prefix writes a
    // claude stub to <prefix>/bin.
    write(join(bin, 'npm'), [
      '#!/usr/bin/env bash',
      'echo "npm $*" >> "$RUNNER_TEMP/npm.log"',
      'prefix=""',
      'while [ $# -gt 0 ]; do [ "$1" = --prefix ] && prefix="$2"; shift; done',
      'if [ -z "$prefix" ]; then echo "npm error EACCES: permission denied, mkdir \'/usr/local/lib/node_modules\'" >&2; exit 243; fi',
      'mkdir -p "$prefix/bin"',
      'printf \'#!/usr/bin/env bash\\necho "local claude"\\n\' > "$prefix/bin/claude"',
      'chmod +x "$prefix/bin/claude"',
      ''
    ].join('\n'), 0o755);
    const githubPath = join(root, 'github-path');
    const result = spawnSync('bash', ['-c', stepScript('Install Claude Code')], {
      cwd: checkout,
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, RUNNER_TEMP: root, GITHUB_PATH: githubPath, CLAUDE_CODE_VERSION: '9.9.9' }
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout, 'local claude\n');
    assert.match(readFileSync(join(root, 'npm.log'), 'utf8'), new RegExp(`^npm install --global --prefix ${root}/claude-code .*@anthropic-ai/claude-code@9\\.9\\.9$`, 'm'));
    assert.equal(readFileSync(githubPath, 'utf8'), `${root}/claude-code/bin\n`);
  });
});

describe('run.sh', () => {
  const output = () => join(root, 'out.txt');
  const base = (harness, extra = {}) => ({ AI_HARNESS: harness, AI_PROMPT: 'do it', AI_OUTPUT_FILE: output(), ...extra });

  it('runs OpenCode with --agent when the agent is installed and primary', () => {
    write(join(home, '.config/opencode/agents/task-implementer.md'), agentFile('primary'));
    const result = run('run.sh', base('opencode', { AI_AGENT: 'task-implementer', OPENCODE_MODEL: 'openai/gpt-5' }));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(readFileSync(output(), 'utf8'), /^opencode run --thinking --dangerously-skip-permissions --model=openai\/gpt-5 --agent=task-implementer do it$/m);
  });

  it('runs OpenCode without --agent when no agent is set', () => {
    const result = run('run.sh', base('opencode'));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(readFileSync(output(), 'utf8'), /--agent/);
  });

  it('fails when the OpenCode agent is not installed', () => {
    const result = run('run.sh', base('opencode', { AI_AGENT: 'task-implementer' }));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /not installed in ~\/\.config\/opencode\/agents/);
  });

  it('fails when the OpenCode agent is a subagent', () => {
    write(join(home, '.config/opencode/agents/developer.md'), agentFile('subagent'));
    const result = run('run.sh', base('opencode', { AI_AGENT: 'developer' }));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /mode 'subagent'/);
  });

  it('fails when the checkout overrides the OpenCode agent', () => {
    write(join(home, '.config/opencode/agents/task-implementer.md'), agentFile('primary'));
    write(join(checkout, '.opencode/agents/task-implementer.md'), agentFile('primary'));
    const result = run('run.sh', base('opencode', { AI_AGENT: 'task-implementer' }));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /which would override the installed agent 'task-implementer'/);
  });

  it('runs Claude Code with --agent', () => {
    write(join(home, '.claude/agents/task-implementer.md'), agentFile());
    const result = run('run.sh', base('claude', { AI_AGENT: 'task-implementer', ANTHROPIC_API_KEY: 'test' }));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(readFileSync(output(), 'utf8'), /--agent task-implementer/);
  });

  it('runs Claude Code with background tasks disabled, Monitor removed, and the result text as output', () => {
    const result = run('run.sh', base('claude', { ANTHROPIC_API_KEY: 'test' }));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const text = readFileSync(output(), 'utf8');
    assert.match(text, /^claude --print --output-format json --dangerously-skip-permissions --strict-mcp-config --disallowedTools Monitor background-disabled=1\n$/);
    assert.match(result.stdout, /^claude --print/m);
  });

  it('fails when Claude Code stopped unfinished background work, even after a success result', () => {
    const result = run('run.sh', base('claude', { ANTHROPIC_API_KEY: 'test', CLAUDE_STUB: 'stopped' }));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /::error::Claude Code stopped unfinished background work/);
    assert.equal(readFileSync(output(), 'utf8'), 'I will wait for the subagent.\n');
  });

  it('fails when the Claude Code result is not a success', () => {
    const result = run('run.sh', base('claude', { ANTHROPIC_API_KEY: 'test', CLAUDE_STUB: 'error' }));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /::error::Claude Code ended with error_during_execution \(is_error\)/);
  });

  it('fails when Claude Code exits non-zero without a result', () => {
    const result = run('run.sh', base('claude', { ANTHROPIC_API_KEY: 'test', CLAUDE_STUB: 'crash' }));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /::error::Claude Code exited with status 3/);
    assert.match(result.stdout, /::error::Claude Code printed no JSON result/);
    assert.match(result.stderr, /boom/);
  });

  it('appends per-run instructions to the prompt, also with an OpenCode command', () => {
    const result = run('run.sh', base('opencode', { OPENCODE_COMMAND: 'pr/review', AI_PROMPT: '12', AI_INSTRUCTIONS: 'Focus on security.' }));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(readFileSync(output(), 'utf8'), /--command=pr\/review 12\n\nAdditional instructions for this run:\nFocus on security\.$/m);
  });

  it('rejects an invalid agent name', () => {
    const result = run('run.sh', base('opencode', { AI_AGENT: '../evil' }));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Invalid agent name/);
  });
});
