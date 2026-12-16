import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

// Runs terraform.sh and load-secret.sh against fake `terraform` and `aws` commands on PATH: the fakes log every call
// and keep "S3" in a local directory, so the tests check what the scripts run, upload, and refuse.
const HERE = dirname(fileURLToPath(import.meta.url));
const SHA = 'a'.repeat(40);
const BUCKET = 'state-bucket';
const PLAN_KEY = `plans/octo/infra/org/pr-7/${SHA}.tfplan`;

const FAKE_TERRAFORM = `#!/usr/bin/env bash
echo "terraform $*" >>"$FAKE_LOG"
cmd=$1; shift
case "$cmd" in
  fmt) echo "fmt ok"; exit "\${FAKE_FMT_EXIT:-0}" ;;
  plan)
    for arg in "$@"; do case "$arg" in -out=*) printf '%s' "$FAKE_PLAN_CONTENT" >"\${arg#-out=}" ;; esac; done
    echo "PLAN STDOUT"; exit "\${FAKE_PLAN_EXIT:-2}" ;;
  show)
    if [ "$1" = -json ]; then echo "$FAKE_SHOW_JSON"; else printf '\\033[32mSHOW OF:\\033[0m %s\\n' "$(cat "\${@: -1}")"; fi ;;
  apply) echo "APPLIED: $(cat "\${@: -1}")" ;;
  *) echo "$cmd ok" ;;
esac
`;

const FAKE_AWS = `#!/usr/bin/env bash
echo "aws $*" >>"$FAKE_LOG"
local_path() { local url=$1; echo "$FAKE_S3/\${url#s3://}"; }
if [ "$1 $2" = "s3 cp" ]; then
  src=\${@: -2:1}; dst=\${@: -1}
  if [[ "$src" == s3://* ]]; then
    [ "\${FAKE_S3_DENY:-}" = 1 ] && { echo "AccessDenied" >&2; exit 1; }
    [ -f "$(local_path "$src")" ] || { echo "404 Not Found" >&2; exit 1; }
    cp "$(local_path "$src")" "$dst"
  else
    mkdir -p "$(dirname "$(local_path "$dst")")"; cp "$src" "$(local_path "$dst")"
  fi
elif [ "$1 $2" = "s3 rm" ]; then
  rm -f "$(local_path "\${@: -1}")"
elif [ "$1" = secretsmanager ]; then
  printf '%s\\n' "$FAKE_SECRET"
fi
`;

const SHOW_JSON = JSON.stringify({
  resource_changes: [
    { change: { actions: ['create'] } },
    { change: { actions: ['create'], importing: { id: 'x' } } },
    { change: { actions: ['delete', 'create'] } },
    { change: { actions: ['forget'] } }
  ],
  output_changes: { a: { actions: ['update'] }, b: { actions: ['no-op'] } }
});

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'terraform-run-'));
  for (const sub of ['bin', 'temp', 'ws/org', 's3', 'out']) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, 'bin/terraform'), FAKE_TERRAFORM);
  writeFileSync(join(dir, 'bin/aws'), FAKE_AWS);
  chmodSync(join(dir, 'bin/terraform'), 0o755);
  chmodSync(join(dir, 'bin/aws'), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const s3 = (key) => join(dir, 's3', BUCKET, key);
const log = () => (existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8') : '');
const putPlan = (content) => {
  mkdirSync(dirname(s3(PLAN_KEY)), { recursive: true });
  writeFileSync(s3(PLAN_KEY), content);
};

function run(script, env = {}) {
  const files = { GITHUB_OUTPUT: join(dir, 'output'), GITHUB_ENV: join(dir, 'env'), GITHUB_STEP_SUMMARY: join(dir, 'summary') };
  for (const file of Object.values(files)) writeFileSync(file, '');
  const result = spawnSync('bash', [join(HERE, script)], {
    encoding: 'utf8',
    env: {
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      HOME: dir,
      ...files,
      GITHUB_WORKSPACE: join(dir, 'ws'),
      RUNNER_TEMP: join(dir, 'temp'),
      FAKE_LOG: join(dir, 'log'),
      FAKE_S3: join(dir, 's3'),
      FAKE_PLAN_CONTENT: 'PLAN-BYTES',
      FAKE_SHOW_JSON: SHOW_JSON,
      TF_RUN_ROOT_NAME: 'org',
      TF_RUN_ROOT_DIR: 'org',
      TF_RUN_STATE_BUCKET: BUCKET,
      TF_RUN_STATE_KEY: 'state/octo/infra/org.tfstate',
      TF_RUN_STATE_REGION: 'us-east-1',
      TF_RUN_PLANS_PREFIX: 'plans/octo/infra',
      TF_RUN_PR_NUMBER: '7',
      TF_RUN_SHA: SHA,
      TF_RUN_OUT_DIR: join(dir, 'out'),
      ...env
    }
  });
  const outputs = Object.fromEntries(readFileSync(files.GITHUB_OUTPUT, 'utf8').split('\n').filter(Boolean).map((line) => line.split(/=(.*)/s).slice(0, 2)));
  const text = outputs['text-file'] && existsSync(outputs['text-file']) ? readFileSync(outputs['text-file'], 'utf8') : '';
  return { ...result, outputs, text, env: readFileSync(files.GITHUB_ENV, 'utf8'), summary: readFileSync(files.GITHUB_STEP_SUMMARY, 'utf8') };
}

describe('terraform.sh plan', () => {
  it('hashes the plan, uploads it, and builds the comment from show of the file', () => {
    const result = run('terraform.sh', { TF_RUN_MODE: 'plan', TF_RUN_KMS_KEY_ID: 'key-1' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.outputs.outcome, 'changes');
    assert.equal(result.outputs['plan-sha256'], sha256('PLAN-BYTES'));
    assert.equal(readFileSync(s3(PLAN_KEY), 'utf8'), 'PLAN-BYTES');
    assert.match(log(), /aws s3 cp --only-show-errors --sse aws:kms --sse-kms-key-id key-1 /);
    assert.match(log(), /-backend-config=use_lockfile=true/);
    assert.match(result.text, /SHOW OF: PLAN-BYTES/);
    assert.doesNotMatch(result.text, /PLAN STDOUT/);
    assert.doesNotMatch(result.text, /\u001b\[/, 'the comment text has no ANSI codes');
    assert.match(result.stderr, /\u001b\[32mSHOW OF:/, 'the job log keeps Terraform colors');
    assert.doesNotMatch(log(), /-no-color/);
    assert.deepEqual(JSON.parse(readFileSync(result.outputs['summary-file'], 'utf8')), { add: 2, change: 0, destroy: 0, replace: 1, imports: 1, forget: 1, outputs: 1 });
    assert.equal(existsSync(join(dir, 'temp/terraform-org.tfplan')), false);
  });

  it('reports no changes', () => {
    const result = run('terraform.sh', { TF_RUN_MODE: 'plan', FAKE_PLAN_EXIT: '0' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.outputs.outcome, 'no-changes');
  });

  it('keeps the error output and uploads nothing when the plan fails', () => {
    const result = run('terraform.sh', { TF_RUN_MODE: 'plan', FAKE_PLAN_EXIT: '1' });
    assert.equal(result.status, 1);
    assert.equal(result.outputs.outcome, 'failure');
    assert.equal(result.outputs['plan-sha256'], '');
    assert.match(result.text, /PLAN STDOUT/);
    assert.equal(existsSync(s3(PLAN_KEY)), false);
  });

  it('fails on unformatted files after the upload', () => {
    const result = run('terraform.sh', { TF_RUN_MODE: 'plan', FAKE_FMT_EXIT: '3' });
    assert.equal(result.status, 1);
    assert.equal(result.outputs.outcome, 'failure');
    assert.equal(existsSync(s3(PLAN_KEY)), true);
    assert.match(result.stdout, /terraform fmt found unformatted files/);
  });

  it('passes the var files', () => {
    run('terraform.sh', { TF_RUN_MODE: 'plan', TF_RUN_VAR_FILES: '["a.tfvars","env/b.tfvars"]' });
    assert.match(log(), /-var-file=a\.tfvars -var-file=env\/b\.tfvars/);
  });
});

describe('terraform.sh check and apply', () => {
  const hash = sha256('PLAN-BYTES');

  it('applies a saved plan whose hash matches, shows it first, and deletes it', () => {
    putPlan('PLAN-BYTES');
    const result = run('terraform.sh', { TF_RUN_MODE: 'apply', TF_RUN_PLAN_SHA256: hash.slice(0, 32) });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.outputs.outcome, 'success');
    assert.equal(result.outputs['plan-sha256'], hash);
    assert.ok(result.text.indexOf('SHOW OF: PLAN-BYTES') < result.text.indexOf('APPLIED: PLAN-BYTES'));
    assert.equal(existsSync(s3(PLAN_KEY)), false);
  });

  it('refuses a saved plan with another hash and applies nothing', () => {
    putPlan('SWAPPED-BYTES');
    const result = run('terraform.sh', { TF_RUN_MODE: 'apply', TF_RUN_PLAN_SHA256: hash });
    assert.equal(result.status, 1);
    assert.equal(result.outputs.outcome, 'failure');
    assert.match(result.text, /hash mismatch/);
    assert.doesNotMatch(log(), /terraform apply/);
    assert.equal(existsSync(s3(PLAN_KEY)), true);
  });

  it('refuses an apply without a valid plan hash', () => {
    putPlan('PLAN-BYTES');
    for (const value of ['', 'abc', 'g'.repeat(32)]) {
      const result = run('terraform.sh', { TF_RUN_MODE: 'apply', TF_RUN_PLAN_SHA256: value });
      assert.equal(result.status, 1);
      assert.match(result.text, /No plan hash/);
    }
    assert.doesNotMatch(log(), /terraform apply/);
  });

  it('explains a plan that cannot be downloaded', () => {
    const missing = run('terraform.sh', { TF_RUN_MODE: 'apply', TF_RUN_PLAN_SHA256: hash });
    assert.equal(missing.status, 1);
    assert.match(missing.text, /404 Not Found[\s\S]*Could not download the saved plan of org/);
    putPlan('PLAN-BYTES');
    const denied = run('terraform.sh', { TF_RUN_MODE: 'check', TF_RUN_PLAN_SHA256: hash, FAKE_S3_DENY: '1' });
    assert.match(denied.text, /AccessDenied[\s\S]*cannot read plans\//);
  });

  it('check verifies and shows the plan without applying or deleting it', () => {
    putPlan('PLAN-BYTES');
    const result = run('terraform.sh', { TF_RUN_MODE: 'check', TF_RUN_PLAN_SHA256: hash });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.outputs.outcome, 'success');
    assert.match(result.text, /SHOW OF: PLAN-BYTES/);
    assert.match(result.summary, new RegExp(`sha256 \`${hash}\``));
    assert.doesNotMatch(log(), /terraform apply|aws s3 rm/);
    assert.equal(existsSync(s3(PLAN_KEY)), true);
  });
});

describe('terraform.sh guards', () => {
  it('rejects an invalid sha before running anything', () => {
    const result = run('terraform.sh', { TF_RUN_MODE: 'plan', TF_RUN_SHA: 'main' });
    assert.equal(result.status, 1);
    assert.equal(log(), '');
  });

  it('force-unlocks only a valid lock id', () => {
    assert.equal(run('terraform.sh', { TF_RUN_MODE: 'unlock', TF_RUN_LOCK_ID: '$(id)' }).status, 1);
    assert.doesNotMatch(log(), /force-unlock/);
    const result = run('terraform.sh', { TF_RUN_MODE: 'unlock', TF_RUN_LOCK_ID: '1b2c-3d' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(log(), /terraform force-unlock -force 1b2c-3d/);
  });

  it('rejects an unknown mode', () => {
    assert.equal(run('terraform.sh', { TF_RUN_MODE: 'destroy' }).status, 1);
  });
});

describe('load-secret.sh', () => {
  const secret = (value) => ({ TF_RUN_ENV_SECRET_ID: 'terraform/octo/infra', TF_RUN_STATE_REGION: 'us-east-1', FAKE_SECRET: JSON.stringify(value) });

  it('exports TF_VAR keys, masks every value line, and records them privately', () => {
    const result = run('load-secret.sh', secret({ TF_VAR_token: 'tok-123', TF_VAR_pem: 'line-one\nline-two', TF_VAR_n: 5 }));
    assert.equal(result.status, 0, result.stderr);
    for (const line of ['tok-123', 'line-one', 'line-two', '5']) assert.match(result.stdout, new RegExp(`::add-mask::${line}\\n`));
    assert.match(result.env, /^TF_VAR_token<<EOF_[0-9a-f]{32}\ntok-123\nEOF_[0-9a-f]{32}$/m);
    assert.match(result.env, /TF_VAR_pem<<(EOF_[0-9a-f]{32})\nline-one\nline-two\n\1/);
    const values = join(dir, 'temp/terraform-secret-values');
    assert.deepEqual(readFileSync(values, 'utf8').split('\n').filter(Boolean).sort(), ['5', 'line-one', 'line-two', 'tok-123']);
    assert.equal(statSync(values).mode & 0o777, 0o600);
  });

  it('refuses keys that are not Terraform variables', () => {
    for (const key of ['TF_LOG', 'TF_CLI_ARGS', 'BASH_ENV', 'NODE_OPTIONS', 'AWS_SECRET_ACCESS_KEY', 'TF_VAR_']) {
      const result = run('load-secret.sh', secret({ [key]: 'x' }));
      assert.equal(result.status, 1, key);
      assert.match(result.stdout, /not allowed/);
      assert.equal(result.env, '', key);
    }
  });

  it('refuses a secret that is not a JSON object', () => {
    const result = run('load-secret.sh', { ...secret({}), FAKE_SECRET: 'plain-text' });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /not a JSON object/);
  });
});
