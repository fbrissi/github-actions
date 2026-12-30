// Reads the resolved packages of a lockfile, so a lockfile left out of the review still shows which versions changed.
// A parser returns Map<package, Map<version, source>>, where source is what the lockfile says about the origin of that
// version (URL, checksum, revision). A parser throws on anything it does not recognize: the caller then keeps the
// lockfile in the review instead of reporting an incomplete list.

import { createHash } from 'node:crypto';

const hash = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function collector() {
  const packages = new Map();
  return {
    packages,
    add(name, version, source = '') {
      if (typeof name !== 'string' || !name || typeof version !== 'string' || !version) throw new Error('a package has no name or version');
      if (!packages.has(name)) packages.set(name, new Map());
      const versions = packages.get(name);
      const known = versions.get(version);
      const text = typeof source === 'string' ? source : JSON.stringify(source);
      versions.set(version, known === undefined || known === text ? text : [...new Set([...known.split('\n'), text])].sort().join('\n'));
    }
  };
}

function object(value, what) {
  if (!isObject(value)) throw new Error(`${what} is missing`);
  return value;
}

// Settings of the whole lockfile that change what is installed or run without changing a package entry.
const settings = (packages, value) => Object.assign(packages, { settings: JSON.stringify(value) });
const picked = (value, keys) => keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]);

function npm(text) {
  const { packages, add } = collector();
  const lock = object(JSON.parse(text), 'the lockfile object');
  if (lock.packages !== undefined) {
    for (const [path, entry] of Object.entries(object(lock.packages, '`packages`'))) {
      const at = path.lastIndexOf('node_modules/');
      if (at < 0) continue; // The project itself and its workspaces.
      const name = path.slice(at + 'node_modules/'.length);
      if (entry.link) add(name, `link:${entry.resolved ?? ''}`);
      else add(name, entry.version, [entry.resolved ?? '', entry.integrity ?? '', ...(entry.name ? [`npm-name:${entry.name}`] : [])].join('\n'));
    }
    return packages;
  }
  const walk = (dependencies) => {
    for (const [name, entry] of Object.entries(dependencies)) {
      add(name, entry.version, [entry.resolved ?? '', entry.integrity ?? '']);
      if (entry.dependencies) walk(object(entry.dependencies, '`dependencies`'));
    }
  };
  if (lock.dependencies === undefined && lock.lockfileVersion === undefined) throw new Error('`packages` is missing');
  walk(object(lock.dependencies ?? {}, '`dependencies`'));
  return packages;
}

// What a Composer entry says besides its version and origin. Composer writes it into the installed autoloader and plugin
// list without comparing it with the package it downloads, so it counts like code.
const COMPOSER_INFO = new Set(['name', 'version', 'source', 'dist', 'time', 'description', 'keywords', 'homepage', 'license', 'authors', 'support', 'funding', 'abandoned', 'notification-url']);
const composerLoads = (entry) => [entry.type ?? '', entry.autoload ?? {}, entry['include-path'] ?? [], entry['target-dir'] ?? '', entry.bin ?? [], entry.extra?.class ?? '', entry['transport-options'] ?? {}];

function composer(text) {
  const { packages, add } = collector();
  const lock = object(JSON.parse(text), 'the lockfile object');
  if (!Array.isArray(lock.packages)) throw new Error('`packages` is missing');
  for (const entry of [...lock.packages, ...(lock['packages-dev'] ?? [])]) {
    add(entry.name, entry.version, [
      entry.source?.url, entry.source?.reference, entry.dist?.url, entry.dist?.reference, entry.dist?.shasum,
      `composer-loads:${hash(JSON.stringify(composerLoads(entry)))}`,
      `composer-entry:${hash(JSON.stringify(Object.entries(entry).filter(([key]) => !COMPOSER_INFO.has(key))))}`
    ].map((value) => value ?? ''));
  }
  return packages;
}

const unquote = (value) => value.trim().replace(/^(["'])(.*)\1$/, '$2');
const contentLines = (text) => text.split(/\r?\n/).filter((line) => line.trim() && !line.trimStart().startsWith('#'));

// Yarn classic and Berry: an unindented `specifier, specifier:` line followed by indented fields.
function yarn(text) {
  const { packages, add } = collector();
  let entry = null;
  const flush = () => {
    if (entry && entry.name !== '__metadata') add(entry.name, entry.version, entry.source);
  };
  for (const line of contentLines(text)) {
    if (!/^\s/.test(line)) {
      const name = /^"?(@?[^@"\s,:]+)(?:@.*)?:$/.exec(line.trimEnd())?.[1];
      if (!name) throw new Error('an entry has no package name');
      flush();
      entry = { name, version: '', source: [] };
      continue;
    }
    const field = /^ {2}"?([A-Za-z]+)"?:? +(.+)$/.exec(line);
    if (!field) continue;
    if (!entry) throw new Error('a field comes before the first package');
    if (field[1] === 'version') entry.version = unquote(field[2]);
    else if (['resolved', 'integrity', 'checksum', 'resolution'].includes(field[1])) entry.source.push(unquote(field[2]));
  }
  flush();
  return packages;
}

const PNPM_SETTINGS = /^(?:settings|overrides|patchedDependencies|pnpmfileChecksum|packageExtensionsChecksum|ignoredOptionalDependencies):/;

function pnpm(text) {
  const { packages, add } = collector();
  if (!/^lockfileVersion:/m.test(text)) throw new Error('`lockfileVersion` is missing');
  let section = '';
  let entry = null;
  const global = [];
  const flush = () => {
    if (entry) add(entry.name, entry.version, entry.source);
    entry = null;
  };
  for (const line of contentLines(text)) {
    if (!/^\s/.test(line)) {
      flush();
      section = line.trimEnd();
      if (PNPM_SETTINGS.test(section)) global.push(section);
      if (/^packages:\s*\S/.test(line) && section !== 'packages: {}') throw new Error('`packages` has an unknown layout');
      continue;
    }
    if (PNPM_SETTINGS.test(section)) global.push(line.trimEnd());
    if (section !== 'packages:') continue;
    if (/^ {2}\S/.test(line)) {
      flush();
      const key = /^ {2}(.+?):(?: \{\})?$/.exec(line.trimEnd())?.[1];
      const match = key && /^\/?((?:@[^/@]+\/)?[^/@]+)[@/](.+)$/.exec(unquote(key).replace(/\(.*$/, ''));
      if (!match) throw new Error('a package key is not `name@version`');
      entry = { name: match[1], version: match[2], source: [] };
    } else if (/^\s+(?:resolution|integrity|tarball|commit|repo):/.test(line)) entry?.source.push(line.trim());
  }
  flush();
  return settings(packages, global);
}

// bun.lock is JSON with trailing commas.
function bun(text) {
  const { packages, add } = collector();
  const json = text.replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, (token) => (token === ',' ? '' : token));
  const lock = object(JSON.parse(json), 'the lockfile object');
  for (const entry of Object.values(object(lock.packages, '`packages`'))) {
    const match = Array.isArray(entry) && /^(@?[^@]+)@(.+)$/.exec(entry[0]);
    if (!match) throw new Error('a package has no `name@version`');
    add(match[1], match[2], entry.slice(1).filter((value) => typeof value === 'string'));
  }
  return settings(packages, picked(lock, ['overrides', 'patchedDependencies', 'trustedDependencies']));
}

// Cargo, Poetry, uv, and PDM: TOML with one `[[package]]` table per package. Older layouts keep the checksums in a table of
// their own: `"checksum <name> <version> (<source>)" = "<hash>"` in Cargo's `[metadata]`, and lists of files in
// `[metadata.files]`, whose keys are `<name>` (Poetry) or `"<name> <version>"` (PDM).
function tomlPackages(text) {
  const { packages, add } = collector();
  let entry = null;
  let main = false;
  let table = '';
  let files = null;
  const sums = [];
  const flush = () => {
    if (entry) add(entry.name, entry.version || (entry.source.length ? 'unversioned' : ''), entry.source);
    entry = null;
  };
  for (const line of contentLines(text)) {
    if (/^\[/.test(line)) {
      table = line.trim();
      main = /^\[\[package\]\]/.test(line);
      if (main || !/^\[+package\./.test(line)) flush();
      if (main) entry = { name: '', version: '', source: [] };
      continue;
    }
    if (table === '[metadata]') {
      const sum = /^"checksum (\S+) (\S+)[^"]*"\s*=\s*(.+)$/.exec(line);
      if (sum) sums.push([sum[1], sum[2], sum[3].trim()]);
      continue;
    }
    if (table === '[metadata.files]') {
      const key = /^("[^"]+"|[^\s="]+)\s*=/.exec(line)?.[1];
      if (key) files = unquote(key).split(' ');
      if (/\bhash\b/.test(line)) sums.push([files?.[0] ?? '', files?.[1], line.trim()]);
      continue;
    }
    if (!entry) continue;
    const field = main && /^(name|version)\s*=\s*(.+)$/.exec(line);
    if (field) entry[field[1]] = unquote(field[2]);
    else if (/\b(?:url|hash|checksum|source|registry|git|reference|resolved_reference)\b/.test(line)) entry.source.push(line.trim());
  }
  flush();
  const plain = (name) => name.toLowerCase().replace(/[-_.]+/g, '-');
  const names = new Map([...packages.keys()].map((name) => [plain(name), name]));
  for (const [key, version, sum] of sums) {
    const name = packages.has(key) ? key : names.get(plain(key));
    const versions = name === undefined ? [] : [...packages.get(name).keys()].filter((known) => version === undefined || known === version);
    if (!versions.length) throw new Error('a checksum belongs to no package');
    for (const known of versions) add(name, known, sum);
  }
  if (packages.size === 0 && !/^(?:version|lock-version|\[)/m.test(text)) throw new Error('no `[[package]]` table was found');
  return packages;
}

function pipfile(text) {
  const { packages, add } = collector();
  const lock = object(JSON.parse(text), 'the lockfile object');
  const { sources = [] } = object(lock._meta, '`_meta`');
  for (const [section, entries] of Object.entries(lock)) {
    if (section === '_meta') continue;
    for (const [name, entry] of Object.entries(object(entries, `\`${section}\``))) {
      add(name, entry.version?.replace(/^==/, '') ?? entry.ref ?? entry.path ?? entry.file, [entry.git ?? '', entry.index ?? '', ...(entry.hashes ?? [])]);
    }
  }
  return settings(packages, sources);
}

function goSum(text) {
  const { packages, add } = collector();
  for (const line of text.split(/\r?\n/).filter((value) => value.trim())) {
    const match = /^(\S+) (v[^\s/]+)(\/go\.mod)? (h1:\S+)$/.exec(line.trim());
    if (!match) throw new Error('a line is not `module version checksum`');
    add(match[1], match[2], `${match[3] ?? ''} ${match[4]}`);
  }
  return packages;
}

function bundler(text) {
  const { packages, add } = collector();
  if (!/^(?:GEM|GIT|PATH)$/m.test(text)) throw new Error('no `GEM`, `GIT`, or `PATH` section was found');
  const checksums = new Map();
  const found = [];
  let section = '';
  let origin = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      section = line.trim();
      origin = [];
    } else if (/^ {2}(?:remote|revision|ref|branch|tag):/.test(line)) origin.push(line.trim());
    else if (section === 'CHECKSUMS') {
      const match = /^ {2}(\S+) \(([^)]+)\)(.*)$/.exec(line);
      if (match) checksums.set(`${match[1]} ${match[2]}`, match[3].trim());
    } else if (['GEM', 'GIT', 'PATH'].includes(section) && /^ {4}\S/.test(line)) {
      const match = /^ {4}(\S+) \(([^)]+)\)$/.exec(line.trimEnd());
      if (!match) throw new Error('a gem has no version');
      found.push([match[1], match[2], origin]);
    }
  }
  for (const [name, version, remote] of found) add(name, version, [...remote, checksums.get(`${name} ${version}`) ?? '']);
  return packages;
}

function nuget(text) {
  const { packages, add } = collector();
  for (const frameworks of Object.values(object(JSON.parse(text).dependencies, '`dependencies`'))) {
    for (const [name, entry] of Object.entries(object(frameworks, 'a framework'))) {
      if (entry.type !== 'Project') add(name, entry.resolved, entry.contentHash ?? '');
    }
  }
  return packages;
}

function gradle(text) {
  const { packages, add } = collector();
  for (const line of contentLines(text)) {
    if (/^empty=/.test(line)) continue;
    const match = /^([^:=\s]+:[^:=\s]+):([^:=\s]+)=\S*$/.exec(line.trim());
    if (!match) throw new Error('a line is not `group:artifact:version=configurations`');
    add(match[1], match[2]);
  }
  return packages;
}

function pub(text) {
  const { packages, add } = collector();
  if (!/^packages:/m.test(text)) throw new Error('`packages` is missing');
  let section = '';
  let entry = null;
  const flush = () => {
    if (entry) add(entry.name, entry.version, entry.source);
    entry = null;
  };
  for (const line of contentLines(text)) {
    const name = /^ {2}("?)([^\s:"]+)\1:$/.exec(line.trimEnd())?.[2];
    if (/^\S/.test(line)) {
      flush();
      section = line.trimEnd();
    } else if (section === 'packages:' && name) {
      flush();
      entry = { name, version: '', source: [] };
    } else if (entry) {
      const version = /^ {4}version: (.+)$/.exec(line)?.[1];
      if (version) entry.version = unquote(version);
      else if (/^\s+(?:sha256|url|source|resolved-ref|path):/.test(line)) entry.source.push(line.trim());
    }
  }
  flush();
  return packages;
}

function mix(text) {
  const { packages, add } = collector();
  for (const line of contentLines(text)) {
    if (/^(?:%\{\s*)?\}?$/.test(line.trim())) continue;
    const match = /^\s*(?:%\{)?\s*"([^"]+)": \{:(hex|git), (?::"?[^,"]+"?|"[^"]+"), "([^"]+)"/.exec(line);
    if (!match) throw new Error('a line is not a hex or git package');
    add(match[1], match[3], line.trim().replace(/,$/, ''));
  }
  return packages;
}

function terraform(text) {
  const { packages, add } = collector();
  let entry = null;
  for (const line of contentLines(text)) {
    const provider = /^provider "([^"]+)" \{$/.exec(line.trimEnd())?.[1];
    if (provider) entry = { name: provider, version: '', source: [] };
    else if (!entry) throw new Error('a line is outside a `provider` block');
    else if (/^\}/.test(line)) {
      add(entry.name, entry.version, entry.source);
      entry = null;
    } else {
      const version = /^\s*version\s*=\s*"([^"]+)"/.exec(line)?.[1];
      if (version) entry.version = version;
      else if (/"(?:h1|zh):/.test(line)) entry.source.push(line.trim().replace(/,$/, ''));
    }
  }
  if (entry) throw new Error('a `provider` block has no end');
  return packages;
}

const PARSERS = {
  'package-lock.json': npm,
  'npm-shrinkwrap.json': npm,
  'composer.lock': composer,
  'yarn.lock': yarn,
  'pnpm-lock.yaml': pnpm,
  'bun.lock': bun,
  'Cargo.lock': tomlPackages,
  'poetry.lock': tomlPackages,
  'uv.lock': tomlPackages,
  'pdm.lock': tomlPackages,
  'Pipfile.lock': pipfile,
  'go.sum': goSum,
  'Gemfile.lock': bundler,
  'packages.lock.json': nuget,
  'gradle.lockfile': gradle,
  'pubspec.lock': pub,
  'mix.lock': mix,
  '.terraform.lock.hcl': terraform
};

// Known lockfiles without a parser. They stay in the review, with a notice.
const UNPARSED = ['bun.lockb', 'Podfile.lock', 'Package.resolved', 'flake.lock', 'deno.lock', 'conan.lock', 'Chart.lock', 'Cartfile.resolved'];

export const LOCKFILES = [...Object.keys(PARSERS), ...UNPARSED];

const basename = (path) => path.slice(path.lastIndexOf('/') + 1);
export const isLockfile = (path) => LOCKFILES.includes(basename(path));

export function parseLockfile(path, text) {
  const parser = PARSERS[basename(path)];
  if (!parser) throw new Error('its format is not supported');
  if (/^(?:<{7}|>{7}) /m.test(text)) throw new Error('it has conflict markers');
  if (!text.trim()) return new Map();
  return parser(text);
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// Names and versions come from the pull request and reach the reviewer's prompt: one short printable line each.
const clean = (value) => {
  const text = value.replace(/[\p{C}\p{Z}]+/gu, ' ').trim();
  return text.length > 200 ? `${text.slice(0, 200)}... (${hash(value)})` : text;
};

// Where a version comes from: the scheme and host of each URL its lockfile entry names. A host alone says too little when
// anybody can publish there, so a code host keeps the owner, and a URL that does not name exactly this package keeps the
// start of its path (a registry that serves `foo` from the address of `foo-evil` or `@evil/foo`).
const CODE_HOST = /(?:^|\.|\/\/)(?:github|githubusercontent|gitlab|bitbucket|codeberg)\./;
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const decoded = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

function namesPackage(path, name, version) {
  const segments = decoded(path).split('/').filter(Boolean);
  const wanted = name.toLowerCase().split('/');
  const isNameAt = (end) => end >= wanted.length && wanted.every((part, index) => segments[end - wanted.length + index].toLowerCase().replace(/\.git$/, '') === part)
    && !(wanted.length === 1 && segments[end - 2]?.startsWith('@'));
  // An npm registry: `<name>/-/<file>`.
  const dash = segments.indexOf('-');
  if (dash >= 0) return isNameAt(dash);
  if (segments.some((_, index) => isNameAt(index + 1))) return true;
  if (!name.startsWith('@') && segments.some((segment) => segment.startsWith('@'))) return false;
  // A file `<name>-<version>`, where Python and `npm pack` write the separators of the name in their own way.
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(escaped);
  const rest = new RegExp(`^${words.join('[-_.]+')}[-_]v?(\\d.*)$`, 'iu').exec(segments.at(-1) ?? '')?.[1];
  const start = /^\d+(?:\.\d+)?/.exec(version.replace(/^v/, ''))?.[0];
  return rest !== undefined && start !== undefined && rest.startsWith(start) && !/^\d/.test(rest.slice(start.length));
}

export function originsOf(name, version, source) {
  const origins = new Set();
  const text = `${version}\n${source}`;
  const add = (scheme, host, path) => {
    const parts = path.split('/').filter((part) => part && part !== 'repos');
    const bare = host.slice(host.lastIndexOf('@') + 1).toLowerCase();
    const at = `${scheme.toLowerCase()}://${bare}`;
    if (CODE_HOST.test(bare) && bare !== 'npm.pkg.github.com') origins.add([at, ...parts.slice(0, 1)].join('/'));
    else origins.add(parts.length === 0 || namesPackage(path, name, version) ? at : [at, ...parts.slice(0, 2)].join('/'));
  };
  for (const [, scheme, host, path] of text.matchAll(/([a-z][a-z0-9+.-]*):\/\/([^/\s"'#?,)}\]\\]+)([^\s"'#?,)}\]\\]*)/gi)) add(scheme, host, path);
  for (const [, host, path] of text.matchAll(/(?:^|[\s"'@])[\w.-]+@([\w-]+(?:\.[\w-]+)+):(?!\/\/)([^\s"'#?,)}\]\\]+)/g)) add('ssh', host, path);
  // Origins without a host: a file of the repository, and the short form of a code host.
  if (/(?:^|[\s"'@])file:/m.test(text)) origins.add('file:');
  for (const [, host, owner] of text.matchAll(/(?:^|[\s"'@])(github|gitlab|bitbucket|gist):(?!\/\/)([^\s"'#?,)}\]\\/]+)/gm)) origins.add(`${host}:${owner}`);
  // The entry of one name resolved to the package of another: Yarn Berry, and npm, which then writes the real name.
  for (const [, real] of text.matchAll(/"(@?[^@"\s]+)@npm:/g)) if (real !== name) origins.add(`npm:${real}`);
  for (const [, real] of text.matchAll(/^npm-name:(\S+)$/gm)) if (real !== name) origins.add(`npm:${real}`);
  return origins;
}

const composerTag = (source, tag) => new RegExp(`composer-${tag}:\\w+`).exec(source)?.[0];
const withoutTags = (source) => source.replace(/composer-(?:loads|entry):\w+/g, '');

// The packages whose versions differ between two parsed lockfiles. `from` or `to` is null for a package or version that
// was added or removed; a version kept with another URL, checksum, or revision is reported as `(source changed)`.
// `origin` is where the new versions come from, or null when the lockfile does not say. `unknown` lists the changes a
// list of versions does not explain, each with `why`: an origin that no package of the lockfile had, another owner on a
// code host, or no origin where there was one; or, for Composer, other changes to what is loaded or run. The owner of a
// package that was not there is only reported: on a code host, almost every new package has a new one.
export function compareLockfiles(before, after, lockfile) {
  const changes = [];
  const unknown = [];
  const originsIn = (name, versions) => new Set([...versions].flatMap(([version, source]) => [...originsOf(name, version, source)]));
  const hostOf = (origin) => (CODE_HOST.test(origin) ? origin.split('/').slice(0, 3).join('/') : origin);
  const known = new Set([...before].flatMap(([name, versions]) => [...originsIn(name, versions)].map(hostOf)));
  const report = (name, from, to, versions) => {
    const origins = originsIn(name, versions);
    const old = before.get(name) ?? new Map();
    const own = originsIn(name, old);
    const change = { name: clean(name), from, to, origin: origins.size ? clean([...origins].sort(byText).join(', ')) : null, lockfile };
    changes.push(change);
    // A lockfile that did not exist has nothing to compare with, nor has a new package when no other named an origin. A
    // package that was there may only move to a plain host the lockfile already used.
    const isNew = (origin) => !own.has(origin) && (!known.has(hostOf(origin)) || (old.size > 0 && !/^[^/]+:\/\/[^/]+$/.test(origin)));
    const hasNone = ([version, source]) => originsOf(name, version, source).size === 0;
    const loads = new Set([...old.values()].map((source) => composerTag(source, 'loads')));
    if ((known.size || old.size) && [...origins].some(isNew)) unknown.push({ ...change, why: `from ${change.origin}` });
    else if (old.size && ![...old].some(hasNone) && versions.some(hasNone)) unknown.push({ ...change, why: 'without the origin it had' });
    else if (old.size && versions.some(([, source]) => !loads.has(composerTag(source, 'loads')))) unknown.push({ ...change, why: 'with another autoload, type, bin, or plugin class' });
    else if (versions.some(([version, source]) => old.has(version) && withoutTags(old.get(version)) === withoutTags(source))) unknown.push({ ...change, why: 'with other metadata for the same version and origin' });
  };
  for (const name of [...new Set([...before.keys(), ...after.keys()])].sort(byText)) {
    const old = before.get(name) ?? new Map();
    const now = after.get(name) ?? new Map();
    const removed = [...old.keys()].filter((version) => !now.has(version)).sort(byText);
    const added = [...now.keys()].filter((version) => !old.has(version)).sort(byText);
    const list = (versions) => (versions.length ? versions.map(clean).join(', ') : null);
    if (removed.length || added.length) report(name, list(removed), list(added), added.map((version) => [version, now.get(version)]));
    for (const version of [...now.keys()].filter((value) => old.has(value) && old.get(value) !== now.get(value)).sort(byText)) {
      report(name, clean(version), `${clean(version)} (source changed)`, [[version, now.get(version)]]);
    }
  }
  return { changes, unknown };
}
