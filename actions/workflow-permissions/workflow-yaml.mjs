// Reads the few keys of a workflow file that decide its permissions (`permissions`, `jobs.<id>.permissions`, and
// `jobs.<id>.uses`) without a YAML dependency. It is not a general YAML parser: everything else is skipped by
// indentation, and a form it does not read in those keys is an error, never a guess.

const KEY = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s"'#&*!|>%@`{}[\],?:-][^:#]*?)\s*:(?=\s|$)\s*(.*)$/;
const JOB_ID = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const SCOPE = /^[a-z][a-z-]*$/;
const LEVELS = ['none', 'read', 'write'];
const READ_ONLY = ['models', 'vulnerability-alerts'];

const fail = (line, message) => {
  throw new Error(`line ${line}: ${message}`);
};

function unquote(text, line) {
  if (text.startsWith("'")) return text.slice(1, -1).replaceAll("''", "'");
  if (!text.startsWith('"')) return text;
  try {
    return JSON.parse(text);
  } catch {
    return fail(line, `unsupported escape in ${text}.`);
  }
}

// The value without its trailing comment.
function stripComment(text) {
  const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*(?:\s#.*)?$/.exec(text);
  if (quoted) return quoted[1];
  if (text.startsWith('#')) return '';
  return text.replace(/\s+#.*$/, '').trimEnd();
}

const isBlank = ({ text }) => /^\s*(#.*)?$/.test(text);

// The entries of a block mapping: { key, line, value, lines }, where `lines` are the more indented lines below the key.
function entries(lines) {
  const first = lines.find((item) => !isBlank(item));
  if (!first) return [];
  const indentOf = ({ text }) => text.length - text.trimStart().length;
  const indent = indentOf(first);
  const result = [];
  for (const item of lines) {
    if (item.text.trim() === '') continue;
    const depth = indentOf(item);
    const current = result.at(-1);
    if (depth > indent) {
      if (current) current.lines.push(item);
      continue;
    }
    if (item.text.trimStart().startsWith('#')) continue;
    // A sequence, or the end of a multi-line inline collection, may sit at the indentation of its key.
    if (depth === indent && /^\s*(-(\s|$)|[\]}])/.test(item.text) && current) {
      current.lines.push(item);
      continue;
    }
    if (/^\s*\t/.test(item.text)) fail(item.line, 'a tab indents the line.');
    const match = depth === indent && KEY.exec(item.text.trimStart());
    if (!match) fail(item.line, `unsupported YAML: ${item.text.trim().slice(0, 80)}`);
    const key = unquote(match[1].trim(), item.line);
    if (key === '<<') fail(item.line, 'merge keys (`<<`) are not supported by GitHub Actions.');
    if (result.some((entry) => entry.key === key)) fail(item.line, `'${key}' is already defined.`);
    result.push({ key, line: item.line, value: match[2], lines: [] });
  }
  return result;
}

export function parseWorkflow(source) {
  const anchors = new Map();
  // Follows `*alias` and records `&anchor` for the values this module reads.
  const resolve = (entry) => {
    let value = stripComment(entry.value);
    const alias = /^\*(\S+)$/.exec(value);
    if (alias) {
      const target = anchors.get(alias[1]);
      if (!target) fail(entry.line, `the alias '*${alias[1]}' points at an anchor this check does not read; write the value out.`);
      return target;
    }
    const anchor = /^&(\S+)\s*(.*)$/.exec(value);
    if (anchor) value = anchor[2];
    const node = { line: entry.line, value, lines: entry.lines };
    if (anchor) anchors.set(anchor[1], node);
    return node;
  };
  const mapping = (node, name) => {
    if (node.value !== '') fail(node.line, `'${name}' must be a block mapping.`);
    return entries(node.lines);
  };
  const scalar = (node, name) => {
    if (node.lines.some((item) => !isBlank(item)) || node.value === '' || /^[|>{[!%@`]/.test(node.value)) {
      fail(node.line, `'${name}' must be a one-line text value.`);
    }
    if (/^["']/.test(node.value) && !/^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')$/.test(node.value)) fail(node.line, `'${name}' has an unsupported quoted value.`);
    return unquote(node.value, node.line);
  };
  const flowPairs = (node) => {
    const text = [node.value, ...node.lines.map((item) => stripComment(item.text.trim()))].join(' ').trim();
    const body = /^\{([^{}[\]]*)\}$/.exec(text)?.[1];
    if (body === undefined) fail(node.line, "'permissions' has an unsupported inline mapping.");
    const parts = body.split(',').map((part) => part.trim());
    if (parts.at(-1) === '') parts.pop();
    const seen = new Set();
    return parts.map((part) => {
      const match = KEY.exec(part);
      if (!match) fail(node.line, `unsupported YAML in 'permissions': ${part || 'empty entry'}`);
      const key = unquote(match[1].trim(), node.line);
      if (seen.has(key)) fail(node.line, `'${key}' is already defined.`);
      seen.add(key);
      return { key, line: node.line, value: match[2], lines: [] };
    });
  };
  // { all: level, scopes: { scope: level } }: `all` is the level of every scope that `scopes` does not name.
  const permissions = (entry) => {
    const node = resolve(entry);
    let pairs;
    if (node.value.startsWith('{')) pairs = flowPairs(node);
    else if (node.value === '') pairs = entries(node.lines);
    else {
      const value = scalar(node, 'permissions');
      if (value !== 'read-all' && value !== 'write-all') fail(node.line, `'permissions' must be a mapping, read-all, or write-all, not '${value}'.`);
      return { all: value.replace('-all', ''), scopes: {} };
    }
    if (node.value === '' && pairs.length === 0) fail(node.line, "'permissions' is empty; write `{}` for no permissions.");
    const scopes = {};
    for (const pair of pairs) {
      const level = scalar(resolve(pair), pair.key);
      if (!SCOPE.test(pair.key)) fail(pair.line, `'${pair.key}' is not a permission.`);
      if (!LEVELS.includes(level)) fail(pair.line, `'${pair.key}' must be read, write, or none, not '${level}'.`);
      // GitHub reads `write` as `read` for these two.
      scopes[pair.key] = level === 'write' && READ_ONLY.includes(pair.key) ? 'read' : level;
    }
    return { all: 'none', scopes };
  };

  let lines = String(source).replace(/^\uFEFF/, '').split(/\r?\n/).map((text, index) => ({ text, line: index + 1 }));
  const start = lines.findIndex((item) => !isBlank(item));
  if (start >= 0 && /^---\s*(#.*)?$/.test(lines[start].text)) lines = lines.slice(start + 1);

  const workflow = { permissions: null, jobs: [] };
  for (const entry of entries(lines)) {
    if (entry.key === 'permissions') workflow.permissions = permissions(entry);
    if (entry.key !== 'jobs') continue;
    for (const item of mapping(resolve(entry), 'jobs')) {
      if (!JOB_ID.test(item.key)) fail(item.line, `'${item.key}' is not a valid job id.`);
      const job = { id: item.key, line: item.line, permissions: null, uses: null };
      for (const field of mapping(resolve(item), item.key)) {
        if (field.key === 'permissions') job.permissions = permissions(field);
        if (field.key === 'uses') job.uses = scalar(resolve(field), 'uses');
      }
      workflow.jobs.push(job);
    }
  }
  if (workflow.jobs.length === 0) throw new Error('the file has no jobs.');
  return workflow;
}
