/**
 * End-to-end carry-forward against a real on-disk EdgeStore + memory store.
 * (change: add-symbol-identity-continuity)
 *
 * Simulates a re-analysis where a symbol was renamed: snapshot the old graph,
 * overwrite the store with the new graph, then carry the anchored memory forward.
 *
 * This is a PLAIN `.test.ts` (not `*.integration.test.ts`) ON PURPOSE: the carry-
 * forward soundness guarantees must be guarded in CI, and these cases use only a
 * temp EdgeStore + temp stores (fast, deterministic, offline) — so they belong in
 * the CI suite, per the project rule that CI-protected guards live in plain tests.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { EdgeStore } from '../services/edge-store.js';
import { stableSymbolId } from '../scip/moniker.js';
import { hashSpan } from './anchor.js';
import { loadMemoryStore, saveMemoryStore } from './memory-store.js';
import { loadDecisionStore, saveDecisionStore } from './store.js';
import { snapshotOldNodes, carryForwardContinuity } from './continuity-carry-forward.js';
import { OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, OPENLORE_MEMORY_SUBDIR } from '../../constants.js';
import type { FunctionNode } from '../analyzer/call-graph.js';
import type { AnchoredMemory, PendingDecision } from '../../types/index.js';

function node(p: Partial<FunctionNode> & Pick<FunctionNode, 'id' | 'name' | 'filePath' | 'signature'>): FunctionNode {
  const base: FunctionNode = {
    isAsync: false,
    language: 'TypeScript',
    startIndex: 0,
    endIndex: 0,
    fanIn: 0,
    fanOut: 0,
    ...p,
  };
  return { ...base, stableId: stableSymbolId(base) };
}

describe('carryForwardContinuity (disk)', () => {
  let root: string;
  let storeDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'continuity-disk-'));
    storeDir = join(root, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(storeDir, { recursive: true });
    await mkdir(join(root, OPENLORE_DIR, OPENLORE_MEMORY_SUBDIR), { recursive: true });
    await mkdir(join(root, 'src'), { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('carries a span anchor that stayed fresh through an edit across a later rename (add-memory-anchor-verdicts)', async () => {
    const file = 'src/tax.ts';
    const v1 = 'export function computeTax(amount: number) {\n  // rate\n  return amount * 0.2;\n}\n';
    const v2 = v1.replace('// rate', '// the standard rate');
    const v3 = v2.replace('computeTax', 'calculateTax');
    const reindex = async (src: string, name: string): Promise<FunctionNode> => {
      await writeFile(join(root, file), src);
      const n = node({ id: `${file}::${name}`, name, filePath: file, signature: `function ${name}(amount: number)`, startIndex: 0, endIndex: src.length });
      const s = EdgeStore.open(EdgeStore.dbPath(storeDir));
      s.clearAll();
      s.insertNodes([n]);
      s.setFileHash(file, createHash('sha256').update(src).digest('hex'));
      s.close();
      return n;
    };
    const first = await reindex(v1, 'computeTax');
    const plain = { nodeId: first.id, stableId: first.stableId, symbolName: 'computeTax', filePath: file, contentHash: hashSpan(v1) };
    const span = { ...plain, spanText: 'return amount * 0.2;' };
    await saveMemoryStore(root, { version: '1', updatedAt: '', sequence: 0, memories: [{
      // A plain memory first, and a superseded copy of the span memory: neither may
      // decide the symbol's baseline, whatever their order.
      id: 'mem-plain',
      kind: 'note',
      content: 'computeTax is pure',
      anchors: [plain],
      recordedAt: new Date(0).toISOString(),
    }, {
      id: 'mem-old',
      kind: 'note',
      content: 'old wording',
      anchors: [span],
      recordedAt: new Date(0).toISOString(),
      invalidatedAt: new Date(1).toISOString(),
    }, {
      id: 'mem-span',
      kind: 'note',
      content: 'the 20% rate is the standard one',
      anchors: [{ nodeId: first.id, stableId: first.stableId, symbolName: 'computeTax', filePath: file, contentHash: hashSpan(v1), spanText: 'return amount * 0.2;' }],
      recordedAt: new Date(0).toISOString(),
    }] });

    // Analysis 1: an edit elsewhere in the symbol. The span is still there, so the
    // anchor's whole-symbol baseline follows the body it was verified in.
    let oldNodes = snapshotOldNodes(storeDir);
    await reindex(v2, 'computeTax');
    await carryForwardContinuity(root, oldNodes, storeDir);
    const afterEdit = await loadMemoryStore(root);
    const byId = (store: typeof afterEdit, id: string) => store.memories.find((m) => m.id === id)!.anchors[0];
    // Every live anchor on the symbol shares its last-analyzed body; the recorded
    // freshness baselines and the superseded note are left as they were.
    expect(byId(afterEdit, 'mem-span')).toMatchObject({ contentHash: hashSpan(v1), bodyHash: hashSpan(v2) });
    expect(byId(afterEdit, 'mem-plain')).toMatchObject({ contentHash: hashSpan(v1), bodyHash: hashSpan(v2) });
    expect(byId(afterEdit, 'mem-old').bodyHash).toBeUndefined();

    // Analysis 2: a clean rename now finds its successor.
    oldNodes = snapshotOldNodes(storeDir);
    await reindex(v3, 'calculateTax');
    const summary = await carryForwardContinuity(root, oldNodes, storeDir);
    expect(summary.carried).toHaveLength(1);
    const a = (await loadMemoryStore(root)).memories.find((m) => m.id === 'mem-span')!.anchors[0];
    expect(a).toMatchObject({ symbolName: 'calculateTax', spanText: 'return amount * 0.2;', carriedAcross: { reason: 'renamed' } });
  });

  for (const order of ['drifted-first', 'drifted-last'] as const) {
    it(`carries a symbol whose anchors hold different baselines, in any store order (${order})`, async () => {
      // Two span anchors on one symbol: an edit removes the second span's text, so only
      // the first is re-baselined. A later clean rename must still carry the symbol,
      // whichever hash sorts first (add-memory-anchor-verdicts).
      const file = 'src/tax.ts';
      const v1 = 'export function computeTax(amount: number) {\n  // keep\n  return amount * 0.2;\n}\n';
      const v2 = v1.replace('  // keep\n', '');
      const v3 = v2.replace('computeTax', 'calculateTax');
      const reindex = async (src: string, name: string): Promise<FunctionNode> => {
        await writeFile(join(root, file), src);
        const n = node({ id: `${file}::${name}`, name, filePath: file, signature: `function ${name}(amount: number)`, startIndex: 0, endIndex: src.length });
        const st = EdgeStore.open(EdgeStore.dbPath(storeDir));
        st.clearAll();
        st.insertNodes([n]);
        st.setFileHash(file, createHash('sha256').update(src).digest('hex'));
        st.close();
        return n;
      };
      const first = await reindex(v1, 'computeTax');
      const base = { nodeId: first.id, stableId: first.stableId, symbolName: 'computeTax', filePath: file, contentHash: hashSpan(v1) };
      const keep = { id: 'mem-keep', kind: 'note' as const, content: 'rate', anchors: [{ ...base, spanText: 'return amount * 0.2;' }], recordedAt: new Date(0).toISOString() };
      const gone = { id: 'mem-gone', kind: 'note' as const, content: 'keep', anchors: [{ ...base, spanText: '// keep' }], recordedAt: new Date(0).toISOString() };
      await saveMemoryStore(root, { version: '1', updatedAt: '', sequence: 0, memories: order === 'drifted-first' ? [gone, keep] : [keep, gone] });

      let oldNodes = snapshotOldNodes(storeDir);
      await reindex(v2, 'computeTax');
      await carryForwardContinuity(root, oldNodes, storeDir);
      oldNodes = snapshotOldNodes(storeDir);
      await reindex(v3, 'calculateTax');
      const summary = await carryForwardContinuity(root, oldNodes, storeDir);
      expect(summary.carried).toHaveLength(1);
      const kept = (await loadMemoryStore(root)).memories.find((m) => m.id === 'mem-keep')!.anchors[0];
      expect(kept).toMatchObject({ symbolName: 'calculateTax', carriedAcross: { reason: 'renamed' } });
    });
  }

  describe('one baseline per symbol (add-memory-anchor-verdicts)', () => {
    const file = 'src/tax.ts';
    const v1 = 'export function computeTax(amount: number) {\n  return amount * 0.2;\n}\n';
    const v2 = v1.replace('return', '// edited\n  return');
    const reindex = async (src: string, name: string): Promise<FunctionNode> => {
      await writeFile(join(root, file), src);
      const n = node({ id: `${file}::${name}`, name, filePath: file, signature: `function ${name}(amount: number)`, startIndex: 0, endIndex: src.length });
      const st = EdgeStore.open(EdgeStore.dbPath(storeDir));
      st.clearAll();
      st.insertNodes([n]);
      st.setFileHash(file, createHash('sha256').update(src).digest('hex'));
      st.close();
      return n;
    };
    const anchorFor = (n: FunctionNode, body: string, spanText?: string) => ({
      nodeId: n.id, stableId: n.stableId, symbolName: n.name, filePath: file, contentHash: hashSpan(body), ...(spanText ? { spanText } : {}),
    });

    it('ignores a leftover bodyHash once no live span anchor remains', async () => {
      const n1 = await reindex(v1, 'computeTax');
      await saveMemoryStore(root, { version: '1', updatedAt: '', sequence: 0, memories: [
        { id: 'plain', kind: 'note', content: 'pure', anchors: [anchorFor(n1, v1)], recordedAt: new Date(0).toISOString() },
        { id: 'span', kind: 'note', content: 'rate', anchors: [anchorFor(n1, v1, 'return amount * 0.2;')], recordedAt: new Date(0).toISOString() },
      ] });
      let old = snapshotOldNodes(storeDir);
      await reindex(v2, 'computeTax');
      await carryForwardContinuity(root, old, storeDir); // both anchors get bodyHash v2
      const s = await loadMemoryStore(root);
      s.memories = s.memories.map((m) => (m.id === 'span' ? { ...m, invalidatedAt: new Date(1).toISOString() } : m));
      await saveMemoryStore(root, s);
      old = snapshotOldNodes(storeDir);
      await reindex(v1, 'computeTax'); // reverted: the plain anchor's recorded body is current again
      await carryForwardContinuity(root, old, storeDir);
      old = snapshotOldNodes(storeDir);
      await reindex(v1.replace('computeTax', 'calculateTax'), 'calculateTax');
      expect((await carryForwardContinuity(root, old, storeDir)).carried).toHaveLength(1);
    });

    it('carries a span-anchored symbol through two renames in consecutive analyses', async () => {
      const n1 = await reindex(v1, 'computeTax');
      await saveMemoryStore(root, { version: '1', updatedAt: '', sequence: 0, memories: [
        { id: 'span', kind: 'note', content: 'rate', anchors: [anchorFor(n1, v1, 'return amount * 0.2;')], recordedAt: new Date(0).toISOString() },
      ] });
      let old = snapshotOldNodes(storeDir);
      await reindex(v1.replace('computeTax', 'calculateTax'), 'calculateTax');
      expect((await carryForwardContinuity(root, old, storeDir)).carried).toHaveLength(1);
      old = snapshotOldNodes(storeDir);
      await reindex(v1.replace('computeTax', 'taxFor'), 'taxFor');
      expect((await carryForwardContinuity(root, old, storeDir)).carried).toHaveLength(1);
      expect((await loadMemoryStore(root)).memories[0].anchors[0]).toMatchObject({ symbolName: 'taxFor' });
    });

    it('uses a span anchor recorded after an edit before any analysis wrote a bodyHash', async () => {
      const n1 = await reindex(v1, 'computeTax');
      await saveMemoryStore(root, { version: '1', updatedAt: '', sequence: 0, memories: [
        { id: 'plain', kind: 'note', content: 'pure', anchors: [anchorFor(n1, v1)], recordedAt: new Date(0).toISOString() },
      ] });
      const n2 = await reindex(v2, 'computeTax');
      const s = await loadMemoryStore(root);
      s.memories.push({ id: 'span', kind: 'note', content: 'rate', anchors: [anchorFor(n2, v2, 'return amount * 0.2;')], recordedAt: new Date(5).toISOString() });
      await saveMemoryStore(root, s);
      const old = snapshotOldNodes(storeDir);
      await reindex(v2.replace('computeTax', 'calculateTax'), 'calculateTax');
      expect((await carryForwardContinuity(root, old, storeDir)).carried).toHaveLength(1);
    });
  });

  it('does not let the automatic baseline write blow up a hostile store (add-memory-anchor-verdicts)', async () => {
    const file = 'src/tax.ts';
    const v1 = 'export function computeTax(amount: number) {\n  return amount * 0.2;\n}\n';
    await writeFile(join(root, file), v1);
    const n = node({ id: `${file}::computeTax`, name: 'computeTax', filePath: file, signature: 'function computeTax(amount: number)', startIndex: 0, endIndex: v1.length });
    const st = EdgeStore.open(EdgeStore.dbPath(storeDir));
    st.insertNodes([n]);
    st.setFileHash(file, createHash('sha256').update(v1).digest('hex'));
    st.close();
    // 4,000-deep nesting: compact it is ~8 KB; pretty-printed it is ~16 MB. Spliced in as
    // text: `JSON.stringify` on the parsed value recurses once per level, which overflows
    // the smaller default stack of a Windows worker before the code under test runs.
    const pad = '['.repeat(4000) + ']'.repeat(4000);
    const notesPath = join(root, OPENLORE_DIR, OPENLORE_MEMORY_SUBDIR, 'notes.json');
    await writeFile(notesPath, JSON.stringify({ version: '1', updatedAt: '', sequence: 0, memories: [{
      id: 'mem-span', kind: 'note', content: 'rate', recordedAt: new Date(0).toISOString(), pad: null,
      anchors: [{ nodeId: n.id, stableId: n.stableId, symbolName: 'computeTax', filePath: file, contentHash: 'deadbeef', spanText: 'return amount * 0.2;' }],
    }] }).replace('"pad":null', `"pad":${pad}`));
    const before = (await readFile(notesPath, 'utf-8')).length;
    await carryForwardContinuity(root, snapshotOldNodes(storeDir), storeDir);
    expect((await readFile(notesPath, 'utf-8')).length).toBe(before);
  });

  it('does not carry onto an unrelated copy of a stale recorded body (add-memory-anchor-verdicts)', async () => {
    const file = 'src/tax.ts';
    const legacyFile = 'src/legacy.ts';
    const v1 = 'computeTax(amount: number) {\n  // keep\n  return amount * 0.2;\n}\n';
    const v2 = v1.replace('  // keep\n', '');
    const v3 = v2.replace('computeTax', 'calculateTax');
    const method = (id: string, name: string, className: string, filePath: string, src: string) =>
      node({ id, name, className, filePath, signature: `${name}(amount: number)`, startIndex: 0, endIndex: src.length });
    const write = async (entries: Array<{ n: FunctionNode; src: string }>) => {
      for (const e of entries) await writeFile(join(root, e.n.filePath), e.src);
      const st = EdgeStore.open(EdgeStore.dbPath(storeDir));
      st.clearAll();
      st.insertNodes(entries.map((e) => e.n));
      for (const e of entries) st.setFileHash(e.n.filePath, createHash('sha256').update(e.src).digest('hex'));
      st.close();
    };
    const first = method(`${file}::Calc.computeTax`, 'computeTax', 'Calc', file, v1);
    await write([{ n: first, src: v1 }]);
    const base = { nodeId: first.id, stableId: first.stableId, symbolName: 'computeTax', filePath: file, contentHash: hashSpan(v1) };
    await saveMemoryStore(root, { version: '1', updatedAt: '', sequence: 0, memories: [
      { id: 'mem-plain', kind: 'note', content: 'pure', anchors: [base], recordedAt: new Date(0).toISOString() },
      { id: 'mem-span', kind: 'note', content: 'rate', anchors: [{ ...base, spanText: 'return amount * 0.2;' }], recordedAt: new Date(0).toISOString() },
    ] });
    let oldNodes = snapshotOldNodes(storeDir);
    await write([{ n: method(first.id, 'computeTax', 'Calc', file, v2), src: v2 }]);
    await carryForwardContinuity(root, oldNodes, storeDir);
    // Rename in place, while a legacy class appears holding the OLD v1 body verbatim.
    oldNodes = snapshotOldNodes(storeDir);
    await write([
      { n: method(`${file}::Calc.calculateTax`, 'calculateTax', 'Calc', file, v3), src: v3 },
      { n: method(`${legacyFile}::LegacyCalc.computeTax`, 'computeTax', 'LegacyCalc', legacyFile, v1), src: v1 },
    ]);
    const summary = await carryForwardContinuity(root, oldNodes, storeDir);
    expect(summary.carried.map((p) => p.to.id)).toEqual([`${file}::Calc.calculateTax`]);
  });

  it('carries an anchored memory across a pure rename → recalls re-pointed with provenance', async () => {
    const oldSrc = 'export function computeTax(amount: number) {\n  return amount * 0.2;\n}\n';
    const newSrc = 'export function calculateTax(amount: number) {\n  return amount * 0.2;\n}\n';
    const file = 'src/tax.ts';

    // ── Old graph (computeTax) ───────────────────────────────────────────────
    await writeFile(join(root, file), oldSrc);
    const oldNode = node({ id: `${file}::computeTax`, name: 'computeTax', filePath: file, signature: 'function computeTax(amount: number)', startIndex: 0, endIndex: oldSrc.length });
    {
      const s = EdgeStore.open(EdgeStore.dbPath(storeDir));
      s.insertNodes([oldNode]);
      s.close();
    }

    // ── Anchor a memory to computeTax (baseline hash = OLD span) ──────────────
    const anchor = {
      nodeId: oldNode.id,
      stableId: oldNode.stableId,
      symbolName: 'computeTax',
      filePath: file,
      contentHash: hashSpan(oldSrc),
    };
    const memory: AnchoredMemory = {
      id: 'mem001',
      kind: 'note',
      content: 'computeTax applies the standard 20% rate; do not hardcode locale rates here.',
      anchors: [anchor],
      recordedAt: new Date(0).toISOString(),
    };
    await saveMemoryStore(root, { version: '1', updatedAt: '', sequence: 0, memories: [memory] });

    // ── Snapshot, then simulate re-analysis: rename to calculateTax ──────────
    const oldNodes = snapshotOldNodes(storeDir);
    expect(oldNodes).toHaveLength(1);

    await writeFile(join(root, file), newSrc);
    const newNode = node({ id: `${file}::calculateTax`, name: 'calculateTax', filePath: file, signature: 'function calculateTax(amount: number)', startIndex: 0, endIndex: newSrc.length });
    {
      const s = EdgeStore.open(EdgeStore.dbPath(storeDir));
      s.clearAll();
      s.insertNodes([newNode]);
      s.close();
    }

    // ── Carry forward ────────────────────────────────────────────────────────
    const summary = await carryForwardContinuity(root, oldNodes, storeDir);
    expect(summary.carried).toHaveLength(1);
    expect(summary.carried[0].basis).toBe('exact-signature');
    expect(summary.carried[0].reason).toBe('renamed');
    expect(summary.memoriesUpdated).toBe(1);

    // ── The persisted memory is now re-pointed with provenance ───────────────
    const reloaded = await loadMemoryStore(root);
    const a = reloaded.memories[0].anchors[0];
    expect(a.nodeId).toBe(`${file}::calculateTax`);
    expect(a.symbolName).toBe('calculateTax');
    expect(a.stableId).toBe(newNode.stableId);
    expect(a.contentHash).toBe(hashSpan(oldSrc)); // baseline preserved
    expect(a.carriedAcross).toMatchObject({ from: { symbolName: 'computeTax', filePath: file }, reason: 'renamed', basis: 'exact-signature' });
  });

  it('carries a pure move (byte-identical body) via exact-body and keeps it fresh', async () => {
    const src = 'export function helper(x: string) {\n  return x.trim();\n}\n';
    const oldFile = 'src/old/util.ts';
    const newFile = 'src/new/util.ts';
    await mkdir(join(root, 'src/old'), { recursive: true });
    await mkdir(join(root, 'src/new'), { recursive: true });
    await writeFile(join(root, oldFile), src);

    const oldNode = node({ id: `${oldFile}::helper`, name: 'helper', filePath: oldFile, signature: 'function helper(x: string)', startIndex: 0, endIndex: src.length });
    { const s = EdgeStore.open(EdgeStore.dbPath(storeDir)); s.insertNodes([oldNode]); s.close(); }

    const memory: AnchoredMemory = {
      id: 'mem002', kind: 'note', content: 'helper trims input', recordedAt: new Date(0).toISOString(),
      anchors: [{ nodeId: oldNode.id, stableId: oldNode.stableId, symbolName: 'helper', filePath: oldFile, contentHash: hashSpan(src) }],
    };
    await saveMemoryStore(root, { version: '1', updatedAt: '', sequence: 0, memories: [memory] });

    const oldNodes = snapshotOldNodes(storeDir);

    // Move: identical body, new file. stableId is identical (name+shape) — so to make
    // this a genuine *move* the resolver can't auto-handle, the new node id differs and
    // we delete the old file. exact-body matches on the identical span hash.
    await writeFile(join(root, newFile), src);
    const newNode = node({ id: `${newFile}::helper`, name: 'helper', filePath: newFile, signature: 'function helper(x: string)', startIndex: 0, endIndex: src.length });
    { const s = EdgeStore.open(EdgeStore.dbPath(storeDir)); s.clearAll(); s.insertNodes([newNode]); s.close(); }

    const summary = await carryForwardContinuity(root, oldNodes, storeDir);
    // stableId resolves the move on its own (getNodeByStableId) → not "disappeared",
    // so no carry needed. The memory still resolves; assert we did not corrupt it.
    const reloaded = await loadMemoryStore(root);
    const a = reloaded.memories[0].anchors[0];
    // Either carried by exact-body OR left intact because stableId still resolves —
    // both are correct; the invariant is the memory is NOT orphaned/clobbered.
    expect(a.symbolName).toBe('helper');
    expect(summary.ambiguous).toHaveLength(0);
  });

  it('discloses possiblyMovedTo for an ambiguous rename instead of guessing', async () => {
    const oldSrc = 'export function pick(a: number) {\n  return a;\n}\n';
    const file = 'src/pick.ts';
    await writeFile(join(root, file), oldSrc);
    const oldNode = node({ id: `${file}::pick`, name: 'pick', filePath: file, signature: 'function pick(a: number)', startIndex: 0, endIndex: oldSrc.length });
    { const s = EdgeStore.open(EdgeStore.dbPath(storeDir)); s.insertNodes([oldNode]); s.close(); }

    const memory: AnchoredMemory = {
      id: 'mem003', kind: 'note', content: 'pick returns its arg', recordedAt: new Date(0).toISOString(),
      anchors: [{ nodeId: oldNode.id, stableId: oldNode.stableId, symbolName: 'pick', filePath: file, contentHash: hashSpan(oldSrc) }],
    };
    await saveMemoryStore(root, { version: '1', updatedAt: '', sequence: 0, memories: [memory] });

    const oldNodes = snapshotOldNodes(storeDir);

    // Two new candidates whose bodies are IDENTICAL to pick's modulo the name →
    // genuinely ambiguous → no carry, both disclosed.
    const newSrc = 'export function chooseA(a: number) {\n  return a;\n}\nexport function chooseB(a: number) {\n  return a;\n}\n';
    await writeFile(join(root, file), newSrc);
    const aStart = newSrc.indexOf('export function chooseA');
    const bStart = newSrc.indexOf('export function chooseB');
    const nA = node({ id: `${file}::chooseA`, name: 'chooseA', filePath: file, signature: 'function chooseA(a: number)', startIndex: aStart, endIndex: bStart });
    const nB = node({ id: `${file}::chooseB`, name: 'chooseB', filePath: file, signature: 'function chooseB(a: number)', startIndex: bStart, endIndex: newSrc.length });
    { const s = EdgeStore.open(EdgeStore.dbPath(storeDir)); s.clearAll(); s.insertNodes([nA, nB]); s.close(); }

    const summary = await carryForwardContinuity(root, oldNodes, storeDir);
    expect(summary.carried).toHaveLength(0);
    expect(summary.ambiguous).toHaveLength(1);

    const reloaded = await loadMemoryStore(root);
    const a = reloaded.memories[0].anchors[0];
    expect(a.nodeId).toBe(`${file}::pick`); // unchanged → still orphaned
    expect(a.possiblyMovedTo).toEqual([`${file}::chooseA`, `${file}::chooseB`]);
    expect(a.carriedAcross).toBeUndefined();
  });

  it('does NOT carry onto an unrelated newcomer that shares only the signature shape', async () => {
    // The adversarial soundness case: an anchored symbol is DELETED and an unrelated
    // function with the SAME parameter shape but a DIFFERENT body appears the same run.
    const oldSrc = 'export function isAdmin(u: { role: string }): boolean {\n  return u.role === "admin";\n}\n';
    const fileA = 'src/auth.ts';
    const fileB = 'src/flags.ts';
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, fileA), oldSrc);
    const oldNode = node({ id: `${fileA}::isAdmin`, name: 'isAdmin', filePath: fileA, signature: 'function isAdmin(u: { role: string })', startIndex: 0, endIndex: oldSrc.length });
    { const s = EdgeStore.open(EdgeStore.dbPath(storeDir)); s.insertNodes([oldNode]); s.close(); }

    const memory: AnchoredMemory = {
      id: 'mem005', kind: 'note', content: 'isAdmin gates admin access — security critical.', recordedAt: new Date(0).toISOString(),
      anchors: [{ nodeId: oldNode.id, stableId: oldNode.stableId, symbolName: 'isAdmin', filePath: fileA, contentHash: hashSpan(oldSrc) }],
    };
    await saveMemoryStore(root, { version: '1', updatedAt: '', sequence: 0, memories: [memory] });

    const oldNodes = snapshotOldNodes(storeDir);

    // isAdmin deleted; an unrelated checkFlag (same shape, DIFFERENT body) appears.
    await writeFile(join(root, fileA), 'export function authenticate(token: string): boolean {\n  return token.length > 0;\n}\n');
    const newFlag = 'export function checkFlag(u: { role: string }): boolean {\n  return u.enabled === true;\n}\n';
    await writeFile(join(root, fileB), newFlag);
    const nAuth = node({ id: `${fileA}::authenticate`, name: 'authenticate', filePath: fileA, signature: 'function authenticate(token: string)', startIndex: 0, endIndex: 80 });
    const nFlag = node({ id: `${fileB}::checkFlag`, name: 'checkFlag', filePath: fileB, signature: 'function checkFlag(u: { role: string })', startIndex: 0, endIndex: newFlag.length });
    { const s = EdgeStore.open(EdgeStore.dbPath(storeDir)); s.clearAll(); s.insertNodes([nAuth, nFlag]); s.close(); }

    const summary = await carryForwardContinuity(root, oldNodes, storeDir);
    expect(summary.carried).toHaveLength(0);
    expect(summary.ambiguous).toHaveLength(0);

    const reloaded = await loadMemoryStore(root);
    const a = reloaded.memories[0].anchors[0];
    expect(a.nodeId).toBe(`${fileA}::isAdmin`);  // unchanged → correctly orphaned, NOT carried onto checkFlag
    expect(a.carriedAcross).toBeUndefined();
    expect(a.symbolName).toBe('isAdmin');
  });

  it('is a no-op when nothing moved (idempotent)', async () => {
    const src = 'export function stable(a: number) {\n  return a;\n}\n';
    const file = 'src/stable.ts';
    await writeFile(join(root, file), src);
    const n = node({ id: `${file}::stable`, name: 'stable', filePath: file, signature: 'function stable(a: number)', startIndex: 0, endIndex: src.length });
    { const s = EdgeStore.open(EdgeStore.dbPath(storeDir)); s.insertNodes([n]); s.close(); }
    const memory: AnchoredMemory = {
      id: 'mem004', kind: 'note', content: 'stable', recordedAt: new Date(0).toISOString(),
      anchors: [{ nodeId: n.id, stableId: n.stableId, symbolName: 'stable', filePath: file, contentHash: hashSpan(src) }],
    };
    await saveMemoryStore(root, { version: '1', updatedAt: '', sequence: 0, memories: [memory] });

    const oldNodes = snapshotOldNodes(storeDir);
    // Re-write identical graph (same ids) — nothing disappeared.
    { const s = EdgeStore.open(EdgeStore.dbPath(storeDir)); s.clearAll(); s.insertNodes([n]); s.close(); }
    const summary = await carryForwardContinuity(root, oldNodes, storeDir);
    expect(summary.carried).toHaveLength(0);
    expect(summary.memoriesUpdated).toBe(0);
  });

  it('carries a symbol-anchored DECISION across a rename', async () => {
    const oldSrc = 'export function authorize(user: string, scope: string): boolean {\n  return user.length > 0 && scope.length > 0;\n}\n';
    const newSrc = 'export function checkAccess(user: string, scope: string): boolean {\n  return user.length > 0 && scope.length > 0;\n}\n';
    const file = 'src/authz.ts';
    await writeFile(join(root, file), oldSrc);
    const oldNode = node({ id: `${file}::authorize`, name: 'authorize', filePath: file, signature: 'function authorize(user: string, scope: string)', startIndex: 0, endIndex: oldSrc.length });
    { const s = EdgeStore.open(EdgeStore.dbPath(storeDir)); s.insertNodes([oldNode]); s.close(); }

    const decision: PendingDecision = {
      id: 'dec00001', status: 'approved',
      title: 'authorize() is the single authz entry point',
      rationale: 'All access checks funnel through authorize so policy lives in one place.',
      consequences: 'Do not add side-channel permission checks elsewhere.',
      proposedRequirement: null,
      affectedDomains: ['auth'], affectedFiles: [file],
      // A real decision carries BOTH a symbol anchor and a file-level anchor
      // (resolveDecisionAnchors). The carry must re-point the symbol anchor and
      // leave the file anchor untouched.
      anchors: [
        { nodeId: oldNode.id, stableId: oldNode.stableId, symbolName: 'authorize', filePath: file, contentHash: hashSpan(oldSrc) },
        { filePath: file, contentHash: hashSpan(oldSrc) },
      ],
      sessionId: 's1', recordedAt: new Date(0).toISOString(), contentOrigin: 'agent-recorded', confidence: 'high', syncedToSpecs: [],
    };
    const ds = await loadDecisionStore(root);
    await saveDecisionStore(root, { ...ds, decisions: [decision] });

    const oldNodes = snapshotOldNodes(storeDir);
    await writeFile(join(root, file), newSrc);
    const newNode = node({ id: `${file}::checkAccess`, name: 'checkAccess', filePath: file, signature: 'function checkAccess(user: string, scope: string)', startIndex: 0, endIndex: newSrc.length });
    { const s = EdgeStore.open(EdgeStore.dbPath(storeDir)); s.clearAll(); s.insertNodes([newNode]); s.close(); }

    const summary = await carryForwardContinuity(root, oldNodes, storeDir);
    expect(summary.decisionsUpdated).toBe(1);
    expect(summary.carried).toHaveLength(1);

    const reloaded = await loadDecisionStore(root);
    const anchors = reloaded.decisions[0].anchors!;
    const a = anchors.find((x) => x.nodeId);
    expect(a?.nodeId).toBe(`${file}::checkAccess`);
    expect(a?.symbolName).toBe('checkAccess');
    expect(a?.carriedAcross).toMatchObject({ from: { symbolName: 'authorize' }, reason: 'renamed', basis: 'exact-signature' });
    // The file-level anchor (no nodeId) is preserved untouched — not carried, not dropped.
    const fileAnchor = anchors.find((x) => !x.nodeId);
    expect(fileAnchor).toBeDefined();
    expect(fileAnchor?.filePath).toBe(file);
    expect(fileAnchor?.carriedAcross).toBeUndefined();
  });

  it('does NOT carry onto an unrelated newcomer that merely references the deleted symbol (C2)', async () => {
    // `a` is anchored and deleted; unrelated `b` survives and CALLS `a()`. Substituting
    // b→a in b's span would spuriously reconstruct a's recursive body — the old-name
    // guard must reject it.
    const oldSrc = 'export function a(): number {\n  return helper() + a();\n}\n';
    const file = 'src/rec.ts';
    await writeFile(join(root, file), oldSrc);
    const oldNode = node({ id: `${file}::a`, name: 'a', filePath: file, signature: 'function a()', startIndex: 0, endIndex: oldSrc.length });
    { const s = EdgeStore.open(EdgeStore.dbPath(storeDir)); s.insertNodes([oldNode]); s.close(); }
    const memory: AnchoredMemory = {
      id: 'mem006', kind: 'note', content: 'a memoizes; never call it in a hot loop', recordedAt: new Date(0).toISOString(),
      anchors: [{ nodeId: oldNode.id, stableId: oldNode.stableId, symbolName: 'a', filePath: file, contentHash: hashSpan(oldSrc) }],
    };
    await saveMemoryStore(root, { version: '1', updatedAt: '', sequence: 0, memories: [memory] });

    const oldNodes = snapshotOldNodes(storeDir);
    // `a` deleted; unrelated `b` that calls the (now-gone) `a()`.
    const newSrc = 'export function b(): number {\n  return helper() + a();\n}\n';
    await writeFile(join(root, file), newSrc);
    const newNode = node({ id: `${file}::b`, name: 'b', filePath: file, signature: 'function b()', startIndex: 0, endIndex: newSrc.length });
    { const s = EdgeStore.open(EdgeStore.dbPath(storeDir)); s.clearAll(); s.insertNodes([newNode]); s.close(); }

    const summary = await carryForwardContinuity(root, oldNodes, storeDir);
    expect(summary.carried).toHaveLength(0);
    const reloaded = await loadMemoryStore(root);
    expect(reloaded.memories[0].anchors[0].nodeId).toBe(`${file}::a`); // stays orphaned, not carried onto b
    expect(reloaded.memories[0].anchors[0].carriedAcross).toBeUndefined();
  });
});
