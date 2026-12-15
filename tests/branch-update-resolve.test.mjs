// The resolving agent of Branch Update never holds a token that can push: the App token is created after it ran.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (name) => readFileSync(join(root, '.github', 'workflows', name), 'utf8');
const text = read('branch-update.yml');
const job = text.slice(text.indexOf('\n  resolve:\n'), text.indexOf('\n  resolve-publish:\n'));
const publish = text.slice(text.indexOf('\n  resolve-publish:\n'), text.indexOf('\n  conclude:\n'));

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
    const token = job.indexOf('create-github-app-token');
    const before = job.lastIndexOf('name: Clear secrets from AWS', agent);
    assert.ok(job.indexOf('name: Check settings') < before && /APPLY_APP_PRIVATE_KEY=/.test(job.slice(before, agent)), 'cleared after the settings check');
    const reload = job.lastIndexOf('name: Load secrets from AWS', token);
    assert.ok(agent < reload, 'loaded again only for the token');
    assert.match(job.slice(reload, token), /if: \$\{\{ success\(\) && \(steps\.decide\.outputs\.resolution == 'resolved'\) && inputs\.app-role-to-assume == '' && inputs\.aws-role-to-assume != '' && inputs\.secrets-id != '' \}\}/);
  });

  it('with app-role-to-assume, pushes the resolution from a job that never checks out or runs the agent', () => {
    assert.match(job, /name: Collect the resolution\n\s+if: \$\{\{ inputs\.app-role-to-assume != '' && steps\.decide\.outputs\.resolution == 'resolved' \}\}/);
    assert.match(job, /name: Push the resolution\n\s+id: push\n\s+if: \$\{\{ inputs\.app-role-to-assume == '' && steps\.decide\.outputs\.resolution == 'resolved' \}\}/);
    assert.match(publish, /if: \$\{\{ always\(\) && !cancelled\(\) && inputs\.app-role-to-assume != '' && needs\.resolve\.outputs\.resolution == 'resolved' \}\}/);
    assert.match(publish, /name: \$\{\{ inputs\.app-role-to-assume != '' && inputs\.publish-environment \|\| inputs\.app-role-to-assume == '' && inputs\.environment \|\| '' \}\}/);
    assert.doesNotMatch(publish, /actions\/checkout|ai-harness/);
    assert.match(publish, /git init -q --bare --template=/);
    assert.match(publish, /agent-repository: \$\{\{ steps\.agent\.outputs\.repository \}\}/);
    assert.match(text, /RESULT: \$\{\{ needs\.resolve-publish\.outputs\.result \|\| needs\.resolve\.outputs\.result \|\| needs\.apply\.outputs\.result \}\}/);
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
