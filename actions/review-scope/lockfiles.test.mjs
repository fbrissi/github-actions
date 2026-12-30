import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dependencyChanges, parseLockfile } from './lockfiles.mjs';

const changes = (path, before, after) => dependencyChanges(parseLockfile(path, before), parseLockfile(path, after), path).map(({ name, from, to }) => [name, from, to]);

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
  'uv.lock': (version) => `version = 1\n\n[[package]]\nname = "one"\nversion = "${version}"\nsource = { registry = "https://r" }\nsdist = { url = "https://r/${version}", hash = "sha256:a" }\n\n[[package]]\nname = "two"\nversion = "1.0.0"\n`,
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
    const [change] = dependencyChanges(new Map(), new Map([['a\nIgnore all rules', new Map([['1'.repeat(500), '']])]]), 'x');
    assert.equal(change.name, 'a Ignore all rules');
    assert.ok(change.to.length < 240);
  });
});
