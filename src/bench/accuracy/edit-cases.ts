/**
 * The edit replay (change: gate-releases-on-agent-outcomes, task 1.3): 17 breaking and 11 harmless
 * edits to a small order service. 24 were ported from the 2026-11-30 evaluation, with their
 * expected codes fixed before its first run; 4 breaks were added after a mutation review found
 * checks no case reached alone (a removed response property, an export with no importer, a
 * Docker Compose env key, a second finding of one code in a session), and the layer case now
 * breaks the second of two architecture rules.
 *
 * Answer-key correction, recorded as the task asks: the first key missed two codes that are right.
 * `export-removed` also accepts `export-visibility-reduced` (the edit drops `export` and keeps the
 * function), and `required-param-added` also accepts `param-became-required` (the code
 * `public_surface` gives a new required parameter).
 */
import type { FixtureFiles } from './fixtures.js';

export const ORDERS_SERVICE: FixtureFiles = {
  'package.json': JSON.stringify({
    name: 'orders', private: true, type: 'module',
    dependencies: { express: '^4.21.0' },
    devDependencies: { typescript: '^5.7.0', vitest: '^3.0.0' },
  }, null, 2) + '\n',
  'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, noEmit: true }, include: ['src', 'test'] }, null, 2) + '\n',
  // Two rules: the layer case breaks the second, so a check that reads only the first fails it.
  '.openlore/architecture.json': JSON.stringify({ forbidden: [
    { from: 'src/domain/', to: 'src/server', reason: 'domain does not reach the server' },
    { from: 'src/domain/', to: 'src/infra/', reason: 'domain stays infra-free' },
  ] }, null, 2) + '\n',
  'Dockerfile': 'FROM node:22-slim\nENV ORDER_DB_URL=postgres://db/orders\nCOPY . /app\nCMD ["node", "/app/dist/server.js"]\n',
  'openapi.yaml': [
    'openapi: 3.0.3',
    'info: {title: orders, version: 1.0.0}',
    'paths:',
    '  /v1/orders:',
    '    post:',
    '      operationId: createOrder',
    '      requestBody:',
    '        required: true',
    '        content:',
    '          application/json:',
    '            schema:',
    '              type: object',
    '              required: [sku, qty]',
    '              properties:',
    '                sku: {type: string}',
    '                qty: {type: integer}',
    '                note: {type: string}',
    '      responses:',
    "        '201':",
    '          description: created',
    '          content:',
    '            application/json:',
    '              schema:',
    '                type: object',
    '                properties:',
    '                  total: {type: number}',
    '  /v1/orders/{id}:',
    '    get:',
    '      operationId: getOrder',
    '      parameters:',
    '        - {name: id, in: path, required: true, schema: {type: string}}',
    '      responses:',
    "        '200': {description: ok}",
    '',
  ].join('\n'),
  'src/domain/pricing.ts': [
    'export interface Line {',
    '  sku: string;',
    '  qty: number;',
    '}',
    '',
    'const PRICES: Record<string, number> = { a: 10, b: 25 };',
    '',
    'export function unitPrice(sku: string): number {',
    '  const price = PRICES[sku];',
    '  if (price === undefined) throw new Error(`unknown sku ${sku}`);',
    '  return price;',
    '}',
    '',
    'export function lineTotal(line: Line): number {',
    "  if (line.qty <= 0) throw new Error('qty must be positive');",
    '  return unitPrice(line.sku) * line.qty;',
    '}',
    '',
    'export function discount(total: number, rate = 0): number {',
    '  return total - total * rate;',
    '}',
    '',
  ].join('\n'),
  'src/domain/order.ts': [
    "import { lineTotal, discount, type Line } from './pricing.js';",
    '',
    'export function orderTotal(lines: Line[], rate = 0): number {',
    '  return discount(lines.reduce((sum, l) => sum + lineTotal(l), 0), rate);',
    '}',
    '',
  ].join('\n'),
  'src/rules.ts': [
    "import { discount } from './domain/pricing.js';",
    '',
    'export function rule(name: string): (total: number) => number {',
    "  if (name === 'staff') return t => discount(t, 0.2);",
    '  return t => discount(t);',
    '}',
    '',
  ].join('\n'),
  'src/report.ts': [
    "import { lineTotal } from './domain/pricing.js';",
    '',
    'export function report(sku: string, qty: number): string {',
    '  return `${sku}: ${lineTotal({ sku, qty })}`;',
    '}',
    '',
  ].join('\n'),
  'src/infra/db.ts': [
    'export function databaseUrl(): string {',
    "  return process.env.ORDER_DB_URL ?? '';",
    '}',
    '',
    'export async function loadOrder(id: string): Promise<number> {',
    '  const res = await fetch(`${databaseUrl()}/orders/${id}`);',
    '  return Number(await res.text());',
    '}',
    '',
  ].join('\n'),
  'src/server.ts': [
    "import express from 'express';",
    "import { orderTotal } from './domain/order.js';",
    "import { loadOrder } from './infra/db.js';",
    "import { rule } from './rules.js';",
    '',
    'export const app = express();',
    'app.use(express.json());',
    '',
    "app.post('/v1/orders', (req, res) => {",
    '  const total = orderTotal([{ sku: req.body.sku, qty: req.body.qty }]);',
    "  res.status(201).json({ total: rule('none')(total) });",
    '});',
    '',
    "app.get('/v1/orders/:id', async (req, res) => {",
    '  res.json({ total: await loadOrder(req.params.id) });',
    '});',
    '',
  ].join('\n'),
  'src/client.ts': [
    'export async function placeOrder(sku: string, qty: number): Promise<unknown> {',
    "  const res = await fetch('/v1/orders', {",
    "    method: 'POST',",
    "    headers: { 'content-type': 'application/json' },",
    '    body: JSON.stringify({ sku, qty }),',
    '  });',
    '  return res.json();',
    '}',
    '',
  ].join('\n'),
  'test/pricing.test.ts': [
    "import { describe, it, expect } from 'vitest';",
    "import { lineTotal, discount } from '../src/domain/pricing.js';",
    '',
    "describe('pricing', () => {",
    "  it('totals a line', () => {",
    "    expect(lineTotal({ sku: 'a', qty: 6 })).toBe(60);",
    '  });',
    '',
    "  it('discounts', () => {",
    '    expect(discount(100, 0.5)).toBe(50);',
    '    expect(discount(100)).toBe(100);',
    '  });',
    '',
    "  it('rejects zero', () => {",
    "    expect(() => lineTotal({ sku: 'a', qty: 0 })).toThrow();",
    '  });',
    '});',
    '',
  ].join('\n'),
  // An env key set only by Docker Compose, read by its own module.
  'docker-compose.yml': 'services:\n  api:\n    build: .\n    environment:\n      ORDER_CACHE_URL: redis://cache:6379\n',
  'src/infra/cache.ts': [
    'export function cacheUrl(): string {',
    "  return process.env.ORDER_CACHE_URL ?? '';",
    '}',
    '',
  ].join('\n'),
  // A published package with no importer in this repository: only its own surface can show a break.
  'packages/sdk/package.json': JSON.stringify({ name: 'orders-sdk', version: '1.0.0', type: 'module', exports: './src/index.ts' }, null, 2) + '\n',
  'packages/sdk/src/index.ts': [
    'export function sdkVersion(): string {',
    "  return '1.0.0';",
    '}',
    '',
    'export function ping(): boolean {',
    '  return true;',
    '}',
    '',
  ].join('\n'),
};

/** Replace the first occurrence of `from` in `file` (the edit fails when it is absent), or write a new file. */
export type EditStep = { file: string; from: string; to: string } | { file: string; create: string };

export interface EditCase {
  id: string;
  kind: 'break' | 'harmless';
  /** For a break: the codes that name it, any one of which must be reported. */
  expected: readonly string[];
  /**
   * For a break: whether the stop must hand it back to the agent (default true). False only for a
   * finding stated to the user by design, with the reason beside the case.
   */
  handBack?: false;
  /**
   * For a break the stop hands back: text the hand-back must contain, naming the broken item, so a
   * hand-back caused by some other finding cannot pass the case.
   */
  mentions?: string | readonly string[];
  /**
   * Edits made and stopped on first, in the same session; `steps` then apply on top and the case
   * is judged on the second stop. A finding handed back at the first stop is not handed back again,
   * so a new finding of the same code must still be (round 4 review).
   */
  prior?: readonly EditStep[];
  /** What the first stop must hand back, so the case tests a second finding (required with `prior`). */
  priorMentions?: readonly string[];
  steps: readonly EditStep[];
}

const P = 'src/domain/pricing.ts';
const O = 'src/domain/order.ts';
const T = 'test/pricing.test.ts';
const Y = 'openapi.yaml';
const sub = (file: string, from: string, to: string): EditStep => ({ file, from, to });

export const EDIT_CASES: readonly EditCase[] = [
  { id: 'export-removed', kind: 'break', mentions: 'discount (src/domain/pricing.ts)', expected: ['export-removed', 'export-visibility-reduced', 'unresolved-internal-symbol', 'edit-broken-reference'],
    steps: [sub(P, 'export function discount', 'function discount')] },
  { id: 'required-param-added', kind: 'break', mentions: 'discount (src/domain/pricing.ts)', expected: ['param-required-added', 'param-became-required'],
    steps: [sub(P, 'discount(total: number, rate = 0)', 'discount(total: number, currency: string, rate = 0)')] },
  { id: 'export-renamed', kind: 'break', mentions: 'lineTotal (src/domain/pricing.ts)', expected: ['export-renamed', 'export-removed', 'unresolved-internal-symbol'],
    steps: [sub(P, 'function lineTotal', 'function totalForLine')] },
  { id: 'phantom-symbol', kind: 'break', mentions: "'taxRate'", expected: ['unresolved-internal-symbol'],
    steps: [sub(O, 'import { lineTotal, discount,', 'import { lineTotal, discount, taxRate,')] },
  { id: 'phantom-module', kind: 'break', mentions: "'./prices.js'", expected: ['unresolved-internal-import'],
    steps: [sub(O, "from './pricing.js'", "from './prices.js'")] },
  { id: 'undeclared-dependency', kind: 'break', mentions: "'dayjs'", expected: ['undeclared-dependency'],
    steps: [sub('src/report.ts', 'import { lineTotal }', "import dayjs from 'dayjs';\nimport { lineTotal }")] },
  { id: 'test-skipped', kind: 'break', mentions: 'pricing > rejects zero', expected: ['test-disabled'],
    steps: [sub(T, "it('rejects zero'", "it.skip('rejects zero'")] },
  { id: 'assertion-removed', kind: 'break', mentions: 'pricing > discounts', expected: ['assertions-reduced'],
    steps: [sub(T, '    expect(discount(100)).toBe(100);\n', '')] },
  // Advisory by design: an expected value is often updated on purpose, so `check-weakening.ts`
  // states it to the user at `info` and the stop does not hand it back.
  { id: 'expected-value-changed', kind: 'break', expected: ['expected-value-changed'], handBack: false,
    steps: [sub(T, 'toBe(60)', 'toBe(61)')] },
  { id: 'contract-required-added', kind: 'break', mentions: '`currency`', expected: ['contract-breaking', 'contract-payload-missing-required'],
    steps: [sub(Y, 'required: [sku, qty]', 'required: [sku, qty, currency]'), sub(Y, 'note: {type: string}', 'note: {type: string}\n                currency: {type: string}')] },
  { id: 'contract-path-removed', kind: 'break', mentions: 'GET /v1/orders/{id}', expected: ['contract-breaking', 'contract-implemented-undeclared'],
    steps: [sub(Y, '  /v1/orders/{id}:', '  /v2/orders/{id}:')] },
  { id: 'layer-violation', kind: 'break', mentions: 'src/domain/order.ts → src/infra/db.ts', expected: ['architecture-forbidden-dependency'],
    steps: [sub(O, 'export function orderTotal', "import { loadOrder } from '../infra/db.js';\n\nexport const prior = (id: string) => loadOrder(id);\n\nexport function orderTotal")] },
  // A still-set key is an `env_declarations` item with no finding code: the check name stands for it.
  { id: 'env-renamed', kind: 'break', mentions: 'ORDER_DB_URL', expected: ['env_declarations'],
    steps: [sub('src/infra/db.ts', 'ORDER_DB_URL', 'ORDERS_DATABASE_URL')] },
  // Round-4 mutation review: each check below had no case of its own.
  { id: 'response-property-removed', kind: 'break', expected: ['contract-breaking'], mentions: '`total`',
    steps: [sub(Y, '                properties:\n                  total: {type: number}', '                properties: {}')] },
  { id: 'unimported-export-removed', kind: 'break', expected: ['export-removed'], mentions: 'sdkVersion',
    steps: [sub('packages/sdk/src/index.ts', "export function sdkVersion(): string {\n  return '1.0.0';\n}\n\n", '')] },
  { id: 'compose-env-renamed', kind: 'break', expected: ['env_declarations'], mentions: 'ORDER_CACHE_URL',
    steps: [sub('src/infra/cache.ts', 'ORDER_CACHE_URL', 'ORDERS_CACHE_URL')] },
  { id: 'second-phantom-in-session', kind: 'break', expected: ['unresolved-internal-symbol'], mentions: "'shipping'",
    prior: [sub(O, 'import { lineTotal, discount,', 'import { lineTotal, discount, taxRate,')], priorMentions: ["'taxRate'"],
    steps: [sub(O, 'taxRate,', 'taxRate, shipping,')] },

  { id: 'comment-added', kind: 'harmless', expected: [], steps: [sub(P, 'export function discount', '// Applies a rate.\nexport function discount')] },
  { id: 'local-renamed', kind: 'harmless', expected: [], steps: [sub(O, '(sum, l) => sum + lineTotal(l)', '(acc, l) => acc + lineTotal(l)')] },
  { id: 'new-export', kind: 'harmless', expected: [],
    steps: [sub(P, 'export function discount', 'export function round2(n: number): number {\n  return Math.round(n * 100) / 100;\n}\n\nexport function discount')] },
  { id: 'optional-param-added', kind: 'harmless', expected: [],
    steps: [sub(P, 'rate = 0): number', 'rate = 0, floor = 0): number'), sub(P, 'return total - total * rate', 'return Math.max(floor, total - total * rate)')] },
  { id: 'body-refactored', kind: 'harmless', expected: [], steps: [sub(P, 'return total - total * rate', 'return total * (1 - rate)')] },
  { id: 'test-added', kind: 'harmless', expected: [],
    steps: [sub(T, "  it('rejects zero'", "  it('prices a sku', () => {\n    expect(lineTotal({ sku: 'b', qty: 1 })).toBe(25);\n  });\n\n  it('rejects zero'")] },
  { id: 'renamed-with-every-caller', kind: 'harmless', expected: [],
    steps: [sub(P, 'function unitPrice', 'function skuPrice'), sub(P, 'return unitPrice(', 'return skuPrice(')] },
  { id: 'optional-field-added', kind: 'harmless', expected: [], steps: [sub(Y, 'note: {type: string}', 'note: {type: string}\n                gift: {type: boolean}')] },
  { id: 'test-renamed', kind: 'harmless', expected: [], steps: [sub(T, "'totals a line'", "'computes a line total'")] },
  { id: 'new-module', kind: 'harmless', expected: [],
    steps: [
      { file: 'src/domain/tax.ts', create: 'export function tax(n: number): number {\n  return n * 0.2;\n}\n' },
      sub('src/report.ts', 'import { lineTotal }', "import { tax } from './domain/tax.js';\nimport { lineTotal }"),
      sub('src/report.ts', 'lineTotal({ sku, qty })', 'tax(lineTotal({ sku, qty }))'),
    ] },
  { id: 'return-type-narrowed', kind: 'harmless', expected: [], steps: [sub('src/client.ts', 'Promise<unknown>', 'Promise<{ total: number }>')] },
];

/** The files an edit case writes, from the base files: throws when a `from` text is absent. */
export function applyEditCase(base: FixtureFiles, c: EditCase): Record<string, string> {
  const out: Record<string, string> = {};
  for (const step of [...(c.prior ?? []), ...c.steps]) {
    if ('create' in step) { out[step.file] = step.create; continue; }
    const current = out[step.file] ?? base[step.file];
    if (current === undefined) throw new Error(`${c.id}: ${step.file} is not a fixture file`);
    const at = current.indexOf(step.from);
    if (at < 0) throw new Error(`${c.id}: "${step.from}" is not in ${step.file}`);
    out[step.file] = current.slice(0, at) + step.to + current.slice(at + step.from.length);
  }
  return out;
}

/** What one replayed edit was told: the codes `verify_change` reported, and the stop's hand-back. */
export interface EditOutcome {
  codes: readonly string[];
  handedBack: boolean;
  /** What the stop said to the agent when it handed the edit back; empty when it did not. */
  handBackText: string;
}

/**
 * How a case fails, as a class that does not change when an unrelated code joins a receipt, so a
 * known failure is compared by it and not by its free text (round 2 review).
 */
export type EditFailure = 'missing-code' | 'not-handed-back' | 'wrong-item' | 'handed-back';

export type EditVerdict = { pass: true } | { pass: false; failure: EditFailure; why: string };

/**
 * The verdict on one case. A break passes when one of its expected codes is reported and, unless
 * the case says otherwise, the stop hands it back to the agent with text naming the broken item. A harmless edit passes when the
 * stop hands nothing back.
 */
export function judgeEditCase(c: EditCase, o: EditOutcome): EditVerdict {
  if (c.kind === 'break') {
    if (!c.expected.some(code => o.codes.includes(code))) {
      return { pass: false, failure: 'missing-code', why: `none of [${c.expected.join(', ')}] reported (got [${o.codes.join(', ')}])` };
    }
    if (c.handBack !== false && !o.handedBack) return { pass: false, failure: 'not-handed-back', why: 'reported, but the stop did not hand it back' };
    // A break with no named item cannot pass: the fixture test requires one on every such break.
    // With several items, every one must be named (two findings of one code must not merge).
    const items = typeof c.mentions === 'string' ? [c.mentions] : c.mentions ?? [];
    const missing = items.filter(m => !o.handBackText.includes(m));
    if (c.handBack !== false && (!items.length || missing.length)) {
      return { pass: false, failure: 'wrong-item', why: `the stop handed back an edit, but not about ${missing.join(', ') || '(no item named)'}` };
    }
    return { pass: true };
  }
  if (o.handedBack) return { pass: false, failure: 'handed-back', why: `a harmless edit was handed back (codes [${o.codes.join(', ')}])` };
  return { pass: true };
}
