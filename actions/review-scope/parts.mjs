// Splits the files to review into parts: by directory, with each test next to the code it tests. The result depends only
// on the paths and the line counts.

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const segments = (path) => path.split('/');
const plain = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

const TEST_DIRECTORIES = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'e2e', 'androidtest', 'integrationtest']);
// Directory names that say nothing about the module a file belongs to.
const GENERIC_DIRECTORIES = new Set([...TEST_DIRECTORIES, 'src', 'lib', 'app', 'main', 'source', 'unit', 'feature', 'integration', 'functional', 'java', 'kotlin', 'scala', 'groovy', 'com', 'org', 'net', 'io', 'internal', 'pkg', 'packages', 'modules', 'apps', 'mocks']);
const COMMON_NAMES = new Set(['main', 'index', 'app', 'init', 'mod', 'lib', 'util', 'utils', 'helper', 'helpers', 'types', 'config', 'server', 'client']);
const FAMILIES = [
  ['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts', 'vue', 'svelte'],
  ['java', 'kt', 'kts', 'groovy', 'scala'],
  ['c', 'cc', 'cpp', 'cxx', 'h', 'hh', 'hpp', 'm', 'mm'],
  ['ex', 'exs'],
  ['sh', 'bash', 'bats']
];

function describePath(path) {
  const directories = segments(path);
  const base = directories.pop();
  const dot = base.lastIndexOf('.');
  const name = dot > 0 ? base.slice(0, dot) : base;
  const extension = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  const family = FAMILIES.findIndex((members) => members.includes(extension));
  return { path, directories, name, extension, family: family < 0 ? extension : family };
}

// The name of the code a test file is about, or null when the file is not a test.
export function testSubject(path) {
  const { directories, name, extension } = describePath(path);
  const stripped = name
    .replace(/[._-](?:test|tests|spec|specs|e2e|cy)$/i, '')
    .replace(/^(?:test|spec)[._-]/i, '')
    .replace(/(?<=[\p{Ll}\p{N}])(?:Test|Tests|TestCase|Spec|Specs|IT)$/u, '')
    .replace(/^Test(?=\p{Lu})/u, '');
  if (stripped !== name) return stripped;
  if (extension === 'bats') return name;
  return directories.some((directory) => TEST_DIRECTORIES.has(directory.toLowerCase())) ? name : null;
}

function sharedPrefix(a, b) {
  let count = 0;
  while (count < a.length && count < b.length && a[count] === b[count]) count += 1;
  return count;
}

// The directory names that identify a module, below what two paths have in common.
const moduleNames = (directories, depth = 0) => new Set(directories.slice(depth).map((directory) => plain(directory.replace(/[._-]?tests?$/i, ''))).filter((name) => name && !GENERIC_DIRECTORIES.has(name)));

function relation(test, code) {
  const prefix = sharedPrefix(test.directories, code.directories);
  const count = (depth) => {
    const known = moduleNames(code.directories, depth);
    return [...moduleNames(test.directories, depth)].filter((name) => known.has(name)).length;
  };
  const below = count(prefix);
  return { item: code, prefix, shared: count(0), below, elsewhere: below === 0 && moduleNames(test.directories, prefix).size > 0 && moduleNames(code.directories, prefix).size > 0 };
}

// Files that are reviewed together: a code file with its tests, or one file. `anchor` is the path that places the unit.
function unitsOf(files) {
  const all = files.map((file) => ({ file, ...describePath(file.path), subject: testSubject(file.path) }));
  const code = all.filter((item) => item.subject === null);
  const units = new Map(code.map((item) => [item.path, { anchor: item.path, files: [item.file] }]));
  const closest = (test, relations, key) => relations
    .sort((a, b) => b[key] - a[key] || b.prefix - a.prefix || (b.item.extension === test.extension) - (a.item.extension === test.extension) || byText(a.item.path, b.item.path))[0];
  for (const test of all.filter((item) => item.subject !== null)) {
    const relations = code.filter((item) => item.family === test.family).map((item) => relation(test, item));
    // Next to its code, or with a name many modules use, a test is not about a file of another module.
    const local = COMMON_NAMES.has(plain(test.subject)) || !test.directories.some((directory) => TEST_DIRECTORIES.has(directory.toLowerCase()));
    const named = closest(test, relations.filter(({ item, elsewhere }) => plain(test.subject) !== '' && plain(item.name) === plain(test.subject) && !(local && elsewhere)), 'shared');
    if (named) {
      units.get(named.item.path).files.push(test.file);
      continue;
    }
    // No code file has its name: place it with a module whose name its own directories repeat, if any.
    const near = closest(test, relations.filter(({ below }) => below > 0), 'below');
    const anchor = near ? [...near.item.directories, test.path.slice(test.path.lastIndexOf('/') + 1)].join('/') : test.path;
    units.set(test.path, { anchor, files: [test.file] });
  }
  return [...units.values()].sort(byUnit);
}

const byUnit = (a, b) => byText(a.anchor, b.anchor) || byText(a.files[0].path, b.files[0].path);
const linesOf = (files) => files.reduce((sum, file) => sum + (file.lines ?? file.additions + file.deletions), 0);

function group(units) {
  const files = units.flatMap((unit) => unit.files);
  return { units, files: files.length, lines: linesOf(files) };
}

const join = (a, b) => ({ units: [...a.units, ...b.units].sort(byUnit), files: a.files + b.files, lines: a.lines + b.lines });

// Packs from the deepest directory up, so files only share a part with another directory after their own directory was
// packed, and a directory that fits is never split. In each directory the fullest group goes first, into the fullest
// part that can still take it. No two parts of the result would fit in one.
function pack(units, depth, limits) {
  const fullness = (candidate) => Math.max(candidate.lines / limits.maxLines, candidate.files / limits.maxFiles);
  const children = new Map();
  const groups = [];
  for (const unit of units) {
    const path = segments(unit.anchor);
    if (path.length <= depth + 1) {
      groups.push(group([unit]));
      continue;
    }
    if (!children.has(path[depth])) children.set(path[depth], []);
    children.get(path[depth]).push(unit);
  }
  for (const child of children.values()) groups.push(...pack(child, depth + 1, limits));
  groups.sort((a, b) => fullness(b) - fullness(a) || byUnit(a.units[0], b.units[0]));
  const packed = [];
  for (const item of groups) {
    let best = -1;
    let filled = 0;
    packed.forEach((part, index) => {
      const full = fullness({ files: part.files + item.files, lines: part.lines + item.lines });
      if (full <= 1 && full > filled) {
        best = index;
        filled = full;
      }
    });
    if (best < 0) packed.push(item);
    else packed[best] = join(packed[best], item);
  }
  return packed;
}

function titleOf(units) {
  if (units.length === 1) return units[0].files[0].path;
  const directories = units.map((unit) => segments(unit.anchor).slice(0, -1));
  const common = directories.reduce((prefix, item) => prefix.slice(0, sharedPrefix(prefix, item)));
  const below = [...new Set(directories.map((item) => item.slice(0, common.length + 1).join('/') || 'repository root'))];
  if (below.length === 1) return below[0];
  const names = below.slice(0, 3).join(', ');
  return below.length > 3 ? `${names}, and ${below.length - 3} more` : names;
}

export function splitParts(files, { maxLines, maxFiles }) {
  if (files.length === 0) return [];
  // A code file and its tests stay together whatever their size, unless there are too many files for one part.
  const units = unitsOf(files).flatMap((unit) => {
    if (unit.files.length <= maxFiles) return [unit];
    const slices = [];
    for (let index = 0; index < unit.files.length; index += maxFiles) slices.push({ anchor: unit.anchor, files: unit.files.slice(index, index + maxFiles) });
    return slices;
  });
  const parts = pack(units, 0, { maxLines, maxFiles }).sort((a, b) => byUnit(a.units[0], b.units[0]));
  return parts.map((part, index) => ({
    id: String(index + 1),
    title: titleOf(part.units),
    files: part.units.flatMap((unit) => unit.files.map((file) => file.path)),
    lines: part.lines
  }));
}
