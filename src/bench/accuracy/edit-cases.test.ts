import { describe, expect, it } from 'vitest';
import { applyEditCase, EDIT_CASES, judgeEditCase, ORDERS_SERVICE, type EditCase } from './edit-cases.js';
import { receiptCodes } from './edit-replay.js';
import { seededOrder, seededRank } from './sample.js';

describe('the edit replay fixture', () => {
  it('holds 17 breaks and 11 harmless edits, each id once', () => {
    expect(EDIT_CASES.filter(c => c.kind === 'break')).toHaveLength(17);
    expect(EDIT_CASES.filter(c => c.kind === 'harmless')).toHaveLength(11);
    expect(new Set(EDIT_CASES.map(c => c.id)).size).toBe(28);
  });

  it('every break names at least one code, and no harmless edit names any', () => {
    for (const c of EDIT_CASES) expect(c.expected.length > 0, c.id).toBe(c.kind === 'break');
  });

  it('no break expects a check that every receipt carries, which would make it pass on anything (round 1 review)', () => {
    const always = ['blast_radius', 'structural_diff'];
    for (const c of EDIT_CASES) expect(c.expected.filter(code => always.includes(code)), c.id).toEqual([]);
  });

  it('every break the stop must hand back names the item the hand-back must mention (round 1 review)', () => {
    for (const c of EDIT_CASES.filter(x => x.kind === 'break')) {
      if (c.handBack === false) expect(c.mentions, c.id).toBeUndefined();
      else for (const m of typeof c.mentions === 'string' ? [c.mentions] : c.mentions ?? ['']) expect(m.trim().length, c.id).toBeGreaterThan(3);
    }
  });

  it('every edit applies to the base files and changes them', () => {
    for (const c of EDIT_CASES) {
      const out = applyEditCase(ORDERS_SERVICE, c);
      for (const [rel, text] of Object.entries(out)) expect(text, `${c.id} ${rel}`).not.toBe(ORDERS_SERVICE[rel]);
    }
  });

  it('records the answer-key correction the task names', () => {
    const byId = new Map(EDIT_CASES.map(c => [c.id, c]));
    expect(byId.get('export-removed')!.expected).toContain('export-visibility-reduced');
    expect(byId.get('required-param-added')!.expected).toContain('param-became-required');
  });

  it('refuses an edit whose text is not in the file, so a fixture change cannot make a case vacuous', () => {
    const bad: EditCase = { id: 'x', kind: 'break', expected: ['c'], steps: [{ file: 'src/rules.ts', from: 'no such text', to: '' }] };
    expect(() => applyEditCase(ORDERS_SERVICE, bad)).toThrow(/is not in src\/rules\.ts/);
    expect(() => applyEditCase(ORDERS_SERVICE, { ...bad, steps: [{ file: 'missing.ts', from: 'a', to: 'b' }] })).toThrow(/not a fixture file/);
  });

  it('applies steps in order on the edited text, and creates new files', () => {
    const c = EDIT_CASES.find(x => x.id === 'new-module')!;
    const out = applyEditCase(ORDERS_SERVICE, c);
    expect(out['src/domain/tax.ts']).toContain('export function tax');
    expect(out['src/report.ts']).toContain("import { tax } from './domain/tax.js';");
    expect(out['src/report.ts']).toContain('tax(lineTotal({ sku, qty }))');
  });
});

describe('judgeEditCase', () => {
  const brk: EditCase = { id: 'b', kind: 'break', expected: ['export-removed', 'export-visibility-reduced'], mentions: 'discount', steps: [] };
  const ok: EditCase = { id: 'h', kind: 'harmless', expected: [], steps: [] };

  it('passes a break that is reported with an expected code and handed back', () => {
    expect(judgeEditCase(brk, { codes: ['blast_radius', 'export-visibility-reduced'], handedBack: true, handBackText: '- exported discount …' })).toEqual({ pass: true });
  });
  it('fails a break handed back for some other item (round 1 review)', () => {
    expect(judgeEditCase(brk, { codes: ['export-removed'], handedBack: true, handBackText: '- unitPrice changed …' }))
      .toEqual({ pass: false, failure: 'wrong-item', why: 'the stop handed back an edit, but not about discount' });
  });
  it('fails a break reported with another code, or not handed back', () => {
    expect(judgeEditCase(brk, { codes: ['blast_radius'], handedBack: true, handBackText: 'discount' })).toMatchObject({ pass: false, failure: 'missing-code' });
    expect(judgeEditCase(brk, { codes: ['export-removed'], handedBack: false, handBackText: '' })).toMatchObject({ failure: 'not-handed-back', why: 'reported, but the stop did not hand it back' });
  });
  it('does not require a hand-back for a break that is advisory by design', () => {
    expect(judgeEditCase({ ...brk, handBack: false }, { codes: ['export-removed'], handedBack: false, handBackText: '' })).toEqual({ pass: true });
  });
  it('fails a harmless edit only when it is handed back', () => {
    expect(judgeEditCase(ok, { codes: ['blast_radius', 'structural_diff'], handedBack: false, handBackText: '' })).toEqual({ pass: true });
    expect(judgeEditCase(ok, { codes: ['export-renamed'], handedBack: true, handBackText: 'x' })).toMatchObject({ pass: false, failure: 'handed-back' });
  });
});

describe('receiptCodes', () => {
  it('takes findings, item finding codes, and the check of an item with no finding', () => {
    expect(receiptCodes({
      findings: [{ code: 'contract-breaking' }],
      items: [{ check: 'env_declarations' }, { check: 'public_surface', finding: { code: 'export-renamed' } }],
    })).toEqual(['contract-breaking', 'env_declarations', 'export-renamed']);
  });
});

describe('seeded sampling', () => {
  it('orders by id alone, so a function absent from one index does not move the others', () => {
    const a = seededOrder(['x', 'y', 'z', 'w'], s => s, 1);
    const b = seededOrder(['x', 'z', 'w'], s => s, 1);
    expect(a.filter(s => s !== 'y')).toEqual(b);
  });
  it('is fixed for a seed and changes with it', () => {
    expect(seededRank(1, 'src/a.ts::f')).toBe(seededRank(1, 'src/a.ts::f'));
    expect(seededRank(1, 'src/a.ts::f')).not.toBe(seededRank(2, 'src/a.ts::f'));
  });
});
