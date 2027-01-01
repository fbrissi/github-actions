import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

// hashFiles() does not expand braces: such a pattern matches nothing and leaves the cache key constant.
test("no workflow hashes files with a brace pattern", () => {
  const dir = new URL("../.github/workflows/", import.meta.url);
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".yml"))) {
    const lines = readFileSync(new URL(name, dir), "utf8").split("\n");
    const braces = lines.filter((line) => /(?<!\$\{)\{[^{}$]*\.(lock|json|yaml|lockfile|resolved|sum)[^{}]*,[^{}]*\}/.test(line) && /default:|hashFiles/.test(line));
    assert.deepEqual(braces, [], name);
  }
});
