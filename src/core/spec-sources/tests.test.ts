import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { TESTS_LIMITS, goTestName, jsTestTitle, parseTestTitles, pythonTestName, readTestIntent, scanCodeLines, testLanguage, testsSource } from './tests.js';
import { clearParsedCache } from './bounded-reader.js';
import { detectSpecSources, listSpecItems } from './index.js';

const dirs: string[] = [];
beforeEach(() => clearParsedCache());
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });

function repo(files: Record<string, string | Buffer> = {}, tracked = true): string {
  const root = mkdtempSync(join(tmpdir(), 'olsrc-tests-'));
  dirs.push(root);
  for (const [rel, c] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), c); }
  if (tracked) { git(root, ['init', '-q', '-b', 'main']); git(root, ['add', '-A']); }
  return root;
}

const TS = [
  "import { describe, it, test } from 'vitest';",                         // 1
  '',
  "describe('cart', () => {",                                             // 3
  "  it('adds an item', () => {",                                         // 4
  '    expect(add(1)).toBe(1);',
  '  });',
  '  it.skip("doesn\'t add a sold-out item", async () => {});',           // 7
  '  test.only(`keeps the order`, () => {});',                            // 8
  "  it.todo('applies a coupon');",                                       // 9
  '  // it(\'in a line comment\', () => {});',
  '  /*',
  "  it('in a block comment', () => {});",
  '  */',
  '  const fixture = `',
  "  it('inside a template string', () => {});",
  "  describe('also inside', () => {});",
  '  `;',
  "  const source = 'it(\\'inside a string\\', () => {})';",
  '  it(`title with ${1} part`, () => {});',
  "  it('built ' + 'from parts', () => {});",
  "  it('a newline \\n escape', () => {});",
  '  it(name, () => {});',
  "  it.each([1, 2])('case %i', () => {});",
  "  expect(1).toBe(1); it('not first on the line', () => {});",
  "  const re = /it('in a regex')/;",
  '  const text = `${[1].map(n => `',
  "  it('in a nested template', () => {});",
  '  `)}`;',
  "  test('divides', () => { expect(4 / 2 / 1).toBe(2); });",              // 29
  '});',
  '',
].join('\n');

const PY = [
  'import pytest',                                    // 1
  '',
  'def test_adds_an_item():',                         // 3
  '    assert add(1) == 1',
  '',
  'class TestCart:',
  '    async def test_removes_an_item(self):',        // 7
  '        """',
  '        def test_in_a_docstring():',
  '        """',
  '        pass',
  '',
  '    def helper_test_not_a_test(self):',
  '        pass',
  '',
  '# def test_in_a_comment():',
  "SOURCE = '''",
  'def test_in_a_string():',
  "'''",
  'def testify():',
  '    pass',
  'def test_last(x): pass',                           // 22
  '',
].join('\n');

const GO = [
  'package cart',                                     // 1
  '',
  'import "testing"',
  '',
  'func TestAddsAnItem(t *testing.T) {',              // 5
  '\tif add(1) != 1 { t.Fatal("x") }',
  '}',
  '',
  'func Test_removes(t *testing.T) {}',               // 9
  'func Testify(t *testing.T) {}',
  'func helper() {}',
  '/*',
  'func TestInAComment(t *testing.T) {}',
  '*/',
  'var source = `',
  'func TestInARawString(t *testing.T) {}',
  '`',
  '\tfunc TestIndented(t *testing.T) {}',
  'func (s *Suite) TestMethod() {}',
  'func BenchmarkAdd(b *testing.B) {}',
  'func Test(t *testing.T) {}',                       // 21
  '',
].join('\n');

describe('tests source: titles', () => {
  it('TypeScript and JavaScript: lists describe / it / test titles with their lines, and nothing else', () => {
    const parsed = parseTestTitles(TS, 'src/cart.test.ts', 'js');
    expect(parsed.certain).toBe(true);
    expect(parsed.items).toEqual([
      { id: 'tests:src/cart.test.ts/L3', text: 'cart', file: 'src/cart.test.ts', line: 3, kind: 'test-intent' },
      { id: 'tests:src/cart.test.ts/L4', text: 'adds an item', file: 'src/cart.test.ts', line: 4, kind: 'test-intent' },
      { id: 'tests:src/cart.test.ts/L7', text: "doesn't add a sold-out item", file: 'src/cart.test.ts', line: 7, kind: 'test-intent' },
      { id: 'tests:src/cart.test.ts/L8', text: 'keeps the order', file: 'src/cart.test.ts', line: 8, kind: 'test-intent' },
      { id: 'tests:src/cart.test.ts/L9', text: 'applies a coupon', file: 'src/cart.test.ts', line: 9, kind: 'test-intent' },
      { id: 'tests:src/cart.test.ts/L29', text: 'divides', file: 'src/cart.test.ts', line: 29, kind: 'test-intent' },
    ]);
  });

  it('Python: lists `def test_*` names with their lines', () => {
    expect(parseTestTitles(PY, 'tests/test_cart.py', 'python').items.map(i => [i.line, i.text])).toEqual([[3, 'test_adds_an_item'], [7, 'test_removes_an_item'], [22, 'test_last']]);
  });

  it('Go: lists `func Test*` names with their lines', () => {
    expect(parseTestTitles(GO, 'cart_test.go', 'go').items.map(i => [i.line, i.text])).toEqual([[5, 'TestAddsAnItem'], [9, 'Test_removes'], [21, 'Test']]);
  });

  it('reads one call, one name, and nothing that is not certain', () => {
    expect(jsTestTitle("it('a', () => {})")).toBe('a');
    expect(jsTestTitle("  describe.skip.concurrent('b', fn)")).toBe('b');
    expect(jsTestTitle("test('c')")).toBe('c');
    expect(jsTestTitle('it("say \\"hi\\"", fn)')).toBe('say "hi"');
    for (const line of ["it.each('x', fn)", "item('x', fn)", "iterate('x')", "testing('x')", "xit('x', fn)", "it ('x', fn)", "it.('x')", "it('x' + y, fn)", "it('x'", "it('unclosed, fn)", 'it(`a ${b}`, fn)', "it('\\u0041', fn)", "it('', fn)", "it(x, 'y')", "await it('x', fn)"]) {
      expect(jsTestTitle(line), line).toBeNull();
    }
    expect(pythonTestName('def test_a(self):')).toBe('test_a');
    for (const line of ['def test(self):', 'def tests_a():', 'class test_a:', 'def test_a', 'x = def test_a()', 'def  Test_a():']) expect(pythonTestName(line), line).toBeNull();
    expect(goTestName('func TestA(t *testing.T) {')).toBe('TestA');
    for (const line of ['func Testa(t *testing.T) {', ' func TestA(t *testing.T) {', 'func TestA', 'func testA() {', 'func (s S) TestA() {']) expect(goTestName(line), line).toBeNull();
  });

  it('a file the scanner cannot follow to its end gives no title at all', () => {
    for (const text of [
      "it('a', () => {});\nconst s = 'unclosed\nit('b', () => {});\n",
      "it('a', () => {});\nconst t = `never closed\n",
      "it('a', () => {});\n/* never closed\n",
      "it('a', () => {});\nconst el = <p>Don't</p>;\n",
      "it('a', () => {});\nconst re = /unclosed\n",
    ]) expect(parseTestTitles(text, 'a.test.ts', 'js'), text).toEqual({ items: [], certain: false });
    expect(parseTestTitles('def test_a():\n    x = "unclosed\n', 'test_a.py', 'python')).toEqual({ items: [], certain: false });
    expect(parseTestTitles('func TestA(t *testing.T) {}\nvar s = `never closed\n', 'a_test.go', 'go')).toEqual({ items: [], certain: false });
  });

  it('the scanner follows strings, comments, templates and regular expressions line by line', () => {
    const lines = (text: string) => scanCodeLines(text, 'js').inCode;
    expect(lines('a\n`b\nc`\nd\n')).toEqual([true, true, false, true, true]);
    expect(lines('a /* x\ny */ b\nc\n')).toEqual([true, false, true, true]);
    expect(lines('`${ {a: `x\ny`} }\nz`\nw\n')).toEqual([true, false, false, true, true]);
    expect(lines("const s = 'a\\\nb';\nc\n")).toEqual([true, false, true, true]);
    expect(lines("x = a / b; y = '/';\nz\n")).toEqual([true, true, true]);
    expect(scanCodeLines("const r = /[/'\"`]/.test(s);\nit('x', f);\n", 'js')).toEqual({ inCode: [true, true, true], certain: true });
    expect(scanCodeLines('x = """a\n\'\'\' b\n"""\ny = 1  # it\'s\n', 'python')).toEqual({ inCode: [true, false, false, true, true], certain: true });
    expect(scanCodeLines("r := '`'\ns := `a\n\\`\nt := \"`\"\n", 'go')).toEqual({ inCode: [true, true, false, true, true], certain: true });
    expect(scanCodeLines('a\r\nb\r\n', 'js').inCode).toEqual([true, true, true]);
  });

  it('knows which test files it reads', () => {
    expect(['a.test.ts', 'a.spec.tsx', 'a.test.mjs', 'test_a.py', 'a_test.go'].map(testLanguage)).toEqual(['js', 'js', 'js', 'python', 'go']);
    expect(['a_test.rs', 'ATest.java', 'a_spec.rb', 'Makefile'].map(testLanguage)).toEqual([null, null, null, null]);
  });
});

describe('tests source: files', () => {
  const FILES = {
    'src/cart.test.ts': TS,
    'tests/test_cart.py': PY,
    'pkg/cart_test.go': GO,
    'src/cart.ts': "export const add = (n: number) => n;\nit('not a test file', () => {});\n",
    'src/lib_test.rs': '#[test]\nfn adds() {}\n',
    'src/CartTest.java': 'class CartTest {}\n',
    'README.md': '# Cart\n',
  };

  it('lists the titles of each language\'s tracked test files, and says which test files it did not read', async () => {
    const root = repo(FILES);
    writeFileSync(join(root, 'src/untracked.test.ts'), "it('untracked', () => {});\n");
    const read = await readTestIntent(root);
    expect(read.paths).toEqual(['pkg/cart_test.go', 'src/cart.test.ts', 'tests/test_cart.py']);
    expect(read.items.map(i => `${i.file}:${i.line} ${i.text}`)).toEqual([
      'pkg/cart_test.go:5 TestAddsAnItem', 'pkg/cart_test.go:9 Test_removes', 'pkg/cart_test.go:21 Test',
      'src/cart.test.ts:3 cart', 'src/cart.test.ts:4 adds an item', "src/cart.test.ts:7 doesn't add a sold-out item", 'src/cart.test.ts:8 keeps the order', 'src/cart.test.ts:9 applies a coupon', 'src/cart.test.ts:29 divides',
      'tests/test_cart.py:3 test_adds_an_item', 'tests/test_cart.py:7 test_removes_an_item', 'tests/test_cart.py:22 test_last',
    ]);
    expect(read.items.every(i => i.kind === 'test-intent')).toBe(true);
    expect(read.notRead).toEqual([{ file: 'src/CartTest.java', reason: 'test titles are read for TypeScript, JavaScript, Python and Go only: 2 test file(s) in other languages not read, this one first' }]);
    expect(await testsSource.list(root, null)).toEqual(read.items);
    expect((await listSpecItems(root, null)).filter(i => i.id.startsWith('tests:'))).toEqual(read.items);
  });

  it('`tests` alone never fills `found`; beside another source it is named last', async () => {
    const alone = repo(FILES);
    expect(await detectSpecSources(alone, null)).toEqual({ found: [], lookedFor: ['openspec', 'spec-kit', 'bmad', 'adr', 'markdown-requirements', 'tests'] });
    const withAdr = repo({ ...FILES, 'docs/adr/0001-a.md': '# 1. Use a queue\n\n## Decision\n\nWe queue.\n' });
    expect((await detectSpecSources(withAdr, null)).found).toEqual(['adr', 'tests']);
  });

  it('a file that cannot be followed is counted and gives no title; the others still do', async () => {
    const root = repo({ 'a.test.ts': "it('a', () => {});\n", 'b.test.tsx': "it('b', () => {});\nconst el = <p>Don't</p>;\n", 'c.test.ts': "it('c', () => {});\nconst s = `open\n" });
    const read = await readTestIntent(root);
    expect(read.items.map(i => i.text)).toEqual(['a']);
    expect(read.notRead).toEqual([{ file: 'b.test.tsx', reason: 'the file could not be followed to its end (an unclosed string, or text the reader does not parse): no title listed (2 files, this one first)' }]);
  });

  it('with no git repository nothing is tracked; a file list that could not be read is said', async () => {
    const root = repo(FILES, false);
    expect(await readTestIntent(root)).toEqual({ paths: [], items: [], notRead: [] });
    expect(await readTestIntent(root, { state: 'unavailable' })).toEqual({ paths: [], items: [], notRead: [{ file: '.', reason: 'the list of tracked files could not be read: test files not searched for titles' }] });
  });

  it('an edited test file is read again', async () => {
    const root = repo({ 'a.test.ts': "it('first title', () => {});\n" });
    expect((await readTestIntent(root)).items.map(i => i.text)).toEqual(['first title']);
    writeFileSync(join(root, 'a.test.ts'), "it('other title', () => {});\n");
    expect((await readTestIntent(root)).items.map(i => i.text)).toEqual(['other title']);
  });
});

describe('tests source: untrusted content', () => {
  it.skipIf(process.platform === 'win32')('a symbolic link is never followed, and a path that climbs out is never opened', async () => {
    const outside = repo({ 'secret.test.ts': "it('Secret outside', () => {});\n", 'src/a.test.ts': "it('Secret folder', () => {});\n" }, false);
    const root = repo({ 'src/a.test.ts': "it('inside', () => {});\n", 'b.test.ts': "it('also inside', () => {});\n" });
    symlinkSync(join(outside, 'secret.test.ts'), join(root, 'linked.test.ts'));
    git(root, ['add', '-A']);
    expect((await readTestIntent(root)).items.map(i => i.text)).toEqual(['also inside', 'inside']);
    rmSync(join(root, 'src'), { recursive: true });
    symlinkSync(join(outside, 'src'), join(root, 'src'));
    const swapped = await readTestIntent(root);
    expect(swapped.items.map(i => i.text)).toEqual(['also inside']);
    const name = outside.slice(outside.lastIndexOf('/') + 1);
    const climbed = await readTestIntent(root, { state: 'listed', files: [`../${name}/secret.test.ts`, join(outside, 'secret.test.ts'), 'b.test.ts'], partial: false });
    expect(climbed.items.map(i => i.text)).toEqual(['also inside']);
    expect(JSON.stringify([swapped, climbed])).not.toContain('Secret');
  });

  it('an oversized, binary, or non-UTF-8 test file is counted by reason and not read', async () => {
    const root = repo({
      'a.test.ts': "it('a', () => {});\n",
      'b-huge.test.ts': `it('b', () => {});\n// ${'x'.repeat(TESTS_LIMITS.fileBytes)}\n`,
      'c-binary.test.ts': Buffer.concat([Buffer.from("it('c', () => {});\n"), Buffer.from([0, 1, 0])]),
      'd-latin1.test.ts': Buffer.from([0x2f, 0x2f, 0x20, 0xe9, 0xff, 0x0a]),
    });
    const read = await readTestIntent(root);
    expect(read.items.map(i => i.text)).toEqual(['a']);
    expect(read.notRead).toEqual([
      { file: 'b-huge.test.ts', reason: `larger than ${TESTS_LIMITS.fileBytes} bytes: not read` },
      { file: 'c-binary.test.ts', reason: 'binary content (NUL byte): not read' },
      { file: 'd-latin1.test.ts', reason: 'not UTF-8 text' },
    ]);
  });

  it('reads the first 2,000 of thousands of test files in path order and counts the rest', async () => {
    const files: Record<string, string> = {};
    const total = TESTS_LIMITS.files + 200;
    for (let i = 0; i < total; i++) files[`src/t${String(i).padStart(5, '0')}.test.ts`] = `it('does thing ${i}', () => {});\n`;
    const root = repo(files);
    const read = await readTestIntent(root, undefined, 600_000);
    expect(read.items).toHaveLength(TESTS_LIMITS.files);
    expect(read.items.at(-1)!.text).toBe('does thing 1999');
    expect(read.notRead).toEqual([{ file: 'src/t02000.test.ts', reason: `more than ${TESTS_LIMITS.files} test files: 200 not read, from this one on` }]);
    expect(await readTestIntent(root, undefined, 600_000)).toEqual(read);
    const cut = await readTestIntent(root, undefined, -1);
    expect(cut.items).toHaveLength(50);
    expect(cut.notRead).toEqual([{ file: 'src/t00050.test.ts', reason: `time budget of -1 ms reached: ${total - 50} not read, from this one on` }]);
  }, 180_000);

  it('hostile text scans in linear time, and a title stays text', () => {
    const size = TESTS_LIMITS.fileBytes;
    const hostile = [
      '`${'.repeat(size / 3),
      '/'.repeat(size),
      `it('${'\\\''.repeat(size / 2)}`,
      `${'it('.repeat(size / 3)}`,
      `it(${'.x'.repeat(size / 2)}`,
      `${"it('a', f);\n".repeat(size / 12)}`,
      `x = ${'/[/'.repeat(size / 3)}`,
      `${'{'.repeat(size / 2)}${'}'.repeat(size / 2)}`,
      `it('${'x'.repeat(size)}', f)`,
    ];
    const started = Date.now();
    for (const text of hostile) {
      for (const language of ['js', 'python', 'go'] as const) {
        for (const item of parseTestTitles(text, 'a.test.ts', language).items) expect(item.text.length).toBeLessThanOrEqual(TESTS_LIMITS.textChars + 1);
      }
    }
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(parseTestTitles("it('$(rm -rf /) <script>alert(1)</script>', f)\n", 'a.test.ts', 'js').items[0].text).toBe('$(rm -rf /) <script>alert(1)</script>');
  });
});
