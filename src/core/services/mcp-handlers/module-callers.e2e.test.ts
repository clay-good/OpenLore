/**
 * Module callers on a real analyzed repository (change: record-every-call-site, tasks 2.1–2.3).
 *
 * `src/rules.ts` builds an array at module level from ten calls, so its module caller has a high
 * fan-out and no caller: without each exclusion it would be listed as a god function, a low-risk
 * candidate, a coverage gap, and found by search. `src/orphan.ts` is imported by nothing and invoked
 * by no configuration, so the function only its module code calls is neither live nor dead.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleFindDeadCode } from './reachability.js';
import { handleVerifyClaim } from './claim-verification.js';
import { handleGetSubgraph, handleGetCriticalHubs, handleGetGodFunctions, handleGetLeafFunctions, handleGetLowRiskRefactorCandidates, handleAnalyzeImpact } from './graph.js';
import { handleReportCoverageGaps } from './coverage-gaps.js';
import { handleSearchCode } from './semantic.js';
import { handleGetLandmarks } from './landmarks.js';
import { EdgeStore } from '../edge-store.js';
import { _resetContextCacheForTesting } from './utils.js';
import { OPENLORE_ANALYSIS_REL_PATH } from '../../../constants.js';

const RULE_NAMES = Array.from({ length: 10 }, (_, i) => `rule${i}`);
const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', type: 'module' }),
  'src/checks.ts': RULE_NAMES.map(n => `export function ${n}(s: string): string {\n  return s + '${n}';\n}\n`).join('\n'),
  'src/rules.ts': [
    `import { ${RULE_NAMES.join(', ')} } from './checks.js';`,
    'export const RULES = [',
    ...RULE_NAMES.map(n => `  ${n}('x'),`),
    '];',
    '',
  ].join('\n'),
  'src/checks.test.ts': "import { rule1 } from './checks.js';\ndeclare const it: (n: string, f: () => void) => void;\nit('checks', () => { rule1('a'); });\n",
  // ifDeleted: `shared` is live through `target`, and unloaded module code reaches it through `helper2`.
  'src/del/entry.ts': "import { target } from './t.js';\nexport function main(): void {\n  target();\n}\n",
  'src/del/t.ts': 'export function target(): void {\n  shared();\n}\nfunction shared(): void {}\nexport function helper2(): void {\n  shared();\n}\n',
  'src/del/orphan.ts': "import * as T from './t.js';\nT.helper2();\n",
  // A file with no function passes loading on: the test loads consts.ts, which loads impl.ts.
  'src/chain/consts.ts': "import { B } from './impl.js';\nexport const C = B;\n",
  'src/chain/impl.ts': 'function bHelper(): number {\n  return 1;\n}\nexport const B = [bHelper()];\n',
  'src/chain/b.test.ts': "import { C } from './consts.js';\nexport function usesC(): unknown {\n  return C;\n}\n",
  // Python names called by another spelling or by convention (review round 2).
  'py/m.py': 'class Secret:\n    def __hidden(self):\n        return 1\n    def _repr_html_(self):\n        return "<b/>"\n\ndef entry():\n    s = Secret()\n    return s._Secret__hidden()\n\nif __name__ == "__main__":\n    entry()\n',
  'src/rules.test.ts': "import { RULES } from './rules.js';\nexport function countRules(): number {\n  return RULES.length;\n}\n",
  // Same file: a by-name import is a liveness root of its own.
  'src/orphan.ts': 'function onlyOrphanCalls(): number {\n  return 1;\n}\nonlyOrphanCalls();\n',
};

let root = '';
beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ol-module-callers-')));
  for (const [f, text] of Object.entries(FILES)) {
    mkdirSync(join(root, f, '..'), { recursive: true });
    writeFileSync(join(root, f), text);
  }
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env });
  const { openloreInit } = await import('../../../api/init.js');
  const { openloreAnalyze } = await import('../../../api/analyze.js');
  const { withLoggerOptions } = await import('../../../utils/logger.js');
  await withLoggerOptions({ quiet: true }, () => openloreInit({ rootPath: root }));
  execFileSync('git', ['add', '-A'], { cwd: root, env });
  execFileSync('git', ['commit', '-qm', 'fixture'], { cwd: root, env });
  await withLoggerOptions({ quiet: true }, () => openloreAnalyze({ rootPath: root, force: true }));
}, 120_000);
afterAll(() => {
  // Close the cached graph store first: Windows will not delete an open SQLite file.
  _resetContextCacheForTesting();
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const has = (v: unknown) => JSON.stringify(v).includes('<module>');

describe('module code is live when its file is loaded (task 2.3)', () => {
  it('a function called only from the module array of a file a test imports is not dead', async () => {
    const r = await handleFindDeadCode({ directory: root }) as { candidateDead: Array<{ name: string }> };
    const names = r.candidateDead.map(c => c.name);
    for (const n of RULE_NAMES) expect(names).not.toContain(n);
    const v = await handleVerifyClaim({ directory: root, kind: 'dead', subject: 'rule3' }) as { verdict: string };
    expect(v.verdict).toBe('refuted');
  });

  it('a function only the module code of an unloaded file calls is not assessed, never confirmed dead', async () => {
    const r = await handleFindDeadCode({ directory: root }) as { candidateDead: Array<{ name: string; confidence: string; reason: string }> };
    const c = r.candidateDead.find(x => x.name === 'onlyOrphanCalls');
    expect(c?.confidence).toBe('low');
    expect(c?.reason).toContain('called by module code in src/orphan.ts');
    expect(c?.reason).not.toContain('module-level code has no call-graph node'); // review round 3: no contradiction
    const v = await handleVerifyClaim({ directory: root, kind: 'dead', subject: 'onlyOrphanCalls' }) as { verdict: string; reason: string };
    expect(v.verdict).toBe('unverifiable');
    expect(v.reason).toContain('module code in src/orphan.ts');
    const s = await handleVerifyClaim({ directory: root, kind: 'safe-to-change', subject: 'onlyOrphanCalls' }) as { verdict: string };
    expect(s.verdict).not.toBe('confirmed');
  });
});

describe('review round 1: liveness', () => {
  it('a file imported through a file with no function is loaded, so its module code is live', async () => {
    const v = await handleVerifyClaim({ directory: root, kind: 'dead', subject: 'bHelper' }) as { verdict: string };
    expect(v.verdict).toBe('refuted');
  });

  it('ifDeleted does not list a function that unloaded module code still reaches', async () => {
    const r = await handleFindDeadCode({ directory: root, ifDeleted: 'target' }) as { becomesDeadIfDeleted: Array<{ name: string }> };
    expect(r.becomesDeadIfDeleted.map(n => n.name)).not.toContain('shared');
  });

  it('the refactor report does not call a function only module code calls unreachable', async () => {
    const { handleGetRefactorReport } = await import('./analysis.js');
    // The report lists only functions with an issue; before the fix all ten rules were `unreachable`.
    const r = await handleGetRefactorReport(root) as { stats: { unreachable: number }; priorities: Array<{ function?: string; name?: string; issues: string[] }> };
    const unreachable = r.priorities.filter(p => p.issues.includes('unreachable')).map(p => p.function ?? p.name);
    expect(unreachable.filter(n => /^rule\d$/.test(String(n)))).toEqual([]);
    expect(has(await handleGetRefactorReport(root))).toBe(false);
  });

  it('get_subgraph names module code, never `<module>`, in JSON and Mermaid', async () => {
    const json = await handleGetSubgraph(root, 'rule3', 'upstream');
    expect(JSON.stringify(json)).toContain('module code in src/rules.ts');
    expect(JSON.stringify(json)).not.toMatch(/"(name|caller)":"<module>"/);
    const mermaid = JSON.stringify(await handleGetSubgraph(root, 'rule3', 'upstream', 3, 'mermaid'));
    expect(mermaid).not.toContain('module code in src/rules.ts -->');
  });
});

describe('review round 2: Python names called without their name', () => {
  it('a name-mangled method and a `_repr_html_` hook are never confirmed dead or safe to change', async () => {
    for (const subject of ['__hidden', '_repr_html_']) {
      for (const kind of ['dead', 'safe-to-change'] as const) {
        const v = await handleVerifyClaim({ directory: root, kind, subject }) as { verdict: string };
        expect({ subject, kind, verdict: v.verdict }).not.toEqual({ subject, kind, verdict: 'confirmed' });
      }
    }
  });
});

describe('module code in a test file is the test file (review round 1)', () => {
  it('select_tests lists the test file once, by its file label, never as `<module>`', async () => {
    const { handleSelectTests } = await import('./test-impact.js');
    const r = await handleSelectTests({ directory: root, changedSymbols: ['rule1'] }) as { selectedTests: Array<{ test: string; file: string; viaPath: string[] }> };
    const here = r.selectedTests.filter(t => t.file === 'src/checks.test.ts');
    expect(here.map(t => t.test)).toEqual(['checks.test']);
    expect(has(r.selectedTests)).toBe(false);
  });
});

describe('the module caller is not a code unit (task 2.1)', () => {
  it('is named as module code in a caller list', async () => {
    const i = await handleAnalyzeImpact(root, 'rule3') as { upstreamChain?: unknown; callers?: unknown };
    // Named as module code, never as `<module>` (task 2.2).
    expect(JSON.stringify(i)).toContain('module code in src/rules.ts');
    // An id may say `<module>`; a printed name never does.
    expect(JSON.stringify(i)).not.toMatch(/"(name|caller|function)":"<module>"/);
  });

  it('is not a god function, hub, leaf, or low-risk candidate', async () => {
    expect(has(await handleGetGodFunctions(root, undefined, 5))).toBe(false);
    expect(has(await handleGetGodFunctions(root, 'src/rules.ts', 5))).toBe(false);
    expect(has(await handleGetCriticalHubs(root, 50, 0))).toBe(false);
    expect(has(await handleGetLeafFunctions(root, 500))).toBe(false);
    expect(has(await handleGetLowRiskRefactorCandidates(root, 500))).toBe(false);
  });

  it('is not a dead-code candidate, a coverage gap, a landmark, or a search result', async () => {
    expect(has(await handleFindDeadCode({ directory: root }))).toBe(false);
    expect(has(await handleReportCoverageGaps({ directory: root, maxResults: 500 }))).toBe(false);
    expect(has(await handleGetLandmarks(root))).toBe(false);
    expect(has(await handleSearchCode(root, 'module', 50))).toBe(false);
  });

  it('cannot be named as a symbol', async () => {
    const v = await handleVerifyClaim({ directory: root, kind: 'dead', subject: '<module>' }) as { verdict?: string; error?: string };
    expect(v.verdict === 'confirmed').toBe(false);
  });
});

describe('entry points in the store (review round 2)', () => {
  it('a function only its own module code calls stays an entry point; one module code of another file calls does not', () => {
    const store = EdgeStore.open(EdgeStore.dbPath(join(root, OPENLORE_ANALYSIS_REL_PATH)));
    try {
      const ids = store.getEntryPoints(500).map(n => n.id);
      expect(ids).toContain('src/orphan.ts::onlyOrphanCalls');
      expect(ids).not.toContain('src/checks.ts::rule3');
    } finally { store.close(); }
  });
});
