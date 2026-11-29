import { describe, expect, it } from 'vitest';

import { addedSecrets, introducedCycles, type ImportEdgeDelta } from './diff-structure-checks.js';
import { detectSelfIdentifyingSecrets } from './secret-redaction.js';

/** A delta from a working-tree adjacency list and the edges the diff added. */
function delta(head: Record<string, Array<string | [string, 'type']>>, added: Array<[string, string] | [string, string, 'type']>): ImportEdgeDelta {
  const adj: ImportEdgeDelta['head'] = new Map();
  for (const [from, tos] of Object.entries(head)) {
    adj.set(from, new Map(tos.map((t): [string, { typeOnly: boolean }] => (Array.isArray(t) ? [t[0], { typeOnly: true }] : [t, { typeOnly: false }]))));
  }
  return {
    head: adj,
    added: added.map(([from, to, t]) => ({ from, to, typeOnly: t === 'type' })),
    nodes: [...new Set([...Object.keys(head), ...Object.values(head).flat().map(t => (Array.isArray(t) ? t[0] : t))])].sort(),
    notAssessed: [],
  };
}

describe('introducedCycles (cycle-introduced)', () => {
  it('names the cycle an added edge closes, starting at its smallest file', () => {
    const r = introducedCycles(delta({ 'src/a.ts': ['src/b.ts'], 'src/b.ts': ['src/a.ts'] }, [['src/b.ts', 'src/a.ts']]));
    expect(r.findings.map(f => [f.code, f.subject, f.severity])).toEqual([['cycle-introduced', 'src/a.ts → src/b.ts → src/a.ts', 'warning']]);
  });

  it('a cycle made only of base edges is never reported, even beside an added edge', () => {
    // c ↔ d is at the base; the diff adds a → c, which closes nothing.
    const r = introducedCycles(delta({ 'src/a.ts': ['src/c.ts'], 'src/c.ts': ['src/d.ts'], 'src/d.ts': ['src/c.ts'] }, [['src/a.ts', 'src/c.ts']]));
    expect(r.findings).toEqual([]);
  });

  it('a longer base path closed by one added edge is one cycle, the shortest one', () => {
    const r = introducedCycles(delta({
      'src/a.ts': ['src/b.ts', 'src/x.ts'], 'src/b.ts': ['src/c.ts'], 'src/x.ts': ['src/y.ts'], 'src/y.ts': ['src/c.ts'], 'src/c.ts': ['src/a.ts'],
    }, [['src/c.ts', 'src/a.ts']]));
    expect(r.findings.map(f => f.subject)).toEqual(['src/a.ts → src/b.ts → src/c.ts → src/a.ts']);
  });

  it('two added edges of one cycle report it once', () => {
    const r = introducedCycles(delta({ 'src/a.ts': ['src/b.ts'], 'src/b.ts': ['src/a.ts'] }, [['src/a.ts', 'src/b.ts'], ['src/b.ts', 'src/a.ts']]));
    expect(r.findings).toHaveLength(1);
  });

  it('a type-only import closes no runtime cycle', () => {
    expect(introducedCycles(delta({ 'src/a.ts': ['src/b.ts'], 'src/b.ts': [['src/a.ts', 'type']] }, [['src/b.ts', 'src/a.ts', 'type']])).findings).toEqual([]);
    // The added edge is runtime, but the way back is type-only.
    expect(introducedCycles(delta({ 'src/a.ts': [['src/b.ts', 'type']], 'src/b.ts': ['src/a.ts'] }, [['src/b.ts', 'src/a.ts']])).findings).toEqual([]);
  });

  it('caps the list and counts the rest', () => {
    const head: Record<string, string[]> = {};
    const added: Array<[string, string]> = [];
    for (let i = 0; i < 25; i++) {
      head[`m${i}/a.ts`] = [`m${i}/b.ts`];
      head[`m${i}/b.ts`] = [`m${i}/a.ts`];
      added.push([`m${i}/b.ts`, `m${i}/a.ts`]);
    }
    const r = introducedCycles(delta(head, added));
    expect(r.findings).toHaveLength(20);
    expect(r.omitted).toBe(5);
  });
});

describe('detectSelfIdentifyingSecrets', () => {
  const gh = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
  const anthropic = ['sk', '-ant-', 'api03-abcdefghijklmnopqrstuv'].join('');

  it('finds a provider key by its shape, once, and never returns its text', () => {
    const found = detectSelfIdentifyingSecrets(`const a = '${gh}'; const b = "${anthropic}";`);
    expect(found.map(f => f.kind)).toEqual(['api-key', 'api-key']);
    expect(JSON.stringify(found)).not.toContain('A1b2C3');
  });

  it('a match must start a token: a longer word that contains the shape is not a key', () => {
    expect(detectSelfIdentifyingSecrets('const name = "risk-assessment-component-name-long";')).toEqual([]);
    expect(detectSelfIdentifyingSecrets(`x${gh}`)).toEqual([]);
  });

  it('name-based patterns are not used: a variable named token is not a credential', () => {
    expect(detectSelfIdentifyingSecrets('const password = this.passwordFromConfig;')).toEqual([]);
    expect(detectSelfIdentifyingSecrets("headers: { Authorization: `Bearer ${this.apiToken}` }")).toEqual([]);
  });

  it('recognizes an AWS access key id and a private-key block', () => {
    expect(detectSelfIdentifyingSecrets(`id = ${['AKIA', 'ABCDEFGHIJKLMNOP'].join('')}`).map(f => f.kind)).toEqual(['cloud-credential']);
    expect(detectSelfIdentifyingSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----').map(f => f.kind)).toEqual(['private-key']);
  });
});

describe('addedSecrets (secret-added)', () => {
  const key = ['gh', 'p_', 'Zq7RtY2vX9mK4pL8nB3cD6fG1hJ5kW0sA2eU'].join('');

  it('names file, line, and kind, never the value; skips test files and says so', () => {
    const added = new Map([
      ['src/k.ts', [{ line: 1, text: 'export const x = 1;' }, { line: 2, text: `export const t = '${key}';` }]],
      ['src/k.test.ts', [{ line: 4, text: `const fixture = '${key}';` }]],
    ]);
    const r = addedSecrets(added, f => f.endsWith('.test.ts'));
    expect(r.findings.map(f => [f.code, f.subject, f.discriminator, f.location])).toEqual([['secret-added', 'src/k.ts:2', 'api-key', { path: 'src/k.ts', line: 2 }]]);
    expect(JSON.stringify(r)).not.toContain(key);
    expect(r.boundaries).toEqual(['Added lines in 1 test file(s) were not scanned for credentials.']);
  });

  it('a line too long to scan is disclosed, not read as clean', () => {
    const r = addedSecrets(new Map([['dist/app.js', [{ line: 1, text: 'x'.repeat(5000) }]]]), () => false);
    expect(r.findings).toEqual([]);
    expect(r.boundaries[0]).toContain('1 added line(s) over 4096 characters were not scanned');
  });
});
