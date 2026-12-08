import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  parsePause,
  parseProfileProject,
  parseProject,
  parseProjectStatusOptions,
  DEFAULT_STAGE_WORKFLOWS,
  blockerText,
  buildHandoff,
  decideFailure,
  decideSuccess,
  dispatchInputs,
  hasOpenHandoff,
  humanLogin,
  issueStates,
  jiraKeyOf,
  keyFromMilestone,
  milestoneFromKey,
  parseDependencies,
  parseDispatchCounts,
  parseIssueList,
  parseRequestedBy,
  parseResumeMarker,
  parseStageWorkflows,
  parseStatusLabels,
  parseResumeCommand,
  quoteQuestions,
  resumeCommand,
  setHandoffIssues,
  setHandoffState,
  unlabeledState,
  upsertDispatchCounts,
  upsertRequestedBy,
  waitingOnBlocked
} from './delivery.mjs';

const { labels } = parseStatusLabels('');
const issue = (number, ...states) => ({ number, states: new Set(states) });
const dependent = (number, dependsOn, ...states) => ({ ...issue(number, ...states), dependsOn });

describe('settings', () => {
  it('merges stage workflow overrides into the defaults', () => {
    const result = parseStageWorkflows('implement = ai-build.yml\npr-fix=fix.yaml');
    assert.deepEqual(result.errors, []);
    assert.equal(result.workflows.implement, 'ai-build.yml');
    assert.equal(result.workflows['pr-fix'], 'fix.yaml');
    assert.equal(result.workflows.orchestrate, DEFAULT_STAGE_WORKFLOWS.orchestrate);
    assert.deepEqual(result.overrides, { implement: 'ai-build.yml', 'pr-fix': 'fix.yaml' });
  });

  it('resumes the code review and QA of a pull request on their own workflows', () => {
    for (const [stage, workflow] of [['code-review', 'code-review.yml'], ['qa', 'qa.yml']]) {
      assert.equal(DEFAULT_STAGE_WORKFLOWS[stage], workflow);
      assert.deepEqual(dispatchInputs(stage, { pr_number: '7', instructions: 'focus', issue: '3' }), { pr_number: '7', instructions: 'focus' });
    }
  });

  it('rejects unknown stages and non-workflow values', () => {
    assert.deepEqual(parseStageWorkflows('deploy=x.yml\nimplement=../x.yml\nbroken').errors, [
      "Unknown stage 'deploy' in 'stage-workflows'. Use one of: business-refinement, technical-refinement, readiness-review, orchestrate, implement, pr-fix, merge-decision, issue-intake, issue-resolve, dependency-update, code-review, qa.",
      "'stage-workflows' value for implement must be a workflow file name, got '../x.yml'.",
      "'stage-workflows' lines must be 'key=value', got 'broken'."
    ]);
  });

  it('maps status labels with overrides and reads issue states', () => {
    const custom = parseStatusLabels('ready=state: ready').labels;
    assert.equal(custom.ready, 'state: ready');
    assert.equal(custom['in-progress'], 'status:in-progress');
    assert.deepEqual([...issueStates(['state: ready', 'bug', 'status:in-progress'], custom)], ['ready', 'in-progress']);
  });
});

describe('logins and keys', () => {
  it('never treats bots as requesters', () => {
    assert.equal(humanLogin('alice'), 'alice');
    assert.equal(humanLogin('my-app[bot]'), '');
    assert.equal(humanLogin('github-actions'), '');
    assert.equal(humanLogin('bad login'), '');
  });

  it('maps Jira keys and milestone titles through the template', () => {
    assert.equal(jiraKeyOf('DEV-12'), 'DEV-12');
    assert.equal(jiraKeyOf('https://example.atlassian.net/browse/DEV-12'), 'DEV-12');
    assert.equal(jiraKeyOf('42'), '');
    assert.equal(milestoneFromKey('DEV-12', 'JIRA:{key}'), 'JIRA:DEV-12');
    assert.equal(keyFromMilestone('JIRA:DEV-12', 'JIRA:{key}'), 'DEV-12');
    assert.equal(keyFromMilestone('Sprint 3', 'JIRA:{key}'), '');
    assert.equal(keyFromMilestone('JIRA:DEV-12', ''), '');
  });
});

describe('milestone markers', () => {
  it('stores and replaces the requester', () => {
    const once = upsertRequestedBy('Goal.', 'alice');
    assert.equal(once, 'Goal.\n\n<!-- ai-delivery requested-by=alice -->');
    assert.equal(parseRequestedBy(once), 'alice');
    assert.equal(upsertRequestedBy(once, 'bob'), 'Goal.\n\n<!-- ai-delivery requested-by=bob -->');
    assert.equal(parseRequestedBy('<!-- ai-delivery requested-by=app[bot] -->'), '');
    assert.equal(upsertRequestedBy('', 'alice'), '<!-- ai-delivery requested-by=alice -->');
  });

  it('keeps and resets the dispatch counters', () => {
    const text = upsertDispatchCounts('Goal.', { 'technical-refinement': 2, orchestrate: 0 });
    assert.equal(text, 'Goal.\n\n<!-- ai-delivery-dispatches technical-refinement=2 -->');
    assert.deepEqual(parseDispatchCounts(text), { 'technical-refinement': 2 });
    assert.equal(upsertDispatchCounts(text, {}), 'Goal.');
    assert.deepEqual(parseDispatchCounts('none'), {});
  });
});

describe('handoff', () => {
  const body = buildHandoff({
    stage: 'technical-refinement',
    milestone: 'JIRA:DEV-1 phase 2',
    issue: 12,
    requestedBy: 'alice',
    workflow: 'ai-technical-refinement.yml',
    blocker: 'Issue #12 is blocked.\nSecond line.\nThird.\nFourth is dropped.',
    links: ['https://github.com/octo/app/issues/12#issuecomment-1']
  });

  it('mentions the requester, explains the blocker, and offers the slash command and a command line', () => {
    assert.match(body, /^@alice the AI delivery flow stopped at \*\*technical-refinement\*\* \(milestone `JIRA:DEV-1 phase 2`, issue #12\)/);
    assert.match(body, /Second line\.\nThird\.\n/);
    assert.doesNotMatch(body, /Fourth/);
    assert.match(body, /Reply `\/ai-resume` \(optionally with instructions on the next lines\) to continue: technical-refinement -> readiness-review\.\n<!-- ai-resume .* state=open -->/);
    assert.doesNotMatch(body, /\[ \]/);
    assert.match(body, /gh workflow run ai-technical-refinement\.yml -f milestone='JIRA:DEV-1 phase 2' -f issue=12 -f requested_by=alice/);
  });

  it('round-trips the marker fields', () => {
    assert.deepEqual(parseResumeMarker(body), {
      stage: 'technical-refinement',
      milestone: 'JIRA:DEV-1 phase 2',
      issue: '12',
      pr: '',
      'requested-by': 'alice',
      branch: '',
      base: '',
      jira: '',
      label: '',
      workflow: 'ai-technical-refinement.yml',
      issues: '',
      state: 'open'
    });
  });

  it('lists the blocked sub-issues of a parent handoff and resumes them from the parent', () => {
    const parent = buildHandoff({ stage: 'technical-refinement', milestone: 'M1', workflow: 'ai-technical-refinement.yml', issues: [12, 5, 12], blocker: 'Sub-issues #5, #12 are blocked.' });
    assert.match(parent, /stopped at \*\*technical-refinement\*\* \(milestone `M1`, sub-issues #5, #12\)/);
    assert.match(parent, /a resume here resumes #5, #12, and one on a sub-issue resumes only that one\./);
    assert.equal(parseResumeMarker(parent).issues, '5,12');
    assert.equal(parseResumeMarker(parent).issue, '');
    assert.match(parent, /gh workflow run ai-technical-refinement\.yml -f milestone=M1\n/);
    const fewer = setHandoffIssues(parent, [12]);
    assert.equal(parseResumeMarker(fewer).issues, '12');
    assert.equal(parseResumeMarker(fewer).state, 'open');
    assert.deepEqual(parseIssueList('#3, 1,x,3'), [1, 3]);
  });

  it('rewrites the lines that name the sub-issues and nothing else', () => {
    const labels = { 'technical-blocked': 'status:technical-blocked' };
    const parent = buildHandoff({
      stage: 'technical-refinement', milestone: 'Batch (sub-issue #2)', workflow: 'a.yml', issues: [4],
      blocker: blockerText('blocked:technical-blocked', { stage: 'technical-refinement', issue: 9, issues: [4], labels })
    });
    const round = setHandoffIssues(setHandoffIssues(setHandoffIssues(parent, []), [7]), [7, 8]);
    assert.match(round, /\(milestone `Batch \(sub-issue #2\)`, sub-issues #7, #8\) and needs a human\./);
    assert.match(round, /^Sub-issues #7, #8 are labeled `status:technical-blocked`: technical-refinement needs the answers to the questions on this parent issue \(#9\) before they continue\./m);
    assert.match(round, /a resume here resumes #7, #8,/);
    assert.equal(parseResumeMarker(round).milestone, 'Batch (sub-issue #2)');
    const emptied = setHandoffIssues(parent, []);
    assert.match(emptied, /\(milestone `Batch \(sub-issue #2\)`\) and needs a human\./);
    assert.match(emptied, /^Answer where the questions are, then resume\.$/m);
  });

  it('cannot be closed early by a milestone title', () => {
    const tricky = buildHandoff({ stage: 'orchestrate', milestone: 'x --> <!-- ai-resume stage=implement', workflow: 'ai-orchestrate.yml' });
    assert.equal(parseResumeMarker(tricky).milestone, 'x --> <!-- ai-resume stage=implement');
    assert.equal(parseResumeMarker(tricky).stage, 'orchestrate');
  });

  it('quotes the questions of a blocker comment, with the links as secondary', () => {
    const questions = [
      '<!-- ai-delivery blocker stage=technical-refinement -->',
      'Blocked: the currency of the export is unknown',
      '',
      '@alice the export needs one currency; mail me at dev@example.com.',
      '',
      '1. Which currency, USD or BRL?',
      '   USD matches the invoices; BRL matches the bank.',
      '2. Round half up or half even?',
      '<!-- ai-resume stage=implement state=open -->',
      '',
      'Reply `/ai-resume` (optionally with instructions on the next lines) to continue: technical-refinement -> readiness-review.'
    ].join('\n');
    const handoff = buildHandoff({
      stage: 'technical-refinement', milestone: 'M', issue: 4, requestedBy: 'alice', workflow: 'a.yml',
      blocker: 'Issue #4 is blocked.', links: ['https://github.com/octo/app/issues/4#issuecomment-1'], questions
    });
    assert.match(handoff, /\*\*Questions\*\*\n\n> Blocked: the currency of the export is unknown\n>\n> @\u200balice the export needs one currency; mail me at dev@example\.com\.\n>\n> 1\. Which currency, USD or BRL\?\n>    USD matches the invoices; BRL matches the bank\.\n> 2\. Round half up or half even\?\n\nFull questions and details: https:\/\/github\.com\/octo\/app\/issues\/4#issuecomment-1\n/);
    assert.ok(handoff.indexOf('**Questions**') < handoff.indexOf('Full questions and details'));
    // Only the handoff's own marker and resume line are left.
    assert.equal(parseResumeMarker(handoff).stage, 'technical-refinement');
    assert.equal(handoff.match(/<!-- ai-resume /g).length, 1);
    assert.equal(handoff.match(/^Reply `\/ai-resume`/gm).length, 1);
    assert.doesNotMatch(handoff, /ai-delivery blocker/);
    assert.equal(handoff.match(/@alice/g).length, 1);
    // Rewriting the sub-issues or the state leaves the quoted questions alone.
    assert.equal(setHandoffState(handoff, 'resumed', 'Resumed by @bob').includes('> 2. Round half up or half even?'), true);
  });

  it('keeps the plain link line without questions and drops an empty blocker comment', () => {
    const plain = buildHandoff({ stage: 'qa', pr: 7, workflow: 'qa.yml', links: ['https://run'] });
    assert.match(plain, /\nQuestions and details: https:\/\/run\n/);
    assert.doesNotMatch(plain, /\*\*Questions\*\*/);
    const empty = buildHandoff({ stage: 'qa', pr: 7, workflow: 'qa.yml', links: ['https://run'], questions: '<!-- ai-delivery blocker stage=qa -->\nAnswer here and run qa again.' });
    assert.equal(empty, plain);
  });

  it('truncates long questions at a line boundary and points to the full text', () => {
    const long = Array.from({ length: 400 }, (_, index) => `${index + 1}. Question number ${index + 1} with some context?`).join('\n');
    const { text, truncated } = quoteQuestions(long, 1000);
    assert.equal(truncated, true);
    assert.ok(text.length < 1200);
    assert.match(text, /\?\n> …$/);
    assert.ok(text.split('\n').every((line) => line.startsWith('>')));
    const handoff = buildHandoff({ stage: 'technical-refinement', issue: 4, workflow: 'a.yml', links: ['https://q'], questions: long });
    assert.ok(handoff.length < 7500);
    assert.match(handoff, /\n> …\n\nTruncated; the full questions and details: https:\/\/q\n/);
    // A cut inside a fence stays inside the blockquote, and a surrogate pair is never split.
    const fenced = `\`\`\`\n${'x'.repeat(50)}\n${'😀'.repeat(600)}`;
    const cut = quoteQuestions(fenced, 101);
    assert.equal(cut.truncated, true);
    assert.ok(cut.text.split('\n').every((line) => line.startsWith('>')));
    const emoji = quoteQuestions('😀'.repeat(600), 101);
    assert.equal(emoji.text, `> ${'😀'.repeat(50)}\n> …`);
  });

  it('never mentions bots and removes the escalation label in the pr-fix command', () => {
    const fix = buildHandoff({ stage: 'pr-fix', pr: 7, requestedBy: 'app[bot]', label: 'ai:needs-human', workflow: 'pr-fix.yml', markers: ['<!-- pr-fix escalated -->'] });
    assert.match(fix, /^<!-- pr-fix escalated -->\nThe AI delivery flow stopped at \*\*pr-fix\*\* \(pull request #7\)/);
    assert.match(fix, /gh pr edit 7 --remove-label ai:needs-human && gh workflow run pr-fix\.yml -f pr_number=7/);
    assert.match(fix, /continue: pr-fix -> merge decision\./);
  });

  it('detects an open handoff for the same stage from a bot only', () => {
    const comment = { user: { type: 'Bot' }, body };
    assert.equal(hasOpenHandoff([comment], 'technical-refinement'), true);
    assert.equal(hasOpenHandoff([comment], 'readiness-review'), false);
    assert.equal(hasOpenHandoff([{ ...comment, user: { type: 'User' } }], 'technical-refinement'), false);
    assert.equal(hasOpenHandoff([{ ...comment, body: setHandoffState(body, 'resumed', 'Resumed by @bob') }], 'technical-refinement'), false);
    const legacy = body.replace(/Reply `[^\n]*\n/, '- [ ] Resume: technical-refinement\n').replace(' state=open', '');
    assert.equal(hasOpenHandoff([{ ...comment, body: legacy }], 'technical-refinement'), true);
    assert.equal(hasOpenHandoff([{ ...comment, body: legacy.replace('- [ ] Resume', '- [x] Resume') }], 'technical-refinement'), false);
  });

  it('only sends the inputs a stage caller declares', () => {
    const values = { milestone: 'M1', issue: '3', jira_key: '', branch: 'feat/m1-3', base_branch: 'feat/m1', pr_number: '9', requested_by: 'alice' };
    assert.deepEqual(dispatchInputs('business-refinement', values), { milestone: 'M1', requested_by: 'alice' });
    assert.deepEqual(dispatchInputs('readiness-review', values), { milestone: 'M1', issue: '3', requested_by: 'alice' });
    assert.deepEqual(dispatchInputs('orchestrate', values), { milestone: 'M1', requested_by: 'alice' });
    assert.deepEqual(dispatchInputs('implement', values), { issue: '3', branch: 'feat/m1-3', base_branch: 'feat/m1', requested_by: 'alice' });
    assert.deepEqual(dispatchInputs('pr-fix', values), { pr_number: '9' });
    assert.deepEqual(dispatchInputs('pr-fix', { ...values, instructions: 'Be brief.' }), { pr_number: '9', instructions: 'Be brief.' });
    assert.equal(resumeCommand('ai-orchestrate.yml', { milestone: "it's" }), "gh workflow run ai-orchestrate.yml -f milestone='it'\\''s'");
  });
});

describe('parseResumeCommand', () => {
  it('reads the optional stage and the instructions', () => {
    assert.deepEqual(parseResumeCommand('/ai-resume'), { stage: '', instructions: '' });
    assert.deepEqual(parseResumeCommand('  /ai-resume implement use the v2 API\r\nand keep it small'), { stage: 'implement', instructions: 'use the v2 API\nand keep it small' });
    assert.deepEqual(parseResumeCommand('/ai-resume deploy now'), { stage: '', instructions: 'deploy now' });
    assert.deepEqual(parseResumeCommand('/ai-resume quality-cycle'), { stage: 'implement', instructions: '' });
    assert.equal(parseResumeCommand('/ai-resume delivery-orchestration').stage, 'orchestrate');
    assert.equal(parseResumeCommand('/ai-resume issue-resolver').stage, 'issue-resolve');
    assert.equal(parseResumeCommand('/ai-resume dependency-updater').stage, 'dependency-update');
    assert.deepEqual(parseResumeCommand('/ai-resume deploy-now please'), { stage: '', instructions: 'deploy-now please', unknownStage: 'deploy-now' });
    assert.equal(parseResumeCommand('/ai-resumes'), null);
    assert.equal(parseResumeCommand('Thanks!\n/ai-resume'), null);
  });
});

describe('idle blocker', () => {
  it('names the open issues and what makes an issue startable', () => {
    const labels = { 'in-progress': 'status:in-progress', 'in-review': 'status:in-review', ready: 'status:ready', done: 'status:done' };
    const text = blockerText('idle', { runUrl: 'https://run/1', labels, waiting: [4, 5] });
    assert.match(text, /Orchestrate started nothing \(https:\/\/run\/1\)/);
    assert.match(text, /#4, #5 are open but not startable/);
    assert.match(text, /`status:ready`, is not a parent issue, and every dependency is `status:done`/);
  });
});

describe('decideSuccess', () => {
  it('business refinement hands off blocked issues and still dispatches technical refinement for the others', () => {
    const mixed = decideSuccess({ task: 'business-refinement', issues: [issue(1, 'business-blocked'), issue(2, 'needs-technical-refinement')] });
    assert.deepEqual(mixed.handoffs, [{ issue: 1, stage: 'business-refinement', reason: 'blocked:business-blocked' }]);
    assert.deepEqual(mixed.dispatch, { stage: 'technical-refinement', issues: [2] });
    const blocked = decideSuccess({ task: 'business-refinement', issues: [issue(1, 'business-blocked'), issue(2, 'ready')] });
    assert.equal(blocked.handoffs.length, 1);
    assert.equal(blocked.dispatch, null);
  });

  it('business refinement goes on to readiness when nothing waits for technical refinement', () => {
    assert.deepEqual(decideSuccess({ task: 'business-refinement', issues: [issue(1, 'business-blocked'), issue(2, 'needs-review')] }).dispatch,
      { stage: 'readiness-review', issues: [2] });
  });

  it('technical refinement goes back to business, then forward to readiness, past blocked issues', () => {
    const mixed = decideSuccess({ task: 'technical-refinement', issues: [issue(1, 'technical-blocked'), issue(2, 'needs-review'), issue(3, 'needs-review')] });
    assert.deepEqual(mixed.handoffs, [{ issue: 1, stage: 'technical-refinement', reason: 'blocked:technical-blocked' }]);
    assert.deepEqual(mixed.dispatch, { stage: 'readiness-review', issues: [2, 3] });
    assert.equal(decideSuccess({ task: 'technical-refinement', issues: [issue(1, 'needs-business-refinement'), issue(2, 'needs-review')] }).dispatch.stage, 'business-refinement');
    assert.equal(decideSuccess({ task: 'technical-refinement', issues: [issue(2, 'needs-review')] }).dispatch.stage, 'readiness-review');
    assert.equal(decideSuccess({ task: 'technical-refinement', issues: [issue(2, 'ready')] }).dispatch, null);
    assert.equal(decideSuccess({ task: 'technical-refinement', issues: [issue(1, 'technical-blocked')] }).dispatch, null);
  });

  it('readiness review hands off, sends back, or starts orchestration', () => {
    const blocked = decideSuccess({ task: 'readiness-review', issues: [issue(1, 'technical-blocked'), issue(2, 'business-blocked')] });
    assert.deepEqual(blocked.handoffs.map((item) => item.stage), ['business-refinement', 'technical-refinement']);
    assert.equal(blocked.dispatch, null);
    assert.equal(decideSuccess({ task: 'readiness-review', issues: [issue(1, 'needs-business-refinement'), issue(2, 'needs-technical-refinement')] }).dispatch.stage, 'business-refinement');
    assert.equal(decideSuccess({ task: 'readiness-review', issues: [issue(1, 'needs-technical-refinement'), issue(2, 'ready')] }).dispatch.stage, 'technical-refinement');
    assert.deepEqual(decideSuccess({ task: 'readiness-review', issues: [issue(1, 'ready'), issue(2, 'in-progress')] }).dispatch, { stage: 'orchestrate', issues: [1] });
    assert.equal(decideSuccess({ task: 'readiness-review', issues: [issue(1, 'done')] }).dispatch, null);
  });

  it('orchestrate chains back to a refinement state or hands off when it started nothing', () => {
    assert.deepEqual(decideSuccess({ task: 'orchestrate', issues: [issue(1, 'ready'), issue(2, 'needs-review'), issue(3, 'needs-review')] }).dispatch,
      { stage: 'readiness-review', issues: [2, 3] });
    assert.equal(decideSuccess({ task: 'orchestrate', issues: [issue(1, 'needs-review'), issue(2, 'needs-technical-refinement')] }).dispatch.stage, 'technical-refinement');
    const idle = decideSuccess({ task: 'orchestrate', issues: [issue(1, 'ready'), issue(2, 'done'), issue(3)] });
    assert.equal(idle.dispatch, null);
    assert.deepEqual(idle.handoffs, [{ issue: null, stage: 'orchestrate', reason: 'idle', waiting: [1] }]);
  });

  it('orchestrate stays quiet while work runs, is in review, is blocked, or is all done', () => {
    for (const issues of [
      [issue(1, 'in-progress'), issue(2, 'needs-review')],
      [issue(1, 'in-review'), issue(2, 'ready')],
      [issue(1, 'technical-blocked'), issue(2, 'ready')],
      [issue(1, 'done'), issue(2)]
    ]) {
      const decision = decideSuccess({ task: 'orchestrate', issues });
      assert.deepEqual([decision.dispatch, decision.handoffs], [null, []]);
    }
  });

  it('readiness review orchestrates the ready issues next to a blocked one', () => {
    const decision = decideSuccess({ task: 'readiness-review', issues: [issue(1, 'technical-blocked'), issue(2, 'ready'), issue(3, 'ready')] });
    assert.deepEqual(decision.handoffs, [{ issue: 1, stage: 'technical-refinement', reason: 'blocked:technical-blocked' }]);
    assert.deepEqual(decision.dispatch, { stage: 'orchestrate', issues: [2, 3] });
  });

  it('never orchestrates for a ready issue that waits, directly or through another, for a blocked issue', () => {
    const issues = [issue(1, 'business-blocked'), dependent(2, [1], 'ready'), dependent(3, [2], 'ready'), dependent(4, [9], 'ready')];
    const decision = decideSuccess({ task: 'readiness-review', issues });
    assert.deepEqual(decision.dispatch, { stage: 'orchestrate', issues: [4] });
    assert.deepEqual(decision.held, [{ issue: 2, on: 1 }, { issue: 3, on: 1 }]);
    const none = decideSuccess({ task: 'readiness-review', issues: issues.slice(0, 3) });
    assert.equal(none.dispatch, null);
    assert.equal(none.held.length, 2);
  });

  it('orchestrate needs no chaining while it has work running', () => {
    assert.deepEqual(decideSuccess({ task: 'orchestrate', issues: [issue(1, 'ready'), issue(2, 'in-progress')] }), { handoffs: [], dispatch: null, release: [], held: [] });
  });

  it('implement hands off escalations and runs that opened no pull request', () => {
    assert.deepEqual(decideSuccess({ task: 'implement', issues: [issue(5, 'in-review')], pr: { number: 9 } }).handoffs, []);
    assert.deepEqual(decideSuccess({ task: 'implement', issues: [issue(5, 'in-review')], pr: { number: 9 }, escalated: true }).handoffs,
      [{ issue: 5, stage: 'pr-fix', reason: 'escalated' }]);
    assert.deepEqual(decideSuccess({ task: 'implement', issues: [issue(5, 'in-progress')], escalated: true }).handoffs,
      [{ issue: 5, stage: 'implement', reason: 'escalated' }]);
    const stuck = decideSuccess({ task: 'implement', issues: [issue(5, 'in-progress')] });
    assert.deepEqual(stuck.handoffs, [{ issue: 5, stage: 'implement', reason: 'no-pr' }]);
    assert.deepEqual(stuck.release, [5]);
    const reviewWithoutPr = decideSuccess({ task: 'implement', issues: [issue(5, 'in-review')] });
    assert.deepEqual(reviewWithoutPr.handoffs, [{ issue: 5, stage: 'implement', reason: 'no-pr' }]);
    assert.deepEqual(reviewWithoutPr.release, [5]);
  });

  it('implement marks an already delivered issue instead of handing it off', () => {
    const decision = decideSuccess({ task: 'implement', issues: [issue(5, 'in-review')], delivered: true });
    assert.deepEqual(decision, { handoffs: [], dispatch: null, release: [], held: [], delivered: 5 });
    assert.equal(decideSuccess({ task: 'implement', issues: [issue(5, 'in-review')], pr: { number: 9 }, delivered: true }).delivered, undefined);
    assert.deepEqual(decideSuccess({ task: 'implement', issues: [issue(5, 'in-review')], escalated: true, delivered: true }).handoffs,
      [{ issue: 5, stage: 'implement', reason: 'escalated' }]);
    assert.deepEqual(decideSuccess({ task: 'implement', issues: [issue(5, 'technical-blocked')], delivered: true }).handoffs,
      [{ issue: 5, stage: 'technical-refinement', reason: 'blocked:technical-blocked' }]);
  });
});

describe('dependencies', () => {
  it('reads the dependency notes of a technical plan', () => {
    assert.deepEqual(parseDependencies('## Technical plan\n- Depends on #12: the API.\nblocked by #3, #4 and #5\nSee #7.'), [3, 4, 5, 12]);
    assert.deepEqual(parseDependencies('* Depends on: #8'), [8]);
    assert.deepEqual(parseDependencies('1. Depends on #3\n**Depends on** #4\n- **Depends on:** #5'), [3, 4, 5]);
    assert.deepEqual(parseDependencies('It no longer depends on #3.'), []);
    assert.deepEqual(parseDependencies(null), []);
  });

  it('follows dependency chains to a blocked issue and survives cycles', () => {
    const waiting = waitingOnBlocked([dependent(1, [2], 'ready'), dependent(2, [1], 'ready'), dependent(3, [4], 'ready'), issue(4, 'technical-blocked')]);
    assert.deepEqual([...waiting], [[3, 4]]);
    // B reaches the blocked C only through A, which a cycle leads back to.
    const shape = waitingOnBlocked([dependent(1, [2, 3], 'ready'), dependent(2, [1], 'ready'), issue(3, 'technical-blocked')]);
    assert.deepEqual([...shape], [[1, 3], [2, 3]]);
  });
});

describe('decideFailure', () => {
  it('hands off the failed stage and frees the in-progress slot', () => {
    assert.deepEqual(decideFailure({ task: 'implement', issues: [issue(5, 'in-progress')] }),
      { handoffs: [{ issue: 5, stage: 'implement', reason: 'failed' }], dispatch: null, release: [5] });
  });

  it('resumes pr-fix and keeps the label once the pull request exists', () => {
    assert.deepEqual(decideFailure({ task: 'implement', issues: [issue(5, 'in-progress')], pr: { number: 9 } }),
      { handoffs: [{ issue: 5, stage: 'pr-fix', reason: 'failed' }], dispatch: null, release: [] });
  });

  it('targets no issue when the milestone has none', () => {
    assert.deepEqual(decideFailure({ task: 'business-refinement', issues: [] }).handoffs, [{ issue: null, stage: 'business-refinement', reason: 'failed' }]);
  });
});

describe('project status options', () => {
  it('maps states to options, defaulting to sentence case', () => {
    const { options, errors } = parseProjectStatusOptions('business-blocked=Blocked\nneeds-review=Readiness Review');
    assert.deepEqual(errors, []);
    assert.equal(options['business-blocked'], 'Blocked');
    assert.equal(options['needs-review'], 'Readiness Review');
    assert.equal(options['in-review'], 'In review');
    assert.match(parseProjectStatusOptions('shipped=Done').errors[0], /Unknown state 'shipped' in 'project-status-options'/);
  });

  it('parses owner/number projects', () => {
    assert.deepEqual(parseProject('oliblish-dev/1'), { owner: 'oliblish-dev', number: 1 });
    assert.equal(parseProject('octo'), null);
  });
});

describe('unlabeledState', () => {
  it('maps the issue lifecycle to a state, or none', () => {
    const escalationLabel = 'ai:needs-human';
    assert.equal(unlabeledState({ closed: true, labels: ['ai:needs-human'], escalationLabel }), 'done');
    assert.equal(unlabeledState({ labels: ['ai:resolve', 'ai:needs-human'], escalationLabel }), 'technical-blocked');
    assert.equal(unlabeledState({ labels: ['ai:resolve'], blocked: true }), 'technical-blocked');
    assert.equal(unlabeledState({ labels: ['ai:resolve'], pr: true }), 'in-review');
    assert.equal(unlabeledState({ labels: ['ai:resolve'] }), 'ready');
    assert.equal(unlabeledState({ labels: ['bug'] }), null);
    assert.equal(unlabeledState({ labels: ['ai:needs-human'] }), null);
  });
});

describe('profile project', () => {
  it('reads the project, field, and indented options of a delivery profile', () => {
    const text = ['## Status', '- Status labels: defaults', '- Project: oliblish-dev/1', '- Project status field: Status', '- Project status options:',
      '    - needs-business-refinement=Backlog', '  - in-review=In review', '', '## Triage', '- Priority field: Priority'].join('\n');
    assert.deepEqual(parseProfileProject(text), { project: 'oliblish-dev/1', field: 'Status', options: 'needs-business-refinement=Backlog\nin-review=In review' });
  });

  it('ignores template placeholders', () => {
    assert.deepEqual(parseProfileProject('- Project: <owner/number | none>\n- Project status field: <Status>\n- Project status options: <state=Option name lines>'),
      { project: '', field: '', options: '' });
  });
});

describe('parsePause', () => {
  it('reads who paused the milestone, when, and why', () => {
    assert.deepEqual(parsePause('Goal.\n\n<!-- ai-delivery paused since=2026-12-03T10:00:00Z by=alice reason=release freeze: QA env down -->'),
      { since: '2026-12-03T10:00:00Z', by: 'alice', reason: 'release freeze: QA env down' });
    assert.deepEqual(parsePause('<!-- ai-delivery paused -->'), { since: '', by: '', reason: '' });
  });

  it('ignores milestones without the marker', () => {
    assert.equal(parsePause('Goal.\n<!-- ai-delivery requested-by=alice -->'), null);
    assert.equal(parsePause('<!-- ai-delivery pausedx -->'), null);
    assert.equal(parsePause(null), null);
  });
});
