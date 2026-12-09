import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import {
  BREAKING_SURFACE_RULE_CODES,
  suggestedBump,
  parseSignature,
  compareTypes,
  classifySignatureChange,
  isImplementableDeclaration,
  overallClass,
  signatureClassifiable,
  type SurfaceChange,
} from './public-surface.js';

describe('parseSignature', () => {
  it('parses a typed TS signature into params + return type', () => {
    const p = parseSignature('export function foo(a: number, b?: string): boolean', 'TypeScript');
    expect(p.confidence).toBe('typed');
    expect(p.returnType).toBe('boolean');
    expect(p.params).toEqual([
      { name: 'a', optional: false, rest: false, type: 'number' },
      { name: 'b', optional: true, rest: false, type: 'string' },
    ]);
  });

  it('treats a default value and a rest param as optional', () => {
    const p = parseSignature('function f(a: number = 1, ...rest: string[]): void', 'TypeScript');
    expect(p.params[0].optional).toBe(true);
    expect(p.params[1]).toMatchObject({ name: 'rest', optional: true, rest: true });
  });

  it('respects nested generics/objects when splitting params', () => {
    const p = parseSignature('function g(a: Map<string, number>, b: { x: number; y: number }): void', 'TypeScript');
    expect(p.params.map((x) => x.name)).toEqual(['a', 'b']);
    expect(p.params[0].type).toBe('Map<string, number>');
  });

  it('does NOT mistake a function-type param for an optional/defaulted one (=> is not a default)', () => {
    const p = parseSignature('function f(cb: (x: number) => void): void', 'TypeScript');
    expect(p.params).toEqual([{ name: 'cb', optional: false, rest: false, type: '(x: number) => void' }]);
    expect(p.returnType).toBe('void');
  });

  it('preserves a function-typed return value (interior => not stripped)', () => {
    const p = parseSignature('function f(): (x: number) => void', 'TypeScript');
    expect(p.returnType).toBe('(x: number) => void');
  });

  it('still strips a trailing arrow on an arrow-function declaration', () => {
    const p = parseSignature('const f = (a: number): void =>', 'TypeScript');
    expect(p.returnType).toBe('void');
    expect(p.params).toEqual([{ name: 'a', optional: false, rest: false, type: 'number' }]);
  });

  it('parses a Python signature with -> return', () => {
    const p = parseSignature('def foo(a: int, b: str) -> bool', 'Python');
    expect(p.returnType).toBe('bool');
    expect(p.params.map((x) => x.name)).toEqual(['a', 'b']);
  });

  it('marks an untyped signature untyped', () => {
    const p = parseSignature('function h(a, b)', 'JavaScript');
    expect(p.confidence).toBe('untyped');
  });

  it('marks a signature with no locatable param list unparsed', () => {
    expect(parseSignature('export const X = 42', 'TypeScript').confidence).toBe('unparsed');
  });
});

describe('compareTypes (union-membership subset)', () => {
  it('detects narrowing (member dropped)', () => {
    expect(compareTypes('string | number', 'string')).toBe('narrowed');
  });
  it('detects widening (member added)', () => {
    expect(compareTypes('string', 'string | number')).toBe('widened');
  });
  it('treats reordered unions as same', () => {
    expect(compareTypes('a | b', 'b | a')).toBe('same');
  });
  it('reports incomparable when neither contains the other', () => {
    expect(compareTypes('string', 'number')).toBe('incomparable');
  });
});

describe('classifySignatureChange', () => {
  const TS = 'TypeScript';
  it('added required parameter → breaking', () => {
    const r = classifySignatureChange('function f(a: number): void', 'function f(a: number, b: string): void', TS);
    expect(r.class).toBe('breaking');
    expect(r.reasons.join(' ')).toMatch(/required parameter \d+ \("b"\) was added/);
  });

  // A `<` that is a COMPARISON in a default value was counted as a type-argument opener, so the
  // depth never returned to zero and every later comma was swallowed: both sides collapsed to one
  // parameter and compared EQUAL — `non-breaking`, bump `patch`, on a removed required parameter.
  it('reads a comparison in a default value, not a type-argument list', () => {
    const removed = classifySignatureChange(
      'export function clamp(a: number = lo < hi ? 1 : 2, b: string, c: number): void',
      'export function clamp(a: number = lo < hi ? 1 : 2): void', TS);
    expect(removed.class).toBe('breaking');
    expect(removed.ruleCodes).toContain('param-removed');
    const added = classifySignatureChange(
      'export function clamp(a = lo < hi): void',
      'export function clamp(a = lo < hi, b: string): void', TS);
    expect(added.class).toBe('breaking');
    expect(added.ruleCodes).toContain('param-required-added');
    // A real type-argument list still splits, `>>` included.
    const typed = classifySignatureChange(
      'export function ok(a: Map<string, Array<number>>, b: string): void',
      'export function ok(a: Map<string, Array<number>>): void', TS);
    expect(typed.ruleCodes).toContain('param-removed');
  });

  // `->` introduces a return type in Python, and only at the start of the tail. Searching the
  // whole tail for it in every language handed a TypeScript return type that merely CONTAINED
  // `->` to the Python rule, which cut it at the first `{` or `;`: two different return types
  // collapsed to the same fragment and compared equal.
  // `anglesReconciled` was "the count is zero at the end", which a stray `>` satisfies by
  // cancelling a stray `<`. The comma between them had already been swallowed, so both sides
  // collapsed to one parameter, the split declared itself PROVEN, and a removed required
  // parameter read `non-breaking` with a green `patch`.
  it('does not call a split proven when one stray angle cancelled another', () => {
    // A type-argument list never holds a plain `=`, so a `=` between a `<` and a candidate `>`
    // proves the `<` was a comparison. Judging the `>` by what FOLLOWS it alone let `>=`, `>>`,
    // `>(` and `>.` close a list that was never open, which made a swallowed comma look
    // accounted for: a removed required parameter read `non-breaking` with a green `patch`.
    for (const tail of ['p>q', 'j>=0', 'j>>1', 'j>(k)', 'j>.x']) {
      const r = classifySignatureChange(
        `export function f(a = x<y, b: string, c = ${tail})`,
        `export function f(a = x<y, c = ${tail})`, TS);
      expect(r.class).toBe('potentially-breaking');
      expect(r.ruleCodes).toContain('signature-unprovable');
    }
  });

  // A `>` can only close a type-argument list when what follows it can follow one. Every real
  // shape must still split, and a `<` after an annotation's colon begins a type-parameter list.
  it('still splits every real type-argument list, and a generic function-type parameter', () => {
    for (const [before, after] of [
      ['export function ok(a: Map<string, Array<number>>, b: string): void', 'export function ok(a: Map<string, Array<number>>): void'],
      ['export function ok(a: Array<number>[], b: string): void', 'export function ok(a: Array<number>[]): void'],
      ['export function ok(a: Foo<Bar> & Baz, b: string): void', 'export function ok(a: Foo<Bar> & Baz): void'],
      ['export function ok(a: Foo<Bar> extends Baz ? X : Y, b: string): void', 'export function ok(a: Foo<Bar> extends Baz ? X : Y): void'],
      // `cb: <T, U>(x: T) => void` — after a colon a `<` cannot be a comparison, so its comma is
      // not a parameter separator. Read as one, `cb` and `U>(x: T) => void` were two parameters.
      ['export function h(cb: <T, U>(x: T) => void, b: string): void', 'export function h(cb: <T, U>(x: T) => void): void'],
      // A real list followed by `=`, `(`, `[` or `.` still closes: the `=` test is about what
      // sits INSIDE the list, so a default value after it changes nothing.
      ['export function ok(a: Partial<Foo> = {}, b: string): void', 'export function ok(a: Partial<Foo> = {}): void'],
      ['export function ok(a = new Map<string, number>(), b: string): void', 'export function ok(a = new Map<string, number>()): void'],
      ['export function ok(a: A<B>["k"], b: string): void', 'export function ok(a: A<B>["k"]): void'],
      ['export function ok(a: new () => Foo<Bar>, b: string): void', 'export function ok(a: new () => Foo<Bar>): void'],
      ['export function ok(a: typeof Bar<Baz>, b: string): void', 'export function ok(a: typeof Bar<Baz>): void'],
    ]) {
      expect(classifySignatureChange(before, after, TS).ruleCodes).toContain('param-removed');
    }
  });

  // `>>` closes two type-PARAMETER lists. Consumed as a shift, the `(` was never reached at angle
  // zero, so the whole declaration parsed as `unparsed` — a withheld verdict on a readable
  // parameter list. This repository's own `fitPayloadToBudget<T extends Record<…>>` was one.
  it('reads a parameter list behind a generic constraint that is itself generic', () => {
    for (const sig of [
      'export function f<T extends Array<string>>(x: T, y: number): void',
      'export function keyOf<T extends Record<string, unknown>>(o: T, k: keyof T): void',
      'export function fitPayloadToBudget<T extends Record<string, unknown>>(payload: T, budget: number): T',
    ]) {
      expect(parseSignature(sig, TS).params.map(p => p.name)).toHaveLength(2);
    }
    const r = classifySignatureChange(
      'export function f<T extends Array<string>>(x: T, y: number): void',
      'export function f<T extends Array<string>>(x: T): void', TS);
    expect(r.ruleCodes).toContain('param-removed');
  });

  it('does not read a TypeScript return type with the Python arrow rule', () => {
    const tpl = classifySignatureChange(
      'export function f(a: number): `x->${string}`',
      'export function f(a: number): `x->${string}` | null', TS);
    expect(tpl.class).toBe('breaking');
    expect(tpl.ruleCodes).toContain('return-type-widened');
    const lit = classifySignatureChange(
      "export function edge(a: string): 'a->b'",
      "export function edge(a: string): 'x->b'", TS);
    expect(lit.class).not.toBe('non-breaking');
    // Python's own rule still reads its arrow.
    const py = classifySignatureChange('def f(a) -> int', 'def f(a) -> str', 'Python');
    expect(py.reasons.join(' ')).toMatch(/int → str/);
  });

  it('added trailing optional parameter → non-breaking', () => {
    const r = classifySignatureChange('function f(a: number): void', 'function f(a: number, b?: string): void', TS);
    expect(r.class).toBe('non-breaking');
  });

  it('removed parameter → breaking', () => {
    const r = classifySignatureChange('function f(a: number, b: string): void', 'function f(a: number): void', TS);
    expect(r.class).toBe('breaking');
    expect(r.reasons.join(' ')).toMatch(/parameter 2 \("b"\) was removed/);
  });

  it('optional parameter made required → breaking', () => {
    const r = classifySignatureChange('function f(a?: number): void', 'function f(a: number): void', TS);
    expect(r.class).toBe('breaking');
    expect(r.reasons.join(' ')).toMatch(/became required/);
  });

  it('narrowed parameter type → breaking', () => {
    const r = classifySignatureChange('function f(a: string | number): void', 'function f(a: string): void', TS);
    expect(r.class).toBe('breaking');
    expect(r.reasons.join(' ')).toMatch(/type narrowed/);
  });

  // A return type is read BY POSITION (change: parse-clients-and-types-from-syntax): a caller
  // only reads the result, so WIDENING is the break; narrowing breaks an implementer instead.
  it('widened return type → breaking for every caller', () => {
    const r = classifySignatureChange('function f(): string', 'function f(): string | number', TS);
    expect(r.class).toBe('breaking');
    expect(r.ruleCodes).toEqual(['return-type-widened']);
    expect(r.reasons.join(' ')).toMatch(/return type widened/);
  });

  it('narrowed return type on a function → non-breaking', () => {
    const r = classifySignatureChange('function f(): string | number', 'function f(): string', TS);
    expect(r.class).toBe('non-breaking');
    expect(r.ruleCodes).toEqual([]);
  });

  it('narrowed return type on a declaration an implementer must match → breaking', () => {
    const r = classifySignatureChange('read(): string | number;', 'read(): string;', TS);
    expect(r.class).toBe('breaking');
    expect(r.ruleCodes).toEqual(['return-type-narrowed']);
  });

  it('widened return type on such a member is breaking too', () => {
    const r = classifySignatureChange('read(): string;', 'read(): string | null;', TS);
    expect(r.class).toBe('breaking');
    expect(r.ruleCodes).toEqual(['return-type-widened']);
  });

  it('an abstract member narrowing its return type → breaking', () => {
    const r = classifySignatureChange('abstract load(): string | number', 'abstract load(): string', TS);
    expect(r.class).toBe('breaking');
    expect(r.ruleCodes).toEqual(['return-type-narrowed']);
  });

  // Reported by an adversarial review: the four tests above also pass under the rule "every
  // narrowing is breaking", so none of them pins the member/function DISTINCTION. This one
  // asserts both directions in one place, and fails if `isImplementableDeclaration` is
  // replaced by either `() => true` or `() => false`.
  it('distinguishes a member an implementer must match from a plain function', () => {
    const member = classifySignatureChange('read(): string | number;', 'read(): string;', TS);
    const fn = classifySignatureChange('function read(): string | number', 'function read(): string', TS);
    expect([member.class, fn.class]).toEqual(['breaking', 'non-breaking']);
  });

  // Every case below was reported by an adversarial review of the first implementation: each
  // one called a provable compile break "safe", or called a safe change breaking.
  it('an ambient declaration has no implementer, so narrowing its return is not breaking', () => {
    const r = classifySignatureChange('declare function f(): string | number;', 'declare function f(): string;', TS);
    expect(r.class).toBe('non-breaking');
    expect(r.ruleCodes).toEqual([]);
  });

  it('reads abstract as a modifier, not as a parameter name', () => {
    const r = classifySignatureChange('function f(abstract: string): string | number', 'function f(abstract: string): string', TS);
    expect(r.class).toBe('non-breaking');
  });

  it("narrowing a generator's TNext is not safe: next() takes it as a parameter", () => {
    const r = classifySignatureChange(
      'function f(): Generator<number, void, unknown>', 'function f(): Generator<number, void, string>', TS);
    expect(r.class).toBe('potentially-breaking');
    expect(r.ruleCodes).toEqual(['signature-unprovable']);
  });

  it('still reads the one-argument iterable form as covariant', () => {
    expect(compareTypes('Iterable<string | number>', 'Iterable<string>')).toBe('narrowed');
  });

  it('narrowing a mutable array element is not safe: the caller may write to it', () => {
    const r = classifySignatureChange('function f(): unknown[]', 'function f(): string[]', TS);
    expect(r.class).toBe('potentially-breaking');
    expect(r.ruleCodes).toEqual(['signature-unprovable']);
  });

  it('narrowing away from any is not safe: a caller may already assign it anywhere', () => {
    const r = classifySignatureChange('function f(): any', 'function f(): string', TS);
    expect(r.class).toBe('potentially-breaking');
    expect(r.ruleCodes).toEqual(['signature-unprovable']);
  });

  // A second adversarial review found that the guard above checked only the TOP level of a
  // type, while the comparison itself descends into a covariant generic's arguments. So the
  // very unsoundness it was added for survived one level of nesting — and `Promise<any>` is
  // the return type of every un-annotated async function.
  const nestedUnsafe: Array<[string, string]> = [
    ['Promise<any>', 'Promise<number>'],
    ['Promise<any[]>', 'Promise<number[]>'],
    ['Promise<unknown[]>', 'Promise<number[]>'],
    ['Promise<Array<any>>', 'Promise<Array<number>>'],
    ['ReadonlyArray<any>', 'ReadonlyArray<number>'],
  ];
  it.each(nestedUnsafe)('does not call narrowing %s to %s safe', (before, after) => {
    expect(compareTypes(before, after)).toBe('incomparable');
    const r = classifySignatureChange(`function f(): ${before}`, `function f(): ${after}`, TS);
    expect(r.class).toBe('potentially-breaking');
  });

  // A third adversarial review found that checking the whole before-type made an `any` that did
  // not change poison an unrelated narrowing — and "drop the `| null`" is the commonest API
  // tightening there is. Soundness now travels WITH the containment proof, so it is positional.
  const soundNarrowings: Array<[string, string]> = [
    ['Record<string, any> | undefined', 'Record<string, any>'],
    ['Promise<any> | null', 'Promise<any>'],
    ['Set<any> | undefined', 'Set<any>'],
    ['Promise<Record<string, any>> | null', 'Promise<Record<string, any>>'],
  ];
  it.each(soundNarrowings)('reads %s to %s as a plain narrowing', (before, after) => {
    expect(compareTypes(before, after)).toBe('narrowed');
  });

  it('an any DROPPED from a union is still unsound', () => {
    expect(compareTypes('string | any', 'string')).toBe('incomparable');
  });

  it('a parameter that became required and also narrowed carries both rule codes', () => {
    // Keeping it optional would not restore `number`, so one code does not describe the break.
    const r = classifySignatureChange('function f(x?: string | number): void', 'function f(x: string): void', TS);
    expect(r.class).toBe('breaking');
    expect(r.ruleCodes.sort()).toEqual(['param-became-required', 'param-type-narrowed']);
  });

  it('does not report a parameter twice when becoming required IS the narrowing', () => {
    const r = classifySignatureChange('function f(x?: string): void', 'function f(x: string): void', TS);
    expect(r.ruleCodes).toEqual(['param-became-required']);
  });

  it('does not call a rest parameter change a change with no effect', () => {
    // `f(1, 2)` against `f([1, 2])`: every call site changes shape.
    const r = classifySignatureChange('function f(...rest: number[]): void;', 'function f(rest?: number[]): void;', TS);
    expect(r.class).toBe('potentially-breaking');
    expect(r.ruleCodes).toEqual(['signature-unprovable']);
    expect(r.reasons.join(' ')).toMatch(/rest parameter/);
  });

  it('a generator function has no implementer', () => {
    const r = classifySignatureChange('export function* gen(): Iterable<string | number>;', 'export function* gen(): Iterable<string>;', TS);
    expect(r.class).toBe('non-breaking');
  });

  it('still reads a nested narrowing of an immutable type as narrowed', () => {
    expect(compareTypes('Promise<Iterable<string | number>>', 'Promise<Iterable<string>>')).toBe('narrowed');
  });

  it('an optional parameter admits undefined, so writing it that way breaks nobody', () => {
    const r = classifySignatureChange('function f(x: number | undefined): void', 'function f(x?: number): void', TS);
    expect(r.class).toBe('non-breaking');
    expect(r.ruleCodes).toEqual([]);
  });

  it('a member named with a keyword is still a member an implementer must match', () => {
    const r = classifySignatureChange('function(): unknown;', 'function(): number;', TS);
    expect(r.class).toBe('breaking');
    expect(r.ruleCodes).toEqual(['return-type-narrowed']);
  });

  it('unknown is the widest type: narrowing from it is safe for a caller', () => {
    const r = classifySignatureChange('function f(): Promise<unknown>', 'function f(): Promise<{ total: number }>', TS);
    expect(r.class).toBe('non-breaking');
  });

  it('widening a return type to unknown is breaking', () => {
    const r = classifySignatureChange('function f(): Promise<{ total: number }>', 'function f(): Promise<unknown>', TS);
    expect(r.class).toBe('breaking');
    expect(r.ruleCodes).toEqual(['return-type-widened']);
  });

  it('a shortened signature is never compared', () => {
    const r = classifySignatureChange('function f(a: string): void', 'function f(a: string, b: number): voi\u2026', TS);
    expect(r.class).toBe('potentially-breaking');
    expect(r.ruleCodes).toEqual(['signature-unprovable']);
    expect(r.reasons.join(' ')).toMatch(/too long to store whole/);
  });

  it('a parameter losing its type annotation → potentially-breaking (never silently safe)', () => {
    const r = classifySignatureChange('function f(a: number): void', 'function f(a): void', 'TypeScript');
    expect(r.class).toBe('potentially-breaking');
    expect(r.reasons.join(' ')).toMatch(/untyped; compatibility unprovable/);
  });

  it('pure parameter rename (untyped) → non-breaking (positional, no contract effect)', () => {
    const r = classifySignatureChange('function f(a)', 'function f(b)', 'JavaScript');
    expect(r.class).toBe('non-breaking');
  });

  it('incomparable type change → potentially-breaking', () => {
    const r = classifySignatureChange('function f(a: string): void', 'function f(a: number): void', TS);
    expect(r.class).toBe('potentially-breaking');
  });

  it('non-classifiable language → potentially-breaking on any change', () => {
    const r = classifySignatureChange('func F(a int)', 'func F(a int, b string)', 'Go');
    expect(r.class).toBe('potentially-breaking');
  });

  it('added required function-type (callback) parameter → breaking (regression: => is not "optional")', () => {
    const r = classifySignatureChange(
      'function f(a: number): void',
      'function f(a: number, cb: (x: number) => void): void',
      TS,
    );
    expect(r.class).toBe('breaking');
    expect(r.reasons.join(' ')).toMatch(/required parameter \d+ \("cb"\) was added/);
  });

  it('a callback parameter becoming required → breaking (regression: optional→required under =>)', () => {
    const r = classifySignatureChange(
      'function f(cb?: (x: number) => void): void',
      'function f(cb: (x: number) => void): void',
      TS,
    );
    expect(r.class).toBe('breaking');
    expect(r.reasons.join(' ')).toMatch(/became required/);
  });

  it('identical signature → non-breaking with no reasons', () => {
    const r = classifySignatureChange('function f(a: number): void', 'function f(a: number): void', TS);
    expect(r.class).toBe('non-breaking');
    expect(r.reasons).toEqual([]);
  });

  it('whitespace-only difference → non-breaking', () => {
    const r = classifySignatureChange('function f(a: number): void', 'function  f(a:  number) : void', TS);
    expect(r.class).toBe('non-breaking');
  });
});

describe('a signature whose text the parser did not read whole', () => {
  it('withholds a verdict when text past the parameter list was never read', () => {
    // A curried arrow's further parameter lists land past the first group, which neither the
    // `:` nor the `->` branch reads. Dropping them left two declarations differing ONLY in that
    // text with identical parsed shapes, and the classifier asserted `non-breaking` on a removed
    // parameter — the worst outcome on the accuracy bar.
    const pairs: Array<[string, string]> = [
      ['const f = (a: number) => (b: number)', 'const f = (a: number) => ()'],
      ['const f = (a: number) => (b: number): number', 'const f = (a: number) => (b: string): number'],
      ['const f = (a: number) => async (b: number)', 'const f = (a: number) => async ()'],
    ];
    for (const [before, after] of pairs) {
      const v = classifySignatureChange(before, after, 'TypeScript');
      expect(v.class).toBe('potentially-breaking');
      expect(v.ruleCodes).toContain('signature-unprovable');
    }
    expect(parseSignature('const f = (a: number) => (b: number)', 'TypeScript').returnTypeUnparsed).toBe(true);
  });

  it('names the text it did not read, instead of blaming the return type', () => {
    // `const y = (a: number) => (b: number): number` has a return annotation that visibly WAS
    // read; saying it could not be is a false statement about the proof itself.
    const v = classifySignatureChange(
      'const y = (a: number) => (b: number): number', 'const y = (a: number) => (): number', 'TypeScript');
    expect(v.reasons.join(' ')).toContain('text past the parameter list');
    expect(v.reasons.join(' ')).not.toContain('the return type could not be read');
    // A genuinely unreadable return type still says so.
    const r = classifySignatureChange(
      'const f = (a: number): // c', 'const f = (b: number): // c', 'TypeScript');
    expect(r.class).toBe('potentially-breaking');
  });

  it('reads a parameter group inside a type-parameter list as a type, not as the parameters', () => {
    const v = classifySignatureChange(
      'export function c19<T = (a: string) => number>(fn: T): T',
      'export function c19<T = (a: string) => number>(fn: T, extra: number): T', 'TypeScript');
    expect(v.class).toBe('breaking');
    expect(v.ruleCodes).toContain('param-required-added');
  });

  it('still reports no change when only the body of a curried arrow was edited', () => {
    expect(classifySignatureChange(
      'const f = (a: number) => (b: number)', 'const f = (a: number) => (b: number)', 'TypeScript',
    ).class).toBe('non-breaking');
  });

  it('reads an arrow\'s single unparenthesized parameter', () => {
    // Withholding the whole parse made even a rename unprovable, though the declaration states
    // its arity plainly.
    expect(parseSignature('const f = async x', 'TypeScript').params.map(p => p.name)).toEqual(['x']);
    expect(classifySignatureChange('const f = async x', 'const f = async y', 'TypeScript').class)
      .toBe('non-breaking');
  });
});

describe('overallClass', () => {
  const mk = (cls: SurfaceChange['class']): SurfaceChange =>
    ({ changeKind: 'signature', class: cls, name: 'x', file: 'a.ts', kind: 'function', reasons: [], ruleCodes: [] });
  it('breaking dominates', () => {
    expect(overallClass([mk('non-breaking'), mk('potentially-breaking'), mk('breaking')])).toBe('breaking');
  });
  it('potentially-breaking when no breaking', () => {
    expect(overallClass([mk('non-breaking'), mk('potentially-breaking')])).toBe('potentially-breaking');
  });
  it('non-breaking when all non-breaking', () => {
    expect(overallClass([mk('non-breaking'), mk('non-breaking')])).toBe('non-breaking');
  });
  it('empty → non-breaking', () => {
    expect(overallClass([])).toBe('non-breaking');
  });
});

describe('signatureClassifiable', () => {
  it('true for TS/JS/Python, false otherwise', () => {
    expect(signatureClassifiable('TypeScript')).toBe(true);
    expect(signatureClassifiable('Python')).toBe(true);
    expect(signatureClassifiable('Go')).toBe(false);
  });
});

describe('rule codes and suggested bump (refine-public-surface-certification)', () => {
  const cases: Array<[string, string, string, string[]]> = [
    ['removed parameter', 'function f(a: number, b: string): void', 'function f(a: number): void', ['param-removed']],
    ['required parameter added', 'function f(a: number): void', 'function f(a: number, b: string): void', ['param-required-added']],
    ['parameter became required', 'function f(a?: number): void', 'function f(a: number): void', ['param-became-required']],
    ['parameter type narrowed', 'function f(a: string | number): void', 'function f(a: string): void', ['param-type-narrowed']],
    ['return type narrowed on an implementable member', 'read(): string | number;', 'read(): string;', ['return-type-narrowed']],
    ['return type widened', 'function f(): string', 'function f(): string | number', ['return-type-widened']],
    ['incomparable type change', 'function f(a: string): void', 'function f(a: boolean): void', ['signature-unprovable']],
    ['optional parameter added', 'function f(a: number): void', 'function f(a: number, b?: string): void', []],
  ];
  it.each(cases)('%s carries its rule code', (_label, before, after, codes) => {
    expect(classifySignatureChange(before, after, 'TypeScript').ruleCodes).toEqual(codes);
  });

  it.each([
    ['untyped parameter', 'function f(a: string): void', 'function f(a): void', 'TypeScript'],
    ['untyped return', 'function f(): string', 'function f()', 'TypeScript'],
    ['incomparable return', 'function f(): string', 'function f(): boolean', 'TypeScript'],
    ['unparsed signature', 'function f(a: string): void', 'const f = 1', 'TypeScript'],
    ['non-classifiable language', 'func F(a string)', 'func F(a int)', 'Go'],
  ])('%s is potentially-breaking with exactly signature-unprovable', (_label, before, after, language) => {
    const r = classifySignatureChange(before, after, language);
    expect(r.class).toBe('potentially-breaking');
    expect(r.ruleCodes).toEqual(['signature-unprovable']);
  });

  // A fourth adversarial review: four edits whose class was wrong, three of them a real break
  // reported as non-breaking with `suggestedBump: patch`.
  describe('edits whose class was wrong', () => {
    it('sees a removed parameter behind a string-literal default', () => {
      // The extractor skips literals when it balances brackets, so this signature is stored
      // WHOLE and unmarked. A splitter that did not skip them read the `)` inside `')'` as
      // closing the parameter list, and both sides then parsed to the same single parameter.
      const r = classifySignatureChange(
        "export function wrap(close: string = ')', extra: number): string",
        "export function wrap(close: string = ')'): string", 'TypeScript');
      expect(r.class).toBe('breaking');
      expect(r.ruleCodes).toEqual(['param-removed']);
    });

    it('sees a parameter removed behind a string-literal type holding a bracket', () => {
      const r = classifySignatureChange(
        "export function f(a: '<', b: number): void", "export function f(a: '<'): void", 'TypeScript');
      expect(r.class).toBe('breaking');
      expect(r.ruleCodes).toEqual(['param-removed']);
    });

    it('does not call a change to an annotated function type non-breaking', () => {
      // The parameter group belongs to the ANNOTATION; the return type is written after its
      // arrow, where no rule looks. Reporting nothing asserted the change was safe.
      const r = classifySignatureChange(
        'export const search: (q: string) => Promise<string[]> = async () => []',
        'export const search: (q: string) => string[] = () => []', 'TypeScript');
      expect(r.class).toBe('potentially-breaking');
      expect(r.ruleCodes).toEqual(['signature-unprovable']);
    });

    it('reads the return type of a function-type alias', () => {
      const r = classifySignatureChange(
        'export type SearchFn = (q: string, limit: number) => Promise<string[]>;',
        'export type SearchFn = (q: string, limit: number) => string[];', 'TypeScript');
      expect(r.class).toBe('potentially-breaking');
      expect(r.reasons.join(' ')).toContain('Promise<string[]> → string[]');
    });

    it('keeps an arrow function\'s one-line body out of its return type', () => {
      // `string => a` was stored as the return type, so two different one-line bodies read as
      // two different return types.
      expect(parseSignature('export const f = (a: number): string => a', 'TypeScript'))
        .toMatchObject({ params: [{ name: 'a', type: 'number' }], returnType: 'string' });
      expect(classifySignatureChange(
        'export const f = (a: number): string => a',
        'export const f = (a: number): string => String(a)', 'TypeScript').class).toBe('non-breaking');
      // A function-typed return written in brackets is still kept whole.
      expect(parseSignature('export function h(): (x: number) => void', 'TypeScript'))
        .toMatchObject({ returnType: '(x: number) => void' });
    });

    it('calls any → unknown a widening, and the reverse the same type', () => {
      // `unknown` admits every value but permits nothing: every `parse(s).foo` a consumer wrote
      // against `any` stops compiling. The containment holds both ways, but only ONE direction
      // leans on `any`, and that asymmetry names the real direction.
      expect(compareTypes('any', 'unknown')).toBe('widened');
      expect(compareTypes('Promise<any>', 'Promise<unknown>')).toBe('widened');
      // The reverse adds permissiveness, which breaks no consumer and no implementer.
      expect(compareTypes('unknown', 'any')).toBe('same');
      expect(compareTypes('Promise<unknown>', 'Promise<any>')).toBe('same');
      // Two spellings of one type fit both ways through the SAME unsoundness, so nothing
      // distinguishes them; calling that incomparable withheld the bump on a pure rewrite.
      expect(compareTypes('Array<string>', 'string[]')).toBe('same');
      const r = classifySignatureChange(
        'export function parse(s: string): any', 'export function parse(s: string): unknown', 'TypeScript');
      expect(r.class).toBe('breaking');
      expect(r.ruleCodes).toEqual(['return-type-widened']);
    });

    it('calls a narrowed array parameter breaking, not unprovable', () => {
      // For a PARAMETER, narrowing is breaking however the containment was proven: `f([1])`
      // stops compiling. The mutable-container unsoundness is a RETURN-position rule.
      const r = classifySignatureChange(
        'export function f(xs: (string | number)[]): void',
        'export function f(xs: string[]): void', 'TypeScript');
      expect(r.class).toBe('breaking');
      expect(r.ruleCodes).toEqual(['param-type-narrowed']);
    });

    it('does not report param-removed when a rest parameter absorbs the positionals', () => {
      // `f(1, 2)` still compiles, so nothing was removed. The rest-parameter change itself is
      // disclosed as unprovable.
      const r = classifySignatureChange(
        'export function f(a: number, b: number): void',
        'export function f(...args: number[]): void', 'TypeScript');
      expect(r.class).toBe('potentially-breaking');
      expect(r.ruleCodes).toEqual(['signature-unprovable']);
    });

    it('reads the parameter list of a decorated Python declaration, not the decorator\'s', () => {
      // The stored signature keeps the decorator, whose own argument list is the FIRST `(` in the
      // text. Reading that as the parameter list compared one decorator's arguments against the
      // other's, and a removed parameter was reported non-breaking.
      expect(parseSignature('@app.route("/x", methods=["GET"]) def handler(req, extra) -> None', 'Python'))
        .toMatchObject({ params: [{ name: 'req' }, { name: 'extra' }] });
      const r = classifySignatureChange(
        '@app.route("/x", methods=["GET"]) def handler(req, extra) -> None',
        '@app.route("/x", methods=["GET"]) def handler(req) -> None', 'Python');
      expect(r.class).toBe('breaking');
      expect(r.ruleCodes).toEqual(['param-removed']);
    });

    it('withholds only the return type when several arrows could be the body separator', () => {
      // `: (x: number) => void => cb` (an unparenthesized function-type return) and
      // `: Fn => (b) => b` (a curried body) are both grammatical, and cutting at either arrow
      // stored one side's BODY TEXT as the other's type. The PARAMETERS were located
      // unambiguously, so they are still compared: calling the whole signature unparsed
      // downgraded a provable `param-removed` to "could not be parsed".
      expect(parseSignature('const f = (a: number): (x: number) => void => cb', 'TypeScript'))
        .toMatchObject({ params: [{ name: 'a', type: 'number' }], returnTypeUnparsed: true });
      const removed = classifySignatureChange(
        'const f = (a: number, c: number): Fn => (b) => b',
        'const f = (a: number): Fn => (b) => b', 'TypeScript');
      expect(removed.class).toBe('breaking');
      expect(removed.ruleCodes).toContain('param-removed');
      // A change behind the ambiguity is not passed over as "no change" either.
      const r = classifySignatureChange(
        'const f = (a: number): (x: number) => void => cb',
        'const f = (a: number): (x: string) => void => cb', 'TypeScript');
      expect(r.class).toBe('potentially-breaking');
      expect(r.reasons.join(' ')).toMatch(/return type could not be read/);
      // One top-level arrow is unambiguous: it separates the annotation from the body.
      expect(parseSignature('const f = (a: number): ((x: number) => void) => cb', 'TypeScript'))
        .toMatchObject({ returnType: '((x: number) => void)' });
      expect(parseSignature('const f = (a: number): Record<string, () => void> => r', 'TypeScript'))
        .toMatchObject({ returnType: 'Record<string, () => void>' });
    });

    it('compares an annotated arrow declaration\'s own declared type', () => {
      // The annotation IS the contract for `const handler: RequestHandler = (req, res) => …`.
      // Reading the arrow's parameters while dropping the annotation reported replacing the
      // exported symbol's whole declared type as "no observable contract effect".
      const r = classifySignatureChange(
        'export const handler: RequestHandler = (req, res) =>',
        'export const handler: ErrorRequestHandler = (req, res) =>', 'TypeScript');
      expect(r.class).toBe('potentially-breaking');
      expect(r.ruleCodes).toEqual(['signature-unprovable']);
      expect(r.reasons.join(' ')).toMatch(/declared type changed/);
    });

    it('calls a change away from any[] breaking, and names the mechanism', () => {
      // Through `Array` the containment is unsound BOTH ways, which masked the `any` asymmetry
      // and reported the hardening edit as the same type. Container unsoundness is symmetric and
      // says nothing about direction; only the `any` lean does.
      expect(compareTypes('any[]', 'unknown[]')).toBe('widened');
      expect(compareTypes('Array<any>', 'Array<unknown>')).toBe('widened');
      expect(compareTypes('Promise<any[]>', 'Promise<unknown[]>')).toBe('widened');
      expect(compareTypes('unknown[]', 'any[]')).toBe('same');
      const r = classifySignatureChange(
        'export function f(a: string): any[]', 'export function f(a: string): unknown[]', 'TypeScript');
      expect(r.class).toBe('breaking');
      expect(r.ruleCodes).toEqual(['return-type-widened']);
      // The admissible values do not grow; the consumer's permission shrinks. Saying "widened"
      // named a mechanism the input contradicts.
      expect(r.reasons.join(' ')).toMatch(/no longer `any`/);
    });

    it('reads the parameters of an annotated arrow declaration', () => {
      // The annotation's own group is not the declaration's — but an arrow writes its parameters
      // plainly after the `=`, and calling the whole shape unparsed discarded a provable break.
      const r = classifySignatureChange(
        'export const search: SearchFn = (q: string, limit: number): Promise<number> => 1',
        'export const search: SearchFn = (q: string): Promise<number> => 1', 'TypeScript');
      expect(r.class).toBe('breaking');
      expect(r.ruleCodes).toEqual(['param-removed']);
      // With no arrow of its own, the group IS the annotation's and nothing is proven.
      expect(parseSignature('export const search: (q: string) => Promise<string[]> = go', 'TypeScript'))
        .toMatchObject({ confidence: 'unparsed' });
    });

    it('proves nothing about a type alias body it does not model, but still reads its parameters', () => {
      expect(parseSignature('type Search = (q: string) => Promise<string[]>', 'TypeScript'))
        .toMatchObject({ returnType: 'Promise<string[]>' });
      // A call-signature object, a union, a conditional: not a shape this reader models. Its
      // parameter list was still located, so a provable parameter break is not thrown away.
      expect(parseSignature('type Pred = { (q: string): boolean }', 'TypeScript'))
        .toMatchObject({ params: [{ name: 'q' }], returnTypeUnparsed: true });
      const r = classifySignatureChange(
        'export type Pred = { (q: string): boolean }',
        'export type Pred = { (q: string, x: number): boolean }', 'TypeScript');
      expect(r.class).toBe('breaking');
      expect(r.ruleCodes).toContain('param-required-added');
    });

    it('does not compare a positional type against a rest type', () => {
      // `a: string` against `...args: string[]` is an element type against its array; comparing
      // them positionally printed a junk reason beside the rest-parameter disclosure.
      const r = classifySignatureChange(
        'export function f(a: string, b: number): void',
        'export function f(...args: string[]): void', 'TypeScript');
      expect(r.reasons).toHaveLength(1);
      expect(r.reasons[0]).toMatch(/rest parameter/);
      expect(r.reasons.join(' ')).not.toMatch(/string\[\]/);
    });

    it('parses through a template hole and refuses a line comment', () => {
      // A `${…}` hole is code and may hold a quote of its own; reading that quote as the
      // template's end merged two parameters into one.
      expect(parseSignature('function f(a: `${o["x"]}` | string, b: number): void', 'TypeScript'))
        .toMatchObject({ params: [{ name: 'a' }, { name: 'b' }] });
      // A block comment is delimited, so it is simply removed.
      expect(parseSignature('function f(a: string, /* note */ b: number): void', 'TypeScript'))
        .toMatchObject({ params: [{ name: 'a' }, { name: 'b' }] });
      // A `//` comment's end is unknowable once the signature is one line: the rest of the
      // declaration sits behind it, and an apostrophe in it desynchronized the literal scan.
      expect(parseSignature("function f(a: string, // don't\n b: number): void", 'TypeScript'))
        .toMatchObject({ confidence: 'unparsed' });
    });

    it('reports no change at all when two equal signatures are both MARKED', () => {
      // Two sides cut at the same point prove nothing about the text beyond the cut — but they
      // are no evidence of a CHANGE either. Claiming "signature changed" was false; a reason here
      // made every marked symbol in every touched file a surface-change record for a
      // byte-identical signature. The cut is a completeness gap, disclosed on the boundary.
      const cut = 'export function f(a: VeryLongTypeName, b: Another…';
      const r = classifySignatureChange(cut, cut, 'TypeScript');
      expect(r.class).toBe('non-breaking');
      expect(r.reasons).toEqual([]);
      expect(r.ruleCodes).toEqual([]);
      // Two DIFFERENT marked signatures stay unprovable: a cut union could read as a narrowed one.
      const other = 'export function f(a: VeryLongTypeName, b: Differen…';
      expect(classifySignatureChange(cut, other, 'TypeScript').ruleCodes).toEqual(['signature-unprovable']);
    });

    it('does not compare a rest parameter against a positional one in any rule', () => {
      // One edit, one disclosure: the name, the optionality and the element type of a rest
      // parameter are not the positional parameter's, and comparing them printed two more rules
      // off the same junk pairing.
      const r = classifySignatureChange(
        'export function f(...args: string[]): void',
        'export function f(a: string): void', 'TypeScript');
      expect(r.reasons).toHaveLength(1);
      expect(r.reasons[0]).toMatch(/rest parameter/);
      expect(r.ruleCodes).toEqual(['signature-unprovable']);
    });
  });

  const mk = (cls: SurfaceChange['class'], changeKind: SurfaceChange['changeKind'] = 'signature'): SurfaceChange =>
    ({ changeKind, class: cls, name: 'x', file: 'a.ts', kind: 'function', reasons: [], ruleCodes: [] });
  it('suggestedBump: breaking → major, unproven → withheld, added export → minor, otherwise patch', () => {
    expect(suggestedBump([mk('breaking'), mk('potentially-breaking')])).toBe('major');
    expect(suggestedBump([mk('non-breaking', 'added'), mk('potentially-breaking')])).toBeNull();
    expect(suggestedBump([mk('potentially-breaking'), mk('non-breaking')])).toBeNull();
    expect(suggestedBump([mk('non-breaking', 'added')], false)).toBeNull();
    expect(suggestedBump([mk('non-breaking', 'added')])).toBe('minor');
    expect(suggestedBump([mk('non-breaking')])).toBe('patch');
    expect(suggestedBump([])).toBe('patch');
  });
});

describe('a parameter label never names the wrong parameter (e2e loop 12b finding 3)', () => {
  it('names the position, and both names, when the two sides differ there', () => {
    // `cmp(lo, hi, pick)` → `cmp(lo, pick)` read as `parameter "pick" type changed` and
    // `parameter "pick" was removed`, while `pick` was present and unchanged and `hi` was what
    // went. The comparison is positional; the prose must say so.
    const r = classifySignatureChange(
      'export function cmp(lo: number, hi: number, pick: (a: number, b: number) => number): number',
      'export function cmp(lo: number, pick: (a: number, b: number) => number): number',
      'TypeScript',
    );
    expect(r.class).toBe('breaking');
    expect(r.reasons.join(' ')).toContain('parameter 2 ("hi" → "pick")');
    expect(r.reasons.join(' ')).toContain('parameter 3 ("pick") was removed');
  });

  it('keeps the bare name when both sides agree on it', () => {
    const r = classifySignatureChange('export function g(a: string): void', 'export function g(a: number): void', 'TypeScript');
    expect(r.reasons.join(' ')).toContain('parameter "a" type changed');
  });
});

describe('angles, defaults and the receiver (adversarial round 13)', () => {
  it('proves a removed parameter beside a type-parameter DEFAULT', () => {
    // A type-argument list holds no plain `=`, but a type-PARAMETER list does: `<T = string>` in
    // a parameter's own type. Reading that `=` as proof the `<` was a comparison threw away a
    // provable `param-removed` and withheld the verdict.
    for (const t of ['<T = string>', '<T extends object = {}>']) {
      const r = classifySignatureChange(
        `export function f(cb: ${t}(x: T) => void, y: number): void`,
        `export function f(cb: ${t}(x: T) => void): void`,
        'TypeScript',
      );
      expect([t, r.class, r.ruleCodes]).toEqual([t, 'breaking', ['param-removed']]);
    }
  });

  it('still withholds where a comparison cancelled an angle', () => {
    const r = classifySignatureChange(
      'export function h(a = i<n, b: string, c = j>=0): string',
      'export function h(a = i<n, c = j>=0): string',
      'TypeScript',
    );
    expect(r.class).toBe('potentially-breaking');
  });

  it('splits a generic call written in a default value', () => {
    const r = classifySignatureChange(
      'export function g(a = new Map<string, number>(), b: string): void',
      'export function g(a = new Map<string, number>()): void',
      'TypeScript',
    );
    expect(r.ruleCodes).toEqual(['param-removed']);
  });

  it('does not count TypeScript\'s `this` as an argument position', () => {
    // `f(this: Ctx, a: string)` is CALLED `f(a)`. Comparing it positionally shifted every
    // parameter by one, so dropping the annotation was certified breaking with two false reasons.
    expect(classifySignatureChange('export function f(this: Ctx, a: string): void', 'export function f(a: string): void', 'TypeScript').class).toBe('non-breaking');
    expect(classifySignatureChange('export function f(a: string): void', 'export function f(this: Ctx, a: string): void', 'TypeScript').class).toBe('non-breaking');
    // and a real removal beside it is still proven
    expect(classifySignatureChange('export function f(this: Ctx, a: string, b: number): void', 'export function f(this: Ctx, a: string): void', 'TypeScript').ruleCodes).toEqual(['param-removed']);
  });
});

describe('`async` is part of the compared contract (issue #888)', () => {
  // Awaitability is a contract: `await run()` on one side and `run().length` on the other cannot
  // both be right. Every case below used to report "declaration changed without an observable
  // contract effect" — a FALSE PROVEN VERDICT of non-breaking on a proven break.
  const breaks = (lang: string, before: string, after: string): void => {
    const r = classifySignatureChange(before, after, lang);
    expect(r.class, `${lang}: ${before} -> ${after}`).toBe('breaking');
    expect(r.ruleCodes, `${lang}: ${before} -> ${after}`).toContain('async-changed');
  };

  it('a Python def that loses or gains `async` is breaking, annotation unchanged', () => {
    // Python's annotation names the AWAITED type and never the coroutine, so `-> None` is
    // identical on both sides and the keyword is the only evidence there is.
    breaks('Python', 'async def run(a: int) -> None', 'def run(a: int) -> None');
    breaks('Python', 'def run(a: int) -> None', 'async def run(a: int) -> None');
    breaks('Python', 'async def run(a: int)', 'def run(a: int)');
    // Named in Python's own terms: a coroutine, not a promise.
    const r = classifySignatureChange('async def run(a: int) -> None', 'def run(a: int) -> None', 'Python');
    expect(r.reasons.join(' ')).toContain('coroutine');
    expect(r.reasons.join(' ')).not.toContain('promise');
  });

  it('a function with no written return type that loses `async` is breaking', () => {
    breaks('TypeScript', 'export async function run(a: number)', 'export function run(a: number)');
    breaks('JavaScript', 'export async function run(a)', 'export function run(a)');
    breaks('JavaScript', 'export const run = async (a) =>', 'export const run = (a) =>');
    // JS/TS get the JS term.
    const r = classifySignatureChange('export async function run(a)', 'export function run(a)', 'JavaScript');
    expect(r.reasons.join(' ')).toContain('promise');
  });

  it('a written promise return type IS the contract, so losing `async` beside it reports nothing', () => {
    // In TypeScript the declared return type is the whole contract a caller reads. Dropping
    // `async` while keeping `): Promise<void>` changes the BODY's obligation, not the caller's.
    // Reporting a break here would be the opposite error — a false positive on a safe refactor.
    const r = classifySignatureChange(
      'export async function run(a: number): Promise<void>',
      'export function run(a: number): Promise<void>',
      'TypeScript',
    );
    expect(r.ruleCodes).not.toContain('async-changed');
    expect(r.class).toBe('non-breaking');
  });

  it('reads `async` only as a declaration modifier, never from a parameter or a type', () => {
    // A parameter named `async`, a type whose name contains it, and an identifier it prefixes are
    // not the keyword. Each pair below differs only in a parameter NAME, which is not a contract
    // change, so a false `isAsync` on one side would invent a break.
    for (const [b, a] of [
      ['export function run(async: number): void', 'export function run(other: number): void'],
      ['export function run(cb: AsyncHandler): void', 'export function run(fn: AsyncHandler): void'],
      ['export function asyncRun(a: number): void', 'export function asyncRun(b: number): void'],
    ]) {
      expect(classifySignatureChange(b, a, 'TypeScript').ruleCodes, `${b} -> ${a}`).not.toContain('async-changed');
    }
    expect(parseSignature('export function run(async: number): void', 'TypeScript').isAsync).toBeUndefined();
    expect(parseSignature('async def run(a: int) -> None', 'Python').isAsync).toBe(true);
  });

  it('every breaking rule code is listed in the CLI reference', async () => {
    // `async-changed` was added here, and nothing tied the code set to the docs: the rule-code
    // list in `cli-reference.md` is written out in full and would have gone stale silently. An
    // operator reads that list to write `enforcement.policy`, so a code missing from it is a
    // rule they cannot discover.
    const doc = await readFile(new URL('../../../docs/cli-reference.md', import.meta.url), 'utf-8');
    const undocumented = BREAKING_SURFACE_RULE_CODES.filter(code => !doc.includes(`\`${code}\``));
    expect(undocumented, 'breaking rule codes missing from docs/cli-reference.md').toEqual([]);
  });
});

describe('Python parameter kinds are read as kinds (issue #893)', () => {
  // `*` and `/` are MARKERS, not parameters. Reading them as parameters named `*` and `/` shifted
  // every position after them, which produced one false `non-breaking` and three correct verdicts
  // served with a false reason.
  //
  // EVERY verdict below was checked against CPython itself: each pair was defined, a caller
  // spelling was evaluated against both, and "breaking" means a call that worked on the base
  // raises TypeError on the head. All ten agree.
  const py = (before: string, after: string): ReturnType<typeof classifySignatureChange> =>
    classifySignatureChange(before, after, 'Python');

  it('does not read a bare `*` as a parameter, and names the real cause', () => {
    // Oracle: base `mix(1, b=2)` fine; head `mix(1, b=2)` → TypeError, missing positional `c`.
    // Before the fix: `non-breaking`, "declaration changed without an observable contract effect".
    const r = py('def mix(a, *, b)', 'def mix(a, c, b)');
    expect(r.class).toBe('breaking');
    expect(r.ruleCodes).toContain('param-required-added');
    expect(r.reasons.join(' ')).toContain('"c"');
    expect(r.reasons.join(' ')).not.toContain('"*"');
  });

  it('reports a kind change as itself, not as an added parameter at an index that does not exist', () => {
    // Oracle: `kwonly(1, 2)` breaks, `kwonly(1, b=2)` still works. Before: `required parameter 3
    // ("b") was added` — `b` existed, and there is no parameter 3.
    const kw = py('def kwonly(a, b)', 'def kwonly(a, *, b)');
    expect(kw.class).toBe('breaking');
    expect(kw.ruleCodes).toEqual(['param-kind-narrowed']);
    expect(kw.reasons.join(' ')).toContain('"b" became keyword-only');
    expect(kw.reasons.join(' ')).not.toContain('added');
    // Oracle: `posonly(a=1, b=2)` breaks. The `/` moves `a`, not `b` — before the fix the reason
    // named `b`, which did not change kind at all.
    const po = py('def posonly(a, b)', 'def posonly(a, /, b)');
    expect(po.class).toBe('breaking');
    expect(po.ruleCodes).toEqual(['param-kind-narrowed']);
    expect(po.reasons.join(' ')).toContain('"a" became positional-only');
  });

  it('calls a widening kind change what it is: not breaking', () => {
    // Oracle: `f(1, b=2)` works on both. Adding the positional form breaks nobody.
    const r = py('def f(a, *, b)', 'def f(a, b)');
    expect(r.class).toBe('non-breaking');
    expect(r.ruleCodes).toEqual([]);
    expect(r.reasons.join(' ')).toContain('every existing call spelling still works');
  });

  it('never calls `*args` or `**kwargs` required, and names the real cause beside them', () => {
    // Oracle: `varargs(1)` and `varargs(1, x=2)` both break, because of `b`. Before the fix:
    // `required parameter 4 ("**kwargs") was added`, while `**kwargs` sat on both sides.
    const r = py('def varargs(a, *args, **kwargs)', 'def varargs(a, b, *args, **kwargs)');
    expect(r.class).toBe('breaking');
    expect(r.reasons.join(' ')).toContain('"b"');
    expect(r.reasons.join(' ')).not.toContain('kwargs');
    // And a variadic is never required when it is the only thing added.
    expect(py('def f(a)', 'def f(a, **kw)').class).toBe('non-breaking');
    expect(py('def f(a, b)', 'def f(a, *args)').class).toBe('non-breaking'); // `*args` absorbs `b`
  });

  it('compares keyword-only parameters by name, not by position', () => {
    // A keyword-only parameter is addressed by NAME, so a reorder is no contract change at all
    // (oracle: `f(1, b=2, c=3)` works on both) while a removal breaks every caller that named it.
    expect(py('def f(a, *, b, c)', 'def f(a, *, c, b)').class).toBe('non-breaking');
    const gone = py('def f(a, *, b, c)', 'def f(a, *, b)');
    expect(gone.class).toBe('breaking');
    expect(gone.reasons.join(' ')).toContain('keyword-only parameter "c" was removed');
    // A rename of a keyword-only parameter IS a removal plus an addition, and both break.
    const renamed = py('def f(a, *, b)', 'def f(a, *, z)');
    expect(renamed.class).toBe('breaking');
    expect(renamed.ruleCodes.sort()).toEqual(['param-removed', 'param-required-added']);
  });

  it('reports losing a variadic, and says which caller breaks', () => {
    // Oracle: `f(1, x=2)` and `f(1, 2, 3)` break; `f(1)` still works either way.
    const kw = py('def f(a, **kwargs)', 'def f(a)');
    expect(kw.class).toBe('breaking');
    expect(kw.reasons.join(' ')).toContain('extra keyword arguments');
    const pos = py('def f(a, *args)', 'def f(a)');
    expect(pos.class).toBe('breaking');
    expect(pos.reasons.join(' ')).toContain('extra positional arguments');
  });

  it('leaves TypeScript and JavaScript untouched', () => {
    // No kind is ever set outside Python, so all three groups collapse to the existing positional
    // comparison. A TS rest parameter keeps its own disclosure rather than becoming a variadic.
    expect(parseSignature('function f(a: number, ...rest: string[]): void', 'TypeScript').params.every(p => p.kind === undefined)).toBe(true);
    expect(classifySignatureChange('function f(a: number, b: number): void', 'function f(...args: number[]): void', 'TypeScript').ruleCodes)
      .toEqual(['signature-unprovable']);
    expect(classifySignatureChange('function f(a: number): void', 'function f(a: number, b: string): void', 'TypeScript').ruleCodes)
      .toEqual(['param-required-added']);
  });
});

describe('type parameters are part of the compared signature (issue #892)', () => {
  // Nothing else in the parsed view can see a type-parameter list, so two declarations differing
  // ONLY there agreed on every modeled field and were certified NON-BREAKING with the reason
  // "declaration changed without an observable contract effect" — a false proven verdict.
  //
  // Every expectation below is the verdict of `tsc --noEmit --strict` on a real two-file consumer
  // (`m.ts` declaring it, `c.ts` using it). The oracle value is quoted beside each case; the
  // compiler, not judgement, is what fixes these answers.
  const ts = (before: string, after: string): ReturnType<typeof classifySignatureChange> =>
    classifySignatureChange(before, after, 'TypeScript');

  it('reports a constraint that stops admitting a type it took', () => {
    // tsc: `f<string>("a")` → TS2344 Type 'string' does not satisfy the constraint 'number'.
    const r = ts('function f<T extends string>(a: T): T', 'function f<T extends number>(a: T): T');
    expect(r.class).toBe('breaking');
    expect(r.ruleCodes).toEqual(['type-param-narrowed']);
    expect(r.reasons.join(' ')).toContain('string → number');
    // tsc: same error in the other direction for a narrowed union, and for an ADDED constraint,
    // because an absent constraint is the implicit `unknown` and admits everything.
    expect(ts('function f<T extends string | number>(a: T): T', 'function f<T extends string>(a: T): T').class).toBe('breaking');
    expect(ts('function f<T>(a: T): T', 'function f<T extends string>(a: T): T').class).toBe('breaking');
  });

  it('does not report a constraint that still admits every type it did', () => {
    // tsc: both compile. Widening a constraint, and removing it, only ever accept more.
    expect(ts('function f<T extends string>(a: T): T', 'function f<T extends string | number>(a: T): T').class).toBe('non-breaking');
    expect(ts('function f<T extends string>(a: T): T', 'function f<T>(a: T): T').class).toBe('non-breaking');
    // A union written in the other order is the same set.
    expect(ts('function f<T extends string | number>(a: T): T', 'function f<T extends number | string>(a: T): T').class).toBe('non-breaking');
  });

  it('reads the explicit type-argument counts a list admits', () => {
    // tsc: `f<string>("a")` → TS2558 Expected 2 type arguments, but got 1.
    const added = ts('function f<T>(a: T): T', 'function f<T, U>(a: T): T');
    expect(added.class).toBe('breaking');
    expect(added.ruleCodes).toEqual(['type-param-narrowed']);
    // tsc: `f<string, number>("a")` → TS2558 Expected 1 type arguments, but got 2.
    expect(ts('function f<T, U>(a: T): T', 'function f<T>(a: T): T').class).toBe('breaking');
    // tsc: `f<string>("a")` → TS2558 Expected 0 type arguments, but got 1.
    expect(ts('function f<T>(a: number): void', 'function f(a: number): void').class).toBe('breaking');
    // tsc: compiles — a DEFAULT means the old count is still legal.
    expect(ts('function f<T>(a: T): T', 'function f<T, U = string>(a: T): T').class).toBe('non-breaking');
    // tsc: compiles — a caller may always omit type arguments entirely, so gaining a list that
    // nobody was writing breaks nobody.
    expect(ts('function f(a: number): void', 'function f<T>(a: number): void').class).toBe('non-breaking');
  });

  it('withholds on a changed default, and says why it cannot be proven', () => {
    // tsc BOTH WAYS on the same pair, which is the whole point:
    //   `const r: string | undefined = f()`  compiles — the contextual type overrides the default
    //   `const x = f(); x.toUpperCase()`     TS2339  — nothing overrides it, so the type changed
    const r = ts('function f<T = string>(): T', 'function f<T = number>(): T');
    expect(r.class).toBe('potentially-breaking');
    expect(r.ruleCodes).toContain('signature-unprovable');
    expect(r.reasons.join(' ')).toContain('depends on the call site');
  });

  it('matches a default by NAME, so a defaulted type parameter may move', () => {
    // tsc: compiles for `f()` AND for `f<string>()`. `T` keeps its default and only moved; the
    // position it moved to is the arity rule's business, and the arity still admits one argument.
    // Matched by POSITION this read as "T lost its default" and was withheld.
    const r = ts('function f<T = string>(): T', 'function f<U, T = string>(): T');
    expect(r.class).toBe('non-breaking');
    expect(r.ruleCodes).toEqual([]);
  });

  it('reads a type-parameter list written with nesting, a default, or a modifier', () => {
    expect(parseSignature('function f<T extends Array<string>>(a: T)', 'TypeScript').typeParams)
      .toEqual([{ name: 'T', constraint: 'Array<string>' }]);
    // A function-type default holds its own `=>` and its own parens; neither ends the list.
    expect(parseSignature('function f<T = (a: string) => number>(fn: T)', 'TypeScript').typeParams)
      .toEqual([{ name: 'T', default: '(a: string) => number' }]);
    expect(parseSignature('function f<const T>(a: T)', 'TypeScript').typeParams).toEqual([{ name: 'T' }]);
    expect(parseSignature('function f<T extends keyof U, U>(a: T)', 'TypeScript').typeParams)
      .toEqual([{ name: 'T', constraint: 'keyof U' }, { name: 'U' }]);
    // No list at all stays absent rather than becoming an empty one, so nothing compares.
    expect(parseSignature('function f(a: number)', 'TypeScript').typeParams).toBeUndefined();
  });
});

describe('isImplementableDeclaration reads the owner when it is given one (issue #882)', () => {
  it('calls a concrete class\'s member NOT implementable', () => {
    // A concrete class's overload head is body-less and keyword-less — exactly the shape read as
    // implementable — so narrowing its return was reported `breaking` / `return-type-narrowed`,
    // an `error`-severity enforceable code, for an edit no implementer can break on.
    expect(isImplementableDeclaration('public static parse(a: string): string | number;', 'class')).toBe(false);
    expect(isImplementableDeclaration('parse(a: string): string | number;', 'class')).toBe(false);
  });

  it('still calls an interface or abstract member implementable', () => {
    expect(isImplementableDeclaration('find(id: string): string;', 'interface')).toBe(true);
    expect(isImplementableDeclaration('run(cmd: string): void;', 'abstract-class')).toBe(true);
    // `abstract` wins over the owner's kind: an abstract member of a class someone declared
    // concrete is still a declaration an implementer must match.
    expect(isImplementableDeclaration('abstract run(cmd: string): void;', 'class')).toBe(true);
  });

  it('changes nothing when the owner is not given', () => {
    // The old reading stands without a kind, so no answer moves for a declaration whose owner this
    // reader does not know.
    expect(isImplementableDeclaration('public static parse(a: string): string | number;')).toBe(true);
    expect(isImplementableDeclaration('export function parse(a: string): string | number;')).toBe(false);
  });

  it('reports a concrete member\'s narrowed return as unproven, not as narrowed', () => {
    const r = classifySignatureChange('go(): string | number;', 'go(): string;', 'TypeScript', 'class');
    expect(r.class).toBe('potentially-breaking');
    expect(r.ruleCodes).toEqual(['signature-unprovable']);
    const iface = classifySignatureChange('go(): string | number;', 'go(): string;', 'TypeScript', 'interface');
    expect(iface.class).toBe('breaking');
    expect(iface.ruleCodes).toEqual(['return-type-narrowed']);
  });
});
