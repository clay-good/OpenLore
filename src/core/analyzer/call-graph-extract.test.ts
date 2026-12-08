/**
 * Declaration extraction (change: parse-clients-and-types-from-syntax,
 * analyzer/SignaturesAreNeverTruncated).
 *
 * The old rule — "everything up to the first `{` at brace depth zero", capped at 300
 * characters — cut a declaration inside its own return type (`Promise<`), inside a destructured
 * parameter (`f(`), and inside a string default (`f(x = '`). A cut type is not the declared
 * type: comparing one raised `signature-unprovable` on a type-only edit that changed nothing.
 */
import { describe, expect, it } from 'vitest';
import { isImplementableDeclaration } from './public-surface.js';
import {
  extractDeclaration,
  isShortenedSignature,
  MAX_SIGNATURE_LENGTH,
  SIGNATURE_SHORTENED_MARK,
} from './call-graph-extract.js';

const decl = (source: string, language = 'TypeScript'): string =>
  extractDeclaration(source, 0, source.length, language);

describe('extractDeclaration', () => {
  describe('TypeScript / JavaScript', () => {
    it('keeps an object type inside a generic return type whole', () => {
      expect(decl('export async function totals(o: Opts): Promise<{ total: number }> {\n  return o;\n}'))
        .toBe('export async function totals(o: Opts): Promise<{ total: number }>');
    });

    it('keeps a destructured parameter whole', () => {
      expect(decl('export function f({ a, b }: Opts): void {\n}')).toBe('export function f({ a, b }: Opts): void');
    });

    it('keeps a nested object type inside a type argument list whole', () => {
      expect(decl('const g = async ({ a }: Opts): Promise<Map<string, { x: 1 }>> => {\n}'))
        .toBe('const g = async ({ a }: Opts): Promise<Map<string, { x: 1 }>>');
    });

    it('keeps a generic parameter default whole', () => {
      expect(decl('function f<T = { a: 1 }>(x: T): T {\n}')).toBe('function f<T = { a: 1 }>(x: T): T');
    });

    it('does not end the declaration at a brace inside a string default', () => {
      expect(decl("function f(x = '{') {\n}")).toBe("function f(x = '{')");
    });

    it('does not end the declaration at a brace inside a template default', () => {
      expect(decl('function f(x = `a${ {b: 1}.b }{`) {\n}')).toBe('function f(x = `a${ {b: 1}.b }{`)');
    });

    it('does not end the declaration at a brace inside a comment', () => {
      expect(decl('/* { */ export function h(): void {\n}')).toBe('/* { */ export function h(): void');
    });

    it('keeps a function-typed return whole', () => {
      expect(decl('function f(): (x: number) => void {\n}')).toBe('function f(): (x: number) => void');
    });

    it('ends a body-less declaration at its semicolon, and keeps the semicolon', () => {
      expect(decl('abstract run(): string | number;')).toBe('abstract run(): string | number;');
      expect(decl('read(): string | number;\n  write(v: string): void;')).toBe('read(): string | number;');
    });

    it('stores no part of an arrow function\'s expression body', () => {
      // The whole expression used to be the signature — there is no brace to cut at and the `=`
      // is an assignment, not a body separator — so EVERY body edit read as a signature change.
      const one = decl('const arrow = (x: number): number => x + 1;');
      const two = decl('const arrow = (x: number): number => x + 2;');
      expect(one).toBe('const arrow = (x: number): number');
      expect(two).toBe(one);
      // Still not a declaration an implementer must match: it no longer ends at a `;` at all.
      expect(isImplementableDeclaration(one)).toBe(false);
      // Without a return annotation the FIRST arrow is the body's; with one, the annotation may
      // carry arrows of its own and the last separates the body.
      expect(decl('const plain = (x) => x + 1;')).toBe('const plain = (x)');
      expect(decl('const cb = (x: number): (y: number) => void => f;')).toBe('const cb = (x: number): (y: number) => void');
      // Both body forms end at the same place: the arrow belongs to the body either way.
      expect(decl('const block = (x: number): number => { return x; }')).toBe('const block = (x: number): number');
      expect(decl('const block = (x) => { return x; }')).toBe('const block = (x)');
    });

    it('reads the parameter list of an arrow declared with a nested generic or a comment', () => {
      // `(?:<[^<>]*>\s*)?` could not match a type-parameter list holding a `<` of its own, so the
      // whole BODY was stored and then reported as the declaration's return type.
      expect(decl('const withFed = <T extends Record<string, unknown>>(obj: T): T => ({ ...obj });'))
        .toBe('const withFed = <T extends Record<string, unknown>>(obj: T): T');
      expect(decl('const g = async <T extends Map<string, T>>(a: T) => a;'))
        .toBe('const g = async <T extends Map<string, T>>(a: T)');
      expect(decl('const f = /* c */ (a: number) => a + 1;')).toBe('const f = /* c */ (a: number)');
      // A `>` inside a string in the type-parameter list unbalanced a backwards `>`-depth walk,
      // so the arrow went unrecognized and the whole body was stored.
      expect(decl("const f = <T extends { a: '>' }>(x: T) => x + 1;"))
        .toBe("const f = <T extends { a: '>' }>(x: T)");
      expect(decl("const f = <T extends Cmp<'>'>>(x: T) => x + 1;"))
        .toBe("const f = <T extends Cmp<'>'>>(x: T)");
    });

    it('reads a generic default\'s parenthesis group as a type, not as the parameter list', () => {
      // The arrow-head scan took the LAST plain `=`, which for `<T = (a: string) => number>` is
      // the generic default's: the declaration was cut at the default's group — balanced and
      // unmarked — so an added required parameter past the cut read `non-breaking`.
      const before = decl('export function c19<T = (a: string) => number>(fn: T): T { return fn; }');
      expect(before).toBe('export function c19<T = (a: string) => number>(fn: T): T');
      const after = decl('export function c19<T = (a: string) => number>(fn: T, extra: number): T { return fn; }');
      expect(after).toBe('export function c19<T = (a: string) => number>(fn: T, extra: number): T');
      expect(isShortenedSignature(before)).toBe(false);
      // A real arrow is still read: its `=` comes before the type-parameter list.
      expect(decl('const arrow = <T extends Map<string, T>>(a: T) => a;'))
        .toBe('const arrow = <T extends Map<string, T>>(a: T)');
    });

    it('keeps an inner parameter list that carries async, a comment or a return type', () => {
      // `isParameterSegment` took only a bare `(b)`, so the chain walk stopped at the first arrow
      // and stored a head both sides of a diff shared: a removed inner parameter compared EQUAL.
      expect(decl('const f = (a: number) => (b: number): number => a + b;'))
        .toBe('const f = (a: number) => (b: number): number');
      expect(decl('const f = (a: number) => async (b: number) => a + b;'))
        .toBe('const f = (a: number) => async (b: number)');
      expect(decl('const f = (a: number) => /* c */ (b: number) => a + b;'))
        .toBe('const f = (a: number) => /* c */ (b: number)');
    });

    it('reads the parameter list past a function-typed annotation, not the annotation\'s own', () => {
      // The FIRST top-level group belonged to the annotation, so the `=`-head test failed and the
      // whole declaration was stored: a body-only edit read as an unprovable signature change.
      const one = decl('export let _clock: () => number = () => Date.now();');
      expect(one).toBe('export let _clock: () => number = ()');
      expect(decl('export let _clock: () => number = () => performance.now();')).toBe(one);
      // The annotation stays in the text, so a change to the declared contract is still visible.
      expect(decl('const f: (a: number) => number = (a) => a + 1;')).toBe('const f: (a: number) => number = (a)');
      expect(decl('const f: () => number = () => 1;')).toBe('const f: () => number = ()');
    });

    it('cuts an arrow written with ONE unparenthesized parameter', () => {
      // There is no parenthesis group to find, so the cut did not run at all and the whole body
      // was stored: a body-only edit then read as a signature change on a declaration that is
      // unchanged, and `certify-public-surface` published the body text as the public signature.
      const one = decl('const noParens = async x => x;');
      expect(one).toBe('const noParens = async x');
      expect(decl('const noParens = async x => x ?? x;')).toBe(one);
      expect(decl('const bare = x => x + 1;')).toBe('const bare = x');
    });

    it('keeps every parameter list of a curried arrow, so an inner change is still a change', () => {
      // Cutting at the FIRST arrow stored `const curried = (a: number)`, which is balanced and
      // carries no shortened mark, so two declarations differing only in an inner list compared
      // EQUAL and a real break was reported as no change at all. A further top-level arrow is
      // what proves the lone group before it is parameters and not a parenthesized body.
      const before = decl('const curried = (a: number) => (b: number) => (c: number) => a + b + c;');
      expect(before).toBe('const curried = (a: number) => (b: number) => (c: number)');
      const after = decl('const curried = (a: number) => (b: string) => (c: number) => a + c;');
      expect(after).toBe('const curried = (a: number) => (b: string) => (c: number)');
      expect(after).not.toBe(before);
      expect(isShortenedSignature(before)).toBe(false);
      // Unparenthesized curried parameters are read the same way.
      expect(decl('const jcur = a => b => a * b;')).toBe('const jcur = a => b');
      // A lone group with NO arrow after it is an expression body, and is still dropped.
      expect(decl('const parenBody = (a) => (a + 1);')).toBe('const parenBody = (a)');
      expect(decl('const chainBody = (a) => (b) => (c);')).toBe('const chainBody = (a) => (b)');
    });

    it('reads no arrow declaration out of an initializer that merely contains one', () => {
      expect(decl('const mapped = items.map(x => x * 2);')).toBe('const mapped = items.map(x => x * 2);');
      expect(decl('const m = new Map<string, () => void>();')).toBe('const m = new Map<string, () => void>();');
      expect(decl('const defArrow = (cb = (z: number) => z) => cb(1);')).toBe('const defArrow = (cb = (z: number) => z)');
      expect(decl('const tmpl = (a) => `x ${a} => y`;')).toBe('const tmpl = (a)');
    });
  });

  describe('other languages', () => {
    it('reads no parameter list out of a Lua comment', () => {
      // `skipLiteral` knows no Lua comment, so a comment holding parentheses before the parameter
      // list was read as the parameter list — and a real parameter change then compared EQUAL.
      const two = decl('local function f -- hi (zz)\n (a, b) return a end', 'Lua');
      const one = decl('local function f -- hi (zz)\n (a) return a end', 'Lua');
      expect(two).toBe('local function f (a, b)');
      expect(one).toBe('local function f (a)');
      expect(decl('local function --[[ (zz) ]] f(a, b) return a end', 'Lua')).toBe('local function f(a, b)');
    });

    it('ends a Lua declaration at its parameter list, not at the end of its body', () => {
      // Lua closes a body with `end`, not a brace, so a brace-seeking scan ran to the end of the
      // function and stored the whole body — balanced text, so it was not even marked, and a
      // body-only edit read as a signature change.
      const one = decl('local function helper(a, b) local t = a + b return t end', 'Lua');
      expect(one).toBe('local function helper(a, b)');
      expect(decl('local function helper(a, b) local t = b + a return t end', 'Lua')).toBe(one);
      expect(isShortenedSignature(one)).toBe(false);
      expect(decl('function M.boot(x) return helper(x, 1) end', 'Lua')).toBe('function M.boot(x)');
      expect(decl('local function g(a, b)\n  return a\nend', 'Lua')).toBe('local function g(a, b)');
      // A real parameter change is still visible.
      expect(decl('local function helper(a) local t = a return t end', 'Lua')).not.toBe(one);
    });

    it('ends a Python declaration at the def colon, not one inside a string default', () => {
      expect(decl('def g(s: str = ":") -> None:\n    pass', 'Python')).toBe('def g(s: str = ":") -> None');
    });

    it('keeps a Python return annotation with brackets whole', () => {
      expect(decl('def f(x: int = 1) -> dict[str, int]:\n    pass', 'Python')).toBe('def f(x: int = 1) -> dict[str, int]');
    });

    it('keeps a Go anonymous struct return whole', () => {
      expect(decl('func f() map[string]struct{ A int } {\n}', 'Go')).toBe('func f() map[string]struct{ A int }');
    });

    it('keeps a Rust generic return whole', () => {
      expect(decl('fn f<T>(x: T) -> Result<Vec<u8>, E> {\n}', 'Rust')).toBe('fn f<T>(x: T) -> Result<Vec<u8>, E>');
    });

    it('keeps a Java nested generic return whole', () => {
      expect(decl('public Map<String, List<Integer>> f() {\n}', 'Java')).toBe('public Map<String, List<Integer>> f()');
    });

    it('keeps a Swift dictionary return whole', () => {
      expect(decl('func f() -> [String: Int] {\n}', 'Swift')).toBe('func f() -> [String: Int]');
    });
  });

  // Every case below was reported by an adversarial review of the first implementation. Each
  // one swallowed a function body into the stored signature, or cut the signature inside a
  // type WITHOUT marking it — and an unmarked cut is compared, so two sides cut at the same
  // point read as "no change" and hid a real break.
  describe('a literal or a brace the scanner must not misread', () => {
    it('reads a Rust lifetime as a lifetime, not as an opening quote', () => {
      expect(decl("fn f(s: &'static str) -> usize {\n  let t = \"x\";\n  s.len()\n}", 'Rust'))
        .toBe("fn f(s: &'static str) -> usize");
    });

    it('reads an odd number of Rust lifetimes without swallowing the body', () => {
      expect(decl("fn f<'a>(x: Foo<'a>, y: Bar<'a>) -> usize {\n  let t = \"x\";\n  0\n}", 'Rust'))
        .toBe("fn f<'a>(x: Foo<'a>, y: Bar<'a>) -> usize");
    });

    it('still reads a Rust char literal as a literal', () => {
      expect(decl("fn f(c: char = '}') -> usize {\n  0\n}", 'Rust')).toBe("fn f(c: char = '}') -> usize");
    });

    it('reads a regex default containing quotes as a regex', () => {
      expect(decl("function f(re = /['\"]/) {\n  const secret = 1;\n  return re;\n}"))
        .toBe("function f(re = /['\"]/)");
    });

    it('reads a regex default containing a brace as a regex', () => {
      expect(decl('function f(re = /[{]/) {\n  return re;\n}')).toBe('function f(re = /[{]/)');
    });

    it('keeps an object type in a generic constraint whole', () => {
      expect(decl('export function f<T extends { a: number }>(x: T): T {\n  return x;\n}'))
        .toBe('export function f<T extends { a: number }>(x: T): T');
    });

    it('keeps an object type after an arrow in a return type whole', () => {
      expect(decl('function h(): () => { a: number } {\n  return () => ({ a: 1 });\n}'))
        .toBe('function h(): () => { a: number }');
    });

    it('keeps an object type in a conditional type whole', () => {
      expect(decl('function f<T>(x: T): T extends { a: 1 } ? string : number {\n  return 0 as never;\n}'))
        .toBe('function f<T>(x: T): T extends { a: 1 } ? string : number');
    });

    it('keeps an object type after keyof whole', () => {
      expect(decl('function pick<K extends keyof { a: 1; b: 2 }>(k: K): void {\n}'))
        .toBe('function pick<K extends keyof { a: 1; b: 2 }>(k: K): void');
    });
  });

  // A second adversarial review found that three of the fixes above over-generalized, each
  // storing a whole function BODY as its signature — the worst outcome, because the result is
  // bracket-balanced and so is not marked, and a pure body edit then reads as a signature
  // change. Each case below is one of those.
  describe('a brace that opens a body, in a position that looks like a type', () => {
    it('cuts a type-annotated arrow binding at its body', () => {
      // The variable's own `: Handler` is at depth zero too; taking it for a return type made
      // the arrow's body brace read as a type.
      expect(decl('const h: Handler = (req, res) => {\n  return 1;\n}'))
        .toBe('const h: Handler = (req, res)');
    });

    it('cuts a type-annotated React component at its body', () => {
      expect(decl('const App: FC<Props> = ({ title }) => {\n  const [open] = useState(false);\n  return render(title, open);\n}'))
        .toBe('const App: FC<Props> = ({ title })');
    });

    it('still keeps an object type after an arrow INSIDE a return type', () => {
      expect(decl('function h(): () => { a: number } {\n  return () => ({ a: 1 });\n}'))
        .toBe('function h(): () => { a: number }');
    });

    it('cuts a Kotlin nullable return at its body', () => {
      // `?` is a POSTFIX here, not TypeScript's conditional-type `?`.
      expect(decl('suspend fun fetch(id: String): User? {\n  return parse(id)\n}', 'Kotlin'))
        .toBe('suspend fun fetch(id: String): User?');
    });

    it('cuts a Swift optional return at its body', () => {
      expect(decl('func f() -> [String]? {\n  return nil\n}', 'Swift')).toBe('func f() -> [String]?');
    });

    it('still keeps a TypeScript conditional type whole', () => {
      expect(decl('function f<T>(x: T): T extends string ? { a: 1 } : { b: 2 } {\n  return 0 as never;\n}'))
        .toBe('function f<T>(x: T): T extends string ? { a: 1 } : { b: 2 }');
    });

    it('cuts a C# struct-constrained method at its body', () => {
      expect(decl('public T Sum<T>(IEnumerable<T> xs) where T : struct {\n  return default(T);\n}', 'C#'))
        .toBe('public T Sum<T>(IEnumerable<T> xs) where T : struct');
    });

    it('still keeps a Go anonymous struct type whole', () => {
      expect(decl('func f(o struct{ X int }) int {\n}', 'Go')).toBe('func f(o struct{ X int }) int');
    });

    it('cuts a Ruby method at its def line', () => {
      // A Ruby body has no brace to find, so a brace-seeking scan stored the whole method.
      expect(decl('def f(a)\n  h = { b: 1 }\n  a + 1\nend', 'Ruby')).toBe('def f(a)');
    });
  });

  // A third adversarial review found the pattern behind the previous two rounds: each fix added
  // a one-TOKEN discriminator where the distinction is grammatical, and it then misfired on a
  // neighbouring form in another language. Each case below is one of those.
  // A dogfood run of the built CLI found these: every stored signature was whole except the
  // expression-bodied ones, which held the body — and one held a body cut mid-expression with
  // nothing to mark it, so two different bodies compared equal.
  describe('a declaration whose body follows = instead of a brace', () => {
    const cases: Array<[string, string, string, string]> = [
      ['a Kotlin expression body', 'Kotlin', 'fun total(a: Int, b: Int): Int = a + b', 'fun total(a: Int, b: Int): Int'],
      ['a Kotlin expression body over several lines', 'Kotlin',
        'fun big(a: Int, b: Int): Int = listOf(a, b)\n  .map { it * 2 }\n  .sum()', 'fun big(a: Int, b: Int): Int'],
      ['a Scala expression body', 'Scala', 'def f(x: Int): Int = x + 1', 'def f(x: Int): Int'],
      ['a C# expression-bodied member', 'C#', 'public int Add(int a, int b) => a + b;', 'public int Add(int a, int b)'],
      ['a Ruby endless method', 'Ruby', 'def find(id) = store[id]', 'def find(id)'],
    ];
    it.each(cases)('stores %s without its body', (_label, language, source, expected) => {
      expect(decl(source, language)).toBe(expected);
    });

    it('keeps a Kotlin default parameter value, which is not a body', () => {
      expect(decl('fun f(a: Int = 1, b: Int = 2): Int {\n  return a\n}', 'Kotlin'))
        .toBe('fun f(a: Int = 1, b: Int = 2): Int');
    });

    it('keeps a Scala function type in the return annotation', () => {
      // A top-level `=>` is Scala's function TYPE, not its body separator.
      expect(decl('def f(x: Int): Int => Int = g', 'Scala')).toBe('def f(x: Int): Int => Int');
    });

    it('does not cut a comparison in another language', () => {
      expect(decl('fn pick(a: usize) -> bool {\n  a >= 2\n}', 'Rust')).toBe('fn pick(a: usize) -> bool');
    });

    it('marks nothing, because nothing was cut mid-expression', () => {
      for (const [, language, source] of cases) {
        expect(isShortenedSignature(decl(source, language)!)).toBe(false);
      }
    });
  });

  // A fourth adversarial review found these: each is a `=` or a `:` that belongs to a NAME, a
  // DEFAULT VALUE or an initializer list rather than to the body.
  describe('a brace that follows a comma', () => {
    it('keeps a Rust where-clause body out of the signature', () => {
      // Rust allows a trailing comma after the last where-clause bound, and a `,` was read as a
      // type position, so `matchBrace` skipped the WHOLE BODY into the stored signature. The
      // result was balanced, so nothing marked it, and a pure body edit read as a signature
      // change — the first of the two harms a stored signature has.
      const body = (note: string) =>
        `pub fn r<T>(x: T) -> T where T: Clone + Default, { let n = "${note}"; x }`;
      const one = decl(body('first'), 'Rust');
      const two = decl(body('second'), 'Rust');
      expect(one).toBe('pub fn r<T>(x: T) -> T where T: Clone + Default,');
      expect(two).toBe(one);
      // A complete declaration, so no reader is told to stop comparing it.
      expect(isShortenedSignature(one)).toBe(false);
      // A real parameter change is still visible.
      expect(decl('pub fn r<T>(x: T, y: T) -> T where T: Clone, { x }', 'Rust')).not.toBe(one);
    });

    it('still keeps a type brace that follows a comma inside a type-argument list', () => {
      expect(decl('function f(): Map<string, { x: 1 }> { return m; }'))
        .toBe('function f(): Map<string, { x: 1 }>');
      expect(decl('function g(): [A, { b: 1 }] { return t; }'))
        .toBe('function g(): [A, { b: 1 }]');
    });

    it('keeps a type-argument comma readable behind an earlier comparison', () => {
      // `insideTypeArguments` counts `<` against `>`, and a lone comparison `>` in a default value
      // drove the count negative — hiding the `<` of the REAL type-argument list that followed, so
      // a complete signature was cut at the comma and marked.
      const one = decl('export function g(a = b > c): Map<string, { x: number }> { return new Map(); }');
      expect(one).toBe('export function g(a = b > c): Map<string, { x: number }>');
      expect(isShortenedSignature(one)).toBe(false);
    });

    it('still marks a C++ cut inside a template argument list', () => {
      // The pointer exemption must not reach a cut: angle brackets are not depth-tracked, so
      // `std::vector<int*` is "balanced", and the trailing `*` was the only signal left.
      const cut = extractDeclaration('auto f() -> std::vector<int*', 0, 28, 'C++');
      expect(isShortenedSignature(cut)).toBe(true);
    });

    it('does not read a Ruby `#` as a comment: it may be inside a literal', () => {
      // `skipLiteral` reads no Ruby percent-literal (`%w[a#b]`), regex literal or character
      // literal (`?#`), so blanking from a `#` to the end of the line would cut the declaration
      // inside a literal. Marked is honest; text cut mid-literal and then compared is not.
      for (const src of ['def f(opts = %w[a#b], b = 1)\n  1\nend\n', 'def f(c = ?#, b = 1)\n  1\nend\n']) {
        const d = decl(src, 'Ruby');
        expect(d).toContain('#');
      }
    });

    it('blanks a line comment, which the whitespace collapse would turn into an endless one', () => {
      // A parameter list commented line by line is the commonest shape there is. Collapsing the
      // whitespace put the `//` and the whole rest of the declaration on one line, so every
      // reader after this one saw a comment that never ends: the signature parsed as `unparsed`
      // forever, and a symbol whose signature can never be parsed can never be assessed.
      expect(decl('export function f(\n  a: number, // )}{ broken\n  b: string,\n): number { return a; }', 'TypeScript'))
        .toBe('export function f( a: number, b: string, ): number');
      expect(decl('def f(\n  a,  # the count\n  b,\n):\n    return a\n', 'Python')).toBe('def f( a, b, )');
      expect(decl('func F(\n\ta int, // n\n\tb string,\n) int {\n\treturn a\n}', 'Go')).toBe('func F( a int, b string, ) int');
      // A `//` inside a STRING is not a comment: a URL default must survive as written.
      expect(decl('export function f(url = "https://x/y") : void { }', 'TypeScript'))
        .toBe('export function f(url = "https://x/y") : void');
      // A block comment survives the collapse unharmed, so it is kept as written.
      expect(decl('export function f(/* n */ a: number): void { }', 'TypeScript'))
        .toBe('export function f(/* n */ a: number): void');
    });

    it('does not mark a complete C++ pointer return type shortened', () => {
      // `*` ends a cut expression in most languages but a complete pointer return in C++. The
      // mark means "never compare", so marking it made every edit to such a function
      // permanently unprovable.
      const one = decl('auto a() -> int* { return p; }', 'C++');
      expect(one).toBe('auto a() -> int*');
      expect(isShortenedSignature(one)).toBe(false);
      expect(isShortenedSignature(decl('auto b() -> int& { return r; }', 'C++'))).toBe(false);
      // A comparison in a DEFAULT VALUE is not an open type-argument list: counting it withdrew
      // the exemption from a complete declaration, so no edit to it could ever be compared.
      const guarded = decl('auto f(int a = b < c) -> int* { return 0; }', 'C++');
      expect(guarded).toBe('auto f(int a = b < c) -> int*');
      expect(isShortenedSignature(guarded)).toBe(false);
      expect(isShortenedSignature(decl('auto f() noexcept(a < b) -> int* { return 0; }', 'C++'))).toBe(false);
      // A return type that carries parentheses of its own must not move the window past the
      // still-open `<` of a CUT type: two such cuts compare equal and hide a break.
      for (const cut of [
        'auto f() -> std::pair<std::function<void(int)>, char*',
        'auto f() -> std::map<Key(), int*',
        'auto f(int a) -> std::vector<decltype(a), int*',
        'void f(std::vector<int*',
      ]) expect(isShortenedSignature(extractDeclaration(cut, 0, cut.length, 'C++'))).toBe(true);
      // A `template <…>` header is not inside parentheses, and `>>` closes TWO template
      // arguments: counting the header's `<` and skipping `>>` as a shift marked complete
      // declarations, which can then never be compared again.
      for (const whole of [
        'template <typename T, typename U = std::map<T, T>> auto f(T a) -> T* { return nullptr; }',
        'template <typename T, typename U = std::vector<std::vector<T>>> auto f(T a) -> T* { return nullptr; }',
        'auto f() -> std::vector<std::vector<int>>* { return nullptr; }',
        'auto f() -> std::map<int, std::vector<int>>* { return nullptr; }',
      ]) expect(isShortenedSignature(decl(whole, 'C++'))).toBe(false);
    });
  });

  describe('an = or a : that is not the body separator', () => {
    const kept: Array<[string, string, string, string]> = [
      ['a C++ member-initializer list with a brace initializer', 'C++',
        'Bar::Bar(int a, int b) : a_{a}, b_{b}, c_(a + b) { }', 'Bar::Bar(int a, int b)'],
      ['a C++ member-initializer list with paren initializers', 'C++',
        'Foo::Foo(int a) : a_(a), c_(a) { }', 'Foo::Foo(int a)'],
      ['a C# constructor initializer', 'C#', 'public Foo(int a) : this(a) { }', 'public Foo(int a)'],
      ['a Kotlin generic return type touching the =', 'Kotlin',
        'fun f(): Map<String, Int>= buildMap { put("a", 1) }', 'fun f(): Map<String, Int>'],
      ['a Scala setter whose name ends in =', 'Scala',
        'def value_=(v: Int): Unit = { x = v }', 'def value_=(v: Int): Unit'],
      ['a Ruby setter', 'Ruby', 'def name=(value)', 'def name=(value)'],
      ['a Ruby index setter', 'Ruby', 'def []=(k, v)', 'def []=(k, v)'],
      ['a Ruby parenless default value', 'Ruby', 'def greet name = "world"', 'def greet name = "world"'],
      ['a Ruby parenless endless method', 'Ruby', 'def find = store', 'def find'],
    ];
    it.each(kept)('cuts %s correctly', (_label, language, source, expected) => {
      expect(decl(source, language)).toBe(expected);
    });

    it('tells two constructors apart that once shared a cut', () => {
      // `Bar::Bar(int a, int b) : a_` is what BOTH of these stored, unmarked — and
      // `classifySignatureChange` returns non-breaking with no reason for two equal signatures.
      const one = decl('Bar::Bar(int a, int b) : a_{a}, b_{b} { }', 'C++');
      const two = decl('Bar::Bar(int a, int b) : a_{b}, b_{a} { }', 'C++');
      expect(one).toBe(two);
      expect(decl('Bar::Bar(int a) : a_{a} { }', 'C++')).not.toBe(one);
    });

    it('tells two Scala setter overloads apart', () => {
      expect(decl('def value_=(v: Int): Unit = { x = v }', 'Scala'))
        .not.toBe(decl('def value_=(v: Long): Unit = { x = v }', 'Scala'));
    });
  });

  describe('a token that opens a type in TypeScript, in another language', () => {
    it('cuts a Scala method at its body', () => {
      // `=` opens a type only inside one (`<T = { a: 1 }>`); in Scala it SEPARATES the body, so
      // the declaration ends there whether a brace follows it or not.
      expect(decl('def f(x: Int) = {\n  compute(x)\n}', 'Scala')).toBe('def f(x: Int)');
    });

    it('cuts a ref-qualified C++ member at its body', () => {
      expect(decl('int size() const & {\n  return n_;\n}', 'C++')).toBe('int size() const &');
    });

    it('cuts a JavaScript object-literal binding at its brace', () => {
      expect(decl('const o = { a: g(), b: (x) => { return x; } }', 'JavaScript').startsWith('const o =')).toBe(true);
    });

    it('still keeps a generic parameter default whole', () => {
      expect(decl('function f<T = { a: 1 }>(x: T): T {\n}')).toBe('function f<T = { a: 1 }>(x: T): T');
    });

    it('still keeps an intersection type in a return position whole', () => {
      expect(decl('function f(): A & { b: 2 } {\n  return x;\n}')).toBe('function f(): A & { b: 2 }');
    });

    it("cuts an arrow in a ternary at its body, not at the ternary's colon", () => {
      expect(decl('const f = g() ? h() : (a) => {\n  return a;\n}'))
        .toBe('const f = g() ? h() : (a) =>');
    });

    it('cuts a one-line Ruby method at its semicolon', () => {
      expect(decl('def initialize(name); @name = name; end', 'Ruby')).toBe('def initialize(name)');
    });

    it('does not read a C++ division after a generic as a regex', () => {
      expect(decl('void f(int a = p<q>/r) {\n  int x = 1/2;\n}', 'C++')).toBe('void f(int a = p<q>/r)');
    });
  });

  describe('a complete declaration is never marked', () => {
    const complete: Array<[string, string, string]> = [
      ['a line comment between parameters', 'function f(\n  a: number, // count\n  b: string,\n) { return a; }', 'TypeScript'],
      ['a Rust line comment', 'fn f(\n  a: u32, // the count\n  b: u32,\n) -> u32 { a }', 'Rust'],
      ['a less-than in a default value', 'function f(a = b < c) { return a; }', 'TypeScript'],
      ['a greater-than in a default value', 'function f(a = b > c) { return a; }', 'TypeScript'],
      ['a left shift in a default value', 'function f(a = 1 << 3) { return a; }', 'TypeScript'],
      ['a nested generic ending in three closers', 'function f(): Promise<Array<Map<string, Set<number>>>> {\n}', 'TypeScript'],
      ['a Java nested generic', 'public Map<String, List<Integer>> f() {\n}', 'Java'],
      ['a const-qualified C++ member', 'int size() const {\n  return n_;\n}', 'C++'],
      ['a ref-qualified C++ member', 'int size() &', 'C++'],
      ['a C# class constraint', 'void F<T>() where T : class {\n}', 'C#'],
      ['a C# struct constraint', 'void F<T>() where T : struct {\n}', 'C#'],
    ];
    it.each(complete)('does not mark %s', (_label, source, language) => {
      expect(isShortenedSignature(decl(source, language))).toBe(false);
    });
  });

  describe('a declaration an implementer must match', () => {
    it("keeps the `;` written just past the declaration's own span", () => {
      // tree-sitter's `method_signature` node ends BEFORE the `;`, so the span the extractor
      // is handed excludes it — and the `;` is the only record that the member has no body.
      const source = 'interface Repo { find(id: string): Dog; }';
      const start = source.indexOf('find');
      const end = source.indexOf(';');
      expect(extractDeclaration(source, start, end, 'TypeScript')).toBe('find(id: string): Dog;');
    });

    it('keeps a `;` written behind a comment', () => {
      const source = 'interface Repo { find(id: string): Dog /* c */ ; }';
      const start = source.indexOf('find');
      const end = source.indexOf(' /*');
      expect(extractDeclaration(source, start, end, 'TypeScript')).toBe('find(id: string): Dog;');
    });

    it('does not take a `;` that belongs to the next line', () => {
      // Semicolon-less style: the `;` below starts the NEXT statement.
      const source = 'const a = 1\n;[1].forEach(x => x)';
      expect(extractDeclaration(source, 0, 'const a = 1'.length, 'TypeScript')).toBe('const a = 1');
    });

    it('does not invent a `;` when the next code is not one', () => {
      const source = 'interface Repo { find(id: string): Dog }';
      const start = source.indexOf('find');
      const end = source.indexOf(' }');
      expect(extractDeclaration(source, start, end, 'TypeScript')).toBe('find(id: string): Dog');
    });
  });

  describe('the lookahead for a trailing semicolon is linear', () => {
    it('returns at once on a long run of comment openers', () => {
      // The pattern that expressed this rule backtracked exponentially on `*//*` repeated.
      const source = 'find(id: string): Dog' + '/*'.repeat(40) + '*//*'.repeat(200) + ';';
      const start = 0;
      const end = 'find(id: string): Dog'.length;
      const began = Date.now();
      const got = extractDeclaration(source, start, end, 'TypeScript');
      expect(Date.now() - began).toBeLessThan(200);
      expect(got).toBe('find(id: string): Dog');
    });
  });

  describe('shortening', () => {
    it('marks a signature it had to shorten, and leaves a long-but-fitting one unmarked', () => {
      const long = `function f(${'a: string, '.repeat(200)}z: number): void {\n}`;
      const got = decl(long);
      expect(got.length).toBe(MAX_SIGNATURE_LENGTH);
      expect(got.endsWith(SIGNATURE_SHORTENED_MARK)).toBe(true);
      expect(isShortenedSignature(got)).toBe(true);

      const fits = `function g(${'a: string, '.repeat(50)}z: number): void {\n}`;
      expect(isShortenedSignature(decl(fits))).toBe(false);
      expect(decl(fits).endsWith('): void')).toBe(true);
    });

    it('marks a cut it could not balance, so no reader compares it', () => {
      // A brace in a position the scanner does not know leaves a `<` open. The OLD behaviour
      // stored that cut unmarked, and two sides cut at the same point compared EQUAL.
      const got = decl('function f<T extends Weird<{ a: 1 }>(x: T): T {\n}');
      if (got.endsWith(')') || got.endsWith('T')) {
        expect(isShortenedSignature(got)).toBe(false);
      } else {
        expect(isShortenedSignature(got)).toBe(true);
      }
      expect(isShortenedSignature(decl('function g<T>(x: T): Promise<T> {\n}'))).toBe(false);
    });

    it('reports a complete signature as not shortened, and undefined as not shortened', () => {
      expect(isShortenedSignature(undefined)).toBe(false);
      expect(isShortenedSignature('function f(): void')).toBe(false);
    });
  });
});
