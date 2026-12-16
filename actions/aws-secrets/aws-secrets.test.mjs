import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

// Runs aws-secrets.sh against a fake `aws` on PATH that logs its arguments and prints FAKE_SECRET, so the tests check
// what the script exports, masks, prints, and refuses without any AWS access.
const HERE = dirname(fileURLToPath(import.meta.url));

const FAKE_AWS = `#!/usr/bin/env bash
echo "aws $*" >>"$FAKE_LOG"
if [ -n "\${FAKE_AWS_EXIT:-}" ]; then echo "An error occurred (AccessDeniedException)" >&2; exit "$FAKE_AWS_EXIT"; fi
printf '%s\\n' "$FAKE_SECRET"
`;

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aws-secrets-'));
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin/aws'), FAKE_AWS);
  chmodSync(join(dir, 'bin/aws'), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const awsLog = () => (existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8') : '');

function run(secret, keys, env = {}) {
  const envFile = join(dir, 'env');
  writeFileSync(envFile, '');
  const result = spawnSync('bash', [join(HERE, 'aws-secrets.sh')], {
    encoding: 'utf8',
    env: {
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      HOME: dir,
      GITHUB_ENV: envFile,
      FAKE_LOG: join(dir, 'log'),
      FAKE_SECRET: typeof secret === 'string' ? secret : JSON.stringify(secret),
      AWS_SECRETS_ID: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:ai/global',
      AWS_SECRETS_REGION: 'us-east-1',
      AWS_SECRETS_KEYS: keys,
      ...env
    }
  });
  return { ...result, env: readFileSync(envFile, 'utf8') };
}

// Parses GITHUB_ENV the way the runner does: NAME=value lines and NAME<<DELIMITER heredocs.
function parseEnv(text) {
  const vars = {};
  const delimiters = [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (let i = 0; i < lines.length; i++) {
    const heredoc = lines[i].match(/^([^=<]+)<<(.+)$/);
    if (!heredoc) {
      const [name, ...rest] = lines[i].split('=');
      vars[name] = rest.join('=');
      continue;
    }
    const [, name, delimiter] = heredoc;
    delimiters.push(delimiter);
    const end = lines.indexOf(delimiter, i + 1);
    assert.notEqual(end, -1, `unterminated heredoc for ${name}`);
    vars[name] = lines.slice(i + 1, end).join('\n');
    i = end;
  }
  return { vars, delimiters };
}

// No value may reach stdout or stderr except inside an ::add-mask:: line.
function assertNoLeak(result, values) {
  const visible = result.stdout.split('\n').filter((line) => !line.startsWith('::add-mask::')).join('\n') + result.stderr;
  for (const value of values) {
    for (const line of String(value).split('\n').filter((part) => part.trim() !== '')) {
      assert.equal(visible.includes(line), false, `value line leaked: ${line}`);
    }
  }
}

const masks = (stdout) => stdout.split('\n').filter((line) => line.startsWith('::add-mask::')).map((line) => line.slice(12));

describe('aws-secrets.sh export', () => {
  const SECRET = {
    AGENT_APP_PRIVATE_KEY: '-----BEGIN KEY-----\nMIIabc\n-----END KEY-----',
    ANTHROPIC_API_KEY: 'sk-ant-123',
    OPEN_AI_TOKEN: 'sk-openai-456',
    UNLISTED_TOKEN: 'never-exported-789'
  };

  it('exports only the listed keys that exist and reads the secret by id and region', () => {
    const result = run(SECRET, 'AGENT_APP_PRIVATE_KEY, ANTHROPIC_API_KEY\nCLAUDE_CODE_OAUTH_TOKEN,,');
    assert.equal(result.status, 0, result.stderr);
    const { vars } = parseEnv(result.env);
    assert.deepEqual(vars, { AGENT_APP_PRIVATE_KEY: SECRET.AGENT_APP_PRIVATE_KEY, ANTHROPIC_API_KEY: 'sk-ant-123' });
    assert.match(awsLog(), /^aws secretsmanager get-secret-value --region us-east-1 --secret-id arn:aws:secretsmanager:us-east-1:123456789012:secret:ai\/global --query SecretString --output text$/m);
    assert.match(result.stdout, /^Exported from AWS Secrets Manager: AGENT_APP_PRIVATE_KEY ANTHROPIC_API_KEY$/m);
    assert.match(result.stdout, /^Not in the secret \(skipped\): CLAUDE_CODE_OAUTH_TOKEN$/m);
    assertNoLeak(result, Object.values(SECRET));
  });

  it('masks every line of every exported value, and only exported values', () => {
    const result = run(SECRET, 'AGENT_APP_PRIVATE_KEY,ANTHROPIC_API_KEY,OPEN_AI_TOKEN');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(masks(result.stdout).sort(), ['-----BEGIN KEY-----', '-----END KEY-----', 'MIIabc', 'sk-ant-123', 'sk-openai-456'].sort());
    assert.equal(result.stdout.includes('never-exported-789'), false);
  });

  it('prints every mask before the summary, so no value is written unmasked', () => {
    const result = run(SECRET, 'ANTHROPIC_API_KEY,OPEN_AI_TOKEN');
    const lines = result.stdout.split('\n');
    const summary = lines.findIndex((line) => line.startsWith('Exported from'));
    assert.ok(summary > 0);
    assert.ok(lines.slice(0, summary).every((line) => line.startsWith('::add-mask::')));
  });

  it('writes each key with its own random heredoc delimiter', () => {
    const first = parseEnv(run(SECRET, 'AGENT_APP_PRIVATE_KEY,ANTHROPIC_API_KEY').env).delimiters;
    const second = parseEnv(run(SECRET, 'AGENT_APP_PRIVATE_KEY,ANTHROPIC_API_KEY').env).delimiters;
    for (const delimiter of [...first, ...second]) assert.match(delimiter, /^ghadelimiter_[0-9a-f]{32}$/);
    assert.equal(new Set([...first, ...second]).size, 4);
  });

  it('keeps values that look like env syntax or a heredoc intact', () => {
    const tricky = { A_KEY: 'x=1\nEOF\nB_KEY<<EOF\ny', B_KEY: 'value with spaces "quoted"', C_KEY: '' };
    const result = run(tricky, 'A_KEY,B_KEY,C_KEY');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(parseEnv(result.env).vars, tricky);
    assertNoLeak(result, [tricky.A_KEY, tricky.B_KEY]);
  });

  it('exports non-string values as JSON and treats null as missing', () => {
    const result = run({ N_KEY: 42, O_KEY: { a: 1 }, B_KEY: false, Z_KEY: null }, 'N_KEY,O_KEY,B_KEY,Z_KEY');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(parseEnv(result.env).vars, { N_KEY: '42', O_KEY: '{"a":1}', B_KEY: 'false' });
    assert.match(result.stdout, /^Not in the secret \(skipped\): Z_KEY$/m);
    assert.deepEqual(masks(result.stdout).sort(), ['42', '{"a":1}', 'false'].sort());
  });

  it('encodes percent signs and carriage returns in masks, as the runner decodes them', () => {
    const result = run({ P_KEY: 'a%25b%0Ac', R_KEY: 'one\r\ntwo\rthree' }, 'P_KEY,R_KEY');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(masks(result.stdout), ['a%2525b%250Ac', 'one', 'two%0Dthree']);
  });

  it('succeeds with nothing exported when no listed key is in the secret', () => {
    const result = run(SECRET, 'SENTRY_AUTH_TOKEN');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.env, '');
    assert.match(result.stdout, /^Exported from AWS Secrets Manager: none$/m);
  });
});

describe('aws-secrets.sh rejection', () => {
  for (const [label, secret] of [
    ['an array', '["sk-array-1"]'],
    ['a string', '"sk-string-2"'],
    ['a number', '12345'],
    ['null', 'null'],
    ['invalid JSON', 'sk-plain-3'],
    ['two objects', '{"A_KEY":"sk-two-4"} {"A_KEY":"sk-two-5"}'],
    ['a binary secret', 'None']
  ]) {
    it(`refuses ${label} and exports nothing`, () => {
      const result = run(secret, 'A_KEY');
      assert.equal(result.status, 1);
      assert.equal(result.env, '');
      assert.match(result.stdout, /::error::The secret is not a JSON object\./);
      assertNoLeak(result, ['sk-array-1', 'sk-string-2', '12345', 'sk-plain-3', 'sk-two-4', 'sk-two-5']);
    });
  }

  it('refuses key names outside ^[A-Z][A-Z0-9_]*$ before reading the secret', () => {
    for (const key of ['lower_case', '_LEADING', '1DIGIT', 'HAS-DASH', 'A$(id)', 'A.B']) {
      const result = run({ A_KEY: 'x' }, `A_KEY,${key}`);
      assert.equal(result.status, 1, key);
      assert.equal(result.env, '', key);
      assert.match(result.stdout, /invalid key name\(s\); nothing was exported/, key);
    }
    assert.equal(awsLog(), '');
  });

  it('splits keys on spaces and tabs too', () => {
    const result = run({ A_KEY: 'a', B_KEY: 'b', C_KEY: 'c' }, 'A_KEY B_KEY\tC_KEY');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(parseEnv(result.env).vars, { A_KEY: 'a', B_KEY: 'b', C_KEY: 'c' });
  });

  it('refuses an empty key list', () => {
    const result = run({ A_KEY: 'x' }, ' , \n ');
    assert.equal(result.status, 1);
    assert.match(result.stdout, /::error::No keys to export/);
    assert.equal(awsLog(), '');
  });

  it('fails without printing the secret when AWS refuses the read', () => {
    const result = run({ A_KEY: 'sk-denied-6' }, 'A_KEY', { FAKE_AWS_EXIT: '254' });
    assert.equal(result.status, 1);
    assert.equal(result.env, '');
    assert.match(result.stdout, /::error::Could not read the secret from AWS Secrets Manager\./);
    assertNoLeak(result, ['sk-denied-6']);
  });

  it('requires the secret id and region', () => {
    assert.notEqual(run({ A_KEY: 'x' }, 'A_KEY', { AWS_SECRETS_ID: '' }).status, 0);
    assert.notEqual(run({ A_KEY: 'x' }, 'A_KEY', { AWS_SECRETS_REGION: '' }).status, 0);
    assert.equal(awsLog(), '');
  });
});

describe('aws-secrets.sh map', () => {
  const SECRET = {
    AGENT_APP_PRIVATE_KEY: 'agent-pem-111',
    AUTO_MERGE_APP_PRIVATE_KEY: '-----BEGIN KEY-----\nautomerge-222\n-----END KEY-----',
    BRANCH_UPDATE_APP_PRIVATE_KEY: 'branch-pem-333',
    ANTHROPIC_API_KEY: 'sk-ant-444'
  };
  const MAP = 'AGENT_APP_PRIVATE_KEY=AUTO_MERGE_APP_PRIVATE_KEY\n APPLY_APP_PRIVATE_KEY = BRANCH_UPDATE_APP_PRIVATE_KEY \r\n\n';

  it('exports each target from its mapped source and unmapped keys from their own name', () => {
    const result = run(SECRET, 'AGENT_APP_PRIVATE_KEY,APPLY_APP_PRIVATE_KEY,ANTHROPIC_API_KEY', { AWS_SECRETS_MAP: MAP });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(parseEnv(result.env).vars, {
      AGENT_APP_PRIVATE_KEY: SECRET.AUTO_MERGE_APP_PRIVATE_KEY,
      APPLY_APP_PRIVATE_KEY: 'branch-pem-333',
      ANTHROPIC_API_KEY: 'sk-ant-444'
    });
    assert.deepEqual(masks(result.stdout).sort(), ['-----BEGIN KEY-----', '-----END KEY-----', 'automerge-222', 'branch-pem-333', 'sk-ant-444'].sort());
    assert.match(result.stdout, /^Mapped \(target<-source\): AGENT_APP_PRIVATE_KEY<-AUTO_MERGE_APP_PRIVATE_KEY APPLY_APP_PRIVATE_KEY<-BRANCH_UPDATE_APP_PRIVATE_KEY$/m);
    assert.equal(result.stdout.includes('agent-pem-111'), false, 'the unmapped own-name value is not read');
    assertNoLeak(result, Object.values(SECRET));
  });

  it('ignores lines for targets this step does not export', () => {
    const result = run(SECRET, 'ANTHROPIC_API_KEY', { AWS_SECRETS_MAP: MAP });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(parseEnv(result.env).vars, { ANTHROPIC_API_KEY: 'sk-ant-444' });
    assert.doesNotMatch(result.stdout, /Mapped/);
    assertNoLeak(result, Object.values(SECRET));
  });

  it('skips a target whose source is missing, like a missing key', () => {
    const result = run(SECRET, 'APPLY_APP_PRIVATE_KEY,ANTHROPIC_API_KEY', { AWS_SECRETS_MAP: 'APPLY_APP_PRIVATE_KEY=NOT_THERE' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(parseEnv(result.env).vars, { ANTHROPIC_API_KEY: 'sk-ant-444' });
    assert.match(result.stdout, /^Not in the secret \(skipped\): NOT_THERE$/m);
    assertNoLeak(result, Object.values(SECRET));
  });

  for (const [label, map] of [
    ['a line without =', 'AGENT_APP_PRIVATE_KEY'],
    ['a lowercase target', 'agent=AUTO_MERGE_APP_PRIVATE_KEY'],
    ['an invalid source', 'AGENT_APP_PRIVATE_KEY=auto-merge'],
    ['an empty source', 'AGENT_APP_PRIVATE_KEY='],
    ['a source with a command', 'AGENT_APP_PRIVATE_KEY=$(id)'],
    ['a duplicate target', 'AGENT_APP_PRIVATE_KEY=AUTO_MERGE_APP_PRIVATE_KEY\nAGENT_APP_PRIVATE_KEY=BRANCH_UPDATE_APP_PRIVATE_KEY'],
    ['an invalid line for a key this step does not export', 'UNUSED_KEY=bad name']
  ]) {
    it(`refuses ${label} before reading the secret`, () => {
      const result = run(SECRET, 'AGENT_APP_PRIVATE_KEY', { AWS_SECRETS_MAP: map });
      assert.equal(result.status, 1);
      assert.equal(result.env, '');
      assert.match(result.stdout, /invalid map line\(s\); nothing was exported/);
      assert.equal(awsLog(), '');
      assertNoLeak(result, Object.values(SECRET));
    });
  }

  it('names the line, never its text, when a line is invalid', () => {
    const result = run(SECRET, 'AGENT_APP_PRIVATE_KEY', { AWS_SECRETS_MAP: 'AGENT_APP_PRIVATE_KEY=AUTO_MERGE_APP_PRIVATE_KEY\nsk-pasted-secret-555' });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Map line 2 is not a TARGET=SOURCE line/);
    assertNoLeak(result, ['sk-pasted-secret-555']);
  });
});

// dotenv mode composes the keys into one KEY='value' blob for the runtime-env action (runtime-env-keys).
describe('aws-secrets.sh dotenv', () => {
  const SECRET = {
    DIGITALSIGN_CREDENTIALS: '{"client_id":"abc","secret":"s3cr=t"}',
    QUOTED_VALUE: "'already quoted'",
    EMPTY_VALUE: '',
    NUMBER_VALUE: 7,
    UNLISTED_TOKEN: 'never-exported-789'
  };

  function loadEnv(blob) {
    const envFile = join(dir, 'runtime-env');
    writeFileSync(envFile, '');
    const result = spawnSync('bash', [join(HERE, '..', 'runtime-env', 'load-env.sh')], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GITHUB_ENV: envFile, RUNTIME_ENV: blob }
    });
    return { ...result, env: readFileSync(envFile, 'utf8') };
  }

  it('exports only the found keys as one variable, masked, that runtime-env reads back exactly', () => {
    const result = run(SECRET, 'DIGITALSIGN_CREDENTIALS QUOTED_VALUE,EMPTY_VALUE\nNUMBER_VALUE MISSING_KEY', { AWS_SECRETS_DOTENV: 'RUNTIME_ENV' });
    assert.equal(result.status, 0, result.stderr);
    const { vars } = parseEnv(result.env);
    assert.deepEqual(Object.keys(vars), ['RUNTIME_ENV']);
    assert.deepEqual(masks(result.stdout).sort(), [SECRET.DIGITALSIGN_CREDENTIALS, SECRET.QUOTED_VALUE, '7'].sort());
    assert.match(result.stdout, /^Exported from AWS Secrets Manager as RUNTIME_ENV: DIGITALSIGN_CREDENTIALS QUOTED_VALUE EMPTY_VALUE NUMBER_VALUE$/m);
    assert.match(result.stdout, /^Not in the secret \(skipped\): MISSING_KEY$/m);
    assertNoLeak(result, Object.values(SECRET).filter((value) => value !== ''));
    const loaded = loadEnv(vars.RUNTIME_ENV);
    assert.equal(loaded.status, 0, loaded.stdout + loaded.stderr);
    assert.deepEqual(parseEnv(loaded.env).vars, {
      DIGITALSIGN_CREDENTIALS: SECRET.DIGITALSIGN_CREDENTIALS,
      QUOTED_VALUE: SECRET.QUOTED_VALUE,
      EMPTY_VALUE: '',
      NUMBER_VALUE: '7'
    });
  });

  it('keeps the runtime-env reserved-name rejection for keys read from the secret', () => {
    const result = run({ SENTRY_AUTH_TOKEN: 'sntrys-leak-1' }, 'SENTRY_AUTH_TOKEN', { AWS_SECRETS_DOTENV: 'RUNTIME_ENV' });
    assert.equal(result.status, 0, result.stderr);
    const loaded = loadEnv(parseEnv(result.env).vars.RUNTIME_ENV);
    assert.notEqual(loaded.status, 0);
    assert.match(loaded.stdout, /sets the reserved variable SENTRY_AUTH_TOKEN/);
    assert.equal(loaded.env, '');
    assertNoLeak(loaded, ['sntrys-leak-1']);
  });

  it('exports nothing when no listed key is in the secret', () => {
    const result = run(SECRET, 'MISSING_KEY', { AWS_SECRETS_DOTENV: 'RUNTIME_ENV' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.env, '');
  });

  it('succeeds without reading the secret when the key list is empty', () => {
    for (const keys of ['', ' \n ', ',']) {
      const result = run(SECRET, keys, { AWS_SECRETS_DOTENV: 'RUNTIME_ENV' });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.env, '');
    }
    assert.equal(awsLog(), '');
  });

  it('refuses a multi-line value and exports nothing', () => {
    const result = run({ A_KEY: 'a', PEM_KEY: 'line-1\nline-2', CR_KEY: 'x\ry' }, 'A_KEY,PEM_KEY', { AWS_SECRETS_DOTENV: 'RUNTIME_ENV' });
    assert.equal(result.status, 1);
    assert.equal(result.env, '');
    assert.match(result.stdout, /::error::Key PEM_KEY has a multi-line value/);
    assertNoLeak(result, ['line-1', 'line-2']);
    assert.equal(run({ CR_KEY: 'x\ry' }, 'CR_KEY', { AWS_SECRETS_DOTENV: 'RUNTIME_ENV' }).status, 1);
  });

  it('refuses an invalid variable name before reading the secret', () => {
    const result = run(SECRET, 'DIGITALSIGN_CREDENTIALS', { AWS_SECRETS_DOTENV: 'runtime-env' });
    assert.equal(result.status, 1);
    assert.equal(result.env, '');
    assert.equal(awsLog(), '');
  });
});
