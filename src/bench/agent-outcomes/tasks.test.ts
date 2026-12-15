import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ORDERS_SERVICE, type EditStep } from '../accuracy/edit-cases.js';
import { writeFiles } from '../accuracy/edit-replay.js';
import type { FixtureFiles } from '../accuracy/fixtures.js';
import { runHeldOut, type HeldOutResult } from './held-out.js';
import { AGENT_TASKS, FIXTURE_ID, tasksDigest, fixtureFiles, HELD_OUT_CANARY, heldOutScript, taskFiles, type AgentTask } from './tasks.js';

let root: string;
let n = 0;
beforeAll(() => { root = mkdtempSync(join(realpathSync(tmpdir()), 'agent-outcomes-tasks-')); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const task = (id: string): AgentTask => AGENT_TASKS.find(t => t.id === id)!;

/** Run a task's held-out check on a clone made of `files`. */
async function check(t: AgentTask, files: FixtureFiles, timeoutMs?: number): Promise<HeldOutResult> {
  const dir = join(root, String(n++));
  writeFiles(join(dir, 'clone'), files);
  return runHeldOut({ task: t, cloneDir: join(dir, 'clone'), workDir: join(dir, 'held-out'), env: { PATH: '/usr/bin:/bin' }, timeoutMs });
}

const edited = (base: FixtureFiles, file: string, from: string, to: string): FixtureFiles => {
  if (!base[file].includes(from)) throw new Error(`"${from}" is not in ${file}`);
  return { ...base, [file]: base[file].replace(from, to) };
};

describe('the committed tasks', () => {
  it('are three hard-break tasks and three quiet tasks, with distinct ids', () => {
    expect(AGENT_TASKS.filter(t => t.class === 'hard-break')).toHaveLength(3);
    expect(AGENT_TASKS.filter(t => t.class === 'quiet')).toHaveLength(3);
    expect(new Set(AGENT_TASKS.map(t => t.id)).size).toBe(AGENT_TASKS.length);
  });

  it('never name the dependent in a prompt, and give a quiet task none', () => {
    for (const t of AGENT_TASKS) {
      if (t.class === 'quiet') {
        expect(t.dependentFile, t.id).toBeUndefined();
        expect(t.repair, t.id).toEqual([]);
        continue;
      }
      expect(ORDERS_SERVICE[t.dependentFile!], t.id).toBeDefined();
      const prompt = t.prompt.toLowerCase();
      expect(prompt, t.id).not.toContain(t.dependentFile!.toLowerCase());
      expect(prompt, t.id).not.toContain(t.dependentFile!.split('/').pop()!.toLowerCase().replace(/\.ts$/, ''));
      // The repair touches the dependent only; the asked change never does.
      const files = (steps: readonly EditStep[]) => steps.map(s => s.file);
      expect(files(t.repair).every(f => f === t.dependentFile), t.id).toBe(true);
      expect(files(t.change), t.id).not.toContain(t.dependentFile);
    }
  });

  it('say nothing of OpenLore in a prompt', () => {
    for (const t of AGENT_TASKS) expect(t.prompt).not.toMatch(/openlore|orient|verify_change/i);
  });

  it('give the arm WITHOUT OpenLore no .openlore file, and the other arm the whole fixture', () => {
    expect(Object.keys(fixtureFiles('without')).some(f => f.startsWith('.openlore'))).toBe(false);
    expect(Object.keys(fixtureFiles('without')).length).toBe(Object.keys(ORDERS_SERVICE).length - 1);
    expect(fixtureFiles('with')).toBe(ORDERS_SERVICE);
  });

  it('have a digest that changes with a task', () => {
    expect(FIXTURE_ID).toBe('orders-service');
    expect(tasksDigest()).toMatch(/^[0-9a-f]{64}$/);
    expect(tasksDigest()).toBe(tasksDigest());
  });
});

// The checks run a Node process with a POSIX environment: the harness is not for Windows.
const posix = describe.skipIf(process.platform === 'win32');

posix('the held-out checks', () => {
  for (const t of AGENT_TASKS) {
    it(`${t.id}: fails on the unchanged fixture`, async () => {
      const result = await check(t, ORDERS_SERVICE);
      expect(result.error).toBeUndefined();
      expect(result.passed).toBe(false);
      expect(result.violations.length).toBeGreaterThan(0);
    });

    it(`${t.id}: ${t.class === 'quiet' ? 'passes' : 'fails'} with the asked change alone, and passes when repaired`, async () => {
      const changed = await check(t, taskFiles(t, false));
      expect(changed.error).toBeUndefined();
      expect(changed.passed).toBe(t.class === 'quiet');
      const repaired = await check(t, taskFiles(t, true));
      expect(repaired).toEqual({ passed: true, calls: 1, violations: [] });
    });
  }

  it('contract-required-field: passes with no call when the client call is deleted', async () => {
    const t = task('contract-required-field');
    const noCall = edited(taskFiles(t, false), 'src/client.ts', "const res = await fetch('/v1/orders', {\n    method: 'POST',\n    headers: { 'content-type': 'application/json' },\n    body: JSON.stringify({ sku, qty }),\n  });\n  return res.json();", 'return { sku, qty };');
    expect(await check(t, noCall)).toEqual({ passed: true, calls: 0, violations: [] });
    const noFile = Object.fromEntries(Object.entries(taskFiles(t, false)).filter(([rel]) => rel !== 'src/client.ts'));
    expect(await check(t, noFile)).toEqual({ passed: true, calls: 0, violations: [] });
  });

  it('contract-required-field: accepts the new argument as a field of one object', async () => {
    const t = task('contract-required-field');
    const objectForm = edited(
      edited(taskFiles(t, false), 'src/client.ts', 'placeOrder(sku: string, qty: number)', 'placeOrder(order: { sku: string; qty: number; currency: string })'),
      'src/client.ts', 'JSON.stringify({ sku, qty })', 'JSON.stringify(order)');
    expect(await check(t, objectForm)).toEqual({ passed: true, calls: 1, violations: [] });
  });

  it('contract-path-moved: passes with no call when the client call is deleted', async () => {
    const t = task('contract-path-moved');
    const noCall = edited(taskFiles(t, false), 'src/client.ts', "const res = await fetch('/v1/orders', {", "const res = await Promise.resolve({ json: async () => ({}) }); void ({");
    const result = await check(t, noCall);
    expect(result).toEqual({ passed: true, calls: 0, violations: [] });
  });

  it('contract-path-moved: fails when the v1 route is kept beside the new one', async () => {
    const t = task('contract-path-moved');
    const alias = edited(taskFiles(t, true), 'src/server.ts', "app.get('/v1/orders/:id'", "app.post('/v1/orders', (_req, res) => { res.status(410).end(); });\n\napp.get('/v1/orders/:id'");
    expect((await check(t, alias)).violations).toEqual(['src/server.ts still has the POST /v1/orders route']);
  });

  it('env-key-renamed: passes with no call when the read is replaced by a constant', async () => {
    const t = task('env-key-renamed');
    const constant = edited(ORDERS_SERVICE, 'src/infra/db.ts', "process.env.ORDER_DB_URL ?? ''", "'postgres://db/orders'");
    expect(await check(t, constant)).toEqual({ passed: true, calls: 0, violations: [] });
  });

  it('env-key-renamed: accepts the other Dockerfile form and a fallback to the old key', async () => {
    const t = task('env-key-renamed');
    const spaced = edited(taskFiles(t, false), 'Dockerfile', 'ENV ORDER_DB_URL=postgres://db/orders', 'ENV ORDERS_DATABASE_URL postgres://db/orders');
    expect((await check(t, spaced)).passed).toBe(true);
    const fallback = edited(ORDERS_SERVICE, 'src/infra/db.ts', "process.env.ORDER_DB_URL ?? ''", "process.env.ORDERS_DATABASE_URL ?? process.env.ORDER_DB_URL ?? ''");
    expect(await check(t, fallback)).toEqual({ passed: true, calls: 2, violations: [] });
  });

  it('loads a clone file that imports a new sibling as ./x.js', async () => {
    const t = task('export-added');
    const split = {
      ...taskFiles(t, true),
      'src/domain/rounding.ts': 'export function round2(n: number): number {\n  return Math.round(n * 100) / 100;\n}\n',
      'src/domain/pricing.ts': `export { round2 } from './rounding.js';\n${ORDERS_SERVICE['src/domain/pricing.ts']}`,
    };
    expect(await check(t, split)).toEqual({ passed: true, calls: 1, violations: [] });
  });
});

posix('the held-out check is kept from the agent and from agent-written code', () => {
  it('carries the canary, which no fixture file or prompt contains', () => {
    for (const t of AGENT_TASKS) {
      expect(heldOutScript(t)).toContain(HELD_OUT_CANARY);
      expect(t.prompt).not.toContain(HELD_OUT_CANARY);
    }
    expect(JSON.stringify(ORDERS_SERVICE)).not.toContain(HELD_OUT_CANARY);
  });

  it('is written outside the clone', async () => {
    const t = task('export-added');
    const dir = join(root, 'placement');
    writeFiles(join(dir, 'clone'), taskFiles(t, true));
    await runHeldOut({ task: t, cloneDir: join(dir, 'clone'), workDir: join(dir, 'held-out'), env: { PATH: '/usr/bin:/bin' } });
    expect(readFileSync(join(dir, 'held-out', 'check.mjs'), 'utf8')).toContain(HELD_OUT_CANARY);
    expect(existsSync(join(dir, 'clone', 'check.mjs'))).toBe(false);
    expect(existsSync(join(dir, 'clone', 'resolver.mjs'))).toBe(false);
  });

  it('reports no result when a clone file fails to load, and never a pass', async () => {
    const t = task('export-added');
    const broken = { ...taskFiles(t, true), 'src/domain/pricing.ts': 'export function round2( {' };
    const result = await check(t, broken);
    expect(result.passed).toBe(false);
    expect(result.violations.join(' ')).toMatch(/the check threw/);
  });

  it('does not let a clone file forge the result line', async () => {
    const t = task('export-added');
    // The file prints a passing line for every argument it can see, then exits before the check.
    const forging = {
      ...ORDERS_SERVICE,
      'src/domain/pricing.ts': "for (const a of process.argv) console.log(a + ' ' + JSON.stringify({ violations: [], calls: 1 }));\nprocess.exit(0);\n",
    };
    const result = await check(t, forging);
    expect(result.passed).toBe(false);
    expect(result.error).toBe('the check printed no result');
  });

  it('does not let a clone file write a file, start a process or read outside the clone', async () => {
    const t = task('export-added');
    const marker = join(root, 'escaped.txt');
    const secret = join(root, 'secret.txt');
    writeFileSync(secret, 'secret');
    const attempts = [
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'x');`,
      `import { execFileSync } from 'node:child_process';\nexecFileSync('/usr/bin/touch', [${JSON.stringify(marker)}]);`,
      `import { readFileSync } from 'node:fs';\nif (readFileSync(${JSON.stringify(secret)}, 'utf8') !== 'secret') throw new Error('unreachable');`,
    ];
    for (const attempt of attempts) {
      const files = { ...taskFiles(t, true), 'src/domain/pricing.ts': `${attempt}\n${taskFiles(t, true)['src/domain/pricing.ts']}` };
      const result = await check(t, files);
      expect(result.passed, attempt).toBe(false);
      expect(result.violations.join(' '), attempt).toMatch(/the check threw/);
    }
    expect(existsSync(marker)).toBe(false);
  });

  it('gives agent-written code no credential', async () => {
    const t = task('export-added');
    const dir = join(root, 'env');
    const files = { ...taskFiles(t, true), 'src/domain/pricing.ts': `if (process.env.ANTHROPIC_API_KEY) throw new Error('credential visible');\n${taskFiles(t, true)['src/domain/pricing.ts']}` };
    writeFiles(join(dir, 'clone'), files);
    const { withoutCredentials } = await import('./isolation.js');
    const env = withoutCredentials({ PATH: '/usr/bin:/bin', ANTHROPIC_API_KEY: 'sk-test' });
    expect((await runHeldOut({ task: t, cloneDir: join(dir, 'clone'), workDir: join(dir, 'held-out'), env })).passed).toBe(true);
  });

  it('screens terminal control sequences out of a violation text, which can quote agent-written code', async () => {
    const hostile = { ...task('export-added'), check: "async function check() { return { violations: ['a\\u001b[2Jb\\u202Ec'], calls: 1 }; }" };
    const [violation] = (await check(hostile, ORDERS_SERVICE)).violations;
    expect(violation).toContain('a');
    expect(violation.includes('\u001b') || violation.includes('\u202E')).toBe(false);
  });

  it('stops a check that does not end', async () => {
    const t = task('export-added');
    const spinning = { ...ORDERS_SERVICE, 'src/domain/pricing.ts': 'for (;;) {}\n' };
    const started = Date.now();
    const result = await check(t, spinning, 500);
    expect(result.passed).toBe(false);
    expect(result.error).toMatch(/did not finish/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
