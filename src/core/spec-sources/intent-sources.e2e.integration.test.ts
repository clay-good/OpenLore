/**
 * End-to-end proof for the Spec Kit, BMAD, plain-Markdown and test-title spec sources
 * (change: spec-framework-neutrality, groups 6, 7 and 9).
 *
 * A real `git init` repository, a real `openlore analyze` index, and each answer reached as an
 * agent reaches it, through `dispatchTool`. A repository with only an OpenSpec corpus gets the
 * same bytes as it does with these sources switched off.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const intentSources = vi.hoisted(() => ({ off: false }));
vi.mock('../services/mcp-handlers/spec-items.js', async (original) => {
  const real = await original<typeof import('../services/mcp-handlers/spec-items.js')>();
  return {
    ...real,
    loadIntentSources: (...args: Parameters<typeof real.loadIntentSources>) =>
      intentSources.off ? Promise.resolve({ found: [], lookedFor: [], items: [], notAssessed: [] }) : real.loadIntentSources(...args),
  };
});

import { dispatchTool } from '../services/tool-dispatch.js';
import { openloreInit } from '../../api/init.js';
import { openloreAnalyze } from '../../api/analyze.js';

const ALL = ['openspec', 'spec-kit', 'bmad', 'adr', 'markdown-requirements', 'tests'];

const repos: string[] = [];
afterEach(async () => {
  intentSources.off = false;
  await Promise.all(repos.splice(0).map(r => rm(r, { recursive: true, force: true })));
});

const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });

const CODE = {
  'src/billing.ts': 'export function chargeCard(amount: number): number {\n  return retryOnce(amount);\n}\n\nfunction retryOnce(amount: number): number {\n  return amount;\n}\n',
  'src/billing.test.ts': "import { describe, it, expect } from 'vitest';\nimport { chargeCard } from './billing.js';\n\ndescribe('billing', () => {\n  it('retries a declined card once', () => {\n    expect(chargeCard(1)).toBe(1);\n  });\n  const fixture = `\n  it('is text inside a fixture', () => {});\n  `;\n});\n",
  'README.md': '# Shop\n\nYou must install Node first. You should read the guide. It shall be fine.\n',
};

const SPEC_KIT = {
  '.specify/memory/constitution.md': '# Constitution\n',
  'specs/001-refunds/spec.md': '# Feature Specification: Refunds\n\n### User Story 1 - Refund an order (Priority: P1)\n\n**Acceptance Scenarios**:\n\n1. **Given** a paid order, **When** the customer asks for a refund, **Then** the card is credited\n\n## Requirements\n\n### Functional Requirements\n\n- **FR-001**: System MUST refund a paid order to the original card\n- **FR-002**: System MUST record who approved each refund\n',
  'specs/001-refunds/tasks.md': '# Tasks: Refunds\n\n- [ ] T001 Add the refund endpoint in src/refund.ts\n- [x] T002 [P] Record the approver of a refund\n',
};

const BMAD = {
  '_bmad/config.toml': '[core]\n',
  '_bmad-output/epic-invoices/epic-invoices.md': '# Invoices\n\n## Requirements\n\n- **E01-REQ-01 — Monthly invoice:** WHEN a month closes, the billing worker shall issue one invoice per workspace.\n',
  '_bmad-output/epic-invoices/arch-epic-invoices/arch-epic-invoices.md': '# Invoices Tech Design\n\n## Invariants and decisions\n\n### AD-1 — Invoice numbers come from one sequence\n\n- **Rule:** The billing worker allocates invoice numbers.\n',
  '_bmad-output/epic-invoices/tickets/story-issue-invoice.md': '# Issue the invoice\n\n## Requirements\n\n- E01-REQ-01: WHEN a month closes, the billing worker shall issue one invoice per workspace.\n\nVerify: Close a month and see one invoice for each workspace.\n',
};

const MARKDOWN = {
  'docs/payments.md': '# Payments\n\nThe gateway MUST decline an expired card. The gateway SHOULD retry a timeout once.\n\n- WHEN a charge is declined, the checkout page shall show the reason.\n- The word "MUST" above is used as in RFC 2119.\n',
};

const OPENSPEC = {
  'openspec/specs/billing/spec.md': '# Billing\n\n## Purpose\n\nCharge cards.\n\n## Requirements\n\n### Requirement: ChargeCard\n\nThe system SHALL charge a card once.\n\n#### Scenario: Charge\n\n- **WHEN** a card is charged\n- **THEN** it is charged once\n',
};

async function newRepo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'openlore-intent-e2e-'));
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
  return root;
}

const call = async (name: string, root: string, args: Record<string, unknown> = {}) =>
  await dispatchTool(name, { directory: root, ...args }, root) as Record<string, unknown>;

/** The bytes of every tracked file: any write to the repository's own files changes it. */
async function trackedHash(root: string): Promise<string> {
  const hash = createHash('sha256');
  for (const file of git(root, ['ls-files']).split('\n').filter(Boolean).sort()) hash.update(`${file}\0`).update(await readFile(join(root, file)));
  return hash.digest('hex');
}

type Item = { source: string; kind: string; id: string; text: string; file: string; line: number; matchedTerms: string[] };

describe('spec sources with no code anchor, through the tools', () => {
  it('Spec Kit: orient and search_specs list FR lines, scenarios and tasks with file and line, and write nothing', async () => {
    const root = await newRepo(SPEC_KIT);
    const before = await trackedHash(root);
    const orient = await call('orient', root, { task: 'refund a paid order to the card' });
    expect(orient.error).toBeUndefined();
    expect(orient.specSources).toEqual({ found: ['spec-kit', 'tests'], lookedFor: ALL });
    expect(orient.specDomains).toEqual([]);
    const items = orient.specItems as Item[];
    expect(items).toContainEqual({ source: 'spec-kit', kind: 'requirement', id: 'spec-kit:specs/001-refunds/FR-001', text: 'FR-001: System MUST refund a paid order to the original card', file: 'specs/001-refunds/spec.md', line: 13, matchedTerms: ['refund', 'paid', 'order', 'card'] });
    expect(items.map(i => i.id)).toContain('spec-kit:specs/001-refunds/US1/scenario-1');
    // Each served line is the line in the file.
    for (const item of items.filter(i => i.source === 'spec-kit')) {
      const line = (await readFile(join(root, item.file), 'utf-8')).split('\n')[item.line - 1].replaceAll('**', '');
      expect(line).toContain(item.text.replace(/^(FR-\d+: |\[.\] )/, ''));
    }
    expect('notAssessed' in orient).toBe(false);
    expect('governingDecisions' in orient).toBe(false);

    const search = await call('search_specs', root, { query: 'refund approver' });
    expect(search.error).toBeUndefined();
    expect(search.specSources).toEqual({ found: ['spec-kit', 'tests'], lookedFor: ALL });
    expect('reason' in search).toBe(false);
    expect((search.specItems as Item[]).map(i => `${i.kind} ${i.id} ${i.file}:${i.line}`)).toEqual([
      // Two query words first; then one word, in file and line order.
      'task spec-kit:specs/001-refunds/T002 specs/001-refunds/tasks.md:4',
      'scenario spec-kit:specs/001-refunds/US1/scenario-1 specs/001-refunds/spec.md:7',
      'requirement spec-kit:specs/001-refunds/FR-001 specs/001-refunds/spec.md:13',
      'requirement spec-kit:specs/001-refunds/FR-002 specs/001-refunds/spec.md:14',
      'task spec-kit:specs/001-refunds/T001 specs/001-refunds/tasks.md:3',
    ]);
    expect(search.results).toEqual([]);
    expect(await trackedHash(root)).toBe(before);
    expect(existsSync(join(root, 'openspec'))).toBe(false);
  }, 180_000);

  it('BMAD: requirements, architecture decisions and story criteria are listed by kind', async () => {
    const root = await newRepo(BMAD);
    const search = await call('search_specs', root, { query: 'invoice month closes numbers sequence' });
    expect(search.specSources).toEqual({ found: ['bmad', 'tests'], lookedFor: ALL });
    expect((search.specItems as Item[]).map(i => `${i.kind} ${i.id} ${i.file}:${i.line}`).sort()).toEqual([
      'decision bmad:_bmad-output/epic-invoices/arch-epic-invoices/arch-epic-invoices/AD-1 _bmad-output/epic-invoices/arch-epic-invoices/arch-epic-invoices.md:5',
      'requirement bmad:_bmad-output/epic-invoices/epic-invoices/E01-REQ-01 _bmad-output/epic-invoices/epic-invoices.md:5',
      'task bmad:_bmad-output/epic-invoices/tickets/story-issue-invoice/E01-REQ-01 _bmad-output/epic-invoices/tickets/story-issue-invoice.md:5',
      'task bmad:_bmad-output/epic-invoices/tickets/story-issue-invoice/verify-1 _bmad-output/epic-invoices/tickets/story-issue-invoice.md:7',
    ]);
    const orient = await call('orient', root, { task: 'issue one invoice per workspace when a month closes' });
    expect(orient.specSources).toEqual({ found: ['bmad', 'tests'], lookedFor: ALL });
    expect((orient.specItems as Item[]).every(i => i.source === 'bmad')).toBe(true);
    // A BMAD architecture decision is found text, not a decision that governs code.
    const claim = await call('verify_claim', root, { kind: 'decision-governed', subject: 'chargeCard' });
    expect(claim.verdict).toBe('refuted');
    expect((claim.receipt as { governing: unknown[] }).governing).toEqual([]);
  }, 180_000);

  it('plain Markdown: only sentences with an upper-case key word or the EARS shape, from a file with 3 or more', async () => {
    const root = await newRepo(MARKDOWN);
    const search = await call('search_specs', root, { query: 'gateway declined card timeout reason install node' });
    expect(search.specSources).toEqual({ found: ['markdown-requirements', 'tests'], lookedFor: ALL });
    const items = search.specItems as Item[];
    expect(items.filter(i => i.source === 'markdown-requirements').map(i => `${i.file}:${i.line} ${i.text}`).sort()).toEqual([
      'docs/payments.md:3 The gateway MUST decline an expired card.',
      'docs/payments.md:3 The gateway SHOULD retry a timeout once.',
      'docs/payments.md:5 WHEN a charge is declined, the checkout page shall show the reason.',
    ]);
    // The README's lower-case "you must install Node" is not a requirement, and is not listed.
    expect(JSON.stringify(items)).not.toContain('install');
  }, 180_000);

  it('tests alone are never a spec source, and their titles are still served as test intent', async () => {
    const root = await newRepo({});
    const orient = await call('orient', root, { task: 'retries a declined card' });
    expect(orient.specSources).toEqual({ found: [], lookedFor: ALL });
    expect(orient.specItems).toEqual([
      { source: 'tests', kind: 'test-intent', id: 'tests:src/billing.test.ts/L5', text: 'retries a declined card once', file: 'src/billing.test.ts', line: 5, matchedTerms: ['retries', 'declined', 'card'] },
    ]);
    const search = await call('search_specs', root, { query: 'billing fixture' });
    expect(search).toMatchObject({ count: 0, results: [], reason: 'no-spec-source', lookedFor: ALL });
    expect('specSources' in search).toBe(false);
    // The title inside the template string is fixture text, not a test: it is never listed.
    expect((search.specItems as Item[]).map(i => i.text)).toEqual(['billing']);
  }, 180_000);

  it('a repository with OpenSpec and the other layouts reports all of them, in order', async () => {
    const root = await newRepo({ ...OPENSPEC, ...SPEC_KIT, ...BMAD, ...MARKDOWN, 'docs/adr/0001-queue.md': '# 1. Queue each refund\n\n## Status\n\nAccepted\n\n## Decision\n\nA refund is queued.\n' });
    const orient = await call('orient', root, { task: 'refund a paid order' });
    // Test titles are read only where there is no OpenSpec corpus.
    expect(orient.specSources).toEqual({ found: ['openspec', 'spec-kit', 'bmad', 'adr', 'markdown-requirements'], lookedFor: ALL.slice(0, 5) });
    expect((orient.specItems as Item[]).some(i => i.source === 'tests')).toBe(false);
    expect((orient.adrItems as Array<{ id: string }>).map(i => i.id)).toEqual(['adr:docs/adr/0001-queue']);
  }, 180_000);

  it('a repository with only OpenSpec gets the same bytes as with these sources switched off', async () => {
    const root = await newRepo(OPENSPEC);
    // The lease token is a new random value on every call; nothing else may differ.
    const answers = async () => JSON.stringify([
      await call('orient', root, { task: 'charge a card and retry once' }),
      await call('search_specs', root, { query: 'charge card' }),
      await call('search_specs', root, { query: 'retries a declined card install node' }),
    ]).replace(/"leaseToken":"lt_[0-9a-f]+"/g, '"leaseToken":"lt"');
    const on = await answers();
    intentSources.off = true;
    const off = await answers();
    expect(on).toBe(off);
    for (const field of ['"specItems"', '"specItemsMatched"', '"specSources"', '"notAssessed"', '"adrItems"']) expect(on).not.toContain(field);
  }, 180_000);

  it('a file that is found and not read is named in notAssessed, never dropped', async () => {
    const root = await newRepo({ ...SPEC_KIT, 'specs/002-binary/spec.md': '- **FR-001**: System MUST be read\n' });
    await writeFile(join(root, 'specs/002-binary/spec.md'), Buffer.from([0x2d, 0x20, 0, 0]));
    const search = await call('search_specs', root, { query: 'refund' });
    expect(search.notAssessed).toEqual([{ source: 'spec-kit', file: 'specs/002-binary/spec.md', reason: 'binary content (NUL byte): not read' }]);
    const boundary = search.confidenceBoundary as { complete?: boolean } | undefined;
    if (boundary) expect(boundary.complete).not.toBe(true);
  }, 180_000);
});
