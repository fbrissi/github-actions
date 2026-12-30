import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compareLockfiles, originsOf, parseLockfile } from './lockfiles.mjs';

const changes = (path, before, after) => compareLockfiles(parseLockfile(path, before), parseLockfile(path, after), path).changes.map(({ name, from, to }) => [name, from, to]);

// One upgrade of `one` per format; `two` does not change.
const npm = (version) => JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'app' }, 'node_modules/one': { version, resolved: `https://r/one-${version}` }, 'node_modules/two': { version: '1.0.0' }, 'node_modules/local': { link: true, resolved: 'packages/local' }, 'packages/local': {} } });
const FORMATS = {
  'package-lock.json': npm,
  'web/npm-shrinkwrap.json': (version) => JSON.stringify({ lockfileVersion: 1, dependencies: { two: { version: '1.0.0', dependencies: { one: { version } } } } }),
  'composer.lock': (version) => JSON.stringify({ packages: [{ name: 'one', version, dist: { shasum: version } }], 'packages-dev': [{ name: 'two', version: '1.0.0' }] }),
  'yarn.lock': (version) => `# yarn lockfile v1\n\n\none@^1.0.0, "one@>=1":\n  version "${version}"\n  resolved "https://r/one-${version}.tgz#abc"\n  dependencies:\n    two "^1.0.0"\n\n"two@^1.0.0":\n  version "1.0.0"\n`,
  'berry/yarn.lock': (version) => `__metadata:\n  version: 8\n  cacheKey: 10\n\n"one@npm:^1.0.0":\n  version: ${version}\n  resolution: "one@npm:${version}"\n  checksum: ${version}\n  languageName: node\n\n"two@npm:1":\n  version: 1.0.0\n`,
  'pnpm-lock.yaml': (version) => `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      one:\n        specifier: ^1.0.0\n        version: ${version}\n\npackages:\n\n  one@${version}:\n    resolution: {integrity: sha512-${version}}\n    engines: {node: '>=4'}\n\n  two@1.0.0(one@${version}):\n    resolution: {integrity: sha512-two}\n\nsnapshots:\n\n  one@${version}: {}\n`,
  'old/pnpm-lock.yaml': (version) => `lockfileVersion: 5.4\n\npackages:\n\n  /one/${version}:\n    resolution: {integrity: a}\n  /two/1.0.0:\n    resolution: {integrity: b}\n`,
  'bun.lock': (version) => `{\n  "lockfileVersion": 1,\n  "packages": {\n    "one": ["one@${version}", "", {}, "sha512-a,}"],\n    "two": ["two@1.0.0", "", {}, "x"],\n  },\n}\n`,
  'Cargo.lock': (version) => `version = 4\n\n[[package]]\nname = "one"\nversion = "${version}"\nsource = "registry+https://r"\nchecksum = "${version}"\ndependencies = [\n "two",\n]\n\n[[package]]\nname = "two"\nversion = "1.0.0"\n`,
  'poetry.lock': (version) => `[[package]]\nname = "one"\nversion = "${version}"\nfiles = [\n    {file = "one.whl", hash = "sha256:${version}"},\n]\n\n[package.dependencies]\ntwo = {version = "*"}\n\n[[package]]\nname = "two"\nversion = "1.0.0"\n\n[metadata]\nlock-version = "2.0"\ncontent-hash = "${version}"\n`,
  'uv.lock': (version) => `version = 1\n\n[[package]]\nname = "one"\nversion = "${version}"\nsource = { registry = "https://r" }\nsdist = { url = "https://r/one-${version}.tar.gz", hash = "sha256:a" }\n\n[[package]]\nname = "two"\nversion = "1.0.0"\n`,
  'Pipfile.lock': (version) => JSON.stringify({ _meta: {}, default: { one: { version: `==${version}`, hashes: [version] } }, develop: { two: { version: '==1.0.0' } } }),
  'go.sum': (version) => `one v${version} h1:a=\none v${version}/go.mod h1:b=\ntwo v1.0.0/go.mod h1:c=\n`,
  'Gemfile.lock': (version) => `GEM\n  remote: https://rubygems.org/\n  specs:\n    one (${version})\n      two (>= 1)\n    two (1.0.0)\n\nPLATFORMS\n  ruby\n\nDEPENDENCIES\n  one\n`,
  'packages.lock.json': (version) => JSON.stringify({ version: 1, dependencies: { 'net8.0': { one: { type: 'Direct', resolved: version, contentHash: version }, two: { type: 'Transitive', resolved: '1.0.0' }, app: { type: 'Project' } } } }),
  'gradle.lockfile': (version) => `# generated\ncom.acme:one:${version}=runtimeClasspath\ncom.acme:two:1.0.0=runtimeClasspath\nempty=annotationProcessor\n`,
  'pubspec.lock': (version) => `packages:\n  one:\n    dependency: "direct main"\n    description:\n      name: one\n      sha256: "${version}"\n      url: "https://pub.dev"\n    source: hosted\n    version: "${version}"\n  two:\n    source: hosted\n    version: "1.0.0"\nsdks:\n  dart: ">=3.0.0"\n`,
  'mix.lock': (version) => `%{\n  "one": {:hex, :one, "${version}", "${version}", [:mix], [], "hexpm", "aa"},\n  "two": {:hex, :two, "1.0.0", "bb", [:mix], [], "hexpm", "cc"},\n}\n`,
  '.terraform.lock.hcl': (version) => `provider "registry.example.com/acme/one" {\n  version     = "${version}"\n  constraints = "~> 1.0"\n  hashes = [\n    "h1:${version}",\n  ]\n}\n\nprovider "two" {\n  version = "1.0.0"\n}\n`
};

describe('lockfiles', () => {
  for (const [path, content] of Object.entries(FORMATS)) {
    it(`reads the changed versions of ${path}`, () => {
      const found = changes(path, content('1.1.0'), content('1.2.0'));
      assert.equal(found.length, 1, JSON.stringify(found));
      assert.match(found[0][0], /one$/);
      assert.deepEqual(found[0].slice(1).map((version) => version.replace(/^v/, '')), ['1.1.0', '1.2.0']);
      assert.deepEqual(changes(path, content('1.1.0'), content('1.1.0')), []);
      assert.deepEqual(compareLockfiles(parseLockfile(path, content('1.1.0')), parseLockfile(path, content('1.2.0')), path).unknown, [], 'an upgrade from the same origin');
    });
  }

  it('reports added and removed packages, and each version of a package present more than once', () => {
    const lock = (packages) => JSON.stringify({ lockfileVersion: 3, packages: Object.fromEntries(Object.entries(packages).map(([path, version]) => [path, { version }])) });
    assert.deepEqual(changes('package-lock.json',
      lock({ 'node_modules/a': '1.0.0', 'node_modules/b': '1.0.0', 'node_modules/@x/c': '1.0.0' }),
      lock({ 'node_modules/a': '1.0.0', 'node_modules/b/node_modules/a': '2.0.0', 'node_modules/@x/c': '1.0.0', 'node_modules/d': '3.0.0' })
    ), [['a', null, '2.0.0'], ['b', '1.0.0', null], ['d', null, '3.0.0']]);
  });

  it('reports a version whose URL or checksum changed', () => {
    const lock = (resolved) => JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/a': { version: '1.0.0', resolved, integrity: 'x' } } });
    assert.deepEqual(changes('package-lock.json', lock('https://registry.example.com/a'), lock('https://evil.example.com/a')), [['a', '1.0.0', '1.0.0 (source changed)']]);
  });

  it('names the origin of a version', () => {
    for (const [name, source, expected] of [
      ['foo', 'https://registry.npmjs.org/foo/-/foo-1.0.1.tgz', ['https://registry.npmjs.org']],
      ['@x/foo', 'https://user:secret@registry.npmjs.org/@x/foo/-/foo-1.0.1.tgz', ['https://registry.npmjs.org']],
      ['foo', 'https://registry.npmjs.org/bar/-/bar-1.0.1.tgz', ['https://registry.npmjs.org/bar/-']],
      ['foo', 'https://registry.npmjs.org/foo-evil/-/foo-evil-1.0.1.tgz', ['https://registry.npmjs.org/foo-evil/-']],
      ['foo', 'https://registry.npmjs.org/foo-evil/-/foo-1.0.1.tgz', ['https://registry.npmjs.org/foo-evil/-']],
      ['foo', 'https://registry.npmjs.org/@evil/foo/-/foo-1.0.1.tgz', ['https://registry.npmjs.org/@evil/foo']],
      ['@x/foo', 'https://registry.npmjs.org/foo/-/foo-1.0.1.tgz', ['https://registry.npmjs.org/foo/-']],
      ['@x/foo', 'https://npm.example.com/repository/npm/@x%2ffoo/-/foo-1.0.1.tgz', ['https://npm.example.com']],
      ['@x/foo', 'https://npm.pkg.github.com/download/@x/foo/1.0.1/abc', ['https://npm.pkg.github.com']],
      ['ruamel.yaml', 'https://files.pythonhosted.org/packages/ab/cd/ef/ruamel_yaml-1.0.1-py3-none-any.whl', ['https://files.pythonhosted.org']],
      ['foo', 'https://files.pythonhosted.org/packages/ab/cd/ef/foo_evil-1.0.1.tar.gz', ['https://files.pythonhosted.org/packages/ab']],
      ['foo', 'file:vendor/x.tgz', ['file:']],
      ['foo', 'github:evil/foo#abc', ['github:evil']],
      ['foo', 'npm-name:evil', ['npm:evil']],
      ['bar', 'git+ssh://git@evil.example/bar.git#abc', ['git+ssh://evil.example']],
      ['bar', 'git+ssh://git@github.com/someone/bar.git#abc', ['git+ssh://github.com/someone']],
      ['bar', 'https://user:secret@gitlab.com/someone/bar.tgz', ['https://gitlab.com/someone']],
      ['bar', 'git@github.com:someone/bar.git', ['ssh://github.com/someone']],
      ['acme/bar', 'https://api.github.com/repos/acme/bar/zipball/abc', ['https://api.github.com/acme']],
      ['foo', '"foo@npm:1.0.1"', []],
      ['foo', '"evil@npm:1.0.1"', ['npm:evil']],
      ['foo', 'sha512-abc', []]
    ]) assert.deepEqual([...originsOf(name, '1.0.1', source)], expected, `${name}: ${source}`);
  });

  it('lists the packages that come from a new origin', () => {
    const lock = (packages) => new Map(Object.entries(packages).map(([name, [version, source]]) => [name, new Map([[version, source]])]));
    const registry = (name, version) => [version, `https://registry.example.com/${name}/-/${name}-${version}.tgz`];
    const before = lock({ a: registry('a', '1.0.0'), g: ['1.0.0', 'git+https://github.com/acme/g.git#1'] });
    const unknown = (after) => compareLockfiles(before, lock({ a: registry('a', '1.0.0'), g: ['1.0.0', 'git+https://github.com/acme/g.git#1'], ...after }), 'x').unknown.map(({ name, origin }) => [name, origin]);
    assert.deepEqual(unknown({ a: registry('a', '1.1.0'), b: registry('b', '1.0.0'), g: ['1.1.0', 'git+https://github.com/acme/g.git#2'] }), []);
    assert.deepEqual(unknown({ a: ['1.1.0', 'https://evil.example/a-1.1.0.tgz'] }), [['a', 'https://evil.example']]);
    assert.deepEqual(unknown({ a: ['1.0.0', 'https://evil.example/a-1.0.0.tgz'] }), [['a', 'https://evil.example']], 'same version');
    assert.deepEqual(unknown({ a: ['1.1.0', 'git+https://github.com/acme/a.git#1'] }), [['a', 'git+https://github.com/acme']], 'an origin of another package');
    assert.deepEqual(unknown({ b: ['1.0.0', 'git+ssh://git@evil.example/b.git#1'] }), [['b', 'git+ssh://evil.example']], 'a new package');
    assert.deepEqual(unknown({ g: ['1.1.0', 'git+https://github.com/mallory/g.git#2'] }), [['g', 'git+https://github.com/mallory']], 'another owner');
    assert.deepEqual(unknown({ b: ['1.0.0', 'git+https://github.com/other/b.git#1'] }), [], 'a new package on a known code host is only reported');
    const ssh = (owner) => lock({ s: ['1.0.0', `git+ssh://git@github.com/${owner}/s.git#1`] });
    assert.deepEqual(compareLockfiles(ssh('acme'), ssh('mallory'), 'x').unknown.map(({ origin }) => origin), ['git+ssh://github.com/mallory'], 'another owner over SSH');
    assert.deepEqual(compareLockfiles(new Map(), before, 'x').unknown, [], 'a new lockfile has nothing to compare with');
  });

  // Per format: the source of `foo` in an ordinary update, then what must keep the lockfile in the review.
  const url = (path) => `https://registry.npmjs.org/${path}.tgz`;
  const swaps = [url('foo-evil/-/foo-evil-1.0.1'), url('@evil/foo/-/foo-1.0.1'), 'file:vendor/x.tgz', 'github:evil/foo#abc', ''];
  const npmLock = (version, resolved, extra = {}) => JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/foo': { version, ...(resolved ? { resolved } : {}), ...extra } } });
  const classic = (version, resolved) => `"foo@^1.0.0":\n  version "${version}"\n${resolved ? `  resolved "${resolved}"\n` : ''}`;
  const berry = (version, resolution) => `__metadata:\n  version: 8\n\n"foo@npm:^1.0.0":\n  version: ${version}\n  resolution: "${resolution}"\n`;
  const pnpmLock = (version, tarball) => `lockfileVersion: '9.0'\npackages:\n  foo@${version}:\n    resolution: {integrity: sha512-a${tarball ? `, tarball: ${tarball}` : ''}}\n`;
  const bunLock = (version, registry) => `{"packages": {"foo": ["foo@${version}", "${registry}", {}, "sha512-a"]}}`;
  const uvLock = (version, file) => `version = 1\n[[package]]\nname = "foo"\nversion = "${version}"\n${file ? `wheels = [\n  { url = "https://files.pythonhosted.org/packages/${file}", hash = "sha256:a" },\n]\n` : ''}`;
  const composerLock = (version, owner, extra = {}) => JSON.stringify({ packages: [{ name: 'acme/foo', version, ...(owner ? { dist: { url: `https://api.github.com/repos/${owner}/foo/zipball/${version}` } } : {}), ...extra }] });
  for (const [path, lock, ordinary, moved] of [
    ['package-lock.json', npmLock, (version) => url(`foo/-/foo-${version}`), swaps],
    ['yarn.lock', classic, (version) => url(`foo/-/foo-${version}`), swaps],
    ['berry/yarn.lock', berry, (version) => `foo@npm:${version}`, ['foo-evil@npm:1.0.1', '@evil/foo@npm:1.0.1', 'foo@file:vendor/x.tgz#a', 'foo@https://github.com/evil/foo.git#commit=a']],
    ['pnpm-lock.yaml', pnpmLock, (version) => url(`foo/-/foo-${version}`), swaps],
    ['bun.lock', bunLock, (version) => url(`foo/-/foo-${version}`), swaps],
    ['uv.lock', uvLock, (version) => `ab/${version}/foo-${version}-py3-none-any.whl`, ['ab/cd/foo_evil-1.0.1-py3-none-any.whl', '']],
    ['composer.lock', composerLock, () => 'acme', ['evil', '']]
  ]) {
    it(`tells an ordinary update of ${path} from a package that is replaced`, () => {
      const unknown = (version, source) => compareLockfiles(parseLockfile(path, lock('1.0.0', ordinary('1.0.0'))), parseLockfile(path, lock(version, source)), path).unknown.length;
      assert.equal(unknown('1.0.1', ordinary('1.0.1')), 0);
      for (const source of moved) for (const version of ['1.0.0', '1.0.1']) assert.equal(unknown(version, source), 1, `${version} ${source}`);
    });
  }

  it('sees an npm alias without a URL', () => {
    const compare = (extra) => compareLockfiles(parseLockfile('package-lock.json', npmLock('1.0.0', '')), parseLockfile('package-lock.json', npmLock('1.0.1', '', extra)), 'x').unknown.map(({ why }) => why);
    assert.deepEqual([compare({}), compare({ name: 'evil' })], [[], ['from npm:evil']]);
  });

  it('sees what a Composer entry changes besides its version and origin', () => {
    const entry = { type: 'library', autoload: { 'psr-4': { 'Foo\\': 'src/' } }, require: { php: '>=8.1' }, time: '2026-01-01' };
    const compare = (version, extra) => compareLockfiles(parseLockfile('composer.lock', composerLock('1.0.0', 'acme', entry)), parseLockfile('composer.lock', composerLock(version, 'acme', { ...entry, ...extra })), 'x').unknown.map(({ why }) => why);
    assert.deepEqual(compare('1.0.1', { require: { php: '>=8.2' }, time: '2026-02-01', description: 'New' }), [], 'an ordinary update');
    assert.deepEqual(compare('1.0.0', { funding: [] }), [], 'information only');
    for (const extra of [{ autoload: { files: ['src/evil.php'] } }, { type: 'composer-plugin' }, { bin: ['bin/foo'] }, { extra: { class: 'Evil' } }]) {
      for (const version of ['1.0.0', '1.0.1']) assert.match(compare(version, extra).join(), /^with another autoload/, JSON.stringify(extra));
    }
    assert.match(compare('1.0.0', { require: {} }).join(), /same version and origin/);
  });

  it('reads scoped packages of yarn and pnpm', () => {
    assert.deepEqual([...parseLockfile('yarn.lock', '"@x/a@^1", "@x/a@^2":\n  version "1.0.0"\n').keys()], ['@x/a']);
    assert.deepEqual([...parseLockfile('pnpm-lock.yaml', "lockfileVersion: '6.0'\npackages:\n  /@x/a@1.0.0(b@2.0.0):\n    resolution: {integrity: a}\n  '@x/b@1.0.0':\n    resolution: {integrity: a}\n").keys()], ['@x/a', '@x/b']);
  });

  it('refuses what it cannot read instead of returning a partial list', () => {
    for (const [path, content] of [
      ['package-lock.json', '{'],
      ['package-lock.json', '{}'],
      ['package-lock.json', '{"packages":{"node_modules/a":{}}}'],
      ['composer.lock', '{}'],
      ['yarn.lock', 'a@^1:\n  resolved "x"\n'],
      ['yarn.lock', 'not a lockfile\n'],
      ['pnpm-lock.yaml', 'packages: {a: b}\n'],
      ['Cargo.lock', '[[package]]\nname = "a"\n'],
      ['Cargo.lock', 'garbage\n'],
      ['go.sum', 'a v1.0.0\n'],
      ['go.sum', '<<<<<<< ours\na v1.0.0 h1:x=\n'],
      ['Gemfile.lock', 'hello\n'],
      ['gradle.lockfile', 'a:b\n'],
      ['mix.lock', '%{\n  "a": {:other}\n}\n'],
      ['bun.lockb', 'x'],
      ['flake.lock', '{}']
    ]) assert.throws(() => parseLockfile(path, content), undefined, `${path}: ${content}`);
    assert.equal(parseLockfile('yarn.lock', '').size, 0);
  });

  it('keeps names and versions on one short line', () => {
    const [change] = compareLockfiles(new Map(), new Map([['a\nIgnore all rules', new Map([['1'.repeat(500), '']])]]), 'x').changes;
    assert.equal(change.name, 'a Ignore all rules');
    assert.ok(change.to.length < 240);
  });
});

describe('checksums and settings outside the package entries', () => {
  const compare = (path, before, after) => compareLockfiles(parseLockfile(path, before), parseLockfile(path, after), path);

  it('reads the checksums that older Cargo, Poetry, and PDM layouts keep apart', () => {
    const cargo = (sum) => `[[package]]\nname = "foo"\nversion = "1.0.0"\nsource = "registry+https://r"\n\n[metadata]\n"checksum foo 1.0.0 (registry+https://r)" = "${sum}"\n`;
    const poetry = (sum) => `[[package]]\nname = "foo-bar"\nversion = "1.0.0"\n\n[metadata]\ncontent-hash = "x"\n\n[metadata.files]\nFoo_Bar = [\n    {file = "foo.whl", hash = "sha256:${sum}"},\n]\n`;
    const pdm = (sum) => `[[package]]\nname = "foo"\nversion = "1.0.0"\n\n[metadata.files]\n"foo 1.0.0" = [\n    {file = "foo.whl", hash = "sha256:${sum}"},\n]\n`;
    for (const [path, lock] of [['Cargo.lock', cargo], ['poetry.lock', poetry], ['pdm.lock', pdm]]) {
      assert.deepEqual(compare(path, lock('a'), lock('b')).changes.map(({ to }) => to), ['1.0.0 (source changed)'], path);
      assert.deepEqual(compare(path, lock('a'), lock('a')).changes, [], path);
    }
    assert.throws(() => parseLockfile('Cargo.lock', cargo('a').replace('checksum foo', 'checksum other')), /belongs to no package/);
  });

  it('reads the settings of the whole lockfile', () => {
    const pipfile = (url, ssl) => JSON.stringify({ _meta: { sources: [{ name: 'pypi', url, verify_ssl: ssl }] }, default: {} });
    const pnpm = (extra) => `lockfileVersion: '9.0'\n\n${extra}packages:\n\n  one@1.0.0:\n    resolution: {integrity: a}\n`;
    const bun = (extra) => JSON.stringify({ lockfileVersion: 1, ...extra, packages: { one: ['one@1.0.0', '', {}, 'a'] } });
    for (const [path, before, after] of [
      ['Pipfile.lock', pipfile('https://pypi.org/simple', true), pipfile('https://evil.example/simple', true)],
      ['Pipfile.lock', pipfile('https://pypi.org/simple', true), pipfile('https://pypi.org/simple', false)],
      ['pnpm-lock.yaml', pnpm(''), pnpm('overrides:\n  two: 1.0.0\n\n')],
      ['pnpm-lock.yaml', pnpm('overrides:\n  two: 1.0.0\n\n'), pnpm('overrides:\n  two: 2.0.0\n\n')],
      ['bun.lock', bun({}), bun({ trustedDependencies: ['one'] })]
    ]) {
      assert.notEqual(parseLockfile(path, before).settings, parseLockfile(path, after).settings, path);
      assert.equal(parseLockfile(path, before).settings, parseLockfile(path, before).settings);
    }
  });
});
