/**
 * Request-scoped state for the batched provenance read (change: bound-orient-git-work).
 *
 * The reviewed/unreviewed label of a served path is a question about git, and asking it per path
 * cost up to three processes each — 610 for one `openlore orient`. One batched read answers it for
 * every path, and this scope is what lets ONE read serve a whole request: the decision corpus, the
 * architecture invariants, the spec corpus and each served spec file ask in turn.
 *
 * `AsyncLocalStorage` rather than a time-windowed module cache, for the reason `partial-request.ts`
 * gives: a daemon serves requests concurrently, and any window wide enough to cover a slow handler
 * is also wide enough to label a file from a state it no longer has.
 *
 * Its own leaf module, importing nothing but `node:async_hooks`, so the two atomic-write funnels
 * can drop a stale read ({@link noteRepoContentWritten}) without importing the serving layer.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * One analyzed root's reads for this request. `pathspec` is what the read covers, so a later
 * question about a path outside it is answered by one widening read rather than a wrong label.
 * `frame` is the repository prefix and base ref, resolved once and shared by both reads.
 */
export interface ProvenanceRootState<Frame, Snapshot> {
  frame?: Promise<Frame | null>;
  read?: { pathspec: readonly string[]; snapshot: Promise<Snapshot | null> };
}

interface ProvenanceScopeStore {
  roots: Map<string, ProvenanceRootState<unknown, unknown>>;
}

const scope = new AsyncLocalStorage<ProvenanceScopeStore>();

/**
 * Run one request with a single shared provenance read.
 *
 * Nesting reuses the outer scope, so a handler may open one without knowing whether its caller
 * already did. Outside a scope every batch reads for itself, which is what keeps the readers safe
 * to call from `openlore analyze`, the watcher and the test suite.
 */
export function withProvenanceRequestScope<T>(fn: () => Promise<T>): Promise<T> {
  if (scope.getStore()) return fn();
  return scope.run({ roots: new Map() }, fn);
}

/** This request's state for one analyzed root, or `undefined` outside a scope. */
export function provenanceRootState<Frame, Snapshot>(
  rootPath: string,
): ProvenanceRootState<Frame, Snapshot> | undefined {
  const store = scope.getStore();
  if (!store) return undefined;
  const existing = store.roots.get(rootPath);
  if (existing) return existing as ProvenanceRootState<Frame, Snapshot>;
  const fresh: ProvenanceRootState<Frame, Snapshot> = {};
  store.roots.set(rootPath, fresh as ProvenanceRootState<unknown, unknown>);
  return fresh;
}

/**
 * Drop every read this request has taken: repository content changed inside the request, so a
 * snapshot taken before the write describes a state the repository no longer has.
 *
 * Called from the atomic-write funnels, which is where every file OpenLore writes passes. Without
 * it a request that wrote a spec or an ADR and then asked about it would be told its own fresh,
 * unreviewed bytes are `reviewed-corpus` — the one direction the batch must never go. The resolved
 * git frame is kept: a write changes the work tree, not which commit the base names.
 *
 * A no-op outside a scope, where every read is already fresh.
 */
export function noteRepoContentWritten(): void {
  const store = scope.getStore();
  if (!store) return;
  for (const state of store.roots.values()) delete state.read;
}
