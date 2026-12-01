// GitHub refuses to load an action or workflow whose YAML repeats a key in the same mapping ("'reason' is already
// defined"), and the Node tests never notice because they do not parse these files. Checks every action and workflow
// for keys repeated at the same level, outside block scalars such as `run: |`.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const KEY = /^( *)(- +)?("[^"]+"|'[^']+'|[A-Za-z0-9_.$/-]+) *:(?: +(.*))?$/;

export function duplicateKeys(text) {
  const duplicates = [];
  const levels = []; // { indent, keys: Map<key, line> }, innermost last
  let blockIndent = -1;
  text.split('\n').forEach((raw, index) => {
    const line = raw.replace(/\s+#.*$/, '');
    if (!line.trim() || line.trimStart().startsWith('#')) return;
    const indent = line.length - line.trimStart().length;
    if (blockIndent >= 0) {
      if (indent > blockIndent) return;
      blockIndent = -1;
    }
    const match = KEY.exec(line);
    const item = /^ *- /.test(line);
    const keyIndent = match ? indent + (match[2]?.length ?? 0) : indent;
    while (levels.length && (levels.at(-1).indent > keyIndent || (item && levels.at(-1).indent >= keyIndent))) levels.pop();
    if (!match) return;
    let level = levels.at(-1);
    if (!level || level.indent !== keyIndent) {
      level = { indent: keyIndent, keys: new Map() };
      levels.push(level);
    }
    const key = match[3].replace(/^["']|["']$/g, '');
    if (level.keys.has(key)) duplicates.push(`${key} (lines ${level.keys.get(key)} and ${index + 1})`);
    else level.keys.set(key, index + 1);
    if (/^[|>][+-]?\d*$/.test((match[4] ?? '').trim())) blockIndent = keyIndent;
  });
  return duplicates;
}

const files = [
  ...readdirSync(join(root, 'actions')).map((name) => join('actions', name, 'action.yml')),
  ...readdirSync(join(root, '.github', 'workflows')).filter((name) => name.endsWith('.yml')).map((name) => join('.github', 'workflows', name))
];

describe('YAML keys', () => {
  it('finds a key repeated in the same mapping and ignores block scalars and list items', () => {
    assert.deepEqual(duplicateKeys('outputs:\n  reason:\n    value: a\n  reason:\n    value: b\n'), ['reason (lines 2 and 4)']);
    assert.deepEqual(duplicateKeys('a:\n  run: |\n    b: 1\n    b: 2\nc:\n  - name: x\n    id: 1\n  - name: y\n    id: 2\n'), []);
  });

  for (const file of files) {
    it(`${file} repeats no key in the same mapping`, () => {
      let text;
      try {
        text = readFileSync(join(root, file), 'utf8');
      } catch {
        return;
      }
      assert.deepEqual(duplicateKeys(text), []);
    });
  }
});
