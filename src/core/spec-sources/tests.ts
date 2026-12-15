/**
 * Tests as written intent (change: spec-framework-neutrality, task 9.2).
 *
 * Where `isTestFile` is true for a file git tracks, the test titles are listed as `test-intent`:
 *
 *  - TypeScript and JavaScript: the title of `describe(…)`, `it(…)` and `test(…)`, with or
 *    without `.only`, `.skip`, `.todo` and the like.
 *  - Python: the name of `def test_*` (plain or `async`).
 *  - Go: the name of `func Test*`.
 *
 * A test file in any other language is not read, and that is said. A test title is a name, not a
 * requirement: an item says what a test is called and where, never that the code does it.
 *
 * Test files are loose text, and a test file often holds other code as text (a fixture in a
 * template string). So a title is listed only when it is certain:
 *
 *  - A small scanner follows comments, strings, template strings and regular expressions. A line
 *    gives a title only when it starts in plain code, with the call first on the line.
 *  - The title is one plain string literal on that line, closed on it, followed by `,` or `)`. A
 *    title built from parts (`'a' + b`, `${x}`) or with an escape other than a quote is not listed.
 *  - When the scanner cannot follow a file to its end (an unclosed string, JSX text), the file
 *    gives no title at all, and that is said.
 */
import { isTestFile } from '../analyzer/test-file.js';
import type { SpecItem, SpecSource } from './types.js';
import { ReadBudget, itemsWeight, resolveRoot, type SourceRead } from './bounded-reader.js';
import { cut } from './markdown-shapes.js';
import { TrackedReader, trackedFiles, type TrackedFiles } from './tracked-files.js';

export const TESTS_LIMITS = {
  /** Test files read, in path order. */
  files: 2_000,
  /** Bytes of one file. */
  fileBytes: 512 * 1024,
  /** Bytes of all files read in one call. */
  totalBytes: 24 * 1024 * 1024,
  /** Wall-clock milliseconds for one call. */
  ms: 400,
  /** Titles kept from one file. */
  itemsPerFile: 500,
  textChars: 200,
} as const;

export type TestLanguage = 'js' | 'python' | 'go';

const EXTENSIONS: ReadonlyMap<string, TestLanguage> = new Map([
  ['ts', 'js'], ['tsx', 'js'], ['js', 'js'], ['jsx', 'js'], ['mjs', 'js'], ['cjs', 'js'], ['mts', 'js'], ['cts', 'js'],
  ['py', 'python'], ['go', 'go'],
]);

/** The language whose titles are read for a test file, or null. */
export function testLanguage(file: string): TestLanguage | null {
  const dot = file.lastIndexOf('.');
  return dot === -1 ? null : EXTENSIONS.get(file.slice(dot + 1).toLowerCase()) ?? null;
}

const isIdentChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_$]/.test(c);

/** Character codes, for the scanner: it reads every character of every test file. */
const NL = 10, TAB = 9, CR = 13, SPACE = 32, DQUOTE = 34, HASH = 35, DOLLAR = 36, SQUOTE = 39, STAR = 42, SLASH = 47;
const LBRACKET = 91, BACKSLASH = 92, RBRACKET = 93, BACKTICK = 96, LBRACE = 123, RBRACE = 125, RPAREN = 41;
const IDENT = new Uint8Array(128);
for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_$') IDENT[c.charCodeAt(0)] = 1;
const isIdent = (code: number) => code < 128 && IDENT[code] === 1;
/** After one of these a `/` starts a regular expression, not a division. */
const REGEX_AFTER = new Uint8Array(128);
for (const c of '(,=:[!&|?{};+-*%>~^') REGEX_AFTER[c.charCodeAt(0)] = 1;
const REGEX_AFTER_WORDS: ReadonlySet<string> = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'else', 'do', 'yield', 'await', 'instanceof']);

const enum Scan { Code, LineComment, BlockComment, String, LongString, Regex, TemplateText }

/**
 * For each line, whether it starts in plain code (not inside a comment, a string, a template
 * string or a regular expression). `certain` is false when the scanner lost its place: a
 * one-line string or a regular expression that does not close on its line, or text that is still
 * open at the end of the file.
 */
export function scanCodeLines(text: string, language: TestLanguage): { inCode: boolean[]; certain: boolean } {
  const inCode: boolean[] = [true];
  let certain = true;
  let state: Scan = Scan.Code;
  /** The closing quote of a one-line string; for a many-line string, its first character. */
  let quote = 0;
  /** 3 for a Python triple-quoted string, 1 for a Go raw string. */
  let quoteLength = 1;
  let inClass = false;
  /** JavaScript: one entry for each open template string, the count of open `{` in its `${…}`. */
  const templates: number[] = [];
  /** The last character of plain code that is not white space; 0 at the start. */
  let prev = 0;
  /** Where the identifier that ends at `prev` starts, or -1. */
  let wordStart = -1;
  let wordEnd = -1;
  const n = text.length;
  let i = 0;
  // A backslash takes the next character with it. When that is the line end, the next line starts
  // inside the string.
  const escape = () => { if (text.charCodeAt(i + 1) === NL) inCode.push(false); i++; };
  for (; i < n; i++) {
    const c = text.charCodeAt(i);
    if (c === NL) {
      if (state === Scan.LineComment) state = Scan.Code;
      else if (state === Scan.String || state === Scan.Regex) { certain = false; state = Scan.Code; }
      inCode.push(state === Scan.Code && templates.length === 0);
      continue;
    }
    switch (state) {
      case Scan.LineComment: continue;
      case Scan.BlockComment:
        if (c === STAR && text.charCodeAt(i + 1) === SLASH) { state = Scan.Code; i++; }
        continue;
      case Scan.String:
        if (c === BACKSLASH) escape();
        else if (c === quote) { state = Scan.Code; prev = DQUOTE; }
        continue;
      case Scan.LongString:
        if (c === BACKSLASH && language !== 'go') escape();
        else if (c === quote && (quoteLength === 1 || (text.charCodeAt(i + 1) === quote && text.charCodeAt(i + 2) === quote))) { state = Scan.Code; i += quoteLength - 1; prev = DQUOTE; }
        continue;
      case Scan.Regex:
        if (c === BACKSLASH) { if (text.charCodeAt(i + 1) === NL) certain = false; escape(); }
        else if (inClass) { if (c === RBRACKET) inClass = false; }
        else if (c === LBRACKET) inClass = true;
        else if (c === SLASH) { state = Scan.Code; prev = RPAREN; }
        continue;
      case Scan.TemplateText:
        if (c === BACKSLASH) escape();
        else if (c === BACKTICK) { templates.pop(); state = Scan.Code; prev = DQUOTE; }
        else if (c === DOLLAR && text.charCodeAt(i + 1) === LBRACE) { state = Scan.Code; i++; prev = LBRACE; }
        continue;
      default:
    }
    // Plain code.
    if (c === SPACE || c === TAB || c === CR) continue;
    if (isIdent(c)) {
      if (wordEnd !== i - 1) wordStart = i;
      wordEnd = i;
      prev = c;
      continue;
    }
    if (language === 'python') {
      if (c === HASH) state = Scan.LineComment;
      else if (c === DQUOTE || c === SQUOTE) {
        quote = c;
        if (text.charCodeAt(i + 1) === c && text.charCodeAt(i + 2) === c) { state = Scan.LongString; quoteLength = 3; i += 2; } else state = Scan.String;
      } else prev = c;
      continue;
    }
    if (c === SLASH) {
      const next = text.charCodeAt(i + 1);
      if (next === SLASH) { state = Scan.LineComment; continue; }
      if (next === STAR) { state = Scan.BlockComment; i++; continue; }
      if (language === 'js') {
        const afterWord = isIdent(prev) && wordEnd - wordStart < 12 && REGEX_AFTER_WORDS.has(text.slice(wordStart, wordEnd + 1));
        if (prev === 0 || (prev < 128 && REGEX_AFTER[prev] === 1) || afterWord) { state = Scan.Regex; inClass = false; continue; }
      }
    } else if (c === DQUOTE || c === SQUOTE) { state = Scan.String; quote = c; continue; }
    else if (c === BACKTICK) {
      if (language === 'go') { state = Scan.LongString; quote = BACKTICK; quoteLength = 1; } else { templates.push(0); state = Scan.TemplateText; }
      continue;
    } else if (templates.length) {
      if (c === LBRACE) templates[templates.length - 1]++;
      else if (c === RBRACE) {
        if (templates[templates.length - 1] === 0) { state = Scan.TemplateText; continue; }
        templates[templates.length - 1]--;
      }
    }
    prev = c;
  }
  if (state !== Scan.Code && state !== Scan.LineComment) certain = false;
  if (templates.length) certain = false;
  return { inCode, certain };
}

const JS_CALLS: readonly string[] = ['describe', 'it', 'test'];

/** The title of `describe('…', …)`, `it('…', …)` or `test('…', …)` when the call is first on the line. */
export function jsTestTitle(line: string): string | null {
  let i = 0;
  while (line[i] === ' ' || line[i] === '\t') i++;
  const call = JS_CALLS.find(name => line.startsWith(name, i) && !isIdentChar(line[i + name.length]));
  if (!call) return null;
  i += call.length;
  // `.only`, `.skip`, `.todo`, `.concurrent`: plain words, no call in the chain.
  while (line[i] === '.') {
    let j = i + 1;
    while (isIdentChar(line[j])) j++;
    // `.each` takes a table, not a title.
    if (j === i + 1 || line.slice(i + 1, j) === 'each') return null;
    i = j;
  }
  if (line[i] !== '(') return null;
  i++;
  while (line[i] === ' ') i++;
  const quote = line[i];
  if (quote !== "'" && quote !== '"' && quote !== '`') return null;
  let title = '';
  for (i++; i < line.length; i++) {
    const c = line[i];
    if (c === quote) break;
    if (c === '\\') {
      const next = line[i + 1];
      // Only an escaped quote or backslash is read; any other escape is not a certain title.
      if (next !== "'" && next !== '"' && next !== '`' && next !== '\\') return null;
      title += next;
      i++;
    } else if (quote === '`' && c === '$' && line[i + 1] === '{') return null;
    else title += c;
  }
  if (line[i] !== quote) return null;
  i++;
  while (line[i] === ' ') i++;
  if (line[i] !== ',' && line[i] !== ')') return null;
  return title.trim() || null;
}

/** The name of `def test_*(` or `async def test_*(` on a line. */
export function pythonTestName(line: string): string | null {
  let i = 0;
  while (line[i] === ' ' || line[i] === '\t') i++;
  if (line.startsWith('async ', i)) { i += 6; while (line[i] === ' ') i++; }
  if (!line.startsWith('def ', i)) return null;
  i += 4;
  while (line[i] === ' ') i++;
  if (!line.startsWith('test_', i)) return null;
  let j = i;
  while (isIdentChar(line[j]) && line[j] !== '$') j++;
  return line[j] === '(' ? line.slice(i, j) : null;
}

/** The name of `func TestXxx(` at the start of a line. `Testify` (a lower-case letter next) is not a test. */
export function goTestName(line: string): string | null {
  if (!line.startsWith('func Test')) return null;
  const after = line[9];
  if (after !== undefined && after >= 'a' && after <= 'z') return null;
  let j = 5;
  while (isIdentChar(line[j]) && line[j] !== '$') j++;
  return line[j] === '(' ? line.slice(5, j) : null;
}

export interface ParsedTests {
  items: SpecItem[];
  /** False when the scanner could not follow the file: no title is listed. */
  certain: boolean;
}

/** The test titles of one test file, each with its line. */
export function parseTestTitles(content: string, file: string, language: TestLanguage): ParsedTests {
  const text = (content.charCodeAt(0) === 0xfeff ? content.slice(1) : content).replace(/\r\n?/g, '\n');
  const { inCode, certain } = scanCodeLines(text, language);
  if (!certain) return { items: [], certain: false };
  const title = language === 'js' ? jsTestTitle : language === 'python' ? pythonTestName : goTestName;
  const items: SpecItem[] = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length && items.length < TESTS_LIMITS.itemsPerFile; index++) {
    if (!inCode[index]) continue;
    const line = lines[index];
    if (line.length > 2_000) continue;
    const found = title(line);
    if (found) items.push({ id: `tests:${file}/L${index + 1}`, text: cut(found, TESTS_LIMITS.textChars), file, line: index + 1, kind: 'test-intent' });
  }
  return { items, certain: true };
}

const UNCERTAIN = 'the file could not be followed to its end (an unclosed string, or text the reader does not parse): no title listed';

/**
 * The test titles of the tracked test files. `tracked` is the caller's file list when it already
 * has one. Never throws for repository content. With no git repository nothing is tracked, and the
 * result is three empty lists.
 */
export async function readTestIntent(root: string, tracked?: TrackedFiles, ms: number = TESTS_LIMITS.ms): Promise<SourceRead> {
  const result: SourceRead = { paths: [], items: [], notRead: [] };
  const realRoot = await resolveRoot(root);
  if (realRoot === null) return result;
  const listing = tracked ?? await trackedFiles(realRoot);
  if (listing.state === 'not-a-repository') return result;
  if (listing.state === 'unavailable') {
    result.notRead.push({ file: '.', reason: 'the list of tracked files could not be read: test files not searched for titles' });
    return result;
  }
  const budget = new ReadBudget({ files: TESTS_LIMITS.files, bytes: TESTS_LIMITS.totalBytes, ms }, 'test files');
  const reader = new TrackedReader(realRoot, budget, TESTS_LIMITS.fileBytes);
  const byFile: Array<{ file: string; items: SpecItem[] }> = [];
  let otherLanguages = 0;
  let firstOther = '';
  let uncertain = 0;
  let firstUncertain = '';
  for (const file of listing.files) {
    if (!isTestFile(file)) continue;
    const language = testLanguage(file);
    if (!language) { if (!otherLanguages++) firstOther = file; continue; }
    const parsed = await reader.read(file, `tests:${language}`, text => parseTestTitles(text, file, language), p => itemsWeight(p.items));
    if (!parsed) continue;
    if (!parsed.certain) { if (!uncertain++) firstUncertain = file; continue; }
    if (parsed.items.length) byFile.push({ file, items: parsed.items });
  }
  const settled = await reader.settle(byFile);
  for (const { file, items } of settled.kept) {
    result.paths.push(file);
    result.items.push(...items);
  }
  if (uncertain) result.notRead.push({ file: firstUncertain, reason: uncertain > 1 ? `${UNCERTAIN} (${uncertain} files, this one first)` : UNCERTAIN });
  if (otherLanguages) result.notRead.push({ file: firstOther, reason: `test titles are read for TypeScript, JavaScript, Python and Go only: ${otherLanguages} test file(s) in other languages not read, this one first` });
  result.notRead.push(...settled.notRead);
  if (listing.partial) result.notRead.push({ file: '.', reason: 'git could not name every tracked file: some test files were not searched' });
  return result;
}

export const testsSource: SpecSource = {
  id: 'tests',
  async detect(root) {
    return (await readTestIntent(root)).paths;
  },
  async list(root) {
    return (await readTestIntent(root)).items;
  },
};
