/**
 * Structural claim verification (change: add-structural-claim-verification).
 *
 * The reverse of context retrieval: instead of OpenLore handing the agent facts,
 * the AGENT submits a structured claim about code structure and OpenLore returns a
 * deterministic verdict plus a citation it can show a human. This converts the
 * agent's confident-wrong failure mode ("this function is dead", "Y calls Z") into
 * checked-or-flagged, and makes the agent's output auditable.
 *
 *   claim   = { kind: 'calls'|'reaches'|'dead'|'impacts'|'safe-to-change'|'decision-current'
 *              |'decision-governed'|'endpoint-implemented'|'endpoint-consumed'|'lease-current'|'tested'
 *              |'log-origin', subject, object? }
 *   verdict = { verdict: 'confirmed'|'refuted'|'unverifiable', reason, receipt?, confidenceBoundary }
 *
 * Every verdict is a deterministic computation, never an LLM judgement and never a
 * confidence number (north star c6d1ad07). The structural kinds compute over the
 * call graph:
 *   - `calls`          → a direct caller→callee edge exists.
 *   - `reaches`        → forward reachability subject ⇒ object.
 *   - `impacts`        → backward reachability: object transitively calls subject,
 *                        so changing subject can require changes in object.
 *   - `dead`           → mark-and-sweep reachability (reuses {@link deadCodeIds}),
 *                        run twice (synthesized-inclusive vs directly-resolved) to
 *                        separate truly-unreached from reached-only-via-heuristic.
 *   - `safe-to-change` → no internal caller depends on subject (blast radius is
 *                        empty by directly-resolved edges).
 *   - `tested`         → a test's recognized assertion consumes subject's output
 *                        (change: add-test-evidence-claims); a test that only calls
 *                        or reaches it is `unverifiable`, never `confirmed`.
 * The decision kind computes over the recorded decision store instead (change:
 * add-decision-reference-claim-verification):
 *   - `decision-current` → the subject decision id is recorded and neither
 *                        superseded (reusing the `stale-decision-reference`
 *                        retirement graph) nor rejected, so citing it is sound.
 *
 * The receipt reuses the grounding-certificate shape (`{ symbol, filePath,
 * lineSpan, contentHash }`) — the same span hash the freshness check compares — so
 * a human can audit the claim against the index at a named commit. `unverifiable`
 * is first-class: when a verdict rests on a dispatch blind spot it is named via
 * `add-confidence-boundary-disclosure`, rather than fabricating a decisive answer.
 */

import { join } from 'node:path';
import { readArtifactBounded } from '../../../utils/bounded-artifact-read.js';
import { validateDirectory, readCachedContext, diagnoseIndexUnservable } from './utils.js';
import { traversalIndexFor, messageFreeTraversalIndexFor } from './traversal.js';
import type { TraversalIndex, Direction } from '../../analyzer/condensation.js';
import { deadCodeAnalysis, entryPointReason, externalBasesFor, implicitCallReason, loadExternalWiring, objectMembersFor, unexplainedChainUses, unreadEnclosingManifests } from './reachability.js';
import {
  loadDynamicBoundaryReport,
  loadImportAdjacency,
  buildQualifier,
  qualificationReason,
  describeSite,
  type QualifyingHit,
} from './dynamic-boundary-disclosure.js';
import {
  assembleBoundary,
  buildPairEdgeIndex,
  computeStaleness,
  edgeBasis,
  edgeBasisForChains,
  type BoundaryEdge,
  type ConfidenceBoundary,
  type KnownUnknowableCrossing,
} from './confidence-boundary.js';
import { AnchorContext } from '../../decisions/anchor-adapter.js';
import { loadDecisionStore } from '../../decisions/store.js';
import { buildRetirementGraph } from './stale-decision-reference.js';
import { ARTIFACT_FINGERPRINT, OPENLORE_ANALYSIS_SUBDIR, OPENLORE_DIR } from '../../../constants.js';
import { isModuleCaller } from '../../analyzer/call-graph-types.js';
import type { SerializedCallGraph, FunctionNode } from '../../analyzer/call-graph.js';
import { MESSAGE_TOPOLOGY_RULE } from '../../analyzer/message-topology.js';
import { symbolTestEvidence } from '../../analyzer/test-evidence.js';
import { isTestFile } from '../../analyzer/test-file.js';
import type { GroundingCertificate, StructuralAnchor, PendingDecision } from '../../../types/index.js';
import { notFoundMessage } from '../../analyzer/skipped-source.js';

export type ClaimKind = 'calls' | 'reaches' | 'dead' | 'impacts' | 'safe-to-change' | 'decision-current'
  | 'decision-governed' | 'endpoint-implemented' | 'endpoint-consumed' | 'lease-current' | 'tested' | 'log-origin';
const CLAIM_KINDS: ReadonlySet<string> = new Set<ClaimKind>([
  'calls', 'reaches', 'dead', 'impacts', 'safe-to-change', 'decision-current',
  'decision-governed', 'endpoint-implemented', 'endpoint-consumed', 'lease-current', 'tested', 'log-origin',
]);
/** Kinds over contracts and governance, evaluated in `claim-kinds-graph.ts` (change: add-graph-claim-kinds). */
const GRAPH_KINDS: ReadonlySet<ClaimKind> = new Set<ClaimKind>(['decision-governed', 'endpoint-implemented', 'endpoint-consumed', 'lease-current', 'log-origin']);
/** Kinds that relate two symbols and so require an `object`. */
const RELATIONAL_KINDS: ReadonlySet<ClaimKind> = new Set<ClaimKind>(['calls', 'reaches', 'impacts']);
/** Kinds verified against the decision store rather than the call graph. */
const DECISION_KINDS: ReadonlySet<ClaimKind> = new Set<ClaimKind>(['decision-current']);
/** A recorded decision id: an 8-character hex token (`sha1(...).slice(0,8)`). */
const DECISION_ID_RE = /^[0-9a-f]{8}$/;

export type Verdict = 'confirmed' | 'refuted' | 'unverifiable';

export interface VerifyClaimInput {
  directory: string;
  kind: ClaimKind;
  /**
   * What the claim is about: a function/method name for structural kinds, or an
   * 8-character decision id for the `decision-current` kind.
   */
  subject: string;
  /** The second symbol, for relational kinds (`calls`, `reaches`, `impacts`). */
  object?: string;
}

/** Evidence behind a verdict — citable to a human, auditable against the index. */
interface Receipt {
  /** Short SHA the index was built at, when captured. */
  indexCommit: string | null;
  /** Grounding certificate for the subject symbol (span + content hash). */
  subject: GroundingCertificate;
  /** Grounding certificate for the object symbol, for relational kinds. */
  object?: GroundingCertificate;
  /** Symbol-name chain for a `reaches`/`impacts` path (subject ⇒ … ⇒ object). */
  via?: string[];
  /** Human-readable account of what the graph showed. */
  evidence: string;
}

interface ClaimResult {
  verdict: Verdict;
  reason: string;
  receipt?: Receipt;
  /** Crossings that make a verdict `unverifiable` or qualify a `confirmed` one. */
  extraCrossings?: KnownUnknowableCrossing[];
  /** Edges underpinning the verdict — the basis for the confidence boundary. */
  basisEdges?: BoundaryEdge[];
  /** Symbol-name chain to surface in the receipt (reaches/impacts paths). */
  receiptVia?: string[];
  /** Fields a kind adds to the answer beside the verdict (the `tested` kind's evidence). */
  extra?: Record<string, unknown>;
}

/** A code node we can reason about (not an external symbol, not a module caller). */
function isCodeNode(n: FunctionNode): boolean {
  return !n.isExternal && !isModuleCaller(n);
}

interface Resolution {
  node?: FunctionNode;
  /** How many symbols the name matched (>1 ⇒ ambiguous). */
  matched: number;
  /** The match strategy that resolved it. */
  how: 'exact' | 'fuzzy' | 'none' | 'ambiguous';
  /** When ambiguous: the first few matches as `name::path`, the form that disambiguates. */
  candidates?: string[];
}

/** How many ambiguous matches a reason names. */
const MAX_NAMED_CANDIDATES = 5;

/** The disambiguation advice for an ambiguous symbol, naming the `name::path` forms that resolve. */
export function ambiguityAdvice(res: Resolution): string {
  const named = res.candidates?.length ? ` Candidates: ${res.candidates.join(', ')}${res.matched > res.candidates.length ? ', …' : ''}.` : '';
  return `Pass name::path (or Class.method::path) to pick one.${named}`;
}

/**
 * Resolve a symbol name to a single internal node. Prefer an exact (case-
 * insensitive) name match; fall back to a unique substring match. An ambiguous
 * name (multiple matches at the chosen precision) resolves to no node so the
 * caller can return `unverifiable` rather than guess which symbol was meant.
 */
export function resolveClaimSymbol(cg: SerializedCallGraph, name: string): Resolution {
  return resolveSymbol(cg, name);
}

function resolveSymbol(cg: SerializedCallGraph, name: string): Resolution {
  const code = cg.nodes.filter(isCodeNode);
  const qualified = (n: FunctionNode) => (n.className ? `${n.className}.${n.name}` : n.name);
  const ambiguous = (hits: FunctionNode[]): Resolution => ({
    matched: hits.length,
    how: 'ambiguous',
    candidates: hits.slice(0, MAX_NAMED_CANDIDATES).map(n => `${qualified(n)}::${n.filePath}`),
  });
  // An exact node id (`path::Class.method`), as other tools report it.
  const byId = code.find(n => n.id === name);
  if (byId) return { node: byId, matched: 1, how: 'exact' };
  // `name::path` / `Class.method::path` — the form every other symbol-taking tool accepts. The
  // ambiguity reason told agents to disambiguate, and no form did.
  const sep = name.indexOf('::');
  if (sep > 0) {
    const namePart = name.slice(0, sep);
    const pathPart = name.slice(sep + 2).replace(/^\.\//, '');
    const hits = code.filter(n => (n.name === namePart || qualified(n) === namePart)
      && (n.filePath === pathPart || n.filePath.endsWith(`/${pathPart}`)));
    if (hits.length === 1) return { node: hits[0], matched: 1, how: 'exact' };
    if (hits.length > 1) return ambiguous(hits);
    return { matched: 0, how: 'none' };
  }
  const lower = name.toLowerCase();
  const exact = code.filter(n => n.name.toLowerCase() === lower || qualified(n).toLowerCase() === lower);
  if (exact.length === 1) return { node: exact[0], matched: 1, how: 'exact' };
  if (exact.length > 1) return ambiguous(exact);
  const fuzzy = code.filter(n => n.name.toLowerCase().includes(lower));
  if (fuzzy.length === 1) return { node: fuzzy[0], matched: 1, how: 'fuzzy' };
  if (fuzzy.length > 1) return ambiguous(fuzzy);
  return { matched: 0, how: 'none' };
}

/** Read the build commit the index was analyzed at, if it was captured. */
export async function readIndexCommit(absDir: string): Promise<string | null> {
  try {
    // Bounded read: repository-controlled artifact (symlink / FIFO / oversized all fail closed).
    const raw = await readArtifactBounded(join(absDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_FINGERPRINT));
    if (!raw) return null;
    const fp = JSON.parse(raw.text) as { commit?: string | null };
    return fp.commit ?? null;
  } catch {
    return null;
  }
}

/**
 * BFS from a seed over the precomputed traversal structure, tracking the
 * predecessor so a path can be rebuilt (change: optimize-reachability-precompute).
 * The predecessor of each node is its first discoverer in CSR (edge) order —
 * identical to the per-call `Map<string, Set<string>>` walk this replaced, so the
 * cited path is the same one, not merely an equally valid alternative. `stopAt`
 * preserves that walk's early exit: a nearby target must not pay for a full
 * traversal of everything it happens to reach.
 */
function reachWithPath(
  seedId: string,
  targetId: string,
  traversal: TraversalIndex,
  dir: Direction,
): string[] | null {
  if (seedId === targetId) return [seedId];
  const { depth, parent } = traversal.bfsWithParents(
    [seedId], dir, Number.MAX_SAFE_INTEGER, undefined, { stopAt: targetId },
  );
  if (!depth.has(targetId)) return null;
  const path: string[] = [targetId];
  let cur = targetId;
  while (cur !== seedId) {
    const prev = parent.get(cur);
    if (prev === undefined) return null; // unreachable in practice; never loop forever
    cur = prev;
    path.push(cur);
  }
  return path.reverse();
}

const SYNTH_DISPATCH_DETAIL =
  'reached only through synthesized dynamic-dispatch edges (callback/event/route/message, class-hierarchy, or cross-language binding ' +
  'dispatch), whose true target is not statically guaranteed — so static reachability cannot decide this ' +
  'claim. Read the source or run the code to confirm.';

/** Verify `calls`: a direct caller→callee edge subject→object. */
function verifyCalls(cg: SerializedCallGraph, subject: FunctionNode, object: FunctionNode): ClaimResult {
  let direct: BoundaryEdge | undefined;
  let synthesized: BoundaryEdge | undefined;
  let messageHop: BoundaryEdge | undefined;
  for (const e of cg.edges) {
    if (e.callerId !== subject.id || e.calleeId !== object.id) continue;
    if (e.kind && e.kind !== 'calls') continue; // only true call edges decide "calls"
    // A message-topology edge is a message hop, not a call (change: add-message-topology-edges).
    if (e.synthesizedBy === MESSAGE_TOPOLOGY_RULE) messageHop ??= { confidence: e.confidence, synthesizedBy: e.synthesizedBy };
    else if (e.confidence === 'synthesized') synthesized ??= { confidence: e.confidence, synthesizedBy: e.synthesizedBy };
    else direct ??= { confidence: e.confidence, synthesizedBy: e.synthesizedBy };
  }
  if (direct) {
    return {
      verdict: 'confirmed',
      reason: `"${subject.name}" directly calls "${object.name}" (a directly-resolved call edge).`,
      basisEdges: [direct],
    };
  }
  if (synthesized) {
    return {
      verdict: 'confirmed',
      reason: `"${subject.name}" calls "${object.name}" via a synthesized ${synthesized.synthesizedBy ?? 'dynamic-dispatch'} edge — recovered heuristically, not by direct name resolution; verify before asserting.`,
      basisEdges: [synthesized],
    };
  }
  if (messageHop) {
    return {
      verdict: 'unverifiable',
      reason: `"${object.name}" handles a tagged message "${subject.name}" sends — a message hop recovered by the `
        + 'message-topology rule, not a call. Whether the handler runs, and when, depends on the transport.',
      basisEdges: [messageHop],
    };
  }
  return {
    verdict: 'refuted',
    reason: `No direct call edge from "${subject.name}" to "${object.name}" in the call graph.`,
    basisEdges: [],
  };
}

/** Verify `reaches` (forward) / `impacts` (backward) by reachability with a path. */
function verifyReach(
  cg: SerializedCallGraph,
  subject: FunctionNode,
  object: FunctionNode,
  kind: 'reaches' | 'impacts',
): ClaimResult {
  const pairIndex = buildPairEdgeIndex(cg.edges);
  // `reaches`: does subject call through to object (forward from subject)?
  // `impacts`: does changing subject affect object — i.e. object transitively
  // calls subject, so we walk backward from subject and look for object.
  const dir = kind === 'reaches' ? 'forward' : 'backward';
  let path = reachWithPath(subject.id, object.id, traversalIndexFor(cg), dir);
  // A path that crosses a message hop is not a call chain (change: add-message-topology-edges): it
  // decides the claim only when a path WITHOUT one exists too. Otherwise the claim is unverifiable.
  const crossesMessageHop = (p: string[]): boolean =>
    p.some((id, i) => i > 0 && pairIndex.get((dir === 'forward' ? p[i - 1] : id) + '\x00' + (dir === 'forward' ? id : p[i - 1]))?.synthesizedBy === MESSAGE_TOPOLOGY_RULE);
  if (path && crossesMessageHop(path)) {
    const callPath = reachWithPath(subject.id, object.id, messageFreeTraversalIndexFor(cg), dir);
    if (!callPath) {
      const nameOf = new Map(cg.nodes.map(n => [n.id, n.name] as const));
      const names = (kind === 'reaches' ? path : [...path].reverse()).map(id => nameOf.get(id) ?? id);
      return {
        verdict: 'unverifiable',
        reason: `The only path ${kind === 'reaches' ? `from "${subject.name}" to "${object.name}"` : `from "${object.name}" to "${subject.name}"`} `
          + 'crosses a message hop recovered by the message-topology rule — a message, not a call. Whether the handler runs depends on the transport.',
        basisEdges: chainEdges(kind === 'reaches' ? path : [...path].reverse(), pairIndex),
        receiptVia: names,
      };
    }
    path = callPath;
  }
  if (!path) {
    return {
      verdict: 'refuted',
      reason: kind === 'reaches'
        ? `No call path from "${subject.name}" to "${object.name}" — it is not transitively reachable.`
        : `Changing "${subject.name}" does not impact "${object.name}": no call path runs from "${object.name}" through to "${subject.name}".`,
      basisEdges: [],
    };
  }
  // For `impacts` the path was reconstructed over backward edges as
  // subject ⇐ … ⇐ object; present it caller→callee (object ⇒ … ⇒ subject).
  const callerToCallee = kind === 'reaches' ? path : [...path].reverse();
  const basis = edgeBasisForChains([callerToCallee], pairIndex);
  const names = callerToCallee.map(id => cg.nodes.find(n => n.id === id)?.name ?? id);
  const reason = kind === 'reaches'
    ? `"${subject.name}" transitively reaches "${object.name}" in ${callerToCallee.length - 1} hop(s).`
    : `Changing "${subject.name}" can impact "${object.name}": "${object.name}" transitively calls it in ${callerToCallee.length - 1} hop(s).`;
  return {
    verdict: 'confirmed',
    reason: basis.synthesizedEdges > 0
      ? `${reason} ${basis.synthesizedEdges} edge(s) on this path are synthesized — verify before asserting.`
      : reason,
    basisEdges: chainEdges(callerToCallee, pairIndex),
    receiptVia: names,
  };
}

/** Edges along a node-id chain, deduped, for the boundary basis. */
function chainEdges(chain: string[], pairIndex: Map<string, BoundaryEdge>): BoundaryEdge[] {
  const out: BoundaryEdge[] = [];
  for (let i = 0; i + 1 < chain.length; i++) {
    const e = pairIndex.get(chain[i] + '\x00' + chain[i + 1]);
    if (e) out.push(e);
  }
  return out;
}

/**
 * The dynamic-boundary site that can name `subject`, or `undefined`. Loads the artifact lazily —
 * a repository with no site has none, so a clean repository pays one failed `readFile` and the
 * import graph is never read at all (change: disclose-dynamic-boundary-regions).
 */
async function dynamicHitFor(absDir: string, subject: FunctionNode): Promise<QualifyingHit | undefined> {
  const report = await loadDynamicBoundaryReport(absDir);
  if (!report) return undefined;
  const qualify = buildQualifier(report, await loadImportAdjacency(absDir));
  return qualify(subject.filePath, subject.language);
}

/**
 * Verify `dead`: is subject unreachable from any liveness root? Reuses
 * {@link deadCodeIds} so the verdict agrees with `find_dead_code` on what
 * "reachable" means, run twice:
 *   - dead in the synthesized-inclusive graph AND the directly-resolved graph
 *     ⇒ confirmed dead (a strong candidate; external/reflection callers caveated).
 *   - reached by directly-resolved edges ⇒ refuted (it is live).
 *   - reached ONLY via synthesized dynamic-dispatch edges ⇒ unverifiable (a
 *     dispatch blind spot; static reachability cannot decide deadness).
 */
async function verifyDead(absDir: string, cg: SerializedCallGraph, subject: FunctionNode): Promise<ClaimResult> {
  const wiring = await loadExternalWiring(absDir);
  const externalWiring = wiring.byFile;
  const full = await deadCodeAnalysis(absDir, cg, { externalWiring });
  const deadFull = full.dead;
  if (full.unproven.has(subject.id)) {
    // Neither live nor dead (change: record-every-call-site).
    const file = full.unproven.get(subject.id);
    return {
      verdict: 'unverifiable',
      reason: `"${subject.name}" is ${file ? `called by module code in ${file}` : 'reached only through module code'}, and how that file is loaded is not shown — whether that code runs, and so whether "${subject.name}" is dead, cannot be decided.`,
    };
  }
  const strictCg: SerializedCallGraph = { ...cg, edges: cg.edges.filter(e => e.confidence !== 'synthesized') };
  const strict = await deadCodeAnalysis(absDir, strictCg, { externalWiring });
  const deadStrict = strict.dead;
  // Live only through synthesized edges in the full graph, and through unloaded module code in the
  // strict one: neither reaches it by a direct call from loaded code.
  const strictUnproven = strict.unproven.has(subject.id);

  const inFull = deadFull.has(subject.id);
  const inStrict = deadStrict.has(subject.id) || strictUnproven;

  if (inFull) {
    // `find_dead_code` never rates such a candidate high-confidence dead; neither may this confirm it.
    const manifest = (await unreadEnclosingManifests(absDir, [subject], wiring.report)).get(subject.filePath);
    if (manifest) {
      return {
        verdict: 'unverifiable',
        reason: `"${subject.name}" has no in-repo caller, but it sits inside the package declared by ${manifest}, which was not read for wiring (only the root and declared workspace manifests are) — that manifest's main/bin/exports may make it an entry point.`,
      };
    }
    return {
      verdict: 'confirmed',
      reason: `"${subject.name}" is unreachable from every liveness root (tests, imported symbols, route handlers, Next.js conventions, main, files a config invokes) — even counting synthesized dynamic-dispatch edges. It is a strong dead-code candidate; external consumers and reflection are still invisible to static analysis.`,
    };
  }
  if (inStrict) {
    // Live only with synthesized edges in play → reached only via heuristic dispatch.
    return {
      verdict: 'unverifiable',
      reason: `"${subject.name}" is ${SYNTH_DISPATCH_DETAIL}`,
      extraCrossings: [{
        kind: 'synthesized-dispatch',
        count: 1,
        detail: `"${subject.name}" is reachable only through synthesized dynamic-dispatch edges; whether it is truly live or dead cannot be decided statically.`,
      }],
    };
  }
  return {
    verdict: 'refuted',
    reason: `"${subject.name}" is reachable from a liveness root by directly-resolved call edges — it is not dead.`,
  };
}

/**
 * Verify `safe-to-change`: no internal caller depends on subject, so changing it
 * cannot break a caller inside this repo. Confirmed only when the directly-
 * resolved backward caller set is empty; unverifiable when subject is called via
 * synthesized dynamic dispatch (callers cannot be fully enumerated).
 */
/**
 * `tested` (change: add-test-evidence-claims): `confirmed` only when a test's assertion consumes the
 * subject's output, citing the test file, test name and assertion line; `refuted` only when no test
 * relates to it at all and nothing could hide one; `unverifiable` otherwise, naming the strongest
 * class found or the unrecognized framework. "An assertion consumed its output" is not a claim that
 * its behavior is correct, and no answer here says it is.
 */
async function verifyTested(absDir: string, cg: SerializedCallGraph, subject: FunctionNode): Promise<ClaimResult> {
  const ev = await symbolTestEvidence(absDir, cg, subject);
  const listed = ev.relationships.slice(0, 10);
  const extra = {
    testEvidence: {
      strongestEvidence: ev.strongest,
      allRecognized: ev.allRecognized,
      relationships: listed,
      ...(ev.relationships.length - listed.length + ev.omittedRelationships > 0
        ? { omittedRelationships: ev.relationships.length - listed.length + ev.omittedRelationships } : {}),
      ...(ev.omittedFiles > 0 ? { omittedFiles: ev.omittedFiles } : {}),
      ...(ev.notAssessed.length > 0 ? { notAssessed: ev.notAssessed } : {}),
    },
  };
  const name = subject.name;
  if (ev.strongest === 'asserts-on') {
    const cite = ev.relationships.find(r => r.class === 'asserts-on')!;
    return {
      verdict: 'confirmed',
      reason: `An assertion consumes the output of "${name}": test "${cite.test}" in ${cite.testFile}, line ${cite.line}. `
        + 'This shows an assertion uses its output, not that its behavior is correct.',
      extra: { ...extra, testEvidence: { ...extra.testEvidence, citation: { testFile: cite.testFile, test: cite.test, line: cite.line } } },
    };
  }
  if (ev.strongest === null) {
    const graphHasTests = cg.nodes.some(n => n.isTest) || cg.edges.some(e => e.kind === 'tested_by');
    if (!graphHasTests) {
      return { verdict: 'unverifiable', reason: `No test was detected anywhere in the index, so whether a test relates to "${name}" is not known; check test detection for this language.`, extra };
    }
    if (ev.reachTruncated) {
      return { verdict: 'unverifiable', reason: `No test relates to "${name}" within the walk's depth cap; a test further up its callers may exist.`, extra };
    }
    const hit = await dynamicHitFor(absDir, subject);
    if (hit) {
      const crossing: KnownUnknowableCrossing = {
        kind: 'dynamic-boundary',
        count: 1,
        sites: [{ file: hit.file, line: hit.site.line, kind: hit.site.kind }],
        detail: 'A dispatch the call graph cannot follow — '
          + `${describeSite({ file: hit.file, line: hit.site.line, kind: hit.site.kind })} — `
          + `can reach "${name}" without a graph edge, so the absence of a test is not established.`,
      };
      return {
        verdict: 'unverifiable',
        reason: `No test relates to "${name}" in the graph, but ${qualificationReason(hit)}, so a test could reach it without an edge.`,
        extraCrossings: [crossing],
        extra,
      };
    }
    // A second source (change: fix-unproven-absence-verdicts): a test file that names the subject,
    // or a symbol that reaches it, where the graph has no edge may call it.
    const inTests = await unexplainedChainUses(absDir, cg, [subject], { throughCallers: true, maxChain: MAX_ABSENCE_CHAIN, onlyFiles: isTestFile });
    if (!inTests.complete) {
      return {
        verdict: 'unverifiable',
        reason: `No test calls or reaches "${name}" in the graph, but uses in test files outside the graph could not be ruled out: ${inTests.reason}.`,
        extraCrossings: [{ kind: 'unexplained-uses', count: 0, detail: `Uses of "${name}" in test files outside the call graph could not be ruled out: ${inTests.reason}.` }],
        extra,
      };
    }
    const inTest = inTests.bySubject.get(subject.id);
    if (inTest) {
      return {
        verdict: 'unverifiable',
        reason: `No test calls or reaches "${name}" in the graph, but a test file names it where the graph has no edge: ${inTest.detail}`,
        extraCrossings: [{ kind: 'unexplained-uses', count: inTest.count, detail: inTest.detail }],
        extra,
      };
    }
    return { verdict: 'refuted', reason: `No test calls or reaches "${name}" in the indexed call graph.`, extra };
  }
  if (!ev.allRecognized) {
    const gaps = ev.relationships.filter(r => !r.recognized).map(r => r.reason);
    return {
      verdict: 'unverifiable',
      reason: `Tests relate to "${name}", but their assertions were not all recognized (${[...new Set(gaps)].slice(0, 2).join('; ')}), so whether one asserts on its output is not known. The strongest class found is "${ev.strongest}".`,
      extra,
    };
  }
  return {
    verdict: 'unverifiable',
    reason: ev.strongest === 'exercises'
      ? `The strongest test evidence for "${name}" is "exercises": a test calls it, but no recognized assertion uses its output.`
      : `The strongest test evidence for "${name}" is "reaches": tests reach it only through other functions, and none calls it and asserts on the result.`,
    extra,
  };
}

function verifySafeToChange(cg: SerializedCallGraph, subject: FunctionNode): ClaimResult {
  const directCallers = new Set<string>();
  let synthesizedCallers = 0;
  for (const e of cg.edges) {
    if (e.calleeId !== subject.id) continue;
    if (e.kind && e.kind !== 'calls' && e.kind !== 'overrides') continue;
    if (e.confidence === 'synthesized') synthesizedCallers++;
    else directCallers.add(e.callerId);
  }
  if (synthesizedCallers > 0) {
    return {
      verdict: 'unverifiable',
      reason: `"${subject.name}" is invoked via ${synthesizedCallers} synthesized dynamic-dispatch edge(s); its callers cannot be fully enumerated statically, so changing it cannot be declared safe.`,
      extraCrossings: [{
        kind: 'synthesized-dispatch',
        count: synthesizedCallers,
        detail: `${synthesizedCallers} call(s) into "${subject.name}" are recovered heuristically (dynamic dispatch); a hidden caller may break.`,
      }],
    };
  }
  if (directCallers.size === 0) {
    return {
      verdict: 'confirmed',
      reason: `No internal caller depends on "${subject.name}" (zero directly-resolved callers) — changing it cannot break a caller inside this repo. External/public consumers are not visible to static analysis.`,
    };
  }
  return {
    verdict: 'refuted',
    reason: `"${subject.name}" has ${directCallers.size} internal caller(s); changing its contract risks breaking them. Run select_tests / analyze_impact before editing.`,
  };
}

/** Short, single-line label for a decision in a verdict reason / receipt. */
function shortTitle(s: string, max = 80): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

/**
 * The statuses under which a recorded decision is actually in force, and may
 * therefore be cited as current. `verified`/`approved` is the blocking-gate
 * definition (`isBlockingStatus`); `auto-approved`/`synced` are already written to
 * the specs (autopilot acceptance is disclosed in the reason). `draft`,
 * `consolidated` and `phantom` are work-in-progress, not authority.
 */
const AUTHORITATIVE_FOR_CITATION: ReadonlySet<PendingDecision['status']> =
  new Set<PendingDecision['status']>(['verified', 'approved', 'auto-approved', 'synced']);

/** Whether a decision status puts it in force (shared with `decision-governed`). */
export const isAuthoritativeForCitation = (status: PendingDecision['status']): boolean => AUTHORITATIVE_FOR_CITATION.has(status);

/** A citation for a decision-claim verdict — the decision-store analogue of {@link Receipt}. */
interface DecisionReceipt {
  indexCommit: string | null;
  decision: {
    id: string;
    title: string;
    status: PendingDecision['status'];
    recordedAt?: string;
    /** The live decision that retired this one, when superseded. */
    supersededBy?: string;
    /**
     * Acceptance provenance: 'autopilot' marks an auto-accepted, not-yet-human-
     * reviewed decision — authoritative, but the agent citing it should disclose
     * the provenance. (change: add-decision-autopilot)
     */
    approvedBy?: 'human' | 'autopilot';
  };
  evidence: string;
}

/**
 * Verify a `decision-current` claim against the recorded decision store — is the
 * referenced decision still authoritative, or has it been superseded/rejected?
 *
 * This is the decision-graph analogue of the structural verifiers and is kept
 * deliberately separate from them: it does not touch the call graph (so the
 * structural verifier stays uncontorted, the reason `verify_claim`'s decision
 * clause was originally deferred), and it reuses the SAME retirement graph
 * (`buildRetirementGraph`) the `stale-decision-reference` finding walks, so the
 * two never disagree about what counts as superseded.
 *
 * Verdicts:
 *  - `confirmed`   — the id resolves to a recorded decision that is in force
 *                    ({@link AUTHORITATIVE_FOR_CITATION}) and neither superseded
 *                    nor rejected; citing it as current is sound.
 *  - `refuted`     — the decision has been superseded (reason names the live
 *                    superseder) or was rejected; citing it is stale/unsound.
 *  - `unverifiable` — the id is malformed, no such decision is recorded here, or
 *                    the decision is recorded but not in force; the agent should
 *                    hedge or read the source.
 *
 * Pure decision-store read, no LLM (north star `c6d1ad07`).
 */
export async function verifyDecisionCurrent(
  absDir: string,
  subject: string,
  /** Share one store read across many checks (the public-surface baseline checks several ids). */
  loadStore: () => Promise<{ decisions?: PendingDecision[] }> = () => loadDecisionStore(absDir),
): Promise<unknown> {
  const claim = { kind: 'decision-current' as const, subject };
  const cleanBoundary = assembleBoundary({});
  const id = subject.trim().toLowerCase();

  if (!DECISION_ID_RE.test(id)) {
    return {
      claim,
      verdict: 'unverifiable' as Verdict,
      reason: `"${subject}" is not a decision id — expected an 8-character hex id (e.g. "a1b2c3d4"). Pass the id, not the title.`,
      confidenceBoundary: cleanBoundary,
    };
  }

  const store = await loadStore();
  const decisions: PendingDecision[] = store.decisions ?? [];
  const target = decisions.find((d) => d.id === id);
  if (!target) {
    return {
      claim,
      verdict: 'unverifiable' as Verdict,
      reason: `No decision "${id}" is recorded in this repository's decision store. It may belong to another repo, be un-consolidated, or be mistyped — recall or read the source before asserting it governs anything.`,
      confidenceBoundary: cleanBoundary,
    };
  }

  const indexCommit = await readIndexCommit(absDir);
  const retirement = buildRetirementGraph(decisions);
  const cycle = retirement.cycles.find((members) => members.includes(id));
  if (cycle) {
    return {
      claim,
      verdict: 'unverifiable' as Verdict,
      reason: `Decision "${id}" belongs to a supersession cycle (${cycle.join(' → ')} → ${cycle[0]}). No member is an authoritative terminal replacement; repair the decision history before citing any member as current.`,
      confidenceBoundary: cleanBoundary,
    };
  }
  if (retirement.retiredDecisionIds.has(id) && !retirement.supersededBy.has(id)) {
    return {
      claim,
      verdict: 'unverifiable' as Verdict,
      reason: `Decision "${id}" has a supersession chain that enters a cycle, so no authoritative terminal replacement can be determined. Repair the decision history before citing it as current.`,
      confidenceBoundary: cleanBoundary,
    };
  }
  const supersededBy = retirement.supersededBy.get(id);
  if (supersededBy) {
    const superseder = decisions.find((d) => d.id === supersededBy);
    const evidence = `decision ${id} ("${shortTitle(target.title)}") was superseded by ${supersededBy}${superseder ? ` ("${shortTitle(superseder.title)}")` : ''}`;
    const receipt: DecisionReceipt = {
      indexCommit,
      decision: { id, title: target.title, status: target.status, ...(target.recordedAt ? { recordedAt: target.recordedAt } : {}), ...(target.approvedBy ? { approvedBy: target.approvedBy } : {}), supersededBy },
      evidence,
    };
    return {
      claim,
      verdict: 'refuted' as Verdict,
      reason: `${evidence}. Citing it as current is stale — cite ${supersededBy} instead.`,
      receipt,
      confidenceBoundary: cleanBoundary,
    };
  }

  if (target.status === 'rejected') {
    const evidence = `decision ${id} ("${shortTitle(target.title)}") was rejected, so it is not authoritative`;
    return {
      claim,
      verdict: 'refuted' as Verdict,
      reason: `${evidence}. Do not cite it as governing code.`,
      receipt: { indexCommit, decision: { id, title: target.title, status: target.status, ...(target.recordedAt ? { recordedAt: target.recordedAt } : {}), ...(target.approvedBy ? { approvedBy: target.approvedBy } : {}) }, evidence } satisfies DecisionReceipt,
      confidenceBoundary: cleanBoundary,
    };
  }

  // Fail CLOSED on the status, in both directions. The status is repo content:
  //  (a) it is bounded before interpolation, exactly as the title is — a crafted
  //      multi-line status would otherwise forge its own lines inside the receipt
  //      this tool tells the agent to cite, under `verdict: 'confirmed'`.
  //  (b) only a status that actually puts the decision IN FORCE may confirm. "not
  //      rejected and not superseded" is not authority: a `draft` an attacker
  //      committed, a `phantom` with no matching code, or a `consolidated`
  //      intermediate would all have confirmed. Everything else is `unverifiable`
  //      — hedge or read the source — matching the rest of this module.
  const status = shortTitle(target.status);
  if (!AUTHORITATIVE_FOR_CITATION.has(target.status)) {
    return {
      claim,
      verdict: 'unverifiable' as Verdict,
      reason: `decision ${id} ("${shortTitle(target.title)}") is recorded with status "${status}", which is not an authoritative status (${[...AUTHORITATIVE_FOR_CITATION].join(', ')}). It is not superseded, but it is not in force either — do not cite it as governing code until it is.`,
      confidenceBoundary: cleanBoundary,
    };
  }

  const provenance = target.approvedBy === 'autopilot' && !target.humanReviewedAt
    ? ' (auto-accepted by decision autopilot, not yet human-reviewed — disclose this provenance when citing it)'
    : '';
  const evidence = `decision ${id} ("${shortTitle(target.title)}") is recorded with status "${status}"${provenance} and is not superseded by any recorded decision`;
  return {
    claim,
    verdict: 'confirmed' as Verdict,
    reason: `${evidence}; citing it as current is sound.`,
    receipt: { indexCommit, decision: { id, title: target.title, status: target.status, ...(target.recordedAt ? { recordedAt: target.recordedAt } : {}), ...(target.approvedBy ? { approvedBy: target.approvedBy } : {}) }, evidence } satisfies DecisionReceipt,
    confidenceBoundary: cleanBoundary,
  };
}

/**
 * Verify a structured structural claim against the deterministic call graph.
 * Read-only, offline, no LLM. Returns `unknown` (additive-by-cast like the
 * sibling handlers).
 */
export async function handleVerifyClaim(input: VerifyClaimInput): Promise<unknown> {
  const absDir = await validateDirectory(input.directory);

  if (!CLAIM_KINDS.has(input.kind)) {
    return { error: `Unknown claim kind "${input.kind}". Use one of: ${[...CLAIM_KINDS].join(', ')}.` };
  }
  if (!input.subject || !input.subject.trim()) {
    return { error: 'A claim must name a "subject" symbol.' };
  }

  // Decision-store claims verify against the recorded decisions, not the call
  // graph — branch before the (irrelevant) call-graph load so the structural
  // verifier path stays untouched.
  if (DECISION_KINDS.has(input.kind)) {
    return verifyDecisionCurrent(absDir, input.subject);
  }
  if (GRAPH_KINDS.has(input.kind)) {
    const { verifyGraphClaim } = await import('./claim-kinds-graph.js');
    return verifyGraphClaim(absDir, input.kind as 'decision-governed' | 'endpoint-implemented' | 'endpoint-consumed' | 'lease-current' | 'log-origin', input.subject.trim());
  }

  const needsObject = RELATIONAL_KINDS.has(input.kind);
  if (needsObject && (!input.object || !input.object.trim())) {
    return { error: `The "${input.kind}" claim relates two symbols — provide an "object" symbol.` };
  }

  const ctx = await readCachedContext(absDir);
  if (!ctx) return await diagnoseIndexUnservable(absDir);
  if (!ctx.callGraph) return { error: 'Call graph not available. Re-run analyze_codebase.' };
  const cg = ctx.callGraph as SerializedCallGraph;

  const claim = { kind: input.kind, subject: input.subject, ...(input.object ? { object: input.object } : {}) };
  const staleness = await computeStaleness(absDir);

  // ── Resolve the symbols; an unresolved/ambiguous symbol is unverifiable ──────
  const subjRes = resolveSymbol(cg, input.subject);
  if (!subjRes.node) {
    return {
      claim,
      verdict: 'unverifiable' as Verdict,
      reason: subjRes.how === 'ambiguous'
        ? `Subject "${input.subject}" is ambiguous — it matches ${subjRes.matched} symbols. ${ambiguityAdvice(subjRes)}`
        : await notFoundMessage(absDir, [input.subject], `Subject "${input.subject}" was not found in the call graph. It may be external, mis-spelled, or in an unindexed file.`),
      confidenceBoundary: assembleBoundary({
        extraCrossings: [{ kind: 'unindexed-repo', count: 0, detail: `"${input.subject}" does not resolve to an indexed symbol.` }],
        staleness,
      }),
    };
  }
  let objNode: FunctionNode | undefined;
  if (needsObject) {
    const objRes = resolveSymbol(cg, input.object!);
    if (!objRes.node) {
      return {
        claim,
        verdict: 'unverifiable' as Verdict,
        reason: objRes.how === 'ambiguous'
          ? `Object "${input.object}" is ambiguous — it matches ${objRes.matched} symbols. ${ambiguityAdvice(objRes)}`
          : await notFoundMessage(absDir, [input.object!], `Object "${input.object}" was not found in the call graph. It may be external, mis-spelled, or in an unindexed file.`),
        confidenceBoundary: assembleBoundary({
          extraCrossings: [{ kind: 'unindexed-repo', count: 0, detail: `"${input.object}" does not resolve to an indexed symbol.` }],
          staleness,
        }),
      };
    }
    objNode = objRes.node;
  }
  const subject = subjRes.node;

  // ── Dispatch the claim to its deterministic computation ──────────────────────
  let result: ClaimResult;
  switch (input.kind) {
    case 'calls':         result = verifyCalls(cg, subject, objNode!); break;
    case 'reaches':       result = verifyReach(cg, subject, objNode!, 'reaches'); break;
    case 'impacts':       result = verifyReach(cg, subject, objNode!, 'impacts'); break;
    case 'dead':          result = await verifyDead(absDir, cg, subject); break;
    case 'safe-to-change': result = verifySafeToChange(cg, subject); break;
    case 'tested':        result = await verifyTested(absDir, cg, subject); break;
    default:              return { error: `Unhandled claim kind "${input.kind}".` };
  }

  // ── Dynamic-boundary cap (change: disclose-dynamic-boundary-regions) ─────────
  // `dead` and `safe-to-change` are the two claims that assert an ABSENCE — of a caller, of risk —
  // and this is the tool an agent calls immediately before asserting to a human. A dispatch site
  // that can name the subject is exactly the evidence the absence is not established.
  //
  // `refuted` is untouched: it says the subject IS live / DOES have callers, a positive claim a
  // hidden caller can only reinforce. `confirmed` is capped to `unverifiable`. A verdict already
  // `unverifiable` for another crossing keeps its verdict and its reason, and the dynamic crossing
  // is APPENDED — so a subject that is both reached synthesizedly and sits next to a reflective
  // dispatch carries both reasons, neither silently overwriting the other.
  if ((input.kind === 'dead' || input.kind === 'safe-to-change') && result.verdict !== 'refuted') {
    const hit = await dynamicHitFor(absDir, subject);
    if (hit) {
      const crossing: KnownUnknowableCrossing = {
        kind: 'dynamic-boundary',
        // The qualifier names ONE site — the lowest-line caller-hiding one in the file that
        // qualified — so one is the honest count here. `count` is sites everywhere it appears; this
        // path discloses a single site rather than a scope's worth, and says so by carrying 1.
        count: 1,
        sites: [{ file: hit.file, line: hit.site.line, kind: hit.site.kind }],
        detail: 'A dispatch the call graph cannot follow — '
          + `${describeSite({ file: hit.file, line: hit.site.line, kind: hit.site.kind })} — `
          + `can reach "${subject.name}" without a graph edge, so its absence of callers is not established.`,
      };
      result = {
        ...result,
        verdict: 'unverifiable',
        reason: result.verdict === 'confirmed'
          ? `"${subject.name}" cannot be verified ${input.kind === 'dead' ? 'dead' : 'safe to change'}: `
            + `${qualificationReason(hit)}.`
          : `${result.reason} It is also bounded by ${qualificationReason(hit)}.`,
        extraCrossings: [...(result.extraCrossings ?? []), crossing],
      };
    }
  }

  // A cross-language binding (change: add-ffi-boundary-edges): a declared binding is called from
  // another language, possibly outside this repository; a computed foreign name may reach an exported
  // function with no edge. Either way "no caller" is not established.
  if ((input.kind === 'dead' || input.kind === 'safe-to-change') && result.verdict !== 'refuted') {
    const { loadFfiIndex, ffiCrossingFor } = await import('./ffi-disclosure.js');
    const crossing = ffiCrossingFor(await loadFfiIndex(absDir), subject);
    if (crossing) {
      result = {
        ...result,
        verdict: 'unverifiable',
        reason: result.verdict === 'confirmed'
          ? `"${subject.name}" cannot be verified ${input.kind === 'dead' ? 'dead' : 'safe to change'}: ${crossing.detail}`
          : `${result.reason} ${crossing.detail}`,
        extraCrossings: [...(result.extraCrossings ?? []), crossing],
      };
    }
  }

  // A second source for the absence (change: fix-unproven-absence-verdicts). The graph's "no
  // caller" is only as good as its extractor: a call at module level, inside a function it has no
  // node for, or through a renamed or dynamic import leaves no edge. So before either absence
  // claim is confirmed, the name must have no use the graph does not explain.
  if ((input.kind === 'dead' || input.kind === 'safe-to-change') && result.verdict === 'confirmed') {
    const crossing = await absenceCrossing(absDir, cg, subject, input.kind);
    if (crossing) {
      result = {
        ...result,
        verdict: 'unverifiable',
        reason: `"${subject.name}" cannot be verified ${input.kind === 'dead' ? 'dead' : 'safe to change'}: ${crossing.detail}`,
        extraCrossings: [...(result.extraCrossings ?? []), crossing],
      };
    }
  }

  const confidenceBoundary: ConfidenceBoundary = assembleBoundary({
    ...(result.basisEdges ? { basis: edgeBasis(result.basisEdges) } : {}),
    ...(result.extraCrossings ? { extraCrossings: result.extraCrossings } : {}),
    staleness,
  });

  // ── Receipt (citation): only for a decided verdict, never for unverifiable ───
  let receipt: Receipt | undefined;
  if (result.verdict !== 'unverifiable') {
    const anchorCtx = AnchorContext.open(absDir);
    if (anchorCtx) {
      try {
        const subjCert = anchorCtx.certificateForAnchor(toAnchor(subject));
        if (subjCert) {
          const indexCommit = await readIndexCommit(absDir);
          receipt = { indexCommit, subject: subjCert, evidence: result.reason };
          if (objNode) {
            const objCert = anchorCtx.certificateForAnchor(toAnchor(objNode));
            if (objCert) receipt.object = objCert;
          }
          if (result.receiptVia) receipt.via = result.receiptVia;
        }
      } finally {
        anchorCtx.close();
      }
    }
  }

  return {
    claim,
    verdict: result.verdict,
    reason: result.reason,
    ...(receipt ? { receipt } : {}),
    ...(result.extra ?? {}),
    confidenceBoundary,
  };
}

/**
 * The crossing that makes an absence claim unknowable, or null when the absence stands
 * (change: fix-unproven-absence-verdicts). In order: a method the language calls implicitly, or one
 * that may override a method of a type outside the index; for
 * `safe-to-change`, a liveness root whose callers are outside the graph; then any use of the name
 * the graph does not explain, or a search that could not finish.
 */
export async function absenceCrossing(
  absDir: string,
  cg: SerializedCallGraph,
  subject: FunctionNode,
  kind: 'dead' | 'safe-to-change',
): Promise<KnownUnknowableCrossing | null> {
  const implicit = implicitCallReason(subject);
  if (implicit) return { kind: 'implicit-call', count: 1, detail: `${implicit}.` };
  const base = (await externalBasesFor(absDir, cg, [subject])).get(subject.id);
  if (base) {
    return { kind: 'implicit-call', count: 1, detail: `"${subject.name}" is ${base}; code outside the index may call it with no edge in the graph.` };
  }
  const member = (await objectMembersFor(absDir, [subject])).get(subject.id);
  if (member) {
    return { kind: 'implicit-call', count: 1, detail: `"${subject.name}" is ${member}; whatever receives the object can call it by its key, often code outside the index, so no search can show that nothing calls it.` };
  }
  if (kind === 'safe-to-change') {
    const reason = await entryPointReason(absDir, cg, subject);
    if (reason) return { kind: 'entry-point', count: 1, detail: `${reason}.` };
  }
  // `dead` rests on every resolved caller being dead too: the graph reaches none of them. A caller
  // with a use the graph does not explain may be live, and then so is the subject. `safe-to-change`
  // is confirmed only with no resolved caller at all, so for it the subject is the whole set.
  const result = await unexplainedChainUses(absDir, cg, [subject], { throughCallers: kind === 'dead', maxChain: MAX_ABSENCE_CHAIN });
  if (!result.complete) {
    return { kind: 'unexplained-uses', count: 0, detail: `uses of "${subject.name}" outside the call graph could not be ruled out: ${result.reason}.` };
  }
  const found = result.bySubject.get(subject.id);
  if (found) return { kind: 'unexplained-uses', count: found.count, detail: found.detail };
  return null;
}

/** Most symbols an absence search covers for one `dead` claim (the subject and what reaches it). */
const MAX_ABSENCE_CHAIN = 1000;

/** A symbol anchor for a resolved node, for the receipt's grounding certificate. */
function toAnchor(node: FunctionNode): StructuralAnchor {
  return {
    nodeId: node.id,
    filePath: node.filePath,
    symbolName: node.name,
    ...(node.stableId ? { stableId: node.stableId } : {}),
  };
}
