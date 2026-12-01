import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

let root;
let envFile;

function run(runtimeEnv) {
  return spawnSync('bash', [join(here, 'load-env.sh')], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GITHUB_ENV: envFile, ...(runtimeEnv === undefined ? {} : { RUNTIME_ENV: runtimeEnv }) }
  });
}

// Parses the NAME<<DELIMITER blocks the runner reads from GITHUB_ENV.
function exported() {
  const lines = readFileSync(envFile, 'utf8').split('\n');
  const vars = {};
  for (let i = 0; i < lines.length; i++) {
    const match = /^([A-Z_][A-Z0-9_]*)<<(ghadelimiter_[0-9a-f]{32})$/.exec(lines[i]);
    if (!match) continue;
    const end = lines.indexOf(match[2], i + 1);
    assert.ok(end > i, `no closing delimiter for ${match[1]}`);
    vars[match[1]] = lines.slice(i + 1, end).join('\n');
    i = end;
  }
  return vars;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'runtime-env-'));
  envFile = join(root, 'github-env');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('runtime-env', () => {
  it('does nothing when the secret is absent', () => {
    const result = run(undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /No runtime environment/);
    assert.equal(existsSync(envFile), false);
  });

  it('does nothing when the secret is empty or blank', () => {
    for (const value of ['', '  \n\n', '# only a comment\n']) {
      const result = run(value);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(envFile), false);
    }
  });

  it('exports valid lines and masks every value before exporting', () => {
    const json = '{"client_id":"abc","secret":"s3cr=t"}';
    const result = run(
      `# sandbox\nDIGITALSIGN_CREDENTIALS=${json}\r\n\nAPI_URL="https://sandbox.example.test"\n_QUOTED='a b'\nEMPTY=\nLAST=no-newline`
    );
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.deepEqual(exported(), {
      DIGITALSIGN_CREDENTIALS: json,
      API_URL: 'https://sandbox.example.test',
      _QUOTED: 'a b',
      EMPTY: '',
      LAST: 'no-newline'
    });
    const masks = result.stdout.split('\n').filter((line) => line.startsWith('::add-mask::'));
    assert.deepEqual(masks, [
      `::add-mask::${json}`,
      '::add-mask::https://sandbox.example.test',
      '::add-mask::a b',
      '::add-mask::no-newline'
    ]);
    // Values appear only in the mask commands, which the runner does not print.
    const rest = result.stdout.split('\n').filter((line) => !line.startsWith('::add-mask::')).join('\n');
    assert.doesNotMatch(rest, /s3cr=t|sandbox\.example|no-newline/);
    assert.match(rest, /Loaded runtime variables: DIGITALSIGN_CREDENTIALS API_URL _QUOTED EMPTY LAST/);
  });

  it('rejects invalid names without exporting anything or echoing values', () => {
    const result = run('GOOD=fine\nlower=leak-1\n1BAD=leak-2\nBAD-NAME=leak-3\nno equals leak-4\n export X=leak-5');
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(envFile), false);
    for (const line of [2, 3, 4, 5, 6]) assert.match(result.stdout, new RegExp(`line ${line} `));
    assert.match(result.stdout, /5 invalid line/);
    assert.doesNotMatch(result.stdout + result.stderr, /leak-|fine/);
  });

  it('rejects reserved runner and harness variables', () => {
    const reserved = [
      'GITHUB_TOKEN', 'GITHUB_ENV', 'RUNNER_TEMP', 'ACTIONS_RUNTIME_TOKEN', 'PATH', 'HOME', 'NODE_OPTIONS',
      'ANTHROPIC_API_KEY', 'OPEN_AI_TOKEN', 'OPENAI_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'GH_TOKEN', 'AI_PROMPT',
      'OPENCODE_MODEL', 'JIRA_API_TOKEN', 'SENTRY_AUTH_TOKEN', 'LD_PRELOAD', 'BASH_ENV'
    ];
    for (const name of reserved) {
      const result = run(`ALLOWED=ok\n${name}=leak-value`);
      assert.notEqual(result.status, 0, name);
      assert.match(result.stdout, new RegExp(`line 2 sets the reserved variable ${name}\\.`));
      assert.doesNotMatch(result.stdout + result.stderr, /leak-value/);
      assert.equal(existsSync(envFile), false, name);
    }
  });

  it('accepts names that only resemble reserved ones', () => {
    const result = run('MY_GITHUB_URL=a\nPATHS=b\nHOMEPAGE=c');
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.deepEqual(exported(), { MY_GITHUB_URL: 'a', PATHS: 'b', HOMEPAGE: 'c' });
  });
});
