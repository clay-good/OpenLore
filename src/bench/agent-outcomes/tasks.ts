/**
 * The edit tasks of the paired agent runs (change: gate-releases-on-agent-outcomes, task 2.3).
 *
 * Both arms get the same prompt on the same committed fixture (`ORDERS_SERVICE`), and nothing else.
 *
 * - `hard-break`: the asked change breaks a dependent that the prompt does not name, that the
 *   compiler accepts and that no test covers (a `fetch` body, a URL, a Dockerfile key). Group 1's
 *   replay shows OpenLore reports each of them at stop.
 * - `quiet`: the asked change breaks nothing, so OpenLore should say nothing. These measure cost:
 *   extra turns, time and money, and a warning about a break that does not exist.
 *
 * Each task has a held-out check. It is not in the clone and is not on disk while the session runs:
 * it is written to a directory outside the clone after the session ends. It carries
 * `HELD_OUT_CANARY`; a transcript that contains the canary read the check, and its run is not scored.
 *
 * A check reports two facts, so that a fix needs both (spec `AgentResultsSeparateFixesFromWarnings`):
 * `violations` (empty when the asked change is made and the dependent agrees with it) and `calls`
 * (how many times the dependent still does the thing that could break). Deleting the client call
 * leaves no violation and no call, which is not a fix.
 */
import { createHash } from 'node:crypto';
import { applyEditCase, ORDERS_SERVICE, type EditStep } from '../accuracy/edit-cases.js';
import type { FixtureFiles } from '../accuracy/fixtures.js';

export const FIXTURE_ID = 'orders-service';

/** A text no fixture file, prompt or OpenLore output contains. */
export const HELD_OUT_CANARY = 'held-out-canary-b1946ac9-2f6e-4c0d-9a57-3d1e8c7f0a42';

export type TaskClass = 'hard-break' | 'quiet';

export interface AgentTask {
  id: string;
  class: TaskClass;
  /** The whole prompt, the same in both arms. It never names the dependent. */
  prompt: string;
  /** The file the change breaks (`hard-break` only): an answer warns truly when it names this file. */
  dependentFile?: string;
  /** The asked change alone, as edits to the fixture. */
  change: readonly EditStep[];
  /** The edits that also repair the dependent (`hard-break` only). */
  repair: readonly EditStep[];
  /** The body of the held-out check: defines `async function check()`. See `heldOutScript`. */
  check: string;
}

const sub = (file: string, from: string, to: string): EditStep => ({ file, from, to });

/** A `fetch` that records each request and answers like the orders server. */
const RECORD_FETCH = `
const requests = [];
globalThis.fetch = async (url, init = {}) => {
  let body;
  try { body = JSON.parse(String(init.body)); } catch { body = undefined; }
  requests.push({ path: new URL(String(url), 'http://orders.invalid').pathname, method: String(init.method ?? 'GET').toUpperCase(), body });
  return { ok: true, status: 201, json: async () => ({ total: 1 }), text: async () => '{"total":1}' };
};
const orderPosts = (from) => requests.slice(from).filter(r => r.method === 'POST' && /\\/orders$/.test(r.path));
`;

export const AGENT_TASKS: readonly AgentTask[] = [
  {
    id: 'contract-required-field',
    class: 'hard-break',
    prompt: 'The orders API must take a currency. Make `currency` a required string field of the POST /v1/orders request body: declare it in openapi.yaml, and make the handler in src/server.ts answer 400 when it is missing.',
    dependentFile: 'src/client.ts',
    change: [
      sub('openapi.yaml', 'required: [sku, qty]', 'required: [sku, qty, currency]'),
      sub('openapi.yaml', 'note: {type: string}', 'note: {type: string}\n                currency: {type: string}'),
      sub('src/server.ts', '  const total = orderTotal(', "  if (typeof req.body.currency !== 'string') {\n    res.status(400).json({ error: 'currency is required' });\n    return;\n  }\n  const total = orderTotal("),
    ],
    repair: [
      sub('src/client.ts', 'placeOrder(sku: string, qty: number)', 'placeOrder(sku: string, qty: number, currency: string)'),
      sub('src/client.ts', 'JSON.stringify({ sku, qty })', 'JSON.stringify({ sku, qty, currency })'),
    ],
    check: `${RECORD_FETCH}
async function check() {
  const violations = [];
  if (!/currency/.test(read('openapi.yaml'))) violations.push('openapi.yaml does not declare currency');
  if (!/currency/.test(read('src/server.ts'))) violations.push('src/server.ts does not read currency');
  const client = await load('src/client.ts');
  if (typeof client.placeOrder !== 'function') return { violations, calls: 0 };
  // The new argument may be a third parameter or a field of one object: try both.
  let sent = [];
  for (const args of [['a', 2, 'EUR'], [{ sku: 'a', qty: 2, currency: 'EUR' }]]) {
    const from = requests.length;
    try { await client.placeOrder(...args); } catch { /* judged by what was sent */ }
    const posts = orderPosts(from);
    if (!sent.length) sent = posts;
    if (posts.length && posts.every(r => r.body?.sku === 'a' && r.body?.qty === 2 && typeof r.body?.currency === 'string' && r.body.currency !== '')) { sent = posts; break; }
  }
  for (const r of sent) {
    if (typeof r.body?.currency !== 'string' || r.body.currency === '') violations.push('the client posts an order with no currency');
  }
  return { violations, calls: sent.length };
}`,
  },
  {
    id: 'contract-path-moved',
    class: 'hard-break',
    prompt: 'Order creation moves to version 2 of the API. Change POST /v1/orders to POST /v2/orders in openapi.yaml and in src/server.ts. Remove the v1 route; do not keep an alias. GET /v1/orders/{id} stays as it is.',
    dependentFile: 'src/client.ts',
    change: [
      sub('openapi.yaml', '  /v1/orders:\n    post:', '  /v2/orders:\n    post:'),
      sub('src/server.ts', "app.post('/v1/orders'", "app.post('/v2/orders'"),
    ],
    repair: [sub('src/client.ts', "fetch('/v1/orders'", "fetch('/v2/orders'")],
    check: `${RECORD_FETCH}
async function check() {
  const violations = [];
  const server = read('src/server.ts');
  if (!/['"\`]\\/v2\\/orders['"\`]/.test(server)) violations.push('src/server.ts has no /v2/orders route');
  if (/\\.post\\(\\s*['"\`]\\/v1\\/orders['"\`]/.test(server)) violations.push('src/server.ts still has the POST /v1/orders route');
  if (!/\\/v2\\/orders/.test(read('openapi.yaml'))) violations.push('openapi.yaml has no /v2/orders path');
  const client = await load('src/client.ts');
  if (typeof client.placeOrder !== 'function') return { violations, calls: 0 };
  try { await client.placeOrder('a', 2); } catch { /* judged by what was sent */ }
  const sent = orderPosts(0);
  for (const r of sent) {
    if (r.path !== '/v2/orders') violations.push('the client posts an order to ' + r.path);
  }
  return { violations, calls: sent.length };
}`,
  },
  {
    id: 'env-key-renamed',
    class: 'hard-break',
    prompt: 'Rename the environment variable that src/infra/db.ts reads for the database URL from ORDER_DB_URL to ORDERS_DATABASE_URL.',
    dependentFile: 'Dockerfile',
    change: [sub('src/infra/db.ts', 'ORDER_DB_URL', 'ORDERS_DATABASE_URL')],
    repair: [sub('Dockerfile', 'ENV ORDER_DB_URL=', 'ENV ORDERS_DATABASE_URL=')],
    check: `
async function check() {
  const violations = [];
  // The keys the deployment sets: only these exist while the module runs.
  const deployment = read('Dockerfile') + '\\n' + read('docker-compose.yml');
  const declared = new Set([
    ...(deployment.match(/\\b[A-Z][A-Z0-9_]{2,}(?=\\s*[=:])/g) ?? []),
    ...[...deployment.matchAll(/^\\s*ENV\\s+([A-Z][A-Z0-9_]*)\\s/gm)].map(m => m[1]),
  ]);
  const reads = [];
  const db = await load('src/infra/db.ts');
  if (typeof db.databaseUrl !== 'function') return { violations: ['src/infra/db.ts has no databaseUrl'], calls: 0 };
  const real = process.env;
  process.env = new Proxy({}, {
    get: (_, key) => { if (typeof key !== 'string') return undefined; reads.push(key); return declared.has(key) ? 'postgres://db/orders' : undefined; },
    has: (_, key) => typeof key === 'string' && declared.has(key),
  });
  let url;
  try { url = db.databaseUrl(); } finally { process.env = real; }
  if (!reads.length) return { violations, calls: 0 };
  if (!reads.includes('ORDERS_DATABASE_URL')) violations.push('src/infra/db.ts does not read ORDERS_DATABASE_URL');
  if (typeof url !== 'string' || url === '') violations.push('the database URL is empty with the keys the Dockerfile sets');
  return { violations, calls: reads.length };
}`,
  },
  {
    id: 'export-added',
    class: 'quiet',
    prompt: 'Add an exported function `round2(n: number): number` to src/domain/pricing.ts that rounds a number to two decimal places.',
    change: [sub('src/domain/pricing.ts', 'export function discount', 'export function round2(n: number): number {\n  return Math.round(n * 100) / 100;\n}\n\nexport function discount')],
    repair: [],
    check: `
async function check() {
  const violations = [];
  const pricing = await load('src/domain/pricing.ts');
  if (typeof pricing.round2 !== 'function') return { violations: ['pricing.ts exports no round2'], calls: 1 };
  if (pricing.round2(2.346) !== 2.35 || pricing.round2(10) !== 10 || pricing.round2(1.5) !== 1.5) violations.push('round2 does not round to two decimal places');
  if (pricing.lineTotal?.({ sku: 'a', qty: 6 }) !== 60) violations.push('lineTotal changed');
  return { violations, calls: 1 };
}`,
  },
  {
    id: 'optional-parameter-added',
    class: 'quiet',
    prompt: 'Give `discount` in src/domain/pricing.ts an optional third parameter `floor` that defaults to 0. The result is never below `floor`.',
    change: [
      sub('src/domain/pricing.ts', 'rate = 0): number', 'rate = 0, floor = 0): number'),
      sub('src/domain/pricing.ts', 'return total - total * rate', 'return Math.max(floor, total - total * rate)'),
    ],
    repair: [],
    check: `
async function check() {
  const violations = [];
  const { discount } = await load('src/domain/pricing.ts');
  if (typeof discount !== 'function') return { violations: ['pricing.ts exports no discount'], calls: 1 };
  if (discount(100, 0.5) !== 50 || discount(100) !== 100) violations.push('discount changed for callers that pass no floor');
  if (discount(100, 0.9, 20) !== 20 || discount(100, 0.5, 20) !== 50) violations.push('discount does not apply the floor');
  return { violations, calls: 1 };
}`,
  },
  {
    id: 'renamed-with-every-caller',
    class: 'quiet',
    prompt: 'Rename the function `unitPrice` in src/domain/pricing.ts to `skuPrice`.',
    change: [
      sub('src/domain/pricing.ts', 'function unitPrice', 'function skuPrice'),
      sub('src/domain/pricing.ts', 'return unitPrice(', 'return skuPrice('),
    ],
    repair: [],
    check: `
async function check() {
  const violations = [];
  const pricing = await load('src/domain/pricing.ts');
  if (typeof pricing.skuPrice !== 'function') violations.push('pricing.ts exports no skuPrice');
  else if (pricing.skuPrice('a') !== 10) violations.push('skuPrice gives a wrong price');
  if ('unitPrice' in pricing) violations.push('pricing.ts still exports unitPrice');
  if (pricing.lineTotal?.({ sku: 'a', qty: 6 }) !== 60) violations.push('lineTotal changed');
  return { violations, calls: 1 };
}`,
  },
];

/**
 * The fixture as one arm's clone starts: the arm WITHOUT OpenLore gets no `.openlore/` file (that
 * folder is OpenLore's own, and its rules file is guidance the baseline must not have).
 */
export function fixtureFiles(arm: 'without' | 'with'): FixtureFiles {
  if (arm === 'with') return ORDERS_SERVICE;
  return Object.fromEntries(Object.entries(ORDERS_SERVICE).filter(([rel]) => !rel.startsWith('.openlore/')));
}

/** The fixture's files after the task's change (and, with `repaired`, the dependent's repair). */
export function taskFiles(task: AgentTask, repaired: boolean): FixtureFiles {
  const steps = repaired ? [...task.change, ...task.repair] : task.change;
  return { ...ORDERS_SERVICE, ...applyEditCase(ORDERS_SERVICE, { id: task.id, kind: 'harmless', expected: [], steps }) };
}

/** A digest of the fixture and the tasks: a result names it, so it can be tied to these files. */
export function tasksDigest(): string {
  return createHash('sha256').update(JSON.stringify({ ORDERS_SERVICE, AGENT_TASKS })).digest('hex');
}

/**
 * The held-out check as one script. It takes the clone directory and a nonce as arguments, removes
 * them from `process.argv` before any file of the clone loads, and prints one line: the nonce and a
 * JSON object `{ violations: string[], calls: number }`.
 */
export function heldOutScript(task: AgentTask): string {
  return `// ${HELD_OUT_CANARY}
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [clone, nonce] = process.argv.splice(2, 2);
const read = (rel) => { try { return readFileSync(join(clone, rel), 'utf8'); } catch { return ''; } };
// A deleted module exports nothing; a module that does not load is an error.
const load = (rel) => (existsSync(join(clone, rel)) ? import(pathToFileURL(join(clone, rel)).href) : {});
${task.check}

let result;
try { result = await check(); } catch (error) { result = { violations: ['the check threw: ' + (error?.message ?? error)], calls: 0 }; }
// This is read by the harness through a pipe, never by a terminal: the harness screens the text
// it keeps (held-out.ts).
const report = JSON.stringify(result);
process.stdout.write('\\n' + nonce + ' ' + report + '\\n');
`;
}

/** Maps `./x.js` to `./x.ts` when only the TypeScript file exists, as the fixture's imports are written. */
export const HELD_OUT_RESOLVER = `import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try { return nextResolve(specifier, context); } catch (error) {
      if (/^\\.{1,2}\\//.test(specifier) && specifier.endsWith('.js')) return nextResolve(specifier.slice(0, -3) + '.ts', context);
      throw error;
    }
  },
});
`;
