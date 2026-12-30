#!/usr/bin/env node
// Compares the permissions each job grants to the reusable workflow it calls with what that workflow requests, through
// nested workflows. GitHub does the same before a run starts and refuses the whole run, with nothing on the pull
// request. The rules follow GitHub's own parser (actions/runner, src/Sdk/WorkflowParser/Conversion):
// - `permissions` of a job replaces the workflow's; a scope that is not named is `none`.
// - The called workflow's root `permissions` and each of its jobs' `permissions` must fit in the caller's grant, whatever
//   their `if` says. A job without either requests nothing and inherits.
// - A caller without any `permissions` grants the default token, which only the repository settings tell.
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient } from '../ai-delivery/github.mjs';
import { parseWorkflow } from './workflow-yaml.mjs';

const DIRECTORY = '.github/workflows';
const LOCAL = /^\.\/\.github\/workflows\/([^/@]+\.ya?ml)$/;
const REMOTE = /^([\w.-]+\/[\w.-]+)\/\.github\/workflows\/([^/@]+\.ya?ml)@(\S+)$/;
// The top-level caller and up to nine levels of reusable workflows.
const MAX_LEVELS = 10;
const RANK = { none: 0, read: 1, write: 2 };
// The scopes `read-all` and `write-all` stand for; a scope a file names is compared even when it is not listed here.
const SCOPES = [
  'actions', 'artifact-metadata', 'attestations', 'checks', 'contents', 'deployments', 'discussions', 'id-token',
  'issues', 'packages', 'pages', 'pull-requests', 'security-events', 'statuses'
];

const levelOf = (permissions, scope) => permissions.scopes[scope] ?? permissions.all;

// The scopes `requested` asks for above `granted`: [{ scope, requested, granted }].
export function missingPermissions(requested, granted) {
  const scopes = new Set([...(requested.all === 'none' ? [] : SCOPES), ...Object.keys(requested.scopes)]);
  return [...scopes].sort()
    .map((scope) => ({ scope, requested: levelOf(requested, scope), granted: levelOf(granted, scope) }))
    .filter((item) => RANK[item.requested] > RANK[item.granted]);
}

const NOTHING = { all: 'none', scopes: {} };
const list = (items, field) => items.map((item) => `${item.scope}: ${item[field]}`).join(', ');

// `load(id)` returns the text of a workflow, where id is { repo, file, ref }: repo '' is the checkout.
export async function checkWorkflows({ files, load, ownRepository = '', ownReferences = 'remote' }) {
  const errors = new Map();
  const unknown = [];
  const cache = new Map();
  let calls = 0;

  const name = ({ repo, file, ref }) => (repo ? `${repo}/${DIRECTORY}/${file}@${ref}` : `${DIRECTORY}/${file}`);
  const key = (id) => name({ ...id, repo: id.repo.toLowerCase() });
  const report = (root, message) => {
    // One problem of a shared workflow is reported once, on the first caller that reaches it.
    if (!errors.has(message)) errors.set(message, { ...root, message });
  };
  const read = (id) => {
    if (!cache.has(key(id))) {
      cache.set(key(id), (async () => {
        let text;
        try {
          text = await load(id);
        } catch (error) {
          throw new Error(`cannot read ${name(id)}: ${error.message}`);
        }
        try {
          return parseWorkflow(text);
        } catch (error) {
          throw new Error(`cannot check ${name(id)}: ${error.message}`);
        }
      })());
    }
    return cache.get(key(id));
  };
  const target = (uses, from) => {
    const local = LOCAL.exec(uses);
    if (local) return { ...from, file: local[1] };
    const remote = REMOTE.exec(uses);
    if (!remote) throw new Error(`'${uses}' is not a reusable workflow reference.`);
    const [, repo, file, ref] = remote;
    if (ownReferences === 'checkout' && repo.toLowerCase() === ownRepository.toLowerCase()) return { repo: '', file, ref: '' };
    return { repo, file, ref };
  };

  // Checks one call; `granted` is null while no caller in the chain sets permissions, and `pending` then collects what
  // the called workflows request from the default token.
  async function call({ job, granted, from, chain, root, pending }) {
    calls += 1;
    let id;
    let called;
    try {
      id = target(job.uses, from);
      if (chain.includes(key(id))) throw new Error(`the workflows call each other in a loop: ${[...chain, key(id)].join(' -> ')}.`);
      if (chain.length >= MAX_LEVELS) throw new Error(`more than ${MAX_LEVELS} levels of workflows are connected.`);
      called = await read(id);
    } catch (error) {
      report(root, `${name(from)}: job '${job.id}' calls '${job.uses}', which was not checked: ${error.message}`);
      return;
    }
    const compare = (requested, who) => {
      if (!requested) return;
      const missing = missingPermissions(requested, granted ?? NOTHING);
      if (missing.length === 0) return;
      if (!granted) {
        for (const item of missing) {
          if (RANK[item.requested] > RANK[pending.get(item.scope) ?? 'none']) pending.set(item.scope, item.requested);
        }
        return;
      }
      report(root, `${name(from)}: job '${job.id}' calls '${job.uses}', but ${who} requests '${list(missing, 'requested')}' and is only allowed '${list(missing, 'granted')}'.`);
    };
    compare(called.permissions, 'the workflow');
    for (const nested of called.jobs) {
      compare(nested.permissions, `its job '${nested.id}'`);
      if (!nested.uses) continue;
      await call({
        job: nested,
        granted: nested.permissions ?? called.permissions ?? granted,
        from: id,
        chain: [...chain, key(id)],
        root,
        pending
      });
    }
  }

  for (const file of files) {
    const id = { repo: '', file, ref: '' };
    let workflow;
    try {
      workflow = await read(id);
    } catch (error) {
      report({ file: `${DIRECTORY}/${file}`, line: 1 }, error.message);
      continue;
    }
    for (const job of workflow.jobs.filter((item) => item.uses)) {
      const root = { file: `${DIRECTORY}/${file}`, line: job.line };
      const pending = new Map();
      const granted = job.permissions ?? workflow.permissions;
      await call({ job, granted, from: id, chain: [key(id)], root, pending });
      if (granted) continue;
      const needs = [...pending].sort().map(([scope, level]) => `${scope}: ${level}`).join(', ');
      unknown.push({
        ...root,
        message: `${name(id)}: job '${job.id}' calls '${job.uses}' without 'permissions', so it grants the repository's default token (or what its own caller grants), which cannot be checked here. ${needs ? `The called workflow requests '${needs}'; set them on the job.` : 'The called workflow requests nothing explicitly.'}`
      });
    }
  }
  return { calls, errors: [...errors.values()], unknown };
}

export function createLoader({ root, api }) {
  return async ({ repo, file, ref }) => {
    if (!repo) return readFileSync(join(root, DIRECTORY, file), 'utf8');
    let data;
    try {
      ({ data } = await api.request('GET', `/repos/${repo}/contents/${DIRECTORY}/${encodeURIComponent(file)}?ref=${encodeURIComponent(ref)}`));
    } catch (error) {
      if (error.status === 404) throw new Error(`not found. Either the repository, file, or ref '${ref}' does not exist, or the token cannot read ${repo}; pass a 'token' with contents: read on it.`);
      if (error.status === 401 || error.status === 403) throw new Error(`access refused (${error.message}). Pass a 'token' with contents: read on ${repo}.`);
      throw error;
    }
    if (data?.type !== 'file' || data.encoding !== 'base64' || !data.content) throw new Error('GitHub returned no file content.');
    return Buffer.from(data.content, 'base64').toString('utf8');
  };
}

const escapeData = (value) => String(value).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
const escapeProperty = (value) => escapeData(value).replaceAll(':', '%3A').replaceAll(',', '%2C');

export async function main(env = process.env, { root = '.', log = console.log, fetchImpl } = {}) {
  const ownReferences = env.WORKFLOW_PERMISSIONS_OWN_REFERENCES || 'remote';
  const annotate = (level, { file, line, message }) => log(`::${level} ${file ? `file=${escapeProperty(file)},line=${line},` : ''}title=Workflow permissions::${escapeData(message)}`);
  const stop = (message) => {
    annotate('error', { message });
    return 1;
  };
  if (!['remote', 'checkout'].includes(ownReferences)) return stop(`Input own-references must be remote or checkout, not '${ownReferences}'.`);
  if (ownReferences === 'checkout' && !env.GITHUB_REPOSITORY) return stop('own-references: checkout needs GITHUB_REPOSITORY.');
  let files;
  try {
    files = readdirSync(join(root, DIRECTORY)).filter((file) => /\.ya?ml$/.test(file)).sort();
  } catch (error) {
    return stop(`Cannot list ${DIRECTORY}; check out the repository first (${error.code}).`);
  }
  if (files.length === 0) return stop(`${DIRECTORY} has no workflow files.`);

  const api = createClient({ token: env.WORKFLOW_PERMISSIONS_TOKEN, apiUrl: env.GITHUB_API_URL || undefined, ...(fetchImpl ? { fetchImpl } : {}) });
  const result = await checkWorkflows({ files, load: createLoader({ root, api }), ownRepository: env.GITHUB_REPOSITORY, ownReferences });
  for (const item of result.errors) annotate('error', item);
  for (const item of result.unknown) annotate('warning', item);
  const summary = `${files.length} workflow file(s), ${result.calls} reusable workflow call(s): ${result.errors.length} error(s), ${result.unknown.length} caller(s) on the default token.`;
  log(summary);
  if (env.GITHUB_STEP_SUMMARY) {
    const rows = [...result.errors.map((item) => `- Error: ${item.message}`), ...result.unknown.map((item) => `- Not checked: ${item.message}`)];
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${['### Workflow permissions', '', summary, '', ...rows].join('\n')}\n`);
  }
  return result.errors.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
