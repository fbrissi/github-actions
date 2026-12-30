import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_LIMITS } from './main.mjs';
import { splitParts, testSubject } from './parts.mjs';

const LIMITS = { maxLines: 800, maxFiles: 20 };
const files = (lines) => Object.entries(lines).map(([path, additions]) => ({ path, status: 'modified', additions, deletions: 0 }));
const split = (lines, limits = LIMITS) => splitParts(files(lines), limits);
const partOf = (parts, path) => parts.find((part) => part.files.includes(path)).id;

function assertTogether(parts, ...paths) {
  assert.equal(new Set(paths.map((path) => partOf(parts, path))).size, 1, `${paths.join(' and ')} are in different parts: ${JSON.stringify(parts)}`);
}

describe('splitParts', () => {
  it('returns one part for a small change and none for no file', () => {
    assert.deepEqual(split({}), []);
    const parts = split({ 'src/b.js': 400, 'README.md': 1, 'docs/a.md': 399 });
    assert.deepEqual(parts, [{ id: '1', title: 'repository root, docs, src', files: ['README.md', 'docs/a.md', 'src/b.js'], lines: 800 }]);
  });

  it('splits above the line and the file limit', () => {
    assert.equal(split({ 'a/a.js': 400, 'b/b.js': 401 }).length, 2);
    assert.equal(split(Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`a/${index}.js`, 1]))).length, 2);
    assert.equal(split({ 'a/a.js': 1, 'b/b.js': 1 }, { maxLines: 800, maxFiles: 1 }).length, 2);
  });

  it('gives a very large file its own part, with its test', () => {
    const parts = split({ 'src/a.js': 10, 'src/big.js': 9000, 'src/big.test.js': 50, 'src/z.js': 10 });
    assert.deepEqual(parts.map((part) => part.files), [['src/a.js', 'src/z.js'], ['src/big.js', 'src/big.test.js']]);
    assert.equal(parts[1].title, 'src/big.js');
  });

  it('keeps a directory whole when it fits and splits only the one that does not', () => {
    const parts = split({ 'billing/a.go': 300, 'billing/b.go': 300, 'core/x/a.go': 500, 'core/y/b.go': 500, 'users/a.go': 700 });
    assert.deepEqual(parts.map((part) => [part.title, part.files]), [
      ['billing', ['billing/a.go', 'billing/b.go']],
      ['core/x/a.go', ['core/x/a.go']],
      ['core/y/b.go', ['core/y/b.go']],
      ['users/a.go', ['users/a.go']]
    ]);
  });

  it('returns the same parts for any input order, with every file exactly once', () => {
    const input = files(Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`m${index % 7}/${index % 3 ? 'src' : 'tests'}/f${index % 50}_${index}${index % 3 ? '' : '_test'}.py`, (index * 37) % 300])));
    const expected = splitParts(input, LIMITS);
    assert.deepEqual(splitParts([...input].reverse(), LIMITS), expected);
    assert.deepEqual(splitParts([...input].sort((a, b) => a.additions - b.additions), LIMITS), expected);
    assert.deepEqual(expected.flatMap((part) => part.files).sort(), input.map((file) => file.path).sort());
    assert.ok(expected.every((part) => part.files.length <= LIMITS.maxFiles));
  });

  it('splits a file with more tests than one part holds', () => {
    const parts = split({ 'a/x.js': 1, 'a/x.test.js': 1, 'b/x.test.js': 1, 'c/x.test.js': 1 }, { maxLines: 800, maxFiles: 2 });
    assert.deepEqual(parts.map((part) => part.files.length), [2, 2]);
  });
});

describe('packing', () => {
  // The fewest parts the totals allow.
  const fewest = (input) => Math.max(Math.ceil(input.reduce((sum, file) => sum + file.additions, 0) / DEFAULT_LIMITS.maxLines), Math.ceil(input.length / DEFAULT_LIMITS.maxFiles));
  // `count` files over nested directories, each code file followed by its test: mostly small, some of a few hundred lines.
  const change = (count, lines) => {
    const sizes = Array.from({ length: count }, (_, index) => (index % 9 === 4 ? 40 : index % 4 === 1 ? 12 : (index * 7) % 5 + 1));
    const scale = lines / sizes.reduce((sum, size) => sum + size, 0);
    return files(Object.fromEntries(sizes.map((size, index) => {
      const pair = index >> 1;
      const place = `${['Billing', 'Catalog', 'Users', 'Shared', 'Mail'][pair % 5]}/${['Domain', 'Http/Controllers', 'Jobs'][pair % 3]}`;
      return [index % 2 ? `tests/Unit/${place}/Item${pair}Test.php` : `modules/${place}/Item${pair}.php`, Math.max(1, Math.round(size * scale))];
    })));
  };

  for (const [count, lines] of [[40, 3900], [120, 2500], [130, 6200], [250, 12000], [400, 17600], [550, 23800]]) {
    it(`stays close to the fewest parts for ${count} files and ${lines} lines, within the default limit`, () => {
      const input = change(count, lines);
      const parts = splitParts(input, DEFAULT_LIMITS);
      assert.ok(parts.length <= Math.ceil(fewest(input) * 1.25), `${parts.length} parts, ${fewest(input)} at least: ${parts.map((part) => `${part.lines}/${part.files.length}`).join(' ')}`);
      assert.ok(parts.length <= DEFAULT_LIMITS.maxParts);
      assert.ok(parts.every((part) => part.lines <= DEFAULT_LIMITS.maxLines && part.files.length <= DEFAULT_LIMITS.maxFiles));
      assert.deepEqual(parts.flatMap((part) => part.files).sort(), input.map((file) => file.path).sort());
      for (let pair = 0; pair < Math.floor(count / 2); pair += 1) assertTogether(parts, input[pair * 2].path, input[pair * 2 + 1].path);
      parts.forEach((a, index) => parts.slice(index + 1).forEach((b) => assert.ok(a.lines + b.lines > DEFAULT_LIMITS.maxLines || a.files.length + b.files.length > DEFAULT_LIMITS.maxFiles, `parts ${a.id} and ${b.id} fit in one`)));
    });
  }

  it('keeps a change of up to 3000 lines and 100 files in one part', () => {
    assert.equal(splitParts(change(100, 2900), DEFAULT_LIMITS).length, 1);
    assert.ok(splitParts(change(101, 2900), DEFAULT_LIMITS).length > 1);
    assert.ok(splitParts(change(100, 3300), DEFAULT_LIMITS).length > 1);
  });

  it('joins the rest of a split directory with other directories', () => {
    const parts = split({ 'a/x/1.go': 700, 'a/x/2.go': 700, 'a/y.go': 20, 'b/1.go': 700, 'b/2.go': 30, 'b/3.go': 700, 'c.go': 40 });
    assert.equal(parts.length, 4);
  });

  it('fills a part from the same directory before another one', () => {
    const parts = split({ 'a/1.go': 500, 'a/2.go': 200, 'b/1.go': 500, 'b/2.go': 300, 'c/1.go': 100 });
    assert.deepEqual(parts.map((part) => part.files), [['a/1.go', 'a/2.go', 'c/1.go'], ['b/1.go', 'b/2.go']]);
  });
});

describe('tests stay with their code', () => {
  const LAYOUTS = {
    'PHP modules': ['modules/Sales/Domain/OrderTotal.php', 'tests/Unit/Modules/Sales/OrderTotalTest.php'],
    'Java (Maven)': ['core/src/main/java/com/acme/pay/Card.java', 'core/src/test/java/com/acme/pay/CardTest.java'],
    'Kotlin and Java': ['src/main/kotlin/com/acme/Card.kt', 'src/test/java/com/acme/CardIT.java'],
    Python: ['acme/billing/invoice.py', 'tests/billing/test_invoice.py'],
    Go: ['pkg/store/cache.go', 'pkg/store/cache_test.go'],
    Ruby: ['app/models/user.rb', 'spec/models/user_spec.rb'],
    'React next to the code': ['web/src/Button/Button.tsx', 'web/src/Button/__tests__/Button.test.ts'],
    'C#': ['src/Acme.Core/Parser.cs', 'tests/Acme.Core.Tests/ParserTests.cs'],
    Rust: ['crates/net/src/socket.rs', 'crates/net/tests/socket.rs'],
    Elixir: ['lib/acme/cart.ex', 'test/acme/cart_test.exs'],
    'Node scripts': ['actions/build/run.mjs', 'actions/build/run.test.mjs'],
    Dart: ['lib/src/cart_view.dart', 'test/cart_view_test.dart']
  };
  for (const [name, [code, test]] of Object.entries(LAYOUTS)) {
    it(name, () => {
      const directory = (path) => path.slice(0, path.lastIndexOf('/'));
      const noise = Object.fromEntries(['aaa/one.txt', `${directory(code)}/zzz.txt`, `${directory(test)}/000.txt`, 'zzz/two.txt'].map((path) => [path, 700]));
      const parts = split({ ...noise, [code]: 300, [test]: 300 });
      assertTogether(parts, code, test);
      assert.equal(parts.length, 5);
    });
  }

  it('chooses the code of the same module when two files have the same name', () => {
    const parts = split({ 'modules/Sales/Report.php': 700, 'modules/Users/Report.php': 700, 'tests/Modules/Users/ReportTest.php': 50 });
    assertTogether(parts, 'modules/Users/Report.php', 'tests/Modules/Users/ReportTest.php');
  });

  it('places a test without a matching file with its module, and leaves an unrelated one alone', () => {
    const parts = split({ 'src/orders/cart.py': 400, 'src/zones/map.py': 700, 'tests/orders/test_flow.py': 300, 'tests/other/test_x.py': 700 });
    assertTogether(parts, 'src/orders/cart.py', 'tests/orders/test_flow.py');
    assert.equal(parts.length, 3);
  });

  it('does not join a test with a file of another module that only has the same name', () => {
    const parts = split({ 'actions/a/main.mjs': 500, 'actions/b/main.test.mjs': 500, 'actions/b/run.test.mjs': 200, 'web/index.js': 700, 'api/tests/index.js': 700 });
    assert.deepEqual(parts.map((part) => part.files), [['actions/a/main.mjs'], ['actions/b/main.test.mjs', 'actions/b/run.test.mjs'], ['api/tests/index.js'], ['web/index.js']]);
  });

  it('does not take ordinary names for tests', () => {
    for (const path of ['src/Latest.php', 'src/contest.py', 'src/inspect.js', 'src/GIT.java', 'src/audit.ts']) assert.equal(testSubject(path), null, path);
  });
});
