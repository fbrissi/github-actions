// Classifies why a social content job failed (a platform job of social-content-generate, or a run of a weekly
// learning workflow), for the Slack failure notices. Only the codes below,
// numbers, dates, and copy guard rule ids leave this file: never a log line, an error message, or agent output.

const REASONS = {
  secrets: () => 'The credentials could not be loaded from AWS Secrets Manager.',
  settings: () => 'The settings check failed: a required credential, model, or client ID is missing or invalid.',
  'app-token': () => 'The GitHub App token could not be created.',
  prompt: () => 'The start date, profile path, or Drive root is not valid.',
  setup: () => 'The job failed while preparing the agent (checkout or tools).',
  'agent-timeout': ({ timeoutMinutes }) => `The agent stopped at its time limit${timeoutMinutes ? ` (${timeoutMinutes} minutes)` : ''}.`,
  'agent-plan-limit': () => 'The agent stopped at the usage limit of the Claude plan.',
  agent: () => 'The agent ended with an error.',
  scripts: () => 'The review scripts could not be downloaded.',
  'no-batch': () => 'No batch was written, so no review issue was opened.',
  'no-new-batch': () => 'The agent finished without a new batch, so no review issue was opened. The week may already have one.',
  manifest: () => 'The batch manifest cannot be read or does not match the platform.',
  'copy-guard': ({ rules }) => `The copy guard rejected the batch${rules.length ? ` (${rules.join(', ')})` : ''}.`,
  'copy-guard-all': ({ rules }) => `Every item failed the copy guard${rules.length ? ` (${rules.join(', ')})` : ''}, so no review issue was opened.`,
  'copy-guard-correcting': ({ rules }) => `The agent stopped before it corrected every item the copy guard rejected${rules.length ? ` (${rules.join(', ')})` : ''}.`,
  'copy-guard-stale': () => 'The batch has no valid copy guard check for its current copy.',
  'copy-guard-error': () => 'The copy guard could not run.',
  validation: () => 'The batch failed validation.',
  'drive-auth': () => 'The Google Drive credentials are missing, expired, or revoked.',
  drive: () => 'The upload to Google Drive failed.',
  upload: () => 'The batch could not be uploaded.',
  'issue-body': () => 'The review issue text could not be built or recorded.',
  'github-auth': () => 'GitHub refused an expired or invalid token (401) when opening the review issue.',
  github: () => 'GitHub refused a request when opening the review issue.',
  open: () => 'The review issue could not be opened.',
  'after-review': () => 'The review issue is open, but another step of the job failed.',
  'job-timeout': ({ jobTimeoutMinutes }) => `The job stopped at its time limit${jobTimeoutMinutes ? ` (${jobTimeoutMinutes} minutes)` : ''}.`,
  profile: () => 'The social profile is missing or its settings are not valid.',
  'no-brief': () => 'The agent finished without a competitive brief of this run.',
  'watch-output': () => 'The files the agent left are not valid, so nothing was saved.',
  'memory-setup': () => 'The memory job failed while preparing (settings, credentials, checkout, or scripts).',
  'memory-off': () => 'The social profile sets no social_memory, which this workflow needs.',
  'memory-unsupported': () => 'This version of the skills cannot read or save the Drive memory.',
  'memory-read': () => 'The Drive memory could not be read.',
  'memory-record': () => 'The week was not recorded in the Drive memory.',
  'memory-rebuild': () => 'The learnings were not rebuilt in the Drive memory.',
  'memory-incomplete': () => 'The learnings were not rebuilt: a weekly file in the Drive memory is damaged.',
  'memory-push': () => 'The brief and the competitor list were not saved to the Drive memory.',
  'memory-brief': () => 'The brief was not saved: it is missing or not valid, or the Drive memory could not be written.',
  'memory-brief-conflict': () => 'The brief was not saved: the Drive memory has a newer one, which was kept.',
  'memory-registry': () => 'The competitor list was not saved: it is missing or not valid, or the Drive memory could not be written.',
  'memory-registry-conflict': () => 'The competitor list was not saved: this run did not start from the one in the Drive memory, which was kept. The next run recovers.',
  'memory-registry-loss': () => 'The competitor list was not saved: it lost more than half of the saved competitors, so the saved one was kept. If the loss is right, remove registry.json from the Drive memory and run the failed job again.',
  'results-input': () => 'The social profile, the conversions file, or a batch manifest is not valid.',
  'results-unsupported': () => 'This version of the skills cannot collect the results.',
  'results-unavailable': () => 'The results were not recorded: the review issues or the Drive memory could not be read or written.',
  'memory-stopped': () => 'The job that reads or saves the Drive memory was cancelled or reached its time limit.'
};

const AGENT_FAILURES = { timeout: 'agent-timeout', 'plan-limit': 'agent-plan-limit' };
const MAX_REASONS = 3;
const MAX_WEEKLY_REASONS = 4;
const MAX_RULES = 5;
const RULE = /^[a-z][a-z0-9-]{0,39}$/;
// The job clock starts before its first step, which records `job-started`.
const JOB_TIMEOUT_MARGIN_S = 120;

const ruleIds = (rules) => [...new Set(rules)].filter((rule) => typeof rule === 'string' && RULE.test(rule)).slice(0, MAX_RULES);
const list = (value) => (Array.isArray(value) ? value : []);

// Why the copy guard rejected a batch is read here only. The quoted copy and the reasons are text the agent influences
// (its own review findings may even name the rule), so only rule ids of a safe form are kept.

/** Rule ids of copy guard failures, `[{failures: [{rule}]}]`: the `failed_items` or `rejected` of a report or manifest. */
export const failedRules = (...groups) => ruleIds(groups.flatMap(list).flatMap((entry) => list(entry?.failures)).map((failure) => failure?.rule));

/** Result file of the copy guard's gate in the batch directory (ai-skills versions that correct copy in the same run). */
export const GUARD_REPORT = 'copy-guard.json';

/**
 * The reason a gate report stops the batch of its directory, null when it passed (also with failed items: the others go
 * to review) or when the text is no report, and then the batch is handled as without one. A gate that could not run
 * leaves an `error`, and no batch id when it could not read the manifest; `failed` still means every item failed.
 */
export function gateReason(text) {
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    return null;
  }
  if (report?.schema !== 'social-copy-guard-report/v1') return null;
  const code = report.status === 'failed' ? 'copy-guard-all' : report.error ? 'copy-guard-error' : report.status === 'correcting' ? 'copy-guard-correcting' : '';
  return code ? { code, rules: failedRules(report.rejected, report.failed_items) } : null;
}

/** The rule ids of the checker's `ERROR <where>: <rule>` lines. */
export function guardRules(output) {
  return ruleIds([...String(output ?? '').matchAll(/^ERROR [^\n"]*?: ([a-z][a-z0-9-]*)(?= ["(])/gm)].map((match) => match[1]));
}

/** A copy guard that failed without an `ERROR` line rejected nothing: it could not run. */
export const guardCode = (output) => (/^ERROR /m.test(String(output ?? '')) ? 'copy-guard' : 'copy-guard-error');

// The gate did not pass, the copy changed since, or its report is unreadable or of another batch.
const GATE_REFUSED = 4;

/** Why a `review-batch.mjs` command failed: its own copy guard check (exit 4), Google Drive, or `other`. */
export function uploadCode({ code, stdout, stderr }, other = 'upload') {
  const text = String(stderr || stdout || '');
  if (code === GATE_REFUSED || text.includes('copy guard gate')) return 'copy-guard-stale';
  if (/invalid_grant|invalid_client|unauthorized_client|\b(?:API|OAuth|upload|start) 401\b|missing environment variables:[^\n]*GOOGLE_|set GOOGLE_DRIVE_/.test(text)) return 'drive-auth';
  return /\bGoogle (?:API|OAuth) \d|\bDrive upload\b/.test(text) ? 'drive' : other;
}

/** `YYYY-MM-DD`, or `YYYY-MM-DD to YYYY-MM-DD`; anything else is empty. */
export const safeWeek = (value) => (/^\d{4}-\d{2}-\d{2}(?: to \d{4}-\d{2}-\d{2})?$/.test(String(value ?? '')) ? String(value) : '');

/** The `key=value` lines of the `failure-context` input; the first line of a key counts. */
export function parseContext(text) {
  const values = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const at = line.indexOf('=');
    const name = line.slice(0, Math.max(at, 0)).trim();
    if (name && !Object.hasOwn(values, name)) values[name] = line.slice(at + 1).trim();
  }
  return values;
}

function openReasons(text) {
  try {
    const value = JSON.parse(text);
    // An output of an agent's job is passed through toJSON, so it cannot add lines to the context.
    const found = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(found) ? found.filter((entry) => typeof entry?.code === 'string') : [];
  } catch {
    return [];
  }
}

function reasonCodes(values, now) {
  if (values['job-status'] === 'cancelled') {
    const limit = Number(values['job-timeout-minutes']) * 60;
    const started = Number(values['job-started']);
    return limit > 0 && started > 0 && now / 1000 - started >= limit - JOB_TIMEOUT_MARGIN_S ? [{ code: 'job-timeout' }] : [];
  }
  if (values.settings !== 'success') return [{ code: values.settings === 'failure' ? 'settings' : 'secrets' }];
  if (values['app-token'] === 'failure') return [{ code: 'app-token' }];
  if (values.prompt === 'failure') return [{ code: 'prompt' }];
  if (values.setup !== 'success') return [{ code: 'setup' }];
  if (values.open === 'success') return [{ code: values.reviewed === 'true' ? 'after-review' : 'no-new-batch' }];
  // An agent step that never ran leaves only the AWS loads before it.
  if (!['success', 'failure'].includes(values.agent)) return [{ code: 'secrets' }];
  const reasons = values.agent === 'failure' ? [{ code: AGENT_FAILURES[values['agent-failure']] ?? 'agent' }] : [];
  if (values.scripts !== 'success') return [...reasons, { code: 'scripts' }];
  if (values.open !== 'failure') return [...reasons, { code: 'secrets' }];
  const open = openReasons(values['open-failures']);
  return [...reasons, ...(open.length ? open : [{ code: 'open' }])];
}

/** Why a job without an agent did not succeed: `<name>` is its result, and `<step>-failures` what each step reported. */
function memoryJob(values, name, steps = [name]) {
  if (values[name] === 'cancelled') return [{ code: 'memory-stopped' }];
  const found = steps.flatMap((step) => openReasons(values[`${step}-failures`]));
  return found.length ? found : [{ code: 'memory-setup' }];
}

/** Reads the results of the three jobs of a watch run, in order: the first that did not succeed explains the run. */
function watchCodes(values) {
  if (values.pull !== 'success') return memoryJob(values, 'pull');
  if (values.watch !== 'success') {
    if (values.watch === 'cancelled' || values.agent === 'cancelled') return [{ code: 'job-timeout' }];
    if (values.settings !== 'success') return [{ code: values.settings === 'failure' ? 'settings' : 'secrets' }];
    if (values.setup !== 'success') return [{ code: 'setup' }];
    if (values.agent === 'failure') return [{ code: AGENT_FAILURES[values['agent-failure']] ?? 'agent' }];
    if (values.agent !== 'success') return [{ code: 'secrets' }];
    const found = openReasons(values['watch-failures']);
    return found.length ? found : [{ code: 'watch-output' }];
  }
  return values.save === 'success' ? [] : memoryJob(values, 'save', ['restore', 'record', 'rebuild', 'push']);
}

/**
 * The reasons to report as fixed sentences, or none when the run was cancelled by a person or the runner rather than by
 * the job time limit.
 */
export function failureReasons(values, { now = Date.now() } = {}) {
  return sentencesOf(reasonCodes(values, now), values);
}

/** The reasons a competitor watch run failed as fixed sentences, or none when every job succeeded. */
export const watchReasons = (values) => sentencesOf(watchCodes(values), values, { fallback: REASONS['memory-setup'], max: MAX_WEEKLY_REASONS });

/** The reasons the results of our posts were not recorded as fixed sentences, or none. */
export const resultsReasons = (values) => sentencesOf(values.collect === 'success' ? [] : memoryJob(values, 'collect'), values, { fallback: REASONS['memory-setup'], max: MAX_WEEKLY_REASONS });

function sentencesOf(codes, values, { fallback = REASONS.open, max = MAX_REASONS } = {}) {
  const minutes = (value) => (/^[1-9][0-9]{0,4}$/.test(String(value ?? '')) ? String(value) : '');
  const limits = { timeoutMinutes: minutes(values['timeout-minutes']), jobTimeoutMinutes: minutes(values['job-timeout-minutes']) };
  const sentences = codes.map(({ code, rules }) => {
    return (Object.hasOwn(REASONS, code) ? REASONS[code] : fallback)({ ...limits, rules: ruleIds(list(rules)) });
  });
  return [...new Set(sentences)].slice(0, max);
}
