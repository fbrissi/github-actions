// Validates what the part reviewers wrote and compares it with the scope. Everything here is a claim of an agent: a
// result counts only for files that were assigned to it, and whatever is not valid counts as not reviewed.
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SECOND_PASS = 'missing';
const MAX_RESULT = 1024 * 1024;
const SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isTexts = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');

// Why a part result breaks the contract, or null.
export function resultProblem(value, id, assigned) {
  if (!isObject(value) || value.schema !== 1) return 'it is not a schema 1 result';
  if (String(value.part) !== id) return 'it names another part';
  if (!isTexts(value.filesReviewed)) return '`filesReviewed` is not a list of paths';
  if (!isTexts(value.notConfirmed)) return '`notConfirmed` is not a list of texts';
  if (!Array.isArray(value.findings)) return '`findings` is not a list';
  for (const finding of value.findings) {
    if (!isObject(finding) || !['id', 'path', 'title', 'body'].every((key) => isText(finding[key]))) return 'a finding has no `id`, `path`, `title`, or `body`';
    if (!SEVERITIES.has(finding.severity)) return 'a finding has an unknown severity';
    if (finding.line !== null && !(Number.isSafeInteger(finding.line) && finding.line > 0)) return 'a finding has an invalid line';
    if (!Array.isArray(finding.evidence) || !finding.evidence.every(isObject)) return 'a finding has no `evidence` list';
    if (typeof finding.confirmed !== 'boolean') return 'a finding does not say whether it is `confirmed`';
  }
  if (value.failure !== null && !isText(value.failure)) return '`failure` is neither null nor a reason';
  // Without files, a failure is about the review itself, so that result must not count as a finished one.
  if (value.failure !== null && assigned.length === 0) return `it failed: ${value.failure}`;
  if (value.failure !== null && assigned.every((path) => value.filesReviewed.includes(path))) return 'it reports a failure and no file left';
  return null;
}

// The JSON object in an agent's answer, for an agent that answered instead of writing the file.
export function extractObject(text) {
  try {
    return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  } catch {
    return null;
  }
}

export function readJson(file) {
  try {
    const stat = lstatSync(file);
    return stat.isFile() && stat.size <= MAX_RESULT ? JSON.parse(readFileSync(file, 'utf8')) : null;
  } catch {
    return null;
  }
}

// download-artifact gives each artifact a directory of its own, except when only one matches: its files are then at the
// root, and its status says which part it is.
function resultDirectory(root, prefix, id) {
  const own = join(root, `${prefix}${id}`);
  if (existsSync(own)) return own;
  return String(readJson(join(root, 'status.json'))?.part) === id ? root : null;
}

export function readResult(root, prefix, id, assigned) {
  const directory = resultDirectory(root, prefix, id);
  const invalid = (reason) => ({ id, result: null, reason, opened: null });
  if (!directory) return invalid('it returned no result');
  if (readJson(join(directory, 'status.json'))?.outcome !== 'success') return invalid('its run failed');
  const value = readJson(join(directory, 'result.json'));
  if (value === null) return invalid('it returned no readable result');
  const problem = resultProblem(value, id, assigned);
  if (problem) return invalid(problem);
  const opened = readJson(join(directory, 'opened-files.json'));
  return { id, result: value, reason: null, opened: opened?.available === true && isTexts(opened.files) ? new Set(opened.files) : null };
}

// A scope with nothing to review still has one part, so that an agent looks at the package changes and the earlier
// threads before anything is concluded.
export const partsOf = (scope) => (scope.parts.length ? scope.parts : [{ id: '1', files: [], lines: 0 }]);

// `missing` files are in no valid result. `unopened` files are in one, but the harness did not see the agent open them.
// That proves nothing, so they get the second pass too and, after it, only a warning. `unreadable` files are missing
// whatever a result says, and a second pass would not change it.
export function coverage(scope, root, prefix) {
  const deleted = new Set(scope.files.filter((file) => file.status === 'deleted').map((file) => file.path));
  const unreadable = new Map(scope.files.filter((file) => file.unreadable).map((file) => [file.path, file.unreadable]));
  const compare = ({ result, opened }, assigned) => {
    const declared = new Set(result?.filesReviewed ?? []);
    return {
      missing: assigned.filter((path) => !declared.has(path) && !unreadable.has(path)),
      unopened: opened ? assigned.filter((path) => !unreadable.has(path) && declared.has(path) && !opened.has(path) && !deleted.has(path)) : []
    };
  };
  const parts = partsOf(scope);
  const entries = parts.map((part) => readResult(root, prefix, part.id, part.files));
  const first = parts.map((part, index) => compare(entries[index], part.files));
  let missing = first.flatMap((item) => item.missing);
  let unopened = first.flatMap((item) => item.unopened);
  const secondPass = [...missing, ...unopened];
  const second = secondPass.length ? readResult(root, prefix, SECOND_PASS, secondPass) : null;
  if (second) entries.push(second);
  if (second?.result) {
    const after = compare(second, secondPass);
    missing = missing.filter((path) => after.missing.includes(path));
    const left = new Set([...missing, ...secondPass.filter((path) => second.opened?.has(path) && !after.missing.includes(path))]);
    unopened = second.opened ? secondPass.filter((path) => !left.has(path) && !deleted.has(path)) : unopened;
  }
  return {
    secondPass,
    missing: [...missing, ...unreadable.keys()],
    unreadable,
    unopened,
    results: entries.filter((entry) => entry.result).map((entry) => entry.result),
    invalid: entries.filter((entry) => !entry.result).map(({ id, reason }) => ({ part: id, reason }))
  };
}
