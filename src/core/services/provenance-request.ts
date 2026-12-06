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

/** The repository prefix and base ref both of a request's reads are named in. */
export interface GitFrame {
  /** The repository-root → analyzed-root prefix, without a trailing slash (`''` at the root). */
  prefix: string;
  /** The base ref the diff compares against, resolved once for the request. */
  baseRef: string;
}

/** What one batched read of the work tree found, in the frame it was read in. */
export interface RepoChangeSnapshot {
  /**
   * Every repository-relative path git reported as changed, plus every ancestor directory of one.
   * Pre-expanding the ancestors turns "is any changed path under this directory?" into one `Set`
   * lookup, so 200 paths against a large diff stay O(1) each.
   */
  changedOrUnder: Set<string>;
  /** True when git reported nothing changed anywhere the read looked. */
  empty: boolean;
  /** The frame the paths in {@link changedOrUnder} are named in. */
  prefix: string;
}

/**
 * One analyzed root's reads for this request. `pathspec` is what the read covers, so a later
 * question about a path outside it is answered by one widening read rather than a wrong label.
 * `frame` is resolved once and shared by both reads.
 *
 * The shapes live here rather than being generic parameters: a `Map` keyed by root alone and cast
 * to whatever the caller named would hand a second consumer the first one's objects with no type
 * error.
 */
export interface ProvenanceRootState {
  frame?: Promise<GitFrame | null>;
  read?: { pathspec: readonly string[]; snapshot: Promise<RepoChangeSnapshot | null> };
}

interface ProvenanceScopeStore {
  roots: Map<string, ProvenanceRootState>;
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
export function provenanceRootState(rootPath: string): ProvenanceRootState | undefined {
  const store = scope.getStore();
  if (!store) return undefined;
  const existing = store.roots.get(rootPath);
  if (existing) return existing;
  const fresh: ProvenanceRootState = {};
  store.roots.set(rootPath, fresh);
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
