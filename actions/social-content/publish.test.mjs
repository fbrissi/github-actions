import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = join(fileURLToPath(new URL('.', import.meta.url)), 'publish.sh');

// Stub ai-skills scripts and gh: each records its arguments, and STUB_* variables choose their results.
const STUB = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const [name, ...args] = [process.argv[1].split('/').slice(-3).join('/'), ...process.argv.slice(2)];
appendFileSync(process.env.STUB_CALLS, JSON.stringify([name, ...args]) + '\\n');
const flag = (key) => args[args.indexOf(key) + 1];
const fail = (process.env.STUB_FAIL ?? '').split(',');
if (fail.includes(args[0]) || fail.includes(name.split('/')[0])) { process.stderr.write(\`\${args[0]} failed: reason\\n\`); process.exit(1); }
const manifest = { platform: process.env.STUB_PLATFORM, items: [{ id: 'a' }], state: {} };
if (args[0] === 'approve') writeFileSync(flag('--out'), JSON.stringify({ ...manifest, approval: { status: 'approved' } }));
if (args[0] === 'marker') { readFileSync(args[1], 'utf8'); writeFileSync(flag('--out'), JSON.stringify(manifest)); }
if (name.includes('-publish/')) { console.log(process.env.STUB_OUTPUT ?? 'scheduled: a 1'); appendFileSync(process.env.STUB_CALLS + '.env', JSON.stringify({ prefix: process.env.INSTAGRAM_MEDIA_PREFIX ?? null, limit: process.env.YOUTUBE_DAILY_UPLOAD_LIMIT ?? null, refreshedAt: process.env.THREADS_TOKEN_REFRESHED_AT ?? null, threadsOut: process.env.THREADS_ACCESS_TOKEN_OUT ?? null }) + '\\n'); if (process.env.X_REFRESH_TOKEN_OUT) writeFileSync(process.env.X_REFRESH_TOKEN_OUT, 'rotated-token\\n'); if (process.env.THREADS_ACCESS_TOKEN_OUT) writeFileSync(process.env.THREADS_ACCESS_TOKEN_OUT, 'threads-token\\n'); process.exit(Number(process.env.STUB_PUBLISH ?? 0)); }
`;

function setup(platform) {
  const dir = mkdtempSync(join(tmpdir(), 'social-publish-'));
  const skills = join(dir, 'skills');
  const files = ['social-review/scripts/review-batch.mjs', 'social-review/scripts/social-manifest.mjs', 'facebook-publish/scripts/publish-facebook.mjs', 'instagram-publish/scripts/publish-instagram.mjs', 'youtube-publish/scripts/publish-youtube.mjs', 'linkedin-publish/scripts/publish-linkedin.mjs', 'x-publish/scripts/publish-x.mjs', 'threads-publish/scripts/publish-threads.mjs'];
  for (const file of files) {
    mkdirSync(join(skills, file, '..'), { recursive: true });
    writeFileSync(join(skills, file), STUB);
  }
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash\necho "gh $*" >> "$STUB_CALLS.gh"\necho 'issue body'\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  const calls = join(dir, 'calls');
  writeFileSync(calls, '');
  const run = (env) => {
    const result = spawnSync('bash', [script], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, SLACK_BOT_TOKEN: '', SOCIAL_PROFILE: 'missing-profile.md', PATH: `${bin}:${process.env.PATH}`, STUB_CALLS: calls, STUB_PLATFORM: platform, SOCIAL_PLATFORM: platform, SOCIAL_ISSUE: '7', SOCIAL_SKILLS_DIR: skills, SOCIAL_WORK_DIR: join(dir, 'work'), GITHUB_OUTPUT: join(dir, 'output'), ...env }
    });
    const lines = readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    return { ...result, calls: lines, work: join(dir, 'work', '7') };
  };
  return { dir, run };
}

describe('publish.sh', () => {
  it('approves and publishes a YouTube batch right away', () => {
    const { run } = setup('youtube');
    const result = run({ SOCIAL_MODE: 'approve', SOCIAL_COMMENT_ID: '55', INSTAGRAM_MEDIA_PREFIX: '', YOUTUBE_DAILY_UPLOAD_LIMIT: '' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls.map(([name, command]) => `${name} ${command}`), [
      'social-review/scripts/review-batch.mjs approve',
      'social-review/scripts/review-batch.mjs fetch',
      'youtube-publish/scripts/publish-youtube.mjs ' + join(result.work, 'manifest.json')
    ]);
    assert.deepEqual(result.calls[2].slice(2), ['--execute']);
    assert.deepEqual(JSON.parse(readFileSync(join(result.work, '..', '..', 'calls.env'), 'utf8')), { prefix: null, limit: null, refreshedAt: null, threadsOut: null });
    assert.match(readFileSync(join(result.work, 'publisher.log'), 'utf8'), /scheduled: a 1/);
    assert.equal(JSON.parse(readFileSync(join(result.work, 'before.json'), 'utf8')).approval.status, 'approved');
  });

  it('only validates and records an Instagram approval', () => {
    const { run } = setup('instagram');
    const result = run({ SOCIAL_MODE: 'approve', SOCIAL_COMMENT_ID: '55' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls.map(([name, command]) => `${name} ${command}`), ['social-review/scripts/review-batch.mjs approve', 'social-review/scripts/social-manifest.mjs validate']);
    assert.deepEqual(result.calls[1].slice(3), ['--for-publish', '--no-files']);
    assert.equal(existsSync(join(result.work, 'manifest.json')), true);
  });

  it('does not record an Instagram approval that fails validation', () => {
    const { run } = setup('instagram');
    const result = run({ SOCIAL_MODE: 'approve', SOCIAL_COMMENT_ID: '55', STUB_FAIL: 'validate' });
    assert.equal(result.status, 1);
    assert.equal(existsSync(join(result.work, 'manifest.json')), false);
    assert.match(readFileSync(join(result.work, 'publisher.log'), 'utf8'), /validate failed: reason/);
  });

  it('logs a refused approval for the issue report', () => {
    const { run } = setup('facebook');
    const result = run({ SOCIAL_MODE: 'approve', SOCIAL_COMMENT_ID: '55', STUB_FAIL: 'approve' });
    assert.equal(result.status, 1);
    assert.equal(existsSync(join(result.work, 'manifest.json')), false);
    assert.match(readFileSync(join(result.work, 'publisher.log'), 'utf8'), /approve failed: reason/);
    assert.match(readFileSync(join(result.work, '..', '..', 'output'), 'utf8'), /^manifest=.*\/7\/manifest\.json$/m);
  });

  it('restores the marker and publishes one Instagram item per sweep', () => {
    const { run } = setup('instagram');
    const result = run({ SOCIAL_MODE: 'sweep', SOCIAL_INSTAGRAM_MAX: '2', SOCIAL_RETRY: 'a' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls.map(([name, command]) => `${name} ${command}`).slice(0, 2), ['social-review/scripts/review-batch.mjs marker', 'social-review/scripts/review-batch.mjs fetch']);
    assert.deepEqual(result.calls[2].slice(2), ['--execute', '--max', '2']);
    assert.match(result.stdout, /retry is ignored/);
  });

  it('only validates and records a LinkedIn approval, then publishes one item per sweep', () => {
    const approve = setup('linkedin').run({ SOCIAL_MODE: 'approve', SOCIAL_COMMENT_ID: '55' });
    assert.equal(approve.status, 0, approve.stderr);
    assert.deepEqual(approve.calls.map(([name, command]) => `${name} ${command}`), ['social-review/scripts/review-batch.mjs approve', 'social-review/scripts/social-manifest.mjs validate']);
    assert.match(approve.stdout, /LinkedIn batch approved/);
    const sweep = setup('linkedin').run({ SOCIAL_MODE: 'sweep', SOCIAL_LINKEDIN_MAX: '2', SOCIAL_RETRY: 'a', LINKEDIN_API_VERSION: '', LINKEDIN_DAILY_CALLS: '' });
    assert.equal(sweep.status, 0, sweep.stderr);
    assert.equal(sweep.calls[2][0], 'linkedin-publish/scripts/publish-linkedin.mjs');
    assert.deepEqual(sweep.calls[2].slice(2), ['--execute', '--max', '2']);
    assert.match(sweep.stdout, /LinkedIn resolves unknown items on its own; retry is ignored/);
  });

  it('explains a rejected refresh token (invalid_grant)', () => {
    const { run } = setup('youtube');
    const result = run({ SOCIAL_MODE: 'resume', STUB_PUBLISH: '1', STUB_OUTPUT: 'Google OAuth 400: invalid_grant (Token has been expired or revoked.)' });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /::error::The OAuth refresh token was rejected \(invalid_grant\)/);
  });

  it('passes retry ids to Facebook and keeps the publisher exit code', () => {
    const { run } = setup('facebook');
    const result = run({ SOCIAL_MODE: 'resume', SOCIAL_RETRY: 'a,b', STUB_PUBLISH: '1' });
    assert.equal(result.status, 1);
    assert.deepEqual(result.calls[2].slice(2), ['--execute', '--retry', 'a,b']);
    assert.equal(existsSync(join(result.work, 'manifest.json')), true);
  });

  it('only records an X or Threads approval and publishes their due items per sweep', () => {
    for (const [platform, max, script] of [['x', 'SOCIAL_X_MAX', 'x-publish/scripts/publish-x.mjs'], ['threads', 'SOCIAL_THREADS_MAX', 'threads-publish/scripts/publish-threads.mjs']]) {
      const approve = setup(platform).run({ SOCIAL_MODE: 'approve', SOCIAL_COMMENT_ID: '55' });
      assert.equal(approve.status, 0, approve.stderr);
      assert.deepEqual(approve.calls.map(([name, command]) => `${name} ${command}`), ['social-review/scripts/review-batch.mjs approve', 'social-review/scripts/social-manifest.mjs validate']);
      assert.match(readFileSync(join(approve.work, '..', '..', 'output'), 'utf8'), /^recorded=true$/m);
      const sweep = setup(platform).run({ SOCIAL_MODE: 'sweep', [max]: '2', SOCIAL_SECRETS_WRITER: 'true' });
      assert.equal(sweep.status, 0, sweep.stderr);
      assert.equal(sweep.calls[2][0], script);
      assert.deepEqual(sweep.calls[2].slice(2), ['--execute', '--max', '2']);
    }
  });

  it('hands the rotated X refresh token to a file outside the log and masks it', () => {
    const { run } = setup('x');
    const result = run({ SOCIAL_MODE: 'sweep', SOCIAL_SECRETS_WRITER: 'true' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(result.work, 'x-refresh-token'), 'utf8'), 'rotated-token\n');
    assert.match(result.stdout, /^::add-mask::rotated-token$/m);
    assert.doesNotMatch(readFileSync(join(result.work, 'publisher.log'), 'utf8'), /rotated-token/);
  });

  it('refuses to refresh X without a GitHub App that can save the rotated token', () => {
    const { run } = setup('x');
    const result = run({ SOCIAL_MODE: 'sweep' });
    assert.equal(result.status, 1);
    assert.equal(result.calls.some(([name]) => name.startsWith('x-publish/')), false);
    assert.match(readFileSync(join(result.work, 'publisher.log'), 'utf8'), /needs the secrets-app-client-id input/);
  });

  const withProfile = (dir, parameters) => {
    const path = join(dir, 'profile.md');
    writeFileSync(path, `## Parameters\n\n\`\`\`json\n${JSON.stringify(parameters)}\n\`\`\`\n`);
    return path;
  };

  it('records a Facebook approval in manual mode instead of scheduling it', () => {
    const { dir, run } = setup('facebook');
    const result = run({ SOCIAL_MODE: 'approve', SOCIAL_COMMENT_ID: '55', SOCIAL_PROFILE: withProfile(dir, { platforms: { facebook: { publishing: 'manual' } } }) });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls.map(([name, command]) => `${name} ${command}`), ['social-review/scripts/review-batch.mjs approve', 'social-review/scripts/social-manifest.mjs validate']);
    assert.match(result.stdout, /::warning::Facebook is in manual publishing mode but SLACK_BOT_TOKEN or slack-manual-channel is missing/);
    const output = readFileSync(join(dir, 'output'), 'utf8');
    assert.match(output, /^publishing=manual$/m);
    assert.match(output, /^recorded=true$/m);
  });

  it('fails a manual sweep without Slack before the publisher hands anything out', () => {
    const { dir, run } = setup('linkedin');
    const result = run({ SOCIAL_MODE: 'sweep', SOCIAL_PROFILE: withProfile(dir, { platforms: { linkedin: { publishing: 'manual' } } }) });
    assert.equal(result.status, 1);
    assert.deepEqual(result.calls.map(([name, command]) => `${name} ${command}`), ['social-review/scripts/review-batch.mjs marker']);
    assert.match(readFileSync(join(result.work, 'publisher.log'), 'utf8'), /manual publishing mode, which needs the SLACK_BOT_TOKEN secret and the slack-manual-channel input\. Nothing was handed out\./);
  });

  it('runs the publisher in manual mode, then delivers its packages, with no X secrets App needed', () => {
    const { dir, run } = setup('x');
    const result = run({ SOCIAL_MODE: 'sweep', SLACK_BOT_TOKEN: 'xoxb-test', SOCIAL_SLACK_MANUAL_CHANNEL: 'C3', SOCIAL_RETRY: 'a', SOCIAL_PROFILE: withProfile(dir, { platforms: { x: { publishing: 'manual' } } }) });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(result.calls[2][0], 'x-publish/scripts/publish-x.mjs');
    assert.deepEqual(result.calls[2].slice(2), ['--execute', '--max', '1', '--manual', '--package-dir', join(result.work, 'manual')]);
    assert.match(result.stdout, /manual publishing mode; retry is ignored/);
  });

  it('lets Threads refresh its token only with a secrets App, and drops an empty refresh time', () => {
    const plain = setup('threads').run({ SOCIAL_MODE: 'sweep', THREADS_TOKEN_REFRESHED_AT: '' });
    assert.equal(plain.status, 0, plain.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(plain.work, '..', '..', 'calls.env'), 'utf8')), { prefix: null, limit: null, refreshedAt: null, threadsOut: null });
    const writer = setup('threads').run({ SOCIAL_MODE: 'sweep', SOCIAL_SECRETS_WRITER: 'true', THREADS_TOKEN_REFRESHED_AT: '2026-12-01T10:00:00Z' });
    assert.equal(writer.status, 0, writer.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(writer.work, '..', '..', 'calls.env'), 'utf8')), { prefix: null, limit: null, refreshedAt: '2026-12-01T10:00:00Z', threadsOut: join(writer.work, 'threads-access-token') });
    assert.match(writer.stdout, /^::add-mask::threads-token$/m);
  });

  it('refuses an unknown publishing mode before publishing', () => {
    const { dir, run } = setup('x');
    const result = run({ SOCIAL_MODE: 'sweep', SOCIAL_PROFILE: withProfile(dir, { platforms: { x: { publishing: 'paste' } } }) });
    assert.equal(result.status, 1);
    assert.equal(result.calls.length, 0);
    assert.match(readFileSync(join(result.work, 'publisher.log'), 'utf8'), /platforms\.x\.publishing must be api or manual/);
  });

  it('checks natively scheduled items in confirm mode without fetching media or publishing', () => {
    const { run } = setup('youtube');
    const result = run({ SOCIAL_MODE: 'confirm' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls.map(([name, command]) => `${name} ${command}`), ['social-review/scripts/review-batch.mjs marker']);
    assert.equal(setup('x').run({ SOCIAL_MODE: 'confirm' }).status, 1);
  });

  it('publishes one item now, or again, on every platform, without the per-run limit', () => {
    for (const platform of ['facebook', 'youtube', 'instagram', 'linkedin', 'x', 'threads']) {
      const now = setup(platform).run({ SOCIAL_MODE: 'item', SOCIAL_ITEM: 'a', SOCIAL_SECRETS_WRITER: 'true', SOCIAL_RETRY: 'a' });
      assert.equal(now.status, 0, now.stderr);
      assert.deepEqual(now.calls.map(([name, command]) => `${name} ${command}`).slice(0, 2), ['social-review/scripts/review-batch.mjs marker', 'social-review/scripts/review-batch.mjs fetch']);
      assert.ok(now.calls[2][0].startsWith(`${platform}-publish/`));
      assert.deepEqual(now.calls[2].slice(2), ['--execute', '--item', 'a']);
      assert.match(now.stdout, /retry is ignored when publishing one item/);
      const again = setup(platform).run({ SOCIAL_MODE: 'item', SOCIAL_ITEM: 'a', SOCIAL_REPEAT: 'true', SOCIAL_SECRETS_WRITER: 'true' });
      assert.equal(again.status, 0, again.stderr);
      assert.deepEqual(again.calls[2].slice(2), ['--execute', '--item', 'a', '--repeat']);
    }
  });

  it('passes retry for an unconfirmed repetition only with repeat and the same item', () => {
    const retried = setup('youtube').run({ SOCIAL_MODE: 'item', SOCIAL_ITEM: 'a', SOCIAL_REPEAT: 'true', SOCIAL_RETRY: 'a' });
    assert.equal(retried.status, 0, retried.stderr);
    assert.deepEqual(retried.calls[2].slice(2), ['--execute', '--item', 'a', '--repeat', '--retry', 'a']);
    const facebook = setup('facebook').run({ SOCIAL_MODE: 'item', SOCIAL_ITEM: 'a', SOCIAL_REPEAT: 'true', SOCIAL_RETRY: 'a' });
    assert.deepEqual(facebook.calls[2].slice(2), ['--execute', '--item', 'a', '--repeat', '--retry', 'a']);
    for (const platform of ['instagram', 'linkedin', 'x', 'threads']) {
      const result = setup(platform).run({ SOCIAL_MODE: 'item', SOCIAL_ITEM: 'a', SOCIAL_REPEAT: 'true', SOCIAL_RETRY: 'a', SOCIAL_SECRETS_WRITER: 'true' });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.calls[2].slice(2), ['--execute', '--item', 'a', '--repeat'], platform);
      assert.match(result.stdout, /resolves an unconfirmed repetition on its own; retry is ignored/);
    }
    const other = setup('youtube').run({ SOCIAL_MODE: 'item', SOCIAL_ITEM: 'a', SOCIAL_REPEAT: 'true', SOCIAL_RETRY: 'b' });
    assert.deepEqual(other.calls[2].slice(2), ['--execute', '--item', 'a', '--repeat']);
    assert.match(other.stdout, /retry is ignored when publishing one item/);
  });

  it('keeps the X token rotation for one item and refuses it without the secrets App', () => {
    const ok = setup('x').run({ SOCIAL_MODE: 'item', SOCIAL_ITEM: 'a', SOCIAL_SECRETS_WRITER: 'true' });
    assert.equal(readFileSync(join(ok.work, 'x-refresh-token'), 'utf8'), 'rotated-token\n');
    const refused = setup('x').run({ SOCIAL_MODE: 'item', SOCIAL_ITEM: 'a' });
    assert.equal(refused.status, 1);
    assert.equal(refused.calls.some(([name]) => name.startsWith('x-publish/')), false);
  });

  it('hands one item out now or again in manual mode, never with retry', () => {
    const { dir, run } = setup('facebook');
    const result = run({ SOCIAL_MODE: 'item', SOCIAL_ITEM: 'a', SOCIAL_REPEAT: 'true', SOCIAL_RETRY: 'a', SLACK_BOT_TOKEN: 'xoxb-test', SOCIAL_SLACK_MANUAL_CHANNEL: 'C3', SOCIAL_PROFILE: withProfile(dir, { platforms: { facebook: { publishing: 'manual' } } }) });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.deepEqual(result.calls[2].slice(2), ['--execute', '--item', 'a', '--repeat', '--manual', '--package-dir', join(result.work, 'manual')]);
    assert.match(result.stdout, /Facebook is in manual publishing mode; retry is ignored/);
  });

  it('rejects unsafe values before doing anything', () => {
    const { run } = setup('facebook');
    for (const env of [{ SOCIAL_MODE: 'item' }, { SOCIAL_MODE: 'item', SOCIAL_ITEM: 'a;b' }, { SOCIAL_MODE: 'item', SOCIAL_ITEM: 'a', SOCIAL_REPEAT: 'yes' }, { SOCIAL_MODE: 'sweep', SOCIAL_ITEM: 'a' }, { SOCIAL_MODE: 'resume', SOCIAL_REPEAT: 'true' }, { SOCIAL_MODE: 'sweep', SOCIAL_X_MAX: '0' }, { SOCIAL_MODE: 'sweep', SOCIAL_THREADS_MAX: 'x' }, { SOCIAL_MODE: 'publish' }, { SOCIAL_MODE: 'resume', SOCIAL_RETRY: 'a;b' }, { SOCIAL_MODE: 'resume', SOCIAL_ISSUE: '7x' }, { SOCIAL_MODE: 'approve', SOCIAL_COMMENT_ID: 'x' }, { SOCIAL_MODE: 'sweep', SOCIAL_INSTAGRAM_MAX: '0' }, { SOCIAL_MODE: 'sweep', SOCIAL_LINKEDIN_MAX: 'x' }]) {
      const result = run(env);
      assert.equal(result.status, 1, JSON.stringify(env));
      assert.equal(result.calls.length, 0);
    }
  });
});

describe('rotate-secret.sh', () => {
  const rotate = join(fileURLToPath(new URL('.', import.meta.url)), 'rotate-secret.sh');
  const setupRotate = (ghStatus = 0) => {
    const dir = mkdtempSync(join(tmpdir(), 'social-rotate-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash\necho "$* token=$GH_TOKEN" >> "${dir}/gh.args"\ncat > "${dir}/gh.stdin"\nexit ${ghStatus}\n`);
    chmodSync(join(bin, 'gh'), 0o755);
    const file = join(dir, 'x-refresh-token');
    const run = (env = {}) => spawnSync('bash', [rotate], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, GH_REPO: 'octo/app', GH_TOKEN: 'app-token', SOCIAL_SECRET_NAME: 'X_REFRESH_TOKEN', SOCIAL_SECRET_FILE: file, GITHUB_OUTPUT: join(dir, 'output'), ...env }
    });
    return { dir, file, run };
  };

  it('only warns when an optional value cannot be saved', () => {
    const { dir, file, run } = setupRotate(1);
    writeFileSync(file, 'threads-token');
    const result = run({ SOCIAL_SECRET_NAME: 'THREADS_ACCESS_TOKEN', SOCIAL_SECRET_OPTIONAL: 'true' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /::warning::THREADS_ACCESS_TOKEN was refreshed but the repository secret could not be written.*keeps working until it expires/);
    assert.match(readFileSync(join(dir, 'output'), 'utf8'), /^rotated=failed$/m);
  });

  it('saves the rotated value through stdin, masks it, and deletes the file', () => {
    const { dir, file, run } = setupRotate();
    writeFileSync(file, 'new-refresh\n');
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^::add-mask::new-refresh$/m);
    assert.equal(readFileSync(join(dir, 'gh.args'), 'utf8').trim(), 'secret set X_REFRESH_TOKEN --repo octo/app token=app-token');
    assert.equal(readFileSync(join(dir, 'gh.stdin'), 'utf8'), 'new-refresh');
    assert.equal(existsSync(file), false);
    assert.doesNotMatch(result.stdout.replace(/^::add-mask::.*$/m, ''), /new-refresh/);
    assert.match(readFileSync(join(dir, 'output'), 'utf8'), /^rotated=true$/m);
  });

  it('does nothing when nothing was rotated', () => {
    const { dir, run } = setupRotate();
    const result = run({ GH_TOKEN: '' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(dir, 'gh.args')), false);
    assert.match(readFileSync(join(dir, 'output'), 'utf8'), /^rotated=false$/m);
  });

  it('fails loudly when the value cannot be saved', () => {
    for (const [ghStatus, env, message] of [[0, { GH_TOKEN: '' }, /no GitHub App token with Secrets write/], [1, {}, /::error::X_REFRESH_TOKEN was rotated but the repository secret could not be written/]]) {
      const { dir, file, run } = setupRotate(ghStatus);
      writeFileSync(file, 'new-refresh');
      const result = run(env);
      assert.equal(result.status, 1);
      assert.match(result.stdout, message);
      assert.match(readFileSync(join(dir, 'output'), 'utf8'), /^rotated=failed$/m);
    }
  });

  it('rejects an invalid secret name', () => {
    const { run } = setupRotate();
    assert.equal(run({ SOCIAL_SECRET_NAME: 'x; rm' }).status, 1);
  });
});

describe('secret-age.sh', () => {
  const age = join(fileURLToPath(new URL('.', import.meta.url)), 'secret-age.sh');
  const runAge = (answer, env = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'social-age-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash\necho "$*" >> "${dir}/gh.args"\n${answer}\n`);
    chmodSync(join(bin, 'gh'), 0o755);
    const result = spawnSync('bash', [age], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_REPO: 'octo/app', GH_TOKEN: 'app-token', SOCIAL_SECRET_NAME: 'THREADS_ACCESS_TOKEN', GITHUB_OUTPUT: join(dir, 'output'), ...env } });
    const output = existsSync(join(dir, 'output')) ? readFileSync(join(dir, 'output'), 'utf8') : '';
    return { ...result, output, args: existsSync(join(dir, 'gh.args')) ? readFileSync(join(dir, 'gh.args'), 'utf8').trim() : '' };
  };

  it('reads the update time of the secret metadata and the days left of a 60-day token', () => {
    const updated = new Date(Date.now() - 50.5 * 86400000).toISOString();
    const result = runAge(`echo '${updated}'`);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.args, 'api repos/octo/app/actions/secrets/THREADS_ACCESS_TOKEN --jq .updated_at');
    assert.match(result.output, new RegExp(`^updated-at=${updated}$`, 'm'));
    assert.match(result.output, /^days-left=9$/m);
  });

  it('leaves the age unknown, with a warning, when it cannot be read', () => {
    for (const [answer, env] of [['exit 1', {}], ['echo nonsense', {}], ['echo x', { GH_TOKEN: '' }]]) {
      const result = runAge(answer, env);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /::warning::/);
      assert.match(result.output, /^updated-at=$/m);
      assert.match(result.output, /^days-left=$/m);
    }
  });
});

// A token kept in AWS Secrets Manager (x-token-secret-id, threads-token-secret-id): the stub aws records its arguments,
// answers get-secret-value with AWS_STUB_SECRET and describe-secret with AWS_STUB_CHANGED, and copies the
// put-secret-value file so the test can read what was written.
function setupAws() {
  const dir = mkdtempSync(join(tmpdir(), 'social-aws-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'aws'), `#!/usr/bin/env bash
echo "$*" >> "${dir}/aws.args"
case "$2" in
  get-secret-value) [ -n "\${AWS_STUB_SECRET:-}" ] || exit 254; printf '%s\\n' "$AWS_STUB_SECRET" ;;
  put-secret-value)
    [ "\${AWS_STUB_PUT_FAIL:-}" != 'true' ] || exit 254
    for arg in "$@"; do case "$arg" in file://*) cp "\${arg#file://}" "${dir}/put.json" ;; esac; done
    echo '{"ARN":"arn","Name":"name","VersionId":"v2"}' ;;
  describe-secret) [ -n "\${AWS_STUB_CHANGED:-}" ] || exit 254; printf '%s\\n' "$AWS_STUB_CHANGED" ;;
esac
`);
  chmodSync(join(bin, 'aws'), 0o755);
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash\necho "$*" >> "${dir}/gh.args"\nexit 1\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  const read = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');
  const base = { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, GH_REPO: 'octo/app', GH_TOKEN: '', GITHUB_OUTPUT: join(dir, 'output'), SOCIAL_SECRET_AWS_ID: 'ci/octo/x-token', SOCIAL_SECRET_AWS_REGION: 'sa-east-1', AWS_ACCESS_KEY_ID: 'AKIA', AWS_SECRET_ACCESS_KEY: 'secret', AWS_SESSION_TOKEN: 'session' };
  return { dir, read, base };
}

describe('rotate-secret.sh with an AWS secret', () => {
  const rotate = join(fileURLToPath(new URL('.', import.meta.url)), 'rotate-secret.sh');
  const run = (env = {}) => {
    const aws = setupAws();
    const file = join(aws.dir, 'x-refresh-token');
    writeFileSync(file, 'new-refresh\n');
    const result = spawnSync('bash', [rotate], { encoding: 'utf8', env: { ...process.env, ...aws.base, SOCIAL_SECRET_NAME: 'X_REFRESH_TOKEN', SOCIAL_SECRET_FILE: file, AWS_STUB_SECRET: '{"X_REFRESH_TOKEN":"old-refresh","OTHER":"kept"}', ...env } });
    return { ...result, ...aws, file };
  };

  it('writes the value to the key of the AWS secret through a file, keeps the other keys, and never uses gh', () => {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.read('put.json')), { X_REFRESH_TOKEN: 'new-refresh', OTHER: 'kept' });
    const args = result.read('aws.args').trim().split('\n');
    assert.equal(args[0], 'secretsmanager get-secret-value --region sa-east-1 --secret-id ci/octo/x-token --query SecretString --output text');
    assert.match(args[1], /^secretsmanager put-secret-value --region sa-east-1 --secret-id ci\/octo\/x-token --secret-string file:\/\/\S+\/next$/);
    assert.doesNotMatch(result.read('aws.args'), /new-refresh|old-refresh/);
    assert.equal(result.read('gh.args'), '');
    assert.equal(existsSync(result.file), false);
    assert.equal(existsSync(args[1].split('file://')[1]), false, 'the temporary files are deleted');
    assert.match(result.stdout, /^::add-mask::new-refresh$/m);
    assert.doesNotMatch(result.stdout.replace(/^::add-mask::.*$/m, '') + result.stderr, /new-refresh|old-refresh|kept/);
    assert.match(result.read('output'), /^rotated=true$/m);
  });

  it('fails loudly for X, and only warns for Threads, when the AWS secret cannot be written', () => {
    for (const [env, message] of [
      [{ AWS_ACCESS_KEY_ID: '' }, /could not be assumed/],
      [{ AWS_STUB_SECRET: '' }, /the AWS secret could not be read/],
      [{ AWS_STUB_SECRET: '"text"' }, /is not a JSON object/],
      [{ AWS_STUB_PUT_FAIL: 'true' }, /the AWS secret could not be written/]
    ]) {
      const loud = run(env);
      assert.equal(loud.status, 1, JSON.stringify(env));
      assert.match(loud.stdout, message);
      assert.match(loud.read('output'), /^rotated=failed$/m);
      const optional = run({ ...env, SOCIAL_SECRET_NAME: 'THREADS_ACCESS_TOKEN', SOCIAL_SECRET_OPTIONAL: 'true' });
      assert.equal(optional.status, 0, optional.stderr);
      assert.match(optional.stdout, /::warning::THREADS_ACCESS_TOKEN was refreshed but/);
      assert.equal(optional.read('put.json'), '');
    }
  });

  it('does nothing without a new value', () => {
    const aws = setupAws();
    const result = spawnSync('bash', [rotate], { encoding: 'utf8', env: { ...process.env, ...aws.base, SOCIAL_SECRET_NAME: 'X_REFRESH_TOKEN', SOCIAL_SECRET_FILE: join(aws.dir, 'missing') } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(aws.read('aws.args'), '');
    assert.match(aws.read('output'), /^rotated=false$/m);
  });
});

describe('secret-age.sh with an AWS secret', () => {
  const age = join(fileURLToPath(new URL('.', import.meta.url)), 'secret-age.sh');
  const run = (env = {}) => {
    const aws = setupAws();
    const result = spawnSync('bash', [age], { encoding: 'utf8', env: { ...process.env, ...aws.base, SOCIAL_SECRET_NAME: 'THREADS_ACCESS_TOKEN', ...env } });
    return { ...result, ...aws };
  };

  it('reads LastChangedDate of the AWS secret, metadata only, as UTC ISO time', () => {
    const changed = new Date(Date.now() - 50.5 * 86400000);
    const result = run({ AWS_STUB_CHANGED: changed.toISOString().replace('Z', '000+00:00') });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.read('aws.args').trim(), 'secretsmanager describe-secret --region sa-east-1 --secret-id ci/octo/x-token --query LastChangedDate --output text');
    assert.match(result.read('output'), new RegExp(`^updated-at=${changed.toISOString()}$`, 'm'));
    assert.match(result.read('output'), /^days-left=9$/m);
    assert.equal(result.read('gh.args'), '');
  });

  it('leaves the age unknown, with a warning, when it cannot be read', () => {
    for (const env of [{ AWS_STUB_CHANGED: '' }, { AWS_STUB_CHANGED: 'None' }, { AWS_STUB_CHANGED: 'nonsense' }, { AWS_ACCESS_KEY_ID: '', AWS_STUB_CHANGED: '2026-12-01T10:00:00Z' }]) {
      const result = run(env);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /::warning::/);
      assert.match(result.read('output'), /^updated-at=$/m);
    }
  });
});
