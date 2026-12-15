/**
 * End-to-end proof for the ADR-folder spec source (change: spec-framework-neutrality, group 8).
 *
 * A real `git init` repository with code and a `docs/adr` folder and no other spec source, a real
 * `openlore analyze` index, and each answer reached as an agent reaches it, through `dispatchTool`:
 * `orient` and `search_specs` return ADR items and name `adr` as the source found, and
 * `verify_claim` `decision-governed` lists the ADR as found and not anchored, never as governing.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { dispatchTool } from '../services/tool-dispatch.js';
import { openloreInit } from '../../api/init.js';
import { openloreAnalyze } from '../../api/analyze.js';
import { OPENLORE_DIR } from '../../constants.js';

const repos: string[] = [];
afterEach(async () => {
  await Promise.all(repos.splice(0).map(r => rm(r, { recursive: true, force: true })));
});

const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });

async function write(root: string, rel: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, rel)), { recursive: true });
  await writeFile(join(root, rel), content);
}

const ADR_NYGARD = '# 1. Charge cards through the payment gateway\n\n## Status\n\nAccepted\n\n## Context\n\nCards fail often.\n\n## Decision\n\nEvery card charge goes through `chargeCard`, which retries once.\n\n## Consequences\n\nOne place to change.\n';
const ADR_MADR = '---\nstatus: proposed\n---\n# Store invoices in PostgreSQL\n\n## Context and Problem Statement\n\nInvoices need transactions.\n\n## Decision Outcome\n\nChosen option: "PostgreSQL", because invoices need transactions.\n';

async function newRepo(extra: Record<string, string> = {}, adrs = true): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'openlore-adr-e2e-'));
  repos.push(root);
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.name', 'OpenLore Test']);
  git(root, ['config', 'user.email', 'test@openlore.local']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  await write(root, '.gitignore', '.openlore/\n');
  await write(root, 'src/billing.ts', 'export function chargeCard(amount: number): number {\n  return retryOnce(amount);\n}\n\nfunction retryOnce(amount: number): number {\n  return amount;\n}\n');
  if (adrs) {
    await write(root, 'docs/adr/0001-charge-cards.md', ADR_NYGARD);
    await write(root, 'docs/decisions/0002-invoices.md', ADR_MADR);
  }
  for (const [rel, content] of Object.entries(extra)) await write(root, rel, content);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'baseline', '--no-gpg-sign']);
  await openloreInit({ rootPath: root });
  await openloreAnalyze({ rootPath: root, force: true });
  return root;
}

const call = async (name: string, root: string, args: Record<string, unknown> = {}) =>
  await dispatchTool(name, { directory: root, ...args }, root) as Record<string, unknown>;

async function docsHash(root: string): Promise<string> {
  const hash = createHash('sha256');
  for (const folder of ['docs/adr', 'docs/decisions']) {
    for (const name of (await readdir(join(root, folder))).sort()) hash.update(`${folder}/${name}\0`).update(await readFile(join(root, folder, name)));
  }
  return hash.digest('hex');
}

describe('a repository whose only written intent is an ADR folder', () => {
  it('orient, search_specs and verify_claim answer from the ADR files, and write nothing', async () => {
    const root = await newRepo();
    const before = await docsHash(root);
    // First run made no spec folder, so `adr` is the only source there is to find.
    expect(existsSync(join(root, 'openspec'))).toBe(false);

    const orient = await call('orient', root, { task: 'retry the card charge in the payment gateway' });
    expect(orient.error).toBeUndefined();
    expect(orient.specSources).toEqual({ found: ['adr'], lookedFor: ['openspec', 'spec-kit', 'bmad', 'adr', 'markdown-requirements', 'tests'] });
    expect(orient.specDomains).toEqual([]);
    expect(orient.adrItems).toEqual([expect.objectContaining({
      id: 'adr:docs/adr/0001-charge-cards', title: '1. Charge cards through the payment gateway', status: 'Accepted',
      decision: 'Every card charge goes through `chargeCard`, which retries once.',
      file: 'docs/adr/0001-charge-cards.md', line: 1, decisionLine: 13, shape: 'nygard',
    })]);
    expect('notAssessed' in orient).toBe(false);

    const search = await call('search_specs', root, { query: 'invoices postgresql' });
    expect(search.error).toBeUndefined();
    expect(search.specSources).toEqual({ found: ['adr'], lookedFor: ['openspec', 'spec-kit', 'bmad', 'adr', 'markdown-requirements', 'tests'] });
    expect('reason' in search).toBe(false);
    expect(search.adrItems).toEqual([expect.objectContaining({
      id: 'adr:docs/decisions/0002-invoices', title: 'Store invoices in PostgreSQL', status: 'proposed',
      decision: 'Chosen option: "PostgreSQL", because invoices need transactions.',
      file: 'docs/decisions/0002-invoices.md', line: 4, decisionLine: 12, shape: 'madr', matchedTerms: ['invoices', 'postgresql'],
    })]);

    const claim = await call('verify_claim', root, { kind: 'decision-governed', subject: 'chargeCard' });
    expect(claim.error).toBeUndefined();
    expect(claim.verdict).toBe('refuted');
    const receipt = claim.receipt as { governing: unknown[]; notGoverning: unknown[] };
    expect(receipt.governing).toEqual([]);
    expect(receipt.notGoverning).toEqual([{ kind: 'adr', id: 'adr:docs/adr/0001-charge-cards', why: 'found in ADR folder, not anchored', file: 'docs/adr/0001-charge-cards.md', line: 13 }]);
    expect(String(claim.reason)).toContain('found in ADR folder, not anchored');

    // A symbol no ADR names: nothing about ADRs is said.
    const other = await call('verify_claim', root, { kind: 'decision-governed', subject: 'retryOnce' });
    expect(other.verdict).toBe('refuted');
    expect(String(other.reason)).not.toContain('ADR');

    expect(await docsHash(root)).toBe(before);
    expect(existsSync(join(root, 'openspec'))).toBe(false);
  }, 180_000);

  it('with no ADR folder and no other source, both tools say none was found and name what they looked for', async () => {
    const root = await newRepo({}, false);
    const orient = await call('orient', root, { task: 'retry the card charge' });
    expect(orient.specSources).toEqual({ found: [], lookedFor: ['openspec', 'spec-kit', 'bmad', 'adr', 'markdown-requirements', 'tests'] });
    expect('adrItems' in orient).toBe(false);
    const search = await call('search_specs', root, { query: 'card charge' });
    expect(search).toMatchObject({ count: 0, results: [], reason: 'no-spec-source', lookedFor: ['openspec', 'spec-kit', 'bmad', 'adr', 'markdown-requirements', 'tests'], coverage: { verdict: 'uncovered' } });
    expect('adrItems' in search).toBe(false);
    expect('specSources' in search).toBe(false);
    const claim = await call('verify_claim', root, { kind: 'decision-governed', subject: 'chargeCard' });
    expect(claim.verdict).toBe('refuted');
    expect(String(claim.reason)).not.toContain('ADR');
    expect((claim.receipt as Record<string, unknown>).notGoverning).toBeUndefined();
  }, 180_000);

  it('a configured `adrPaths` folder is read, and one that leaves the repository is named and not read', async () => {
    const root = await newRepo({ 'architecture/decisions/0003-queue.md': '# 3. Use a queue for webhooks\n\n## Status\n\nAccepted\n\n## Decision\n\nWebhooks are queued.\n' });
    const outside = await mkdtemp(join(tmpdir(), 'openlore-adr-outside-'));
    repos.push(outside);
    await write(outside, '0009-secret.md', '# 9. Secret webhooks outside\n\n## Decision\n\nleak\n');
    const configPath = join(root, OPENLORE_DIR, 'config.json');
    const config = JSON.parse(await readFile(configPath, 'utf-8')) as Record<string, unknown>;
    await writeFile(configPath, JSON.stringify({ ...config, adrPaths: ['architecture/decisions', outside, '../..'] }, null, 2));

    const search = await call('search_specs', root, { query: 'webhooks queue' });
    expect((search.adrItems as Array<{ id: string }>).map(i => i.id)).toEqual(['adr:architecture/decisions/0003-queue']);
    expect(search.notAssessed).toEqual([
      { source: 'adr', file: 'adrPaths[1]', reason: 'not a folder path inside the repository (absolute, empty, the repository root, or with ".."): ignored' },
      { source: 'adr', file: 'adrPaths[2]', reason: 'not a folder path inside the repository (absolute, empty, the repository root, or with ".."): ignored' },
    ]);
    expect(JSON.stringify(search)).not.toContain('Secret');
  }, 180_000);
});
