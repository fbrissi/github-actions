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

function npm(text) {
  const { packages, add } = collector();
  const lock = object(JSON.parse(text), 'the lockfile object');
  if (lock.packages !== undefined) {
    for (const [path, entry] of Object.entries(object(lock.packages, '`packages`'))) {
      const at = path.lastIndexOf('node_modules/');
      if (at < 0) continue; // The project itself and its workspaces.
      const name = path.slice(at + 'node_modules/'.length);
      if (entry.link) add(name, `link:${entry.resolved ?? ''}`);
      else add(name, entry.version, [entry.name ?? '', entry.resolved ?? '', entry.integrity ?? '']);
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

function composer(text) {
  const { packages, add } = collector();
  const lock = object(JSON.parse(text), 'the lockfile object');
  if (!Array.isArray(lock.packages)) throw new Error('`packages` is missing');
  for (const entry of [...lock.packages, ...(lock['packages-dev'] ?? [])]) {
    add(entry.name, entry.version, [entry.source?.url, entry.source?.reference, entry.dist?.url, entry.dist?.reference, entry.dist?.shasum].map((value) => value ?? ''));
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

function pnpm(text) {
  const { packages, add } = collector();
  if (!/^lockfileVersion:/m.test(text)) throw new Error('`lockfileVersion` is missing');
  let section = '';
  let entry = null;
  const flush = () => {
    if (entry) add(entry.name, entry.version, entry.source);
    entry = null;
  };
  for (const line of contentLines(text)) {
    if (!/^\s/.test(line)) {
      flush();
      section = line.trimEnd();
      if (/^packages:\s*\S/.test(line) && section !== 'packages: {}') throw new Error('`packages` has an unknown layout');
      continue;
    }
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
  return packages;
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
  return packages;
}

// Cargo, Poetry, uv, and PDM: TOML with one `[[package]]` table per package.
function tomlPackages(text) {
  const { packages, add } = collector();
  let entry = null;
  let main = false;
  const flush = () => {
    if (entry) add(entry.name, entry.version || (entry.source.length ? 'unversioned' : ''), entry.source);
    entry = null;
  };
  for (const line of contentLines(text)) {
    if (/^\[/.test(line)) {
      main = /^\[\[package\]\]/.test(line);
      if (main || !/^\[+package\./.test(line)) flush();
      if (main) entry = { name: '', version: '', source: [] };
      continue;
    }
    if (!entry) continue;
    const field = main && /^(name|version)\s*=\s*(.+)$/.exec(line);
    if (field) entry[field[1]] = unquote(field[2]);
    else if (/\b(?:url|hash|checksum|source|registry|git|reference|resolved_reference)\b/.test(line)) entry.source.push(line.trim());
  }
  flush();
  if (packages.size === 0 && !/^(?:version|lock-version|\[)/m.test(text)) throw new Error('no `[[package]]` table was found');
  return packages;
}

function pipfile(text) {
  const { packages, add } = collector();
  const lock = object(JSON.parse(text), 'the lockfile object');
  object(lock._meta, '`_meta`');
  for (const [section, entries] of Object.entries(lock)) {
    if (section === '_meta') continue;
    for (const [name, entry] of Object.entries(object(entries, `\`${section}\``))) {
      add(name, entry.version?.replace(/^==/, '') ?? entry.ref ?? entry.path ?? entry.file, [entry.git ?? '', entry.index ?? '', ...(entry.hashes ?? [])]);
    }
  }
  return packages;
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

// The packages whose versions differ between two parsed lockfiles. `from` or `to` is null for a package or version that
// was added or removed; a version kept with another URL, checksum, or revision is reported as `(source changed)`.
export function dependencyChanges(before, after, lockfile) {
  const changes = [];
  for (const name of [...new Set([...before.keys(), ...after.keys()])].sort(byText)) {
    const old = before.get(name) ?? new Map();
    const now = after.get(name) ?? new Map();
    const removed = [...old.keys()].filter((version) => !now.has(version)).sort(byText);
    const added = [...now.keys()].filter((version) => !old.has(version)).sort(byText);
    const list = (versions) => (versions.length ? versions.map(clean).join(', ') : null);
    if (removed.length || added.length) changes.push({ name: clean(name), from: list(removed), to: list(added), lockfile });
    for (const version of [...now.keys()].filter((value) => old.has(value) && old.get(value) !== now.get(value)).sort(byText)) {
      changes.push({ name: clean(name), from: clean(version), to: `${clean(version)} (source changed)`, lockfile });
    }
  }
  return changes;
}
