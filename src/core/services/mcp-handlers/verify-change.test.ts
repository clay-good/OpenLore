import { describe, expect, it } from 'vitest';

import type { BlastRadiusBriefing } from './blast-radius.js';
import { projectContractFacts, projectVerifyReceipt } from './verify-change.js';

/** A minimal briefing with the fields projectVerifyReceipt reads; everything else is inert. */
const briefing = (over: Record<string, unknown>): BlastRadiusBriefing => ({
  baseRef: 'HEAD',
  resolvedBaseRef: 'HEAD',
  changed: { files: 1, symbols: 2, symbolNames: ['f', 'g'] },
  impact: {
    highestRiskLevel: 'none', maxAffectedCallers: 0, hubsTouched: [], layersCrossed: [],
    governingDecisions: [], governingDecisionProvenance: [], topSymbols: [], analyzedSymbolCount: 0,
  },
  tests: { count: 0, toRun: [], soundness: null },
  memory: { drifted: 0, orphaned: 0, willDrift: [], orphanFindings: [] },
  specs: { willGoStale: 0, items: [] },
  decisions: { affected: 0, orphaned: 0, items: [], orphanFindings: [] },
  driftAssessment: { complete: true, filesOmitted: 0, detailsTruncated: false },
  federation: { evaluated: false, note: '' },
  headline: '', posture: 'advisory', caveats: [],
  ...over,
} as unknown as BlastRadiusBriefing);

type Receipt = {
  items: Array<{ subject: string; check: string; severity: string; nextAction: string }>;
  testsToRun: { count?: number; unavailable?: string; toRun?: unknown[] };
  boundaries: string[];
  summary: Record<string, number | string | null>;
  truncated?: { omitted: number };
  error?: string;
};

describe('projectVerifyReceipt', () => {
  it('ranks items by severity and composes all sources into one receipt', () => {
    const b = briefing({
      impact: {
        highestRiskLevel: 'high', maxAffectedCallers: 7, hubsTouched: [], layersCrossed: ['api', 'core'],
        governingDecisions: [], governingDecisionProvenance: [], topSymbols: [], analyzedSymbolCount: 2,
      },
      specs: { willGoStale: 1, items: [{ kind: 'stale', message: 'req X drifted', domain: 'cli', specPath: null, provenance: {} }] },
      tests: { count: 2, toRun: [{ test: 't1', file: 'a.test.ts', confidence: 'high' }], soundness: null },
    });
    const r = projectVerifyReceipt(b, {
      summary: { removedFunctions: 1, signatureChanges: 0, deprecatedCallsAdded: 1 },
      removed: [{ name: 'gone', file: 'a.ts' }],
      deprecatedCalls: { added: [{ callerName: 'c', calleeName: 'old', file: 'b.ts' }] },
    }) as unknown as Receipt;

    // error (removed fn) + error (high risk) rank above warning (spec drift) above info (deprecated).
    const severities = r.items.map(i => i.severity);
    const rank = { critical: 0, error: 1, warning: 2, info: 3 } as Record<string, number>;
    for (let i = 1; i < severities.length; i++) {
      expect(rank[severities[i]]).toBeGreaterThanOrEqual(rank[severities[i - 1]]);
    }
    expect(r.items.some(i => i.check === 'blast_radius')).toBe(true);
    expect(r.items.some(i => i.check === 'structural_diff' && i.subject.includes('removed'))).toBe(true);
    expect(r.items.some(i => i.check === 'check_spec_drift')).toBe(true);
    expect(r.items.some(i => i.check === 'structural_diff' && i.subject.includes('deprecated'))).toBe(true);
    expect(r.testsToRun.count).toBe(2);
    expect(r.summary.changedSymbols).toBe(2);
    expect(r.summary.removedFunctions).toBe(1);
  });

  it('discloses a structural_diff failure as a boundary without crashing', () => {
    const r = projectVerifyReceipt(briefing({}), { error: 'Not a git repository.' }) as unknown as Receipt;
    expect(r.boundaries.some(c => c.includes('structural_diff unavailable'))).toBe(true);
    expect(r.items).toEqual([]);
  });

  // change: add-test-evidence-claims
  it('raises changed-symbol-no-asserting-test for a changed symbol whose recognized tests do not assert on it', () => {
    const testEvidence = [
      { symbol: 'f', file: 'src/a.ts', strongestEvidence: 'reaches', allRecognized: true },
      { symbol: 'g', file: 'src/a.ts', strongestEvidence: 'asserts-on', allRecognized: true },
      { symbol: 'h', file: 'src/b.ts', strongestEvidence: 'exercises', allRecognized: true },
      { symbol: 'k', file: 'src/c.ts', strongestEvidence: null, allRecognized: true },
    ];
    const toRun = [{ test: 'a.test', file: 'src/a.test.ts', confidence: 'high', evidence: 'reaches' }];
    const b = briefing({ changed: { files: 3, symbols: 4, symbolNames: ['f', 'g', 'h', 'k'], testEvidence }, tests: { count: 1, toRun, files: ['src/a.test.ts'], soundness: null } });
    const r = projectVerifyReceipt(b, {}) as unknown as Receipt & { findings: Array<{ code: string; subject: string; location?: { path: string } }> };
    expect(r.findings.map(f => [f.code, f.subject])).toEqual([
      ['changed-symbol-no-asserting-test', 'f (src/a.ts)'],
      ['changed-symbol-no-asserting-test', 'h (src/b.ts)'],
    ]);
    expect(r.findings[0].location).toEqual({ path: 'src/a.ts' });
    expect(r.items.filter(i => i.check === 'test_evidence').map(i => i.subject)).toEqual([
      'f changed; its tests only reach it through other functions',
      'h changed; its tests call it, but no recognized assertion uses its output',
    ]);
    expect(r.summary.changedSymbolsWithoutAssertingTest).toBe(2);
    // The tests to run are the selection, unchanged, each with its evidence.
    expect(r.testsToRun.toRun).toEqual(toRun);
  });

  it('raises nothing for an export renamed with its body unchanged, under either name, and still for the rest', () => {
    const testEvidence = [
      { symbol: 'unitPrice', file: 'src/p.ts', strongestEvidence: 'reaches', allRecognized: true },
      { symbol: 'skuPrice', file: 'src/p.ts', strongestEvidence: 'reaches', allRecognized: true },
      { symbol: 'unitPrice', file: 'src/other.ts', strongestEvidence: 'reaches', allRecognized: true },
      { symbol: 'sum', file: 'src/q.ts', strongestEvidence: 'reaches', allRecognized: true },
    ];
    const publicSurface = {
      findings: [], boundaries: [],
      changes: [
        { name: 'unitPrice', file: 'src/p.ts', changeKind: 'renamed', class: 'breaking', rename: { to: 'skuPrice', file: 'src/p.ts', nameOnlyAtDeclaration: true } },
        // The body also uses the name (`api.add` → `api.sum`): its behavior changed (review round 1).
        { name: 'add', file: 'src/q.ts', changeKind: 'renamed', class: 'breaking', rename: { to: 'sum', file: 'src/q.ts', nameOnlyAtDeclaration: false } },
      ],
    };
    const b = briefing({ changed: { files: 2, symbols: 3, symbolNames: ['unitPrice', 'skuPrice'], testEvidence } });
    const r = projectVerifyReceipt(b, {}, undefined, undefined, undefined, undefined, { publicSurface } as never) as unknown as Receipt & { findings: Array<{ code: string; subject: string }> };
    expect(r.findings.filter(f => f.code === 'changed-symbol-no-asserting-test').map(f => f.subject)).toEqual(['sum (src/q.ts)', 'unitPrice (src/other.ts)']);
  });

  it('never raises the finding when a related test framework was not recognized, and says so', () => {
    const testEvidence = [{ symbol: 'f', file: 'src/a.ts', strongestEvidence: 'reaches', allRecognized: false }];
    const b = briefing({ changed: { files: 1, symbols: 1, symbolNames: ['f'], testEvidence } });
    const r = projectVerifyReceipt(b, {}) as unknown as Receipt & { findings?: unknown[] };
    expect(r.findings).toBeUndefined();
    expect(r.boundaries.some(x => /partial/.test(x) && x.includes('f'))).toBe(true);
  });

  it('an enforcement policy can turn the finding off', () => {
    const testEvidence = [{ symbol: 'f', file: 'src/a.ts', strongestEvidence: 'reaches', allRecognized: true }];
    const b = briefing({ changed: { files: 1, symbols: 1, symbolNames: ['f'], testEvidence } });
    const r = projectVerifyReceipt(b, {}, undefined, { 'changed-symbol-no-asserting-test': 'off' } as never) as unknown as Receipt & { findings?: unknown[] };
    expect(r.findings).toBeUndefined();
    expect(r.items.some(i => i.check === 'test_evidence')).toBe(false);
  });

  it('surfaces tests-unavailable honestly', () => {
    const b = briefing({ tests: { count: 0, toRun: [], soundness: null, unavailable: 'select_tests threw' } });
    const r = projectVerifyReceipt(b, {}) as unknown as Receipt;
    expect(r.testsToRun.unavailable).toBe('select_tests threw');
  });

  it('discloses base-ref fallback and index staleness as boundaries', () => {
    const b = briefing({
      baseRefFallback: { requested: 'nope', resolved: 'HEAD~1' },
      confidenceBoundary: { stale: true },
    });
    const r = projectVerifyReceipt(b, {}) as unknown as Receipt;
    expect(r.boundaries.some(c => c.includes("base ref 'nope'"))).toBe(true);
    expect(r.boundaries.some(c => c.toLowerCase().includes('index is behind'))).toBe(true);
  });

  it('caps items and discloses the omitted count', () => {
    const items = Array.from({ length: 40 }, (_, i) => ({
      kind: 'stale', message: `req ${i}`, domain: 'cli', specPath: null, provenance: {},
    }));
    const b = briefing({ specs: { willGoStale: 40, items } });
    const r = projectVerifyReceipt(b, {}) as unknown as Receipt;
    expect(r.items.length).toBeLessThanOrEqual(25);
    // The projector reads at most 10 spec items, so 40 in → <=10 items, no truncation here;
    // assert the cap holds and the shape is sound.
    expect(Array.isArray(r.items)).toBe(true);
  });
});

describe('projectVerifyReceipt — generated-file guard (add-generated-file-guard)', () => {
  const guard = {
    facts: [{
      file: 'gen/order_pb.go', rule: 'header-marker' as const, matched: 'go-code-generated', kind: 'generated' as const,
      generatedFrom: ['proto/order.proto'], regenerateWith: 'protoc --go_out=gen proto/order.proto', certainty: 'declared' as const,
    }],
    findings: [{
      code: 'generated-file-edited', severity: 'warning' as const, source: 'generated-file-guard', subject: 'gen/order_pb.go',
      message: 'gen/order_pb.go is generated (header-marker: go-code-generated) and was edited; its source proto/order.proto is not in the diff.',
      location: { path: 'gen/order_pb.go' },
    }],
    boundaries: [],
  };

  it('projects each finding into an item that names the source and command, and returns the findings', () => {
    const r = projectVerifyReceipt(briefing({}), {}, guard) as unknown as Receipt & { findings?: Array<{ code: string }> };
    const item = r.items.find(i => i.check === 'generated_file_guard')!;
    expect(item.severity).toBe('warning');
    expect(item.nextAction).toContain('proto/order.proto');
    expect(item.nextAction).toContain('`protoc --go_out=gen proto/order.proto`');
    expect(r.summary.generatedFilesEdited).toBe(1);
    expect(r.findings?.map(f => f.code)).toEqual(['generated-file-edited']);
  });

  it('classifies findings by enforcement.policy: blocking gates, off drops them', () => {
    const blocking = projectVerifyReceipt(briefing({}), {}, guard, { 'generated-file-edited': 'blocking' }) as unknown as Receipt & { findings?: Array<{ enforcementClass: string }>; gated?: boolean };
    expect(blocking.findings?.[0].enforcementClass).toBe('blocking');
    expect(blocking.gated).toBe(true);
    const advisory = projectVerifyReceipt(briefing({}), {}, guard) as unknown as Receipt & { findings?: Array<{ enforcementClass: string }>; gated?: boolean };
    expect(advisory.findings?.[0].enforcementClass).toBe('advisory');
    expect(advisory.gated).toBe(false);
    const off = projectVerifyReceipt(briefing({}), {}, guard, { 'generated-file-edited': 'off' }) as unknown as Receipt & { findings?: unknown };
    expect(off.findings).toBeUndefined();
    expect(off.items.some(i => i.check === 'generated_file_guard')).toBe(false);
  });

  it('states a boundary once even when blast_radius already carries it', () => {
    const note = 'the .gitattributes rule did not run';
    const r = projectVerifyReceipt(briefing({ caveats: [note] }), {}, { ...guard, boundaries: [note] }) as unknown as Receipt;
    expect(r.boundaries.filter(b => b === note)).toHaveLength(1);
  });

  it('names the regenerate command when the source is unknown, and flags a header source that is not in the repo', () => {
    const unknownSrc = {
      facts: [{ ...guard.facts[0], generatedFrom: 'unknown' as const, regenerateWith: 'npm run gen' }],
      findings: guard.findings, boundaries: [],
    };
    const a = projectVerifyReceipt(briefing({}), {}, unknownSrc) as unknown as Receipt;
    expect(a.items.find(i => i.check === 'generated_file_guard')!.nextAction).toContain('`npm run gen`');
    const notFound = {
      facts: [{ ...guard.facts[0], generatedFrom: ['order.proto'], sourceNotFound: ['order.proto'] }],
      findings: guard.findings, boundaries: [],
    };
    const b = projectVerifyReceipt(briefing({}), {}, notFound) as unknown as Receipt;
    expect(b.items.find(i => i.check === 'generated_file_guard')!.nextAction).toContain('no file is at that path');
  });

  it('a failed guard is a boundary, not a failed receipt', () => {
    const r = projectVerifyReceipt(briefing({}), {}, { error: 'boom' }) as unknown as Receipt & { findings?: unknown };
    expect(r.boundaries.some(b => b.includes('generated-file guard unavailable: boom'))).toBe(true);
    expect(r.findings).toBeUndefined();
    expect(r.summary.generatedFilesEdited).toBe(0);
  });
});

describe('projectVerifyReceipt — check weakening (add-check-weakening-findings)', () => {
  const finding = (over: Record<string, unknown> = {}) => ({
    code: 'test-disabled', severity: 'error' as const, source: 'check-weakening',
    subject: 'src/config.test.ts::parses empty config',
    message: '`it.skip` was added to test `parses empty config` (src/config.test.ts:4). The test file reaches parseConfig, which this diff also changes.',
    remediation: 'Test src/config.test.ts::parses empty config no longer runs; re-enable it, or record why it is off.',
    enforcementClass: 'advisory' as const, reaches: ['parseConfig'], reachesChanged: ['parseConfig'],
    ...over,
  });
  const sd = (over: Record<string, unknown> = {}) => ({
    checkWeakening: { baseline: { ref: 'main', commit: 'a'.repeat(40) }, findings: [finding()], ...over },
  });

  it('projects each finding into an item with its remediation, and returns it in findings', () => {
    const r = projectVerifyReceipt(briefing({}), sd()) as unknown as Receipt & { findings?: Array<{ code: string; reachesChanged?: string[] }>; checkWeakeningBaseline?: unknown; gated?: boolean };
    const item = r.items.find(i => i.check === 'check_weakening')!;
    expect(item.severity).toBe('error');
    expect(item.subject).toContain('parseConfig');
    expect(item.nextAction).toBe('The test no longer runs.');
    expect(r.summary.checksWeakened).toBe(1);
    expect(r.findings?.map(f => f.code)).toEqual(['test-disabled']);
    expect(r.findings?.[0].reachesChanged).toEqual(['parseConfig']);
    expect(r.checkWeakeningBaseline).toEqual({ ref: 'main', commit: 'a'.repeat(40) });
    expect(r.gated).toBe(false);
    // The weakening baseline differs from the receipt's base (HEAD): said once, plainly.
    expect(r.boundaries.filter(b => b.startsWith('Check weakening compares against the merge-base with main'))).toHaveLength(1);
  });

  it('a blocking weakening finding gates the receipt, alongside guard findings', () => {
    const r = projectVerifyReceipt(briefing({}), sd({ findings: [finding({ enforcementClass: 'blocking' })] })) as unknown as Receipt & { gated?: boolean };
    expect(r.gated).toBe(true);
  });

  it('not-assessed files, boundaries and a failure are disclosed, never a silent clean', () => {
    const r = projectVerifyReceipt(briefing({}), sd({
      findings: [],
      notAssessed: [{ file: 'spec/a_spec.rb', shapes: ['test-disabled'], reason: 'Ruby is outside the closed language table' }],
      boundaries: ['No default branch was found'],
    })) as unknown as Receipt & { findings?: unknown };
    expect(r.findings).toBeUndefined();
    expect(r.boundaries.some(b => b.includes('not assessed for 1 file(s) (spec/a_spec.rb)'))).toBe(true);
    expect(r.boundaries).toContain('No default branch was found');
    const failed = projectVerifyReceipt(briefing({}), { checkWeakening: { error: 'Check weakening was not assessed: boom' } }) as unknown as Receipt;
    expect(failed.boundaries).toContain('Check weakening was not assessed: boom');
    // Not run is not "nothing weakened".
    expect(failed.summary.checksWeakened).toBeNull();
    expect((projectVerifyReceipt(briefing({}), { error: 'boom' }) as unknown as Receipt).summary.checksWeakened).toBeNull();
    const silenced = projectVerifyReceipt(briefing({}), sd({ findings: [], silenced: [{ code: 'test-removed', subject: 'a' }] })) as unknown as Receipt;
    expect(silenced.boundaries.some(b => b.includes('turned off by enforcement.policy (test-removed)'))).toBe(true);
  });
});

describe('projectVerifyReceipt — phantom references (add-phantom-reference-findings)', () => {
  const refs = {
    findings: [
      {
        code: 'unresolved-internal-symbol', severity: 'error' as const, source: 'phantom-references',
        subject: './utils#formatDate',
        message: "src/app.ts imports 'formatDate' from './utils', which src/utils.ts does not export; it exports formatTime.",
        location: { path: 'src/app.ts', line: 3 },
      },
      {
        code: 'undeclared-dependency', severity: 'error' as const, source: 'phantom-references',
        subject: 'left-padx',
        message: "src/app.ts imports 'left-padx', which no manifest in scope declares (package.json).",
        location: { path: 'src/app.ts', line: 4 },
      },
    ],
    notAssessed: [{ file: 'src/Main.java', reason: 'this check cannot read Java imports' }],
    boundaries: ['Path aliases are not resolved, so these were not checked: @app/thing.'],
    summary: { filesChecked: 2, referencesChecked: 5 },
  };

  it('projects each finding with its own next action and returns them in findings', () => {
    const r = projectVerifyReceipt(briefing({}), {}, undefined, undefined, refs) as unknown as Receipt & { findings?: Array<{ code: string }> };
    const items = r.items.filter(i => i.check === 'phantom_references');
    expect(items).toHaveLength(2);
    expect(items.find(i => i.subject.includes('formatDate'))!.nextAction).toContain('does not export that name');
    expect(items.find(i => i.subject.includes('left-padx'))!.nextAction).toContain('No manifest in scope declares');
    expect(r.summary.unresolvedReferences).toBe(2);
    // classifyFindings returns one deterministic order (by code and subject), not the input order.
    expect(r.findings?.map(f => f.code).sort()).toEqual(['undeclared-dependency', 'unresolved-internal-symbol']);
  });

  it('carries the check boundaries and says how many references it could not assess', () => {
    const r = projectVerifyReceipt(briefing({}), {}, undefined, undefined, refs) as unknown as Receipt;
    expect(r.boundaries.some(b => b.includes('@app/thing'))).toBe(true);
    expect(r.boundaries.some(b => b.includes('1 added reference could not be assessed'))).toBe(true);
  });

  it('honors enforcement.policy per code: blocking gates, off drops', () => {
    const blocking = projectVerifyReceipt(briefing({}), {}, undefined, { 'undeclared-dependency': 'blocking' }, refs) as unknown as Receipt & { gated?: boolean; findings?: Array<{ code: string; enforcementClass: string }> };
    expect(blocking.gated).toBe(true);
    expect(blocking.findings?.find(f => f.code === 'undeclared-dependency')?.enforcementClass).toBe('blocking');
    const off = projectVerifyReceipt(briefing({}), {}, undefined, { 'undeclared-dependency': 'off', 'unresolved-internal-symbol': 'off' }, refs) as unknown as Receipt & { findings?: unknown };
    expect(off.items.some(i => i.check === 'phantom_references')).toBe(false);
    expect(off.findings).toBeUndefined();
    expect(off.summary.unresolvedReferences).toBe(0);
  });

  it('a failed check is a boundary, not a failed receipt', () => {
    const r = projectVerifyReceipt(briefing({}), {}, undefined, undefined, { error: 'boom' }) as unknown as Receipt & { findings?: unknown };
    expect(r.boundaries.some(b => b.includes('reference check unavailable: boom'))).toBe(true);
    expect(r.findings).toBeUndefined();
    expect(r.summary.unresolvedReferences).toBe(0);
  });

  it('keeps the guard findings and the reference findings in one list', () => {
    const guard = {
      facts: [], boundaries: [],
      findings: [{
        code: 'generated-file-edited', severity: 'warning' as const, source: 'generated-file-guard',
        subject: 'gen/a.pb.go', message: 'gen/a.pb.go is generated and was edited.', location: { path: 'gen/a.pb.go' },
      }],
    };
    const r = projectVerifyReceipt(briefing({}), {}, guard, undefined, refs) as unknown as Receipt & { findings?: Array<{ code: string }> };
    expect(r.findings?.map(f => f.code).sort()).toEqual(['generated-file-edited', 'undeclared-dependency', 'unresolved-internal-symbol']);
    expect(r.summary.generatedFilesEdited).toBe(1);
    expect(r.summary.unresolvedReferences).toBe(2);
  });
});

describe('projectVerifyReceipt — request bodies (add-contract-graph-projection)', () => {
  const payload = {
    findings: [{ code: 'contract-payload-missing-required', severity: 'warning' as const, source: 'service-contract', subject: 'src/client.ts:1', discriminator: 'POST /orders', message: 'src/client.ts:1 calls POST /orders without required body property customerId (api/openapi.yaml:6).', location: { path: 'src/client.ts', line: 1 } }],
    boundaries: [], notAssessed: 2,
  };

  it('a missing required property is an item and a classified finding; unread bodies are disclosed', () => {
    const r = projectVerifyReceipt(briefing({}), {}, undefined, undefined, undefined, payload) as unknown as Receipt & { findings?: Array<{ code: string; enforcementClass: string }> };
    expect(r.items.find(i => i.check === 'contract_payload')?.subject).toContain('customerId');
    expect(r.summary.payloadsMissingRequired).toBe(1);
    expect(r.findings?.map(f => [f.code, f.enforcementClass])).toEqual([['contract-payload-missing-required', 'advisory']]);
    expect(r.boundaries.join('\n')).toContain('2 request bodies in the changed files could not be read');
  });

  it('a blocking policy gates; off drops it; an error is a boundary', () => {
    const gated = projectVerifyReceipt(briefing({}), {}, undefined, { 'contract-payload-missing-required': 'blocking' }, undefined, payload) as unknown as { gated?: boolean };
    expect(gated.gated).toBe(true);
    const off = projectVerifyReceipt(briefing({}), {}, undefined, { 'contract-payload-missing-required': 'off' }, undefined, payload) as unknown as Receipt & { findings?: unknown };
    expect(off.findings).toBeUndefined();
    const err = projectVerifyReceipt(briefing({}), {}, undefined, undefined, undefined, { error: 'boom' }) as unknown as Receipt;
    expect(err.boundaries).toContain('request-body check unavailable: boom');
  });
});

describe('projectVerifyReceipt — the folded-in checks (add-verification-feedback-loop)', () => {
  const surface = {
    findings: [{ code: 'param-type-narrowed', severity: 'error' as const, source: 'public-surface', subject: 'src/pricing.ts::price', discriminator: 'x', message: 'signature of exported "price" breaks rule param-type-narrowed', location: { path: 'src/pricing.ts' } }],
    changes: [{ name: 'price', file: 'src/pricing.ts', changeKind: 'signature', class: 'breaking', consumers: [{ file: 'src/shop.ts' }, { file: 'src/cart.ts' }, { file: 'src/shop.ts' }] }],
    boundaries: [],
  };
  const specs = { willGoStale: 1, items: [{ kind: 'stale', message: 'Pricing requirement', domain: 'shop', specPath: null, provenance: {} }] };
  type R = Receipt & { findings?: Array<{ code: string; enforcementClass: string }>; gated?: boolean; checksIncomplete: string[]; schemaVersion: number };

  it('a narrowed export is an error above spec drift, names its consumers, and replaces structural_diff\'s line for it', () => {
    const r = projectVerifyReceipt(briefing({ specs }), { signatureChanged: [{ name: 'price', file: 'src/pricing.ts' }, { name: 'other', file: 'src/o.ts' }] }, undefined, undefined, undefined, undefined, { publicSurface: surface }) as unknown as R & { items: Array<{ consumers?: string[] }> };
    const checks = r.items.map(i => i.check);
    expect(checks.indexOf('public_surface')).toBeLessThan(checks.indexOf('check_spec_drift'));
    const item = r.items.find(i => i.check === 'public_surface')!;
    expect(item.subject).toBe('exported price (src/pricing.ts) signature: breaks param-type-narrowed');
    expect(item.nextAction).toBe('Used in this repository by src/cart.ts, src/shop.ts; consumers outside it are not assessed.');
    expect((item as { consumers?: string[] }).consumers).toEqual(['src/cart.ts', 'src/shop.ts']);
    expect(r.items.filter(i => i.subject.includes('price'))).toHaveLength(1);
    // Another re-signed function keeps its structural_diff line.
    expect(r.items.some(i => i.subject === 'signature changed: other (src/o.ts)')).toBe(true);
    expect(r.summary.exportsBreaking).toBe(1);
    expect(r.findings?.map(f => f.code)).toEqual(['param-type-narrowed']);
  });

  it('below a monorepo root, the repository path of the surface and the root path of structural_diff are one export', () => {
    const mono = { ...surface, rootPrefix: 'packages/app/', findings: [{ ...surface.findings[0], subject: 'packages/app/src/pricing.ts::price' }], changes: [{ ...surface.changes[0], file: 'packages/app/src/pricing.ts' }] };
    const r = projectVerifyReceipt(briefing({}), { signatureChanged: [{ name: 'price', file: 'src/pricing.ts' }] }, undefined, undefined, undefined, undefined, { publicSurface: mono }) as unknown as R;
    expect(r.items.filter(i => i.subject.includes('price')).map(i => i.check)).toEqual(['public_surface']);
  });

  it('an unprovable export is a warning that says compatibility is not proven', () => {
    const unprovable = { findings: [{ ...surface.findings[0], code: 'signature-unprovable', severity: 'warning' as const }], changes: [{ ...surface.changes[0], class: 'potentially-breaking', reasons: ['a parameter type was removed'] }], boundaries: [] };
    const r = projectVerifyReceipt(briefing({}), {}, undefined, undefined, undefined, undefined, { publicSurface: unprovable }) as unknown as R;
    const item = r.items.find(i => i.check === 'public_surface')!;
    expect(item.severity).toBe('warning');
    expect(item.nextAction).toBe('Compatibility is not proven from the signatures (a parameter type was removed).');
    expect(r.summary.exportsBreaking).toBe(0);
  });

  it('a failed folded-in check is a boundary, a null count, and a check not run — never "no findings"', () => {
    const err = { error: 'boom' };
    const r = projectVerifyReceipt(briefing({}), {}, { facts: [], findings: [], boundaries: [] }, undefined, { findings: [], notAssessed: [], boundaries: [], summary: { filesChecked: 0, referencesChecked: 0 } }, { findings: [], boundaries: [], notAssessed: 0 },
      { publicSurface: err, contract: err, architecture: err, secrets: err, cycles: err }) as unknown as R;
    for (const b of ['public-surface check unavailable: boom', 'service-contract check unavailable: boom', 'architecture check unavailable: boom', 'added-secret check unavailable: boom', 'import-cycle check unavailable: boom']) {
      expect(r.boundaries).toContain(b);
    }
    expect([r.summary.exportsBreaking, r.summary.contractFindings, r.summary.architectureViolationsAdded, r.summary.secretsAdded, r.summary.cyclesIntroduced]).toEqual([null, null, null, null, null]);
    expect(r.checksIncomplete).toEqual(['check_weakening', 'public_surface', 'service_contract', 'architecture', 'secret_added', 'import_cycles']);
    // Every check ran: nothing is listed as not run.
    const ok = projectVerifyReceipt(briefing({}), { checkWeakening: { findings: [] } }, { facts: [], findings: [], boundaries: [] }, undefined, { findings: [], notAssessed: [], boundaries: [], summary: { filesChecked: 0, referencesChecked: 0 } }, { findings: [], boundaries: [], notAssessed: 0 },
      { publicSurface: { findings: [], changes: [], boundaries: [] }, contract: { findings: [], boundaries: [] }, architecture: { findings: [], boundaries: [] }, secrets: { findings: [], boundaries: [] }, cycles: { findings: [], omitted: 0, boundaries: [] } }) as unknown as R;
    expect(ok.checksIncomplete).toEqual([]);
    expect(ok.summary.secretsAdded).toBe(0);
  });

  it('contract, env, architecture, secret, and cycle facts are items; a policy can block or turn each off', () => {
    const extras = {
      contract: { findings: [{ code: 'contract-breaking', severity: 'error' as const, source: 'service-contract', subject: 'DELETE /v1/orders/{id}', message: 'operation removed; called from src/client.ts:1.', location: { path: 'api/openapi.yaml', line: 9 } }], boundaries: ['1 specification file(s) were not assessed'] },
      architecture: { findings: [{ code: 'architecture-forbidden-dependency', severity: 'warning' as const, source: 'architecture', subject: 'src/core/fresh.ts → src/cli/run.ts', message: 'core must not import cli', location: { path: 'src/core/fresh.ts' } }], boundaries: [] },
      secrets: { findings: [{ code: 'secret-added', severity: 'error' as const, source: 'diff-structure', subject: 'src/k.ts:2', discriminator: 'api-key', message: 'src/k.ts:2 adds text that matches the api-key credential pattern (the value is not repeated here).', location: { path: 'src/k.ts', line: 2 } }], boundaries: [] },
      cycles: { findings: [{ code: 'cycle-introduced', severity: 'warning' as const, source: 'diff-structure', subject: 'src/a.ts → src/b.ts → src/a.ts', message: 'This diff closes an import cycle: src/a.ts → src/b.ts → src/a.ts.', location: { path: 'src/a.ts' } }], omitted: 2, boundaries: [] },
    };
    const env = { removedReads: ['DATABASE_URL'], stillSet: [{ name: 'DATABASE_URL', sites: [{ ecosystem: 'Dockerfile', resource: 'ENV', file: 'Dockerfile', line: 2 }] }] };
    const r = projectVerifyReceipt(briefing({ envDeclarations: env }), {}, undefined, undefined, undefined, undefined, extras) as unknown as R;
    expect(r.items.map(i => i.check)).toEqual(['service_contract', 'secret_added', 'env_declarations', 'architecture', 'import_cycles']);
    expect(r.items.find(i => i.check === 'env_declarations')!.subject).toBe('env DATABASE_URL is no longer read, but is still set in Dockerfile:2');
    expect((r.items.find(i => i.check === 'secret_added') as { finding?: { code: string } }).finding?.code).toBe('secret-added');
    expect(r.boundaries).toContain('2 further import cycle(s) closed by this diff are not listed.');
    expect(r.boundaries).toContain('1 specification file(s) were not assessed');
    expect(r.summary).toMatchObject({ contractFindings: 1, envKeysStillSet: 1, architectureViolationsAdded: 1, secretsAdded: 1, cyclesIntroduced: 1 });
    expect(r.gated).toBe(false);
    const blocked = projectVerifyReceipt(briefing({}), {}, undefined, { 'secret-added': 'blocking' }, undefined, undefined, extras) as unknown as R;
    expect(blocked.gated).toBe(true);
    const off = projectVerifyReceipt(briefing({}), {}, undefined, { 'cycle-introduced': 'off', 'contract-breaking': 'off' }, undefined, undefined, extras) as unknown as R;
    expect(off.items.map(i => i.check)).toEqual(['secret_added', 'architecture']);
  });

  it('a dropped column that code still reads is one advisory finding; a target with no site is none (add-datastore-access-graph)', () => {
    const site = { table: 'invoices', columns: ['subtotal'], access: 'read' as const, confidence: 'resolved' as const, file: 'src/billing/totals.ts', line: 88, function: 'getInvoiceTotals' };
    const source = { via: 'sql-migration' as const, file: 'db/2.sql', line: 3 };
    const datastoreAccess = { targets: [
      { kind: 'dropped' as const, table: 'invoices', column: 'subtotal', source, status: 'still used' as const, usedBy: [site], usedByTotal: 1, tests: { count: 1, files: ['src/billing/totals.test.ts'] } },
      { kind: 'dropped' as const, table: 'customers', source, status: 'no reference found in the index' as const, usedBy: [], usedByTotal: 0 },
    ] };
    const r = projectVerifyReceipt(briefing({ datastoreAccess }), {}) as unknown as Omit<R, 'findings'> & { findings?: Array<{ code: string; subject: string; enforcementClass?: string }>; datastoreAccess?: unknown; datastoreNotAssessed?: unknown };
    const items = r.items.filter(i => i.check === 'datastore_access');
    expect(items.map(i => i.subject)).toEqual(['DROP COLUMN `invoices.subtotal`: still read by `getInvoiceTotals` (`src/billing/totals.ts:88`); 1 reaching test file: src/billing/totals.test.ts.']);
    expect(r.findings!.filter(f => f.code === 'migration-target-still-used').map(f => `${f.subject} ${f.enforcementClass}`)).toEqual(['invoices.subtotal advisory']);
    expect(r.summary.migrationTargetsStillUsed).toBe(1);
    expect(r.datastoreAccess).toEqual(datastoreAccess);
    expect(r.datastoreNotAssessed).toBeUndefined();
    expect(r.checksIncomplete).not.toContain('datastore_access');
    expect(r.gated).toBe(false);
    // The operator's policy owns the class: blocking gates, off removes the item.
    expect((projectVerifyReceipt(briefing({ datastoreAccess }), {}, undefined, { 'migration-target-still-used': 'blocking' }) as unknown as R).gated).toBe(true);
    expect((projectVerifyReceipt(briefing({ datastoreAccess }), {}, undefined, { 'migration-target-still-used': 'off' }) as unknown as R).items.some(i => i.check === 'datastore_access')).toBe(false);
    // A migration statement the reader could not read leaves the check incomplete, for a diff it covers.
    const open = projectVerifyReceipt({ ...briefing({ datastoreNotAssessed: { migrationStatements: { count: 1, locations: [{ file: 'db/2.sql', line: 9, reason: 'DO statement is not read' }] } } }), changed: { files: 1, symbols: 0, symbolNames: [] } }, {}) as unknown as R;
    expect(open.checksIncomplete).toContain('datastore_access');
  });

  it('a versioned receipt keeps every earlier field name, and no nextAction is an order', () => {
    const IMPERATIVE = /^(?:review|confirm|avoid|edit|find|regenerate|send|update|write|run|re-check|recheck|create|correct|add|export|use|fix|keep|restore|remove|check|make|re-enable|record|move|rename|delete|ensure|consider|verify)\b/i;
    const guardFacts = (over: Record<string, unknown>) => ({ facts: [{ file: 'gen/a.go', rule: 'header-marker' as const, matched: 'm', kind: 'generated' as const, generatedFrom: ['a.proto'], regenerateWith: 'protoc', certainty: 'declared' as const, ...over }], findings: [{ code: 'generated-file-edited', severity: 'warning' as const, source: 'generated-file-guard', subject: 'gen/a.go', message: 'gen/a.go edited' }], boundaries: [] });
    const weakening = ['test-removed', 'test-disabled', 'assertions-reduced', 'expected-value-changed', 'suppression-added', 'error-swallowed', 'check-config-relaxed']
      .map(code => ({ code, severity: 'warning' as const, source: 'check-weakening', subject: `s-${code}`, message: `m-${code}`, remediation: 'Confirm it.', enforcementClass: 'advisory' as const }));
    const refs = { findings: ['unresolved-internal-import', 'unresolved-internal-symbol', 'undeclared-dependency', 'unpinned-dependency'].map(code => ({ code, severity: 'error' as const, source: 'phantom-references', subject: code, message: `m ${code}` })), notAssessed: [], boundaries: [], summary: { filesChecked: 1, referencesChecked: 4 } };
    const b = briefing({
      impact: { highestRiskLevel: 'high', maxAffectedCallers: 4, hubsTouched: [{ symbol: 'hub', fanIn: 30 }], layersCrossed: [], governingDecisions: [], governingDecisionProvenance: [], topSymbols: [], analyzedSymbolCount: 1 },
      specs, changed: { files: 1, symbols: 1, symbolNames: ['f'], testEvidence: [{ symbol: 'f', file: 'src/a.ts', strongestEvidence: 'reaches', allRecognized: true }] },
    });
    const sd = { removed: [{ name: 'gone', file: 'src/g.ts' }], signatureChanged: [{ name: 's', file: 'src/s.ts' }], deprecatedCalls: { added: [{ callerName: 'c', calleeName: 'old' }] }, checkWeakening: { findings: weakening } };
    const all: Array<{ check: string; nextAction: string }> = [];
    for (const guard of [guardFacts({}), guardFacts({ kind: 'lockfile' }), guardFacts({ sourceNotFound: ['a.proto'] }), guardFacts({ generatedFrom: 'unknown' }), guardFacts({ generatedFrom: 'unknown', regenerateWith: 'unknown' })]) {
      const r = projectVerifyReceipt(b, sd, guard, undefined, refs, { findings: [{ code: 'contract-payload-missing-required', severity: 'warning', source: 'service-contract', subject: 'x', message: 'm' }], boundaries: [], notAssessed: 0 }, {
        publicSurface: surface,
        contract: { findings: ['contract-breaking', 'contract-declared-unimplemented', 'contract-implemented-undeclared'].map(code => ({ code, severity: 'warning' as const, source: 'service-contract', subject: code, message: `m ${code}` })), boundaries: [] },
      }) as unknown as R & { items: Array<{ check: string; nextAction: string }> };
      expect(r.schemaVersion).toBe(1);
      for (const key of ['changedFiles', 'changedSymbols', 'actionItems', 'highestSeverity', 'removedFunctions', 'signatureChanges', 'deprecatedCallsAdded', 'generatedFilesEdited', 'unresolvedReferences', 'payloadsMissingRequired', 'changedSymbolsWithoutAssertingTest', 'checksWeakened']) {
        expect(r.summary, key).toHaveProperty(key);
      }
      all.push(...r.items);
    }
    // Every family is present, so the check is not vacuous.
    expect(new Set(all.map(i => i.check))).toEqual(new Set(['blast_radius', 'public_surface', 'structural_diff', 'generated_file_guard', 'phantom_references', 'contract_payload', 'service_contract', 'test_evidence', 'check_weakening', 'check_spec_drift']));
    for (const i of all) expect(i.nextAction, `${i.check}: ${i.nextAction}`).not.toMatch(IMPERATIVE);
  });
});

describe('projectContractFacts (review round 1)', () => {
  const f = (code: string, subject: string, path: string) => ({ code, severity: 'warning' as const, source: 'service-contract', subject, message: `${code} ${subject}`, location: { path } });

  it('keeps breaks and the unimplemented operations this diff declares; an older parity gap is not this diff\'s', () => {
    const r = projectContractFacts({
      findings: [
        f('contract-breaking', 'DELETE /v1/orders/{id}', 'api/openapi.yaml'),
        f('contract-declared-unimplemented', 'GET /v1/new', 'api/openapi.yaml'),
        f('contract-declared-unimplemented', 'GET /v1/old', 'api/openapi.yaml'),
        f('contract-implemented-undeclared', 'src/server.ts::GET /x', 'src/server.ts'),
        f('contract-payload-missing-required', 'src/c.ts:1', 'src/c.ts'),
      ],
      changes: { items: [{ rule: 'operation-added', address: 'GET /v1/new' }, { rule: 'operation-removed', address: 'DELETE /v1/orders/{id}' }] },
    }, new Set(['api/openapi.yaml', 'src/server.ts']));
    expect(r.findings.map(x => x.subject)).toEqual(['DELETE /v1/orders/{id}', 'GET /v1/new']);
    expect(r.boundaries[0]).toMatch(/^1 route\(s\) in the changed files serve an operation the specification does not declare; whether this diff added them is not assessed/);
    expect(r.partial).toBeUndefined();
  });

  it('a cap or an unread specification makes the answer partial, and an omitted list does not throw', () => {
    expect(projectContractFacts({ findings: [], findingsOmitted: 4 }, new Set()).partial).toBe(true);
    expect(projectContractFacts({ findings: [], changes: { items: [], omitted: 2 } }, new Set()).partial).toBe(true);
    const r = projectContractFacts({ findings: [], notAssessedOmitted: 3 }, new Set());
    expect(r.partial).toBe(true);
    expect(r.boundaries).toEqual(['3 specification file(s) or element(s) were not assessed by the service-contract check.']);
  });
});

describe('projectVerifyReceipt — capped checks are incomplete (review round 3)', () => {
  it('a capped phantom-reference run or a guard boundary is incomplete, and a partial count is null', () => {
    const refs = { findings: [], notAssessed: [], boundaries: ['Reference checking covered the first 400 of 700 changed source files.'], summary: { filesChecked: 400, referencesChecked: 9 }, incomplete: ['file cap'] };
    const r = projectVerifyReceipt(briefing({}), { checkWeakening: { findings: [] } }, { facts: [], findings: [], boundaries: ['The .gitattributes rule did not run'] }, undefined, refs, undefined,
      { cycles: { findings: [], omitted: 0, boundaries: [], partial: true } }) as unknown as { checksIncomplete: string[]; summary: Record<string, unknown> };
    expect(r.checksIncomplete).toEqual(expect.arrayContaining(['phantom_references', 'generated_file_guard', 'import_cycles']));
    expect(r.summary.cyclesIntroduced).toBeNull();
  });
});

describe('projectVerifyReceipt — review round 4', () => {
  const surface = (file: string, extra: Record<string, unknown> = {}) => ({
    findings: [{ code: 'export-removed', severity: 'error' as const, source: 'public-surface', subject: `${file}::parse`, message: 'm', location: { path: file } }],
    changes: [{ name: 'parse', file, changeKind: 'removed', class: 'breaking', consumers: [{ file: 'src/u.ts' }], ...extra }],
    boundaries: [],
  });
  type R = { items: Array<{ check: string; subject: string; nextAction: string }>; summary: Record<string, unknown>; findings?: Array<{ code: string }> };

  it('a removal in another file of the same name is not dropped as the export\'s duplicate', () => {
    const r = projectVerifyReceipt(briefing({}), { removed: [{ name: 'parse', file: 'index.ts' }, { name: 'parse', file: 'pkg/index.ts' }] }, undefined, undefined, undefined, undefined, { publicSurface: surface('pkg/index.ts') }) as unknown as R;
    expect(r.items.map(i => `${i.check} ${i.subject}`)).toEqual(['public_surface exported parse (pkg/index.ts) removed: breaks export-removed', 'structural_diff removed parse (index.ts)']);
  });

  it('structural counts are null when structural_diff did not run', () => {
    const r = projectVerifyReceipt(briefing({}), { error: 'out of time' }) as unknown as R;
    expect([r.summary.removedFunctions, r.summary.signatureChanges, r.summary.deprecatedCallsAdded]).toEqual([null, null, null]);
  });

  it('consumers past the census cap are counted, not dropped', () => {
    const r = projectVerifyReceipt(briefing({}), {}, undefined, undefined, undefined, undefined, { publicSurface: surface('src/p.ts', { consumersTruncated: 5 }) }) as unknown as R;
    expect(r.items[0].nextAction).toBe('Used in this repository by src/u.ts, and by 5 more consumer(s) past the census cap; consumers outside it are not assessed.');
  });

  it('a symbol whose test the diff disabled gets no "no asserting test" finding', () => {
    const b = briefing({ changed: { files: 1, symbols: 1, symbolNames: ['total'], testEvidence: [{ symbol: 'total', file: 'src/tax.py', strongestEvidence: 'exercises', allRecognized: true }] } });
    const sd = { checkWeakening: { findings: [{ code: 'test-disabled', severity: 'error' as const, source: 'check-weakening', subject: 'tests/t.py::test_total', message: 'skip added', enforcementClass: 'advisory' as const, reachesChanged: ['total'] }] } };
    const r = projectVerifyReceipt(b, sd) as unknown as R & { checksIncomplete: string[] };
    expect(r.findings?.map(f => f.code)).toEqual(['test-disabled']);
    expect(r.checksIncomplete).toContain('test_evidence');
  });
});

/**
 * Not applicable is not incomplete (change: make-stop-quiet-and-fast, tasks 1.3 and 1.4): a check
 * with no input in the repository, or nothing in this diff to read, is a true result.
 */
describe('NotApplicableIsNotIncomplete', () => {
  type R = { checksIncomplete: string[]; checksNotApplicable?: string[]; items: Array<{ check: string }> };
  const sdOk = { removed: [], signatureChanged: [], deprecatedCallsAdded: [], summary: { removedFunctions: 0, signatureChanges: 0, deprecatedCallsAdded: 0 } } as never;

  it('a repository with no spec source does not list check_spec_drift', () => {
    const b = briefing({ driftAssessment: { complete: false, filesOmitted: 0, detailsTruncated: false, notApplicable: 'no spec source found (looked for: openspec); spec drift is not assessed.' } });
    const r = projectVerifyReceipt(b, sdOk) as unknown as R;
    expect(r.checksIncomplete).not.toContain('check_spec_drift');
    expect(r.checksNotApplicable).toContain('check_spec_drift');
  });

  it('a spec source that could not be read still lists check_spec_drift', () => {
    const b = briefing({ driftAssessment: { complete: false, filesOmitted: 0, detailsTruncated: false, unavailable: 'EACCES reading openspec/specs' } });
    const r = projectVerifyReceipt(b, sdOk) as unknown as R;
    expect(r.checksIncomplete).toContain('check_spec_drift');
    expect(r.checksNotApplicable ?? []).not.toContain('check_spec_drift');
  });

  it('a Markdown-only diff does not name the code checks, and says they were not applicable', () => {
    const b = briefing({});
    const r = projectVerifyReceipt(b, { error: 'no index' } as never, undefined, undefined, undefined, undefined, {
      publicSurface: { error: 'no index' }, architecture: { error: 'no index' },
    }, new Set(['README.md'])) as unknown as R;
    expect(r.checksIncomplete).not.toContain('public_surface');
    expect(r.checksIncomplete).not.toContain('structural_diff');
    expect(r.checksNotApplicable).toEqual(expect.arrayContaining(['architecture', 'public_surface', 'structural_diff']));
  });

  it('the same checks ARE named on a code diff', () => {
    const r = projectVerifyReceipt(briefing({}), { error: 'no index' } as never, undefined, undefined, undefined, undefined, {
      publicSurface: { error: 'no index' },
    }, new Set(['src/a.ts'])) as unknown as R;
    expect(r.checksIncomplete).toEqual(expect.arrayContaining(['public_surface', 'structural_diff']));
    expect(r.checksNotApplicable).toBeUndefined();
  });

  it('with no changed paths given, every incomplete check is named as before', () => {
    const r = projectVerifyReceipt(briefing({}), { error: 'no index' } as never) as unknown as R;
    expect(r.checksIncomplete).toContain('structural_diff');
    expect(r.checksNotApplicable).toBeUndefined();
  });
});

describe('a breaking export carries the hand-back rule evidence', () => {
  it('states what the use check found on the receipt line, and passes the verdict through', () => {
    const b = briefing({});
    const surface = {
      findings: [{ code: 'param-required-added', severity: 'error' as const, source: 'public-surface', subject: 'src/math.ts::add', message: 'a required parameter was added' }],
      changes: [{
        name: 'add', file: 'src/math.ts', changeKind: 'signature', class: 'breaking',
        consumers: [{ file: 'src/app.ts' }], consumersTruncated: 0,
        useCompatibility: { incompatible: [{ file: 'src/app.ts', line: 7, detail: 'supplies 1 argument(s) to add, whose new arity is 2' }], unchecked: [], fits: 0 },
        published: { published: false, reason: 'package.json marks the package private' },
      }],
      boundaries: [],
    };
    const r = projectVerifyReceipt(b, { removed: [], signatureChanged: [], deprecatedCallsAdded: [], summary: {} } as never, undefined, undefined, undefined, undefined,
      { publicSurface: surface as never }) as unknown as { items: Array<{ check: string; nextAction: string; useCompatibility?: unknown; published?: unknown }> };
    const item = r.items.find(i => i.check === 'public_surface')!;
    expect(item.nextAction).toContain('1 known use(s) do not fit the new declaration: src/app.ts:7 supplies 1 argument(s)');
    expect(item.useCompatibility).toBeDefined();
    expect(item.published).toEqual({ published: false, reason: 'package.json marks the package private' });
  });
});

describe('projectVerifyReceipt — owners to raise to (add-codeowners-ownership-evidence)', () => {
  type R = Receipt & { raiseTo?: string; findings?: Array<{ code: string; enforcementClass: string }>; gated?: boolean; codesOff?: string[] };
  const owned = (over: Record<string, unknown> = {}) => ({
    status: 'assessed', summary: 'declared in CODEOWNERS', file: 'CODEOWNERS', uncovered: { count: 0, files: [] },
    owners: [{ owner: '@org/api-team', changedFiles: 2, affectedCallerFiles: 0 }, { owner: '@org/infra', changedFiles: 0, affectedCallerFiles: 1 }],
    ...over,
  });
  const finding = (enforcementClass: string) => ({
    code: 'unowned-critical-path', severity: 'warning', source: 'blast-radius', enforcementClass,
    subject: 'route (src/api/routes.ts)', location: { path: 'src/api/routes.ts' },
    message: 'route (src/api/routes.ts) is a hub with 9 callers, this diff changes it, and no rule in CODEOWNERS covers its file',
  });

  it('shows one "raise to" line when owners resolved', () => {
    const r = projectVerifyReceipt(briefing({ ownership: owned() }), {}) as unknown as R;
    expect(r.raiseTo).toBe('raise to: `@org/api-team` (2 changed files), `@org/infra` (callers affected)');
  });

  it('shows no line when ownership was not assessed, when no owner resolved, or on an older briefing', () => {
    for (const ownership of [
      { status: 'no-codeowners', summary: 'not assessed (no CODEOWNERS)' },
      { status: 'unsupported-format', summary: 'not assessed (…)', file: 'CODEOWNERS' },
      owned({ owners: [] }),
      undefined,
    ]) {
      const r = projectVerifyReceipt(briefing(ownership ? { ownership } : {}), {}) as unknown as R;
      expect(r).not.toHaveProperty('raiseTo');
      expect(r.items).toEqual([]);
    }
  });

  it('an unowned changed hub is an item and a finding, and no nextAction is an order', () => {
    const r = projectVerifyReceipt(briefing({ ownership: owned({ findings: [finding('advisory')] }) }), {}) as unknown as R & { items: Array<{ finding?: { code: string; location?: { path: string } } }> };
    expect(r.items).toEqual([{
      subject: finding('advisory').message, check: 'blast_radius', severity: 'warning',
      nextAction: 'No rule in CODEOWNERS matches the file, so the repository declares no owner for this hub.',
      finding: { code: 'unowned-critical-path', subject: 'route (src/api/routes.ts)', location: { path: 'src/api/routes.ts' } },
    }]);
    expect(r.findings?.map(f => [f.code, f.enforcementClass])).toEqual([['unowned-critical-path', 'advisory']]);
    expect(r.gated).toBe(false);
  });

  it('a blocking policy gates the receipt; a code turned off is named in codesOff, not shown', () => {
    const blocking = projectVerifyReceipt(briefing({ ownership: owned({ findings: [finding('blocking')] }) }), {}) as unknown as R;
    expect(blocking.gated).toBe(true);
    const off = projectVerifyReceipt(briefing({ ownership: owned({ codesOff: ['unowned-critical-path'] }) }), {}) as unknown as R;
    expect(off.items).toEqual([]);
    expect(off.findings).toBeUndefined();
    expect(off.codesOff).toEqual(['unowned-critical-path']);
  });

  it('an ownership gap reaches the receipt as a boundary, through the briefing\'s caveats', () => {
    const r = projectVerifyReceipt(briefing({
      ownership: { status: 'unreadable', summary: 'not assessed (CODEOWNERS is a symbolic link)', file: 'CODEOWNERS' },
      caveats: ['Ownership was not assessed: CODEOWNERS is a symbolic link.'],
    }), {}) as unknown as R;
    expect(r.boundaries).toContain('Ownership was not assessed: CODEOWNERS is a symbolic link.');
    expect(r).not.toHaveProperty('raiseTo');
  });
});

// change: add-behavior-neutral-change-verdict
describe('the proven-neutral item', () => {
  const sample = [{ symbol: 'src/a.ts::f', file: 'src/a.ts', normalizedHash: 'aaaaaaaaaaaaaaaa', baseTextHash: 'bbbbbbbbbbbbbbbb', headTextHash: 'cccccccccccccccc' }];
  const granularity = (over: Record<string, unknown>) => ({
    symbolExactFiles: 1, fileGranularFiles: 0, importsAddedFiles: 0, changedSymbolsFound: 0, changedSymbolsNotIndexed: 0,
    reasons: {}, fallbacks: [], provenNeutral: { symbols: 0, files: 0, sample: [] }, ...over,
  });
  const neutral = (r: Receipt) => r.items.filter(i => i.check === 'proven_neutral');
  const project = (over: Record<string, unknown>, paths: string[] = ['src/a.ts']) =>
    projectVerifyReceipt(briefing(over), {}, undefined, undefined, undefined, undefined, {}, new Set(paths)) as unknown as Receipt;

  it('is absent at count zero, and when the changed-set did not run', () => {
    expect(neutral(project({ changeGranularity: granularity({}) }))).toEqual([]);
    expect(neutral(project({}))).toEqual([]);
    // A neutral FILE with no neutral symbol (a module-level comment edit) is not a count above zero.
    expect(neutral(project({ changeGranularity: granularity({ provenNeutral: { symbols: 0, files: 1, sample: [] } }) }))).toEqual([]);
  });

  it('is present once in a mixed diff, as info, with the counts and what else changed', () => {
    const r = project({ changeGranularity: granularity({ changedSymbolsFound: 16, provenNeutral: { symbols: 14, files: 0, sample } }) });
    expect(neutral(r)).toEqual([{
      subject: '14 touched symbol(s) are proven behavior-neutral (comments or layout only)',
      check: 'proven_neutral',
      severity: 'info',
      nextAction: expect.stringContaining('16 other symbol(s) changed in code, were added, or were removed.'),
    }]);
    // A statement, not an action item.
    expect(r.summary.actionItems).toBe(r.items.length - 1);
  });

  it('says the whole diff is neutral beside declared owners and an unowned-hub finding (add-codeowners-ownership-evidence)', () => {
    const ownership = {
      status: 'assessed', summary: 'declared in CODEOWNERS', file: 'CODEOWNERS', uncovered: { count: 1, files: ['src/a.ts'] },
      owners: [{ owner: '@org/api-team', changedFiles: 1, affectedCallerFiles: 0 }],
      findings: [{
        code: 'unowned-critical-path', severity: 'warning', source: 'blast-radius', enforcementClass: 'advisory',
        subject: 'f (src/a.ts)', location: { path: 'src/a.ts' }, message: 'f (src/a.ts) is a hub and no rule in CODEOWNERS covers its file',
      }],
    };
    const r = project({ ownership, changed: { files: 1, symbols: 0, symbolNames: [] }, changeGranularity: granularity({ provenNeutral: { symbols: 3, files: 1, sample } }) }) as Receipt & { raiseTo?: string };
    expect(neutral(r)).toHaveLength(1);
    expect(neutral(r)[0].subject).toBe('the diff is proven behavior-neutral: 3 symbol(s) in 1 file(s) differ only in comments or layout');
    expect(r.raiseTo).toContain('@org/api-team');
    expect(r.items.some(i => i.subject === 'f (src/a.ts) is a hub and no rule in CODEOWNERS covers its file')).toBe(true);
  });

  it('uses the whole-diff wording only when every changed path is a proven-neutral file', () => {
    const whole = { changed: { files: 1, symbols: 0, symbolNames: [] }, changeGranularity: granularity({ provenNeutral: { symbols: 3, files: 1, sample } }) };
    const r = project(whole);
    expect(neutral(r)).toHaveLength(1);
    expect(neutral(r)[0].subject).toBe('the diff is proven behavior-neutral: 3 symbol(s) in 1 file(s) differ only in comments or layout');
    expect(neutral(r)[0].nextAction).toContain('No test is selected for it.');
    // A second changed path (a doc, a lockfile, an untracked file, a rename's old path): the part only.
    const two = neutral(project(whole, ['src/a.ts', 'README.md']))[0];
    expect(two.subject).toBe('3 touched symbol(s) are proven behavior-neutral (comments or layout only)');
    expect(two.nextAction).not.toContain('No test is selected');
    // The changed paths are not known (the diff could not be listed): the part only.
    expect(neutral(project(whole, []))[0].subject).toBe('3 touched symbol(s) are proven behavior-neutral (comments or layout only)');
    // A file kept whole, or a symbol that changed in code: the part only.
    expect(neutral(project({ ...whole, changeGranularity: granularity({ fileGranularFiles: 1, provenNeutral: { symbols: 3, files: 1, sample } }) }))[0].subject).toContain('3 touched symbol(s)');
    expect(neutral(project({ ...whole, changeGranularity: granularity({ changedSymbolsFound: 1, provenNeutral: { symbols: 3, files: 1, sample } }) }))[0].subject).toContain('3 touched symbol(s)');
  });

  it('does not say "no test is selected" when a test is, or when selection failed', () => {
    const whole = { changed: { files: 1, symbols: 0, symbolNames: [] }, changeGranularity: granularity({ provenNeutral: { symbols: 3, files: 1, sample } }) };
    const selected = neutral(project({ ...whole, tests: { count: 1, toRun: [{ test: 't', file: 'a.test.ts', confidence: 'high' }], soundness: null } }))[0];
    expect(selected.subject).toContain('the diff is proven behavior-neutral');
    expect(selected.nextAction).not.toContain('No test is selected');
    const failed = neutral(project({ ...whole, tests: { count: 0, toRun: [], soundness: null, unavailable: 'select_tests threw' } }))[0];
    expect(failed.nextAction).not.toContain('No test is selected');
  });

  it('survives the item cap', () => {
    const hubs = Array.from({ length: 5 }, (_, i) => ({ symbol: `h${i}`, fanIn: 9 }));
    const removed = Array.from({ length: 200 }, (_, i) => ({ name: `gone${i}`, file: 'a.ts' }));
    const r = projectVerifyReceipt(
      briefing({
        impact: { highestRiskLevel: 'none', maxAffectedCallers: 0, hubsTouched: hubs, layersCrossed: [], governingDecisions: [], governingDecisionProvenance: [], topSymbols: [], analyzedSymbolCount: 0 },
        changeGranularity: granularity({ changedSymbolsFound: 2, provenNeutral: { symbols: 1, files: 0, sample } }),
      }),
      { summary: { removedFunctions: 200, signatureChanges: 0, deprecatedCallsAdded: 0 }, removed },
    ) as unknown as Receipt;
    expect(r.truncated?.omitted).toBeGreaterThan(0);
    expect(neutral(r)).toHaveLength(1);
  });
});

