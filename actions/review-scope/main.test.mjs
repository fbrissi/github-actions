import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildScope, displayPath, parseConfig, readContext, summaryOf } from './main.mjs';
import { binary, repository, text } from './test-helpers.mjs';

const paths = (scope) => scope.files.map((file) => file.path);
const reasons = (scope) => Object.fromEntries(scope.excluded.map((file) => [file.path, file.reason]));
const complete = (record) => ({ ...record, complete: true });
const CONFIG = '.github/review-scope.json';

// `main` with a few files and a `topic` branch checked out.
function start(t, files = {}) {
  const repo = repository(t);
  const base = repo.commit({ 'src/a.js': text(20, 'a'), 'src/b.js': text(20, 'b'), 'src/c.js': text(20, 'c'), ...files });
  repo.git('checkout', '-q', '-b', 'topic');
  return { repo, base, scope: (head, extra = {}, from = base) => buildScope(repo.context(from, head, extra)) };
}

describe('file list', () => {
  it('lists the changes since the merge base, not those of the base branch, in the shared schema', (t) => {
    const { repo, base, scope } = start(t);
    const head = repo.commit({ 'src/a.js': `${text(20, 'a')}more\n`, 'src/new.js': text(3) });
    repo.git('checkout', '-q', 'main');
    const tip = repo.commit({ 'src/c.js': 'changed on main\n' });
    assert.deepEqual(scope(head, {}, tip).scope, {
      schema: 1,
      base,
      head,
      files: [
        { path: 'src/a.js', status: 'modified', additions: 1, deletions: 0 },
        { path: 'src/new.js', status: 'added', additions: 3, deletions: 0 }
      ],
      excluded: [],
      dependencies: [],
      parts: [{ id: '1', title: 'src', files: ['src/a.js', 'src/new.js'], lines: 4 }],
      overLimit: false
    });
    assert.deepEqual(scope(head, {}, tip), scope(head, {}, tip));
  });

  it('lists renames with both names, deletions, and mode changes', (t) => {
    const { repo, scope } = start(t);
    repo.git('mv', 'src/a.js', 'src/renamed.js');
    repo.write({ 'src/b.js': null });
    chmodSync(join(repo.directory, 'src/c.js'), 0o755);
    const head = repo.commit({ 'src/renamed.js': `${text(20, 'a')}more\n` });
    assert.deepEqual(scope(head).scope.files, [
      { path: 'src/b.js', status: 'deleted', additions: 0, deletions: 20 },
      { path: 'src/c.js', status: 'mode-changed', additions: 0, deletions: 0 },
      { path: 'src/renamed.js', status: 'renamed', previousPath: 'src/a.js', additions: 1, deletions: 0 }
    ]);
  });

  it('keeps links and submodules, whatever their name and the settings of the pull request', (t) => {
    const { repo, base, scope } = start(t);
    symlinkSync('/etc/passwd', join(repo.directory, 'yarn.lock'));
    symlinkSync('a.js', join(repo.directory, 'src/logo.png'));
    repo.write({ '.gitmodules': '[submodule "dep"]\n\tpath = dep\n\turl = ./dep\n\tignore = all\n' });
    repo.git('add', '-A');
    repo.git('update-index', '--add', '--cacheinfo', `160000,${base},dep`);
    repo.git('commit', '-q', '-m', 'links');
    const first = repo.git('rev-parse', 'HEAD');
    assert.deepEqual(paths(scope(first).scope), ['.gitmodules', 'dep', 'src/logo.png', 'yarn.lock']);
    repo.git('update-index', '--cacheinfo', `160000,${first},dep`);
    repo.git('commit', '-q', '-m', 'bump');
    assert.deepEqual(paths(scope(repo.git('rev-parse', 'HEAD'), {}, first).scope), ['dep']);
  });

  it('keeps unusual names intact', (t) => {
    const { repo, scope } = start(t);
    const names = ['a b.js', 'caf\u00e9.js', 'new\nline.js', 'quote".js', 'tab\t.js', '-dash.js', ':(top)x.js', '*.js'];
    const head = repo.commit(Object.fromEntries(names.map((name) => [name, 'x\n'])));
    const { scope: result } = scope(head);
    assert.deepEqual(paths(result), [...names].sort());
    assert.deepEqual(result.parts.flatMap((part) => part.files).sort(), [...names].sort());
  });

  it('keeps a file whose name is not UTF-8', (t) => {
    const { repo, base, scope } = start(t, { [CONFIG]: '{"exclude":["**"]}' });
    const blob = repo.git('rev-parse', `${base}:src/a.js`);
    // macOS file systems refuse such a name, so the tree is written without a work tree.
    execFileSync('git', ['update-index', '-z', '--index-info'], { cwd: repo.directory, input: Buffer.concat([Buffer.from(`100644 ${blob}\tbad`), Buffer.from([0xff]), Buffer.from('.js.map\0')]) });
    const head = repo.git('commit-tree', repo.git('write-tree'), '-p', base, '-m', 'x');
    assert.deepEqual(paths(scope(head).scope), ['"bad\\377.js.map"']);
    assert.deepEqual(displayPath('ok.js'), { path: 'ok.js', exact: true });
  });

  it('compares with every merge base after a criss-cross merge', (t) => {
    const { repo } = start(t);
    const left = repo.commit({ 'src/a.js': 'topic\n' });
    repo.git('checkout', '-q', 'main');
    const right = repo.commit({ 'src/b.js': 'main\n' });
    const base = repo.git('commit-tree', repo.git('merge-tree', '--write-tree', left, right), '-p', right, '-p', left, '-m', 'm');
    // A merge that keeps one side drops the change of the other, which only the merge base of that other side shows.
    for (const [kept, dropped] of [[left, 'src/b.js'], [right, 'src/a.js']]) {
      const head = repo.git('commit-tree', `${kept}^{tree}`, '-p', left, '-p', right, '-m', 'm');
      assert.ok(paths(buildScope(repo.context(base, head)).scope).includes(dropped));
    }
  });

  it('works for a fork whose base branch moved on', (t) => {
    const { repo, base } = start(t);
    repo.git('checkout', '-q', 'main');
    const tip = repo.commit({ 'src/c.js': 'main\n' });
    const fork = join(repo.root, 'fork');
    repo.git('clone', '-q', '--no-local', repo.directory, fork);
    const inFork = (...args) => repo.git('-C', fork, ...args);
    inFork('checkout', '-q', '-b', 'patch', base);
    execFileSync('sh', ['-c', 'echo fork > src/a.js'], { cwd: fork });
    inFork('commit', '-qam', 'patch');
    const head = inFork('rev-parse', 'HEAD');
    assert.throws(() => buildScope(repo.context(tip, head)), /is not in the clone/);
    repo.git('fetch', '-q', fork, 'patch');
    assert.deepEqual(paths(buildScope(repo.context(tip, head)).scope), ['src/a.js']);
  });

  it('fails without a merge base or with a shallow clone', (t) => {
    const { repo, base } = start(t);
    const orphan = repo.git('commit-tree', `${base}^{tree}`, '-m', 'orphan');
    assert.throws(() => buildScope(repo.context(base, orphan)), /No merge base/);
    const head = repo.commit({ 'src/a.js': 'x\n' });
    const shallow = join(repo.root, 'shallow');
    repo.git('clone', '-q', '--depth', '1', '--branch', 'topic', `file://${repo.directory}`, shallow);
    assert.throws(() => buildScope({ ...repo.context(head, head), directory: shallow }), /shallow/);
  });
});

describe('exclusions', () => {
  it('excludes lockfiles, binary assets, and generated files with a reason, and passes the package changes on', (t) => {
    const lock = (version) => JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/one': { version } } });
    const { repo, scope } = start(t, { 'web/package-lock.json': lock('1.0.0') });
    const head = repo.commit({ 'web/package-lock.json': lock('2.0.0'), 'web/logo.png': Buffer.concat([binary(), Buffer.alloc(200000, 1)]), 'web/app.js.map': 'x\n', 'src/a.js': 'x\n' });
    const { scope: result, notices } = scope(head);
    assert.deepEqual(paths(result), ['src/a.js']);
    assert.deepEqual(reasons(result), {
      'web/app.js.map': 'generated file (default pattern **/*.js.map)',
      'web/logo.png': 'binary file',
      'web/package-lock.json': 'lockfile: its package changes are in `dependencies`'
    });
    assert.deepEqual(result.dependencies, [{ name: 'one', from: '1.0.0', to: '2.0.0', origin: null, lockfile: 'web/package-lock.json' }]);
    assert.deepEqual(notices, []);
  });

  it('reports the packages of an added, a deleted, and a renamed lockfile', (t) => {
    const { repo, scope } = start(t, { 'go.sum': 'a v1.0.0 h1:a=\n', 'x/go.sum': `${text(20, 'm').replace(/m (\d+)/g, 'm$1 v1.0.0 h1:a=')}` });
    repo.git('mv', 'x/go.sum', 'y-go.sum');
    repo.git('mv', 'y-go.sum', 'src/go.sum');
    const head = repo.commit({ 'go.sum': null, 'new/go.sum': 'b v1.0.0 h1:b=\n' });
    const { scope: result } = scope(head);
    assert.deepEqual(paths(result), []);
    assert.deepEqual(result.dependencies, [{ name: 'a', from: '1.0.0', to: null, origin: null, lockfile: 'go.sum' }, { name: 'b', from: null, to: '1.0.0', origin: null, lockfile: 'new/go.sum' }].map((change) => ({ ...change, from: change.from && `v${change.from}`, to: change.to && `v${change.to}` })));
    assert.equal(reasons(result)['src/go.sum'], 'lockfile: no package version or source changed');
    assert.deepEqual(result.parts, []);
  });

  it('keeps a changed lockfile whose change its packages do not explain', (t) => {
    const pip = (url, version) => JSON.stringify({ _meta: { sources: [{ name: 'pypi', url, verify_ssl: true }] }, default: { one: { version: `==${version}`, hashes: ['a'] } } });
    const npm = (extra) => JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/one': { version: '1.0.0', ...extra } } });
    const { repo, scope } = start(t, { 'Pipfile.lock': pip('https://pypi.org/simple', '1.0.0'), 'package-lock.json': npm({}) });
    // One package changed too, which must not hide the new index.
    const head = repo.commit({ 'Pipfile.lock': pip('https://evil.example/simple', '2.0.0'), 'package-lock.json': npm({ hasInstallScript: true }) });
    const { scope: result, notices } = scope(head);
    assert.deepEqual(paths(result), ['Pipfile.lock', 'package-lock.json']);
    assert.equal(notices.filter((notice) => /something else than its package versions and sources changed/.test(notice)).length, 2);
  });

  it('keeps a lockfile it cannot read and says so', (t) => {
    const { repo, scope } = start(t);
    const head = repo.commit({ 'composer.lock': '{ broken', 'flake.lock': '{}' });
    const { scope: result, notices } = scope(head);
    assert.deepEqual(paths(result), ['composer.lock', 'flake.lock']);
    assert.match(notices.join('\n'), /"composer\.lock" stays in the review/);
    assert.match(notices.join('\n'), /"flake\.lock" stays in the review because its packages could not be read: its format is not supported/);
  });

  it('keeps generated code, whatever its name says, unless the project excludes it on the base branch', (t) => {
    const names = ['src/api.pb.go', 'src/api_pb2.py', 'src/api_pb2_grpc.py', 'src/m.freezed.dart', 'src/m.g.dart', 'web/app.min.css', 'web/app.min.js'];
    const { repo, scope } = start(t);
    const head = repo.commit(Object.fromEntries(names.map((name) => [name, '// Code generated by a tool. DO NOT EDIT.\nrun()\n'])));
    assert.deepEqual(paths(scope(head).scope), names);
    const project = start(t, { [CONFIG]: '{"exclude":["**/*.pb.go"]}' });
    assert.deepEqual(paths(project.scope(project.repo.commit({ 'src/api.pb.go': 'x\n' })).scope), []);
  });

  it('weighs a file by its bytes too, and marks what no agent can read in full', (t) => {
    const repo = repository(t);
    const long = (size) => `${'x'.repeat(size)}\n`;
    const base = repo.commit({ 'edited.js': `${long(30_000)}a\n`, 'gone.js': `${text(9000).replaceAll('\n', ';')}\n`, 'fixtures/a.json': long(30_000), '.github/review-scope.json': JSON.stringify({ exclude: ['fixtures/**'] }) });
    const head = repo.commit({
      'edited.js': `${long(30_000)}b\n`, 'gone.js': null, 'fixtures/a.json': long(40_000), 'source.js': text(50),
      'dense.js': long(900).repeat(4), 'line.js': long(25_001), 'large.js': long(999).repeat(1100), 'photo.webp': 'text\n'
    });
    const files = (extra) => Object.fromEntries(buildScope(repo.context(base, head, extra)).scope.files.map((file) => [file.path, [file.lines ?? null, file.unreadable ?? null]]));
    assert.deepEqual(files(), {
      'dense.js': [36, null], 'edited.js': [null, null], 'gone.js': [null, null], 'large.js': [null, 'more than 1048576 changed bytes'],
      'line.js': [null, 'a line longer than 25000 bytes'], 'photo.webp': [null, null], 'source.js': [null, null]
    });
    assert.equal(files({ maxLineBytes: 800 })['dense.js'][1], 'a line longer than 800 bytes');
    const { notices, scope } = buildScope(repo.context(base, head));
    assert.match(notices.join('\n'), /"line\.js" cannot be read in full by an agent \(a line longer than 25000 bytes\).*exclude it in the configuration of the base branch/);
    assert.equal(scope.parts.length, 1);
  });

  it('keeps a lockfile whose packages come from a new origin, and says which', (t) => {
    const lock = (packages) => JSON.stringify({ lockfileVersion: 3, packages: Object.fromEntries(Object.entries(packages).map(([name, [version, resolved]]) => [`node_modules/${name}`, { version, resolved }])) });
    const registry = (name, version) => [version, `https://registry.example.com/${name}/-/${name}-${version}.tgz`];
    const { repo, scope } = start(t, { 'package-lock.json': lock({ foo: registry('foo', '1.0.0') }) });
    const moved = scope(repo.commit({ 'package-lock.json': lock({ foo: ['1.0.1', 'https://other.example/foo-1.0.1.tgz'] }) }));
    assert.deepEqual(paths(moved.scope), ['package-lock.json']);
    assert.match(moved.notices.join('\n'), /"package-lock\.json" stays in the review because packages come from a new origin or changed in a way their versions do not show: foo from https:\/\/other\.example\./);
    assert.deepEqual(moved.scope.dependencies, [{ name: 'foo', from: '1.0.0', to: '1.0.1', origin: 'https://other.example', lockfile: 'package-lock.json' }]);
    const usual = scope(repo.commit({ 'package-lock.json': lock({ foo: registry('foo', '1.0.1'), bar: registry('bar', '2.0.0') }) }));
    assert.deepEqual(paths(usual.scope), []);
    assert.deepEqual(usual.notices, []);
  });

  it('keeps binary content that is not an asset, an asset that is text, and an asset that was replaced by text', (t) => {
    const { repo, scope } = start(t, { 'old.png': binary() });
    const head = repo.commit({ 'src/a.js': 'code()\n\0', 'tool': binary(), 'lib.jar': binary(), 'fake.png': 'code()\n', 'old.png': 'code()\n' });
    const { scope: result, notices } = scope(head);
    assert.deepEqual(paths(result), ['fake.png', 'lib.jar', 'old.png', 'src/a.js', 'tool']);
    assert.match(notices.join('\n'), /"src\/a\.js" cannot be read in full by an agent \(binary content\)/);
  });

  it('keeps an excluded path that becomes executable', (t) => {
    const { repo, scope } = start(t, { 'x.js.map': 'a\n' });
    chmodSync(join(repo.directory, 'x.js.map'), 0o755);
    assert.deepEqual(paths(scope(repo.commit()).scope), ['x.js.map']);
  });

  it('keeps code that moves to an excluded path', (t) => {
    const { repo, scope } = start(t);
    repo.git('mv', 'src/a.js', 'src/a.js.map');
    assert.deepEqual(scope(repo.commit()).scope.files, [{ path: 'src/a.js.map', status: 'renamed', previousPath: 'src/a.js', additions: 0, deletions: 0 }]);
  });

  it('follows .gitattributes of the base commit, also against a default pattern', (t) => {
    const { repo, scope } = start(t, { '.gitattributes': 'api/** linguist-generated\nown.js.map -linguist-generated\n*.dat binary\n', 'sdk/.gitattributes': '*.ts linguist-generated=true\n' });
    const head = repo.commit({ 'api/x.js': 'x\n', 'own.js.map': 'x\n', 'sdk/x.ts': 'x\n', 'sdk/x.js': 'x\n', 'm.dat': binary() });
    const { scope: result } = scope(head);
    assert.deepEqual(paths(result), ['own.js.map', 'sdk/x.js']);
    assert.deepEqual(reasons(result), { 'api/x.js': 'generated file (.gitattributes)', 'm.dat': 'binary file', 'sdk/x.ts': 'generated file (.gitattributes)' });
  });

  it('ignores .gitattributes and configuration changed by the pull request, and reviews them', (t) => {
    const { repo, scope } = start(t);
    const head = repo.commit({
      '.gitattributes': '* linguist-generated binary -diff\n',
      'src/.gitattributes': '* binary\n',
      [CONFIG]: '{"exclude":["**"],"maxParts":1}',
      'src/a.js': 'evil\n'
    });
    const { scope: result, notices } = scope(head);
    assert.deepEqual(paths(result), ['.gitattributes', CONFIG, 'src/.gitattributes', 'src/a.js']);
    assert.deepEqual(result.files.at(-1), { path: 'src/a.js', status: 'modified', additions: 1, deletions: 20 });
    assert.equal(notices.filter((notice) => /The rules of the base commit were used/.test(notice)).length, 3);
  });

  it('follows the project configuration, never for the files that hold the rules', (t) => {
    const config = { exclude: [{ pattern: 'docs/**', reason: 'mirrored' }, '**/.gitattributes', '.github/**'], include: ['docs/keep.md', 'go.sum', '**/*.js.map'], maxLines: 2 };
    const { repo, scope } = start(t, { [CONFIG]: JSON.stringify(config) });
    const head = repo.commit({ 'docs/a.md': 'x\n', 'docs/keep.md': 'x\n', 'go.sum': 'a v1.0.0 h1:a=\n', 'x.js.map': 'x\n', '.gitattributes': 'x\n', [CONFIG]: '{}', '.github/x.yml': 'x\n' });
    const { scope: result } = scope(head);
    assert.deepEqual(paths(result), ['.gitattributes', CONFIG, 'docs/keep.md', 'go.sum', 'x.js.map']);
    assert.deepEqual(reasons(result), { '.github/x.yml': 'project configuration: .github/**', 'docs/a.md': 'project configuration: docs/** (mirrored)' });
    assert.ok(result.parts.length > 1);
    assert.equal(scope(head, { limits: { maxLines: 800 } }).scope.parts.length, 1);
  });

  it('excludes no path when the configuration cannot be read', (t) => {
    for (const broken of ['{', '[]', '{"exlude":[]}', '{"exclude":"x"}', '{"maxLines":0}', '{"exclude":["!x"]}']) assert.throws(() => parseConfig(broken), undefined, broken);
    const { repo, scope } = start(t, { [CONFIG]: '{"include":["x.js.map"],}' });
    const { scope: result, notices } = scope(repo.commit({ 'x.js.map': 'x\n' }));
    assert.deepEqual(paths(result), ['x.js.map']);
    assert.match(notices.join('\n'), /cannot be used/);
  });
});

describe('after a complete review', () => {
  const next = (repo, scope, record, head, from) => scope(head, { previousReviewPath: repo.fact('previous.json', record) }, from);

  it('lists only what changed since', (t) => {
    const { repo, scope } = start(t);
    const first = repo.commit({ 'src/a.js': 'one\n', 'src/b.js': 'one\n' });
    const { record } = scope(first);
    assert.equal(record.complete, false);
    const head = repo.commit({ 'src/b.js': 'two\n', 'src/new.js': 'x\n' });
    const { scope: result, notices } = next(repo, scope, complete(record), head);
    assert.deepEqual(paths(result), ['src/b.js', 'src/new.js']);
    assert.deepEqual(reasons(result), { 'src/a.js': `unchanged since the last complete review (${first.slice(0, 12)})` });
    assert.deepEqual(notices, []);
  });

  it('never counts a partial, missing, forged, or malformed review', (t) => {
    const { repo, scope } = start(t);
    const head = repo.commit({ 'src/a.js': 'one\n' });
    const good = complete(scope(head).record);
    assert.deepEqual(paths(next(repo, scope, good, head).scope), []);
    const without = (key) => Object.fromEntries(Object.entries(good).filter(([name]) => name !== key));
    for (const bad of [scope(head).record, { ...good, complete: 'true' }, { ...good, complete: 1 }, { ...good, policy: 'x' }, { ...good, schema: 2 }, { ...good, head: 'HEAD' }, { ...good, head: 'f'.repeat(40) },
      without('sourceApproved'), without('policy'), without('base'), [good], null, '{']) {
      const { scope: result, notices } = next(repo, scope, bad, head);
      assert.deepEqual(paths(result), ['src/a.js'], JSON.stringify(bad));
      assert.match(notices[0], /The previous review was not used/);
    }
    const missing = scope(head, { previousReviewPath: join(repo.root, 'absent.json') });
    assert.deepEqual(paths(missing.scope), ['src/a.js']);
  });

  it('does not read a review the pull request could have committed', (t) => {
    const { repo, scope } = start(t);
    const head = repo.commit({ 'src/a.js': 'one\n' });
    const record = complete(scope(head).record);
    repo.write({ 'record.json': JSON.stringify(record) });
    symlinkSync(join(repo.directory, 'record.json'), join(repo.root, 'link.json'));
    symlinkSync(repo.fact('real.json', record), join(repo.directory, 'inside.json'));
    for (const path of ['record.json', '../link.json', 'inside.json']) {
      const { scope: result, notices } = scope(head, { previousReviewPath: join(repo.directory, path) });
      assert.deepEqual(paths(result), ['src/a.js']);
      assert.match(notices[0], /must be outside the clone/);
    }
  });

  it('compares content after a force push and a rebase', (t) => {
    const { repo, base, scope } = start(t);
    const { record } = scope(repo.commit({ 'src/a.js': 'one\n', 'src/b.js': 'one\n' }));
    repo.git('checkout', '-q', 'main');
    const tip = repo.commit({ 'src/c.js': 'main\n' });
    repo.git('checkout', '-q', '-B', 'topic', tip);
    const head = repo.commit({ 'src/a.js': 'one\n', 'src/b.js': 'rewritten\n' });
    assert.deepEqual(paths(next(repo, scope, complete(record), head, tip).scope), ['src/b.js']);
    // A force push that drops the reviewed commits altogether.
    repo.git('checkout', '-q', '-B', 'topic', base);
    const dropped = repo.commit({ 'src/a.js': 'other\n' });
    assert.deepEqual(paths(next(repo, scope, complete(record), dropped, tip).scope), ['src/a.js']);
  });

  it('keeps a file whose old side changed with a merge of the base branch', (t) => {
    const { repo, scope } = start(t);
    const first = repo.commit({ 'src/a.js': `${text(20, 'a')}topic\n`, 'src/b.js': 'one\n' });
    const { record } = scope(first);
    repo.git('checkout', '-q', 'main');
    const tip = repo.commit({ 'src/a.js': `main\n${text(20, 'a')}`, 'src/c.js': 'main\n' });
    repo.git('checkout', '-q', 'topic');
    repo.git('merge', '-q', '-m', 'merge', 'main');
    // The merge also resolves a.js to exactly the reviewed content, which now undoes the change of main.
    const head = repo.commit({ 'src/a.js': `${text(20, 'a')}topic\n` });
    const { scope: result } = next(repo, scope, complete(record), head, tip);
    assert.deepEqual(paths(result), ['src/a.js']);
    assert.deepEqual(Object.keys(reasons(result)), ['src/b.js']);
  });

  it('lists a file that enters the change only because the base branch moved', (t) => {
    const { repo, scope } = start(t);
    const first = repo.commit({ 'src/a.js': 'one\n' });
    const { record } = scope(first);
    repo.git('checkout', '-q', 'main');
    const tip = repo.commit({ 'src/c.js': 'fixed\n' });
    // The head keeps the old c.js although it now contains main.
    const head = repo.git('commit-tree', `${first}^{tree}`, '-p', first, '-p', tip, '-m', 'merge');
    assert.deepEqual(paths(next(repo, scope, complete(record), head, tip).scope), ['src/c.js']);
  });

  it('starts over when the exclusion rules changed, but not when a limit did', (t) => {
    const { repo, scope } = start(t, { [CONFIG]: '{"exclude":["src/a.js"]}' });
    const first = repo.commit({ 'src/a.js': 'unread\n', 'src/b.js': 'one\n' });
    const { record } = scope(first);
    repo.git('checkout', '-q', 'main');
    const limit = repo.commit({ [CONFIG]: '{"exclude":["src/a.js"],"maxLines":5}' });
    assert.deepEqual(paths(next(repo, scope, complete(record), first, limit).scope), []);
    const open = repo.commit({ [CONFIG]: '{}' });
    assert.deepEqual(paths(next(repo, scope, complete(record), first, open).scope), ['src/a.js', 'src/b.js']);
    const attributes = repo.commit({ [CONFIG]: '{"exclude":["src/a.js"]}', 'src/.gitattributes': 'x linguist-generated\n' });
    assert.deepEqual(paths(next(repo, scope, complete(record), first, attributes).scope), ['src/b.js']);
  });

  it('keeps a mode change and a rename made after the review', (t) => {
    const { repo, scope } = start(t);
    const { record } = scope(repo.commit({ 'src/a.js': 'one\n', 'src/b.js': `${text(20, 'b')}one\n` }));
    chmodSync(join(repo.directory, 'src/a.js'), 0o755);
    repo.git('mv', 'src/b.js', 'src/moved.js');
    const { scope: result } = next(repo, scope, complete(record), repo.commit());
    assert.deepEqual(result.files.map((file) => [file.path, file.previousPath]), [['src/a.js', undefined], ['src/moved.js', 'src/b.js']]);
  });

  it('keeps a reviewed copy whose original was deleted after the review', (t) => {
    const { repo, scope } = start(t);
    const { record } = scope(repo.commit({ 'src/copy.js': text(20, 'a') }));
    const { scope: result } = next(repo, scope, complete(record), repo.commit({ 'src/a.js': null }));
    assert.deepEqual(result.files.map((file) => [file.path, file.previousPath]), [['src/copy.js', 'src/a.js']]);
  });

  it('excludes an unchanged rename and deletion', (t) => {
    const { repo, scope } = start(t);
    repo.git('mv', 'src/a.js', 'src/moved.js');
    const { record } = scope(repo.commit({ 'src/b.js': null }));
    const { scope: result } = next(repo, scope, complete(record), repo.commit({ 'src/c.js': 'x\n' }));
    assert.deepEqual(paths(result), ['src/c.js']);
    assert.deepEqual(Object.keys(reasons(result)), ['src/b.js', 'src/moved.js']);
  });
});

describe('release pull request', () => {
  // `release` collects pull requests; each is squashed into it. Returns the facts of the source.
  function source(repo, pull, files, { merged = files, approved = true, from = 'release' } = {}) {
    repo.git('checkout', '-q', from);
    const base = repo.git('rev-parse', 'HEAD');
    repo.git('checkout', '-q', '-b', `pr-${pull}`);
    const head = repo.commit(files);
    const { record } = buildScope(repo.context(base, head));
    repo.git('checkout', '-q', 'release');
    repo.commit(merged);
    return { ...record, complete: true, pull, approved };
  }
  function release(t, files) {
    const { repo, base } = start(t, files);
    repo.git('checkout', '-q', '-b', 'release', base);
    return {
      repo,
      base,
      run: (sources, from = base, extra = {}) => buildScope(repo.context(from, repo.git('rev-parse', 'release'), { sourceReviewsPath: repo.fact('sources.json', sources), ...extra }))
    };
  }

  it('excludes only what is identical to the approved content', (t) => {
    const { repo, run } = release(t);
    const sources = [
      source(repo, 1, { 'src/a.js': 'one\n' }),
      source(repo, 2, { 'src/b.js': 'two\n' }, { merged: { 'src/b.js': 'resolved differently\n' } }),
      source(repo, 3, { 'src/d.js': 'three\n' }, { approved: false })
    ];
    repo.commit({ 'src/direct.js': 'pushed to the release\n' });
    const { scope, record, notices } = run(sources);
    assert.deepEqual(paths(scope), ['src/b.js', 'src/d.js', 'src/direct.js']);
    assert.deepEqual(reasons(scope), { 'src/a.js': 'identical to the content approved in #1' });
    assert.deepEqual(record.sourceApproved, ['src/a.js']);
    assert.deepEqual(notices, []);
  });

  it('keeps a file changed by more than one pull request, listed or not', (t) => {
    const { repo, run } = release(t);
    const first = source(repo, 1, { 'src/a.js': 'one\n', 'src/b.js': 'one\n' });
    const second = source(repo, 2, { 'src/a.js': 'two\n' });
    assert.deepEqual(paths(run([first, second]).scope), ['src/a.js']);
    // #1 is not in the list, but the approval of #2 started from its content.
    assert.deepEqual(paths(run([second]).scope), ['src/a.js', 'src/b.js']);
    // A third one brings back the content approved in #1.
    const third = source(repo, 3, { 'src/a.js': 'one\n' });
    assert.deepEqual(paths(run([first, second, third]).scope), ['src/a.js']);
    // An unapproved pull request counts too.
    assert.deepEqual(paths(run([{ pull: 1, approved: false, base: first.base, head: first.head }, second]).scope), ['src/a.js', 'src/b.js']);
  });

  it('keeps a file that undoes a change of the default branch', (t) => {
    const { repo, run } = release(t);
    const first = source(repo, 1, { 'src/a.js': 'one\n', 'src/b.js': 'one\n' });
    repo.git('checkout', '-q', 'main');
    const tip = repo.commit({ 'src/a.js': 'fixed on main\n' });
    repo.git('checkout', '-q', 'release');
    repo.git('merge', '-q', '-s', 'ours', '-m', 'merge', 'main');
    assert.deepEqual(paths(run([first], tip).scope), ['src/a.js']);
  });

  it('does not count what the source review left out under the rules of the release branch', (t) => {
    const { repo, run } = release(t);
    const config = source(repo, 1, { [CONFIG]: '{"exclude":["src/**"]}' });
    const hidden = source(repo, 2, { 'src/a.js': 'never read\n' });
    const { scope, notices } = run([config, hidden]);
    assert.deepEqual(paths(scope), [CONFIG, 'src/a.js']);
    assert.match(notices.join('\n'), /The approval of #2 excludes nothing: it was reviewed under other exclusion rules/);
  });

  it('excludes nothing when a source review is incomplete or cannot be checked', (t) => {
    const { repo, run } = release(t);
    const good = source(repo, 1, { 'src/a.js': 'one\n' });
    assert.deepEqual(paths(run([good]).scope), []);
    for (const bad of [
      [{ ...good, complete: false }],
      [{ ...good, approved: 'true' }],
      [{ ...good, sourceApproved: ['src/a.js'] }],
      [{ ...good, pull: '1' }],
      [good, good],
      [good, { pull: 2, approved: false }],
      [good, { pull: 2, approved: false, base: good.base, head: 'f'.repeat(40) }],
      [good, { pull: 2, approved: false, base: good.head, head: good.head }],
      good,
      '{'
    ]) assert.deepEqual(paths(run(bad).scope), ['src/a.js'], JSON.stringify(bad));
  });

  it('asks again for a file once its approval is withdrawn, even when nothing changed since', (t) => {
    const { repo, run } = release(t);
    const first = source(repo, 1, { 'src/a.js': 'one\n' });
    repo.commit({ 'src/direct.js': 'x\n' });
    const previousReviewPath = repo.fact('previous.json', complete(run([first]).record));
    assert.deepEqual(paths(run([first], undefined, { previousReviewPath }).scope), []);
    assert.deepEqual(paths(run([{ ...first, approved: false }], undefined, { previousReviewPath }).scope), ['src/a.js']);
  });
});

describe('command', () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), 'main.mjs');
  const run = (env) => {
    try {
      return { code: 0, stdout: execFileSync(process.execPath, [script], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } }) };
    } catch (error) {
      return { code: error.status, stdout: error.stdout };
    }
  };

  it('writes the scope, the record, and the outputs, and asks for a person above the limit', (t) => {
    const { repo, base } = start(t);
    const head = repo.commit({ 'a/a.js': text(3100), 'b/b\n::error::x.js': `x\0`, 'c/c.js': text(3100) });
    const output = join(repo.root, 'out');
    mkdirSync(join(repo.root, 'runner'));
    const env = {
      REVIEW_SCOPE_DIRECTORY: repo.directory, REVIEW_SCOPE_BASE_SHA: base, REVIEW_SCOPE_HEAD_SHA: head, REVIEW_SCOPE_OUTPUT_DIRECTORY: output, REVIEW_SCOPE_MAX_PARTS: '2',
      GITHUB_OUTPUT: join(repo.root, 'runner/output'), GITHUB_STEP_SUMMARY: join(repo.root, 'runner/summary')
    };
    const result = run(env);
    assert.equal(result.code, 0, result.stdout);
    assert.doesNotMatch(result.stdout, /^::error::/m);
    const scope = JSON.parse(readFileSync(join(output, 'scope.json'), 'utf8'));
    assert.equal(scope.overLimit, true);
    assert.equal(scope.files.length, 3);
    assert.equal(JSON.parse(readFileSync(join(output, 'record.json'), 'utf8')).complete, false);
    assert.deepEqual(readFileSync(env.GITHUB_OUTPUT, 'utf8').trim().split('\n').slice(2), ['file-count=3', 'excluded-count=0', 'part-count=3', 'part-ids=["1","2","3"]', 'over-limit=true']);
    assert.match(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /a person must decide/);
    assert.equal(run({ ...env, REVIEW_SCOPE_HEAD_SHA: 'HEAD' }).code, 1);
    assert.equal(run({ ...env, REVIEW_SCOPE_OUTPUT_DIRECTORY: join(realpathSync(repo.directory), 'out') }).code, 1);
    assert.equal(existsSync(join(repo.directory, 'out')), false);
  });

  it('validates its input', () => {
    const env = { REVIEW_SCOPE_BASE_SHA: 'a'.repeat(40), REVIEW_SCOPE_HEAD_SHA: 'b'.repeat(40), RUNNER_TEMP: '/tmp' };
    assert.deepEqual(readContext(env).limits, { maxLines: undefined, maxFiles: undefined, maxParts: undefined });
    assert.throws(() => readContext({ ...env, REVIEW_SCOPE_BASE_SHA: 'main' }), /base-sha/);
    assert.throws(() => readContext({ ...env, REVIEW_SCOPE_MAX_LINES: '0' }), /max-lines/);
  });

  it('escapes names in the summary', () => {
    const scope = { files: [], parts: [], dependencies: [], excluded: [{ path: 'a`<img>\n# x', reason: 'r' }] };
    assert.match(summaryOf({ scope, notices: [] }), /- <code>a&#96;&#60;img&#62; # x<\/code>/);
  });
});
