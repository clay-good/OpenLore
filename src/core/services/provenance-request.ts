/**
 * Request-scoped state for the batched provenance read (change: bound-orient-git-work).
 *
 * The reviewed/unreviewed label of a served path is a question about git, and asking it per path
 * cost up to three processes each — 611 for one `openlore orient`. One batched read answers it for
 * every path, and this scope is what lets ONE read serve a whole request: the decision corpus, the
 * architecture invariants, the spec corpus and each served spec file ask in turn.
 *
 * `AsyncLocalStorage` rather than a time-windowed module cache, for the reason `partial-request.ts`
 * gives: a daemon serves requests concurrently, and any window wide enough to cover a slow handler
 * is also wide enough to label a file from a state it no longer has.
 *
 * Request scope alone is not enough, though. A write is a fact about the REPOSITORY, not about the
 * request that made it, so {@link noteRepoContentWritten} bumps a process-wide epoch that every
 * request's cached read is checked against: see {@link repoWriteEpoch}.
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
  /**
   * When the read was issued, as `Date.now()`. The FALLBACK for the mtime re-check in
   * `served-content.ts`, used only for a file with no entry in {@link stampsBefore}: a file whose
   * mtime is after this may have changed since. It compares the process clock with the
   * filesystem's, which can disagree by milliseconds (issue #868), so a stamp is preferred.
   */
  takenAtMs: number;
  /**
   * Each file the read was issued for, stamped BEFORE the git processes start, keyed by absolute
   * path; `null` when it did not exist then. Comparing a file's stamp now with its stamp here asks
   * "did this file change since the read?" in the filesystem's own terms, with no clock compared
   * against another.
   */
  stampsBefore: ReadonlyMap<string, FileStamp | null>;
}

/** What a `stat` says about a file's bytes having moved: any change in these means a write. */
export interface FileStamp {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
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
  /**
   * How many reads for this root have failed in this request. A failed read is not cached, so a
   * repository whose git always times out would otherwise pay the timeout once per question; past
   * {@link MAX_FAILED_READS} this request stops asking and answers `local-unreviewed`.
   */
  failures?: number;
  read?: {
    pathspec: readonly string[];
    snapshot: Promise<RepoChangeSnapshot | null>;
    /** {@link repoWriteEpoch} when the read STARTED. A read is reusable only while it is unchanged. */
    epoch: number;
  };
}

/** Failed reads a request will pay for before it gives up on a root. */
export const MAX_FAILED_READS = 2;

interface ProvenanceScopeStore {
  roots: Map<string, ProvenanceRootState>;
}

const scope = new AsyncLocalStorage<ProvenanceScopeStore>();

/**
 * How many times this process has written repository content. PROCESS-WIDE, not request-scoped,
 * and that is the whole point: a daemon serves requests concurrently, so request A can be holding
 * a snapshot while request B writes a file. Dropping only the WRITER's reads left A labelling B's
 * brand-new bytes `reviewed-corpus` — a cross-request mis-attribution in the one direction this
 * label must never move, and exactly what request scope was chosen to prevent.
 *
 * A counter rather than a flag or a timestamp: a read records the value it started at, so a write
 * that lands DURING a read invalidates it too, however long the read took and whichever request
 * took it. A timestamp would need a window, and any window wide enough for a slow handler is wide
 * enough to serve a stale label.
 */
let writeEpoch = 0;

/** The current write epoch. A cached read is valid only while this has not moved. */
export function repoWriteEpoch(): number {
  return writeEpoch;
}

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
 * Repository content changed, so every read taken before now describes a state the repository no
 * longer has — in THIS request and in every other one in flight.
 *
 * Called from the two atomic-write funnels, which carry the spec, ADR and index writes a request
 * makes, and by hand at the two non-atomic `writeFile`s in `change.ts`. Without it a request that
 * wrote a spec or an ADR and then asked about it would be told its own fresh, unreviewed bytes are
 * `reviewed-corpus`. A write that reaches none of those sites does not drop the read, which is the
 * change's disclosed limit.
 *
 * Bumping the shared epoch is what makes this correct across requests; this request's own reads are
 * also deleted so a long-lived scope does not hold them alive. The resolved git frame is kept: a
 * write changes the work tree, not which commit the base names.
 *
 * Never a no-op, inside a scope or outside one: a write outside a scope still invalidates the reads
 * of every request that IS in a scope.
 */
export function noteRepoContentWritten(): void {
  writeEpoch++;
  const store = scope.getStore();
  if (!store) return;
  for (const state of store.roots.values()) delete state.read;
}
