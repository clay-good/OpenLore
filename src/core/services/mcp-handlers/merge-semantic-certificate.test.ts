import { describe, expect, it } from 'vitest';

import type { CallEdge, FunctionNode } from '../../analyzer/call-graph-types.js';
import { addedEdges, changedSymbols, crossJoin, type ChangedSymbol } from './merge-semantic-certificate.js';

const node = (p: Partial<FunctionNode> & { id: string; name: string }): FunctionNode => ({
  language: 'TypeScript', filePath: 'a.ts', ...p,
} as unknown as FunctionNode);
const edge = (p: Partial<CallEdge> & { callerId: string; calleeId: string; calleeName: string }): CallEdge => ({
  confidence: 'import', line: 1, ...p,
} as CallEdge);
const graph = (nodes: FunctionNode[], edges: CallEdge[] = []) =>
  ({ nodes: new Map(nodes.map(n => [n.id, n])), edges });

describe('changedSymbols', () => {
  it('reports a removed symbol', () => {
    const base = graph([node({ id: 'a.ts::gone', name: 'gone' }), node({ id: 'a.ts::keep', name: 'keep' })]);
    const side = graph([node({ id: 'a.ts::keep', name: 'keep' })]);
    const changed = changedSymbols(base, side);
    expect(changed).toEqual([{ id: 'a.ts::gone', name: 'gone', kind: 'removed', ruleCodes: ['export-removed'] }]);
  });

  it('does not flag an unchanged symbol', () => {
    const base = graph([node({ id: 'a.ts::f', name: 'f', signature: 'f(x: number): void' })]);
    const side = graph([node({ id: 'a.ts::f', name: 'f', signature: 'f(x: number): void' })]);
    expect(changedSymbols(base, side)).toEqual([]);
  });

  // Change: parse-clients-and-types-from-syntax. This is the production reader that classifies a
  // MEMBER of an interface or abstract class — the public surface holds exported top-level
  // symbols only — so the implementable-member rule is reached here.
  it('calls a narrowed return type on a member an implementer must match breaking', () => {
    const base = graph([node({ id: 'a.ts::R.read', name: 'read', signature: 'read(): string | number;' })]);
    const side = graph([node({ id: 'a.ts::R.read', name: 'read', signature: 'read(): string;' })]);
    expect(changedSymbols(base, side)).toEqual([
      { id: 'a.ts::R.read', name: 'read', kind: 'breaking', ruleCodes: ['return-type-narrowed'] },
    ]);
  });

  it('calls the same narrowing on an ordinary function compatible, and its widening breaking', () => {
    const fn = (signature: string) => graph([node({ id: 'a.ts::f', name: 'f', signature })]);
    // Non-breaking changes are not reported at all: a caller only reads the result.
    expect(changedSymbols(fn('function f(): string | number'), fn('function f(): string'))).toEqual([]);
    expect(changedSymbols(fn('function f(): string'), fn('function f(): string | number'))).toEqual([
      { id: 'a.ts::f', name: 'f', kind: 'breaking', ruleCodes: ['return-type-widened'] },
    ]);
  });

  it('ignores external nodes', () => {
    const base = graph([node({ id: 'external::x', name: 'x', isExternal: true })]);
    expect(changedSymbols(base, graph([]))).toEqual([]);
  });
});

describe('addedEdges', () => {
  it('returns only edges new in the side graph', () => {
    const shared = edge({ callerId: 'a.ts::c', calleeId: 'a.ts::f', calleeName: 'f', line: 2 });
    const base = graph([], [shared]);
    const novel = edge({ callerId: 'a.ts::c', calleeId: 'a.ts::g', calleeName: 'g', line: 9 });
    const side = graph([], [shared, novel]);
    expect(addedEdges(base, side)).toEqual([novel]);
  });

  it('excludes external and non-call edges', () => {
    const base = graph([], []);
    const side = graph([], [
      edge({ callerId: 'c', calleeId: 'external::x', calleeName: 'x', confidence: 'external' }),
      edge({ callerId: 'c', calleeId: 'd', calleeName: 'd', kind: 'overrides' }),
    ]);
    expect(addedEdges(base, side)).toEqual([]);
  });
});

describe('crossJoin', () => {
  const nameOf = () => 'caller';
  it('flags an added call into a removed symbol as incompatible', () => {
    const added = [edge({ callerId: 'c', calleeId: 'a.ts::gone', calleeName: 'gone', line: 3 })];
    const changed: ChangedSymbol[] = [{ id: 'a.ts::gone', name: 'gone', kind: 'removed', ruleCodes: ['export-removed'] }];
    const out = crossJoin('theirs', added, 'ours', changed, nameOf);
    expect(out).toHaveLength(1);
    expect(out[0].verdict).toBe('incompatible');
    expect(out[0].side).toBe('theirs');
  });

  it('flags a potentially-breaking change as potentially-incompatible', () => {
    const added = [edge({ callerId: 'c', calleeId: 'a.ts::f', calleeName: 'f' })];
    const changed: ChangedSymbol[] = [{ id: 'a.ts::f', name: 'f', kind: 'potentially-breaking', ruleCodes: ['param-type-narrowed'] }];
    expect(crossJoin('ours', added, 'theirs', changed, nameOf)[0].verdict).toBe('potentially-incompatible');
  });

  it('does not flag an added call into an unchanged symbol', () => {
    const added = [edge({ callerId: 'c', calleeId: 'a.ts::stable', calleeName: 'stable' })];
    expect(crossJoin('theirs', added, 'ours', [], nameOf)).toEqual([]);
  });
});

describe('handleCertifyMerge ref arguments', () => {
  it('refuses a ref that git would read as an option, before any git call', async () => {
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { execFileGitSync } = await import('../../../utils/git-exec.js');
    const { handleCertifyMerge } = await import('./merge-semantic-certificate.js');
    const root = await mkdtemp(join(tmpdir(), 'openlore-certify-ref-'));
    try {
      const git = (...args: string[]) => execFileGitSync('git', args, { cwd: root, stdio: 'ignore' });
      git('init', '-q', '-b', 'main');
      await writeFile(join(root, 'a.ts'), 'export const a = 1;\n');
      git('add', '-A');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'one');

      // `git merge-base --independent HEAD` succeeds, so without the check the first ref is
      // accepted as an option and the failure comes later, from a different command.
      for (const refs of [
        { ours: '--independent', theirs: 'HEAD' },
        { ours: 'HEAD', theirs: '--all' },
        { ours: 'HEAD', theirs: 'HEAD', base: '--format=%(path)' },
      ]) {
        const result = await handleCertifyMerge({ directory: root, ...refs });
        expect(result.error, JSON.stringify(refs)).toMatch(/^Invalid git ref/);
      }
      const ok = await handleCertifyMerge({ directory: root, ours: 'HEAD', theirs: 'main' });
      expect(ok.error).toBeUndefined();
    } finally {
      // Retries: on Windows a git child of the test can still hold the directory (EBUSY).
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

