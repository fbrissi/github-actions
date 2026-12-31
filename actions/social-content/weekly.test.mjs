import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { main, notifyWeekly, prompt, readContext } from './main.mjs';
import { fakeSlack } from './test-helpers.mjs';
import { MAX_FILE_BYTES, hasMemory, memoryExperiments, memoryPull, memoryWrite, plain, resultsCollect, resultsSummary, watchCollect, watchPull, watchRestore, watchSummary } from './weekly.mjs';

const SINCE = Date.parse('2027-01-06T10:00:00Z') / 1000;
const PROFILE = 'docs/social.md';
const profile = (params) => `# Profile\n\n## Parameters\n\n\`\`\`json\n${JSON.stringify(params)}\n\`\`\`\n`;
const MEMORY = { competitor_watch: { output_dir: 'out/watch' }, social_memory: { drive_folder: 'memory' } };

function recorder() {
  const lines = [];
  const add = (level) => (message) => lines.push(`${level}: ${message}`);
  return { lines, info: add('info'), notice: add('notice'), warning: add('warning') };
}

function repo(params = MEMORY, { script = true } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'weekly-'));
  const write = (path, content) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), typeof content === 'string' ? content : JSON.stringify(content));
  };
  if (params) write(PROFILE, profile(params));
  if (script) write('skills/competitor-watch/scripts/social-memory.mjs', '');
  const ctx = (values = {}) => ({ cwd, profile: PROFILE, 'skills-dir': join(cwd, 'skills'), 'handoff-dir': join(cwd, 'handoff'), since: String(SINCE), ...values });
  return { cwd, write, ctx, read: (path) => readFileSync(join(cwd, path), 'utf8') };
}

// The script of ai-skills: answers by command with an exit code, a status, and stderr.
function fakeRun(answers = {}) {
  const calls = [];
  const run = (args, options) => {
    calls.push({ args: args.slice(1), options });
    const { code = 0, status = 'ok', stderr = '', parts } = answers[args[1]] ?? {};
    return { code, stdout: status ? JSON.stringify({ status, parts }) : '', stderr };
  };
  return { calls, run };
}

const brief = (overrides = {}) => ({ generated_at: '2027-01-06T10:30:00Z', window: { until: '2027-01-06' }, competitors: [], ...overrides });
const weekFile = { kind: 'competitors', week: '2027-W01', items: [] };
function leave(target, files = {}, dir = 'out/watch') {
  for (const [name, content] of Object.entries({ 'latest.json': brief(), 'latest-memory.json': weekFile, 'competitors.json': { competitors: [] }, ...files })) {
    if (content !== null) target.write(`${dir}/${name}`, content);
  }
}
const codes = (list) => (error) => {
  assert.deepEqual(JSON.parse(error.outputs.failures).map(({ code }) => code), list);
  return true;
};

describe('memoryPull', () => {
  it('reads the brief and the learnings', () => {
    const { ctx, cwd } = repo();
    const { calls, run } = fakeRun();
    assert.deepEqual(memoryPull(ctx(), recorder(), { run }), { pulled: 'true' });
    assert.deepEqual(calls, [{ args: ['pull', '--profile', PROFILE, '--only', 'brief,learnings'], options: { cwd } }]);
  });

  it('never fails: no memory, no script, an older script, or a failed read', () => {
    const { calls, run } = fakeRun({ pull: { status: 'unavailable', stderr: 'Google API 500' } });
    for (const params of [null, { competitor_watch: {} }, { social_memory: null }]) {
      assert.deepEqual(memoryPull(repo(params).ctx(), recorder(), { run }), { pulled: 'false' });
    }
    assert.deepEqual(memoryPull(repo(MEMORY, { script: false }).ctx(), recorder(), { run }), { pulled: 'false' });
    assert.equal(calls.length, 0);
    for (const answer of [{ status: 'unavailable' }, { status: 'disabled' }, { code: 1, status: '' }, { code: 2, status: '' }]) {
      const log = recorder();
      assert.deepEqual(memoryPull(repo().ctx(), log, { run: fakeRun({ pull: answer }).run }), { pulled: 'false' });
      assert.match(log.lines[0], /^notice: .*goes on without it/);
    }
  });
});

describe('watchPull', () => {
  it('reads the registry and says where the agent finds it', () => {
    const { ctx, write } = repo();
    const { calls, run } = fakeRun();
    assert.deepEqual(watchPull(ctx(), recorder(), { run }), { 'output-dir': 'out/watch', registry: 'false', pulled: 'true' });
    assert.deepEqual(calls[0].args.slice(-2), ['--only', 'registry']);
    write('out/watch/competitors.json', {});
    assert.equal(watchPull(ctx(), recorder(), { run }).registry, 'true');
  });

  it('goes on after a failed read, and says that the discoveries will not be saved', () => {
    const log = recorder();
    const outputs = watchPull(repo().ctx(), log, { run: fakeRun({ pull: { status: 'unavailable', stderr: 'Google API 503' } }).run });
    assert.equal(outputs.pulled, 'false');
    assert.match(log.lines[0], /^warning: .*will not be saved/);
  });

  it('stops before the agent when the run could never be saved', () => {
    const stop = (target, answer, expected) => assert.throws(() => watchPull(target.ctx(), recorder(), { run: fakeRun({ pull: answer }).run }), codes(expected));
    stop(repo(null), {}, ['memory-off']);
    stop(repo({ competitor_watch: {} }), {}, ['memory-off']);
    stop(repo(), { status: 'disabled' }, ['memory-off']);
    stop(repo(), { code: 1, status: '' }, ['profile']);
    stop(repo(), { code: 2, status: '' }, ['memory-unsupported']);
    stop(repo(MEMORY, { script: false }), {}, ['memory-unsupported']);
    stop(repo(), { status: 'unavailable', stderr: 'Google OAuth 400: invalid_grant' }, ['drive-auth', 'memory-read']);
    for (const dir of ['../out', '/out', '.git/x']) stop(repo({ ...MEMORY, competitor_watch: { output_dir: dir } }), {}, ['profile']);
  });
});

describe('the files of the competitor watch', () => {
  it('hands over the three data files and nothing else', () => {
    const target = repo();
    leave(target, { 'latest.md': '# Brief', 'social-memory.mjs': 'evil', '2027-01-06/brief.json': {} });
    assert.deepEqual(watchCollect(target.ctx(), recorder()), { week: '2027-W01' });
    assert.deepEqual(readdirSync(join(target.cwd, 'handoff')).sort(), ['competitors.json', 'latest-memory.json', 'latest.json']);
  });

  it('restores them in a fresh checkout by name only, over committed copies', () => {
    const target = repo();
    leave(target, { 'latest-memory.json': null, 'latest.json': null });
    leave(target, { 'competitors.json': null, 'latest.md': '# Injected', 'social-memory.mjs': 'evil', 'skills/x.mjs': 'evil' }, 'handoff');
    assert.deepEqual(watchRestore(target.ctx(), recorder()), {});
    assert.deepEqual(readdirSync(join(target.cwd, 'out/watch')).sort(), ['latest-memory.json', 'latest.json']);
  });

  it('refuses a link, a directory, a large file, and any other shape', () => {
    const refuse = (change, expected = ['watch-output']) => {
      const target = repo();
      leave(target, {}, 'handoff');
      change(target);
      assert.throws(() => watchRestore(target.ctx(), recorder()), codes(expected));
      assert.equal(existsSync(join(target.cwd, 'out/watch')), false);
    };
    const swap = (name, make) => ({ cwd }) => {
      rmSync(join(cwd, 'handoff', name));
      make(join(cwd, 'handoff', name), cwd);
    };
    refuse(swap('competitors.json', (path, cwd) => {
      writeFileSync(join(cwd, 'elsewhere.json'), '{"competitors":[]}');
      symlinkSync(join(cwd, 'elsewhere.json'), path);
    }));
    refuse(swap('latest.json', (path) => mkdirSync(path)));
    refuse(swap('competitors.json', (path) => writeFileSync(path, ' '.repeat(MAX_FILE_BYTES + 1))));
    for (const content of ['not json', '[]', 'null']) refuse(({ write }) => write('handoff/competitors.json', content));
    refuse(({ write }) => write('handoff/latest-memory.json', { ...weekFile, kind: 'own' }));
    refuse(({ write }) => write('handoff/latest-memory.json', { ...weekFile, week: '2026-W10' }));
    refuse(({ write }) => write('handoff/latest.json', brief({ generated_at: '2027-01-05T10:00:00Z' })), ['no-brief']);
    refuse(({ write }) => write('handoff/latest.json', brief({ generated_at: '<!channel>' })), ['no-brief']);
  });

  it('refuses a run that left no brief or no week', () => {
    for (const [files, expected] of [[{ 'latest.json': null }, 'no-brief'], [{ 'latest-memory.json': null }, 'watch-output']]) {
      const target = repo();
      leave(target, files);
      assert.throws(() => watchCollect(target.ctx(), recorder()), codes([expected]));
    }
    assert.throws(() => watchCollect(repo().ctx({ since: '' }), recorder()), /epoch seconds/);
    assert.throws(() => watchCollect(repo().ctx({ 'handoff-dir': '' }), recorder()), /'handoff-dir' is required/);
  });
});

const UNCHECKED = JSON.stringify({ checked: false, skipped: [], failed: [] });

describe('memoryWrite', () => {
  it('runs one command on the profile', () => {
    for (const mode of ['record', 'rebuild', 'push']) {
      const { calls, run } = fakeRun();
      assert.deepEqual(memoryWrite(repo().ctx({ mode }), recorder(), { run }), mode === 'push' ? { 'left-out': '0', summary: UNCHECKED } : {});
      assert.deepEqual(calls[0].args, [mode, '--profile', PROFILE]);
    }
    assert.throws(() => memoryWrite(repo().ctx({ mode: 'pull' }), recorder(), { run: fakeRun().run }), /'mode' must be/);
  });

  it('classifies why a write did not happen', () => {
    const fails = (mode, answer, expected) => assert.throws(() => memoryWrite(repo().ctx({ mode }), recorder(), { run: fakeRun({ [mode]: answer }).run }), codes(expected));
    fails('record', { code: 3, status: 'unavailable', stderr: 'Google API 500' }, ['memory-record']);
    fails('record', { code: 1, status: '' }, ['memory-record']);
    fails('rebuild', { code: 3, status: 'incomplete' }, ['memory-incomplete']);
    fails('push', { code: 3, status: 'conflict' }, ['memory-push']);
    const part = (status, reason = '') => ({ status, reason });
    fails('push', { code: 3, status: 'conflict', parts: { brief: part('conflict'), registry: part('conflict', 'the local registry does not continue the one in the memory') } }, ['memory-brief-conflict', 'memory-registry-conflict']);
    fails('push', { code: 3, status: 'conflict', parts: { brief: part('ok'), registry: part('conflict', 'If that is right, a person removes registry.json from the memory') } }, ['memory-registry-loss']);
    fails('push', { code: 3, status: 'unavailable', parts: { brief: part('unavailable'), registry: part('missing') } }, ['memory-brief', 'memory-registry']);
    fails('push', { code: 3, status: 'missing' }, ['memory-push']);
    fails('push', { code: 3, status: 'unavailable', stderr: 'Google OAuth 400: invalid_grant' }, ['drive-auth', 'memory-push']);
    fails('push', { code: 2, status: '' }, ['memory-unsupported']);
    fails('push', { status: 'disabled' }, ['memory-off']);
  });
});

describe('memoryWrite warnings', () => {
  it('counts what the checks left out of the brief, also when the registry was not saved', () => {
    const parts = { brief: { status: 'ok', warnings: ['pattern 2 left out', 'counter-angle 1 left out', 7] }, registry: { status: 'conflict' } };
    const log = recorder();
    assert.deepEqual(memoryWrite(repo().ctx({ mode: 'push' }), log, { run: fakeRun({ push: { parts: { brief: parts.brief } } }).run }), { 'left-out': '2', summary: UNCHECKED });
    assert.equal(log.lines[0], 'info: Saved brief: pattern 2 left out');
    assert.throws(() => memoryWrite(repo().ctx({ mode: 'push' }), recorder(), { run: fakeRun({ push: { code: 3, status: 'conflict', parts } }).run }), (error) => {
      assert.equal(error.outputs['left-out'], '2');
      return codes(['memory-registry-conflict'])(error);
    });
  });
});

describe('the summary of a push', () => {
  const push = (answer) => {
    const target = repo();
    leave(target, { 'latest.json': RAW });
    try {
      return memoryWrite(target.ctx({ mode: 'push' }), recorder(), { run: fakeRun({ push: answer }).run });
    } catch (error) {
      return error.outputs;
    }
  };
  const published = { week: '2027-W01', items: 3, competitors: ['Checked name'], added: [], patterns: [] };

  it('comes from the brief the push checked, also when the push fails', () => {
    for (const [status, code, registry] of [['ok', 0, 'ok'], ['unchanged', 0, 'ok'], ['conflict', 3, 'ok'], ['ok', 3, 'conflict'], ['ok', 3, 'unavailable']]) {
      const { summary } = push({ code, status: code ? 'conflict' : status, parts: { brief: { status, published }, registry: { status: registry } } });
      const { checked, week, items, followed, skipped, failed } = JSON.parse(summary);
      assert.deepEqual([checked, week, items, followed.names, skipped, failed], [true, '2027-W01', 3, ['Checked name'], ['meta_ads'], ['x']]);
      assert.doesNotMatch(summary, /Unchecked|77|99|secret detail/);
    }
  });

  it('shows no name, pattern, or number of a brief that was not checked, only the sources', async () => {
    for (const answer of [
      { parts: { brief: { status: 'ok' } } }, { code: 3, status: 'unavailable', parts: { brief: { status: 'unavailable' } } },
      { code: 3, status: 'unavailable' }, { code: 2, status: '' }, { code: 1, status: '' }, { parts: { brief: { status: 'ok', published: 'Unchecked' } } }
    ]) {
      const { summary } = push(answer);
      assert.deepEqual(JSON.parse(summary), { checked: false, skipped: ['meta_ads'], failed: ['x'] });
      const slack = fakeSlack();
      await notifyWeekly(readContext({ SOCIAL_MODE: 'competitor-watch', SOCIAL_SLACK_INSIGHTS_CHANNEL: 'C3', SOCIAL_SUMMARY: summary, SOCIAL_FAILURE_CONTEXT: 'pull=success\nwatch=success\nsave=success\nleft-out=4', SLACK_BOT_TOKEN: 'xoxb-test-token' }), recorder(), { fetch: slack.fetch });
      assert.deepEqual(slack.calls[0].body.text.split('\n').slice(0, 3), [
        '*Competitor watch*: the brief of this run was not checked, so nothing of it is shown here.',
        'Skipped, no key: Meta Ad Library (META_AD_LIBRARY_TOKEN)',
        'With errors: X'
      ]);
    }
  });
});

describe('memoryExperiments', () => {
  it('records every manifest it was handed and only warns about the ones it could not', () => {
    const target = repo();
    target.write('handoff/a/manifest.json', {});
    target.write('handoff/b/out/2/manifest.json', {});
    target.write('handoff/b/other.json', {});
    target.write('handoff/c/manifest.json', ' '.repeat(MAX_FILE_BYTES + 1));
    const { calls, run } = fakeRun();
    const log = recorder();
    assert.deepEqual(memoryExperiments(target.ctx(), log, { run }), { recorded: '2' });
    assert.deepEqual(calls.map(({ args }) => args.slice(-2)), ['a', 'b/out/2'].map((dir) => ['--manifest', join(target.cwd, 'handoff', dir, 'manifest.json')]));
    assert.match(log.lines[0], /^warning: .*too large/);
    for (const answer of [{ code: 3, status: 'unavailable' }, { code: 2, status: '' }]) {
      assert.deepEqual(memoryExperiments(target.ctx(), recorder(), { run: fakeRun({ experiments: answer }).run }), { recorded: '0' });
    }
    assert.deepEqual(memoryExperiments(repo().ctx(), recorder(), { run }), { recorded: '0' });
  });
});

describe('the generation prompt', () => {
  it('says whether the profile has a memory and leaves the new ideas to the workflow', () => {
    const values = { platform: 'x', mode: 'generate', profile: PROFILE, label: 'l', start: '', 'drive-root': '', instructions: '' };
    const on = prompt(repo().ctx(values));
    const off = prompt(repo({}).ctx(values));
    assert.deepEqual([on.memory, off.memory], ['true', 'false']);
    assert.match(on.instructions, /Do not run `social-memory\.mjs experiments`/);
    assert.doesNotMatch(off.instructions, /social-memory/);
    assert.equal(hasMemory({ cwd: '/', profile: '../x' }), false);
  });
});

// What `push` returns of the brief it checked, and the raw brief of the agent, of which nothing but source states is shown.
const PUBLISHED = {
  week: '2027-W01', items: 3,
  competitors: ['Example <!channel> One', '', ...Array.from({ length: 11 }, (_, index) => `Example ${index}`)],
  added: ['<https://evil.example|Click>', 'Newcomer'],
  patterns: [
    { pattern: 'Weak', evidence: [{ lift: 9, small_sample: true }] },
    { pattern: 'Question *in* the first line\n@here https://evil.example/x', evidence: [{ lift: 2.44 }, { lift: 1 }] },
    { pattern: '' }, { pattern: 'x'.repeat(400) }, { pattern: 'Dropped by the limit' }
  ]
};
const RAW = brief({
  competitors: [{ name: 'Unchecked name', observations: Array.from({ length: 77 }, () => ({})) }],
  discovery: { added: [{ name: 'Unchecked newcomer' }] },
  patterns: [{ pattern: 'Unchecked pattern', evidence: [{ lift: 99 }] }],
  sources: {
    meta_ads: { status: 'skipped', reason: 'META_AD_LIBRARY_TOKEN is not set' }, youtube: { status: 'ok' },
    x: { status: 'error', error: 'secret detail' }, instagram: { status: 'skipped', reason: 'no handles' }, '<!here>': { status: 'skipped' }
  }
});

describe('the competitor watch in Slack', () => {
  const context = (values = {}) => Object.entries({ 'timeout-minutes': 60, 'job-timeout-minutes': 80, pull: 'success', 'registry-read': 'true', watch: 'success', settings: 'success', setup: 'success', agent: 'success', save: 'success', ...values }).map(([name, value]) => `${name}=${value}`).join('\n');
  const send = async (values, extra = {}, slack = fakeSlack(), log = recorder()) => {
    const env = { SOCIAL_MODE: 'competitor-watch', SOCIAL_SLACK_INSIGHTS_CHANNEL: 'C3', SOCIAL_FAILURE_CONTEXT: context(values), SLACK_BOT_TOKEN: 'xoxb-test-token', GITHUB_REPOSITORY: 'octo/app', GITHUB_RUN_ID: '99', GITHUB_SERVER_URL: 'https://github.com', ...extra };
    return { result: await notifyWeekly(readContext(env), log, { fetch: slack.fetch }), texts: slack.calls.map((call) => call.body.text), calls: slack.calls, log };
  };

  it('sends a bounded summary without links, mentions, or formatting of the brief', async () => {
    const { result, texts, calls } = await send({}, { SOCIAL_SUMMARY: JSON.stringify(watchSummary(PUBLISHED, RAW)) });
    assert.deepEqual(result, { notified: 'true' });
    assert.equal(calls[0].body.channel, 'C3');
    assert.equal(calls[0].body.parse, 'none');
    assert.deepEqual(texts[0].split('\n'), [
      '*Competitor watch 2027-W01*: 3 pieces from 12 competitors.',
      'Followed: Example !channel One, Example 0, Example 1, Example 2, Example 3, Example 4, Example 5, Example 6, Example 7, Example 8 and 2 more',
      'New: Newcomer',
      'Best patterns of the week:',
      '• Question in the first line here (2.4x the usual result)',
      `• ${'x'.repeat(159)}…`,
      '• Dropped by the limit',
      'Skipped, no key: Meta Ad Library (META_AD_LIBRARY_TOKEN)',
      'With errors: X',
      '<https://github.com/octo/app/actions/runs/99|Workflow run>'
    ]);
  });

  it('says when the saved competitor list could not be read, and reports every failed write before the summary', async () => {
    const { texts } = await send({
      'registry-read': 'false', save: 'failure', 'restore-failures': '', 'record-failures': '[{"code":"memory-record"}]',
      'rebuild-failures': '[{"code":"memory-incomplete"}]', 'push-failures': '[{"code":"memory-registry-loss"}]', 'left-out': '2'
    }, { SOCIAL_SUMMARY: JSON.stringify(watchSummary({ week: '2027-W01' }, brief())) });
    assert.equal(texts.length, 2);
    assert.match(texts[0], /^\*Competitor watch failed\*\n• The week was not recorded .*\n• .*damaged\.\n• .*remove registry\.json .*\n</);
    assert.match(texts[1], /discoveries of this run are not saved, and the next run recovers/);
    assert.match(texts[1], /Left out of the saved brief by its checks: 2 entries, listed in the run log/);
    assert.match(texts[1], /No pattern above the usual results/);
  });

  it('names the job that failed', async () => {
    const reason = async (values) => (await send(values)).texts[0].split('\n')[1];
    assert.match(await reason({ pull: 'failure', watch: 'skipped' }), /memory job failed while preparing/);
    assert.match(await reason({ pull: 'failure', watch: 'skipped', 'pull-failures': '[{"code":"memory-off"}]' }), /sets no social_memory/);
    assert.match(await reason({ pull: 'cancelled', watch: 'skipped' }), /cancelled or reached its time limit/);
    assert.match(await reason({ watch: 'cancelled' }), /time limit \(80 minutes\)/);
    assert.match(await reason({ watch: 'failure', settings: 'failure' }), /settings check/);
    assert.match(await reason({ watch: 'failure', settings: '' }), /AWS Secrets Manager/);
    assert.match(await reason({ watch: 'failure', setup: 'skipped' }), /preparing/);
    assert.match(await reason({ watch: 'failure', agent: 'failure', 'agent-failure': 'timeout' }), /time limit \(60 minutes\)/);
    assert.match(await reason({ watch: 'failure', agent: 'skipped' }), /AWS Secrets Manager/);
    assert.match(await reason({ watch: 'failure', 'watch-failures': '[{"code":"no-brief"}]' }), /without a competitive brief/);
    assert.match(await reason({ watch: 'failure' }), /files the agent left are not valid/);
    assert.match(await reason({ save: 'failure', 'push-failures': '[{"code":"<!channel>"}]' }), /memory job failed while preparing/);
  });

  it('sends nothing without a token, a channel, or something to say, and only warns when Slack fails', async () => {
    for (const extra of [{ SLACK_BOT_TOKEN: '' }, { SOCIAL_SLACK_INSIGHTS_CHANNEL: '' }, {}]) assert.deepEqual((await send({}, extra)).calls, []);
    const { result, log } = await send({ save: 'failure' }, { SOCIAL_SUMMARY: '{broken' }, fakeSlack({ 'chat.postMessage': { ok: false, error: 'not_in_channel' } }));
    assert.deepEqual(result, { notified: 'false' });
    assert.equal(log.lines.filter((line) => line.startsWith('warning: Slack competitor-watch message failed')).length, 2);
    await assert.rejects(send({}, { SOCIAL_MODE: 'other' }), /'mode' must be/);
  });

  it('bounds and cleans one text', () => {
    assert.equal(plain('a\u0000b\u202e <c>', 10), 'a b c');
    assert.equal(plain(42, 10), '');
  });
});

const REPORT = {
  status: 'partial', week: '2027-W01',
  due: Array.from({ length: 9 }, (_, index) => ({ id: `x:p${index}`, reading_days: 7 })),
  results: Array.from({ length: 6 }, () => ({ id: 'x:a' })),
  skipped_platforms: [
    { platform: 'linkedin', posts: 2, reason: 'secret detail', needs: ['LINKEDIN_ACCESS_TOKEN', 'rw_organization_admin', '<!channel>', 7] },
    { platform: '<!here>', posts: 1, needs: [] }, { platform: 'x', posts: '<1>' }, null
  ],
  skipped_posts: [{ id: 'instagram:story-1', reason: 'stories' }],
  missed: [{ id: 'x:old', reading_days: 28 }],
  failed: [{ id: 'facebook:reel', reason: 'secret detail', needs: ['read_insights'] }, { id: '<https://evil.example|x>', needs: ['read_insights'] }, { id: 'x:b' }],
  learnings: { status: 'ok', confirmed: 2, candidate: 1, expired: '3' },
  notes: ['nothing to do'], warnings: ['secret detail']
};

describe('the results of our posts', () => {
  const collect = (answer, ctx = {}) => {
    const log = recorder();
    const run = (args) => {
      assert.match(args[0], /social-results\/scripts\/collect-results\.mjs$/);
      assert.deepEqual(args.slice(1), ['--profile', PROFILE]);
      return { code: 0, stdout: '', stderr: '', ...answer };
    };
    return { log, outputs: resultsCollect({ cwd: '/', profile: PROFILE, 'skills-dir': '/skills', ...ctx }, log, { run }) };
  };

  it('keeps a partial run green and summarizes counts, safe ids, and what is missing', async () => {
    const { log, outputs } = collect({ stdout: JSON.stringify(REPORT), stderr: 'warning: partial results' });
    assert.match(log.lines[0], /^warning: Partial results/);
    const slack = fakeSlack();
    const ctx = readContext({ SOCIAL_MODE: 'results', SOCIAL_SLACK_INSIGHTS_CHANNEL: 'C3', SOCIAL_FAILURE_CONTEXT: 'collect=success', SOCIAL_SUMMARY: outputs.summary, SLACK_BOT_TOKEN: 'xoxb-test-token' });
    assert.deepEqual(await notifyWeekly(ctx, recorder(), { fetch: slack.fetch }), { notified: 'true' });
    assert.equal(slack.calls.length, 1);
    assert.deepEqual(slack.calls[0].body.text.split('\n').slice(0, 9), [
      '*Results of our posts 2027-W01*: 6 of 9 due readings stored.',
      'Skipped LinkedIn (2 posts): needs LINKEDIN_ACCESS_TOKEN, rw_organization_admin',
      'Skipped X (0 posts)',
      'Failed, read again next week when still in time: 3 (`facebook:reel`, `x:b`, ...)',
      '`facebook:reel` needs read_insights',
      'Missed in the last 14 days, no longer readable: 1',
      'Cannot be read: 1 (`instagram:story-1`)',
      'Learnings: 2 confirmed, 1 candidate, 0 expired',
      '1 warning in the run log'
    ]);
  });

  it('reads a report with missing lists as empty', () => {
    assert.deepEqual(resultsSummary({}), {
      week: '', due: 0, read: 0, failed: { count: 0, ids: [] }, refused: [], missed: 0, unreadable: { count: 0, ids: [] }, skipped: [],
      learnings: { confirmed: 0, candidate: 0, expired: 0 }, warnings: 0
    });
  });

  it('sends no summary without a memory', () => {
    assert.deepEqual(collect({ stdout: '{"status":"disabled"}' }).outputs, { summary: '' });
    assert.ok(collect({ stdout: '{"status":"ok"}' }).outputs.summary);
  });

  it('fails with a classified reason, and keeps the summary of readings that were stored', () => {
    const fails = (answer, expected, ctx) => assert.throws(() => collect(answer, ctx), codes(expected));
    fails({ code: 1, stderr: 'bad profile' }, ['results-input']);
    fails({ code: 2 }, ['results-unsupported']);
    fails({ code: 3, stdout: '{"status":"unavailable"}', stderr: 'GitHub 502' }, ['results-unavailable']);
    fails({ code: 3, stdout: '{"status":"unavailable"}', stderr: 'Google OAuth 400: invalid_grant' }, ['drive-auth', 'results-unavailable']);
    fails({}, ['results-input'], { profile: '../outside.md' });
    assert.throws(() => collect({ code: 3, stdout: JSON.stringify({ ...REPORT, status: 'incomplete' }) }), (error) => {
      assert.equal(JSON.parse(error.outputs.summary).read, 6);
      return codes(['memory-incomplete'])(error);
    });
  });

  it('reports the failed job', async () => {
    const slack = fakeSlack();
    for (const context of ['collect=failure\ncollect-failures=[{"code":"results-unavailable"}]', 'collect=cancelled', 'collect=failure']) {
      await notifyWeekly(readContext({ SOCIAL_MODE: 'results', SOCIAL_SLACK_INSIGHTS_CHANNEL: 'C3', SOCIAL_FAILURE_CONTEXT: context, SLACK_BOT_TOKEN: 'xoxb-test-token' }), recorder(), { fetch: slack.fetch });
    }
    const texts = slack.calls.map((call) => call.body.text);
    assert.match(texts[0], /^\*Results of our posts failed\*\n• The results were not recorded/);
    assert.match(texts[1], /cancelled or reached its time limit/);
    assert.match(texts[2], /failed while preparing/);
  });
});

describe('the commands', () => {
  it('run through main', async () => {
    const target = repo();
    leave(target);
    const run = fakeRun().run;
    const env = (command, extra = {}) => ({ SOCIAL_COMMAND: command, SOCIAL_PROFILE: PROFILE, SOCIAL_SKILLS_DIR: join(target.cwd, 'skills'), SOCIAL_HANDOFF_DIR: join(target.cwd, 'handoff'), SOCIAL_SINCE: String(SINCE), GITHUB_WORKSPACE: target.cwd, GITHUB_REPOSITORY: 'octo/app', ...extra });
    assert.deepEqual(await main(env('memory-pull'), null, { run }), { pulled: 'true' });
    assert.equal((await main(env('watch-pull'), null, { run })).registry, 'true');
    assert.deepEqual(await main(env('watch-collect'), null, { run }), { week: '2027-W01' });
    assert.deepEqual(await main(env('watch-restore'), null, { run }), {});
    assert.deepEqual(await main(env('memory-write', { SOCIAL_MODE: 'push' }), null, { run }), { 'left-out': '0', summary: UNCHECKED });
    assert.deepEqual(await main(env('memory-experiments'), null, { run }), { recorded: '0' });
    assert.deepEqual(await main(env('notify-weekly', { SOCIAL_MODE: 'competitor-watch' }), null, {}), { notified: 'false' });
  });
});
