import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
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
    assert.deepEqual(parts.map((part) => part.files), [['src/a.js'], ['src/big.js', 'src/big.test.js'], ['src/z.js']]);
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
