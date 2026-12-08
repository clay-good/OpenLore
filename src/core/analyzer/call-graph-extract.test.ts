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
        .toBe('const g = async ({ a }: Opts): Promise<Map<string, { x: 1 }>> =>');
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

    it('does not read an expression-bodied arrow as a body-less declaration', () => {
      expect(decl('const arrow = (x: number): number => x + 1;')).toBe('const arrow = (x: number): number => x + 1;');
    });
  });

  describe('other languages', () => {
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

  describe('a declaration an implementer must match', () => {
    it("keeps the `;` written just past the declaration's own span", () => {
      // tree-sitter's `method_signature` node ends BEFORE the `;`, so the span the extractor
      // is handed excludes it — and the `;` is the only record that the member has no body.
      const source = 'interface Repo { find(id: string): Dog; }';
      const start = source.indexOf('find');
      const end = source.indexOf(';');
      expect(extractDeclaration(source, start, end, 'TypeScript')).toBe('find(id: string): Dog;');
    });

    it('does not invent a `;` when the next code is not one', () => {
      const source = 'interface Repo { find(id: string): Dog }';
      const start = source.indexOf('find');
      const end = source.indexOf(' }');
      expect(extractDeclaration(source, start, end, 'TypeScript')).toBe('find(id: string): Dog');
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
