import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { MUTATIONS, canonicalMutation } from '../ai-publish/main.mjs';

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
    // Each run logs the credentials it can see; CLAUDE_STUB_OAUTH and CLAUDE_STUB_API pick the mode per credential.
    'echo "api=${ANTHROPIC_API_KEY:+set} oauth=${CLAUDE_CODE_OAUTH_TOKEN:+set}" >> "$RUNNER_TEMP/claude-auth.log"',
    'if [ -n "${ANTHROPIC_API_KEY:-}" ]; then CLAUDE_STUB="${CLAUDE_STUB_API:-${CLAUDE_STUB:-success}}"; else CLAUDE_STUB="${CLAUDE_STUB_OAUTH:-${CLAUDE_STUB:-success}}"; fi',
    'json() { node -e \'console.log(JSON.stringify({ type: "result", subtype: process.argv[1], is_error: process.argv[1] !== "success", result: process.argv[2] }))\' "$1" "$2"; }',
    'case "${CLAUDE_STUB:-success}" in',
    '  success) json success "$text" ;;',
    '  error) json error_during_execution partial ;;',
    '  stopped) echo \'Background tasks still running 10m after the last turn (subagent "Implement"); stopping them.\' >&2; json success "I will wait for the subagent." ;;',
    '  crash) echo boom >&2; exit 3 ;;',
    '  plan-limit) json success "You\'ve hit your session limit · resets 3:45pm" | node -e \'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);r.is_error=true;console.log(JSON.stringify(r))})\'; exit 1 ;;',
    '  throttled) echo "API Error: Server is temporarily limiting requests (not your usage limit)" >&2; json error_during_execution "API Error: Server is temporarily limiting requests (not your usage limit) · You\'ve hit your session limit" ; exit 1 ;;',
    '  timeout) echo "You\'ve hit your session limit" >&2; exit 124 ;;',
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

  it('leaves out the configuration of the checkout with project-settings false only', () => {
    const show = { OPENCODE_DISABLE_PROJECT_CONFIG: '', OPENCODE_DISABLE_EXTERNAL_SKILLS: '' };
    write(join(bin, 'opencode'), '#!/usr/bin/env bash\necho "config=$OPENCODE_DISABLE_PROJECT_CONFIG skills=$OPENCODE_DISABLE_EXTERNAL_SKILLS"\n', 0o755);
    for (const [setting, flag, disabled] of [['false', true, 'config=1 skills=1'], ['true', false, 'config= skills=']]) {
      run('run.sh', base('claude', { ANTHROPIC_API_KEY: 'test', AI_PROJECT_SETTINGS: setting }));
      assert.equal(readFileSync(output(), 'utf8').includes('--setting-sources user'), flag);
      run('run.sh', base('opencode', { ...show, AI_PROJECT_SETTINGS: setting }));
      assert.equal(readFileSync(output(), 'utf8').trim(), disabled);
    }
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

  it('classifies a failed run in the failure output, and writes none after a success', () => {
    const failure = (harness, extra) => {
      const file = join(root, 'github-output');
      rmSync(file, { force: true });
      run('run.sh', base(harness, { GITHUB_OUTPUT: file, ...extra }));
      return existsSync(file) ? readFileSync(file, 'utf8') : '';
    };
    const claude = (mode) => failure('claude', { ANTHROPIC_API_KEY: 'test', CLAUDE_STUB: mode });
    assert.equal(claude('success'), '');
    assert.equal(claude('timeout'), 'failure=timeout\n');
    assert.equal(claude('plan-limit'), 'failure=plan-limit\n');
    assert.equal(claude('error'), 'failure=error\n');
    assert.equal(claude('stopped'), 'failure=error\n');
    assert.equal(failure('opencode', {}), '');
    // The date stub moves the clock by `took` seconds between the start and the end of the run.
    for (const [status, took, reason] of [[124, 0, 'timeout'], [137, 90, 'timeout'], [137, 59, 'error'], [3, 90, 'error']]) {
      const clock = join(root, 'clock');
      rmSync(clock, { force: true });
      write(join(bin, 'date'), `#!/usr/bin/env bash\nif [ -e "${clock}" ]; then echo ${1000 + took}; else touch "${clock}"; echo 1000; fi\n`, 0o755);
      write(join(bin, 'opencode'), `#!/usr/bin/env bash\nexit ${status}\n`, 0o755);
      assert.equal(failure('opencode', { AI_TIMEOUT_MINUTES: '1' }), `failure=${reason}\n`, `${status} after ${took} s`);
      rmSync(clock);
      write(join(bin, 'claude'), `#!/usr/bin/env bash\ncat >/dev/null\nexit ${status}\n`, 0o755);
      assert.equal(failure('claude', { ANTHROPIC_API_KEY: 'test', AI_TIMEOUT_MINUTES: '1' }), `failure=${reason}\n`, `claude ${status} after ${took} s`);
    }
    const result = run('run.sh', base('opencode'));
    assert.equal(result.status, 3, 'keeps the exit status without GITHUB_OUTPUT');
  });

  it('rejects an invalid agent name', () => {
    const result = run('run.sh', base('opencode', { AI_AGENT: '../evil' }));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Invalid agent name/);
  });

  // The agent could otherwise mint a GitHub OIDC token and assume the job's AWS role.
  it('runs the harness without the OIDC token request variables', () => {
    write(join(bin, 'opencode'), '#!/usr/bin/env bash\necho "oidc=[${ACTIONS_ID_TOKEN_REQUEST_URL:-}${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}]"\n', 0o755);
    const result = run('run.sh', base('opencode', { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'secret' }));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(readFileSync(output(), 'utf8'), /^oidc=\[\]$/m);
  });

  it('with an outbox, tells the agent GitHub is read-only and queues its requests with ai-outbox', () => {
    const outbox = join(root, 'outbox');
    write(join(bin, 'opencode'), [
      '#!/usr/bin/env bash',
      'printf "%s\\n" "${@: -1}"',
      'printf \'{"body":"done"}\' | ai-outbox post /repos/octo/app/issues/12/comments -',
      'ai-outbox GET repos/octo/app/issues/12 || echo refused-get',
      'printf \'[1]\' | ai-outbox POST repos/octo/app/issues/12/comments - || echo refused-array',
      'ai-outbox POST graphql /dev/null || echo refused-graphql',
      'ai-outbox resolve-thread PRRT_1',
      'printf \'say "hi"\\n\' | ai-outbox reply-thread PRRT_2 -',
      ''
    ].join('\n'), 0o755);
    const result = run('run.sh', base('opencode', { AI_OUTBOX_DIR: outbox, GH_REPO: 'octo/app' }));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const text = readFileSync(output(), 'utf8');
    assert.match(text, /^do it\n\nGitHub is read-only in this run/m);
    assert.match(text, /ai-outbox POST repos\/octo\/app\/pulls\/12\/reviews review\.json/);
    assert.match(text, /refused-get/);
    assert.match(text, /refused-array/);
    assert.deepEqual(JSON.parse(readFileSync(join(outbox, '0001.json'), 'utf8')), { method: 'POST', path: 'repos/octo/app/issues/12/comments', body: { body: 'done' } });
    assert.match(text, /refused-graphql/);
    assert.match(text, /ai-outbox resolve-thread <thread node id>/);
    // The GraphQL requests are the canonical documents ai-publish accepts, byte for byte.
    const resolve = JSON.parse(readFileSync(join(outbox, '0002.json'), 'utf8'));
    const reply = JSON.parse(readFileSync(join(outbox, '0003.json'), 'utf8'));
    assert.deepEqual(canonicalMutation(resolve.body).threads, ['PRRT_1']);
    assert.equal(resolve.body.query, MUTATIONS.resolveReviewThread.query);
    assert.deepEqual(reply.body.variables, { threadId: 'PRRT_2', body: 'say "hi"' });
    assert.equal(canonicalMutation(reply.body).name, 'addPullRequestReviewThreadReply');
    assert.ok(!existsSync(join(outbox, '0004.json')));
  });
});

describe('Export OpenCode session step', () => {
  it('runs only when export-session is true, so the transcript never reaches a public log by default', () => {
    const text = readFileSync(join(here, 'action.yml'), 'utf8');
    assert.match(text, /\n {2}export-session:\n(?: {4}.*\n)*? {4}default: "false"\n/);
    assert.match(text, /- name: Export OpenCode session\n {6}if: \$\{\{ [^\n]*inputs\.export-session == 'true' \}\}\n/);
  });
});

describe('run.sh credentials', () => {
  const output = () => join(root, 'out.txt');
  const summary = () => join(root, 'summary.md');
  const both = (extra = {}) => ({
    AI_HARNESS: 'claude', AI_PROMPT: 'do it', AI_OUTPUT_FILE: output(), GITHUB_STEP_SUMMARY: summary(), GITHUB_JOB: 'fix',
    ANTHROPIC_API_KEY: 'api-secret-value', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-secret-value', ...extra
  });
  const auth = () => readFileSync(join(root, 'claude-auth.log'), 'utf8');

  it('runs with the plan only when both credentials are set and the plan run succeeds', () => {
    const result = run('run.sh', both());
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(auth(), 'api= oauth=set\n');
    assert.match(readFileSync(summary(), 'utf8'), /^\| 1 \| `CLAUDE_CODE_OAUTH_TOKEN` \| success \|$/m);
  });

  it('falls back to the API key only when the plan usage limit is reached', () => {
    const result = run('run.sh', both({ CLAUDE_STUB_OAUTH: 'plan-limit' }));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(auth(), 'api= oauth=set\napi=set oauth=\n');
    assert.match(result.stdout, /::warning::The claude\.ai plan usage limit was reached; running the same prompt again with ANTHROPIC_API_KEY/);
    assert.doesNotMatch(result.stdout, /::error::/);
    const text = readFileSync(summary(), 'utf8');
    assert.match(text, /^\| 1 \| `CLAUDE_CODE_OAUTH_TOKEN` \| plan usage limit reached, fell back \|$/m);
    assert.match(text, /^\| 2 \| `ANTHROPIC_API_KEY` \| success \|$/m);
    assert.match(readFileSync(output(), 'utf8'), /^claude --print/);
    assert.doesNotMatch(result.stdout + result.stderr + text, /secret-value/);
  });

  it('never falls back on other failures: errors, throttling, crashes, or the harness timeout', () => {
    for (const mode of ['error', 'throttled', 'crash', 'timeout']) {
      rmSync(join(root, 'claude-auth.log'), { force: true });
      const result = run('run.sh', both({ CLAUDE_STUB_OAUTH: mode }));
      assert.equal(result.status, 1, `${mode}: ${result.stdout}${result.stderr}`);
      assert.equal(auth(), 'api= oauth=set\n', mode);
      assert.match(readFileSync(summary(), 'utf8'), /\| 1 \| `CLAUDE_CODE_OAUTH_TOKEN` \| failed \|/);
    }
  });

  it('fails without fallback when credential-fallback is false', () => {
    const result = run('run.sh', both({ CLAUDE_STUB_OAUTH: 'plan-limit', AI_CREDENTIAL_FALLBACK: 'false' }));
    assert.equal(result.status, 1);
    assert.equal(auth(), 'api= oauth=set\n');
    assert.match(readFileSync(summary(), 'utf8'), /plan usage limit reached, no fallback/);
  });

  it('uses the API key directly when there is no OAuth token, even with fallback off', () => {
    const result = run('run.sh', both({ CLAUDE_CODE_OAUTH_TOKEN: '', AI_CREDENTIAL_FALLBACK: 'false' }));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(auth(), 'api=set oauth=\n');
    assert.match(readFileSync(summary(), 'utf8'), /^\| 1 \| `ANTHROPIC_API_KEY` \| success \|$/m);
  });
});

describe('run.sh opened files', () => {
  const output = () => join(root, 'out.txt');
  const opened = () => join(root, 'opened.json');
  const list = () => JSON.parse(readFileSync(opened(), 'utf8'));
  const temporary = () => readdirSync(root).filter((name) => /^(claude-std|claude-stream|opencode-export)/.test(name));
  const claude = (extra = {}) => ({
    AI_HARNESS: 'claude', AI_PROMPT: 'do it', AI_OUTPUT_FILE: output(), AI_OPENED_FILES_FILE: opened(), CLAUDE_CODE_OAUTH_TOKEN: 'oauth', ...extra
  });

  // Streams one read per credential, then what the previous stub prints, so every failure mode also runs as a stream.
  beforeEach(() => {
    const stub = readFileSync(join(bin, 'claude'), 'utf8');
    write(join(bin, 'claude-json'), stub, 0o755);
    write(join(bin, 'claude'), [
      '#!/usr/bin/env bash',
      'file=plan.js; [ -z "${ANTHROPIC_API_KEY:-}" ] || file=api.js',
      'case "$*" in *"--output-format stream-json --verbose"*)',
      '  printf \'{"type":"assistant","message":{"content":[{"type":"tool_use","id":"1","name":"Read","input":{"file_path":"%s"}}]}}\\n\' "$PWD/$file"',
      '  echo \'{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"1","content":"TRANSCRIPT You\\u0027ve hit your session limit"}]}}\' ;;',
      'esac',
      'claude-json "$@"',
      ''
    ].join('\n'), 0o755);
  });

  it('lists what Claude Code read, with the same output text and no transcript left behind', () => {
    const result = run('run.sh', claude());
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(list(), { schema: 1, harness: 'claude', available: true, files: ['plan.js'] });
    assert.match(readFileSync(output(), 'utf8'), /^claude --print --output-format stream-json --verbose --dangerously-skip-permissions .*\n$/);
    assert.doesNotMatch(result.stdout + result.stderr + readFileSync(output(), 'utf8'), /TRANSCRIPT/);
    assert.deepEqual(temporary(), []);
  });

  it('falls back on the plan limit and lists the files of the attempt that answered', () => {
    const result = run('run.sh', claude({ ANTHROPIC_API_KEY: 'api', CLAUDE_STUB_OAUTH: 'plan-limit' }));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /::warning::The claude\.ai plan usage limit was reached/);
    assert.deepEqual(list().files, ['api.js']);
  });

  it('keeps every failure, never falls back on a quoted limit, and never prints the transcript', () => {
    for (const mode of ['error', 'throttled', 'crash', 'timeout', 'stopped']) {
      rmSync(join(root, 'claude-auth.log'), { force: true });
      const result = run('run.sh', claude({ ANTHROPIC_API_KEY: 'api', CLAUDE_STUB_OAUTH: mode }));
      assert.equal(result.status, 1, `${mode}: ${result.stdout}${result.stderr}`);
      assert.equal(readFileSync(join(root, 'claude-auth.log'), 'utf8'), 'api= oauth=set\n', mode);
      assert.doesNotMatch(result.stdout + result.stderr + readFileSync(output(), 'utf8'), /TRANSCRIPT/, mode);
      assert.deepEqual(list().files, ['plan.js'], mode);
      assert.deepEqual(temporary(), [], mode);
    }
  });

  const opencodeStub = (runStatus = 0) => write(join(bin, 'opencode'), [
    '#!/usr/bin/env bash',
    'case "$1" in',
    `  run) for a in "$@"; do case "$a" in --title=*) echo "\${a#--title=}" > "$RUNNER_TEMP/title" ;; esac; done; echo answer; exit ${runStatus} ;;`,
    '  session) printf \'[{"id":"ses_other","title":"other"},{"id":"ses_root","title":"%s"}]\' "$(cat "$RUNNER_TEMP/title")" ;;',
    '  export)',
    '    case "$2" in',
    '      ses_root) printf \'{"messages":[{"parts":[{"type":"tool","tool":"read","state":{"status":"completed","input":{"filePath":"%s/a.js"}}},{"type":"tool","tool":"task","state":{"status":"completed","metadata":{"sessionId":"ses_child"}}},{"type":"tool","tool":"task","state":{"status":"error","metadata":{"sessionId":"ses_lost"}}}]}]}\' "$PWD" ;;',
    '      ses_child) echo \'{"messages":[{"parts":[{"type":"tool","tool":"read","state":{"status":"completed","input":{"filePath":"b.js"}}},{"type":"tool","tool":"task","state":{"status":"completed","metadata":{"sessionId":"ses_root"}}}]}]}\' ;;',
    '      *) exit 1 ;;',
    '    esac ;;',
    'esac',
    ''
  ].join('\n'), 0o755);
  const opencode = () => ({ AI_HARNESS: 'opencode', AI_PROMPT: 'do it', AI_OUTPUT_FILE: output(), AI_OPENED_FILES_FILE: opened() });

  it('lists what OpenCode read in its session and its subagent sessions', () => {
    opencodeStub();
    const result = run('run.sh', opencode());
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(readFileSync(output(), 'utf8'), 'answer\n');
    assert.deepEqual(list(), { schema: 1, harness: 'opencode', available: true, files: ['a.js', 'b.js'] });
    assert.match(result.stdout, /::warning::1 OpenCode session\(s\) could not be exported/);
    assert.deepEqual(temporary(), []);
  });

  it('keeps the OpenCode exit status', () => {
    opencodeStub(124);
    const result = run('run.sh', opencode());
    assert.equal(result.status, 124);
    assert.deepEqual(list().files, ['a.js', 'b.js']);
  });

  it('reports the list as unavailable, never as empty coverage, when the session cannot be found', () => {
    write(opened(), 'stale');
    const result = run('run.sh', opencode());
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(list(), { schema: 1, harness: 'opencode', available: false, files: [] });
    assert.match(result.stdout, /::warning::The harness reported no tool calls/);
  });

  it('is off by default in the action', () => {
    const resolve = (OPENED_FILES) => {
      const githubOutput = join(root, 'github-output');
      rmSync(githubOutput, { force: true });
      const result = spawnSync('bash', ['-c', stepScript('Resolve harness')], {
        encoding: 'utf8', env: { PATH: process.env.PATH, RUNNER_TEMP: '/tmp/r', GITHUB_OUTPUT: githubOutput, OPENED_FILES }
      });
      return { result, text: existsSync(githubOutput) ? readFileSync(githubOutput, 'utf8') : '' };
    };
    assert.match(readFileSync(join(here, 'action.yml'), 'utf8'), /\n {2}opened-files:\n(?: {4}.*\n)*? {4}default: "false"\n/);
    assert.match(resolve('false').text, /^opened-files-file=$/m);
    assert.match(resolve('true').text, /^opened-files-file=\/tmp\/r\/ai-harness-output\.opened-files\.json$/m);
    assert.equal(resolve('yes').result.status, 1);
  });
});

describe('install-rtk.sh', () => {
  const githubPath = () => join(root, 'github-path');
  const githubOutput = () => join(root, 'github-output');
  const rtkDir = () => join(root, 'rtk');
  // A release archive whose rtk stub logs its arguments; RTK_STUB_INIT=fail makes `rtk init` fail.
  const archive = (content = '#!/usr/bin/env bash\necho "rtk $*" >> "$RUNNER_TEMP/rtk.log"\n[ "$1" = init ] && [ "${RTK_STUB_INIT:-}" = fail ] && exit 2\nexit 0\n') => {
    const staging = join(root, 'archive');
    write(join(staging, 'rtk'), content, 0o755);
    write(join(staging, 'LICENSE'), 'Apache-2.0\n');
    const file = join(root, 'rtk.tar.gz');
    assert.equal(spawnSync('tar', ['-czf', file, '-C', staging, 'rtk', 'LICENSE']).status, 0);
    return file;
  };
  const sha256 = (file) => spawnSync('sha256sum', [file], { encoding: 'utf8' }).stdout.split(' ')[0];
  const install = (extra = {}) => {
    const file = archive();
    // The curl stub logs the URL and copies the archive to --output.
    write(join(bin, 'curl'), `#!/usr/bin/env bash\nout=""\nwhile [ $# -gt 0 ]; do case "$1" in --output) out="$2"; shift ;; https://*) echo "$1" > "$RUNNER_TEMP/curl.url" ;; esac; shift; done\ncp "${file}" "$out"\n`, 0o755);
    write(join(bin, 'uname'), `#!/usr/bin/env bash\n[ "$1" = -s ] && echo Linux || echo "\${UNAME_M:-x86_64}"\n`, 0o755);
    return run('install-rtk.sh', {
      AI_HARNESS: 'claude',
      RTK_VERSION: '1.3.0',
      RTK_DIR: rtkDir(),
      RTK_SHA256_X86_64: sha256(file),
      RTK_SHA256_AARCH64: sha256(file),
      GITHUB_PATH: githubPath(),
      GITHUB_OUTPUT: githubOutput(),
      ...extra
    });
  };
  const log = () => readFileSync(join(root, 'rtk.log'), 'utf8');

  it('installs the verified Apache-2.0 build and registers the hook without prompting', () => {
    const result = install();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(readFileSync(join(root, 'curl.url'), 'utf8'), 'https://github.com/rtk-ai/rtk/releases/download/v1.3.0/rtk-oss-x86_64-unknown-linux-musl.tar.gz\n');
    assert.match(log(), /^rtk init --global --auto-patch --no-trust-filters$/m);
    assert.equal(readFileSync(githubPath(), 'utf8'), `${rtkDir()}/bin\n`);
    assert.equal(readFileSync(githubOutput(), 'utf8'), 'enabled=true\n');
    assert.ok(!existsSync(join(rtkDir(), 'LICENSE')) && !existsSync(join(rtkDir(), 'rtk-oss-x86_64-unknown-linux-musl.tar.gz')));
  });

  it('adds the OpenCode plugin for the opencode harness and picks the aarch64 build', () => {
    const result = install({ AI_HARNESS: 'opencode', UNAME_M: 'aarch64' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(readFileSync(join(root, 'curl.url'), 'utf8'), /rtk-oss-aarch64-unknown-linux-musl\.tar\.gz$/m);
    assert.match(log(), /^rtk init --global --auto-patch --no-trust-filters --opencode$/m);
  });

  it('fails when the archive does not match the pinned SHA-256', () => {
    const result = install({ RTK_SHA256_X86_64: '0'.repeat(64) });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /::error::The rtk 1\.3\.0 archive does not match its pinned SHA-256/);
    assert.ok(!existsSync(githubPath()));
    assert.ok(!existsSync(join(rtkDir(), 'bin/rtk')));
  });

  it('warns and runs without rtk when rtk init fails or the platform has no build', () => {
    let result = install({ RTK_STUB_INIT: 'fail' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /::warning::rtk is not installed, the harness runs without it: 'rtk init/);
    assert.equal(readFileSync(githubOutput(), 'utf8'), 'enabled=false\n');
    assert.ok(!existsSync(githubPath()));

    rmSync(githubOutput());
    result = install({ UNAME_M: 'riscv64' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /no pinned rtk build for Linux-riscv64/);
    assert.equal(readFileSync(githubOutput(), 'utf8'), 'enabled=false\n');
  });
});

describe('rtk-report.sh', () => {
  const rtkDir = () => join(root, 'rtk');
  const gain = { summary: { total_commands: 4, total_input: 1000, total_output: 250, total_saved: 750, avg_savings_pct: 75 }, daily: [] };
  const report = (rtkScript) => {
    write(join(rtkDir(), 'bin/rtk'), rtkScript, 0o755);
    write(join(rtkDir(), 'history.db'), 'db');
    write(join(rtkDir(), 'recall.db'), 'raw output');
    return run('rtk-report.sh', { RTK_DIR: rtkDir(), GITHUB_OUTPUT: join(root, 'github-output'), GITHUB_STEP_SUMMARY: join(root, 'summary.md'), GITHUB_JOB: 'implement' });
  };

  it('writes the savings to the job summary and removes the databases', () => {
    const result = report(`#!/usr/bin/env bash\n[ "$*" = "gain --all --format json" ] && [ "$RTK_DB_PATH" = "${rtkDir()}/history.db" ] && echo '${JSON.stringify(gain)}'\n`);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const summary = readFileSync(join(root, 'summary.md'), 'utf8');
    assert.match(summary, /^### rtk token savings \(implement\)$/m);
    assert.match(summary, /^\| 4 \| 1000 \| 250 \| 750 \| 75\.0% \|$/m);
    assert.equal(readFileSync(join(root, 'github-output'), 'utf8'), `gain-file=${rtkDir()}/gain.json\n`);
    assert.deepEqual(JSON.parse(readFileSync(join(rtkDir(), 'gain.json'), 'utf8')), gain);
    assert.ok(!existsSync(join(rtkDir(), 'history.db')) && !existsSync(join(rtkDir(), 'recall.db')));
  });

  it('only warns when rtk gain fails, and still removes the databases', () => {
    const result = report('#!/usr/bin/env bash\nexit 1\n');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /::warning::rtk gain failed/);
    assert.ok(!existsSync(join(rtkDir(), 'gain.json')) && !existsSync(join(rtkDir(), 'recall.db')));
  });
});
