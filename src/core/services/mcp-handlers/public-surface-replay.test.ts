/**
 * A committed answer key for the public-surface classifier, replayed edit by edit (change:
 * parse-clients-and-types-from-syntax, task 3.1).
 *
 * Every row is one edit to one exported declaration, with the rule codes the verdict MUST carry.
 * The point is the whole path — file contents → stored signature → parsed signature → verdict —
 * not the classifier alone: the defects this change fixes were in the two STEPS before the
 * classifier (a declaration stored cut at the first brace, a return type cut again when it was
 * parsed), so a classifier-only test passed while the shipped answer was wrong.
 *
 * Discipline for a new row: a BREAK names the exact codes; a HARMLESS edit names none, and a row
 * that cannot be proven compatible belongs in the unprovable table, never in the harmless one.
 * `gate-releases-on-agent-outcomes` task 1.3 extends this table rather than starting its own.
 */
import { describe, expect, it } from 'vitest';
import { assembleSurfaceDiff } from './public-surface.js';
import { BREAKING_SURFACE_RULE_CODES, type SurfaceRuleCode } from '../../analyzer/public-surface.js';

const file = (content: string) => [{ path: 'a.ts', content, language: 'TypeScript' }];
const noRename = new Map<string, string>();

async function classify(before: string, after: string): Promise<{ codes: SurfaceRuleCode[]; classes: string[]; texts: string[] }> {
  const result = await assembleSurfaceDiff(file(before), file(after), noRename);
  return {
    codes: [...new Set(result.changes.flatMap(c => c.ruleCodes))].sort(),
    classes: result.changes.map(c => c.class),
    texts: result.changes.flatMap(c => [c.before ?? '', c.after ?? '', ...c.reasons]),
  };
}

/**
 * 13 edits that break a consumer, with the rule codes each must raise.
 *
 * A member of an exported interface or abstract class is NOT on this surface — only exported
 * top-level symbols are — so the two directions on an implementable member are keyed in
 * `public-surface.test.ts` (the classifier) and reached in production through
 * `certify_merge`, which classifies every changed symbol of the graph, members included.
 */
const BREAKS: Array<[string, string, string, SurfaceRuleCode[]]> = [
  ['an export is removed',
    'export function f(): void {}\nexport function g(): void {}\n', 'export function g(): void {}\n', ['export-removed']],
  ['an export stops being exported',
    'export function f(): void {}\n', 'function f(): void {}\n', ['export-visibility-reduced']],
  ['a required parameter is added',
    'export function f(a: number): void {}\n', 'export function f(a: number, b: string): void {}\n', ['param-required-added']],
  ['a parameter is removed',
    'export function f(a: number, b: string): void {}\n', 'export function f(a: number): void {}\n', ['param-removed']],
  ['an optional parameter becomes required',
    'export function f(a?: number): void {}\n', 'export function f(a: number): void {}\n', ['param-became-required']],
  ['a parameter type is narrowed',
    'export function f(a: string | number): void {}\n', 'export function f(a: string): void {}\n', ['param-type-narrowed']],
  ['a parameter type is narrowed away from the widest type',
    'export function f(a: unknown): void {}\n', 'export function f(a: string): void {}\n', ['param-type-narrowed']],
  ['a return type is widened',
    'export function f(): string { return ""; }\n', 'export function f(): string | null { return null; }\n', ['return-type-widened']],
  ['a return type is widened inside a generic',
    'export async function f(): Promise<{ total: number }> { return { total: 1 }; }\n',
    'export async function f(): Promise<unknown> { return 1; }\n', ['return-type-widened']],
  ['a return type is widened to the widest type',
    'export function f(): string { return ""; }\n', 'export function f(): unknown { return 1; }\n', ['return-type-widened']],
  ['a return type widens inside an array',
    'export function f(): string[] { return []; }\n', 'export function f(): (string | number)[] { return []; }\n', ['return-type-widened']],
  ['a parameter type is narrowed inside a generic',
    'export function f(a: Promise<string | number>): void {}\n', 'export function f(a: Promise<string>): void {}\n', ['param-type-narrowed']],
  ['an exported arrow adds a required parameter',
    'export const f = (a: number): void => {};\n', 'export const f = (a: number, b: string): void => {};\n', ['param-required-added']],
];

/** 11 edits a consumer survives, each of which must raise nothing at all. */
const HARMLESS: Array<[string, string, string]> = [
  ['a comment is added', 'export function f(): void {}\n', '// a note\nexport function f(): void {}\n'],
  ['the body changes', 'export function f(): number { return 1; }\n', 'export function f(): number { return 2; }\n'],
  ['the declaration is reformatted',
    'export function f(a: number, b: string): void {}\n', 'export function f(\n  a: number,\n  b: string,\n): void {}\n'],
  ['a trailing optional parameter is added',
    'export function f(a: number): void {}\n', 'export function f(a: number, b?: string): void {}\n'],
  ['a trailing parameter with a default is added',
    'export function f(a: number): void {}\n', 'export function f(a: number, b = 2): void {}\n'],
  ['a parameter type is widened',
    'export function f(a: string): void {}\n', 'export function f(a: string | number): void {}\n'],
  ['a return type is narrowed on a function',
    'export function f(): string | number { return 1; }\n', 'export function f(): string { return ""; }\n'],
  // The edit that used to raise `signature-unprovable` on a change that was not even in the type:
  // the stored signature was cut at the brace inside the generic, so both sides read `Promise<`.
  ['a return type is narrowed inside a generic',
    'export async function f(): Promise<unknown> { return 1; }\n',
    'export async function f(): Promise<{ total: number }> { return { total: 1 }; }\n'],
  ['an object return type gains a property, narrowing nothing a caller reads',
    'export function f(): unknown { return 1; }\n', 'export function f(): { total: number } { return { total: 1 }; }\n'],
  ['a destructured parameter gains a property',
    'export function f({ a }: Opts): void {}\n', 'export function f({ a, b }: Opts): void {}\n'],
  ['a new export is added next to an untouched one',
    'export function f(): void {}\n', 'export function f(): void {}\nexport function h(): void {}\n'],
];

/** Edits whose compatibility cannot be proven: `potentially-breaking`, never silently safe. */
const UNPROVABLE: Array<[string, string, string]> = [
  ['a parameter type changes to an unrelated one',
    'export function f(a: string): void {}\n', 'export function f(a: boolean): void {}\n'],
  ['a parameter loses its type annotation',
    'export function f(a: number): void {}\n', 'export function f(a): void {}\n'],
  ['a return type changes to an unrelated one',
    'export function f(): string { return ""; }\n', 'export function f(): boolean { return true; }\n'],
];

describe('public-surface answer key', () => {
  it.each(BREAKS)('break: %s', async (_label, before, after, codes) => {
    const r = await classify(before, after);
    expect(r.codes).toEqual([...codes].sort());
    expect(r.classes).toContain('breaking');
    for (const code of codes) expect(BREAKING_SURFACE_RULE_CODES).toContain(code);
  });

  it.each(HARMLESS)('harmless: %s', async (_label, before, after) => {
    const r = await classify(before, after);
    expect(r.codes.filter(c => c !== 'export-added')).toEqual([]);
    expect(r.classes.filter(c => c !== 'non-breaking')).toEqual([]);
  });

  it.each(UNPROVABLE)('unprovable: %s', async (_label, before, after) => {
    const r = await classify(before, after);
    expect(r.codes).toEqual(['signature-unprovable']);
    expect(r.classes).toContain('potentially-breaking');
  });

  it('counts 13 breaks and 11 harmless edits', () => {
    expect(BREAKS).toHaveLength(13);
    expect(HARMLESS).toHaveLength(11);
  });

  // The defect behind a false `signature-unprovable`: a type cut at a brace. No finding of the
  // whole key may show a type that stops at an unbalanced bracket.
  it('never shows a cut-off type in any signature or reason it reports', async () => {
    for (const [, before, after] of [...BREAKS.map(([a, b, c]) => [a, b, c] as const), ...HARMLESS, ...UNPROVABLE]) {
      const r = await classify(before, after);
      for (const text of r.texts) {
        const balanced = (open: string, close: string): boolean =>
          text.split(open).length === text.split(close).length;
        expect(balanced('{', '}'), `unbalanced braces in: ${text}`).toBe(true);
        expect(balanced('(', ')'), `unbalanced parentheses in: ${text}`).toBe(true);
        expect(text.endsWith('<'), `type cut at a generic in: ${text}`).toBe(false);
      }
    }
  });
});
