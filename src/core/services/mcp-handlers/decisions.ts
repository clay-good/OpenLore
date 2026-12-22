/**
 * MCP tool handlers: decisions
 *
 * record_decision      — agent records an architectural decision during dev
 * list_decisions       — list pending/approved/all decisions
 * approve_decision     — approve a decision for syncing
 * reject_decision      — reject a decision
 * sync_decisions       — write approved decisions to spec.md files
 */

import { childEnvWithoutScopedTlsRelaxation } from '../tls-scope.js';
import { DECISIONS_KEPT_LOCALLY, NO_SPEC_SOURCE, SPEC_SOURCES_LOOKED_FOR } from '../../spec-sources/state.js';
import { spawn } from 'node:child_process';
import { validateDirectory, sanitizeMcpError, safeOpenspecDir } from './utils.js';
import { emit } from '../telemetry.js';
import {
  loadDecisionStore,
  updateDecisionStore,
  upsertDecisions,
  patchDecision,
  makeDecisionId,
  illegalPromotionToApproved,
} from '../../decisions/store.js';
import { syncApprovedDecisions } from '../../decisions/syncer.js';
import { isDecisionsLockHeld } from '../../runtime/advisory-lock.js';
import { buildSpecMap, matchFileToDomains } from '../../../core/drift/spec-mapper.js';
import { AnchorContext } from '../../decisions/anchor-adapter.js';
import { openLoreConfigUnavailableMessage, readOpenLoreConfig } from '../config-manager.js';
import { fileURLToPath } from 'node:url';
import type { DecisionConstraintBlock, PendingDecision, DecisionScope } from '../../../types/index.js';
import { decisionContentProvenance } from '../served-content.js';
import {
  DECISION_DISPOSITION_REASONS,
  describeDisposition,
  readDisposition,
} from '../../decisions/disposition.js';
import { validateDecisionConstraintBlock } from '../../decisions/constraint-ledger.js';
import { DECISIONS_REVIEW_COMMAND, resolveAutopilotMode } from '../../decisions/autopilot.js';
import { safeJoin } from '../../../utils/path-confinement.js';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { OPENSPEC_SPECS_SUBDIR } from '../../../constants.js';

type ConsolidateSpawnOutcome =
  | { outcome: 'started' }
  | { outcome: 'coalesced' }
  | { outcome: 'failed'; detail: string };

/**
 * Fire the detached `decisions --consolidate` that keeps the commit-time gate
 * instant. Hardened so a routine environment gap can never crash the long-lived
 * MCP server (harden-decision-consolidation):
 *   - if a consolidation run is already in flight, coalesce onto it (no second
 *     process, no new locking mechanism — the existing consolidation lock is the
 *     in-flight sentinel);
 *   - register `child.on('error')` so a pre-exec failure (ENOENT/EACCES) is a
 *     contained rejection, not an uncaught exception on the host process;
 *   - resolve the earlier of `spawn`/`error` (bounded — one event tick, not run
 *     completion, since the child is detached + unref'd) and return the outcome
 *     so the caller can report it honestly.
 */
async function spawnConsolidateBackground(
  rootPath: string,
  // '--background-sync' writes autopilot-accepted decisions to specs; it needs no coalescing,
  // since spec writes and the store CAS are idempotent.
  job: '--consolidate' | '--background-sync' = '--consolidate',
): Promise<ConsolidateSpawnOutcome> {
  // Coalesce: a run already underway will pick up this freshly-recorded draft.
  if (job === '--consolidate' && await isDecisionsLockHeld(rootPath)) {
    return { outcome: 'coalesced' };
  }

  // Resolve the consolidator from OUR OWN installation, never from the analyzed tree.
  // rootPath is an arbitrary caller-supplied directory — validateDirectory proves only
  // that it exists and is a directory, not that it is trusted — so honouring
  // <rootPath>/node_modules/.bin/openlore or <rootPath>/dist/cli/index.js would execute a
  // binary chosen by the code under analysis. OpenLore is pointed at untrusted repositories
  // by design; a static analyzer must not run what it is reading.
  // (CodeQL js/command-line-injection, alert 554.)
  //
  // process.execPath and this module's own path are both fixed by how OpenLore itself was
  // launched, so neither is reachable from tool input. Local-build dogfooding is preserved
  // in the setup that matters: running the repo's own dist resolves ownCli to that dist.
  let ownCli = fileURLToPath(new URL('../../../cli/index.js', import.meta.url));
  const { existsSync } = await import('node:fs');
  if (!existsSync(ownCli)) {
    // TypeScript source mode: use this installation's build, never a bare command
    // whose Windows cwd lookup or repository PATH entry can supply the executable.
    ownCli = fileURLToPath(new URL('../../../../dist/cli/index.js', import.meta.url));
  }
  if (!existsSync(ownCli)) return { outcome: 'failed', detail: 'OpenLore CLI build is unavailable' };
  const cmd = process.execPath;
  const args = [ownCli, 'decisions', job];

  return await new Promise<ConsolidateSpawnOutcome>((resolve) => {
    let settled = false;
    const settle = (o: ConsolidateSpawnOutcome) => {
      if (!settled) { settled = true; resolve(o); }
    };
    let child;
    try {
      // windowsHide: detached alone surfaces a console window on Windows.
      // The env helper drops a TLS relaxation scoped to one request, which a detached child
      // would otherwise keep for its whole life.
      child = spawn(cmd, args, { cwd: rootPath, detached: true, stdio: 'ignore', windowsHide: true, env: childEnvWithoutScopedTlsRelaxation() });
    } catch (err) {
      // Synchronous throw (rare — e.g. invalid args) is contained, never rethrown.
      settle({ outcome: 'failed', detail: (err as Error).message });
      return;
    }
    // Node emits exactly one of 'spawn' / 'error' for a spawn attempt; the error
    // listener is the fix for defect 1 — without it an ENOENT is an uncaught
    // exception in the MCP server process.
    child.on('error', (err: Error) => settle({ outcome: 'failed', detail: err.message }));
    child.on('spawn', () => {
      child!.unref();
      settle({ outcome: 'started' });
    });
  });
}

// ============================================================================
// record_decision
// ============================================================================

/**
 * Ceiling on a recorded decision's title/rationale. Matches the `maxLength: 4096`
 * the tool schema advertises for both, and `MAX_POLICY_TEXT` in constraint-ledger.ts
 * (which applies the same ceiling, but only when `constraints` is declared).
 */
const MAX_DECISION_TEXT = 4_096;

export async function handleRecordDecision(
  directory: string,
  title: string,
  rationale: string,
  consequences?: string,
  affectedFiles?: string[],
  supersedes?: string,
  scope?: DecisionScope,
  constraints?: DecisionConstraintBlock,
): Promise<unknown> {
  try {
    if (!title?.trim()) return { error: 'title is required and must not be empty.' };
    if (!rationale?.trim()) return { error: 'rationale is required and must not be empty.' };
    // Bound them UNCONDITIONALLY, the way queryTooLongError is applied elsewhere. The
    // schema advertises maxLength 4096 for both, and the constraint ledger enforces the
    // same ceiling — but only on the path where `constraints` is supplied. Omit
    // `constraints` and a multi-megabyte title was persisted to the decision store and
    // then re-read by every later list / sync / projection.
    for (const [field, value] of [['title', title], ['rationale', rationale]] as const) {
      if (value.length > MAX_DECISION_TEXT) {
        return {
          error: `${field} too long: ${value.length} characters (max ${MAX_DECISION_TEXT}). Shorten the ${field}.`,
        };
      }
    }

    const rootPath = await validateDirectory(directory);
    const store = await loadDecisionStore(rootPath);

    // Infer domain from affectedFiles via spec-map (best-effort, falls back to 'unknown')
    let primaryDomain = 'unknown';
    let inferredDomains: string[] = [];
    if (affectedFiles?.length) {
      try {
        const openloreConfig = await readOpenLoreConfig(rootPath);
        const openspecPath = safeOpenspecDir(rootPath, openloreConfig?.openspecPath);
        const specMap = await buildSpecMap({ rootPath, openspecPath });
        const domainSet = new Set<string>();
        for (const file of affectedFiles) {
          for (const domain of matchFileToDomains(file, specMap)) {
            domainSet.add(domain);
          }
        }
        inferredDomains = [...domainSet];
        if (inferredDomains.length > 0) primaryDomain = inferredDomains[0];
      } catch {
        // spec-map unavailable — keep 'unknown'
      }
    }

    const id = makeDecisionId(store.sessionId, primaryDomain, title.trim());
    if (constraints) {
      const findings = validateDecisionConstraintBlock({ id, title: title.trim(), rationale: rationale.trim() }, constraints);
      if (findings.length > 0) {
        return { error: findings.map((finding) => finding.message).join('; ') };
      }
    }

    // Re-recording something already decided must return that verdict, not open a
    // second draft the author will watch disappear the same way
    // (change: explain-decision-rejection). Match on the deterministic id (content
    // + session + domain) — the same identity the store already dedupes on.
    const existing = store.decisions.find((d) => d.id === id);
    if (existing) {
      const verdict = readDisposition(existing);
      if (verdict.disposition !== 'pending') {
        const entry = DECISION_DISPOSITION_REASONS[verdict.reason];
        return {
          id: existing.id,
          alreadyDecided: true,
          status: existing.status,
          disposition: verdict.disposition,
          reason: verdict.reason,
          reasonDescription: entry.description,
          ...(entry.nextAction ? { nextAction: entry.nextAction } : {}),
          ...(verdict.mergedIntoId ? { mergedIntoId: verdict.mergedIntoId } : {}),
          readVerdictWith: `openlore decisions status ${existing.id}`,
          message:
            `This decision was already recorded and decided: ${describeDisposition(existing)} ` +
            'No new draft was created.',
        };
      }
    }

    // Resolve scope: explicit caller value wins; otherwise auto-promote via deterministic signals.
    // Two independent triggers, either is sufficient:
    //   1. Structural: files span 2+ distinct top-level source dirs (file-topology, no LLM)
    //   2. Semantic: multiple domains inferred AND rationale contains contract/API keywords
    // Rationale-only matching is intentionally avoided — too fuzzy to be reliable under replay.
    let resolvedScope: DecisionScope = scope ?? 'component';
    if (!scope) {
      const topLevelDirs = new Set(
        (affectedFiles ?? []).map((f) => f.split('/').slice(0, 2).join('/')),
      );
      const hasStructuralCrossDomain = topLevelDirs.size >= 2;

      const lowerRationale = (rationale ?? '').toLowerCase();
      const isRefactorOrUtil =
        /\b(refactor|rename|extract|util|helper|constant|config|logging|test)\b/.test(lowerRationale);
      const hasContractKeyword =
        /\b(api|schema|contract|interface|protocol|auth|database|event|migration)\b/.test(lowerRationale);
      const hasSemanticCrossDomain = inferredDomains.length >= 2 && !isRefactorOrUtil && hasContractKeyword;

      if (hasStructuralCrossDomain || hasSemanticCrossDomain) {
        resolvedScope = 'cross-domain';
      }
    }

    // Resolve structural anchors deterministically against the call graph so the
    // decision can self-invalidate when the code it describes changes/dies. Best
    // effort: if no analysis exists yet, the decision is recorded unanchored and
    // falls back to file-level freshness from affectedFiles at recall time.
    let anchors: PendingDecision['anchors'];
    if (affectedFiles?.length) {
      const anchorCtx = AnchorContext.open(rootPath);
      if (anchorCtx) {
        try {
          const resolved = anchorCtx.resolveDecisionAnchors(
            affectedFiles,
            `${title} ${rationale} ${consequences ?? ''}`,
          );
          if (resolved.length) anchors = resolved;
        } finally {
          anchorCtx.close();
        }
      }
    }

    const decision: PendingDecision = {
      id,
      status: 'draft',
      scope: resolvedScope,
      ...(scope ? { authorScope: scope } : {}),
      title: title.trim(),
      rationale: rationale.trim(),
      consequences: consequences ?? '',
      proposedRequirement: null,
      affectedDomains: inferredDomains,
      affectedFiles: affectedFiles ?? [],
      anchors,
      supersedes,
      constraints,
      sessionId: store.sessionId,
      recordedAt: new Date().toISOString(),
      contentOrigin: 'agent-recorded',
      confidence: 'medium',
      syncedToSpecs: [],
    };

    // Decision autopilot accepts on record, with deterministic checks only: no LLM,
    // no gate (change: default-decision-autopilot-with-visible-trace).
    const mode = await resolveAutopilotMode(rootPath, await readOpenLoreConfig(rootPath).catch(() => null));
    const heldBack = mode.autopilot ? await autopilotHoldReason(rootPath, store, affectedFiles, supersedes) : undefined;
    const acceptPatch: Partial<PendingDecision> | undefined = mode.autopilot && !heldBack
      ? {
        status: 'auto-approved',
        approvedBy: 'autopilot',
        reviewedAt: decision.recordedAt,
        disposition: 'promoted',
        dispositionReason: 'auto-accepted-on-record',
        dispositionAt: decision.recordedAt,
      }
      : undefined;

    // CAS upsert so concurrent record_decision calls never lose a draft: the
    // id-keyed merge is re-applied to the latest store on a write conflict.
    // The decision id is derived from the committed store's sessionId (not the
    // separately-loaded one) so repeated records in a session dedupe correctly —
    // a fresh load of an absent store mints a new random sessionId. (harden-memory-integrity-invariant)
    let recordedId = id;
    const committed = await updateDecisionStore(rootPath, (s) => {
      recordedId = makeDecisionId(s.sessionId, primaryDomain, title.trim());
      // Autopilot accepts only a new decision or a still-pending draft of it —
      // never one a human (or consolidation) already decided.
      if (acceptPatch && s.decisions.find((d) => d.id === recordedId)?.status === 'draft') {
        return patchDecision(s, recordedId, acceptPatch);
      }
      return upsertDecisions(s, [{ ...decision, ...acceptPatch, id: recordedId, sessionId: s.sessionId }]);
    }, 'agent');

    const readVerdictWith = `openlore decisions status ${recordedId}`;
    if (acceptPatch && committed.decisions.find((d) => d.id === recordedId)?.status === 'auto-approved') {
      emit(rootPath, 'decisions', { event: 'decision_auto_approved', id: recordedId, title: title.trim(), transport: 'record' });
      const syncOutcome = await spawnConsolidateBackground(rootPath, '--background-sync');
      const syncNote = syncOutcome.outcome === 'failed'
        ? `Spec sync could NOT be started (${syncOutcome.detail}); the next recorded decision retries it.`
        : 'Spec sync is running in background.';
      return {
        id: recordedId,
        status: 'auto-approved' as const,
        disposition: 'promoted' as const,
        reason: 'auto-accepted-on-record' as const,
        autopilot: { on: true, reason: mode.reason },
        specSync: syncOutcome.outcome,
        readVerdictWith,
        reviewWith: DECISIONS_REVIEW_COMMAND,
        message: `Decision auto-accepted: "${title}" (decision autopilot: ${mode.reason}). ${syncNote} Review or reject it with \`${DECISIONS_REVIEW_COMMAND}\`.`,
      };
    }

    // Consolidate in background so commit-time gate is instant. The decision is
    // already committed (CAS upsert above), independent of the spawn's outcome —
    // report that outcome honestly rather than an unconditional "running".
    const spawnOutcome = await spawnConsolidateBackground(rootPath);
    // The response says DRAFT, not "recorded", and names where the verdict is read.
    // The tool proposes a decision; diff-grounded consolidation decides it
    // (change: explain-decision-rejection).
    const held = heldBack ? `Decision autopilot held it as a draft: ${heldBack}. ` : '';
    const message = held +
      (spawnOutcome.outcome === 'failed'
        ? `Draft decision recorded: "${title}". Consolidation could NOT be started (${spawnOutcome.detail}) — run \`openlore decisions --consolidate\` to decide it now, then read the verdict with \`${readVerdictWith}\`.`
        : spawnOutcome.outcome === 'coalesced'
          ? `Draft decision recorded: "${title}". Consolidation already running — this draft will be picked up by the in-flight run. Read its verdict with \`${readVerdictWith}\`.`
          : `Draft decision recorded: "${title}". Diff-grounded consolidation is running in background and will promote, merge, or reject it with a stated reason. Read the verdict with \`${readVerdictWith}\`.`);

    return {
      id: recordedId,
      status: 'draft' as const,
      disposition: 'pending' as const,
      reason: 'awaiting-consolidation' as const,
      consolidation: spawnOutcome.outcome,
      ...(heldBack ? { autopilot: { on: true, reason: mode.reason, heldBack } } : {}),
      readVerdictWith,
      message,
    };
  } catch (err) {
    return { error: sanitizeMcpError(err) };
  }
}

/**
 * Why autopilot must not accept this decision yet, or undefined. Deterministic:
 * every anchored file exists, and a superseded decision is still in force.
 */
async function autopilotHoldReason(
  rootPath: string,
  store: { decisions?: PendingDecision[] },
  affectedFiles: string[] | undefined,
  supersedes: string | undefined,
): Promise<string | undefined> {
  for (const file of affectedFiles ?? []) {
    try {
      await stat(safeJoin(rootPath, file));
    } catch {
      return `anchored file not found: ${file}`;
    }
  }
  if (supersedes) {
    const { verifyDecisionCurrent } = await import('./claim-verification.js');
    const verdict = await verifyDecisionCurrent(rootPath, supersedes, async () => store) as { verdict: string; reason?: string };
    if (verdict.verdict !== 'confirmed') return `superseded decision ${supersedes} is not live (${verdict.reason ?? verdict.verdict})`;
  }
  return undefined;
}

// ============================================================================
// list_decisions
// ============================================================================

export async function handleListDecisions(
  directory: string,
  status?: string,
): Promise<unknown> {
  try {
    const rootPath = await validateDirectory(directory);
    const store = await loadDecisionStore(rootPath);

    const decisions = status
      ? store.decisions.filter((d) => d.status === status)
      : store.decisions;

    return {
      total: decisions.length,
      sessionId: store.sessionId,
      updatedAt: store.updatedAt,
      decisions: decisions.map((d) => ({
        id: d.id,
        status: d.status,
        title: d.title,
        rationale: d.rationale,
        servedContentMetadata: { provenance: decisionContentProvenance(d) },
        confidence: d.confidence,
        affectedDomains: d.affectedDomains,
        affectedFiles: d.affectedFiles,
        proposedRequirement: d.proposedRequirement,
        recordedAt: d.recordedAt,
        syncedToSpecs: d.syncedToSpecs,
        verificationEvidence: d.verificationEvidence,
        contentOrigin: d.contentOrigin,
        // The verdict travels with the record: a caller reading the list can tell a
        // promoted decision from one still awaiting consolidation, and the author's
        // own wording survives a consolidator rewrite
        // (change: explain-decision-rejection).
        ...(() => {
          const v = readDisposition(d);
          return {
            disposition: v.disposition,
            dispositionReason: v.reason,
            ...(v.mergedIntoId ? { mergedIntoId: v.mergedIntoId } : {}),
          };
        })(),
        ...(d.authorStatement ? { authorStatement: d.authorStatement } : {}),
        // Provenance is always disclosed: an autopilot-accepted decision is
        // authoritative but never presented as human-reviewed. (add-decision-autopilot)
        ...(d.approvedBy ? { approvedBy: d.approvedBy } : {}),
        ...(d.humanReviewedAt ? { humanReviewedAt: d.humanReviewedAt } : {}),
        ...(d.constraints ? { constraints: d.constraints } : {}),
      })),
    };
  } catch (err) {
    return { error: sanitizeMcpError(err) };
  }
}

// ============================================================================
// approve_decision
// ============================================================================

export async function handleApproveDecision(
  directory: string,
  id: string,
  note?: string,
): Promise<unknown> {
  try {
    const rootPath = await validateDirectory(directory);
    const store = await loadDecisionStore(rootPath);

    const decision = store.decisions.find((d) => d.id === id);
    if (!decision) return { error: `Decision ${id} not found.` };
    // Transition guard: refuse promoting a rejected (or already-synced) decision
    // to approved — a recorded human verdict is never reversed as a side-effect.
    const illegal = illegalPromotionToApproved(id, decision.status, decision.reviewNote);
    if (illegal) return { error: illegal };

    const committed = await updateDecisionStore(rootPath, (s) => patchDecision(s, id, {
      status: 'approved',
      approvedBy: 'human',
      reviewedAt: new Date().toISOString(),
      reviewNote: note,
    }), 'human');
    // The patch no-ops if the decision was concurrently removed/synced — report
    // honestly rather than a false success.
    const after = committed.decisions.find((d) => d.id === id);
    if (!after || after.status !== 'approved') {
      return { error: `Decision ${id} could not be approved — it was concurrently removed or changed.` };
    }
    emit(rootPath, 'decisions', { event: 'decision_approved', id, title: decision.title });

    return { id, status: 'approved', title: decision.title };
  } catch (err) {
    return { error: sanitizeMcpError(err) };
  }
}

// ============================================================================
// reject_decision
// ============================================================================

export async function handleRejectDecision(
  directory: string,
  id: string,
  note?: string,
): Promise<unknown> {
  try {
    const rootPath = await validateDirectory(directory);
    const store = await loadDecisionStore(rootPath);

    const decision = store.decisions.find((d) => d.id === id);
    if (!decision) return { error: `Decision ${id} not found.` };

    const committed = await updateDecisionStore(rootPath, (s) => patchDecision(s, id, {
      status: 'rejected',
      reviewedAt: new Date().toISOString(),
      reviewNote: note,
    }), 'human');
    const after = committed.decisions.find((d) => d.id === id);
    if (!after || after.status !== 'rejected') {
      return { error: `Decision ${id} could not be rejected — it was concurrently removed or changed.` };
    }
    emit(rootPath, 'decisions', { event: 'decision_rejected', id, title: decision.title });

    return { id, status: 'rejected', title: decision.title };
  } catch (err) {
    return { error: sanitizeMcpError(err) };
  }
}

// ============================================================================
// sync_decisions
// ============================================================================

export async function handleSyncDecisions(
  directory: string,
  dryRun = false,
  id?: string,
): Promise<unknown> {
  try {
    const rootPath = await validateDirectory(directory);
    const openloreConfig = await readOpenLoreConfig(rootPath);
    if (!openloreConfig) return { error: await openLoreConfigUnavailableMessage(rootPath) };

    const openspecPath = safeOpenspecDir(rootPath, openloreConfig.openspecPath);
    const specMap = await buildSpecMap({ rootPath, openspecPath });

    let store = await loadDecisionStore(rootPath);

    // If a specific id is given, promote it to approved before syncing. Commit
    // the promotion through the CAS store update (not a locally-loaded copy) and
    // re-verify it landed — the same patch-then-verify discipline as
    // approve_decision/reject_decision. This is what stops a draft recorded
    // concurrently between the load above and the sync from being clobbered:
    // the CAS re-applies the patch to the latest store, preserving that draft.
    if (id) {
      const decision = store.decisions.find((d) => d.id === id);
      if (!decision) return { error: `Decision ${id} not found.` };
      // Transition guard: sync must never resurrect a rejected decision (or
      // re-promote a synced one) by promoting it to approved before the write.
      const illegal = illegalPromotionToApproved(id, decision.status, decision.reviewNote);
      if (illegal) return { error: illegal };
      store = await updateDecisionStore(
        rootPath,
        (s) => patchDecision(s, id, { status: 'approved' }),
        'human',
      );
      const after = store.decisions.find((d) => d.id === id);
      if (!after || (after.status !== 'approved' && after.status !== 'synced')) {
        return { error: `Decision ${id} could not be promoted for sync — it was concurrently removed or changed.` };
      }
    }

    // No OpenSpec corpus: nothing to sync into, and no spec folder is created for it (change:
    // spec-framework-neutrality, task 2.5). The decisions stay in the store.
    if (!(await stat(join(openspecPath, OPENSPEC_SPECS_SUBDIR)).then(() => true, () => false))) {
      return {
        synced: [], errors: [], modifiedSpecs: [], dryRun,
        skipped: { reason: NO_SPEC_SOURCE, lookedFor: [...SPEC_SOURCES_LOOKED_FOR], note: DECISIONS_KEPT_LOCALLY },
      };
    }

    const { result } = await syncApprovedDecisions(store, {
      rootPath,
      openspecPath,
      specMap,
      dryRun,
    });

    emit(rootPath, 'decisions', { event: 'decisions_synced', count: result.synced.length, dry_run: dryRun });

    return {
      synced: result.synced.map((d) => ({ id: d.id, title: d.title, specs: d.syncedToSpecs })),
      errors: result.errors,
      modifiedSpecs: result.modifiedSpecs,
      dryRun,
    };
  } catch (err) {
    return { error: sanitizeMcpError(err) };
  }
}
