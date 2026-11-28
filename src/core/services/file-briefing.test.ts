/**
 * The first-touch briefing (change: add-first-touch-file-briefing, tasks 1.1–1.3), on a real
 * analyzed fixture repository: every line kind for a file that has it, nothing for a file without,
 * served symbols left out, and a changed file reduced to the stale line and its anchored records.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBriefingFixture } from './file-briefing-fixture.js';
import { renderFileBriefing, MAX_BRIEFING_LINES, MAX_LINE_CHARS, type FileBriefingLine } from './file-briefing.js';
import { handleRecordDecision } from './mcp-handlers/decisions.js';
import { handleRemember } from './mcp-handlers/memory.js';
import { updateDecisionStore } from '../decisions/store.js';
import { updateMemoryStore } from '../decisions/memory-store.js';

const dirs: string[] = [];
async function fixture(): Promise<string> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'olbrief-')));
  dirs.push(root);
  await buildBriefingFixture(root);
  return root;
}
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

const kinds = (lines: FileBriefingLine[]) => lines.map(l => l.kind);
const line = (lines: FileBriefingLine[], kind: string) => lines.find(l => l.kind === kind)?.text;

/** Record a decision anchored to `files` with `status`. */
async function decision(root: string, title: string, files: string[], status: string, supersedes?: string): Promise<string> {
  const r = await handleRecordDecision(root, title, 'because', undefined, files, supersedes) as { id: string };
  await updateDecisionStore(root, s => ({ ...s, decisions: s.decisions.map(d => (d.id === r.id ? { ...d, status: status as typeof d.status } : d)) }));
  return r.id;
}

describe('renderFileBriefing on an analyzed fixture', () => {
  let root = '';
  let approved = '';
  let draft = '';
  let drifted = '';
  beforeAll(async () => {
    root = await fixture();
    approved = await decision(root, 'Keep parseConfig pure', ['src/config.ts'], 'approved');
    draft = await decision(root, 'A draft about config', ['src/config.ts'], 'draft');
    await handleRemember(root, 'parseConfig trims after the helper adds a space', [{ symbol: 'parseConfig', file: 'src/config.ts' }]);
    // A memory whose recorded hash no longer matches its symbol: drifted.
    const r = await handleRemember(root, 'SECRET-DRIFTED-TEXT loadConfig reads from disk', [{ symbol: 'loadConfig', file: 'src/config.ts' }]) as { id: string };
    drifted = r.id;
    await updateMemoryStore(root, s => ({ ...s, memories: s.memories.map(m => (m.id === drifted ? { ...m, anchors: m.anchors.map(a => ({ ...a, contentHash: '0'.repeat(64) })) } : m)) }));
  }, 120_000);

  it('states the callers in other files exactly: functions, files, and up to two caller files', async () => {
    const lines = await renderFileBriefing(root, 'src/config.ts', 'after-read');
    // runA, runA2 (src/a.ts), runB (src/b.ts), runC (src/c.ts); the test file and the same-file helper are not counted.
    expect(line(lines, 'callers')).toBe('Callers in other files: parseConfig: 4 calling functions in 3 files (src/a.ts, src/b.ts, 1 more); loadConfig: 1 calling function in 1 file (src/b.ts). Proof: resolved call edges; calls outside named functions are not counted.');
    expect(line(lines, 'callers')).not.toContain('helper');
    expect(lines.find(l => l.kind === 'callers')?.pushed).toEqual({
      kind: 'first-touch-callers', files: ['src/a.ts', 'src/b.ts'],
      symbols: [{ name: 'parseConfig', file: 'src/config.ts' }, { name: 'loadConfig', file: 'src/config.ts' }],
    });
  });

  it('names an accepted decision and a fresh memory; counts the drifted memory without its text; leaves a draft out', async () => {
    const lines = await renderFileBriefing(root, 'src/config.ts', 'after-read');
    const gov = line(lines, 'governance')!;
    expect(gov).toContain(`decision ${approved} "Keep parseConfig pure"`);
    expect(gov).toContain('"parseConfig trims after the helper adds a space"');
    expect(gov).not.toContain(draft);
    expect(line(lines, 'governance-withheld')).toBe('1 anchored decision or memory on this file is drifted or orphaned, so its text is not shown; `recall` lists them.');
    expect(lines.map(l => l.text).join('\n')).not.toContain('SECRET-DRIFTED-TEXT');
  });

  it('leaves a superseded decision out', async () => {
    const r2 = await mkdtempRoot();
    const old = await decision(r2, 'Old config rule', ['src/config.ts'], 'approved');
    await decision(r2, 'New config rule', ['src/config.ts'], 'approved', old);
    const gov = line(await renderFileBriefing(r2, 'src/config.ts', 'after-read'), 'governance')!;
    expect(gov).toContain('"New config rule"');
    expect(gov).not.toContain(old);
  }, 120_000);

  it('states the served route with its indexed HTTP caller', async () => {
    const lines = await renderFileBriefing(root, 'src/server.ts', 'after-read');
    expect(line(lines, 'routes')).toBe('Serves GET /orders/:id (getOrder: 1 HTTP call site in 1 file of this repository reaches it). Proof: the route inventory and HTTP call edges; calls outside named functions or this repository are not counted.');
  });

  it('states a symbol used from another package', async () => {
    const lines = await renderFileBriefing(root, 'packages/lib/src/util.ts', 'after-read');
    expect(line(lines, 'packages')).toBe('Used from other packages: shared: 1 file in 1 package (packages/app). Proof: resolved call edges; calls outside named functions are not counted. A package is the nearest package.json.');
  });

  it('a caller in the same package is not a package line', async () => {
    expect(kinds(await renderFileBriefing(root, 'src/config.ts', 'after-read'))).not.toContain('packages');
  });

  it('at before-edit only: the asserting test file, or that none asserts', async () => {
    expect(line(await renderFileBriefing(root, 'src/config.ts', 'before-edit'), 'tests')).toBe('Tests that assert on its symbols: src/config.test.ts. Proof: asserts-on test evidence.');
    expect(kinds(await renderFileBriefing(root, 'src/config.ts', 'after-read'))).not.toContain('tests');
    expect(line(await renderFileBriefing(root, 'src/lonely.ts', 'before-edit'), 'tests')).toBe('No recognized test asserts on its symbols (1 symbol checked). Proof: test evidence from the index.');
  });

  it('a file with nothing to say returns nothing', async () => {
    expect(await renderFileBriefing(root, 'src/lonely.ts', 'after-read')).toEqual([]);
  });

  it('a file not in the index returns nothing', async () => {
    writeFileSync(join(root, 'NOTES.md'), '# notes\n');
    expect(await renderFileBriefing(root, 'NOTES.md', 'before-edit')).toEqual([]);
    expect(await renderFileBriefing(root, 'src/missing.ts', 'after-read')).toEqual([]);
  });

  it('keeps every line within the limits, in the closed-list order', async () => {
    for (const f of ['src/config.ts', 'src/server.ts', 'packages/lib/src/util.ts']) {
      const lines = await renderFileBriefing(root, f, 'before-edit');
      expect(lines.length).toBeLessThanOrEqual(MAX_BRIEFING_LINES);
      for (const l of lines) expect(l.text.length).toBeLessThanOrEqual(MAX_LINE_CHARS);
      const order = ['stale', 'callers', 'governance', 'governance-withheld', 'routes', 'packages', 'tests'];
      expect(kinds(lines)).toEqual([...kinds(lines)].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
    }
  });

  it('a long line drops whole names to fit, never cuts one', async () => {
    const r = await mkdtempRoot();
    // Many callers in files with long names.
    const { writeFileSync: w, mkdirSync } = await import('node:fs');
    mkdirSync(join(r, 'src/a-very-long-directory-name-for-callers'), { recursive: true });
    for (let i = 0; i < 12; i++) {
      w(join(r, `src/a-very-long-directory-name-for-callers/caller-module-with-a-long-name-${i}.ts`),
        `import { parseConfig, loadConfig } from '../config.js';\nexport function use${i}(): string {\n  return parseConfig('x') + loadConfig('y');\n}\n`);
    }
    const { openloreAnalyze } = await import('../../api/analyze.js');
    const { withLoggerOptions } = await import('../../utils/logger.js');
    await withLoggerOptions({ quiet: true }, () => openloreAnalyze({ rootPath: r, force: true }));
    const text = line(await renderFileBriefing(r, 'src/config.ts', 'after-read'), 'callers')!;
    expect(text.length).toBeLessThanOrEqual(MAX_LINE_CHARS);
    expect(text).not.toContain('…');
    // runA, runA2, runB, runC and the 12 new callers; runB and the 12 call loadConfig.
    expect(text).toMatch(/^Callers in other files: parseConfig: 16 calling functions in 15 files[^;]*; loadConfig: 13 calling functions in 13 files[^;]*\. Proof: resolved call edges; calls outside named functions are not counted\.$/);
  }, 120_000);

  // Task 1.2.
  it('leaves out a symbol the session was already served', async () => {
    const lines = await renderFileBriefing(root, 'src/config.ts', 'after-read', { served: [{ name: 'parseConfig', file: 'src/config.ts' }] });
    expect(line(lines, 'callers')).toBe('Callers in other files: loadConfig: 1 calling function in 1 file (src/b.ts). Proof: resolved call edges; calls outside named functions are not counted.');
    // The same name in another file is another symbol: not left out.
    expect(line(await renderFileBriefing(root, 'src/config.ts', 'after-read', { served: [{ name: 'parseConfig', file: 'src/a.ts' }] }), 'callers')).toContain('parseConfig: 4');
    const both = await renderFileBriefing(root, 'src/config.ts', 'after-read', { served: [{ name: 'parseConfig', file: 'src/config.ts' }, { name: 'loadConfig', file: 'src/config.ts' }] });
    expect(kinds(both)).not.toContain('callers');
  });

  async function mkdtempRoot(): Promise<string> { return fixture(); }
});

// Task 1.3.
describe('a file changed since the index was built', () => {
  it('says so first and keeps only the anchored-record lines', async () => {
    const root = await fixture();
    const id = await decision(root, 'Keep parseConfig pure', ['src/config.ts'], 'approved');
    appendFileSync(join(root, 'src/config.ts'), '\nexport function added(): number {\n  return 2;\n}\n');
    const lines = await renderFileBriefing(root, 'src/config.ts', 'before-edit');
    expect(lines[0]).toEqual({ kind: 'stale', text: 'src/config.ts changed since the index was built, so its callers, contracts and tests are not shown; run `openlore analyze` to index it.' });
    expect(kinds(lines)).not.toContain('callers');
    expect(kinds(lines)).not.toContain('tests');
    // The decision's anchors were hashed when it was recorded: checked against the changed text, it
    // is drifted, so it is counted and its title is not served.
    expect(line(lines, 'governance-withheld')).toBe('1 anchored decision or memory on this file is drifted or orphaned, so its text is not shown; `recall` lists them.');
    expect(lines.map(l => l.text).join('\n')).not.toContain(id);
    expect(lines).toHaveLength(2);
    // An unchanged file of the same index is not stale.
    expect(kinds(await renderFileBriefing(root, 'src/a.ts', 'after-read'))).not.toContain('stale');
  }, 120_000);
});
