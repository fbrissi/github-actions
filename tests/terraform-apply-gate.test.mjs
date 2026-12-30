// The `/apply` gates run in the context job: it must be able to read check runs and workflow runs (a private repository
// hides them without `checks: read` and `actions: read`, and the gate would refuse every apply), and every gate input
// must reach the action.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/terraform.yml', import.meta.url), 'utf8');
const action = readFileSync(new URL('../actions/terraform-pr/action.yml', import.meta.url), 'utf8');
const context = workflow.slice(workflow.indexOf('\n  context:\n    name:'), workflow.indexOf('\n  plan:\n    name:'));

it('the context job reads check runs and workflow runs', () => {
  assert.match(context, /\n {4}permissions:\n {6}actions: read\n {6}checks: read\n/);
});

it('every gate input reaches the action and its script', () => {
  for (const input of ['required-approvals', 'require-green-checks', 'ignored-checks', 'apply-approvers', 'apply-without-approval', 'apply-force-users']) {
    assert.ok(context.includes(`${input}: \${{ inputs.${input} ${input === 'apply-force-users' ? '|| vars.TF_APPLY_FORCE_USERS ' : ''}}}`), input);
    assert.ok(action.includes(`TERRAFORM_PR_${input.toUpperCase().replaceAll('-', '_')}: \${{ inputs.${input} }}`), input);
  }
});

it('nobody can force an apply by default', () => {
  assert.match(workflow, /\n {6}apply-force-users:\n(?: {8}.*\n)*? {8}default: ""\n/);
});
