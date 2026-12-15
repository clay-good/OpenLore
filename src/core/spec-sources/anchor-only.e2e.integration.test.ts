/**
 * End-to-end proof for the answers that need a code anchor, in a repository whose only spec
 * sources are Spec Kit files, an ADR folder and Markdown requirements (change:
 * spec-framework-neutrality, group 12).
 *
 * A real `git init` repository, a real `openlore analyze` index, and each answer reached as an
 * agent reaches it, through `dispatchTool`. Every such answer names the sources found and says
 * `not assessed: source has no code anchors`; none says "no spec source found", none reports a
 * zero that reads as a measurement, and none tells the reader to run `openlore generate`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { dispatchTool } from '../services/tool-dispatch.js';
import { openloreInit } from '../../api/init.js';
import { openloreAnalyze } from '../../api/analyze.js';
import { openloreDrift } from '../../api/drift.js';
import { checkOpenSpecDir } from '../../cli/commands/doctor.js';
import { intentItemLines } from '../../cli/commands/orient.js';

const LOOKED = ['openspec', 'spec-kit', 'bmad', 'adr', 'markdown-requirements'];
const FOUND = ['spec-kit', 'adr', 'markdown-requirements'];
const NOT_ASSESSED = `not assessed: source has no code anchors (found: ${FOUND.join(', ')}; looked for: ${LOOKED.join(', ')})`;
const NONE = `no spec source found (looked for: ${LOOKED.join(', ')})`;

const repos: string[] = [];
afterEach(async () => {
  await Promise.all(repos.splice(0).map(r => rm(r, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })));
});

const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });

const CODE = {
  'src/billing.ts': 'export function chargeCard(amount: number): number {\n  return retryOnce(amount);\n}\n\nfunction retryOnce(amount: number): number {\n  return amount;\n}\n',
  'README.md': '# Shop\n\nYou must install Node first.\n',
};

const OTHER_SOURCES = {
  '.specify/memory/constitution.md': '# Constitution\n',
  'specs/001-refunds/spec.md': '# Feature Specification: Refunds\n\n## Requirements\n\n### Functional Requirements\n\n- **FR-001**: System MUST refund a paid order to the original card\n',
  'docs/adr/0001-card-gateway.md': '# 1. Charge a card through one gateway\n\n## Status\n\nAccepted\n\n## Decision\n\nEvery card charge goes through the gateway client.\n',
  'docs/payments.md': '# Payments\n\nThe gateway MUST decline an expired card. The gateway SHOULD retry a timeout once.\n\n- WHEN a charge is declined, the checkout page shall show the reason.\n',
};

const OPENSPEC = {
  'openspec/specs/billing/spec.md': '# Billing\n\n## Purpose\n\nCharge cards.\n\n## Requirements\n\n### Requirement: ChargeCard\n\nThe system SHALL charge a card once.\n\n#### Scenario: Charge\n\n- **WHEN** a card is charged\n- **THEN** it is charged once\n',
};

async function newRepo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'openlore-anchor-only-e2e-'));
  repos.push(root);
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.name', 'OpenLore Test']);
  git(root, ['config', 'user.email', 'test@openlore.local']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  for (const [rel, content] of Object.entries({ '.gitignore': '.openlore/\n', ...CODE, ...files })) {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), content);
  }
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'baseline', '--no-gpg-sign']);
  await openloreInit({ rootPath: root });
  await openloreAnalyze({ rootPath: root, force: true });
  // A working-tree edit, so the diff-based answers have a change to weigh.
  await writeFile(join(root, 'src/billing.ts'), CODE['src/billing.ts'].replace('return amount;', 'return amount + 0;'));
  return root;
}

const call = async (name: string, root: string, args: Record<string, unknown> = {}) =>
  await dispatchTool(name, { directory: root, ...args }, root) as Record<string, unknown>;

const SPEC_SOURCES = { found: FOUND, lookedFor: LOOKED };

describe('answers that need a code anchor, with only Spec Kit, ADR and Markdown sources', () => {
  it('each names the sources found and says they are not assessed', async () => {
    const root = await newRepo(OTHER_SOURCES);
    const answers: Record<string, Record<string, unknown>> = {};

    answers.drift = await call('check_spec_drift', root);
    expect(answers.drift).toMatchObject({ error: `${NOT_ASSESSED}; spec drift is not assessed.`, reason: 'source-has-no-code-anchors', lookedFor: LOOKED, specSources: SPEC_SOURCES });

    answers.domains = await call('list_spec_domains', root);
    expect(answers.domains).toMatchObject({ domains: [], reason: 'source-has-no-code-anchors', lookedFor: LOOKED, specSources: SPEC_SOURCES, note: `${NOT_ASSESSED}; no openspec/specs/ directory.` });

    answers.mapping = await call('get_mapping', root);
    expect(answers.mapping).toMatchObject({ reason: 'specs-unavailable', lookedFor: LOOKED, specSources: SPEC_SOURCES });
    expect(String(answers.mapping.error)).toContain(NOT_ASSESSED);
    expect('mappings' in answers.mapping).toBe(false);

    answers.audit = await call('audit_spec_coverage', root);
    const coverage = answers.audit.mappingCoverage as Record<string, unknown>;
    expect(coverage).toMatchObject({ state: 'unavailable', reason: 'specs-unavailable', lookedFor: LOOKED, specSources: SPEC_SOURCES });
    expect(String(coverage.message)).toContain(NOT_ASSESSED);

    answers.coverage = await call('get_test_coverage', root);
    expect(answers.coverage).toMatchObject({ coveragePercent: null, reason: 'source-has-no-code-anchors', lookedFor: LOOKED, specSources: SPEC_SOURCES, note: NOT_ASSESSED, belowThreshold: false });

    answers.handoff = await call('get_handoff_briefing', root);
    expect(answers.handoff.specSources).toEqual(SPEC_SOURCES);

    answers.blast = await call('blast_radius', root, { baseRef: 'HEAD' });
    expect(answers.blast.error).toBeUndefined();
    expect((answers.blast.driftAssessment as Record<string, unknown>).notApplicable).toBe(`${NOT_ASSESSED}; spec drift is not assessed.`);
    expect((answers.blast.driftAssessment as Record<string, unknown>).complete).toBe(false);

    answers.verify = await call('verify_change', root, { baseRef: 'HEAD' });
    expect(answers.verify.error).toBeUndefined();
    expect(answers.verify.checksNotApplicable).toContain('check_spec_drift');
    expect(answers.verify.checksIncomplete).not.toContain('check_spec_drift');

    // generate_tests reads OpenSpec scenarios and nothing else: it says so, and names only OpenSpec.
    answers.tests = await call('generate_tests', root);
    expect(answers.tests).toEqual(expect.objectContaining({ files: [], reason: 'no-spec-source', lookedFor: ['openspec'], message: 'no spec source found (looked for: openspec); generate_tests reads OpenSpec scenarios only.' }));

    for (const [name, answer] of Object.entries(answers)) {
      const text = JSON.stringify(answer);
      expect(text, name).not.toContain('openlore generate');
      if (name !== 'tests') expect(text, name).not.toContain('no spec source found');
    }

    // The CLI faces of the same state.
    expect(await checkOpenSpecDir(root)).toEqual({ name: 'Spec source', status: 'ok', detail: `${FOUND.join(', ')}: spec drift, mapping and spec coverage ${NOT_ASSESSED}; code answers work in full` });
    await expect(openloreDrift({ rootPath: root })).rejects.toThrow(`${NOT_ASSESSED}; spec drift not assessed.`);

    // Nothing was written for it.
    expect(existsSync(join(root, 'openspec'))).toBe(false);
    expect(git(root, ['status', '--porcelain']).trim()).toBe('M src/billing.ts');
  }, 240_000);

  it('orient does not advise a drift check, and its text output shows the items', async () => {
    const root = await newRepo(OTHER_SOURCES);
    const orient = await call('orient', root, { task: 'chargeCard refund a paid order through the card gateway' });
    expect(orient.error).toBeUndefined();
    expect((orient.relevantFunctions as unknown[]).length).toBeGreaterThan(0);
    expect((orient.nextSteps as string[]).join('\n')).not.toMatch(/check_spec_drift|openlore drift/);
    expect(orient.suggestedTools).not.toContain('check_spec_drift');

    const text = intentItemLines(orient).join('\n');
    expect(text).toContain(`Spec sources: ${FOUND.join(', ')} (looked for: ${[...LOOKED, 'tests'].join(', ')})`);
    expect(text).toContain('docs/adr/0001-card-gateway.md:1  1. Charge a card through one gateway [Accepted]');
    expect(text).toContain('specs/001-refunds/spec.md:7  [spec-kit requirement] FR-001: System MUST refund a paid order to the original card');
    expect(text).toContain('not anchored to code');
  }, 240_000);

  it('a repository with no source says so and names the sources it looked for', async () => {
    const root = await newRepo({});
    expect(await call('check_spec_drift', root)).toMatchObject({ error: `${NONE}; spec drift is not assessed.`, reason: 'no-spec-source', lookedFor: LOOKED });
    const coverage = await call('get_test_coverage', root);
    expect(coverage).toMatchObject({ coveragePercent: null, reason: 'no-spec-source', lookedFor: LOOKED, note: NONE });
    expect('specSources' in coverage).toBe(false);
    expect(await checkOpenSpecDir(root)).toEqual({ name: 'Spec source', status: 'ok', detail: `none: ${NONE}; code answers work in full` });
  }, 240_000);

  it('a repository with an OpenSpec corpus is assessed, and orient advises the drift check', async () => {
    const root = await newRepo({ ...OPENSPEC, ...OTHER_SOURCES });
    const drift = await call('check_spec_drift', root);
    expect(drift.error).toBeUndefined();
    expect('reason' in drift).toBe(false);
    const coverage = await call('get_test_coverage', root);
    // The scenario has a WHEN and a THEN and no GIVEN: it is counted.
    expect(coverage).toMatchObject({ totalScenarios: 1, coveragePercent: 0 });
    expect('reason' in coverage).toBe(false);
    expect(await checkOpenSpecDir(root)).toEqual({ name: 'Spec source', status: 'ok', detail: 'openspec: openspec/specs/' });
    const orient = await call('orient', root, { task: 'chargeCard' });
    expect((orient.nextSteps as string[]).join('\n')).toContain('check_spec_drift');
    expect(orient.suggestedTools).toContain('check_spec_drift');
  }, 240_000);
});
