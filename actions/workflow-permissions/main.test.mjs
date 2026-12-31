import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkWorkflows, main, missingPermissions } from './main.mjs';
import { parseWorkflow } from './workflow-yaml.mjs';

const WORKFLOWS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.github', 'workflows');
const LIB = 'acme/library/.github/workflows';

const block = (permissions, indent) => {
  if (permissions === undefined) return '';
  if (typeof permissions === 'string') return `${indent}permissions: ${permissions}\n`;
  return `${indent}permissions:\n${Object.entries(permissions).map(([scope, level]) => `${indent}  ${scope}: ${level}\n`).join('')}`;
};
const workflow = (jobs, permissions) => `on: push\n${block(permissions, '')}jobs:\n${Object.entries(jobs).map(([id, job]) => `  ${id}:\n${job.if ? `    if: ${job.if}\n` : ''}${job.uses ? `    uses: ${job.uses}\n` : '    runs-on: ubuntu-latest\n'}${block(job.permissions, '    ')}`).join('')}`;

// `sources` maps a local file name, or `owner/repo/.github/workflows/file@ref`, to its text; `files` are the callers.
async function check(sources, options = {}) {
  const loaded = [];
  const result = await checkWorkflows({
    files: Object.keys(sources).filter((name) => !name.includes('/')),
    load: async ({ repo, file, ref }) => {
      const name = repo ? `${repo}/.github/workflows/${file}@${ref}` : file;
      loaded.push(name);
      if (!(name in sources)) throw new Error('not found.');
      return sources[name];
    },
    ...options
  });
  return { ...result, loaded, messages: result.errors.map((item) => item.message) };
}

describe('missingPermissions', () => {
  const set = (scopes, all = 'none') => ({ all, scopes });

  it('orders none, read, and write, and reads a scope that is not named as none', () => {
    assert.deepEqual(missingPermissions(set({ contents: 'read' }), set({ contents: 'write' })), []);
    assert.deepEqual(missingPermissions(set({ contents: 'none' }), set({})), []);
    assert.deepEqual(missingPermissions(set({ contents: 'write', actions: 'read' }), set({ contents: 'read' })), [
      { scope: 'actions', requested: 'read', granted: 'none' },
      { scope: 'contents', requested: 'write', granted: 'read' }
    ]);
  });

  it('expands read-all and write-all', () => {
    assert.deepEqual(missingPermissions(set({ contents: 'write', actions: 'read' }), set({}, 'read')).map((item) => item.scope), ['contents']);
    assert.deepEqual(missingPermissions(set({}, 'read'), set({}, 'write')), []);
    assert.ok(missingPermissions(set({}, 'read'), set({ contents: 'read' })).some((item) => item.scope === 'issues'));
    assert.equal(missingPermissions(set({}, 'write'), set({}, 'read')).every((item) => item.requested === 'write'), true);
  });
});

describe('checkWorkflows', () => {
  const called = (permissions) => workflow({ gate: { permissions } });

  it('fails a pr-fix caller without actions: read once a job of the called workflow requests it', async () => {
    const grant = { checks: 'write', 'id-token': 'write', issues: 'read', 'pull-requests': 'read' };
    const current = readFileSync(join(WORKFLOWS, 'pr-fix.yml'), 'utf8').replace(/^ +actions: read\n/gm, '');
    const next = current.replace(/(\n {2}gate:\n[\s\S]*?\n {4}permissions:\n)/, '$1      actions: read\n');
    assert.notEqual(next, current);
    const caller = (permissions) => workflow({ fix: { uses: `${LIB}/pr-fix.yml@v4`, permissions } }, '{}');
    const refused = await check({ 'pr-fix.yml': caller(grant), [`${LIB}/pr-fix.yml@v4`]: next });
    assert.equal(refused.messages.length, 1);
    assert.match(refused.messages[0], /job 'fix' calls 'acme\/library\/\.github\/workflows\/pr-fix\.yml@v4', but its job 'gate' requests 'actions: read' and is only allowed 'actions: none'/);
    assert.deepEqual([refused.errors[0].file, refused.errors[0].line], ['.github/workflows/pr-fix.yml', 4]);
    assert.deepEqual((await check({ 'pr-fix.yml': caller({ ...grant, actions: 'read' }), [`${LIB}/pr-fix.yml@v4`]: next })).messages, []);
    assert.deepEqual((await check({ 'pr-fix.yml': caller(grant), [`${LIB}/pr-fix.yml@v4`]: current })).messages, []);
  });

  it('lets the job permissions replace the workflow permissions instead of adding to them', async () => {
    const run = (job, root) => check({ 'a.yml': workflow({ go: { uses: './.github/workflows/b.yml', permissions: job } }, root), 'b.yml': called({ contents: 'read', actions: 'read' }) });
    assert.match((await run({ actions: 'read' }, { contents: 'write' })).messages[0], /requests 'contents: read'/);
    assert.deepEqual((await run(undefined, { contents: 'write', actions: 'write' })).messages, []);
    assert.match((await run('{}', 'write-all')).messages[0], /'actions: none, contents: none'/);
    assert.deepEqual((await run('read-all')).messages, []);
  });

  it('counts every job of the called workflow, conditional ones and its root permissions included', async () => {
    const uses = './.github/workflows/b.yml';
    const caller = workflow({ go: { uses, permissions: { contents: 'read' } } });
    const conditional = await check({ 'a.yml': caller, 'b.yml': workflow({ ok: {}, never: { if: 'false', permissions: { issues: 'write' } } }) });
    assert.match(conditional.messages[0], /its job 'never' requests 'issues: write'/);
    const root = await check({ 'a.yml': caller, 'b.yml': workflow({ ok: { permissions: '{}' } }, { packages: 'read' }) });
    assert.match(root.messages[0], /the workflow requests 'packages: read'/);
    assert.deepEqual((await check({ 'a.yml': caller, 'b.yml': workflow({ ok: {} }) })).messages, []);
  });

  it('follows nested workflows with the permissions of each level', async () => {
    const nested = await check({
      'a.yml': workflow({ go: { uses: `${LIB}/b.yml@v1`, permissions: { contents: 'read' } } }),
      [`${LIB}/b.yml@v1`]: workflow({ inherits: { uses: './.github/workflows/c.yml' } }),
      [`${LIB}/c.yml@v1`]: called({ actions: 'read' })
    });
    assert.deepEqual(nested.loaded, ['a.yml', `${LIB}/b.yml@v1`, `${LIB}/c.yml@v1`]);
    assert.match(nested.messages[0], /library\/\.github\/workflows\/b\.yml@v1: job 'inherits' calls '\.\/\.github\/workflows\/c\.yml', but its job 'gate' requests 'actions: read'/);
    assert.equal(nested.errors[0].file, '.github/workflows/a.yml');
    const narrowed = await check({
      'a.yml': workflow({ go: { uses: './.github/workflows/b.yml', permissions: 'write-all' } }),
      'b.yml': workflow({ narrows: { uses: './.github/workflows/c.yml', permissions: { contents: 'read' } } }),
      'c.yml': called({ actions: 'read' })
    });
    assert.equal(narrowed.messages.length, 1);
  });

  it('reports a caller on the default token apart, with what it needs', async () => {
    const result = await check({ 'a.yml': workflow({ go: { uses: './.github/workflows/b.yml' } }), 'b.yml': workflow({ one: { permissions: { contents: 'read' } }, two: { permissions: { contents: 'write' } } }) });
    assert.deepEqual(result.messages, []);
    assert.match(result.unknown[0].message, /without 'permissions'.*requests 'contents: write'/);
  });

  it('never passes a workflow it cannot read or a reference it does not understand', async () => {
    const caller = (uses) => workflow({ go: { uses, permissions: 'write-all' } });
    assert.match((await check({ 'a.yml': caller(`${LIB}/gone.yml@v1`) })).messages[0], /was not checked: cannot read acme\/library.*not found/);
    assert.match((await check({ 'a.yml': caller('./.github/workflows/gone.yml') })).messages[0], /was not checked: cannot read/);
    assert.match((await check({ 'a.yml': caller(`${LIB}/b.yml`) })).messages[0], /not a reusable workflow reference/);
    assert.match((await check({ 'a.yml': caller(`${LIB}/b.yml@v1`), [`${LIB}/b.yml@v1`]: 'name: x\n' })).messages[0], /has no jobs/);
    assert.match((await check({ 'a.yml': 'jobs: {}\n' })).messages[0], /cannot check \.github\/workflows\/a\.yml/);
  });

  it('stops at loops and at more than ten levels', async () => {
    const link = (file) => workflow({ next: { uses: `./.github/workflows/${file}`, permissions: '{}' } });
    const loop = await check({ 'a.yml': link('b.yml'), 'b.yml': link('a.yml') });
    assert.match(loop.messages[0], /in a loop: .*a\.yml -> .*b\.yml -> .*a\.yml/);
    const chain = (levels) => Object.fromEntries(Array.from({ length: levels }, (_, index) => [`${LIB}/w${index + 1}.yml@v1`, index + 1 === levels ? workflow({ end: {} }) : link(`w${index + 2}.yml`)]));
    const start = workflow({ go: { uses: `${LIB}/w1.yml@v1`, permissions: '{}' } });
    assert.deepEqual((await check({ 'a.yml': start, ...chain(9) })).messages, []);
    assert.match((await check({ 'a.yml': start, ...chain(10) })).messages[0], /more than 10 levels/);
  });

  it('reads references to its own repository from the checkout when asked', async () => {
    const sources = { 'a.yml': workflow({ go: { uses: `${LIB}/b.yml@v1`, permissions: '{}' } }), 'b.yml': called({ actions: 'read' }), [`${LIB}/b.yml@v1`]: called('{}') };
    assert.equal((await check(sources, { ownRepository: 'Acme/Library', ownReferences: 'checkout' })).messages.length, 1);
    assert.equal((await check(sources, { ownRepository: 'acme/library' })).messages.length, 0);
  });
});

describe('main', () => {
  const run = async (files, fetchImpl, env = {}) => {
    const root = mkdtempSync(join(tmpdir(), 'workflow-permissions-'));
    const lines = [];
    try {
      mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
      for (const [name, text] of Object.entries(files)) writeFileSync(join(root, '.github', 'workflows', name), text);
      const code = await main({ WORKFLOW_PERMISSIONS_TOKEN: 'secret-token', GITHUB_REPOSITORY: 'acme/app', ...env }, { root, log: (line) => lines.push(line), fetchImpl });
      return { code, output: lines.join('\n') };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const caller = (permissions) => ({ 'a.yml': workflow({ go: { uses: `${LIB}/b.yml@feat/x`, permissions } }) });
  const json = (status, data) => new Response(JSON.stringify(data), { status });

  it('reads a remote workflow with the token at its ref and fails with an annotation', async () => {
    const requests = [];
    const fetchImpl = async (url, options) => {
      requests.push([url, options.headers.authorization]);
      return json(200, { type: 'file', encoding: 'base64', content: Buffer.from(workflow({ x: { permissions: { actions: 'read' } } })).toString('base64') });
    };
    const result = await run(caller('{}'), fetchImpl);
    assert.deepEqual(requests, [['https://api.github.com/repos/acme/library/contents/.github/workflows/b.yml?ref=feat%2Fx', 'Bearer secret-token']]);
    assert.equal(result.code, 1);
    assert.match(result.output, /^::error file=\.github\/workflows\/a\.yml,line=3,title=Workflow permissions::/);
    assert.equal((await run(caller({ actions: 'read' }), fetchImpl)).code, 0);
    const unset = await run(caller(), fetchImpl);
    assert.equal(unset.code, 0);
    assert.match(unset.output, /^::warning /);
  });

  it('fails with the reason when the token cannot read the workflow', async () => {
    for (const [status, reason] of [[404, /the token cannot read acme\/library/], [403, /access refused/]]) {
      const result = await run(caller('write-all'), async () => json(status, { message: 'No access' }));
      assert.equal(result.code, 1);
      assert.match(result.output, reason);
      assert.doesNotMatch(result.output, /secret-token/);
    }
  });

  it('fails without workflow files or with an invalid input', async () => {
    assert.equal((await run({})).code, 1);
    assert.equal((await run(caller('{}'), undefined, { WORKFLOW_PERMISSIONS_OWN_REFERENCES: 'local' })).code, 1);
  });
});

describe('parseWorkflow', () => {
  const permissionsOf = (text) => parseWorkflow(`${text}\njobs:\n  a:\n    runs-on: x\n`).permissions;

  it('reads block, inline, quoted, commented, and aliased permissions', () => {
    const expected = { all: 'none', scopes: { contents: 'read', actions: 'write' } };
    assert.deepEqual(permissionsOf('permissions:\n  # why\n  contents: read # note\n\n  "actions": \'write\''), expected);
    assert.deepEqual(permissionsOf('permissions: { contents: read, actions: write } # note'), expected);
    assert.deepEqual(permissionsOf('permissions: {\n  contents: read,\n  actions: write,\n}'), expected);
    assert.deepEqual(permissionsOf('permissions: {}'), { all: 'none', scopes: {} });
    const aliased = parseWorkflow('jobs:\n  a:\n    permissions: &p\n      contents: read\n      actions: write\n  b:\n    permissions: *p\n');
    assert.deepEqual(aliased.jobs.map((job) => job.permissions), [expected, expected]);
  });

  it('takes only the job keys, not text or steps that look like them', () => {
    const { jobs } = parseWorkflow([
      '---', 'on: [push,', '  pull_request', ']', 'env:', '  permissions: x', 'jobs:', '  a:', '    needs: [', '      b', '    ]', '    steps:', '    - uses: x/y@v1',
      '      run: |', '        permissions: write-all', '        uses: z', '', '    permissions: read-all', '  b:', '    uses: "o/r/.github/workflows/x.yml@v1" # pinned'
    ].join('\r\n'));
    assert.deepEqual(jobs.map(({ id, permissions, uses }) => [id, permissions?.all, uses]), [['a', 'read', null], ['b', undefined, 'o/r/.github/workflows/x.yml@v1']]);
  });

  it('refuses what it does not read instead of guessing', () => {
    for (const text of [
      'permissions:', 'permissions: all', 'permissions: ${{ inputs.p }}', 'permissions: *missing', 'permissions:\n  contents: admin',
      'permissions:\n  contents:', 'permissions:\n  <<: *base', 'permissions:\n\tcontents: read', 'permissions: {contents: read',
      'permissions:\n  contents: read\n  contents: write', 'permissions: {}\npermissions: {}', '? a\n: b', '---\na: b\n---'
    ]) assert.throws(() => permissionsOf(text), /line \d+|unsupported/, text);
    assert.throws(() => parseWorkflow('jobs: {a: {uses: x}}'), /block mapping/);
    assert.throws(() => parseWorkflow('jobs:\n  a: {uses: x}'), /block mapping/);
    assert.throws(() => parseWorkflow('jobs:\n  a:\n    uses: >-\n      x'), /one-line/);
  });

  const python = spawnSync('python3', ['-c', 'import yaml']).status === 0;
  it('reads the same as a YAML parser in every workflow of this repository', { skip: python ? false : 'PyYAML is not installed' }, () => {
    const files = readdirSync(WORKFLOWS).filter((name) => name.endsWith('.yml')).map((name) => join(WORKFLOWS, name));
    const script = 'import json, sys, yaml\nprint(json.dumps([(lambda d: [d.get("permissions"), [[k, j.get("permissions"), j.get("uses")] for k, j in d["jobs"].items()]])(yaml.safe_load(open(p))) for p in sys.argv[1:]]))';
    const expected = JSON.parse(spawnSync('python3', ['-c', script, ...files], { encoding: 'utf8' }).stdout);
    const plain = (value) => value && (value.all === 'none' ? value.scopes : `${value.all}-all`);
    const actual = files.map((file) => {
      const parsed = parseWorkflow(readFileSync(file, 'utf8'));
      return [plain(parsed.permissions), parsed.jobs.map((job) => [job.id, plain(job.permissions), job.uses])];
    });
    assert.deepEqual(actual, expected);
  });
});
