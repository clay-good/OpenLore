/**
 * A real graph over real files on disk, for the call-site profile tests (change:
 * add-call-site-usage-profile): `CallGraphBuilder` builds it, so the lines and bindings a profile
 * reads are the ones an index would hold. The `source` answers like an `EdgeStore`.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect } from 'vitest';
import { CallGraphBuilder, serializeCallGraph } from '../call-graph.js';
import type { AmbiguousCallSite, CallEdge, FunctionNode, SerializedCallGraph } from '../call-graph-types.js';
import type { CallProfileSource } from '../call-site-profile.js';
import { detectLanguage } from '../language-detection.js';

const roots: string[] = [];

/** Remove every fixture directory made so far. Call from `afterAll`. */
export function removeCallProfileFixtures(): void {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

export const sha256 = (text: string): string => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

export interface CallProfileFixture {
  root: string;
  graph: SerializedCallGraph;
  nodes: FunctionNode[];
  edges: CallEdge[];
  ambiguousSites: AmbiguousCallSite[];
  /** The content hash the index holds for each file. Clear it to model an index with none. */
  hashes: Map<string, string>;
  source: CallProfileSource & { hashReads: number; getCallees(id: string): CallEdge[] };
  /** The id of the one function `name` in `file`. */
  id(file: string, name: string): string;
}

export async function callProfileFixture(files: Record<string, string>, root?: string): Promise<CallProfileFixture> {
  const dir = root ?? realpathSync(mkdtempSync(join(tmpdir(), 'call-profile-')));
  if (!root) roots.push(dir);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  const graph = serializeCallGraph(await new CallGraphBuilder().build(
    Object.entries(files).map(([path, content]) => ({ path, content, language: detectLanguage(path) })),
  ));
  const fx: CallProfileFixture = {
    root: dir,
    graph,
    nodes: graph.nodes,
    edges: graph.edges,
    ambiguousSites: graph.ambiguousSites ?? [],
    hashes: new Map(Object.entries(files).map(([p, c]) => [p, sha256(c)])),
    source: {
      hashReads: 0,
      getCallers: id => fx.edges.filter(e => e.calleeId === id),
      getCallees: id => fx.edges.filter(e => e.callerId === id),
      getNode: id => fx.nodes.find(n => n.id === id) ?? null,
      getFileHash: (f) => { fx.source.hashReads++; return fx.hashes.get(f) ?? null; },
      isFileStale: () => false,
    },
    id: (file, name) => {
      const matches = fx.nodes.filter(n => n.filePath === file && n.name === name && !n.isExternal);
      expect(matches.length, `${file}::${name}`).toBe(1);
      return matches[0].id;
    },
  };
  return fx;
}

/** A callee with an optional options object. */
export const API_TS = 'export async function fetchUser(id: string, opts?: { timeout?: number; retries?: number }) { return { id, opts }; }\n';

/** A caller file: one exported async function per body, each importing `fetchUser`. */
export const tsCaller = (bodies: string[], importPath = '../api.js'): string =>
  `import { fetchUser } from '${importPath}';\n` +
  bodies.map((b, i) => `export async function c${i}(id: string, rest: [string]) {\n${b}\n}\n`).join('');
