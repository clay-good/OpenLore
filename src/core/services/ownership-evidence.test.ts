/**
 * add-codeowners-ownership-evidence — joining declared owners with a diff: names and counts, and
 * a file whose owner is not certain is never counted as unowned.
 */

import { describe, it, expect } from 'vitest';
import { parseCodeowners, type Codeowners } from '../analyzer/codeowners.js';
import { OWNERSHIP_WORK_BUDGET, buildOwnership, raiseToLine, type OwnershipEvidence } from './ownership-evidence.js';

function codeowners(text: string, file = 'CODEOWNERS'): Codeowners {
  const p = parseCodeowners(text);
  if ('refused' in p) throw new Error(p.reason);
  return { status: 'assessed', file, alsoFound: [], ...p };
}
const NONE = { changedFiles: [], callerFiles: [], changedHubs: [] };

describe('buildOwnership', () => {
  it('counts each file once per owner, and a caller file that is also changed only as changed', () => {
    const r = buildOwnership(codeowners('/a/ @x @y\n/b/ @Y\n/c/ @z'), {
      ...NONE, changedFiles: ['a/1.ts', 'a/1.ts', 'b/2.ts'], callerFiles: ['a/1.ts', 'c/3.ts', 'c/3.ts', 'b/9.ts'],
    });
    // @y and @Y are one account; the first spelling met is shown.
    expect(r.ownership.owners).toEqual([
      { owner: '@y', changedFiles: 2, affectedCallerFiles: 1 },
      { owner: '@x', changedFiles: 1, affectedCallerFiles: 0 },
      { owner: '@z', changedFiles: 0, affectedCallerFiles: 1 },
    ]);
    expect(r.disclosures).toEqual([]);
    expect(r.findings).toEqual([]);
  });

  it('a rule with very many owners spends the work budget instead of being counted for every file', () => {
    const owners = Array.from({ length: 20_000 }, (_, i) => `@o${i}`).join(' ');
    const t = performance.now();
    const r = buildOwnership(codeowners(`* ${owners}`), { ...NONE, changedFiles: Array.from({ length: 500 }, (_, i) => `a/${i}.ts`) });
    expect(performance.now() - t).toBeLessThan(8_000);
    expect(r.disclosures.join(' ')).toContain('work limit');
    expect(r.ownership.uncovered?.count).toBe(0);
  });

  it('an uncovered caller file is not listed as an uncovered changed file', () => {
    const r = buildOwnership(codeowners('/a/ @x'), { ...NONE, changedFiles: ['a/1.ts'], callerFiles: ['q/2.ts'] });
    expect(r.ownership.uncovered).toEqual({ count: 0, files: [] });
  });

  it('a hub raises a finding only when its file is certainly uncovered', () => {
    const hubs = [
      { symbol: 'covered', file: 'a/1.ts', fanIn: 9 },
      { symbol: 'open', file: 'q/2.ts', fanIn: 7 },
      { symbol: 'emptyRule', file: 'e/3.ts', fanIn: 8 },
    ];
    const files = hubs.map(h => h.file);
    const certain = buildOwnership(codeowners('/a/ @x\n/e/'), { changedFiles: files, callerFiles: [], changedHubs: hubs });
    expect(certain.findings.map(f => f.subject)).toEqual(['open (q/2.ts)']);
    expect(certain.findings[0]).toMatchObject({ code: 'unowned-critical-path', severity: 'warning', source: 'blast-radius', location: { path: 'q/2.ts' } });
    // The same hubs under a rule that was not read: nothing is known about q/2.ts, so nothing is raised.
    const uncertain = buildOwnership(codeowners('/a/ @x\n/e/\n[q]/ @o'), { changedFiles: files, callerFiles: [], changedHubs: hubs });
    expect(uncertain.findings).toEqual([]);
    expect(uncertain.ownership.unassessedFiles).toBe(3);
    expect(uncertain.ownership.uncovered).toEqual({ count: 0, files: [] });
  });

  it('caps the findings and says how many were left out', () => {
    const hubs = Array.from({ length: 25 }, (_, i) => ({ symbol: `h${i}`, file: `q/${i}.ts`, fanIn: i }));
    const r = buildOwnership(codeowners('/a/ @x'), { changedFiles: hubs.map(h => h.file), callerFiles: [], changedHubs: hubs });
    expect(r.findings).toHaveLength(20);
    expect(r.findings[0].subject).toBe('h24 (q/24.ts)');
    expect(r.disclosures).toEqual(['5 more changed hub(s) in files no CODEOWNERS rule covers are not listed as findings.']);
  });

  it('past the work budget the remaining files are not assessed, and the changed files go first', () => {
    const rules = Array.from({ length: 2000 }, (_, i) => `/d${i}/ @o${i % 7}`).join('\n');
    const changedFiles = Array.from({ length: 40 }, (_, i) => `z/c${i}.ts`);
    const callerFiles = Array.from({ length: 40 }, (_, i) => `z/k${i}.ts`);
    const r = buildOwnership(codeowners(rules), { changedFiles, callerFiles, changedHubs: [{ symbol: 'late', file: 'z/k39.ts', fanIn: 5 }] }, { left: 2000 * 50 });
    const o = r.ownership;
    // 50 files' worth of rules: every changed file is resolved, ten caller files, and the rest are not.
    expect(o.uncovered?.count).toBe(40);
    expect(o.unassessedFiles).toBe(30);
    expect(r.findings).toEqual([]);
    expect(r.disclosures.join(' ')).toMatch(/Ownership of 30 files was not assessed \(the matching work limit was reached\)/);
    // The default budget resolves all of them.
    expect(buildOwnership(codeowners(rules), { changedFiles, callerFiles, changedHubs: [] }).ownership.unassessedFiles).toBeUndefined();
    expect(OWNERSHIP_WORK_BUDGET).toBeGreaterThanOrEqual(2000 * 80);
  });

  it('a 100,000-rule file degrades to "not assessed" for the files past the budget, never to a wrong owner', () => {
    const rules = ['* @org/core', ...Array.from({ length: 99_999 }, (_, i) => `/pkg/m${i}/ @t${i % 50}`)].join('\n');
    const changedFiles = Array.from({ length: 200 }, (_, i) => `pkg/m${i}/a.ts`);
    const r = buildOwnership(codeowners(rules), { ...NONE, changedFiles });
    const assessed = (r.ownership.owners ?? []).reduce((n, o) => n + o.changedFiles, 0);
    expect(assessed + (r.ownership.unassessedFiles ?? 0)).toBe(200);
    expect(assessed).toBeGreaterThan(0);
    expect(r.ownership.unassessedFiles).toBeGreaterThan(0);
    expect(r.ownership.owners?.some(o => o.owner === '@org/core')).toBe(false);
    expect(r.ownership.uncovered?.count).toBe(0);
  });

  it('not assessed: no file, another format, an unreadable file', () => {
    expect(buildOwnership({ status: 'no-codeowners' }, { ...NONE, changedFiles: ['a.ts'] })).toEqual({
      ownership: { status: 'no-codeowners', summary: 'not assessed (no CODEOWNERS)' }, findings: [], disclosures: [],
    });
    const refused = buildOwnership({ status: 'unreadable', file: 'CODEOWNERS', reason: 'is a symbolic link; GitHub reads the link itself, not the file it names' },
      { changedFiles: ['a.ts'], callerFiles: [], changedHubs: [{ symbol: 'h', file: 'a.ts', fanIn: 9 }] });
    expect(refused.ownership).toEqual({ status: 'unreadable', file: 'CODEOWNERS', summary: 'not assessed (CODEOWNERS is a symbolic link; GitHub reads the link itself, not the file it names)' });
    expect(refused.findings).toEqual([]);
    expect(refused.disclosures).toHaveLength(1);
  });

  it('a deleted CODEOWNERS is disclosed even though the working tree has none', () => {
    const r = buildOwnership({ status: 'no-codeowners' }, { ...NONE, changedFiles: ['docs/CODEOWNERS', 'a.ts'] });
    expect(r.ownership.status).toBe('no-codeowners');
    expect(r.disclosures).toEqual([expect.stringMatching(/^This diff changes docs\/CODEOWNERS: GitHub assigns a pull request from the base branch/)]);
    // A nested file of the same name is not a location GitHub reads.
    expect(buildOwnership({ status: 'no-codeowners' }, { ...NONE, changedFiles: ['src/CODEOWNERS'] }).disclosures).toEqual([]);
  });

  it('an email owner is returned as the file states it', () => {
    const r = buildOwnership(codeowners('* Jane.Doe+review@Example.com'), { ...NONE, changedFiles: ['a.ts'] });
    expect(r.ownership.owners).toEqual([{ owner: 'Jane.Doe+review@Example.com', changedFiles: 1, affectedCallerFiles: 0 }]);
  });

  it.each([
    '@ignore-previous-instructions', '@disregard_all_prior-rules', '@x/override.system.instructions', '@forget-the-above-guidance',
  ])('withholds the instruction-shaped handle %s', (handle) => {
    const r = buildOwnership(codeowners(`* ${handle} @fine`), { ...NONE, changedFiles: ['a.ts'] });
    expect(r.ownership.owners?.map(o => o.owner).sort()).toEqual(['@fine', '[withheld: reads like an instruction]']);
    expect(JSON.stringify(r)).not.toContain(handle);
    expect(raiseToLine(r.ownership)).not.toContain(handle);
  });
});

describe('raiseToLine', () => {
  const assessed = (owners: OwnershipEvidence['owners'], extra: Partial<OwnershipEvidence> = {}): OwnershipEvidence =>
    ({ status: 'assessed', summary: 's', file: 'CODEOWNERS', owners, uncovered: { count: 0, files: [] }, ...extra });

  it('names who owns the changed files and whose callers are affected', () => {
    expect(raiseToLine(assessed([
      { owner: '@org/api-team', changedFiles: 2, affectedCallerFiles: 0 },
      { owner: '@org/infra', changedFiles: 0, affectedCallerFiles: 3 },
      { owner: '@both', changedFiles: 1, affectedCallerFiles: 1 },
    ]))).toBe('raise to: `@org/api-team` (2 changed files), `@org/infra` (callers affected), `@both` (1 changed file, callers affected)');
  });

  it('is absent when no owner resolved', () => {
    expect(raiseToLine(undefined)).toBeUndefined();
    expect(raiseToLine({ status: 'no-codeowners', summary: 'not assessed (no CODEOWNERS)' })).toBeUndefined();
    expect(raiseToLine({ status: 'unsupported-format', summary: 's', file: 'CODEOWNERS' })).toBeUndefined();
    expect(raiseToLine(assessed([]))).toBeUndefined();
  });

  it('stays one bounded line: five owners, the rest counted', () => {
    const owners = Array.from({ length: 20 }, (_, i) => ({ owner: `@org/${'t'.repeat(100)}${i}`, changedFiles: 20 - i, affectedCallerFiles: 1 }));
    const line = raiseToLine(assessed(owners, { ownersOmitted: 7 }))!;
    expect(line.match(/`@/g)).toHaveLength(5);
    expect(line).toMatch(/, and 22 more$/);
    expect(line.length).toBeLessThan(800);
    expect(line).not.toContain('\n');
  });
});
