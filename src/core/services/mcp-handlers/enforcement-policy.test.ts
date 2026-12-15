import { describe, it, expect } from 'vitest';
import {
  applyPolicyPrecedence,
  resolveEnforcementClass,
  normalizeEnforcementPolicy,
  unknownPolicyCodes,
  lowerLegacyBlockConfig,
  effectivePolicy,
  classifyFindings,
  isKnownFindingCode,
  sourceDefaultClass,
  FINDING_CODE_REGISTRY,
  CORPUS_INTENT_FINDING_CODES,
  type GovernanceFinding,
  type EnforcementPolicy,
} from './enforcement-policy.js';
import { CORPUS_INTENT_RULES } from '../../drift/corpus-intent-review.js';

// @ts-expect-error `warning` is the canonical spelling; legacy `warn` is rejected.
const invalidSeverity: GovernanceFinding = { code: 'x', severity: 'warn', source: 'x', subject: 'x', message: 'x' };
void invalidSeverity;

const CORPUS_DEFAULT_CLASSES = {
  'corpus-reference-unresolved': 'advisory',
  'corpus-reference-ambiguous': 'advisory',
  'corpus-self-reference': 'advisory',
  'corpus-duplicate-identifier': 'advisory',
  'corpus-edge-unsupported': 'advisory',
  'corpus-target-type-mismatch': 'advisory',
  'corpus-target-retired': 'advisory',
  'corpus-supersession-cycle': 'advisory',
  'corpus-anchor-target-missing': 'advisory',
  'corpus-reference-undeclared': 'advisory',
} as const;

describe('applyPolicyPrecedence — pure precedence core', () => {
  // Spec: off > blocking > advisory > source default. Every registry default is advisory; these
  // cases pass a `blocking` source default directly to prove the precedence contract on its own.
  it('off wins over a blocking source default (silences a would-block finding)', () => {
    expect(applyPolicyPrecedence('off', 'blocking')).toBe('off');
  });
  it('explicit blocking wins over an advisory default', () => {
    expect(applyPolicyPrecedence('blocking', 'advisory')).toBe('blocking');
  });
  it('explicit advisory wins over a blocking default', () => {
    expect(applyPolicyPrecedence('advisory', 'blocking')).toBe('advisory');
  });
  it('explicit frozen selects the baseline-ratchet class', () => {
    expect(applyPolicyPrecedence('frozen', 'advisory')).toBe('frozen');
  });
  it('absent explicit class falls through to the source default', () => {
    expect(applyPolicyPrecedence(undefined, 'blocking')).toBe('blocking');
    expect(applyPolicyPrecedence(undefined, 'advisory')).toBe('advisory');
  });
});

describe('resolveEnforcementClass', () => {
  it('an unregistered/unnamed code defaults to advisory (advisory by default)', () => {
    expect(resolveEnforcementClass('stale-decision-reference', undefined)).toBe('advisory');
    expect(resolveEnforcementClass('stale-decision-reference', {})).toBe('advisory');
  });

  it('a declared policy maps a code to its class; severity never changes the class', () => {
    const policy: EnforcementPolicy = { 'stale-decision-reference': 'blocking' };
    expect(resolveEnforcementClass('stale-decision-reference', policy, 'info')).toBe('blocking');
    expect(resolveEnforcementClass('stale-decision-reference', policy, 'error')).toBe('blocking');
  });

  it('resolution is independent of policy declaration order', () => {
    const a: EnforcementPolicy = { 'surface-critical': 'blocking', 'stale-decision-reference': 'off' };
    const b: EnforcementPolicy = { 'stale-decision-reference': 'off', 'surface-critical': 'blocking' };
    for (const code of ['surface-critical', 'stale-decision-reference']) {
      expect(resolveEnforcementClass(code, a)).toBe(resolveEnforcementClass(code, b));
    }
  });
});

describe('FINDING_CODE_REGISTRY', () => {
  it('keeps every pre-existing source advisory by default and declares complete metadata', () => {
    for (const [code, spec] of Object.entries(FINDING_CODE_REGISTRY)) {
      expect(['blocking', 'frozen', 'advisory', 'off'], code).toContain(spec.defaultClass);
      expect(spec.source, code).not.toBe('');
      expect(spec.description, code).not.toBe('');
      if (!(code in CORPUS_DEFAULT_CLASSES)) expect(spec.defaultClass, code).toBe('advisory');
    }
  });
  it('no registry entry defaults to blocking or frozen (only enforcement.policy can block)', () => {
    const blockingByDefault = Object.entries(FINDING_CODE_REGISTRY)
      .filter(([, spec]) => spec.defaultClass === 'blocking' || spec.defaultClass === 'frozen')
      .map(([code]) => code);
    expect(blockingByDefault).toEqual([]);
  });
  it('registers secret-added and cycle-introduced, advisory, with remediation (add-verification-feedback-loop)', () => {
    for (const code of ['secret-added', 'cycle-introduced']) {
      expect(FINDING_CODE_REGISTRY[code], code).toMatchObject({ defaultClass: 'advisory', source: 'diff-structure' });
      expect(FINDING_CODE_REGISTRY[code].remediation, code).toContain('{subject}');
    }
  });
  it('registers unowned-critical-path, advisory, and a policy can block it or turn it off (add-codeowners-ownership-evidence)', () => {
    const code = 'unowned-critical-path';
    expect(FINDING_CODE_REGISTRY[code]).toMatchObject({ defaultClass: 'advisory', source: 'blast-radius' });
    expect(FINDING_CODE_REGISTRY[code].remediation).toContain('{subject}');
    expect(FINDING_CODE_REGISTRY[code].description).toMatch(/no CODEOWNERS file/);
    expect(isKnownFindingCode(code)).toBe(true);
    const finding: GovernanceFinding = { code, severity: 'warning', source: 'blast-radius', subject: 'route (src/api/routes.ts)', message: 'm' };
    expect(classifyFindings([finding], undefined)).toMatchObject({ gated: false, advisory: [{ code, remediation: expect.stringContaining('route (src/api/routes.ts) has no declared owner') }] });
    expect(classifyFindings([finding], { [code]: 'blocking' }).gated).toBe(true);
    expect(classifyFindings([finding], { [code]: 'off' })).toMatchObject({ gated: false, advisory: [], off: [{ code }] });
  });
  it('registers the stale-decision-reference code and the lowered surface codes', () => {
    for (const code of ['stale-decision-reference', 'surface-info', 'surface-warn', 'surface-critical',
      'orphans-anchored-memory', 'orphans-anchored-decision']) {
      expect(isKnownFindingCode(code)).toBe(true);
    }
    expect(sourceDefaultClass('not-a-real-code')).toBe('advisory');
  });
  it('registers the dynamic-boundary code advisory and policy-governable (disclose-dynamic-boundary-regions)', () => {
    const code = 'dynamic-boundary-in-conclusion-scope';
    expect(isKnownFindingCode(code)).toBe(true);
    // Advisory is the registry's invariant — blocking is always opt-in. The `info` severity rides
    // the EMITTED finding, never this entry, and so plays no part in classing it.
    expect(FINDING_CODE_REGISTRY[code].defaultClass).toBe('advisory');
    expect(sourceDefaultClass(code)).toBe('advisory');
    expect(FINDING_CODE_REGISTRY[code].source).toBe('dynamic-boundary');
    expect(FINDING_CODE_REGISTRY[code].remediation).toBeDefined();
  });
  it('registers the footprint-escape codes so a policy can govern them (add-footprint-escape-detection)', () => {
    for (const code of ['footprint-escape', 'footprint-escape-new-conflict', 'mis-declared-append']) {
      expect(isKnownFindingCode(code)).toBe(true);
      expect(FINDING_CODE_REGISTRY[code].source).toBe('footprint-escape');
    }
  });
  it('registers edit-verdict findings as advisory and policy-governable', () => {
    for (const code of ['edit-broken-reference', 'edit-arity-mismatch', 'edit-import-breakage']) {
      expect(FINDING_CODE_REGISTRY[code]).toMatchObject({
        source: 'edit-verdict',
        defaultClass: 'advisory',
      });
      expect(resolveEnforcementClass(code, { [code]: 'blocking' })).toBe('blocking');
    }
  });
  it('registers every corpus-integrity code with its specified source default', () => {
    for (const [code, defaultClass] of Object.entries(CORPUS_DEFAULT_CLASSES)) {
      expect(isKnownFindingCode(code), code).toBe(true);
      expect(FINDING_CODE_REGISTRY[code]).toMatchObject({
        source: 'corpus-integrity',
        defaultClass,
      });
      expect(sourceDefaultClass(code)).toBe(defaultClass);
    }
  });
  it('registers every corpus-intent finding as advisory', () => {
    expect(CORPUS_INTENT_FINDING_CODES).toHaveLength(7);
    expect(CORPUS_INTENT_FINDING_CODES).toEqual(CORPUS_INTENT_RULES.map((rule) => rule.code));
    for (const code of CORPUS_INTENT_FINDING_CODES) {
      expect(FINDING_CODE_REGISTRY[code]).toMatchObject({
        source: 'corpus-intent-review',
        defaultClass: 'advisory',
      });
      expect(isKnownFindingCode(code)).toBe(true);
    }
  });
});

describe('normalizeEnforcementPolicy — tolerant of malformed config', () => {
  it('absent block degrades to an empty policy without throwing', () => {
    expect(normalizeEnforcementPolicy(undefined)).toEqual({});
    expect(normalizeEnforcementPolicy({})).toEqual({});
  });
  it('drops entries whose value is not a valid class', () => {
    const raw = { policy: { 'stale-decision-reference': 'blocking', 'surface-critical': 'nope', x: 5 } } as never;
    expect(normalizeEnforcementPolicy(raw)).toEqual({ 'stale-decision-reference': 'blocking' });
  });
  it('accepts the categorical frozen class', () => {
    expect(normalizeEnforcementPolicy({ policy: { 'stale-decision-reference': 'frozen' } }))
      .toEqual({ 'stale-decision-reference': 'frozen' });
  });
  it('a non-object policy degrades to empty', () => {
    expect(normalizeEnforcementPolicy({ policy: [] as never })).toEqual({});
    expect(normalizeEnforcementPolicy({ policy: 'blocking' as never })).toEqual({});
  });
  it('retains an unknown code and surfaces it as a non-failing finding', () => {
    const policy = normalizeEnforcementPolicy({ policy: { 'future-code': 'blocking', 'surface-warn': 'off' } });
    expect(policy['future-code']).toBe('blocking');
    expect(unknownPolicyCodes(policy)).toEqual(['future-code']);
  });
});

describe('lowerLegacyBlockConfig — legacy block sugar lowers onto the unified policy', () => {
  it('impactCertificate.block ["critical"] lowers to surface-critical: blocking', () => {
    const lowered = lowerLegacyBlockConfig({ impactCertificate: { block: ['critical'] } });
    expect(lowered).toEqual({ 'surface-critical': 'blocking' });
  });
  it('blastRadius.block patterns lower 1:1 to their codes', () => {
    const lowered = lowerLegacyBlockConfig({ blastRadius: { block: ['orphans-anchored-decision'] } });
    expect(lowered).toEqual({ 'orphans-anchored-decision': 'blocking' });
  });
  it('a block:["critical"] config and the equivalent enforcement.policy resolve identically', () => {
    const legacy = effectivePolicy({ impactCertificate: { block: ['critical'] } });
    const explicit = effectivePolicy({ enforcement: { policy: { 'surface-critical': 'blocking' } } });
    expect(resolveEnforcementClass('surface-critical', legacy)).toBe(resolveEnforcementClass('surface-critical', explicit));
    expect(resolveEnforcementClass('surface-critical', legacy)).toBe('blocking');
  });
  it('an explicit enforcement.policy entry overrides inherited legacy sugar', () => {
    // legacy says block surface-critical; explicit policy silences it → off wins.
    const policy = effectivePolicy({
      impactCertificate: { block: ['critical'] },
      enforcement: { policy: { 'surface-critical': 'off' } },
    });
    expect(resolveEnforcementClass('surface-critical', policy)).toBe('off');
  });
});

describe('classifyFindings — one gate over one policy', () => {
  const findings: GovernanceFinding[] = [
    { code: 'stale-decision-reference', severity: 'warning', source: 'stale-decision-reference', subject: 'memory:abc1', message: 'cites retired b' },
    { code: 'surface-critical', severity: 'error', source: 'impact-certificate', subject: 'client', message: 'new path' },
  ];

  it('with no policy nothing blocks — all advisory', () => {
    const r = classifyFindings(findings, {});
    expect(r.gated).toBe(false);
    expect(r.advisory).toHaveLength(2);
    expect(r.blocking).toHaveLength(0);
  });

  it('a blocking-classed finding gates; off is listed but never gates', () => {
    const policy: EnforcementPolicy = { 'stale-decision-reference': 'blocking', 'surface-critical': 'off' };
    const r = classifyFindings(findings, policy);
    expect(r.gated).toBe(true);
    expect(r.blocking.map((f) => f.code)).toEqual(['stale-decision-reference']);
    expect(r.off.map((f) => f.code)).toEqual(['surface-critical']);
  });

  it('output is sorted by a stable key regardless of input order', () => {
    const a = classifyFindings(findings, {});
    const b = classifyFindings([...findings].reverse(), {});
    expect(a.classified.map((f) => f.subject)).toEqual(b.classified.map((f) => f.subject));
  });

  it('collapses exact duplicate emissions in every partition', () => {
    const duplicated = [findings[0]!, findings[0]!, findings[1]!];
    const r = classifyFindings(duplicated, { 'stale-decision-reference': 'frozen' });
    expect(r.classified).toHaveLength(2);
    expect(r.frozen).toHaveLength(1);
    expect(r.advisory).toHaveLength(1);
  });

  it('does not alter a finding severity', () => {
    const r = classifyFindings(findings, { 'surface-critical': 'blocking' });
    const sc = r.classified.find((f) => f.code === 'surface-critical')!;
    expect(sc.severity).toBe('error');
    expect(sc.enforcementClass).toBe('blocking');
  });

  it('partitions frozen findings without gating before baseline reconciliation', () => {
    const r = classifyFindings(findings, { 'stale-decision-reference': 'frozen' });
    expect(r.gated).toBe(false);
    expect(r.frozen.map((f) => f.code)).toEqual(['stale-decision-reference']);
  });

  it('instantiates registered remediation templates deterministically without inventing missing ones', () => {
    const architecture: GovernanceFinding = {
      code: 'architecture-layer-violation', severity: 'error', source: 'architecture-rules',
      subject: 'src/ui → src/db', message: 'crosses a declared layer boundary',
    };
    const first = classifyFindings([architecture], {}).classified[0]!;
    const second = classifyFindings([architecture], {}).classified[0]!;
    expect(first.remediation).toBe(
      'Layer violation: src/ui → src/db; route through the declared interface layer instead of importing directly.',
    );
    expect(second.remediation).toBe(first.remediation);

    const withoutTemplate = classifyFindings([findings[1]!], {}).classified[0]!;
    expect(withoutTemplate).not.toHaveProperty('remediation');
  });

  it('preserves a source-provided remediation instead of replacing it', () => {
    const finding: GovernanceFinding = {
      code: 'architecture-cycle', severity: 'error', source: 'architecture-rules',
      subject: 'a → b → a', message: 'cycle detected', remediation: 'Split the shared contract into c.',
    };
    expect(classifyFindings([finding], {}).classified[0]?.remediation)
      .toBe('Split the shared contract into c.');
  });

  it('interpolates replacement-like subject text literally', () => {
    const finding: GovernanceFinding = {
      code: 'architecture-orphan', severity: 'warning', source: 'architecture-rules',
      subject: 'src/$&.ts', message: 'orphan detected',
    };
    expect(classifyFindings([finding], {}).classified[0]?.remediation)
      .toContain('src/$&.ts');
  });
});

describe('migration-target-still-used (add-datastore-access-graph)', () => {
  it('is registered advisory, and a policy can make it blocking', () => {
    expect(FINDING_CODE_REGISTRY['migration-target-still-used']).toMatchObject({ defaultClass: 'advisory', source: 'datastore-access' });
    const finding = { code: 'migration-target-still-used', severity: 'warning' as const, source: 'datastore-access', subject: 'invoices.subtotal', message: 'm' };
    expect(classifyFindings([finding], undefined).classified[0].enforcementClass).toBe('advisory');
    expect(classifyFindings([finding], { 'migration-target-still-used': 'blocking' }).classified[0].enforcementClass).toBe('blocking');
  });
});
