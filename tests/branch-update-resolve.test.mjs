// The resolving agent of Branch Update never holds a token that can push: the App token is created after it ran.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (name) => readFileSync(join(root, '.github', 'workflows', name), 'utf8');
const text = read('branch-update.yml');
const job = text.slice(text.indexOf('\n  resolve:\n'), text.indexOf('\n  conclude:\n'));

describe('branch-update resolve job', () => {
  it('runs the agent with read permissions and no persisted credentials', () => {
    assert.match(job, /permissions:\n\s+contents: read\n\s+id-token: write\n\s+pull-requests: read/);
    assert.match(job, /persist-credentials: false/);
    assert.match(job, /ref: \$\{\{ needs\.inspect\.outputs\.target-sha \}\}/);
    const agent = job.slice(job.indexOf('name: Resolve the update'), job.indexOf('name: Read the resolution'));
    assert.match(agent, /github-token: \$\{\{ github\.token \}\}/);
    assert.doesNotMatch(agent, /app-token|APP_PRIVATE_KEY/);
  });

  it('keeps the App keys loaded from AWS out of the environment while the agent runs', () => {
    const agent = job.indexOf('name: Resolve the update');
    const cleared = job.indexOf('name: Clear app private keys before the agent');
    const reload = job.indexOf('name: Load app private keys from AWS');
    assert.ok(job.indexOf('name: Check settings') < cleared && cleared < agent, 'cleared after the settings check');
    assert.ok(agent < reload && reload < job.indexOf('create-github-app-token'), 'loaded again only for the token');
    assert.match(job.slice(reload, job.indexOf('create-github-app-token')), /if: \$\{\{ steps\.decide\.outputs\.resolution == 'resolved' && inputs\.aws-role-to-assume != '' && inputs\.secrets-id != '' \}\}/);
  });

  it('creates the App token after the agent, with workflows write only when the caller allows it', () => {
    assert.ok(job.indexOf('create-github-app-token') > job.indexOf('name: Resolve the update'));
    assert.match(job, /permission-workflows: \$\{\{ inputs\.app-token-permission-workflows \}\}/);
    assert.ok(job.indexOf('command: resolve-push') > job.indexOf('create-github-app-token'));
  });

  it('runs only for a conflict or an unsafe verdict, never on a dry run, and is off by default', () => {
    assert.match(job, /inputs\.resolve-conflicts && !inputs\.dry-run && \(needs\.apply\.outputs\.result == 'conflict' \|\| needs\.apply\.outputs\.result == 'unsafe'\)/);
    assert.match(text, /resolve-conflicts:\n(?:.*\n)*?\s+type: boolean\n\s+default: false/);
    assert.match(text, /continue-on-error: \$\{\{ inputs\.resolve-conflicts && !inputs\.dry-run \}\}/);
  });

  it('passes the comment instructions to both steps of /branch-update, and the resolve inputs', () => {
    const command = read('branch-update-command.yml');
    assert.equal([...command.matchAll(/instructions: \$\{\{ needs\.command\.outputs\.instructions \}\}/g)].length, 2);
    assert.equal([...command.matchAll(/resolve-conflicts: \$\{\{ inputs\.resolve-conflicts \}\}/g)].length, 2);
    assert.match(command, /resolve-conflicts:\n(?:.*\n)*?\s+type: boolean\n\s+default: false/);
    assert.match(text, /instructions: \$\{\{ inputs\.instructions \}\}/);
  });
});
