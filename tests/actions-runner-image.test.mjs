// The public actions-runner image installs pinned tools only: no copied files, no secrets, and a SHA-256 per
// architecture for every downloaded tool.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dockerfile = readFileSync(join(root, 'images', 'actions-runner', 'Dockerfile'), 'utf8');
const lines = dockerfile.split('\n').filter((line) => !line.trimStart().startsWith('#'));
const args = Object.fromEntries(
  lines
    .map((line) => line.match(/^ARG ([A-Z0-9_]+)(?:=(.*))?$/))
    .filter(Boolean)
    .map(([, name, value]) => [name, value ?? '']),
);

describe('actions-runner image', () => {
  it('copies no files into the image', () => {
    assert.deepEqual(lines.filter((line) => /^(COPY|ADD)\b/.test(line)), []);
  });

  it('takes no secret, token, or password build argument or environment variable', () => {
    const declared = lines.filter((line) => /^(ARG|ENV)\b/.test(line));
    assert.deepEqual(declared.filter((line) => /SECRET|TOKEN|PASSWORD|KEY/i.test(line)), []);
  });

  it('pins every downloaded tool to a version with a checksum per architecture', () => {
    const tools = Object.keys(args)
      .filter((name) => name.endsWith('_VERSION') && name !== 'RUNNER_VERSION')
      .map((name) => name.replace(/_VERSION$/, ''));
    assert.ok(tools.length >= 6, `expected the downloaded tools, found ${tools.join(', ')}`);
    for (const tool of tools) {
      assert.match(args[`${tool}_VERSION`], /^\d+\.\d+\.\d+$/, `${tool}_VERSION`);
      for (const arch of ['AMD64', 'ARM64']) {
        assert.match(args[`${tool}_SHA256_${arch}`] ?? '', /^[0-9a-f]{64}$/, `${tool}_SHA256_${arch}`);
      }
    }
  });

  it('pins the runner base image and switches back to the runner user', () => {
    assert.match(args.RUNNER_VERSION, /^\d+\.\d+\.\d+$/);
    assert.match(dockerfile, /^FROM ghcr\.io\/actions\/actions-runner:\$\{RUNNER_VERSION\}$/m);
    assert.equal(lines.filter((line) => /^USER /.test(line)).at(-1), 'USER runner');
  });
});
