// Decides, with no AI involved, which files of a pull request must be reviewed and in which parts. It reads git objects
// only: nothing in the checked-out head (attributes, configuration, submodule settings) can change the answer. A file is
// left out only when a rule proves it needs no review; whatever cannot be proved stays in. See README.md.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { globToRegExp } from '../pr-gate/main.mjs';
import { LOCKFILES, compareLockfiles, isLockfile, parseLockfile } from './lockfiles.mjs';
import { splitParts } from './parts.mjs';

export const DEFAULT_LIMITS = { maxLines: 3000, maxFiles: 100, maxParts: 12 };
// Raise it when the exclusion rules change in code: a review made under other rules then never excludes a file.
const POLICY_VERSION = 2;
// Only what nothing runs: a name or a header does not prove that a generator wrote a file, so generated code stays in the
// review unless the project excludes it on the base branch.
const GENERATED = ['**/*.js.map', '**/*.css.map'];
// Formats a reviewer cannot read and nothing executes. Other binary files (programs, archives, a source file with a NUL
// byte) stay in the review.
const ASSETS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'icns', 'bmp', 'tif', 'tiff', 'psd', 'woff', 'woff2', 'ttf', 'otf', 'eot', 'mp3', 'mp4', 'm4a', 'wav', 'ogg', 'webm', 'mov', 'avi', 'flac', 'pdf']);
// Binary files the reading tool of a harness can still show.
const SHOWN = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf']);
// A changed line counts as one more line for every this many bytes, about three times the average of source code.
const LINE_BYTES = 100;
// What an agent can read in full. Claude Code returns at least 25000 tokens for one read, and a token is at least one
// byte; OpenCode cuts every line at 2000 characters, so its callers pass less.
const MAX_LINE_BYTES = 25_000;
const MAX_CHANGE_BYTES = 1024 * 1024;
const REGULAR = new Set(['100644', '100755']);
const NONE = '000000';
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LIST_LIMIT = 100;

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const basename = (path) => path.slice(path.lastIndexOf('/') + 1);
const short = (sha) => sha.slice(0, 12);

// --- Git -----------------------------------------------------------------------------------------------------------

// Paths are bytes in git. They are handled as latin1 strings, one character per byte, so that no two paths collapse
// into one, and decoded only to match a pattern or to write them.
export function createGit(directory) {
  const run = (args, input, maxBuffer = 256 * 1024 * 1024) => execFileSync('git', ['--no-replace-objects', '--literal-pathspecs', '-c', 'core.attributesFile=/dev/null', ...args], {
    cwd: directory,
    input,
    env: { ...process.env, GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    maxBuffer
  });
  const text = (args, input) => run(args, input).toString('latin1');
  const fields = (args, input) => text(args, input).split('\0').slice(0, -1);

  const version = /(\d+)\.(\d+)/.exec(text(['--version']));
  if (Number(version?.[1]) < 2 || (Number(version?.[1]) === 2 && Number(version?.[2]) < 41)) throw new Error('git 2.41 or later is required.');
  if (text(['rev-parse', '--is-shallow-repository']).trim() !== 'false') throw new Error('The clone is shallow, so the merge base cannot be trusted. Fetch the full history first.');
  const emptyTree = text(['hash-object', '-t', 'tree', '--stdin'], '').trim();
  // Attributes of the checked-out files could turn a source file into a binary one, so none are read.
  const plain = `--attr-source=${emptyTree}`;
  const diffFlags = ['--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--no-relative', '--diff-algorithm=myers', '--no-color', '--no-indent-heuristic'];

  return {
    hasCommit(sha) {
      try {
        return text(['cat-file', '-t', sha]).trim() === 'commit';
      } catch {
        return false;
      }
    },
    mergeBases(a, b) {
      try {
        return text(['merge-base', '--all', a, b]).trim().split('\n').filter(Boolean);
      } catch (error) {
        if (error.status === 1) return [];
        throw error;
      }
    },
    // Every path whose content or mode differs, with renames.
    diff(from, to) {
      const renames = ['-M50%', '-l5000'];
      const raw = fields([plain, 'diff-tree', '-r', '-z', '--raw', '--no-abbrev', ...renames, ...diffFlags, from, to]);
      const entries = [];
      for (let index = 0; index < raw.length;) {
        const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(raw[index]);
        if (!match) throw new Error('git diff-tree returned an unknown record.');
        const [, oldMode, newMode, oldSha, newSha, letter] = match;
        const renamed = letter === 'R';
        entries.push({ letter, oldMode, newMode, oldSha, newSha, previous: renamed ? raw[index + 1] : null, path: raw[index + (renamed ? 2 : 1)] });
        index += renamed ? 3 : 2;
      }
      const counts = new Map();
      const numbers = fields([plain, 'diff-tree', '-r', '-z', '--numstat', ...renames, ...diffFlags, from, to]);
      for (let index = 0; index < numbers.length;) {
        const match = /^(\d+|-)\t(\d+|-)\t([^]*)$/.exec(numbers[index]);
        if (!match) throw new Error('git diff-tree returned an unknown line count.');
        const renamed = match[3] === '';
        counts.set(renamed ? numbers[index + 2] : match[3], match[1] === '-' ? null : [Number(match[1]), Number(match[2])]);
        index += renamed ? 3 : 1;
      }
      return entries.map((entry) => {
        const count = counts.get(entry.path);
        return { ...entry, binary: count === null, additions: count?.[0] ?? 0, deletions: count?.[1] ?? 0 };
      });
    },
    // The paths whose content or mode differs, without pairing renames.
    changed(from, to) {
      return new Set(fields(['diff-tree', '-r', '-z', '--name-only', '--no-renames', ...diffFlags, from, to]));
    },
    blob: (sha) => run(['cat-file', 'blob', sha]),
    // The size of a text change: the bytes of its added and removed lines, and of the longest one.
    changeSize({ oldMode, newMode, oldSha, newSha }) {
      let bytes = 0;
      let longest = 0;
      const count = (content, from, to) => {
        for (let start = from; start < to;) {
          const found = content.indexOf(10, start);
          const end = found < 0 || found > to ? to : found;
          bytes += end - start;
          longest = Math.max(longest, end - start);
          start = end + 1;
        }
      };
      try {
        if (oldMode === NONE || newMode === NONE) {
          const content = run(['cat-file', 'blob', newMode === NONE ? oldSha : newSha]);
          count(content, 0, content.length);
          return { bytes, longest };
        }
        const patch = run([plain, 'diff', '--text', '-U0', ...diffFlags, oldSha, newSha]);
        for (let start = Math.max(0, patch.indexOf('\n@@')); start < patch.length;) {
          const found = patch.indexOf(10, start);
          const end = found < 0 ? patch.length : found;
          if (patch[start] === 0x2b || patch[start] === 0x2d) count(patch, start + 1, end);
          start = end + 1;
        }
        return { bytes, longest };
      } catch (error) {
        if (error.code !== 'ENOBUFS') throw error;
        return { bytes: Infinity, longest: Infinity };
      }
    },
    // Git's own test, a NUL in the first 8000 bytes, without reading a large blob whole.
    isBinary(sha) {
      let start;
      try {
        start = run(['cat-file', 'blob', sha], undefined, 8000);
      } catch (error) {
        if (error.code !== 'ENOBUFS') throw error;
        start = error.stdout;
      }
      return start.subarray(0, 8000).includes(0);
    },
    // The regular file at a path of a commit, null when there is none.
    file(commit, path) {
      const record = fields(['ls-tree', '-z', '--full-tree', commit, '--', path])[0];
      if (record === undefined) return null;
      const match = /^(\d{6}) blob ([0-9a-f]+)\t/.exec(record);
      if (!match || !REGULAR.has(match[1])) throw new Error('it is not a regular file');
      return run(['cat-file', 'blob', match[2]]).toString('utf8');
    },
    attributeFiles(commit) {
      return fields(['ls-tree', '-r', '-z', '--full-tree', commit]).filter((record) => /[\t/]\.gitattributes$/.test(record));
    },
    // Map<path, Map<attribute, value>> from the `.gitattributes` files of one commit.
    attributes(commit, paths, names) {
      const result = new Map(paths.map((path) => [path, new Map()]));
      if (paths.length === 0) return result;
      const input = Buffer.from(paths.map((path) => `${path}\0`).join(''), 'latin1');
      const values = fields(['check-attr', `--source=${commit}`, '-z', '--stdin', ...names], input);
      for (let index = 0; index + 2 < values.length; index += 3) result.get(values[index])?.set(values[index + 1], values[index + 2]);
      return result;
    }
  };
}

// The path as text. A path that is not UTF-8 is written the way git quotes it, and `exact` is false.
export function displayPath(raw) {
  const bytes = Buffer.from(raw, 'latin1');
  const text = bytes.toString('utf8');
  if (Buffer.from(text, 'utf8').equals(bytes)) return { path: text, exact: true };
  const quoted = [...bytes].map((byte) => {
    if (byte === 0x22 || byte === 0x5c) return `\\${String.fromCharCode(byte)}`;
    return byte < 0x20 || byte > 0x7e ? `\\${byte.toString(8).padStart(3, '0')}` : String.fromCharCode(byte);
  });
  return { path: `"${quoted.join('')}"`, exact: false };
}

// --- Input ---------------------------------------------------------------------------------------------------------

export function readContext(env) {
  const sha = (name) => {
    const value = String(env[`REVIEW_SCOPE_${name}`] ?? '').trim();
    if (!SHA.test(value)) throw new Error(`${name.toLowerCase().replace('_', '-')} must be a full lowercase commit SHA.`);
    return value;
  };
  const limit = (name) => {
    const value = String(env[`REVIEW_SCOPE_${name}`] ?? '').trim();
    if (value === '') return undefined;
    if (!/^[1-9]\d{0,6}$/.test(value)) throw new Error(`${name.toLowerCase().replace('_', '-')} must be a positive integer.`);
    return Number(value);
  };
  const directory = realpathSync(env.REVIEW_SCOPE_DIRECTORY || env.GITHUB_WORKSPACE || process.cwd());
  const output = env.REVIEW_SCOPE_OUTPUT_DIRECTORY || (env.RUNNER_TEMP ? join(env.RUNNER_TEMP, 'review-scope') : '');
  if (!output) throw new Error('output-directory is required outside a GitHub Actions runner.');
  return {
    directory,
    output: resolve(output),
    base: sha('BASE_SHA'),
    head: sha('HEAD_SHA'),
    configPath: env.REVIEW_SCOPE_CONFIG_PATH || '.github/review-scope.json',
    previousReviewPath: env.REVIEW_SCOPE_PREVIOUS_REVIEW_PATH || '',
    sourceReviewsPath: env.REVIEW_SCOPE_SOURCE_REVIEWS_PATH || '',
    limits: { maxLines: limit('MAX_LINES'), maxFiles: limit('MAX_FILES'), maxParts: limit('MAX_PARTS') },
    maxLineBytes: limit('MAX_LINE_BYTES')
  };
}

function isInside(directory, path) {
  const way = relative(directory, path);
  return way === '' || (way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way));
}

// A review fact read from the clone could have been committed by the pull request itself.
function readFacts(directory, path, input) {
  const clone = realpathSync(directory);
  let real;
  let named;
  try {
    real = realpathSync(path);
    named = join(realpathSync(dirname(resolve(path))), basename(path));
  } catch {
    throw new Error('the file does not exist');
  }
  if (isInside(clone, named) || isInside(clone, real)) throw new Error(`${input} must be outside the clone: the pull request could have written it`);
  return JSON.parse(readFileSync(real, 'utf8'));
}

const PATTERN_KEYS = ['exclude', 'include'];

export function parseConfig(text) {
  const config = JSON.parse(text);
  if (!isObject(config)) throw new Error('it is not a JSON object');
  const unknown = Object.keys(config).filter((key) => ![...PATTERN_KEYS, ...Object.keys(DEFAULT_LIMITS)].includes(key));
  if (unknown.length) throw new Error(`unknown key ${JSON.stringify(unknown[0])}`);
  const result = { exclude: [], include: [], limits: {} };
  for (const key of PATTERN_KEYS) {
    if (config[key] === undefined) continue;
    if (!Array.isArray(config[key])) throw new Error(`\`${key}\` is not a list`);
    for (const item of config[key]) {
      const rule = typeof item === 'string' ? { pattern: item } : item;
      if (!isObject(rule) || typeof rule.pattern !== 'string' || !rule.pattern || !['string', 'undefined'].includes(typeof rule.reason)) {
        throw new Error(`an \`${key}\` item is not a pattern or an object with \`pattern\` and \`reason\``);
      }
      if (rule.pattern.startsWith('!')) throw new Error('a pattern starts with `!`: use `include`');
      result[key].push({ pattern: rule.pattern, reason: rule.reason ?? '', regexp: globToRegExp(rule.pattern) });
    }
  }
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    if (config[key] === undefined) continue;
    if (!Number.isSafeInteger(config[key]) || config[key] < 1) throw new Error(`\`${key}\` is not a positive integer`);
    result.limits[key] = config[key];
  }
  return result;
}

function parseCommits(value) {
  if (!isObject(value) || !SHA.test(value.base ?? '') || !SHA.test(value.head ?? '')) throw new Error('it has no full `base` and `head` commit SHAs');
  return { base: value.base, head: value.head };
}

// The record this action wrote for a review, which the caller marked as complete. `complete` must be exactly true.
export function parseReview(value) {
  const commits = parseCommits(value);
  if (value.schema !== 1) throw new Error('its schema is not 1');
  if (value.complete !== true) throw new Error('the review was not complete');
  if (typeof value.policy !== 'string' || !value.policy) throw new Error('it has no `policy`');
  if (!Array.isArray(value.sourceApproved) || value.sourceApproved.some((path) => typeof path !== 'string')) throw new Error('it has no `sourceApproved` list');
  return { ...commits, policy: value.policy, sourceApproved: new Set(value.sourceApproved) };
}

// --- Rules ---------------------------------------------------------------------------------------------------------

const GENERATED_RULES = GENERATED.map((pattern) => ({ pattern, regexp: globToRegExp(pattern) }));
const matching = (rules, path) => rules.find((rule) => rule.regexp.test(path));

function readRules(git, ctx, notices) {
  let config = { exclude: [], include: [], limits: {} };
  let valid = true;
  try {
    const text = git.file(ctx.base, ctx.configPath);
    if (text !== null) config = parseConfig(text);
  } catch (error) {
    // Its `include` rules are unknown, so no path rule may exclude anything.
    valid = false;
    notices.push(`The configuration ${JSON.stringify(ctx.configPath)} at the base commit cannot be used (${oneLine(error.message)}), so no lockfile, binary, or generated file was excluded.`);
  }
  const policy = createHash('sha256').update(JSON.stringify({
    version: POLICY_VERSION,
    lockfiles: LOCKFILES,
    generated: GENERATED,
    assets: [...ASSETS],
    valid,
    exclude: config.exclude.map((rule) => rule.pattern),
    include: config.include.map((rule) => rule.pattern),
    configPath: ctx.configPath,
    attributes: git.attributeFiles(ctx.base)
  })).digest('hex');
  return { ...config, valid, policy };
}

// Files that change what later reviews see are always reviewed.
const isScopeRule = (path, configPath) => path === configPath || ['.gitattributes', '.gitmodules'].includes(basename(path));

// The rule that excludes one path by its name and attributes, or null.
function pathRule(path, attributes, rules) {
  if (matching(rules.include, path)) return null;
  if (isLockfile(path)) return { kind: 'lockfile', reason: 'lockfile' };
  const project = matching(rules.exclude, path);
  if (project) return { kind: 'project', reason: `project configuration: ${project.pattern}${project.reason ? ` (${project.reason})` : ''}` };
  const generated = attributes.get('linguist-generated');
  if (generated === 'set' || generated === 'true') return { kind: 'generated', reason: 'generated file (.gitattributes)' };
  const pattern = generated === 'unset' || generated === 'false' ? null : matching(GENERATED_RULES, path);
  if (pattern) return { kind: 'generated', reason: `generated file (default pattern ${pattern.pattern})` };
  const extension = /\.([^./]+)$/.exec(path)?.[1].toLowerCase();
  if (ASSETS.has(extension) || attributes.get('binary') === 'set') return { kind: 'binary', reason: 'binary file' };
  return null;
}

// Path rules are about the content of ordinary files: a link, a submodule, or a file that becomes executable stays.
function isOrdinary(entry) {
  if (![entry.oldMode, entry.newMode].every((mode) => mode === NONE || REGULAR.has(mode))) return false;
  return !(entry.newMode === '100755' && entry.oldMode !== '100755');
}

function lockfileChanges(git, entry, path, previousPath) {
  const parse = (mode, sha, name) => (mode === NONE ? new Map() : parseLockfile(name, git.blob(sha).toString('utf8')));
  const after = parse(entry.newMode, entry.newSha, path);
  const compared = entry.olds.map((old) => {
    const before = parse(old.mode, old.sha, previousPath ?? path);
    const result = compareLockfiles(before, after, path);
    // What the parser does not read may still matter, so a change it cannot name is never "nothing changed".
    const unexplained = old.mode !== NONE && entry.newMode !== NONE && old.sha !== entry.newSha
      && (before.settings !== after.settings || result.changes.length === 0);
    return { ...result, unexplained };
  });
  return {
    changes: compared.flatMap(({ changes }) => changes),
    unknown: compared.flatMap(({ unknown }) => unknown),
    unexplained: compared.some(({ unexplained }) => unexplained)
  };
}

// --- Scope ---------------------------------------------------------------------------------------------------------

const STATUS = { A: 'added', D: 'deleted', M: 'modified', R: 'renamed', T: 'type-changed' };
const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim().slice(0, 300);

function listFiles(git, mergeBases, head) {
  const files = new Map();
  mergeBases.forEach((mergeBase, position) => {
    for (const entry of git.diff(mergeBase, head)) {
      const known = files.get(entry.path);
      const old = { mode: entry.oldMode, sha: entry.oldSha };
      if (known) {
        known.olds.push(old);
        continue;
      }
      const { path, exact } = displayPath(entry.path);
      const previous = entry.previous === null ? null : displayPath(entry.previous);
      files.set(entry.path, { ...entry, raw: entry.path, path, exact: exact && (previous?.exact ?? true), previousRaw: entry.previous, previousPath: previous?.path ?? null, olds: [old], position });
    }
  });
  const list = [...files.values()].sort((a, b) => byText(a.path, b.path));
  if (new Set(list.map((entry) => entry.path)).size !== list.length) throw new Error('Two changed files have names that cannot be told apart.');
  return list;
}

// Whether the change of a file is exactly the one another review saw: the same content and mode before and after, for
// both names of a rename. It compares trees, not history, so a rebase, a force push, or a merge of the base branch
// needs no special case.
function sameChange(git, review, mergeBases, head) {
  const reviewBases = git.mergeBases(review.base, review.head);
  if (reviewBases.length === 0) throw new Error('its commits have no merge base');
  const differences = [git.changed(review.head, head)];
  for (const old of reviewBases) for (const now of mergeBases) differences.push(git.changed(old, now));
  return (entry) => [entry.raw, entry.previousRaw].every((path) => path === null || differences.every((paths) => !paths.has(path)));
}

function previousReview(git, ctx, rules, mergeBases, notices) {
  if (!ctx.previousReviewPath) return null;
  try {
    const review = parseReview(readFacts(ctx.directory, ctx.previousReviewPath, 'previous-review-path'));
    if (review.policy !== rules.policy) throw new Error('the exclusion rules changed since then');
    for (const sha of [review.base, review.head]) if (!git.hasCommit(sha)) throw new Error(`commit ${short(sha)} is not in the clone`);
    const same = sameChange(git, review, mergeBases, ctx.head);
    // A file that review left out because of a source pull request was not read then: only the same reason excludes it.
    const covers = (entry) => same(entry) && ![entry.path, entry.previousPath].some((path) => review.sourceApproved.has(path));
    return { head: review.head, covers };
  } catch (error) {
    notices.push(`The previous review was not used, so nothing is excluded because of it: ${oneLine(error.message)}.`);
    return null;
  }
}

// The changes an approved source pull request of a release already got reviewed. Any doubt about one source pull request
// turns the whole rule off: only the full list shows that a file was changed by a single one.
function sourceReviews(git, ctx, rules, mergeBases, notices) {
  if (!ctx.sourceReviewsPath) return null;
  try {
    const list = readFacts(ctx.directory, ctx.sourceReviewsPath, 'source-reviews-path');
    if (!Array.isArray(list)) throw new Error('it is not a JSON list');
    const seen = new Set();
    const sources = list.map((value) => {
      const pull = value?.pull;
      if (!Number.isSafeInteger(pull) || pull < 1 || seen.has(pull)) throw new Error('a pull request has no number, or is listed twice');
      seen.add(pull);
      try {
        const { base, head } = parseCommits(value);
        for (const sha of [base, head]) if (!git.hasCommit(sha)) throw new Error(`commit ${short(sha)} is not in the clone`);
        const bases = git.mergeBases(base, head);
        if (bases.length === 0) throw new Error('its commits have no merge base');
        if (bases.includes(head)) throw new Error('its base already contains its head, so its changes are unknown');
        return { pull, value, changed: new Set(bases.flatMap((from) => [...git.changed(from, head)])) };
      } catch (error) {
        throw new Error(`#${pull}: ${error.message}`);
      }
    });
    for (const source of sources) {
      if (source.value.approved !== true) continue;
      try {
        const review = parseReview(source.value);
        if (review.policy !== rules.policy) throw new Error('it was reviewed under other exclusion rules');
        source.review = review;
        source.same = sameChange(git, review, mergeBases, ctx.head);
      } catch (error) {
        source.review = null;
        notices.push(`The approval of #${source.pull} excludes nothing: ${oneLine(error.message)}.`);
      }
    }
    return (entry) => {
      const paths = [entry.raw, entry.previousRaw].filter((path) => path !== null);
      const touching = sources.filter((source) => paths.some((path) => source.changed.has(path)));
      if (touching.length !== 1 || !touching[0].review || !touching[0].same(entry)) return null;
      if ([entry.path, entry.previousPath].some((path) => touching[0].review.sourceApproved.has(path))) return null;
      return touching[0];
    };
  } catch (error) {
    notices.push(`The source reviews were not used, so nothing is excluded because of them: ${oneLine(error.message)}.`);
    return null;
  }
}

// Why an agent cannot read the whole change of a file, or null, and how many lines the change counts for.
function measure(git, entry, maxLineBytes) {
  const lines = entry.additions + entry.deletions;
  const isBlob = (mode) => mode !== NONE && mode !== '160000';
  if (entry.oldSha === entry.newSha || ![entry.oldMode, entry.newMode].every((mode) => mode === NONE || isBlob(mode))) return { lines, unreadable: null };
  const deleted = entry.newMode === NONE;
  if (entry.binary) {
    const extension = /\.([^./]+)$/.exec(entry.path)?.[1].toLowerCase();
    return { lines, unreadable: deleted || SHOWN.has(extension) ? null : 'binary content' };
  }
  const { bytes, longest } = git.changeSize(entry);
  // Nobody has to read what a deleted file held line by line.
  if (!deleted && longest > maxLineBytes) return { lines, unreadable: `a line longer than ${maxLineBytes} bytes` };
  if (!deleted && bytes > MAX_CHANGE_BYTES) return { lines, unreadable: `more than ${MAX_CHANGE_BYTES} changed bytes` };
  return { lines: deleted ? lines : Math.max(lines, Math.ceil(bytes / LINE_BYTES)), unreadable: null };
}

export function buildScope(ctx, git = createGit(ctx.directory)) {
  for (const sha of [ctx.base, ctx.head]) if (!git.hasCommit(sha)) throw new Error(`Commit ${sha} is not in the clone.`);
  const mergeBases = git.mergeBases(ctx.base, ctx.head);
  if (mergeBases.length === 0) throw new Error(`No merge base between ${ctx.base} and ${ctx.head}.`);

  const notices = [];
  const rules = readRules(git, ctx, notices);
  const limits = Object.fromEntries(Object.entries(DEFAULT_LIMITS).map(([key, value]) => [key, ctx.limits?.[key] ?? rules.limits[key] ?? value]));
  const entries = listFiles(git, mergeBases, ctx.head);
  const attributes = git.attributes(ctx.base, [...new Set(entries.flatMap((entry) => [entry.raw, entry.previousRaw]).filter((path) => path !== null))], ['linguist-generated', 'binary']);
  const previous = previousReview(git, ctx, rules, mergeBases, notices);
  const source = sourceReviews(git, ctx, rules, mergeBases, notices);

  const files = [];
  const excluded = [];
  const dependencies = [];
  const sourceApproved = [];

  const excludedByPath = (entry) => {
    if (!rules.valid || !isOrdinary(entry)) return null;
    const rule = pathRule(entry.path, attributes.get(entry.raw), rules);
    if (!rule) return null;
    // Moving code to an excluded path must not hide that it left its place.
    if (entry.previousPath !== null && pathRule(entry.previousPath, attributes.get(entry.previousRaw), rules)?.kind !== rule.kind) return null;
    if (rule.kind === 'binary') {
      const sides = [[entry.newMode, entry.newSha], ...entry.olds.map((old) => [old.mode, old.sha])].filter(([mode]) => mode !== NONE);
      return sides.every(([, sha]) => git.isBinary(sha)) ? rule.reason : null;
    }
    if (rule.kind !== 'lockfile') return rule.reason;
    try {
      const { changes, unknown, unexplained } = lockfileChanges(git, entry, entry.path, entry.previousPath);
      const seen = new Set();
      dependencies.push(...changes.filter((change) => !seen.has(JSON.stringify(change)) && seen.add(JSON.stringify(change))));
      if (unknown.length) {
        const names = [...new Set(unknown.map(({ name, why }) => `${name} ${why}`))];
        notices.push(`The lockfile ${JSON.stringify(entry.path)} stays in the review because packages come from a new origin or changed in a way their versions do not show: ${oneLine(names.slice(0, 5).join('; '))}${names.length > 5 ? `; and ${names.length - 5} more` : ''}.`);
        return null;
      }
      if (unexplained) {
        notices.push(`The lockfile ${JSON.stringify(entry.path)} stays in the review because something else than its package versions and sources changed.`);
        return null;
      }
      return changes.length ? `${rule.reason}: its package changes are in \`dependencies\`` : `${rule.reason}: no package version or source changed`;
    } catch (error) {
      notices.push(`The lockfile ${JSON.stringify(entry.path)} stays in the review because its packages could not be read: ${oneLine(error.message)}.`);
      return null;
    }
  };

  for (const entry of entries) {
    const { path, previousPath } = entry;
    if (isScopeRule(path, ctx.configPath) || (previousPath !== null && isScopeRule(previousPath, ctx.configPath))) {
      notices.push(`${JSON.stringify(path)} changes in this pull request. The rules of the base commit were used.`);
    } else if (entry.exact) {
      const reason = excludedByPath(entry);
      if (reason) {
        excluded.push({ path, reason });
        continue;
      }
      const approval = source?.(entry);
      if (approval) {
        excluded.push({ path, reason: `identical to the content approved in #${approval.pull}` });
        sourceApproved.push(path);
        continue;
      }
      if (previous?.covers(entry)) {
        excluded.push({ path, reason: `unchanged since the last complete review (${short(previous.head)})` });
        continue;
      }
    }
    const modeOnly = entry.letter === 'M' && entry.oldSha === entry.newSha;
    const { lines, unreadable } = measure(git, entry, ctx.maxLineBytes ?? MAX_LINE_BYTES);
    files.push({
      path,
      status: modeOnly ? 'mode-changed' : STATUS[entry.letter] ?? 'modified',
      ...(previousPath === null ? {} : { previousPath }),
      additions: entry.additions,
      deletions: entry.deletions,
      ...(lines > entry.additions + entry.deletions ? { lines } : {}),
      ...(unreadable ? { unreadable } : {})
    });
    if (unreadable) notices.push(`${JSON.stringify(path)} cannot be read in full by an agent (${unreadable}), so the review stays partial. If it needs no review, exclude it in the configuration of the base branch.`);
    else if (entry.binary) notices.push(`${JSON.stringify(path)} has binary content and stays in the review: its lines are not counted.`);
    if (entry.position > 0) notices.push(`${JSON.stringify(path)} differs only from the merge base ${mergeBases[entry.position]}, not from ${mergeBases[0]}.`);
  }

  const parts = splitParts(files, limits);
  const overLimit = parts.length > limits.maxParts;
  if (overLimit) notices.push(`The change needs ${parts.length} parts and the limit is ${limits.maxParts}: a person must decide how to review it.`);
  return {
    scope: { schema: 1, base: mergeBases[0], head: ctx.head, files, excluded, dependencies, parts, overLimit },
    record: { schema: 1, base: ctx.base, head: ctx.head, policy: rules.policy, sourceApproved, complete: false },
    notices
  };
}

// --- Command -------------------------------------------------------------------------------------------------------

// Paths come from the pull request: they must not break out of a code span or start a workflow command.
const code = (text) => `<code>${oneLine(text).replace(/[&<>`|*_[\]\\]/g, (char) => `&#${char.charCodeAt(0)};`)}</code>`;
const command = (text) => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

export function summaryOf({ scope, notices }) {
  const cap = (items) => (items.length > LIST_LIMIT ? [...items.slice(0, LIST_LIMIT), `- and ${items.length - LIST_LIMIT} more`] : items);
  const lines = ['### Review scope', '', `${scope.files.length} files to review in ${scope.parts.length} parts, ${scope.excluded.length} excluded, ${scope.dependencies.length} package changes.`];
  const section = (title, items) => {
    if (items.length) lines.push('', `**${title}**`, '', ...cap(items));
  };
  section('Parts', scope.parts.map((part) => `- ${part.id}: ${code(part.title)} (${part.files.length} files, ${part.lines} lines)`));
  section('Excluded', scope.excluded.map((file) => `- ${code(file.path)}: ${code(file.reason)}`));
  section('Notices', notices.map((notice) => `- ${code(notice)}`));
  return `${lines.join('\n')}\n`;
}

export function main(env = process.env) {
  const ctx = readContext(env);
  if (isInside(ctx.directory, ctx.output)) throw new Error('output-directory must be outside the clone.');
  const result = buildScope(ctx);
  const { scope, record, notices } = result;
  mkdirSync(ctx.output, { recursive: true });
  const outputs = {
    'scope-path': join(ctx.output, 'scope.json'),
    'record-path': join(ctx.output, 'record.json'),
    'file-count': scope.files.length,
    'excluded-count': scope.excluded.length,
    'part-count': scope.parts.length,
    'part-ids': JSON.stringify(scope.parts.map((part) => part.id)),
    'over-limit': scope.overLimit
  };
  writeFileSync(outputs['scope-path'], `${JSON.stringify(scope)}\n`);
  writeFileSync(outputs['record-path'], `${JSON.stringify(record)}\n`);
  for (const notice of notices.slice(0, LIST_LIMIT)) console.log(`::notice::${command(notice)}`);
  console.log(`${scope.files.length} files to review in ${scope.parts.length} parts, ${scope.excluded.length} excluded.`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(''));
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summaryOf(result));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.log(`::error::${command(String(error.message))}`);
    process.exitCode = 1;
  }
}
