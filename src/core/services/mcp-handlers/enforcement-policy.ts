/**
 * Unified finding-enforcement policy (change: add-finding-enforcement-policy).
 *
 * OpenLore emits governance findings from several deterministic sources — the
 * pre-flight blast-radius guard, the change-impact certificate, and (this change)
 * the stale-decision-reference check. Each had grown its OWN config for "should
 * this block a commit or merely inform?" (`blastRadius.block`,
 * `impactCertificate.block`), so an operator had to learn N enforcement stories.
 *
 * This module is the single source of truth. It decouples two things that should
 * be separate:
 *   - a finding's *intrinsic severity* — a property of the finding, owned by the
 *     source that computes it (never altered here);
 *   - its *enforcement class* — whether THIS repository wants it to block, owned
 *     by `.openlore/config.json` `enforcement.policy` (a `code → class` map).
 *
 * Resolution is a pure, order-independent function with a fixed precedence:
 *   an explicit class > source default.
 * Most sources default to `advisory`; sources may declare stricter defaults when
 * an invalid artifact would otherwise be trusted. Deterministic, no LLM (north
 * star `c6d1ad07`).
 */

import type {
  EnforcementClass,
  EnforcementConfig,
  BlastRadiusConfig,
  ImpactCertificateConfig,
} from '../../../types/index.js';

/** A repository's declared policy after normalization: a clean `code → class` map. */
export type EnforcementPolicy = Record<string, EnforcementClass>;

/** The four enforcement classes, for runtime validation. */
const ENFORCEMENT_CLASSES: readonly EnforcementClass[] = ['blocking', 'frozen', 'advisory', 'off'];

function isEnforcementClass(v: unknown): v is EnforcementClass {
  return typeof v === 'string' && (ENFORCEMENT_CLASSES as readonly string[]).includes(v);
}

/**
 * A governance finding in the shape the policy can govern: a stable `code`, an
 * intrinsic `severity` (owned by the source — informational here, never used to
 * decide the class), and enough context to render it. Every finding source maps
 * its native finding onto this shape before the gate classifies it.
 */
export interface GovernanceFinding {
  /** Stable, documented code — the key a declared policy names. */
  code: string;
  /** The emitting source's intrinsic severity. Never altered by the policy. */
  severity: 'info' | 'warning' | 'error' | 'critical';
  /** Which source produced it (for attribution in gate output). */
  source: string;
  /** The artifact/surface/symbol the finding concerns. */
  subject: string;
  /** Human-readable conclusion. */
  message: string;
  /** Static, source-declared action for this code and subject. */
  remediation?: string;
  /** Stable source-owned discriminator when one code can fire repeatedly for one subject. */
  discriminator?: string;
  /** Grounded source location; line is omitted when the dependency artifact has none. */
  location?: { path: string; line?: number };
  /** Governing decision receipt for decision-bound architecture findings. */
  decision?: {
    id: string;
    title: string;
    rationale: string;
    ruleId: string;
    servedContentMetadata?: { provenance: 'reviewed-corpus' | 'local-unreviewed' };
  };
}

/** A finding paired with the enforcement class the policy resolved for it. */
export interface ClassifiedFinding extends GovernanceFinding {
  enforcementClass: EnforcementClass;
  /** Present when a `frozen` policy was reconciled against its persisted baseline. */
  baselineState?: 'frozen' | 'new';
}

/**
 * The catalogue of stable governance finding codes the policy can name. Every
 * code a source emits MUST be registered here with its source-declared default
 * class, so (a) a declared policy that names an unknown code can be flagged, and
 * (b) the catalogue is the documented contract for what an operator may govern.
 *
 * `defaultClass` is source-owned, and every source default is advisory: a finding blocks only when
 * the repository's `enforcement.policy` names its code as `blocking` (or `frozen`). Corpus-integrity
 * failures keep severity `error`, so they stay visible as errors without blocking.
 */
export interface FindingCodeSpec {
  defaultClass: EnforcementClass;
  source: string;
  description: string;
  /** Static template; `{subject}` is replaced literally with the finding subject. */
  remediation?: string;
}

/** Finding codes emitted by the deterministic corpus-intent delta reviewer. */
export const CORPUS_INTENT_FINDING_CODES = [
  'corpus-normative-weakened',
  'corpus-scenario-removed',
  'corpus-requirement-removed',
  'corpus-specificity-lost',
  'corpus-boundary-clause-removed',
  'corpus-decision-status-regressed',
  'corpus-delta-orphaned',
] as const;

export const ARCHITECTURE_FINDING_CODES = [
  'architecture-layer-violation',
  'architecture-forbidden-dependency',
  'architecture-allowed-only-violation',
  'architecture-required-missing',
  'architecture-cycle',
  'architecture-unreachable-breach',
  'architecture-orphan',
  'architecture-instability-inversion',
] as const;

export const FINDING_CODE_REGISTRY: Record<string, FindingCodeSpec> = {
  // ── merge semantic certificate (change: add-merge-semantic-certificate) ──
  'merge-semantic-conflict': {
    defaultClass: 'advisory', source: 'merge-semantic-certificate',
    description: 'Two branches merge cleanly textually but one side adds a call into a symbol the other side changed incompatibly or removed — a semantic merge conflict the textual merge cannot see.',
    remediation: 'Semantic merge conflict: {subject}; reconcile the added call against the other branch\'s change before landing, or land the two branches in sequence.',
  },
  // ── call-graph soundness calibration (change: add-callgraph-soundness-calibration) ──
  'callgraph-precision-order-violation': {
    defaultClass: 'advisory', source: 'callgraph-soundness',
    description: 'Disabling a refining resolution mechanism changed what the full ladder resolved (an edge was dropped or re-targeted down the confidence ladder), or enabling the over-approximating CHA pass changed a non-overrides edge — a precision-order (monotone-refinement) violation detected without ground truth.',
    remediation: 'Precision-order violation: {subject}; the resolution ladder is not monotone here — a more precise mechanism must only refine or add edges, never drop or down-rank one the conservative build resolved.',
  },
  'scenario-unverifiable-shape': {
    defaultClass: 'advisory', source: 'scenario-checkability',
    description: 'A scenario lacks a checkable condition or observable outcome; a verification path existing means a test reaches the anchored code, never that the test asserts the scenario\'s behavior.',
    remediation: 'Scenario shape: {subject}; add a WHEN condition and an observable THEN outcome.',
  },
  // ── author-declared architecture rules (widen-architecture-rule-vocabulary) ──
  'architecture-layer-violation': {
    defaultClass: 'advisory', source: 'architecture',
    description: 'A dependency points upward through the declared architecture layers.',
    remediation: 'Layer violation: {subject}; route through the declared interface layer instead of importing directly.',
  },
  'architecture-forbidden-dependency': {
    defaultClass: 'advisory', source: 'architecture',
    description: 'A dependency crosses a path boundary declared forbidden.',
    remediation: 'Forbidden dependency: {subject}; remove the edge or route it through an allowed boundary.',
  },
  'architecture-allowed-only-violation': {
    defaultClass: 'advisory', source: 'architecture',
    description: 'A module depends on a path outside its declared allowlist.',
    remediation: 'Allowlist violation: {subject}; use a declared dependency or update the reviewed architecture rule.',
  },
  'architecture-required-missing': {
    defaultClass: 'advisory', source: 'architecture',
    description: 'A matched module is missing a declared required dependency.',
    remediation: 'Required dependency missing: {subject}; add the declared dependency or revise the reviewed rule.',
  },
  'architecture-cycle': {
    defaultClass: 'advisory', source: 'architecture',
    description: 'Matched modules form a dependency cycle outside the declared exceptions.',
    remediation: 'Architecture cycle: {subject}; break one dependency edge or add a reviewed exception.',
  },
  'architecture-unreachable-breach': {
    defaultClass: 'advisory', source: 'architecture',
    description: 'A file outside the permitted origin transitively reaches the protected target.',
    remediation: 'Reachability breach: {subject}; remove the path or route it through a permitted origin.',
  },
  'architecture-orphan': {
    defaultClass: 'advisory', source: 'architecture',
    description: 'A matched module has no incoming dependency in the indexed graph.',
    remediation: 'Architecture orphan: {subject}; wire it from an intended owner or remove the unused module.',
  },
  'architecture-instability-inversion': {
    defaultClass: 'advisory', source: 'architecture',
    description: 'A stable matched module depends on a strictly more-unstable module.',
    remediation: 'Instability inversion: {subject}; invert the dependency through a stable interface.',
  },
  // ── public-surface certification (refine-public-surface-certification) ──
  // One code per contract rule, so a policy gates an individual rule. Emitted only by
  // `certify_public_surface` (it needs a base ref); `openlore enforce` does not run it.
  'export-removed': {
    defaultClass: 'advisory', source: 'public-surface',
    description: 'An exported symbol was removed from the public surface.',
    remediation: 'Export removed: {subject}; keep a deprecated export, or release as a major version.',
  },
  'export-renamed': {
    defaultClass: 'advisory', source: 'public-surface',
    description: 'An exported symbol was renamed; consumers binding the old name break.',
    remediation: 'Export renamed: {subject}; keep the old name as an alias, or release as a major version.',
  },
  'export-visibility-reduced': {
    defaultClass: 'advisory', source: 'public-surface',
    description: 'An exported symbol is still defined but no longer exported.',
    remediation: 'Export hidden: {subject}; restore the export, or release as a major version.',
  },
  'param-removed': {
    defaultClass: 'advisory', source: 'public-surface',
    description: 'A parameter was removed from an exported signature.',
    remediation: 'Parameter removed: {subject}; keep the parameter (ignored), or release as a major version.',
  },
  'param-required-added': {
    defaultClass: 'advisory', source: 'public-surface',
    description: 'A required parameter was added to an exported signature.',
    remediation: 'Required parameter added: {subject}; make it optional with a default, or release as a major version.',
  },
  'param-became-required': {
    defaultClass: 'advisory', source: 'public-surface',
    description: 'An optional parameter of an exported signature became required.',
    remediation: 'Parameter became required: {subject}; keep it optional, or release as a major version.',
  },
  'param-type-narrowed': {
    defaultClass: 'advisory', source: 'public-surface',
    description: 'A parameter type of an exported signature was narrowed.',
    remediation: 'Parameter type narrowed: {subject}; accept the wider type, or release as a major version.',
  },
  'param-kind-narrowed': {
    defaultClass: 'advisory', source: 'public-surface',
    description: 'A Python parameter changed kind so that a caller spelling it admitted no longer works.',
    remediation: 'Parameter kind narrowed: {subject}; keep the parameter callable the way it was, or release as a major version.',
  },
  'return-type-narrowed': {
    defaultClass: 'advisory', source: 'public-surface',
    description: 'The return type of a declaration an implementer must match (an interface or abstract member, or an overload) was narrowed.',
    remediation: 'Return type narrowed on an implementable member: {subject}; keep the wider return type, or release as a major version.',
  },
  'return-type-widened': {
    defaultClass: 'advisory', source: 'public-surface',
    description: 'The return type of an exported signature was widened, so a caller may receive a value its own type does not hold.',
    remediation: 'Return type widened: {subject}; keep the narrower return type, or release as a major version.',
  },
  'async-changed': {
    defaultClass: 'advisory', source: 'public-surface',
    description: 'An exported signature gained or lost `async`, changing whether its result must be awaited.',
    remediation: 'Awaitability changed: {subject}; keep the keyword, or release as a major version.',
  },
  'type-param-narrowed': {
    defaultClass: 'advisory', source: 'public-surface',
    description: 'A type-parameter list of an exported signature no longer admits every type argument it did.',
    remediation: 'Type parameters narrowed: {subject}; keep the list callable the way it was, or release as a major version.',
  },
  'signature-unprovable': {
    defaultClass: 'advisory', source: 'public-surface',
    description: 'An exported signature changed and its compatibility cannot be proven from the available types (potentially-breaking, never breaking-classed).',
    remediation: 'Unprovable signature change: {subject}; restore the type annotations so compatibility can be classified, or review consumers by hand.',
  },
  // ── service contract certification (add-service-contract-certification) ──
  // Emitted only by `certify_service_contract`; `openlore enforce` does not run it.
  'contract-breaking': {
    defaultClass: 'advisory', source: 'service-contract',
    description: 'An API schema element changed in a way existing clients may not handle (breaking or dangerous rule).',
    remediation: 'Contract change {subject}: version the API, keep the old shape, or update the listed consumers.',
  },
  'contract-declared-unimplemented': {
    defaultClass: 'advisory', source: 'service-contract',
    description: 'An API operation is declared in a specification but no indexed route handler serves it.',
    remediation: 'Declared but not served: {subject}; add the route, or remove the operation from the specification.',
  },
  // Also returned and classified by verify_change, for call sites on lines the diff adds or changes.
  'contract-payload-missing-required': {
    defaultClass: 'advisory', source: 'service-contract',
    description: 'A client call site sends a literal request body that lacks a property the operation requires.',
    remediation: 'Request body at {subject} is missing a required property; add it, or correct the specification.',
  },
  'contract-implemented-undeclared': {
    defaultClass: 'advisory', source: 'service-contract',
    description: 'A route handler serves a path under one the specification covers, but the specification does not declare it.',
    remediation: 'Served but not declared: {subject}; declare the operation, or move the route out of the covered path.',
  },
  // ── dynamic-boundary disclosure (disclose-dynamic-boundary-regions) ──
  'dynamic-boundary-in-conclusion-scope': {
    // Advisory, like every non-corpus code: blocking is always opt-in. A team that wants CI to
    // notice "this deletion candidate sits behind a DI container" classes it `blocking` in policy;
    // everyone else sees nothing change. The finding's own `severity` is `info` and rides the
    // emitted finding, never this entry — it plays no part in classing.
    defaultClass: 'advisory',
    source: 'dynamic-boundary',
    description: 'A conclusion qualified or capped a verdict because a dispatch site the call graph cannot follow lies in its scope.',
    remediation: 'Dynamic boundary in scope: {subject}; the negative conclusion is not established here — verify the dispatch the call graph cannot follow (reflection, a computed member, `eval`, a dynamic import, a metaprogrammed definition, or a DI container) by hand.',
  },
  // ── decision-bound architecture constraints ──
  'decision-constraint-violation': {
    defaultClass: 'advisory',
    source: 'decision-constraint',
    description: 'A dependency violates a machine-checkable rule carried by an authoritative architectural decision.',
  },
  'decision-constraint-malformed': {
    defaultClass: 'advisory',
    source: 'decision-constraint',
    description: 'A decision constraint block is malformed, unsupported, conflicting, or unsafe and was not evaluated.',
  },
  // ── blast-radius guard (add-preflight-blast-radius-guard) ──
  'orphans-anchored-memory': {
    defaultClass: 'advisory',
    source: 'blast-radius',
    description: 'The change orphans one or more code-anchored memories (their anchor symbols are removed).',
    remediation: 'Orphaned memory: {subject}; re-anchor or supersede the affected memory before continuing.',
  },
  // ── ownership (add-codeowners-ownership-evidence) ──
  // Returned by blast_radius and verify_change; `openlore enforce` does not collect it.
  'unowned-critical-path': {
    defaultClass: 'advisory',
    source: 'blast-radius',
    description: 'A diff changes a symbol labeled hub or chokepoint in a file that no rule of the repository\'s CODEOWNERS file (GitHub format) matches. Never raised when there is no CODEOWNERS file, when its format is unsupported, or when the file\'s owner could not be resolved with certainty.',
    remediation: '{subject} has no declared owner; add a CODEOWNERS rule for its file, or record why it has none.',
  },
  // ── memory anchor loss (add-memory-anchor-verdicts) ──
  'memory-anchor-lost': {
    defaultClass: 'advisory',
    source: 'memory-freshness',
    description: 'A recorded memory has an anchor that is lost or ambiguous (needs-human-reselection), so recall withholds it from the authoritative set.',
    remediation: 'Lost memory anchor: {subject}; re-record the memory against current code with `remember` and `supersedes` set to its id.',
  },
  'orphans-anchored-decision': {
    defaultClass: 'advisory',
    source: 'blast-radius',
    description: 'The change orphans one or more anchored architectural decisions.',
    remediation: 'Orphaned decision: {subject}; re-anchor or supersede the affected decision before continuing.',
  },
  // ── change-impact certificate (add-change-impact-certificate) ──
  // Per-severity codes so `impactCertificate.block` lowers onto the policy exactly.
  'surface-info': {
    defaultClass: 'advisory',
    source: 'impact-certificate',
    description: 'The change opens a new path into a declared covering surface marked `info`.',
  },
  'surface-warn': {
    defaultClass: 'advisory',
    source: 'impact-certificate',
    description: 'The change opens a new path into a declared covering surface marked `warn`.',
  },
  'surface-critical': {
    defaultClass: 'advisory',
    source: 'impact-certificate',
    description: 'The change opens a new path into a declared covering surface marked `critical`.',
  },
  // ── per-edit structural verdict (add-edit-loop-breakage-verdict) ──
  'edit-broken-reference': {
    defaultClass: 'advisory',
    source: 'edit-verdict',
    description: 'An edited file removed or renamed a symbol that still has a resolved call site.',
  },
  'edit-arity-mismatch': {
    defaultClass: 'advisory',
    source: 'edit-verdict',
    description: 'An edited signature is provably incompatible with a stored call-site argument count.',
  },
  'edit-import-breakage': {
    defaultClass: 'advisory',
    source: 'edit-verdict',
    description: 'An edited file no longer exports a name that another file still imports.',
  },
  // ── parse-health (add-parse-health-boundary-disclosure) ──
  'parse-health': {
    defaultClass: 'advisory',
    source: 'parse-health',
    description: 'One or more indexed files parsed with errors (tree-sitter ERROR/MISSING regions, a swallowed parse failure, or a lossy encoding decode) — the graph there is a lower bound. An operator can gate on a regression (e.g. a grammar bump that suddenly errors many files).',
  },
  // ── stale-decision-reference (add-finding-enforcement-policy) ──
  'stale-decision-reference': {
    defaultClass: 'advisory',
    source: 'stale-decision-reference',
    description: 'A live, authoritative artifact references a decision that has since been superseded/retired.',
    remediation: 'Stale decision reference: {subject}; point it at the authoritative superseding decision.',
  },
  // ── footprint escape detection (add-footprint-escape-detection) ──
  'footprint-escape': {
    defaultClass: 'advisory',
    source: 'footprint-escape',
    description: 'A diff modified a symbol outside the task\'s declared write-footprint (out-of-scope write, read-set intrusion, or scope creep within a declared file).',
  },
  'footprint-escape-new-conflict': {
    defaultClass: 'advisory',
    source: 'footprint-escape',
    description: 'An out-of-scope write landed in a peer task\'s declared write-set, opening a new write-write conflict the swarm plan did not have.',
  },
  'mis-declared-append': {
    defaultClass: 'advisory',
    source: 'footprint-escape',
    description: 'A write declared `append` at plan time actually modified existing code (refuting the plan-time shared-append optimism).',
  },
  // ── complexity trend (add-complexity-trend-signal) ──
  'declining-health': {
    defaultClass: 'advisory',
    source: 'health-map',
    description: 'A high-complexity function in a churned file never got simpler and ended more complex over its sampled recent commits (rising) and is at or above the high-complexity threshold.',
    remediation: 'Rising complexity: {subject}; split or simplify it before adding more branches.',
  },
  // ── phantom references (add-phantom-reference-findings) ──
  // Returned and classified by verify_change; `openlore enforce` does not collect them.
  'unresolved-internal-import': {
    defaultClass: 'advisory',
    source: 'phantom-references',
    description: 'A diff adds a relative import whose target is not a file in this repository, so the module does not exist. A path alias the resolver cannot follow is disclosed instead, never reported.',
    remediation: 'Import of {subject} resolves to no file; create the module or correct the path.',
  },
  'unresolved-internal-symbol': {
    defaultClass: 'advisory',
    source: 'phantom-references',
    description: "A diff adds a named import that the target module does not export, read from the target's current content. A target that re-exports from somewhere unfollowable is disclosed instead, never reported.",
    remediation: 'The module does not export {subject}; export it there, or import a name it does export.',
  },
  'undeclared-dependency': {
    defaultClass: 'advisory',
    source: 'phantom-references',
    description: 'A diff adds an import of an external package that no manifest in scope declares, and that is not the language\'s standard library — the shape an invented (and squattable) package name takes. An ecosystem with no readable manifest is disclosed instead.',
    remediation: 'Nothing declares {subject}; add it to the manifest, or use a package that is declared.',
  },
  'unpinned-dependency': {
    defaultClass: 'advisory',
    source: 'phantom-references',
    description: 'A diff adds an import of a package its manifest declares, but the lockfile beside that changed manifest does not pin it, so a clean install will not have it. An absent or unparseable lockfile yields no finding.',
    remediation: 'The lockfile does not pin {subject}; run the package manager\'s install so the lockfile is updated with the manifest.',
  },
  // ── datastore access (add-datastore-access-graph) ──
  // Returned by verify_change (so on the before-stop receipt); `openlore enforce` does not collect it.
  'migration-target-still-used': {
    defaultClass: 'advisory',
    source: 'datastore-access',
    description: 'The diff drops, renames or narrows a table or column (a raw SQL migration statement, or a field removed or narrowed in a Prisma, TypeORM, Drizzle, SQLAlchemy or JPA model) and an indexed access site still names it. The join is by declared name and is a lower bound: SQL text in strings and dynamic names are not followed, so a target with no finding is "no reference found in the index", never "unused".',
    remediation: '{subject} is dropped or narrowed and code still uses it; update the readers and writers the finding names, or record why the change is safe.',
  },
  // ── generated-file guard (add-generated-file-guard) ──
  // Returned and classified by verify_change; `openlore enforce` does not collect it.
  'generated-file-edited': {
    defaultClass: 'advisory',
    source: 'generated-file-guard',
    description: 'A diff edits a generated or vendored file (recognized header marker, .gitattributes linguist attribute, or excluded path pattern) without also changing its known source or the config entry that regenerates it, or changes a lockfile without a manifest of its ecosystem. A newly added generated file does not fire it.',
    remediation: 'Generated file {subject} was edited without its source; edit the source and regenerate, or record why the hand edit is intended.',
  },
  // ── test evidence (change: add-test-evidence-claims) ──
  // Returned by verify_change (so on the before-stop receipt); `openlore enforce` does not collect it.
  'changed-symbol-no-asserting-test': {
    defaultClass: 'advisory',
    source: 'test-evidence',
    description: 'A symbol the diff changed has tests in a recognized framework, and none of them asserts on its output: they only call it or reach it. Never raised when a related test\'s assertions were not recognized.',
    remediation: '{subject} has no test that asserts on its output; write the assertion, or record why not.',
  },
  // ── diff-scoped structure checks (change: add-verification-feedback-loop) ──
  // Returned by verify_change (so on the before-stop receipt); `openlore enforce` does not collect them.
  'secret-added': {
    defaultClass: 'advisory',
    source: 'diff-structure',
    description: 'A line the diff adds matches a self-identifying credential pattern of OpenLore\'s secret redaction (a provider-prefixed API key, a private-key block, a signed JWT, an AWS access key id). The finding names the file, line, and pattern kind, never the value. Test files are not scanned. A safety net, not a secret scanner: it misses what these patterns miss.',
    remediation: 'A credential pattern was added at {subject}; remove it from the source and rotate it if it is real.',
  },
  'cycle-introduced': {
    defaultClass: 'advisory',
    source: 'diff-structure',
    description: 'The diff adds a runtime import edge that closes an import cycle: the cycle holds an edge the base did not have, so it did not exist at the base. Type-only imports close no cycle. A cycle already at the base is never reported.',
    remediation: 'Import cycle {subject} is new in this diff; break one of its edges.',
  },
  // ── check weakening (add-check-weakening-findings) ──
  // Returned by structural_diff and verify_change, listed by `openlore review`; `openlore enforce` does not collect them.
  'test-removed': {
    defaultClass: 'advisory',
    source: 'check-weakening',
    description: 'A test case or test file present at the baseline (the merge-base) is gone, and no test with the same body appears under a new name.',
    remediation: 'Test {subject} was removed; confirm the behavior it checked is still tested, or restore it.',
  },
  'test-disabled': {
    defaultClass: 'advisory',
    source: 'check-weakening',
    description: 'A skip, ignore, or disable marker (`it.skip`, `xit`, `@pytest.mark.skip`, `t.Skip`, `@Disabled`) was added to a test, or a focus marker (`.only`, `fit`) that stops the file\'s other tests from running.',
    remediation: 'Test {subject} no longer runs; re-enable it, or record why it is off.',
  },
  'assertions-reduced': {
    defaultClass: 'advisory',
    source: 'check-weakening',
    description: 'A test has fewer assertion calls than at the baseline (closed per-framework assertion-call list).',
    remediation: 'Test {subject} lost assertions; confirm it still checks the behavior it is named for.',
  },
  'expected-value-changed': {
    defaultClass: 'advisory',
    source: 'check-weakening',
    description: 'A literal argument of a test\'s assertions changed while no production symbol the test file reaches changed.',
    remediation: 'An expected value in {subject} changed without a change to the code it checks; confirm the new value is correct.',
  },
  'suppression-added': {
    defaultClass: 'advisory',
    source: 'check-weakening',
    description: 'A suppression comment or annotation was added (`@ts-ignore`, `eslint-disable`, `# noqa`, `# type: ignore`, `//nolint`, `@SuppressWarnings`, …).',
    remediation: 'A suppression was added at {subject}; fix the reported issue, or record why it is suppressed.',
  },
  'error-swallowed': {
    defaultClass: 'advisory',
    source: 'check-weakening',
    description: 'A new catch/except block (or Go `if err != nil`) that is empty or only logs (closed per-language logging list) and returns at most a constant, around a call the baseline did not so wrap.',
    remediation: 'An error at {subject} is now discarded; handle or rethrow it, or record why it is safe to ignore.',
  },
  'check-config-relaxed': {
    defaultClass: 'advisory',
    source: 'check-weakening',
    description: 'A test-runner, coverage, lint, or CI config was relaxed: an added exclude/ignore entry, a lint rule turned off, a lowered coverage threshold, an added `continue-on-error`/`allow_failure` or `if: false`, a removed or changed CI step that ran tests, a deleted check config, or a lowered enforcement class for one of these codes in `.openlore/config.json`.',
    remediation: 'A check config was relaxed at {subject}; confirm the relaxation is intended.',
  },
  // ── deprecation propagation (add-deprecation-propagation) ──
  'deprecated-symbol-use': {
    defaultClass: 'advisory',
    source: 'structural-diff',
    description: 'A diff adds a call into a symbol marked deprecated by its language\'s standard marker (JSDoc @deprecated, Go "Deprecated:", Python @deprecated). Calls that were already there do not fire it.',
    remediation: 'New call into deprecated {subject}; follow its replacement hint, or record why the call is needed.',
  },
  // ── plan_parallel_work (add-parallel-work-plan) ──
  'parallel-work-conflict': {
    defaultClass: 'advisory',
    source: 'plan-parallel-work',
    description: 'Two tasks proposed for concurrent work have a write-write (WAW) conflict; the plan schedules them into different waves.',
  },
  'parallel-work-cycle': {
    defaultClass: 'advisory',
    source: 'plan-parallel-work',
    description: 'A set of proposed tasks forms an unorderable read-after-write cycle; no wave order satisfies all dependencies, so the members are scheduled mutually exclusive and the circular dependency should be resolved.',
  },
  // ── cross-actor interference map (add-cross-actor-interference-map) ──
  'duplicate-intent': {
    defaultClass: 'advisory',
    source: 'declare-footprint',
    description: 'Two live agents on the peer board intend to create the same symbol name or file (change: add-peer-footprint-board).',
    remediation: 'Duplicate intent {subject}: agree which agent creates it, or release one footprint.',
  },
  'cross-actor-conflict': {
    defaultClass: 'advisory',
    source: 'interference-map',
    description: 'Two in-flight changes (branches/PRs/agent tasks, within or across a federation) have a write-write (WAW) conflict on a shared symbol; they must not land concurrently. A CI check can name this code to warn when a new PR collides with an open one.',
  },
  // ── conclusion-over-graph contract (enforce-conclusion-contract-runtime) ──
  'conclusion-shape-violation': {
    defaultClass: 'advisory',
    source: 'conclusion-contract',
    description: 'A conclusion-classified tool returned a graph-shaped response at runtime (a top-level nodes[]+edges[] join, or a raw id-reference edge dump over MAX_PROVENANCE_EDGES) instead of the computed conclusion — pushing the traversal back onto the agent. Advisory by default: the result is still returned with this disclosure attached. Gate on it via enforcement.policy to fail CI when a handler regresses.',
  },
  // ── served-content trust boundary (bound-served-content-trust) ──
  'injection-shaped-content': {
    defaultClass: 'advisory',
    source: 'doctor',
    description: 'Unreviewed served content lexically resembles an imperative override, message impersonation, or direction away from a recorded decision. The check is incomplete and review-only.',
  },
  // ── governance corpus integrity (add-knowledge-corpus-integrity) ──
  'corpus-reference-unresolved': {
    defaultClass: 'advisory',
    source: 'corpus-integrity',
    description: 'A declared corpus edge names a target that cannot be resolved.',
  },
  'corpus-reference-ambiguous': {
    defaultClass: 'advisory',
    source: 'corpus-integrity',
    description: 'A declared corpus edge resolves to more than one target.',
  },
  'corpus-self-reference': {
    defaultClass: 'advisory',
    source: 'corpus-integrity',
    description: 'A corpus artifact declares a graph edge to itself where self-reference is invalid.',
  },
  'corpus-duplicate-identifier': {
    defaultClass: 'advisory',
    source: 'corpus-integrity',
    description: 'Multiple corpus artifacts declare the same identifier.',
  },
  'corpus-edge-unsupported': {
    defaultClass: 'advisory',
    source: 'corpus-integrity',
    description: 'A corpus artifact declares an edge kind that its artifact type does not support.',
  },
  'corpus-target-type-mismatch': {
    defaultClass: 'advisory',
    source: 'corpus-integrity',
    description: 'A declared corpus edge resolves to an artifact outside the edge\'s target range.',
  },
  'corpus-target-retired': {
    defaultClass: 'advisory',
    source: 'corpus-integrity',
    description: 'A live corpus artifact references a superseded, rejected, or otherwise retired target.',
  },
  'corpus-supersession-cycle': {
    defaultClass: 'advisory',
    source: 'corpus-integrity',
    description: 'Decision supersession edges form a cycle, so no member can be treated as authoritative.',
  },
  'corpus-anchor-target-missing': {
    defaultClass: 'advisory',
    source: 'corpus-integrity',
    description: 'A corpus artifact anchor names a symbol or file that no longer exists.',
  },
  'corpus-reference-undeclared': {
    defaultClass: 'advisory',
    source: 'corpus-integrity',
    description: 'Corpus prose names another artifact without declaring the corresponding graph edge.',
  },
  // ── corpus intent delta review (add-corpus-change-intent-review) ──
  'corpus-normative-weakened': {
    defaultClass: 'advisory',
    source: 'corpus-intent-review',
    description: 'A requirement uses a weaker normative keyword than it did in the compared base corpus.',
  },
  'corpus-scenario-removed': {
    defaultClass: 'advisory',
    source: 'corpus-intent-review',
    description: 'A requirement has fewer acceptance scenarios than it did in the compared base corpus.',
  },
  'corpus-requirement-removed': {
    defaultClass: 'advisory',
    source: 'corpus-intent-review',
    description: 'A base requirement has no exact-name or identical-scenario successor in the compared head corpus.',
  },
  'corpus-specificity-lost': {
    defaultClass: 'advisory',
    source: 'corpus-intent-review',
    description: 'A measurable clause from a requirement is absent from the compared head corpus.',
  },
  'corpus-boundary-clause-removed': {
    defaultClass: 'advisory',
    source: 'corpus-intent-review',
    description: 'A disclosed-boundary or honesty clause was removed from the compared head corpus.',
  },
  'corpus-decision-status-regressed': {
    defaultClass: 'advisory',
    source: 'corpus-intent-review',
    description: 'A decision moved from an authoritative status to a weaker status without a recorded superseder.',
  },
  'corpus-delta-orphaned': {
    defaultClass: 'advisory',
    source: 'corpus-intent-review',
    description: 'An active change delta targets a requirement that disappeared from the compared corpus.',
  },
};

/** Whether a code is registered (so a declared policy entry is recognized). */
export function isKnownFindingCode(code: string): boolean {
  return Object.prototype.hasOwnProperty.call(FINDING_CODE_REGISTRY, code);
}

/** The source-declared default class for a code (`advisory` if unregistered). */
export function sourceDefaultClass(code: string): EnforcementClass {
  return FINDING_CODE_REGISTRY[code]?.defaultClass ?? 'advisory';
}

/**
 * The pure precedence core. Given the policy's explicit class for a code (if any)
 * and the source-declared default, pick the effective class:
 *   explicit class > source default.
 * Order-independent and total. Exposed separately so the precedence is unit-tested
 * directly. Every registry default is advisory; the `sourceDefault` parameter stays because the
 * config spec defines the precedence for any source default.
 */
export function applyPolicyPrecedence(
  explicit: EnforcementClass | undefined,
  sourceDefault: EnforcementClass,
): EnforcementClass {
  if (explicit === 'off') return 'off';
  if (explicit === 'blocking') return 'blocking';
  if (explicit === 'frozen') return 'frozen';
  if (explicit === 'advisory') return 'advisory';
  return sourceDefault;
}

/**
 * Resolve the enforcement class for a finding. Pure function of the finding's
 * `code`, the declared `policy`, and its intrinsic `severity`. The severity is
 * NOT used to decide the class (the policy owns enforcement, the source owns
 * severity) — it is part of the signature so the contract is explicit and a
 * future severity-aware default is expressible without a signature change.
 * Identical inputs produce identical output regardless of policy declaration order.
 */
export function resolveEnforcementClass(
  code: string,
  policy: EnforcementPolicy | undefined,
  _severity?: string,
): EnforcementClass {
  return applyPolicyPrecedence(policy?.[code], sourceDefaultClass(code));
}

/**
 * Normalize a raw `enforcement` config block into a clean policy map. Tolerant by
 * design (config is untrusted): a non-object block, non-object `policy`, or any
 * entry whose value is not a valid class is dropped. Never throws — a malformed
 * policy degrades to "no policy declared," preserving current behavior. Unknown
 * codes are RETAINED (a policy may name a code before its source ships); use
 * {@link unknownPolicyCodes} to surface them as non-failing findings.
 */
export function normalizeEnforcementPolicy(raw: EnforcementConfig | undefined): EnforcementPolicy {
  const policy: EnforcementPolicy = {};
  const entries = raw?.policy;
  if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) return policy;
  for (const [code, cls] of Object.entries(entries)) {
    if (typeof code === 'string' && code.length > 0 && isEnforcementClass(cls)) policy[code] = cls;
  }
  return policy;
}

/** Codes named by a declared policy that no installed source emits (sorted, stable). */
export function unknownPolicyCodes(policy: EnforcementPolicy): string[] {
  return Object.keys(policy).filter((code) => !isKnownFindingCode(code)).sort();
}

/**
 * Lower the legacy per-surface `block: [...]` configs onto unified policy entries,
 * so a `blastRadius.block` / `impactCertificate.block` declaration resolves
 * identically to the equivalent `enforcement.policy`. The legacy sugar is a thin
 * equivalent of, and is superseded by, the unified policy. Returns only the
 * lowered entries; callers merge them UNDER an explicit `enforcement.policy` so a
 * direct policy entry always wins over inherited legacy sugar.
 */
export function lowerLegacyBlockConfig(config: {
  blastRadius?: BlastRadiusConfig;
  impactCertificate?: ImpactCertificateConfig;
} | null | undefined): EnforcementPolicy {
  const lowered: EnforcementPolicy = {};
  const blast = config?.blastRadius?.block;
  if (Array.isArray(blast)) {
    for (const pattern of blast) {
      if (typeof pattern === 'string' && isKnownFindingCode(pattern)) lowered[pattern] = 'blocking';
    }
  }
  const cert = config?.impactCertificate?.block;
  if (Array.isArray(cert)) {
    for (const sev of cert) {
      if (sev === 'info' || sev === 'warn' || sev === 'critical') lowered[`surface-${sev}`] = 'blocking';
    }
  }
  return lowered;
}

/**
 * Build the effective policy a gate consults: the lowered legacy `block` sugar
 * with an explicit `enforcement.policy` layered ON TOP (a direct policy entry
 * always wins). Both inputs are normalized/tolerant — a malformed config yields an
 * empty policy, never a throw.
 */
export function effectivePolicy(config: {
  enforcement?: EnforcementConfig;
  blastRadius?: BlastRadiusConfig;
  impactCertificate?: ImpactCertificateConfig;
} | null | undefined): EnforcementPolicy {
  return { ...lowerLegacyBlockConfig(config), ...normalizeEnforcementPolicy(config?.enforcement) };
}

/** Locale-independent, byte-stable string compare so gate output is reproducible across environments. */
function stableCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A stable sort key so identical findings produce identical, reproducible gate output. */
function findingKey(f: GovernanceFinding): string {
  return [f.code, f.subject, f.discriminator ?? '', f.source, f.severity, f.message].join('\0');
}

export interface GateResult {
  /** Every finding with its resolved class, sorted by a stable key. */
  classified: ClassifiedFinding[];
  blocking: ClassifiedFinding[];
  advisory: ClassifiedFinding[];
  /** Findings protected by a persisted frozen baseline. */
  frozen: ClassifiedFinding[];
  /** Deliberately silenced findings — listed as informational, never failing. */
  off: ClassifiedFinding[];
  /** True when an explicit blocking finding or a frozen-baseline condition fails the gate. */
  gated: boolean;
}

/**
 * Classify every finding through the policy and partition by class. The gate fails
 * (`gated`) only when at least one finding resolves to `blocking`. Findings are
 * sorted by a stable key so identical inputs produce identical output. Pure — no
 * I/O, no LLM.
 */
export function classifyFindings(
  findings: readonly GovernanceFinding[],
  policy: EnforcementPolicy | undefined,
): GateResult {
  const unique = new Map<string, ClassifiedFinding>();
  for (const finding of findings) {
    const template = FINDING_CODE_REGISTRY[finding.code]?.remediation;
    const classified = {
      ...finding,
      ...(finding.remediation ? {} : template ? { remediation: template.replaceAll('{subject}', () => finding.subject) } : {}),
      enforcementClass: resolveEnforcementClass(finding.code, policy, finding.severity),
    };
    const key = findingKey(classified);
    if (!unique.has(key)) unique.set(key, classified);
  }
  const classified = [...unique.values()].sort((a, b) => stableCompare(findingKey(a), findingKey(b)));
  const blocking = classified.filter((f) => f.enforcementClass === 'blocking');
  const advisory = classified.filter((f) => f.enforcementClass === 'advisory');
  const frozen = classified.filter((f) => f.enforcementClass === 'frozen');
  const off = classified.filter((f) => f.enforcementClass === 'off');
  return { classified, blocking, advisory, frozen, off, gated: blocking.length > 0 };
}
