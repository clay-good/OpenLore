import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { openloreAudit } from './audit.js';
import { SPEC_LINK_INDEX_VERSION } from '../core/generator/spec-link-index.js';
import type { AuditReport } from '../types/index.js';
import { getDefaultConfig } from '../core/services/config-manager.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

type NodeFixture = { name: string; filePath: string; fanIn?: number };

function v2NumericSummaryContract(report: AuditReport): number[] {
  return [
    report.summary.coveredFunctions,
    report.summary.coveragePct,
    report.summary.uncoveredCount,
    report.summary.hubGapCount,
    report.summary.orphanRequirementCount,
  ];
}

interface FixtureOptions {
  /** Call-graph functions the audit measures coverage over. */
  nodes?: NodeFixture[];
  /** Domain specs written to `openspec/specs/<domain>/spec.md`. */
  specs?: Record<string, string>;
  /** Raw `mapping.json` content, when the test needs a specific cache state. */
  mapping?: string;
  /** Omit the dependency graph to simulate a repository with no analysis. */
  withGraph?: boolean;
  /** Raw llm-context content for corrupt-artifact coverage. */
  llmContext?: string;
  /** Skip creating the analysis directory before an audit save. */
  withAnalysisDir?: boolean;
}

async function fixture(options: FixtureOptions = {}): Promise<string> {
  const nodes = options.nodes ?? [{ name: 'work', filePath: 'src/a.ts', fanIn: 2 }];
  const root = await mkdtemp(join(tmpdir(), 'openlore-audit-'));
  roots.push(root);
  const analysis = join(root, '.openlore', 'analysis');
  if (options.withAnalysisDir !== false) await mkdir(analysis, { recursive: true });

  if (options.withAnalysisDir !== false) await writeFile(join(analysis, 'llm-context.json'), options.llmContext ?? JSON.stringify({
    callGraph: {
      nodes: nodes.map(node => ({
        id: `${node.filePath}::${node.name}`, name: node.name, filePath: node.filePath,
        fanIn: node.fanIn ?? 0, fanOut: 0, isExternal: false, isTest: false,
      })),
      edges: [],
      hubFunctions: [],
    },
  }));

  if (options.withAnalysisDir !== false && options.withGraph !== false) {
    const byFile = new Map<string, NodeFixture[]>();
    for (const node of nodes) byFile.set(node.filePath, [...(byFile.get(node.filePath) ?? []), node]);
    await writeFile(join(analysis, 'dependency-graph.json'), JSON.stringify({
      nodes: [...byFile].map(([path, fns]) => ({
        file: { path },
        exports: fns.map(fn => ({ name: fn.name, kind: 'function', line: 1, isType: false })),
      })),
      edges: [], clusters: [], structuralClusters: [], rankings: {}, cycles: [], statistics: {},
    }));
  }

  for (const [domain, content] of Object.entries(options.specs ?? {})) {
    await mkdir(join(root, 'openspec', 'specs', domain), { recursive: true });
    await writeFile(join(root, 'openspec', 'specs', domain, 'spec.md'), content);
  }

  if (options.mapping !== undefined) await writeFile(join(analysis, 'mapping.json'), options.mapping);
  return root;
}

const specWith = (requirement: string, anchor?: string): string =>
  `# Spec\n\n### Requirement: ${requirement}\n\nThe system SHALL work.\n${anchor ? `- **Implementation**: \`${anchor}\`\n` : ''}`;

describe('openloreAudit — coverage availability', () => {
  it('binds scenarios only to tests that reach their exact anchored symbol', async () => {
    const spec = `## Requirements\n### Requirement: Charge\n**Implementation**: \`chargeCard::src/pay.ts\`\nThe system SHALL charge.\n#### Scenario: Paid\n- **WHEN** chargeCard runs\n- **THEN** the \`status\` field is "paid"\n\n\`\`\`markdown\n### Requirement: Charge\n**Implementation**: \`chargeCard::src/other.ts\`\n\`\`\`\n`;
    const nodes = [
      { id: 'src/pay.ts::chargeCard', name: 'chargeCard', filePath: 'src/pay.ts', isTest: false, startLine: 5 },
      { id: 'src/other.ts::chargeCard', name: 'chargeCard', filePath: 'src/other.ts', isTest: false },
      { id: 'src/pay.test.ts::sameFileTest', name: 'sameFileTest', filePath: 'src/pay.test.ts', isTest: true },
      { id: 'src/other.test.ts::reachesWrongName', name: 'reachesWrongName', filePath: 'src/other.test.ts', isTest: true },
    ].map(node => ({ ...node, fanIn: 0, fanOut: 0, isExternal: false }));
    const root = await fixture({
      specs: { billing: spec },
      nodes: nodes.map(node => ({ name: node.name, filePath: node.filePath })),
      llmContext: JSON.stringify({ callGraph: { nodes, edges: [{ callerId: 'src/other.test.ts::reachesWrongName', calleeId: 'src/other.ts::chargeCard', kind: 'calls' }], hubFunctions: [] } }),
    });
    const first = await openloreAudit({ rootPath: root, save: false });
    expect(first.scenarioVerification?.scenarios).toEqual([expect.objectContaining({
      label: 'no-reaching-test', tests: [], checkability: 'checkable',
    })]);

    const analysis = join(root, '.openlore', 'analysis');
    await writeFile(join(analysis, 'llm-context.json'), JSON.stringify({ callGraph: {
      nodes, edges: [{ callerId: 'src/pay.test.ts::sameFileTest', calleeId: 'src/pay.ts::chargeCard', kind: 'calls' }], hubFunctions: [],
    } }));
    const second = await openloreAudit({ rootPath: root, save: false });
    expect(second.scenarioVerification?.scenarios).toEqual([expect.objectContaining({
      label: 'verification-path-exists', tests: [{ file: 'src/pay.test.ts', test: 'sameFileTest' }],
    })]);
    expect(second.scenarioVerification?.caveat).toMatch(/never that the test asserts/);
  });

  it('withholds a negative path verdict when any resolved anchor is absent from the call graph', async () => {
    const root = await fixture({
      specs: { billing: `## Requirements\n### Requirement: Charge\n**Implementation**: \`chargeCard::src/pay.ts\`, \`refundCard::src/refund.ts\`\nThe system SHALL charge.\n#### Scenario: Paid\n- **WHEN** a card is charged\n- **THEN** the \`status\` field is "paid"\n` },
      nodes: [
        { name: 'chargeCard', filePath: 'src/pay.ts' },
        { name: 'refundCard', filePath: 'src/refund.ts' },
      ],
      llmContext: JSON.stringify({ callGraph: { nodes: [{
        id: 'src/pay.ts::chargeCard', name: 'chargeCard', filePath: 'src/pay.ts',
        fanIn: 0, fanOut: 0, isExternal: false, isTest: false,
      }], edges: [], hubFunctions: [] } }),
    });
    const report = await openloreAudit({ rootPath: root, save: false });
    expect(report.scenarioVerification?.scenarios[0]).toMatchObject({
      label: 'not-assessable', reason: 'anchor-absent-from-call-graph', tests: [],
    });
  });

  it('withholds a negative path verdict when a second spec anchor is unresolved', async () => {
    const root = await fixture({
      specs: { billing: `## Requirements\n### Requirement: Charge\n**Implementation**: \`chargeCard::src/pay.ts\`, \`missingCard::src/pay.ts\`\nThe system SHALL charge.\n#### Scenario: Paid\n- **WHEN** a card is charged\n- **THEN** the \`status\` field is "paid"\n` },
      nodes: [{ name: 'chargeCard', filePath: 'src/pay.ts' }],
    });
    const report = await openloreAudit({ rootPath: root, save: false });
    expect(report.scenarioVerification?.scenarios[0]).toMatchObject({
      label: 'no-reaching-test', reason: expect.stringContaining('other anchors are stale'),
    });
    await writeFile(join(root, '.openlore', 'analysis', 'llm-context.json'), JSON.stringify({ callGraph: {
      nodes: [
        { id: 'src/pay.ts::chargeCard', name: 'chargeCard', filePath: 'src/pay.ts', isTest: false },
        { id: 'src/pay.test.ts::checks', name: 'checks', filePath: 'src/pay.test.ts', isTest: true },
      ],
      edges: [{ callerId: 'src/pay.test.ts::checks', calleeId: 'src/pay.ts::chargeCard', kind: 'calls' }], hubFunctions: [],
    } }));
    const positive = await openloreAudit({ rootPath: root, save: false });
    expect(positive.scenarioVerification?.scenarios[0]).toMatchObject({ label: 'verification-path-exists' });
  });

  it('scopes scenario observations to anchored files and includes structural specs in a full audit', async () => {
    const content = (name: string, file: string) => `## Requirements\n### Requirement: ${name}\n**Implementation**: \`work::${file}\`\nThe system SHALL work.\n#### Scenario: Runs\n- **WHEN** work runs\n- **THEN** the \`status\` field is "ready"\n`;
    const root = await fixture({ specs: {
      one: content('One', 'src/a.ts'), two: content('Two', 'src/b.ts'),
      architecture: '## Requirements\n### Requirement: Structure\nThe system SHALL keep layers.\n#### Scenario: Layers\n- **WHEN** analysis runs\n- **THEN** the `status` field is "ready"\n',
    }, nodes: [{ name: 'work', filePath: 'src/a.ts' }, { name: 'work', filePath: 'src/b.ts' }] });
    const full = await openloreAudit({ rootPath: root, save: false });
    expect(full.scenarioVerification?.scenarios.map(item => item.domain)).toContain('architecture');
    const scoped = await openloreAudit({ rootPath: root, files: ['src/a.ts'], save: false });
    expect(scoped.scenarioVerification?.scenarios.map(item => item.domain)).toEqual(['one']);
  });

  it('keeps an unresolved anchor visible in a file-scoped audit', async () => {
    const root = await fixture({ specs: { billing:
      '## Requirements\n### Requirement: Missing\n**Implementation**: `missingCard::src/pay.ts`\nThe system SHALL charge.\n#### Scenario: Missing\n- **WHEN** the card is missing\n- **THEN** the `status` field is "missing"\n',
    } });
    const report = await openloreAudit({ rootPath: root, files: ['src/pay.ts'], save: false });
    expect(report.scenarioVerification?.scenarios[0]).toMatchObject({ label: 'not-assessable', reason: 'stale' });
  });

  it('keeps observed paths on a partial index and bounds named tests', async () => {
    const testNodes = Array.from({ length: 5 }, (_, i) => ({
      id: `src/work${i}.test.ts::checks${i}`, name: `checks${i}`,
      filePath: `src/work${i}.test.ts`, isTest: true,
    }));
    const root = await fixture({
      specs: { core: `## Requirements\n### Requirement: Works\n**Implementation**: \`work::src/a.ts\`\nThe system SHALL work.\n#### Scenario: Runs\n- **WHEN** work runs\n- **THEN** the \`status\` field is "ready"\n` },
      llmContext: JSON.stringify({
        partial: { state: 'partial' },
        callGraph: {
          nodes: [{ id: 'src/a.ts::work', name: 'work', filePath: 'src/a.ts', isTest: false }, ...testNodes],
          edges: testNodes.map(test => ({ callerId: test.id, calleeId: 'src/a.ts::work', kind: 'calls' })),
          hubFunctions: [],
        },
      }),
    });
    const report = await openloreAudit({ rootPath: root, save: false });
    expect(report.scenarioVerification?.scenarios[0]).toMatchObject({
      label: 'verification-path-exists', testCount: 5, testsTruncated: true,
    });
    expect(report.scenarioVerification?.scenarios[0].tests).toHaveLength(3);
  });

  it('normalizes a relative project root before reading artifacts', async () => {
    const root = await fixture({ specs: { core: specWith('Works', 'work::src/a.ts') } });
    const report = await openloreAudit({ rootPath: relative(process.cwd(), root), save: false });

    expect(report.summary.coveredFunctions).toBe(1);
  });

  it('reads openspecPath from the explicit API configPath', async () => {
    const root = await fixture();
    const configPath = join(root, 'config', 'openlore.json');
    await mkdir(join(root, 'config'), { recursive: true });
    await writeFile(configPath, JSON.stringify(getDefaultConfig('nodejs', './custom-spec')));
    await mkdir(join(root, 'custom-spec', 'specs', 'core'), { recursive: true });
    await writeFile(join(root, 'custom-spec', 'specs', 'core', 'spec.md'), specWith('Works', 'work::src/a.ts'));

    const report = await openloreAudit({ rootPath: root, configPath: 'config/openlore.json', save: false });

    expect(report.mappingCoverage.state).toBe('available');
    expect(report.summary.coveredFunctions).toBe(1);
  });

  it('rejects a missing explicit config instead of silently using the default corpus', async () => {
    const root = await fixture({ specs: { core: specWith('Works', 'work::src/a.ts') } });

    await expect(openloreAudit({
      rootPath: root,
      configPath: 'config/missing.json',
      save: false,
    })).rejects.toMatchObject({ code: 'no-config' });
  });

  it('confines a configured OpenSpec symlink to the project root', async () => {
    const root = await fixture({ specs: { core: specWith('Inside Without Anchor') } });
    const outside = await mkdtemp(join(tmpdir(), 'openlore-audit-outside-'));
    roots.push(outside);
    await mkdir(join(outside, 'specs', 'outside'), { recursive: true });
    await writeFile(join(outside, 'specs', 'outside', 'spec.md'), specWith('Outside', 'work::src/a.ts'));
    await symlink(outside, join(root, 'linked-specs'), 'dir');
    await mkdir(join(root, 'config'), { recursive: true });
    await writeFile(
      join(root, 'config', 'openlore.json'),
      JSON.stringify(getDefaultConfig('nodejs', './linked-specs')),
    );

    const report = await openloreAudit({
      rootPath: root,
      configPath: 'config/openlore.json',
      save: false,
    });

    expect(report.summary.coveredFunctions).toBe(0);
    expect(report.orphanRequirements).toEqual([
      expect.objectContaining({ requirement: 'Inside Without Anchor', domain: 'core' }),
    ]);
  });

  it('treats a corrupt llm-context artifact as unavailable instead of leaking SyntaxError', async () => {
    const report = await openloreAudit({
      rootPath: await fixture({ llmContext: '{not json', specs: { core: specWith('Works') } }),
      save: false,
    });

    expect(report.summary.totalFunctions).toBe(0);
  });

  it('creates the analysis directory before saving the report', async () => {
    const root = await fixture({ withAnalysisDir: false });

    await openloreAudit({ rootPath: root, save: true });

    await expect(readFile(join(root, '.openlore', 'analysis', 'audit-report.json'), 'utf-8'))
      .resolves.toContain('generatedAt');
  });

  it('wraps unexpected filesystem failures with a typed error and cause', async () => {
    const root = await fixture({ withAnalysisDir: false });

    await rm(root, { recursive: true, force: true });
    await writeFile(root, 'not a directory');
    await expect(openloreAudit({ rootPath: root, save: true })).rejects.toMatchObject({
      code: 'pipeline-failed',
      cause: expect.any(Error),
    });
  });

  it('preserves numeric v2 summary fields while reporting unavailable coverage explicitly', async () => {
    const report = await openloreAudit({
      rootPath: await fixture({ withGraph: false, specs: { core: specWith('Works', 'work::src/a.ts') } }),
      save: false,
    });
    expect(report.mappingCoverage).toMatchObject({
      state: 'unavailable',
      reason: 'analysis-unavailable',
      remediation: expect.stringContaining('openlore analyze'),
    });
    expect(report.summary).toMatchObject({
      totalFunctions: 1, coveredFunctions: 0, coveragePct: 0,
      uncoveredCount: 0, hubGapCount: 0, orphanRequirementCount: 0,
    });
    expect(v2NumericSummaryContract(report)).toEqual([0, 0, 0, 0, 0]);
    expect(report.uncoveredFunctions).toEqual([]);
    expect(report.hubGaps).toEqual([]);
  });

  it('does not let one anchor cover a same-named function in another file', async () => {
    // Coverage keys used to include the bare symbol name, so `work::src/a.ts`
    // marked an unrelated `work` in `src/b.ts` covered too — the audit reported
    // evidence it did not have.
    const report = await openloreAudit({
      rootPath: await fixture({
        nodes: [{ name: 'work', filePath: 'src/a.ts' }, { name: 'work', filePath: 'src/b.ts' }],
        specs: { core: specWith('Works', 'work::src/a.ts') },
      }),
      save: false,
    });
    expect(report.summary).toMatchObject({ totalFunctions: 2, coveredFunctions: 1, uncoveredCount: 1 });
    expect(report.uncoveredFunctions.map(fn => `${fn.name}::${fn.file}`)).toEqual(['work::src/b.ts']);
  });

  it('reports unavailable when no specifications exist to derive links from', async () => {
    const report = await openloreAudit({ rootPath: await fixture(), save: false });
    expect(report.mappingCoverage).toMatchObject({ state: 'unavailable', reason: 'specs-unavailable', lookedFor: ['openspec', 'spec-kit', 'bmad', 'adr', 'markdown-requirements'] });
    expect(report.mappingCoverage.message).toContain('no spec source found (looked for: openspec, spec-kit, bmad, adr, markdown-requirements)');
    expect(report.mappingCoverage.remediation).not.toContain('openlore generate');
    expect(report.summary.coveragePct).toBe(0);
  });

  it('a domain filter that matches no spec of a corpus is not "no spec source"', async () => {
    const { resolveSpecLinkIndex } = await import('../core/generator/spec-link-service.js');
    const rootPath = await fixture({ specs: { core: specWith('Works', 'work::src/a.ts') } });
    const resolution = await resolveSpecLinkIndex({ rootPath, domains: ['billing'] });
    expect(resolution).toMatchObject({ state: 'unavailable', reason: 'specs-unavailable', message: 'No domain specification was found for the requested domains.' });
    expect('lookedFor' in resolution).toBe(false);
    expect((await resolveSpecLinkIndex({ rootPath, domains: ['core'] })).state).toBe('available');
  });

  it('derives coverage in memory when mapping.json has never been generated', async () => {
    const report = await openloreAudit({
      rootPath: await fixture({ specs: { core: specWith('Works', 'work::src/a.ts') } }),
      save: false,
    });
    expect(report.mappingCoverage).toMatchObject({
      state: 'available', source: 'derived', cacheReason: 'mapping-not-generated',
    });
    expect(report.summary).toMatchObject({ totalFunctions: 1, coveredFunctions: 1, coveragePct: 100, uncoveredCount: 0 });
  });

  it('derives coverage in memory rather than trusting a legacy probabilistic artifact', async () => {
    const report = await openloreAudit({
      rootPath: await fixture({
        specs: { core: specWith('Works', 'work::src/a.ts') },
        mapping: JSON.stringify({ version: 2, sourceAnalysisFingerprint: 'outdated', mappings: [], orphanFunctions: [], stats: {} }),
      }),
      save: false,
    });
    expect(report.mappingCoverage).toMatchObject({
      state: 'available', source: 'derived', cacheReason: 'incompatible-provenance',
    });
    expect(report.summary.coveredFunctions).toBe(1);
  });

  it('derives coverage in memory when mapping.json is not valid JSON', async () => {
    const report = await openloreAudit({
      rootPath: await fixture({ specs: { core: specWith('Works', 'work::src/a.ts') }, mapping: '{not json' }),
      save: false,
    });
    expect(report.mappingCoverage).toMatchObject({
      state: 'available', source: 'derived', cacheReason: 'invalid-json',
    });
  });

  it('serves a persisted index from cache once it matches the current inputs', async () => {
    const root = await fixture({ specs: { core: specWith('Works', 'work::src/a.ts') } });
    await openloreAudit({ rootPath: root, save: true });
    const second = await openloreAudit({ rootPath: root, save: false });
    expect(second.mappingCoverage).toMatchObject({ state: 'available', source: 'cache' });
    expect(second.mappingCoverage.cacheReason).toBeUndefined();
  });

  it('invalidates the cache when a spec is edited, without losing availability', async () => {
    const root = await fixture({ specs: { core: specWith('Works', 'work::src/a.ts') } });
    await openloreAudit({ rootPath: root, save: true });
    await writeFile(
      join(root, 'openspec', 'specs', 'core', 'spec.md'),
      specWith('Works', 'work::src/a.ts') + specWith('Also Works'),
    );
    const after = await openloreAudit({ rootPath: root, save: false });
    expect(after.mappingCoverage).toMatchObject({
      state: 'available', source: 'derived', cacheReason: 'fingerprint-mismatch',
    });
    expect(after.orphanRequirements).toEqual([
      expect.objectContaining({ requirement: 'Also Works', domain: 'core' }),
    ]);
  });
});

describe('openloreAudit — observed values are never unknown values', () => {
  it('reports an observed zero as numeric zero with available state', async () => {
    const report = await openloreAudit({
      rootPath: await fixture({
        nodes: [{ name: 'work', filePath: 'src/a.ts' }],
        specs: { core: specWith('No Anchor Here') },
      }),
      save: false,
    });
    expect(report.mappingCoverage.state).toBe('available');
    expect(report.summary).toMatchObject({ totalFunctions: 1, coveredFunctions: 0, coveragePct: 0, uncoveredCount: 1 });
    expect(report.uncoveredFunctions).toEqual([expect.objectContaining({ name: 'work' })]);
  });

  it('counts a file-only anchor as footprint evidence, never as function coverage', async () => {
    const report = await openloreAudit({
      rootPath: await fixture({ specs: { core: specWith('File Only', 'src/a.ts') } }),
      save: false,
    });
    expect(report.summary).toMatchObject({ coveredFunctions: 0, uncoveredCount: 1 });
    expect(report.orphanRequirements).toEqual([expect.objectContaining({ requirement: 'File Only' })]);
  });
});

describe('openloreAudit — scoping and persistence', () => {
  it('applies file scope before the uncovered result limit', async () => {
    const root = await fixture({
      nodes: [
        { name: 'a', filePath: 'src/a.ts' },
        { name: 'b', filePath: 'src/b.ts' },
        { name: 'pay', filePath: 'src/billing/pay.ts' },
      ],
      specs: { billing: specWith('Charges A Card') },
    });
    const report = await openloreAudit({
      rootPath: root, save: false, files: ['src/billing/pay.ts'], domains: ['billing'], maxUncovered: 1,
    });
    expect(report.uncoveredFunctions).toEqual([expect.objectContaining({ name: 'pay', file: 'src/billing/pay.ts' })]);
    expect(report.summary).toMatchObject({ totalFunctions: 1, uncoveredCount: 1 });
  });

  it('does not persist a domain-scoped derivation over the global cache', async () => {
    const root = await fixture({
      specs: { core: specWith('Works', 'work::src/a.ts'), billing: specWith('Charges') },
    });
    await openloreAudit({ rootPath: root, save: true, domains: ['billing'] });
    await expect(readFile(join(root, '.openlore', 'analysis', 'mapping.json'), 'utf-8')).rejects.toThrow();
  });

  it('persists a global derivation so the next audit can read it from cache', async () => {
    const root = await fixture({ specs: { core: specWith('Works', 'work::src/a.ts') } });
    await openloreAudit({ rootPath: root, save: true });
    const persisted = JSON.parse(await readFile(join(root, '.openlore', 'analysis', 'mapping.json'), 'utf-8'));
    expect(persisted).toMatchObject({ version: SPEC_LINK_INDEX_VERSION, stats: { linked: 1 } });
  });
});
