// The records of the observation: what they may hold, and their names. The writer and the reader pass every record
// through `clean`, which keeps only the fields below, so no text of a pull request and no name can get into one.
export const PREFIX = 'review-observation-';

const oneOf = (...values) => (value) => values.includes(value);
const matches = (pattern) => (value) => typeof value === 'string' && pattern.test(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const amount = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const orNull = (check) => (value) => value === null || check(value);
const code = matches(/^[a-z0-9][a-z0-9-]{0,39}$/);
const codes = (value) => Array.isArray(value) && value.length <= 20 && value.every(code);
const object = (fields) => (value) => value !== null && typeof value === 'object' && Object.keys(fields).every((key) => fields[key](value[key]));
const pick = (value, fields) => Object.fromEntries(Object.keys(fields).map((key) => [key, value[key]]));

export const VERDICTS = ['approve', 'changes', 'partial'];
const NEXT = ['merge', 'fix', 'person', 'wait'];
const V3 = { decision: oneOf(...NEXT) };
const V4 = { decision: oneOf(...NEXT, 'unknown'), code };
const TOKENS = { input: count, output: count, cacheRead: count, cacheWrite: count };
const SIZE = { files: count, additions: count, deletions: count };
// Files of a review in parts. `lists`: whether the harness listed the opened files of all, some, or none of the parts;
// `secondPass`: whether one was needed, and whether it had such a list. Without a list, a count of 0 says nothing.
const COVERAGE = { files: count, unopenedFirst: count, unopenedSecond: count, lists: oneOf('all', 'some', 'none'), secondPass: oneOf('not-needed', 'list', 'no-list') };
const COMMON = {
  schema: (value) => value === 1,
  kind: oneOf('gate', 'agent', 'review', 'fix'),
  pr: (value) => count(value) && value > 0,
  head: matches(/^[0-9a-f]{40}$/),
  run: count,
  attempt: count,
  at: matches(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
};
const KINDS = {
  // `verdict`: `missing` is a review that finished without a valid line, `none` no finished review, `unknown` not read.
  gate: { gate: oneOf('join', 'fix', 'merge'), v3: object(V3), v4: object(V4), verdict: oneOf(...VERDICTS, 'missing', 'none', 'unknown'), reviewRun: count, unread: codes },
  agent: { role: oneOf('review', 'part', 'missing', 'consolidate'), part: matches(/^[a-z0-9]{0,10}$/), outcome: oneOf('success', 'failure'), harness: oneOf('claude', 'opencode', 'unknown'), timedOut: orNull((value) => typeof value === 'boolean'), seconds: orNull(count), costUsd: orNull(amount), tokens: orNull(object(TOKENS)), size: orNull(object(SIZE)) },
  review: { result: oneOf('success', 'failure', 'stale'), verdict: oneOf(...VERDICTS, 'missing', 'none'), mode: oneOf('whole', 'single', 'parts', 'person', 'unknown'), parts: count, causes: codes, seconds: orNull(count), coverage: orNull(object(COVERAGE)) },
  fix: { state: oneOf('settled', 'open', 'missing', 'invalid', 'failed'), findings: count }
};
const NESTED = { v3: V3, v4: V4, tokens: TOKENS, size: SIZE, coverage: COVERAGE };

export const isCoverage = object(COVERAGE);

// The record with only its known fields, or null when one of them is not valid.
export function clean(record) {
  const own = KINDS[record?.kind];
  if (!own) return null;
  const fields = { ...COMMON, ...own };
  if (!object(fields)(record)) return null;
  const result = pick(record, fields);
  for (const [key, nested] of Object.entries(NESTED)) if (result[key]) result[key] = pick(result[key], nested);
  return result;
}

// The artifact a later gate looks up to know how the fix pass on a head ended. Only whether every finding is settled,
// and whether there was one, changes a decision.
export const FIX_STATES = ['settled', 'settled-none', 'unsettled'];
export const fixArtifact = (pr, head, state) => `${PREFIX}fix-${pr}-${head}-${state}`;
export const fixSuffix = ({ state, findings }) => (state === 'settled' ? (findings > 0 ? 'settled' : 'settled-none') : 'unsettled');
