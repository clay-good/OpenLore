/**
 * verify_change — the deterministic verification feedback loop (change: add-verification-feedback-loop).
 *
 * Composes the existing diff-based conclusions into ONE ordered, actionable receipt: what the
 * change breaks, who it affects, and which tests to run — each item with its subject, the check
 * that produced it, a severity, and a single next action. It performs no new analysis and invents
 * no finding codes; it projects the signals its component conclusions already compute.
 *
 * Today it composes `blast_radius` — which itself already composes `select_tests` (tests to run)
 * and the spec/memory/decision drift passes — plus `structural_diff` (removed / re-signed functions
 * and new calls into deprecated code), the generated-file guard (`generated-file-edited`: a
 * generated file or lockfile edited without its source; change: add-generated-file-guard), the
 * phantom-reference check (imports, named exports, and packages the diff adds that resolve to
 * nothing; change: add-phantom-reference-findings), and structural_diff's check-weakening facts (a
 * test removed, skipped, or stripped of assertions, an expected value edited, a suppression or a
 * discarded error added, a check config relaxed; change: add-check-weakening-findings). It is
 * advisory, read-only, offline, and grader-not-author:
 * it names the tests to run and the breaks to fix; it never runs the tests or edits a file.
 *
 * It also folds in, each scoped to this diff (change: add-verification-feedback-loop): breaking and
 * unprovable exports with their in-repo consumers (`certify_public_surface`), contract breaks and
 * parity gaps in the files the diff changes (`certify_service_contract`), env keys the diff stops
 * reading that infrastructure still sets (`blast_radius` envDeclarations), import edges the diff
 * adds that break a declared architecture rule, `secret-added`, and `cycle-introduced`
 * (`diff-structure-checks.ts`). Each `nextAction` states a fact, never an order.
 *
 * NoRedundantConclusions: each component still answers its own question. verify_change only
 * assembles their answers for one diff into one next-action list.
 */

import { computeBlastRadius, type BlastRadiusBriefing } from './blast-radius.js';
import { provenNeutralClaim } from '../symbol-changed-set.js';
import { handleStructuralDiff } from './structural-diff.js';
import { validateDirectory, readCachedContext } from './utils.js';
import { guardDiff, type DiffGuardResult } from '../generated-file-guard.js';
import { checkPhantomReferences, type PhantomReferenceResult } from '../phantom-references.js';
import { readOpenLoreConfig } from '../config-manager.js';
import { classifyFindings, effectivePolicy, type ClassifiedFinding, type EnforcementPolicy, type GovernanceFinding } from './enforcement-policy.js';
import { addedLineText, addedSecrets, confirmCycles, importEdgeDelta, introducedCycles, newArchitectureViolations, type DiffFile } from '../diff-structure-checks.js';
import { checkCoversDiff, PROVEN_NEUTRAL_CHECK } from './check-coverage.js';
import { migrationCheckIncomplete, migrationTargetFindings } from '../migration-targets.js';
import type { UseCompatibility } from './use-compatibility.js';
import type { PublishedVerdict } from './published-package.js';
import { raiseToLine } from '../ownership-evidence.js';

type Severity = 'critical' | 'error' | 'warning' | 'info';
const SEVERITY_RANK: Record<Severity, number> = { critical: 0, error: 1, warning: 2, info: 3 };
const RISK_TO_SEVERITY: Record<string, Severity> = {
  critical: 'critical', high: 'error', medium: 'warning', low: 'info', none: 'info',
};

/** One actionable line of the receipt. */
export interface ReceiptItem {
  subject: string;
  /** The component check that produced this item. */
  check: string;
  severity: Severity;
  /** The fact the next step rests on: the check, file, or consumers it names. Never an order. */
  nextAction: string;
  /** The registered finding this item states, when it states one (its code, subject, and proof). */
  finding?: { code: string; subject: string; discriminator?: string; location?: { path: string; line?: number } };
  /** A breaking export's in-repository consumer files (at most 20). */
  consumers?: string[];
  /** A still-set env key: its name and the files that set it (its identity holds when lines move). */
  env?: { name: string; files: string[] };
  /**
   * For a breaking export: whether its known uses still fit the new declaration, and whether the
   * symbol is published outside this repository. The before-stop hand-back rule reads these to pick
   * one action (change: make-stop-quiet-and-fast); absent means not assessed, never "nothing breaks".
   */
  useCompatibility?: UseCompatibility;
  published?: PublishedVerdict;
}

export interface VerifyChangeInput {
  directory: string;
  baseRef?: string;
  /**
   * Grade the staged diff. Every composed check reads the working tree, so this is graded only
   * when the working tree holds nothing beyond the index (no unstaged change, no untracked file);
   * otherwise the call fails naming the files.
   */
  staged?: boolean;
  /**
   * Internal (the before-stop hook; not an MCP input): the epoch time by which every check folded in
   * after blast_radius must have answered. A check still running then is incomplete
   * (`checksIncomplete`), so the receipt is returned inside the hook's own limit.
   */
  deadline?: number;
}

/** The receipt's shape version: a field added or changed in meaning raises it. */
export const VERIFY_CHANGE_SCHEMA_VERSION = 1;

/**
 * One check's facts. `partial`: it ran, but did not assess everything (a cap, a skipped file), so
 * the absence of an item from it is not a clean result.
 */
interface CheckFacts { findings: GovernanceFinding[]; boundaries: string[]; partial?: true }

/** The request-body check's facts. */
export interface ReceiptPayload extends CheckFacts { notAssessed: number }

/** The facts of the checks folded in by add-verification-feedback-loop; each may have failed. */
export interface ReceiptExtras {
  publicSurface?: PublicSurfaceFacts | { error: string };
  contract?: CheckFacts | { error: string };
  architecture?: CheckFacts | { error: string };
  secrets?: CheckFacts | { error: string };
  cycles?: (CheckFacts & { omitted: number }) | { error: string };
}

/** What the public-surface diff found: its findings (after the accepted baseline) and its changes. */
export interface PublicSurfaceFacts {
  partial?: true;
  /** Where the root sits in the repository: the surface names files by repository path. */
  rootPrefix?: string;
  findings: GovernanceFinding[];
  changes: Array<{ name: string; file: string; changeKind: string; class: string; reasons?: string[]; consumers?: Array<{ file: string; at?: string }>; consumersTruncated?: number; rename?: { to: string; file: string; nameOnlyAtDeclaration?: boolean }; useCompatibility?: UseCompatibility; published?: PublishedVerdict }>;
  boundaries: string[];
}

const DEFAULT_ITEM_CAP = 25;

/** The fact behind each phantom-reference code; the finding message carries the evidence. */
const NEXT_ACTION_BY_CODE: Record<string, string> = {
  'unresolved-internal-import': 'No file is at that path in the working tree.',
  'unresolved-internal-symbol': 'The target module does not export that name.',
  'undeclared-dependency': 'No manifest in scope declares that package.',
  'unpinned-dependency': 'The lockfile beside the manifest does not pin that package, so a clean install does not have it.',
};

/** The fact behind each check-weakening code (the finding message names the test and the code it reached). */
const WEAKENING_FACT: Record<string, string> = {
  'test-removed': 'The test is gone, and no test with the same body appears under another name.',
  'test-disabled': 'The test no longer runs.',
  'assertions-reduced': 'The test checks less than it did at the base.',
  'expected-value-changed': 'The expected value changed, and the code it checks did not.',
  'suppression-added': 'A suppression now hides what the check reported there.',
  'error-swallowed': 'The error is now discarded.',
  'check-config-relaxed': 'The check config is less strict than at the base.',
};

const CONTRACT_FACT: Record<string, string> = {
  'contract-breaking': 'Clients written for the base schema may fail against the new one; consumers outside this repository are not assessed.',
  'contract-declared-unimplemented': 'The specification declares an operation that no indexed route handler serves.',
  'contract-implemented-undeclared': 'A route handler serves an operation under a path the specification covers, and the specification does not declare it.',
};

/** Keep the findings an enforcement policy does not turn off, and say whether one blocks. */
/** Finding codes the enforcement policy turned off in this receipt: present, not shown. */
let offCodes = new Set<string>();
function gate(findings: readonly GovernanceFinding[] | undefined, policy?: EnforcementPolicy): { kept: ClassifiedFinding[]; gated: boolean } {
  if (!findings?.length) return { kept: [], gated: false };
  const g = classifyFindings(findings, policy);
  for (const f of g.classified) if (f.enforcementClass === 'off') offCodes.add(f.code);
  return { kept: g.classified.filter(f => f.enforcementClass !== 'off'), gated: g.gated };
}

const findingRef = (f: GovernanceFinding): NonNullable<ReceiptItem['finding']> => ({
  code: f.code, subject: f.subject,
  ...(f.discriminator ? { discriminator: f.discriminator } : {}),
  ...(f.location ? { location: f.location } : {}),
});

const filesText = (files: readonly string[]): string =>
  `${files.slice(0, 3).join(', ')}${files.length > 3 ? ` and ${files.length - 3} more` : ''}`;

interface StructuralDiffShape {
  summary?: { removedFunctions?: number; signatureChanges?: number; deprecatedCallsAdded?: number };
  removed?: Array<{ name?: string; file?: string }>;
  signatureChanged?: Array<{ name?: string; file?: string }>;
  deprecatedCalls?: { added?: Array<{ callerName?: string; calleeName?: string; file?: string }> };
  checkWeakening?: {
    baseline?: { ref: string; commit: string };
    findings?: ClassifiedFinding[];
    notAssessed?: Array<{ file: string; shapes: string[]; reason: string }>;
    silenced?: Array<{ code: string; subject: string }>;
    boundaries?: string[];
    incomplete?: string[];
    error?: string;
  };
  error?: string;
}

/**
 * What the use check made of a breaking export's known uses, as one sentence for the receipt line.
 * Empty when the check was not run: its silence is never a clean result (change:
 * make-stop-quiet-and-fast).
 */
function useText(v: UseCompatibility | undefined): string {
  if (!v) return '';
  const where = (u: { file: string; line?: number; detail: string }): string => `${u.file}${u.line ? `:${u.line}` : ''} ${u.detail}`;
  const n = (listed: number, total?: number): number => total ?? listed;
  // The verdict lists at most a handful and keeps the exact total, so a reader must be told the
  // list is cut; the sibling clause about the census cap already says so (round 3 review).
  const more = (listed: number, total?: number): string => (total && total > listed ? `, and ${total - listed} more` : '');
  const parts: string[] = [];
  if (v.incompatible.length) parts.push(`${n(v.incompatible.length, v.incompatibleTotal)} known use(s) do not fit the new declaration: ${v.incompatible.map(where).join('; ')}${more(v.incompatible.length, v.incompatibleTotal)}`);
  if (v.unchecked.length) parts.push(`${n(v.unchecked.length, v.uncheckedTotal)} known use(s) could not be checked: ${v.unchecked.map(where).join('; ')}${more(v.unchecked.length, v.uncheckedTotal)}`);
  if (v.fits) parts.push(`${v.fits} known use(s) fit the new declaration`);
  return parts.length ? ` ${parts.join('. ')}.` : '';
}

/**
 * Project a blast-radius briefing and a structural diff into the ordered, severity-ranked receipt.
 * Pure (no I/O) so the projection is tested with synthetic inputs, not only via a real diff.
 */
export function projectVerifyReceipt(
  b: BlastRadiusBriefing,
  sd: StructuralDiffShape,
  guard?: DiffGuardResult | { error: string },
  policy?: EnforcementPolicy,
  references?: PhantomReferenceResult | { error: string },
  payload?: (Omit<ReceiptPayload, 'partial'> & { partial?: true }) | { error: string },
  extras: ReceiptExtras = {},
  /**
   * The diff's changed paths. A check is named incomplete only when one of them is a file it
   * covers, and is reported not applicable when the diff holds none (change:
   * make-stop-quiet-and-fast, task 1.4). Absent: every check is named as before.
   */
  changedPaths: ReadonlySet<string> = new Set(),
): Record<string, unknown> {
  offCodes = new Set<string>();
  const items: ReceiptItem[] = [];
  const boundaries: string[] = [...b.caveats];

  // ── Affected / risk (blast_radius) ──
  if (b.impact.highestRiskLevel !== 'none' && b.impact.maxAffectedCallers > 0) {
    items.push({
      subject: `${b.changed.symbols} changed symbol(s), up to ${b.impact.maxAffectedCallers} affected caller(s)`,
      check: 'blast_radius',
      severity: RISK_TO_SEVERITY[b.impact.highestRiskLevel] ?? 'warning',
      nextAction: b.impact.layersCrossed.length
        ? `The affected callers cross the layers ${b.impact.layersCrossed.join(', ')}.`
        : `Up to ${b.impact.maxAffectedCallers} caller(s) reach the changed symbols.`,
    });
  }
  // ── Proven-neutral edits (change: add-behavior-neutral-change-verdict): one statement, no action ──
  // "The diff is neutral" needs the count of every file the diff names; without it only the part is
  // stated. A count is enough: a proven-neutral file differs between the merge-base and the working
  // tree, so it is one of `changedPaths`, and equal counts mean the two sets are the same.
  const neutral = b.changeGranularity && provenNeutralClaim(b.changeGranularity, changedPaths.size || undefined);
  const neutralItem: ReceiptItem | undefined = neutral && {
    subject: neutral.subject,
    check: PROVEN_NEUTRAL_CHECK,
    severity: 'info',
    nextAction: neutral.whole && !b.tests.unavailable && b.tests.count === 0 ? `${neutral.text} No test is selected for it.` : neutral.text,
  };
  for (const hub of b.impact.hubsTouched.slice(0, 5)) {
    items.push({
      subject: `hub ${hub.symbol} (fan-in ${hub.fanIn})`,
      check: 'blast_radius',
      severity: 'warning',
      nextAction: `${hub.fanIn} caller(s) depend on this hub.`,
    });
  }

  // ── Breaking exports (certify_public_surface): the richer line for a removed or re-signed export ──
  const surfaceOk = extras.publicSurface && !('error' in extras.publicSurface) ? extras.publicSurface : undefined;
  if (extras.publicSurface && 'error' in extras.publicSurface) boundaries.push(`public-surface check unavailable: ${extras.publicSurface.error}`);
  else if (surfaceOk) boundaries.push(...surfaceOk.boundaries);
  const surfaceGate = gate(surfaceOk?.findings, policy);
  /** `file::name` of every export with a kept finding: structural_diff's line for it is dropped. */
  const surfaceNamed = new Set<string>();
  {
    const bySubject = new Map<string, ClassifiedFinding[]>();
    for (const f of surfaceGate.kept) (bySubject.get(f.subject) ?? bySubject.set(f.subject, []).get(f.subject)!).push(f);
    for (const [subject, fs] of bySubject) {
      const change = surfaceOk!.changes.find(c => `${c.file}::${c.name}` === subject);
      const top = [...fs].sort((a, z) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[z.severity])[0];
      const name = change?.name ?? subject.slice(subject.lastIndexOf('::') + 2);
      const file = change?.file ?? subject.slice(0, subject.lastIndexOf('::'));
      surfaceNamed.add(`${file}::${name}`);
      const consumers = [...new Set((change?.consumers ?? []).map(c => c.file))].sort();
      // Where each consumer uses it: the calling function and its line when the index knows them.
      const sites = [...new Set((change?.consumers ?? []).map(c => c.at ?? c.file))].sort();
      const breaking = top.severity === 'error';
      items.push({
        subject: `exported ${name} (${file}) ${(change?.changeKind ?? 'changed').replace(/-/g, ' ')}${change?.rename ? ` to ${change.rename.to} (${change.rename.file})` : ''}: ${breaking ? 'breaks' : 'triggers'} ${fs.map(f => f.code).join(', ')}`,
        check: 'public_surface',
        severity: top.severity,
        nextAction: !breaking
          ? `Compatibility is not proven from the signatures${change?.reasons?.length ? ` (${change.reasons.slice(0, 2).join('; ')})` : ''}.`
          : consumers.length
            ? `Used in this repository by ${filesText(sites)}${change?.consumersTruncated ? `, and by ${change.consumersTruncated} more consumer(s) past the census cap` : ''}; consumers outside it are not assessed.${useText(change?.useCompatibility)}`
            : 'No file in this repository uses it; consumers outside it are not assessed.',
        // One export, one break: identified by its rule codes, not by the signature text, so a further
        // edit of a still-broken signature is the same finding.
        finding: { ...findingRef(top), discriminator: [...new Set(fs.map(f => f.code))].sort().join(',') },
        ...(consumers.length ? { consumers: consumers.slice(0, 20) } : {}),
        // The hand-back rule reads these; they state no new finding and change no severity.
        ...(change?.useCompatibility ? { useCompatibility: change.useCompatibility } : {}),
        ...(change?.published ? { published: change.published } : {}),
      });
    }
  }

  // ── Structural delta (structural_diff): removed / re-signed functions, deprecated calls ──
  if (sd.error) {
    boundaries.push(`structural_diff unavailable: ${sd.error}`);
  } else {
    // The public-surface check names a file by repository path, structural_diff by root path (they
    // differ below a monorepo root): the same export is one line either way.
    const rootPrefix = surfaceOk?.rootPrefix ?? '';
    const namedBySurface = (name?: string, file?: string) => !!name && !!file
      && (surfaceNamed.has(`${file}::${name}`) || (!!rootPrefix && surfaceNamed.has(`${rootPrefix}${file}::${name}`)));
    for (const r of sd.removed ?? []) {
      if (namedBySurface(r.name, r.file)) continue;
      items.push({
        subject: `removed ${r.name ?? '?'}${r.file ? ` (${r.file})` : ''}`,
        check: 'structural_diff',
        severity: 'error',
        nextAction: 'The function is gone from the working tree; a caller that still names it breaks.',
      });
    }
    for (const s of sd.signatureChanged ?? []) {
      if (namedBySurface(s.name, s.file)) continue;
      items.push({
        subject: `signature changed: ${s.name ?? '?'}${s.file ? ` (${s.file})` : ''}`,
        check: 'structural_diff',
        severity: 'warning',
        nextAction: 'Its call sites were written for the base signature.',
      });
    }
    for (const d of sd.deprecatedCalls?.added ?? []) {
      items.push({
        subject: `new call into deprecated ${d.calleeName ?? '?'} from ${d.callerName ?? '?'}`,
        check: 'structural_diff',
        severity: 'info',
        nextAction: `${d.calleeName ?? 'The callee'} is marked deprecated; this diff adds a call to it.`,
      });
    }
  }

  // ── Generated files edited by hand (generated-file guard) ──
  // Classified by the operator's enforcement.policy; a code set to `off` is dropped entirely.
  const guardGate = gate(guard && !('error' in guard) ? guard.findings : undefined, policy);
  const guardFindings = guardGate.kept;
  if (guard && 'error' in guard) boundaries.push(`generated-file guard unavailable: ${guard.error}`);
  else if (guard) boundaries.push(...guard.boundaries);
  const factsByFile = new Map((guard && !('error' in guard) ? guard.facts : []).map(f => [f.file, f]));
  for (const f of guardFindings) {
    const fact = factsByFile.get(f.subject);
    const sources = fact && fact.generatedFrom !== 'unknown' ? fact.generatedFrom : [];
    const regen = fact && fact.regenerateWith !== 'unknown' ? fact.regenerateWith : null;
    items.push({
      subject: f.message,
      check: 'generated_file_guard',
      severity: f.severity,
      nextAction: fact?.kind === 'lockfile'
        ? 'The lockfile changed and no manifest of its ecosystem did; a lockfile is normally written by its package manager.'
        : sources.length && fact?.sourceNotFound?.length !== sources.length
          ? `Its source is ${sources.join(', ')}${regen ? `, regenerated with \`${regen}\`` : ''}; a hand edit here is lost on the next generator run.`
          : sources.length
            ? `The header names ${sources.join(', ')} as its source, and no file is at that path${regen ? `; it is regenerated with \`${regen}\`` : ''}.`
            : regen
              ? `Its source is unknown; it is regenerated with \`${regen}\`, which may overwrite a hand edit.`
              : 'Its source is unknown; the next generator run may overwrite a hand edit.',
      // The file's kind (generated, vendored, lockfile): the after-edit hook's discriminator too.
      finding: { ...findingRef(f), ...(fact ? { discriminator: fact.kind } : {}) },
    });
  }

  // ── References the diff adds that resolve to nothing (phantom-reference check) ──
  const refsOk = references && !('error' in references) ? references : undefined;
  if (references && 'error' in references) boundaries.push(`reference check unavailable: ${references.error}`);
  else if (refsOk) boundaries.push(...refsOk.boundaries);
  const refGate = gate(refsOk?.findings, policy);
  const refFindings = refGate.kept;
  for (const f of refFindings) {
    items.push({
      subject: f.message,
      check: 'phantom_references',
      severity: f.severity,
      nextAction: NEXT_ACTION_BY_CODE[f.code] ?? 'The reference resolves to nothing in this repository.',
      finding: findingRef(f),
    });
  }
  // A reference that could not be judged is said once, with its count — never read as resolved.
  if (refsOk && refsOk.notAssessed.length) {
    boundaries.push(`${refsOk.notAssessed.length} added reference${refsOk.notAssessed.length === 1 ? '' : 's'} could not be assessed (${[...new Set(refsOk.notAssessed.map(n => n.reason))].slice(0, 3).join('; ')}).`);
  }

  // ── Request bodies in the changed files against their operations (add-contract-graph-projection) ──
  if (payload && 'error' in payload) boundaries.push(`request-body check unavailable: ${payload.error}`);
  else if (payload) {
    boundaries.push(...payload.boundaries);
    if (payload.notAssessed) boundaries.push(`${payload.notAssessed} request bod${payload.notAssessed === 1 ? 'y' : 'ies'} in the changed files could not be read as a literal, so ${payload.notAssessed === 1 ? 'it was' : 'they were'} not checked.`);
  }
  const payloadGate = gate(payload && !('error' in payload) ? payload.findings : undefined, policy);
  const payloadFindings = payloadGate.kept;
  for (const f of payloadFindings) {
    items.push({
      subject: f.message,
      check: 'contract_payload',
      severity: f.severity,
      nextAction: 'The operation requires the property, and the request body at this call does not send it.',
      finding: findingRef(f),
    });
  }

  // ── Contract breaks and parity (certify_service_contract) ──
  const contractOk = extras.contract && !('error' in extras.contract) ? extras.contract : undefined;
  if (extras.contract && 'error' in extras.contract) boundaries.push(`service-contract check unavailable: ${extras.contract.error}`);
  else if (contractOk) boundaries.push(...contractOk.boundaries);
  const contractGate = gate(contractOk?.findings, policy);
  for (const f of contractGate.kept) {
    items.push({
      subject: f.message,
      check: 'service_contract',
      severity: f.severity,
      nextAction: CONTRACT_FACT[f.code] ?? 'The schema and the code that serves or calls it disagree.',
      finding: findingRef(f),
    });
  }

  // ── Env keys the diff stops reading that infrastructure still sets (add-iac-code-binding) ──
  const stillSet = b.envDeclarations?.stillSet ?? [];
  for (const e of stillSet) {
    const sites = e.sites.map(x => `${x.file}:${x.line}`);
    items.push({
      subject: `env ${e.name} is no longer read, but is still set in ${filesText(sites)}`,
      check: 'env_declarations',
      severity: 'warning',
      env: { name: e.name, files: [...new Set(e.sites.map(x => x.file))].sort() },
      nextAction: `No code in the working tree reads ${e.name}; ${[...new Set(e.sites.map(x => x.ecosystem))].join(', ')} still set${e.sites.length === 1 ? 's' : ''} it.`,
    });
  }

  // ── Dropped or narrowed tables and columns that code still uses (add-datastore-access-graph) ──
  const datastoreGate = gate(migrationTargetFindings(b.datastoreAccess?.targets), policy);
  for (const f of datastoreGate.kept) {
    items.push({
      subject: f.message,
      check: 'datastore_access',
      severity: f.severity,
      nextAction: 'The access sites are a lower bound found by name; code that reaches the table through SQL text or a dynamic name is not in them.',
      finding: findingRef(f),
    });
  }

  // ── Architecture rules broken by an import edge the diff adds ──
  const archOk = extras.architecture && !('error' in extras.architecture) ? extras.architecture : undefined;
  if (extras.architecture && 'error' in extras.architecture) boundaries.push(`architecture check unavailable: ${extras.architecture.error}`);
  else if (archOk) boundaries.push(...archOk.boundaries);
  const archGate = gate(archOk?.findings, policy);
  for (const f of archGate.kept) {
    items.push({
      subject: `${f.subject}: ${f.message}`,
      check: 'architecture',
      severity: f.severity,
      nextAction: f.decision
        ? `This diff adds the import; decision ${f.decision.id} (${f.decision.title}) declares the rule.`
        : 'This diff adds the import; the rule is declared in .openlore/architecture.json.',
      finding: findingRef(f),
    });
  }

  // ── Credentials on added lines ──
  const secretsOk = extras.secrets && !('error' in extras.secrets) ? extras.secrets : undefined;
  if (extras.secrets && 'error' in extras.secrets) boundaries.push(`added-secret check unavailable: ${extras.secrets.error}`);
  else if (secretsOk) boundaries.push(...secretsOk.boundaries);
  const secretGate = gate(secretsOk?.findings, policy);
  for (const f of secretGate.kept) {
    items.push({
      subject: f.message,
      check: 'secret_added',
      severity: f.severity,
      nextAction: 'Text of this shape is a credential; once committed, it stays in the git history.',
      finding: findingRef(f),
    });
  }

  // ── Import cycles the diff closes ──
  const cyclesOk = extras.cycles && !('error' in extras.cycles) ? extras.cycles : undefined;
  if (extras.cycles && 'error' in extras.cycles) boundaries.push(`import-cycle check unavailable: ${extras.cycles.error}`);
  else if (cyclesOk) {
    boundaries.push(...cyclesOk.boundaries);
    if (cyclesOk.omitted) boundaries.push(`${cyclesOk.omitted} further import cycle(s) closed by this diff are not listed.`);
  }
  const cycleGate = gate(cyclesOk?.findings, policy);
  for (const f of cycleGate.kept) {
    items.push({
      subject: f.message,
      check: 'import_cycles',
      severity: f.severity,
      nextAction: 'The cycle holds an import edge this diff adds, so it was not at the base.',
      finding: findingRef(f),
    });
  }

  // ── Changed symbols no test asserts on (change: add-test-evidence-claims) ──
  // Raised only when every related test's assertions were recognized: an unrecognized framework is a
  // gap this analysis states, never evidence that no assertion exists.
  const evidenceRaw: GovernanceFinding[] = [];
  let evidencePartial = false;
  // A symbol whose asserting test this diff disabled or removed: check weakening states that, and
  // "no test asserts on it" would be a second, false reason.
  const disabledFor = new Set((sd.error ? [] : sd.checkWeakening?.findings ?? [])
    .filter(f => f.code === 'test-disabled' || f.code === 'test-removed')
    .flatMap(f => ((f as { reachesChanged?: string[]; reaches?: string[] }).reachesChanged ?? (f as { reaches?: string[] }).reaches ?? [])));
  // An export renamed or moved whose span changed only in its declared name (the body does not use
  // the name; review round 1): its behavior is what it was, so a missing assertion is not news
  // about this diff. Both names are kept: the evidence may name either.
  const renamedOnly = new Set((surfaceOk?.changes ?? []).filter(c => c.rename?.nameOnlyAtDeclaration)
    .flatMap(c => [`${c.file}::${c.name}`, `${c.rename!.file}::${c.rename!.to}`]));
  for (const e of b.changed.testEvidence ?? []) {
    if (e.strongestEvidence === null || e.strongestEvidence === 'asserts-on') continue;
    if (renamedOnly.has(`${e.file}::${e.symbol}`)) continue;
    if (disabledFor.has(e.symbol)) {
      boundaries.push(`A test that reaches ${e.symbol} is disabled or removed by this diff (see check weakening), so whether a test asserts on it was not assessed.`);
      evidencePartial = true;
      continue;
    }
    // `complete`: every linked test file was classified and recognized. Past a cap, an unreadable
    // file, or an unrecognized framework, the absence of an asserting test is not established.
    if (!(e.complete ?? e.allRecognized)) {
      evidencePartial = true;
      boundaries.push(`Test evidence for ${e.symbol} is partial (a linked test file was past a cap, unreadable, or its assertions were not recognized), so whether a test asserts on it was not assessed.`);
      continue;
    }
    evidenceRaw.push({
      code: 'changed-symbol-no-asserting-test',
      severity: 'warning',
      source: 'test-evidence',
      subject: `${e.symbol} (${e.file})`,
      message: e.strongestEvidence === 'exercises'
        ? `${e.symbol} changed; its tests call it, but no recognized assertion uses its output`
        : `${e.symbol} changed; its tests only reach it through other functions`,
      remediation: `Write an assertion on the output of ${e.symbol}, or record why it is not asserted.`,
      location: { path: e.file },
    });
  }
  const evidenceGate = gate(evidenceRaw, policy);
  const evidenceFindings = evidenceGate.kept;
  for (const f of evidenceFindings) {
    items.push({
      subject: f.message,
      check: 'test_evidence',
      severity: f.severity,
      nextAction: `No recognized test assertion uses the output of ${f.subject.replace(/ \([^)]*\)$/, '')}.`,
      finding: findingRef(f),
    });
  }

  // ── Checks weakened by the diff (structural_diff's check-weakening facts) ──
  // Already classified by structural_diff against the same policy; `off` codes are already dropped.
  const weakening = sd.error ? undefined : sd.checkWeakening;
  const weakeningFindings = weakening?.findings ?? [];
  if (weakening?.error) boundaries.push(weakening.error);
  if (weakening?.silenced?.length) {
    boundaries.push(`${weakening.silenced.length} check-weakening finding(s) are turned off by enforcement.policy (${[...new Set(weakening.silenced.map(x => x.code))].join(', ')}).`);
  }
  if (weakening?.baseline && weakening.baseline.ref !== b.resolvedBaseRef) {
    boundaries.push(`Check weakening compares against the merge-base with ${weakening.baseline.ref} (${weakening.baseline.commit.slice(0, 12)}), so a weakening committed earlier on the branch is included; the rest of this receipt compares against ${b.resolvedBaseRef}.`);
  }
  if (weakening?.boundaries) boundaries.push(...weakening.boundaries);
  if (weakening?.notAssessed?.length) {
    const files = weakening.notAssessed.map(n => n.file);
    boundaries.push(`Check weakening was not assessed for ${files.length} file(s) (${files.slice(0, 5).join(', ')}${files.length > 5 ? ', …' : ''}); see structural_diff checkWeakening.notAssessed.`);
  }
  for (const f of weakeningFindings) {
    items.push({
      subject: f.message,
      check: 'check_weakening',
      severity: f.severity,
      nextAction: WEAKENING_FACT[f.code] ?? 'A check is weaker than at the base.',
      finding: findingRef(f),
    });
  }

  // ── Changed hubs with no declared owner (blast_radius ownership) ──
  // Already classified by blast_radius against the same policy; `off` codes are already dropped.
  const ownershipFindings = b.ownership?.findings ?? [];
  for (const f of ownershipFindings) {
    items.push({
      subject: f.message,
      check: 'blast_radius',
      severity: f.severity,
      nextAction: `No rule in ${b.ownership.file ?? 'CODEOWNERS'} matches the file, so the repository declares no owner for this hub.`,
      finding: findingRef(f),
    });
  }
  for (const code of b.ownership?.codesOff ?? []) offCodes.add(code);
  const raiseTo = raiseToLine(b.ownership);

  // ── Spec drift (composed inside blast_radius) ──
  for (const s of b.specs.items.slice(0, 10)) {
    items.push({
      subject: s.domain ? `${s.domain}: ${s.message}` : s.message,
      check: 'check_spec_drift',
      severity: 'warning',
      nextAction: 'A requirement linked to the changed code may no longer describe it.',
    });
  }

  // ── Ordering + budget ──
  items.sort((a, z) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[z.severity]);
  const kept = items.slice(0, DEFAULT_ITEM_CAP);
  const omitted = items.length - kept.length;
  // A statement, not an action item: it is not counted, and the cap never cuts it.
  if (neutralItem) kept.push(neutralItem);

  // ── Tests to run (select_tests, composed inside blast_radius) ──
  const testsToRun = b.tests.unavailable
    ? { unavailable: b.tests.unavailable }
    : { count: b.tests.count, toRun: b.tests.toRun, files: b.tests.files, ...(b.changed.testEvidence ? { symbolEvidence: b.changed.testEvidence } : {}) };

  if (b.baseRefFallback) {
    boundaries.push(`base ref '${b.baseRefFallback.requested}' did not resolve; diffed against '${b.baseRefFallback.resolved}'.`);
  }
  if (b.confidenceBoundary) {
    boundaries.push('The index is behind the working tree; this receipt is a lower bound until re-analyze.');
  }

  /** A count, or null when its check did not run or ran only partly: neither is "none". */
  const counted = (ok: unknown, n: number): number | null => (ok && (ok as { partial?: boolean }).partial !== true ? n : null);
  const extraFindings = [...surfaceGate.kept, ...contractGate.kept, ...archGate.kept, ...secretGate.kept, ...cycleGate.kept, ...datastoreGate.kept];
  const allFindings = [...guardFindings, ...refFindings, ...weakeningFindings, ...payloadFindings, ...evidenceFindings, ...extraFindings, ...ownershipFindings];
  // The checks whose answer is missing or partial (failed, timed out, capped, or a file skipped):
  // the absence of an item from them proves nothing.
  const incomplete = (x: unknown) => !x || (typeof x === 'object' && ('error' in (x as object) || (x as { partial?: boolean }).partial === true));
  const incompleteRaw: string[] = [
    ...(sd.error ? ['structural_diff'] : []),
    // Files outside check weakening's languages are listed per file (notAssessedFiles), not as a gap
    // in the whole check.
    ...(!weakening || weakening.error || (weakening.incomplete?.length ?? 0) > 0 ? ['check_weakening'] : []),
    ...(incomplete(guard) || (guard && !('error' in guard) && guard.boundaries.length > 0) ? ['generated_file_guard'] : []),
    ...(incomplete(references) || (refsOk?.notAssessed.length ?? 0) > 0 || (refsOk?.incomplete?.length ?? 0) > 0 ? ['phantom_references'] : []),
    ...(incomplete(payload) || (payload && !('error' in payload) && payload.notAssessed > 0) ? ['contract_payload'] : []),
    ...(incomplete(extras.publicSurface) ? ['public_surface'] : []),
    ...(incomplete(extras.contract) ? ['service_contract'] : []),
    ...(incomplete(extras.architecture) ? ['architecture'] : []),
    ...(incomplete(extras.secrets) ? ['secret_added'] : []),
    ...(incomplete(extras.cycles) ? ['import_cycles'] : []),
    ...(b.incomplete?.envDeclarations !== undefined ? ['env_declarations'] : []),
    ...(migrationCheckIncomplete(b.datastoreAccess, b.datastoreNotAssessed) ? ['datastore_access'] : []),
    ...(evidencePartial || b.tests.unavailable || b.incomplete?.testEvidenceOmitted ? ['test_evidence'] : []),
    // A repository with no spec source gave the pass no input: its silence is a true result, so
    // the check is not applicable rather than incomplete.
    ...((b.driftAssessment && !b.driftAssessment.complete && !b.driftAssessment.notApplicable) || b.specs.items.length > 10 ? ['check_spec_drift'] : []),
  ];
  // A check the diff gave nothing to read is not an open question: it is not applicable. The
  // distinction keeps the stop line to facts about THIS change (change: make-stop-quiet-and-fast).
  const checksIncomplete = changedPaths.size ? incompleteRaw.filter(c => checkCoversDiff(c, changedPaths)) : incompleteRaw;
  const checksNotApplicable = [
    ...new Set([
      ...(changedPaths.size ? incompleteRaw.filter(c => !checkCoversDiff(c, changedPaths)) : []),
      ...(b.driftAssessment?.notApplicable ? ['check_spec_drift'] : []),
    ]),
  ].sort();
  const highest = kept[0]?.severity ?? 'info';
  return {
    tool: 'verify_change',
    schemaVersion: VERIFY_CHANGE_SCHEMA_VERSION,
    posture: 'advisory',
    baseRef: b.baseRef,
    resolvedBaseRef: b.resolvedBaseRef,
    summary: {
      changedFiles: b.changed.files,
      changedSymbols: b.changed.symbols,
      actionItems: items.length,
      highestSeverity: highest,
      // null: structural_diff did not run, not "nothing removed".
      removedFunctions: sd.error ? null : sd.summary?.removedFunctions ?? 0,
      signatureChanges: sd.error ? null : sd.summary?.signatureChanges ?? 0,
      deprecatedCallsAdded: sd.error ? null : sd.summary?.deprecatedCallsAdded ?? 0,
      generatedFilesEdited: guardFindings.length,
      unresolvedReferences: refFindings.length,
      payloadsMissingRequired: payloadFindings.length,
      changedSymbolsWithoutAssertingTest: evidenceFindings.length,
      // null: the check did not run (structural_diff or check weakening failed), not "nothing weakened".
      checksWeakened: weakening && !weakening.error ? weakeningFindings.length : null,
      // The checks folded in by add-verification-feedback-loop; null when the check was not run.
      exportsBreaking: counted(surfaceOk, surfaceGate.kept.filter(f => f.severity === 'error').length),
      contractFindings: counted(contractOk, contractGate.kept.length),
      envKeysStillSet: stillSet.length,
      migrationTargetsStillUsed: datastoreGate.kept.length,
      architectureViolationsAdded: counted(archOk, archGate.kept.length),
      secretsAdded: counted(secretsOk, secretGate.kept.length),
      cyclesIntroduced: counted(cyclesOk, cycleGate.kept.length),
    },
    items: kept,
    // Named so a caller never reads a missing or partial check as a clean one.
    checksIncomplete,
    // Checks with no input in this repository or nothing in this diff to read. NOT a gap: their
    // silence is a true result, which is why they are kept out of `checksIncomplete`.
    ...(checksNotApplicable.length ? { checksNotApplicable } : {}),
    // Changed files a check could not read (a language outside its table): nothing about them is clean.
    ...(weakening?.notAssessed?.length ? { notAssessedFiles: [...new Set(weakening.notAssessed.map(n => n.file))].sort() } : {}),
    // Codes found but turned off by enforcement.policy: their absence from `items` is not a fix.
    ...(offCodes.size || weakening?.silenced?.length ? { codesOff: [...new Set([...offCodes, ...(weakening?.silenced ?? []).map(x => x.code)])].sort() } : {}),
    ...(omitted > 0 ? { truncated: { omitted, note: 'Lower-severity items omitted; raise the cap to see them.' } } : {}),
    testsToRun,
    // Who to raise the change to, from the repository's CODEOWNERS; absent when no owner resolved.
    ...(raiseTo ? { raiseTo } : {}),
    // Registered governance findings (GovernanceFinding shape) an enforcement policy can name.
    ...(allFindings.length ? {
      findings: allFindings,
      gated: guardGate.gated || refGate.gated || payloadGate.gated || evidenceGate.gated || surfaceGate.gated || contractGate.gated
        || archGate.gated || secretGate.gated || cycleGate.gated || datastoreGate.gated || [...weakeningFindings, ...ownershipFindings].some(f => f.enforcementClass === 'blocking'),
    } : {}),
    ...(weakening?.baseline ? { checkWeakeningBaseline: weakening.baseline } : {}),
    // The facts behind `migration-target-still-used`, and what the datastore check could not resolve.
    ...(b.datastoreAccess ? { datastoreAccess: b.datastoreAccess } : {}),
    ...(b.datastoreNotAssessed ? { datastoreNotAssessed: b.datastoreNotAssessed } : {}),
    // The guard's disclosures can also reach blast_radius's caveats: say each once.
    boundaries: [...new Set(boundaries)],
    // Grader, not author: these are actions for the caller to take — nothing was run or written.
    note: 'Advisory receipt. verify_change names the tests to run and the breaks to fix; it runs no tests and edits no files.',
  };
}

/** Root-relative files not yet added to git (not ignored). `strict`: a failure throws, never "none". */
async function untrackedFiles(root: string, strict = false): Promise<string[]> {
  try {
    const { execFileGit } = await import('../../../utils/git-exec.js');
    const { gitPathArgs } = await import('../../../utils/git-args.js');
    const { stdout } = await execFileGit('git', gitPathArgs('ls-files', '-z', '--others', '--exclude-standard'), { cwd: root });
    return String(stdout).split('\0').filter(Boolean);
  } catch (err) {
    if (strict) throw err;
    return [];
  }
}

/** File paths the index knows, for the reference check's candidates; empty when it is unavailable. */
async function corpusFiles(directory: string): Promise<string[]> {
  try {
    const ctx = await readCachedContext(await validateDirectory(directory));
    const nodes = (ctx?.callGraph as { nodes?: Array<{ filePath?: unknown }> } | undefined)?.nodes ?? [];
    return nodes.map(n => n.filePath).filter((f): f is string => typeof f === 'string');
  } catch {
    return [];
  }
}

/** Each folded-in check's own limit: past it the check is a boundary, never "no findings". */
export const EXTRA_CHECK_MS = 10_000;

/** Run one folded-in check: its result, or `{ error }` when it throws or passes its limit. */
async function bounded<T>(name: string, run: () => Promise<T>, ms = EXTRA_CHECK_MS): Promise<T | { error: string }> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<{ error: string }>(r => { timer = setTimeout(() => r({ error: `${name} did not finish within ${ms / 1000} s, so it was not assessed` }), ms); timer.unref?.(); });
  try {
    return await Promise.race([Promise.resolve().then(run).catch((err: unknown) => ({ error: err instanceof Error ? err.message.split('\n')[0] : String(err) })), limit]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The staged diff is graded only when the working tree holds nothing beyond the index: then the
 * working-tree diff every composed check reads IS the staged diff. Returns the files that differ,
 * including files git is told to ignore changes in (assume-unchanged, skip-worktree) and changed
 * submodules. A git failure throws: it is never "nothing differs".
 */
async function beyondIndex(root: string): Promise<string[]> {
  const { execFileGit } = await import('../../../utils/git-exec.js');
  const { gitPathArgs } = await import('../../../utils/git-args.js');
  const { stdout } = await execFileGit('git', gitPathArgs('diff', '-z', '--name-only', '--relative', '--no-ext-diff', '--ignore-submodules=none'), { cwd: root });
  // `h` (assume-unchanged) and `S` (skip-worktree): git does not report their working-tree edits.
  const flagged = String((await execFileGit('git', gitPathArgs('ls-files', '-z', '-v'), { cwd: root })).stdout)
    .split('\0').filter(l => /^(?:[a-z]|S) /.test(l)).map(l => l.slice(2));
  return [...new Set([...String(stdout).split('\0').filter(Boolean), ...flagged, ...await untrackedFiles(root, true)])];
}

/**
 * The files the diff from `base` to the working tree changes under the root, root-relative: `git
 * diff --name-status -M --relative`, every status (a type change too). Throws on a git failure.
 */
async function changedSince(root: string, base: string): Promise<DiffFile[]> {
  const { execFileGit } = await import('../../../utils/git-exec.js');
  const { gitPathArgs } = await import('../../../utils/git-args.js');
  const { stdout } = await execFileGit('git', gitPathArgs('diff', '-z', '--name-status', '-M', '--relative', '--no-ext-diff', '--ignore-submodules=none', base), { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  const parts = String(stdout).split('\0');
  const out: DiffFile[] = [];
  for (let i = 0; i + 1 < parts.length;) {
    const st = parts[i];
    if (!st) { i++; continue; }
    if (st.startsWith('R') || st.startsWith('C')) {
      const [from, to] = [parts[i + 1], parts[i + 2]];
      out.push(st.startsWith('R') ? { path: to, status: 'renamed', oldPath: from } : { path: to, status: 'added' });
      i += 3;
      continue;
    }
    const status = st === 'D' ? 'deleted' : st === 'A' ? 'added' : 'modified';
    out.push({ path: parts[i + 1], status });
    i += 2;
  }
  return out;
}

/**
 * Root-relative files the index may be stale for and the diff does not change: what changed between
 * the commit the index was built at and the working tree, minus the diff's own files. Throws when
 * the index commit is unknown (the caller marks the import checks partial).
 */
async function staleIndexFiles(root: string, changed: ReadonlySet<string>): Promise<string[]> {
  const { assessStalenessForAnalysis } = await import('./confidence-boundary.js');
  const { join } = await import('node:path');
  const { OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR } = await import('../../../constants.js');
  const s = await assessStalenessForAnalysis(root, join(root, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR));
  if (!s.indexCommit) throw new Error('index commit unknown');
  const { execFileGit } = await import('../../../utils/git-exec.js');
  const { gitPathArgs } = await import('../../../utils/git-args.js');
  const { stdout } = await execFileGit('git', gitPathArgs('diff', '-z', '--name-only', '--relative', '--no-ext-diff', s.indexCommit), { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  return String(stdout).split('\0').filter(p => p && !changed.has(p));
}

/** The raw service-contract result fields verify_change reads. */
export interface ContractRaw {
  error?: string; findings?: GovernanceFinding[]; findingsOmitted?: number;
  notAssessed?: Array<{ file: string; reason: string }>; notAssessedOmitted?: number;
  changes?: { items?: Array<{ rule?: string; address?: string }>; omitted?: number };
}
/** The raw public-surface result fields verify_change reads. */
interface SurfaceRaw {
  error?: string; findings?: GovernanceFinding[]; changes?: PublicSurfaceFacts['changes'];
  breaking?: Array<PublicSurfaceFacts['changes'][number] & { consumers?: Array<{ id?: string; name?: string; file: string; via?: string }> }>;
  suggestedBumpWithheld?: string;
  unassessedCodeFiles?: number;
}

/**
 * The service-contract facts that are this diff's. Breaking verdicts are against the merge-base. A
 * declared operation no route serves is this diff's only when the diff declares the operation;
 * whether a served route the specification does not declare is new is not known, so it is counted.
 */
export function projectContractFacts(raw: ContractRaw, changedPaths: ReadonlySet<string>): CheckFacts {
  const addedOps = new Set((raw.changes?.items ?? []).filter(c => c.rule === 'operation-added' && c.address).map(c => c.address!));
  const findings = (raw.findings ?? []).filter(f => f.code === 'contract-breaking'
    || (f.code === 'contract-declared-unimplemented' && addedOps.has(f.subject)));
  const boundaries: string[] = [];
  const undeclared = (raw.findings ?? []).filter(f => f.code === 'contract-implemented-undeclared' && !!f.location && changedPaths.has(f.location.path)).length;
  if (undeclared) boundaries.push(`${undeclared} route(s) in the changed files serve an operation the specification does not declare; whether this diff added them is not assessed (certify_service_contract lists them).`);
  const unread = (raw.notAssessed?.length ?? 0) + (raw.notAssessedOmitted ?? 0);
  if (unread) boundaries.push(`${unread} specification file(s) or element(s) were not assessed by the service-contract check${raw.notAssessed?.length ? ` (${raw.notAssessed.slice(0, 3).map(n => n.file).join(', ')}${unread > 3 ? ', …' : ''})` : ''}.`);
  if (raw.findingsOmitted) boundaries.push(`The service-contract check listed its findings up to a cap; ${raw.findingsOmitted} were not read.`);
  if (raw.changes?.omitted) boundaries.push(`The service-contract check listed its changes up to a cap; ${raw.changes.omitted} were not read.`);
  const partial = unread > 0 || !!raw.findingsOmitted || !!raw.changes?.omitted;
  return { findings, boundaries, ...(partial ? { partial: true as const } : {}) };
}

/**
 * Build the ordered verification receipt for a diff. Returns a conclusion-shaped object; a failed
 * blast-radius computation (e.g. an unresolvable base) is returned as an error, not a partial pass.
 */
export async function handleVerifyChange(
  input: VerifyChangeInput,
): Promise<Record<string, unknown>> {
  if (input.staged) {
    let extra: string[];
    try {
      extra = await beyondIndex(await validateDirectory(input.directory));
    } catch (err) {
      return { tool: 'verify_change', posture: 'advisory', error: `staged: the working tree could not be compared with the index (${err instanceof Error ? err.message.split('\n')[0] : String(err)})` };
    }
    if (extra.length) {
      return {
        tool: 'verify_change', posture: 'advisory',
        error: `staged: ${extra.length} file(s) differ from the index (unstaged or untracked: ${filesText(extra)}). Every check reads the working tree, so the staged diff is graded only when the working tree matches the index; stage or set aside those changes, or omit staged.`,
      };
    }
  }
  const root = await validateDirectory(input.directory);
  // The slow certificates start beside blast_radius, on the base it will resolve (the same
  // resolver); if it resolves another one they are run again on that one.
  const { resolveBaseRefDisclosed } = await import('../../drift/git-diff.js');
  // Started now; their time limit starts only once blast_radius is done, so the work they share the
  // machine with does not count against them.
  const settle = <T,>(p: Promise<T>) => p.catch((err: unknown) => ({ error: err instanceof Error ? err.message.split('\n')[0] : String(err) }));
  const startCertificates = (base: string) => ({
    base,
    surface: settle((async () => {
      const { computeCertifyPublicSurface } = await import('./public-surface.js');
      return await computeCertifyPublicSurface({ directory: root, baseRef: base, allowBaseFallback: true }) as SurfaceRaw;
    })()),
    contract: settle((async () => {
      const { handleCertifyServiceContract } = await import('./service-contract.js');
      // The maximum cap, so a repository-wide parity list cannot push this diff's breaks out.
      return await handleCertifyServiceContract({ directory: root, baseRef: base, allowBaseFallback: true, maxResults: 1000 }) as ContractRaw;
    })()),
  });
  // All of this runs on one thread: with a deadline (the hook) nothing starts beside blast_radius, so
  // it is not slowed, and what is left of the time goes to the rest. Without one (an MCP call), the
  // certificates and structural_diff start now.
  const startStructural = () => settle(handleStructuralDiff({ directory: input.directory, baseRef: input.baseRef }) as Promise<StructuralDiffShape>);
  const early = input.deadline ? undefined : await resolveBaseRefDisclosed(root, input.baseRef && input.baseRef.length > 0 ? input.baseRef : 'HEAD').then(r => startCertificates(r.resolved)).catch(() => undefined);
  // Unbounded for an MCP call, as before this change: its removed and re-signed functions are the
  // receipt's core.
  let structural = input.deadline ? undefined : startStructural();
  // The guard runs inside blast_radius on the same diff read; its result is reused, not recomputed.
  let shared: DiffGuardResult | undefined;
  let sharedRefs: PhantomReferenceResult | undefined;
  const briefing = await computeBlastRadius(
    { directory: input.directory, baseRef: input.baseRef },
    { guard: g => { shared = g; }, references: r => { sharedRefs = r; } },
  );
  if ('error' in briefing) {
    return { tool: 'verify_change', posture: 'advisory', error: briefing.error };
  }
  const b = briefing as BlastRadiusBriefing;
  structural ??= startStructural();
  const structuralDone = structural;
  // With a deadline, structural_diff (the receipt's core, complete before this change) runs alone
  // first; the checks this change folds in share what is left.
  const sdFirst = input.deadline ? await bounded('structural_diff', () => structuralDone, Math.max(0, input.deadline - Date.now())) : undefined;
  // Each check's limit: its own, or what is left before the caller's deadline.
  const limit = () => (input.deadline ? Math.max(0, Math.min(EXTRA_CHECK_MS, input.deadline - Date.now())) : EXTRA_CHECK_MS);
  const within = <T,>(name: string, run: () => Promise<T>) => bounded(name, run, limit());
  // The checks the receipt composed before this change stay unbounded for an MCP call (no deadline).
  const composed = <T,>(name: string, run: () => Promise<T>) => (input.deadline ? within(name, run) : run());
  const started = early && early.base === b.resolvedBaseRef ? early : startCertificates(b.resolvedBaseRef);
  const certificates = {
    surface: within('the public-surface check', () => started.surface),
    contract: within('the service-contract check', () => started.contract),
  };
  // The changed files, root-relative; a file not yet added to git is all new (the agent often stops
  // before `git add`).
  // The commit the diff is taken from (the merge-base): every added line and edge is against it.
  let baseCommit = b.resolvedBaseRef;
  try {
    const { execFileGit } = await import('../../../utils/git-exec.js');
    baseCommit = String((await execFileGit('git', ['merge-base', b.resolvedBaseRef, 'HEAD'], { cwd: root })).stdout).trim() || b.resolvedBaseRef;
  } catch { /* unrelated histories or no HEAD: the base tip */ }
  // Every file this diff changes under the root (lockfiles, binaries, and type changes included),
  // root-relative, from the merge-base to the working tree, plus files not yet added to git. A git
  // failure is an error the checks report, never an empty diff.
  const diffFiles: DiffFile[] = [];
  let untracked: string[] = [];
  let diffError: string | undefined;
  try {
    diffFiles.push(...await changedSince(root, baseCommit));
    untracked = await untrackedFiles(root, true);
    const seen = new Set(diffFiles.map(f => f.path));
    for (const u of untracked) if (!seen.has(u)) diffFiles.push({ path: u, status: 'added' });
  } catch (err) {
    diffError = err instanceof Error ? err.message.split('\n')[0] : String(err);
  }
  const untrackedSet = new Set(untracked);
  const tracked = diffFiles.filter(f => f.status !== 'deleted' && !untrackedSet.has(f.path)).map(f => f.path);
  const changedPaths = new Set(diffFiles.flatMap(f => [f.path, ...(f.oldPath ? [f.oldPath] : [])]));

  const added = diffError ? { error: diffError } : await composed('reading the added lines', () => addedLineText(root, baseCommit, diffFiles, untracked).catch((err: unknown) => ({ error: err instanceof Error ? err.message.split('\n')[0] : String(err) })));
  // Files the index may be stale for that this diff does not change: re-parsed by the cycle search.
  const staleRun = diffError ? [] as string[] : await within('listing the files the index is stale for', () => staleIndexFiles(root, changedPaths)).catch(() => 'unknown' as const);
  const stale = Array.isArray(staleRun) ? staleRun : 'unknown' as const;
  const noDiff = (what: string) => ({ error: `${what}: the changed files could not be listed (${diffError ?? 'unknown'})` });

  const [references, sdRaw, guard, policy, payload, publicSurface, contract, structure] = await Promise.all([
    composed('the phantom-reference check', async (): Promise<PhantomReferenceResult | { error: string }> => {
      try {
        // blast_radius's own run reads tracked files only; a file the agent created and has not
        // added to git is graded too, so then the check runs here on the whole diff.
        const { classifyFile, getRepoPrefix } = await import('../../drift/git-diff.js');
        const prefix = untracked.length ? (await getRepoPrefix(root)) ?? '' : '';
        const whole = untracked.length && !diffError
          ? diffFiles.map(f => ({ path: prefix + f.path, status: (['added', 'modified', 'deleted', 'renamed'].includes(f.status) ? f.status : 'modified') as 'added' | 'modified' | 'deleted' | 'renamed',
            ...(f.oldPath ? { oldPath: prefix + f.oldPath } : {}), additions: 0, deletions: 0, ...classifyFile(f.path) }))
          : undefined;
        return (whole ? undefined : sharedRefs) ?? await checkPhantomReferences(
          root, b.resolvedBaseRef, whole,
          // The same corpus blast_radius passes, so candidate paths and the Go package check behave the
          // same on this fallback path as on the shared one.
          await corpusFiles(input.directory),
        );
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }),
    // Unbounded for an MCP call, as before this change; inside the hook's deadline when it has one.
    sdFirst ?? structuralDone,
    // Best-effort like the other components: a failed guard is a boundary, never a failed receipt.
    composed('the generated-file guard', async (): Promise<DiffGuardResult | { error: string }> => {
      try { return shared ?? await guardDiff(root, b.resolvedBaseRef); } catch (err) { return { error: err instanceof Error ? err.message : String(err) }; }
    }),
    // An unreadable config is "no policy declared": source defaults apply.
    readOpenLoreConfig(root).then(c => effectivePolicy(c)).catch(() => undefined) as Promise<EnforcementPolicy | undefined>,
    // Request bodies at call sites on lines the diff added or changed: an older call in a touched
    // file is not this change's.
    composed('the request-body check', async (): Promise<ReceiptPayload | { error: string }> => {
      if ('error' in added) return { error: `the added lines could not be read (${added.error})` };
      try {
        const { payloadFindingsForFiles } = await import('./service-contract.js');
        const lines = new Map([...added.lines].map(([f, ls]) => [f, new Set(ls.map(l => l.line))]));
        const r = await payloadFindingsForFiles(root, [...new Set([...tracked, ...untracked])], (file, line) => lines.get(file)?.has(line) ?? false);
        return { ...r, ...(r.boundaries.length || r.notAssessed || added.notRead.length ? { partial: true as const } : {}) };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }),
    (async (): Promise<PublicSurfaceFacts | { error: string }> => {
      const r = await certificates.surface;
      if ('error' in r && r.error) return { error: r.error };
      const raw = r as SurfaceRaw;
      // A calling function's line, from the index, for a consumer file this diff does not change
      // (in a changed file the indexed line may have moved).
      const lineOf = new Map<string, number>();
      try {
        const ctx = await readCachedContext(root);
        for (const n of (ctx?.callGraph?.nodes ?? []) as Array<{ id?: string; startLine?: number }>) if (n.id && n.startLine) lineOf.set(n.id, n.startLine);
      } catch { /* no lines: files only */ }
      // A consumer the diff changed is read again: the index names it from before the change. One
      // that no longer names the export is not a consumer; one that still names it is said so.
      const { readFileConfined } = await import('../../../utils/path-confinement.js');
      const named = async (file: string, name: string) => {
        const text = await readFileConfined(root, file, 1024 * 1024).catch(() => undefined);
        return text === undefined ? undefined : new RegExp(`(?<![\\w$])${name.replace(/[$^.*+?()[\]{}|\\]/g, '\\$&')}(?![\\w$])`).test(text);
      };
      const located = async (cs: Array<{ id?: string; name?: string; file: string; via?: string }> | undefined, exported: string) => {
        const out: Array<{ file: string; at?: string }> = [];
        for (const c of cs ?? []) {
          if (changedPaths.has(c.file)) {
            const still = await named(c.file, exported);
            if (still === false) continue;
            out.push({ file: c.file, at: `${c.file} (changed by this diff; ${still ? `it still names ${exported}` : 'not read again'})` });
            continue;
          }
          const line = c.via === 'call' && c.id ? lineOf.get(c.id) : undefined;
          out.push({ file: c.file, ...(line ? { at: `${c.file} (${c.name}, which starts at line ${line})` } : {}) });
        }
        return out;
      };
      const consumersOf = new Map<string, Array<{ file: string; at?: string }>>();
      for (const c of raw.breaking ?? []) consumersOf.set(`${c.file}::${c.name}`, await located(c.consumers, c.name));
      // CommonJS exports (`module.exports = …`, `exports.x = …`) are not read by the surface: a
      // changed file that uses them is not assessed, never "no break".
      let commonJs = 0;
      for (const f of [...tracked, ...untracked].filter(p => /\.[cm]?jsx?$/i.test(p)).slice(0, 200)) {
        const text = await readFileConfined(root, f, 1024 * 1024).catch(() => '');
        if (/\bmodule\.exports\b|\bexports\.[A-Za-z_$][\w$]*\s*=/.test(text)) commonJs++;
      }
      const unassessed = (raw.unassessedCodeFiles ?? 0) + commonJs;
      const truncatedOf = new Map((raw.breaking ?? []).map(c => [`${c.file}::${c.name}`, (c as { consumersTruncated?: number }).consumersTruncated ?? 0]));
      // The hand-back rule's evidence, computed by the surface against the working tree.
      const usesOf = new Map((raw.breaking ?? []).map(c => [`${c.file}::${c.name}`, { ...(c.useCompatibility ? { useCompatibility: c.useCompatibility } : {}), ...(c.published ? { published: c.published } : {}) }]));
      const { getRepoPrefix } = await import('../../drift/git-diff.js');
      return {
        findings: raw.findings ?? [],
        changes: (raw.changes ?? []).map(c => ({ ...c, consumers: consumersOf.get(`${c.file}::${c.name}`) ?? c.consumers, consumersTruncated: truncatedOf.get(`${c.file}::${c.name}`) ?? 0, ...usesOf.get(`${c.file}::${c.name}`) })),
        boundaries: [
          ...(raw.unassessedCodeFiles ? [`Public surface: ${raw.unassessedCodeFiles} changed code file(s) are in a language whose signatures are not classified, so their exports were not assessed.`] : []),
          ...(commonJs ? [`Public surface: ${commonJs} changed file(s) export through CommonJS (module.exports), which the surface does not read, so their exports were not assessed.`] : []),
        ],
        rootPrefix: (await getRepoPrefix(root)) ?? '',
        ...(unassessed ? { partial: true as const } : {}),
      };
    })(),
    (async (): Promise<ReceiptExtras['contract']> => {
      const r = await certificates.contract;
      if ('error' in r && r.error) return { error: r.error };
      const facts = projectContractFacts(r as ContractRaw, changedPaths);
      // Parity is computed on the index's route inventory: an operation whose handler this diff
      // removed or moved from a changed file is not assessed (never "no gap").
      const { indexedRoutes } = await import('./service-contract.js');
      const routeFiles = new Set((await indexedRoutes(root).catch(() => undefined) ?? []).map(x => x.file));
      const touched = [...changedPaths].filter(p => routeFiles.has(p));
      const specs = ((r as { specs?: unknown[] }).specs ?? []).length;
      if (specs && touched.length) {
        return { ...facts, partial: true as const, boundaries: [...facts.boundaries, `This diff changes ${touched.length} file(s) that served routes at the last analysis (${touched.slice(0, 3).join(', ')}${touched.length > 3 ? ', …' : ''}); whether it removed a handler a specification still declares is not assessed.`] };
      }
      return facts;
    })(),
    // Architecture and cycles share one import-edge delta.
    (async (): Promise<{ architecture: ReceiptExtras['architecture']; cycles: ReceiptExtras['cycles'] }> => {
      if (diffError) {
        const none = noDiff('architecture check');
        return { architecture: await within('the architecture check', () => newArchitectureViolations(root, none)), cycles: noDiff('import-cycle check') };
      }
      const computed = await within('the import-edge comparison', () => importEdgeDelta(root, baseCommit, diffFiles, stale));
      const delta = computed ?? { error: 'the index has no dependency graph (run `openlore analyze`)' };
      // Inert when no rule is declared, whatever the delta.
      const architecture = await within('the architecture check', () => newArchitectureViolations(root, delta));
      if ('error' in delta) return { architecture, cycles: delta };
      const notAssessed = delta.notAssessed.length
        ? [`Imports of ${delta.notAssessed.length} changed file(s) were not compared (${delta.notAssessed.slice(0, 3).map(n => `${n.file}: ${n.reason}`).join('; ')}${delta.notAssessed.length > 3 ? '; …' : ''}), so an import cycle they close is not assessed.`]
        : [];
      const until = Date.now() + limit();
      const c = await within('the import-cycle check', () => confirmCycles(delta, introducedCycles(delta), until));
      if ('error' in c) return { architecture, cycles: c };
      const boundaries = [...notAssessed, ...(c.unassessed ? [`${c.unassessed} import cycle(s) this diff may close could not be confirmed from the files' contents within the read budget, so they are not reported.`] : [])];
      return { architecture, cycles: { findings: c.findings, omitted: c.omitted, boundaries, ...(notAssessed.length || c.omitted || c.unassessed ? { partial: true as const } : {}) } };
    })(),
  ]);
  const sd: StructuralDiffShape = sdRaw;

  let secrets: ReceiptExtras['secrets'];
  if ('error' in added) secrets = { error: `the added lines could not be read (${added.error})` };
  else {
    const { isTestFile } = await import('../../analyzer/test-file.js');
    const { baseBlobs } = await import('../diff-structure-checks.js');
    // What the base already held: the file at its base path, and every file the diff deletes.
    const deleted = diffFiles.filter(f => f.status === 'deleted').map(f => f.path);
    let deletedText: Promise<string> | undefined;
    const priorText = async (file: string): Promise<string | undefined> => {
      const f = diffFiles.find(x => x.path === file);
      deletedText ??= baseBlobs(root, baseCommit, deleted.slice(0, 500)).then(m => [...m.values()].join('\n'));
      const own = f && f.status !== 'added' ? (await baseBlobs(root, baseCommit, [f.oldPath ?? f.path])).get(f.oldPath ?? f.path) : '';
      if (own === undefined) return undefined;
      return `${own}\n${await deletedText}`;
    };
    secrets = await within('the added-secret check', () => addedSecrets(added, isTestFile, priorText));
  }

  const receipt = projectVerifyReceipt(b, sd, guard, policy, references, payload, {
    publicSurface, contract, architecture: structure.architecture, cycles: structure.cycles, secrets,
  }, changedPaths);
  return input.staged ? { ...receipt, staged: true } : receipt;
}
