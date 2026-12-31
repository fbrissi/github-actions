// Classifies why a platform job of social-content-generate failed, for the Slack failure notice. Only the codes below,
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
  validation: () => 'The batch failed validation.',
  'drive-auth': () => 'Google Drive refused the credentials (expired or revoked).',
  drive: () => 'The upload to Google Drive failed.',
  'issue-body': () => 'The review issue text could not be built or recorded.',
  'github-auth': () => 'GitHub refused an expired or invalid token (401) when opening the review issue.',
  github: () => 'GitHub refused a request when opening the review issue.',
  open: () => 'The review issue could not be opened.',
  'after-review': () => 'The review issue is open, but another step of the job failed.',
  'job-timeout': ({ jobTimeoutMinutes }) => `The job stopped at its time limit${jobTimeoutMinutes ? ` (${jobTimeoutMinutes} minutes)` : ''}.`
};

const AGENT_FAILURES = { timeout: 'agent-timeout', 'plan-limit': 'agent-plan-limit' };
const MAX_REASONS = 3;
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
 * The reason a gate report stops the batch, null when it passed (also with failed items: the others go to review) or
 * when the text is no report of this batch, and then the batch is handled as without a report.
 */
export function gateReason(text, manifest) {
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    return null;
  }
  if (report?.schema !== 'social-copy-guard-report/v1' || report.batch_id !== manifest.batch_id) return null;
  const code = { failed: 'copy-guard-all', correcting: 'copy-guard-correcting' }[report.status];
  return code ? { code, rules: failedRules(report.rejected, report.failed_items) } : null;
}

/** The rule ids of the checker's `ERROR <where>: <rule>` lines. */
export function guardRules(output) {
  return ruleIds([...String(output ?? '').matchAll(/^ERROR [^\n"]*?: ([a-z][a-z0-9-]*)(?= ["(])/gm)].map((match) => match[1]));
}

export const driveCode = (output) => (/invalid_grant|invalid_client|unauthorized_client|\b401\b/.test(String(output ?? '')) ? 'drive-auth' : 'drive');

/** `YYYY-MM-DD`, or `YYYY-MM-DD to YYYY-MM-DD`; anything else is empty. */
export const safeWeek = (value) => (/^\d{4}-\d{2}-\d{2}(?: to \d{4}-\d{2}-\d{2})?$/.test(String(value ?? '')) ? String(value) : '');

/** The `key=value` lines of the `failure-context` input. */
export function parseContext(text) {
  const values = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at > 0) values[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return values;
}

function openReasons(text) {
  try {
    const found = JSON.parse(text);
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

/**
 * The reasons to report as fixed sentences, or none when the run was cancelled by a person or the runner rather than by
 * the job time limit.
 */
export function failureReasons(values, { now = Date.now() } = {}) {
  const minutes = (value) => (/^[1-9][0-9]{0,4}$/.test(String(value ?? '')) ? String(value) : '');
  const limits = { timeoutMinutes: minutes(values['timeout-minutes']), jobTimeoutMinutes: minutes(values['job-timeout-minutes']) };
  const sentences = reasonCodes(values, now).map(({ code, rules }) => {
    return (Object.hasOwn(REASONS, code) ? REASONS[code] : REASONS.open)({ ...limits, rules: ruleIds(list(rules)) });
  });
  return [...new Set(sentences)].slice(0, MAX_REASONS);
}
