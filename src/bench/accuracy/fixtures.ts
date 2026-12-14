/**
 * Committed fixtures for the CI accuracy check (change: gate-releases-on-agent-outcomes, group 1).
 *
 * Each fixture is a small repository written to a temporary directory at run time, never to this
 * checkout, so OpenLore's own index never reads it. The call shapes are the ones the 2026-11-30
 * evaluation found wrong answers on (module-level calls, renamed and dynamic imports, Python
 * `_private` callers), reproduced here because the private code they came from is never committed.
 */

/** Relative path → file content. */
export type FixtureFiles = Readonly<Record<string, string>>;

/** TypeScript call shapes. The compiler's references are the truth for every one of them. */
export const TS_CALL_SHAPES: FixtureFiles = {
  'package.json': JSON.stringify({ name: 'call-shapes', private: true, type: 'module' }, null, 2) + '\n',
  'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, noEmit: true } }, null, 2) + '\n',
  // Called only from a module-level array: 3.9.0 confirmed a helper like this dead and safe.
  'src/rules/check.ts': [
    'export function matches(pattern: string, text: string): boolean {',
    '  return text.includes(pattern);',
    '}',
    '',
  ].join('\n'),
  'src/rules/table.ts': [
    "import { matches } from './check.js';",
    '',
    'export const RULES = [',
    "  { id: 'todo', test: (t: string) => matches('TODO', t) },",
    "  { id: 'fixme', test: (t: string) => matches('FIXME', t) },",
    "  { id: 'hack', test: (t: string) => matches('HACK', t) },",
    '];',
    '',
    'export function firstRule(text: string): string | undefined {',
    '  return RULES.find(r => r.test(text))?.id;',
    '}',
    '',
  ].join('\n'),
  // Renamed import, a re-export barrel, a namespace import, and a generic call.
  'src/lib/format.ts': [
    'export function pad(value: string, width: number): string {',
    "  return value.padStart(width, ' ');",
    '}',
    '',
    'export function parse<T>(raw: string): T {',
    '  return JSON.parse(raw) as T;',
    '}',
    '',
  ].join('\n'),
  'src/lib/index.ts': "export { pad, parse } from './format.js';\n",
  'src/lib/math.ts': [
    'export function clamp(n: number, lo: number, hi: number): number {',
    '  return Math.min(hi, Math.max(lo, n));',
    '}',
    '',
    'export const square = (n: number): number => n * n;',
    '',
  ].join('\n'),
  // A function loaded by a destructured dynamic import.
  'src/plugins/loader.ts': [
    'export function loadPlugin(name: string): string {',
    '  return `plugin:${name}`;',
    '}',
    '',
  ].join('\n'),
  // Methods called through an instance and through the class.
  // `this.log()` reaches a method declared on the parent class (round 4 review).
  'src/service.ts': [
    'class Base {',
    '  protected log(item: string): void {',
    '    console.log(item);',
    '  }',
    '}',
    '',
    'export class Store extends Base {',
    '  private readonly items: string[] = [];',
    '',
    '  static create(): Store {',
    '    return new Store();',
    '  }',
    '',
    '  add(item: string): number {',
    '    this.log(item);',
    '    this.items.push(item);',
    '    return this.count();',
    '  }',
    '',
    '  count(): number {',
    '    return this.items.length;',
    '  }',
    '}',
    '',
  ].join('\n'),
  // Used only as a value: passed as a callback, and held in an object. A use, not a call.
  'src/handlers.ts': [
    'export function onEvent(name: string): string {',
    '  return name.toUpperCase();',
    '}',
    '',
    'export function upper(values: string[]): string[] {',
    '  return values.map(onEvent);',
    '}',
    '',
    'export function onClose(): void {',
    '  // closes nothing',
    '}',
    '',
    'export const HANDLERS = { close: onClose };',
    '',
  ].join('\n'),
  // A module whose only call is a top-level statement.
  'src/boot.ts': [
    'let started = false;',
    '',
    'export function init(): void {',
    '  started = true;',
    '}',
    '',
    'init();',
    '',
    'export function isStarted(): boolean {',
    '  return started;',
    '}',
    '',
  ].join('\n'),
  'src/main.ts': [
    "import { pad as leftPad, parse } from './lib/index.js';",
    "import * as math from './lib/math.js';",
    "import { firstRule } from './rules/table.js';",
    "import { Store } from './service.js';",
    "import { upper, HANDLERS } from './handlers.js';",
    "import { isStarted } from './boot.js';",
    "import { label as enLabel } from './labels/en.js';",
    '',
    'export async function main(argv: string[]): Promise<string> {',
    "  const { loadPlugin } = await import('./plugins/loader.js');",
    '  const store = Store.create();',
    "  store.add(loadPlugin('x'));",
    '  const n = math.clamp(math.square(argv.length), 0, 10);',
    "  const rule = firstRule(argv.join(' ')) ?? 'none';",
    "  const cfg = parse<{ width: number }>('{\"width\":4}');",
    '  HANDLERS.close();',
    "  return `${enLabel()} ${leftPad(String(n), cfg.width)} ${rule} ${upper(argv).join(',')} ${isStarted()}`;",
    '}',
    '',
    'main(process.argv.slice(2)).then(out => console.log(out));',
    '',
  ].join('\n'),
  // The same name in two files, one imported under another name: a direct renamed import (not
  // through a barrel), and a name a resolver must not bind to the wrong file (round 3 review).
  'src/labels/en.ts': ['export function label(): string {', "  return 'order';", '}', ''].join('\n'),
  'src/labels/fr.ts': ['export function label(): string {', "  return 'commande';", '}', ''].join('\n'),
  // Truly unused: an absence answer may be confirmed for it (the control).
  'src/unused.ts': [
    'export function neverCalled(): number {',
    '  return 0;',
    '}',
    '',
  ].join('\n'),
};

/**
 * Python call shapes. Python's own `ast` module is the truth: a call by name to a function defined
 * in the same file or imported from a file of the fixture, and `module.name()` after
 * `from . import module`.
 */
export const PY_CALL_SHAPES: FixtureFiles = {
  'pkg/__init__.py': '',
  // The 10-line file 3.9.0 answered wrongly: `public_target` is called by `_private_caller`.
  'pkg/core.py': [
    'def public_target(x):',
    '    return x + 1',
    '',
    '',
    'def _private_caller(y):',
    '    return public_target(y) * 2',
    '',
    '',
    'def entry():',
    '    return _private_caller(3)',
    '',
  ].join('\n'),
  // Calls made only at module level.
  'pkg/settings.py': [
    'def compute_default():',
    '    return 42',
    '',
    '',
    'def _normalize(value):',
    '    return int(value)',
    '',
    '',
    'DEFAULT = compute_default()',
    'LIMIT = _normalize("7")',
    '',
  ].join('\n'),
  // `triple` is used only as a table value: no call edge, so only the second source can show the use.
  'pkg/util.py': [
    'def double(n):',
    '    return n * 2',
    '',
    '',
    'def triple(n):',
    '    return n * 3',
    '',
    '',
    'def _never_called():',
    '    return 0',
    '',
    '',
    'OPERATIONS = {"triple": triple}',
    '',
  ].join('\n'),
  'pkg/app.py': [
    'from .core import entry',
    'from .settings import DEFAULT as default_value',
    'from . import util',
    '',
    '',
    'def run():',
    '    return entry() + default_value + util.double(2)',
    '',
  ].join('\n'),
  // A renamed import, and a call at module level.
  'pkg/cli.py': [
    'from .core import public_target as bump',
    'from .app import run',
    '',
    '',
    'def main():',
    '    return bump(run())',
    '',
    '',
    'main()',
    '',
  ].join('\n'),
};
