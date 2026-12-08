/**
 * Parse-health disclosure (change: add-parse-health-boundary-disclosure).
 *
 * Two layers of coverage:
 *   1. Unit — the pure module (`tallyParseHealth`, `isLossyUtf8`, `buildParseHealthReport`)
 *      over hand-built node objects, so the tally logic is tested without a grammar.
 *   2. Build — the real `CallGraphBuilder` over source with a deliberate syntax error, proving the
 *      signal fires end-to-end AND that a clean file produces no record (clean repos pay zero).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkParseHealth } from '../../cli/commands/doctor.js';
import { OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_PARSE_HEALTH, ARTIFACT_REPO_STRUCTURE } from '../../constants.js';
import {
  tallyParseHealth,
  isLossyUtf8,
  buildParseHealthReport,
  isDegraded,
  compactParseHealthSummary,
  describeExclusions,
  totalExcluded,
  EXCLUSION_REASON_LABEL,
  type ParseHealthNode,
  type FileParseHealth,
  type FileExclusionReason,
  type ParseHealthReport,
} from './parse-health.js';
import { CallGraphBuilder } from './call-graph.js';

/** Build a minimal node object (defaults: clean, no error). */
function node(partial: Partial<ParseHealthNode> & { type: string }): ParseHealthNode {
  return { startPosition: { row: 0 }, children: [], ...partial };
}

describe('tallyParseHealth (unit)', () => {
  it('returns undefined for a clean tree (fast path, zero cost)', () => {
    const root = node({ type: 'program', hasError: false, children: [node({ type: 'function' })] });
    expect(tallyParseHealth('TypeScript', root, 'a.ts')).toBeUndefined();
  });

  it('counts ERROR nodes and records their 1-based start lines', () => {
    const root = node({
      type: 'program',
      hasError: true,
      children: [
        node({ type: 'function', startPosition: { row: 0 } }),
        node({ type: 'ERROR', startPosition: { row: 4 } }),
      ],
    });
    const h = tallyParseHealth('TypeScript', root, 'a.ts')!;
    expect(h.errorCount).toBe(1);
    expect(h.missingCount).toBe(0);
    expect(h.errorLines).toEqual([5]); // row 4 → line 5
    expect(h.filePath).toBe('a.ts');
  });

  it('counts MISSING nodes (isMissing as property OR method)', () => {
    const root = node({
      type: 'program',
      hasError: true,
      children: [
        node({ type: 'identifier', isMissing: true, startPosition: { row: 1 } }),
        node({ type: ';', isMissing: () => true, startPosition: { row: 2 } }),
      ],
    });
    const h = tallyParseHealth('Python', root, 'b.py')!;
    expect(h.missingCount).toBe(2);
    expect(h.errorLines).toEqual([2, 3]);
  });

  it('bounds the error-line list and discloses truncation', () => {
    const children = Array.from({ length: 40 }, (_, i) => node({ type: 'ERROR', startPosition: { row: i } }));
    const root = node({ type: 'program', hasError: true, children });
    const h = tallyParseHealth('Go', root, 'c.go')!;
    expect(h.errorCount).toBe(40);
    expect(h.errorLines.length).toBe(25); // PARSE_HEALTH_LINE_CAP
    expect(h.truncated).toBe(true);
  });

  it('drops a spurious hasError=true with no confirmed ERROR/MISSING node (sound lower bound)', () => {
    // Some grammars flag hasError on well-formed input; over-reporting would cry wolf, so a signal
    // with no actual error node is dropped, not fabricated.
    const root = node({ type: 'program', hasError: true, startPosition: { row: 7 }, children: [] });
    expect(tallyParseHealth('Ruby', root, 'd.rb')).toBeUndefined();
  });
});

describe('isLossyUtf8', () => {
  it('is false for valid UTF-8, including a legitimately-present U+FFFD (EF BF BD)', () => {
    expect(isLossyUtf8(new TextEncoder().encode('const x = 1;'))).toBe(false);
    // A source that legitimately CONTAINS U+FFFD encodes to valid UTF-8 — not a lossy decode.
    expect(isLossyUtf8(new TextEncoder().encode('const x = "�";'))).toBe(false);
  });
  it('is true for genuinely invalid UTF-8 byte sequences', () => {
    expect(isLossyUtf8(new Uint8Array([0x61, 0xff, 0xfe, 0x62]))).toBe(true); // lone 0xFF/0xFE
    expect(isLossyUtf8(new Uint8Array([0xc0, 0x80]))).toBe(true); // overlong encoding
  });
});

describe('buildParseHealthReport', () => {
  it('persists a grammar boundary even when there are no per-file parse errors', () => {
    const report = buildParseHealthReport([], 10, undefined, [{
      language: 'TypeScript',
      fileCount: 3,
      reason: 'load-failure',
      detail: 'missing optional dependency',
    }]);
    expect(report?.totalDegradedFiles).toBe(0);
    expect(report?.grammarUnavailable).toEqual([{
      language: 'TypeScript',
      fileCount: 3,
      reason: 'load-failure',
      detail: 'missing optional dependency',
    }]);
  });
  it('returns undefined when nothing is degraded', () => {
    expect(buildParseHealthReport([])).toBeUndefined();
    const clean: FileParseHealth = { filePath: 'a.ts', language: 'TypeScript', errorCount: 0, missingCount: 0, errorLines: [] };
    expect(isDegraded(clean)).toBe(false);
    expect(buildParseHealthReport([clean])).toBeUndefined();
  });

  it('rolls up per-language counts, sorts top files, and keeps every record', () => {
    const records: FileParseHealth[] = [
      { filePath: 'a.ts', language: 'TypeScript', errorCount: 3, missingCount: 0, errorLines: [1] },
      { filePath: 'b.ts', language: 'TypeScript', errorCount: 1, missingCount: 0, errorLines: [2] },
      { filePath: 'c.py', language: 'Python', errorCount: 0, missingCount: 0, errorLines: [], parseFailed: true },
      { filePath: 'd.go', language: 'Go', errorCount: 0, missingCount: 0, errorLines: [], encodingFallback: true },
    ];
    const report = buildParseHealthReport(records)!;
    expect(report.totalDegradedFiles).toBe(4);
    expect(report.totalErrorRegions).toBe(4);
    const ts = report.byLanguage.find(l => l.language === 'TypeScript')!;
    expect(ts.degradedFiles).toBe(2);
    expect(ts.errorRegions).toBe(4);
    expect(report.byLanguage.find(l => l.language === 'Python')!.parseFailures).toBe(1);
    expect(report.byLanguage.find(l => l.language === 'Go')!.encodingFallbacks).toBe(1);
    // Worst offender (a.ts, 3 regions) ranks first.
    expect(report.topFiles[0].filePath).toBe('a.ts');
    expect(report.files.length).toBe(4);
    expect(compactParseHealthSummary(report).length).toBe(3); // one line per language
  });

  it('emits a report carrying ONLY a memory degradation when there are no per-file records', () => {
    // A large but cleanly-parsing repo sheds the overlay yet has zero degraded files — the
    // disclosure must still reach the artifact (change: make-analyze-scale-to-any-repo).
    const degradation = {
      tier: 'shed-overlay' as const,
      shed: ['cfg-overlay' as const],
      estimatedBytes: 3_000_000_000,
      availableHeapBytes: 2_000_000_000,
    };
    const report = buildParseHealthReport([], 10, degradation)!;
    expect(report).toBeDefined();
    expect(report.totalDegradedFiles).toBe(0);
    expect(report.files).toEqual([]);
    expect(report.memoryDegradation).toEqual(degradation);
  });

  it('carries the memory degradation alongside per-file records', () => {
    const records: FileParseHealth[] = [
      { filePath: 'a.ts', language: 'TypeScript', errorCount: 1, missingCount: 0, errorLines: [1] },
    ];
    const degradation = {
      tier: 'shed-overlay-and-deep-analysis' as const,
      shed: ['cfg-overlay' as const, 'deep-analysis-breadth' as const],
      estimatedBytes: 5_000_000_000,
      availableHeapBytes: 2_000_000_000,
    };
    const report = buildParseHealthReport(records, 10, degradation)!;
    expect(report.totalDegradedFiles).toBe(1);
    expect(report.memoryDegradation).toEqual(degradation);
  });

  it('omits memoryDegradation at full fidelity, keeping the artifact byte-identical', () => {
    const records: FileParseHealth[] = [
      { filePath: 'a.ts', language: 'TypeScript', errorCount: 1, missingCount: 0, errorLines: [1] },
    ];
    const report = buildParseHealthReport(records)!;
    expect('memoryDegradation' in report).toBe(false);
  });
});

describe('CallGraphBuilder parse-health capture (build integration)', () => {
  it('records a parse-health entry for a file with a syntax error, and still extracts prior symbols', async () => {
    // `good` is a well-formed function; the trailing `function broken(` is unterminated → ERROR.
    const content = `function good() { return 1; }\nfunction broken( {\n`;
    const r = await new CallGraphBuilder().build([{ path: 'x.ts', content, language: 'TypeScript' }]);
    const names = [...r.nodes.values()].map(n => n.name);
    expect(names, 'the well-formed function before the error is still extracted').toContain('good');
    const health = r.parseHealthByFile?.get('x.ts');
    expect(health, 'the syntax error is recorded as a parse-health signal').toBeDefined();
    expect(isDegraded(health!)).toBe(true);
    expect(health!.errorCount + health!.missingCount).toBeGreaterThan(0);
  });

  it('produces NO parse-health record for a clean file (clean repos pay zero)', async () => {
    const content = `function a() { return b(); }\nfunction b() { return 1; }\n`;
    const r = await new CallGraphBuilder().build([{ path: 'y.ts', content, language: 'TypeScript' }]);
    expect(r.parseHealthByFile?.get('y.ts')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Exclusion reasons (change: fix-analyze-native-abort-and-file-cost-budget)
// ---------------------------------------------------------------------------

describe('exclusion reasons', () => {
  const excluded = (path: string, exclusion: FileExclusionReason, budgetMs?: number): FileParseHealth => ({
    filePath: path, language: 'TypeScript', errorCount: 0, missingCount: 0, errorLines: [],
    exclusion, ...(budgetMs !== undefined ? { budgetMs } : {}),
  });

  it('counts exclusions per reason in the rolled-up report', () => {
    const report = buildParseHealthReport([
      excluded('a.ts', 'budget-exceeded', 20_000),
      excluded('b.ts', 'budget-exceeded', 21_000),
      excluded('c.ts', 'parse-failure'),
    ]);
    expect(report?.excludedByReason).toEqual({ 'budget-exceeded': 2, 'parse-failure': 1 });
    expect(totalExcluded(report)).toBe(3);
  });

  it('omits the tally entirely when nothing was excluded, so an ordinary report is unchanged', () => {
    // A repo whose only signal is error regions must not grow an empty tally — the artifact stays
    // byte-identical to what it was before this change.
    const report = buildParseHealthReport([
      { filePath: 'a.ts', language: 'TypeScript', errorCount: 2, missingCount: 0, errorLines: [3, 9] },
    ]);
    expect(report).toBeDefined();
    expect('excludedByReason' in report!).toBe(false);
    expect(totalExcluded(report)).toBe(0);
    expect(describeExclusions(report)).toBeUndefined();
  });

  it('describes exclusions in a fixed reason order so the line is deterministic', () => {
    const report = buildParseHealthReport([
      excluded('c.ts', 'size-cap'),
      excluded('a.ts', 'budget-exceeded', 20_000),
      excluded('b.ts', 'parse-failure'),
    ]);
    expect(describeExclusions(report)).toBe('3 files excluded (1 budget-exceeded, 1 parse-failure, 1 size-cap)');
  });

  it('treats an excluded file as degraded even with no error regions', () => {
    // A budget-exceeded file has zero ERROR nodes — the parse never got far enough to produce any.
    // If exclusion did not count as degradation it would vanish from the report entirely.
    expect(isDegraded(excluded('a.ts', 'budget-exceeded', 20_000))).toBe(true);
  });

  it.each(['parse-failure', 'budget-exceeded', 'size-cap'] as FileExclusionReason[])(
    'has a human label for %s, so no surface has to invent its own wording',
    (reason) => expect(EXCLUSION_REASON_LABEL[reason]).toBeTruthy(),
  );

  it('never reports a worker fault as a file-level exclusion', () => {
    // A worker fault degrades the LANE: the pool hands the file to the main thread, which is the
    // reference implementation, so the file is not excluded at all. Recording it here would blame
    // the source for a defect in the thread reading it.
    expect(Object.keys(EXCLUSION_REASON_LABEL)).not.toContain('worker-fault');
  });
});

describe('doctor reports exclusions from the shared record, behaviorally', () => {
  // The previous version of this block was three source greps for an identifier. They passed with
  // both CLI surfaces rendering nothing at all, which is exactly the failure they claimed to
  // prevent. These drive the real check over a real artifact.
  const withReport = (report: ParseHealthReport | null): string => {
    const dir = mkdtempSync(join(tmpdir(), 'doc-'));
    const analysisDir = join(dir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    mkdirSync(analysisDir, { recursive: true });
    // An analyzed repository, whether or not the parse report exists: the absent report means a
    // clean parse only because the analysis itself ran.
    writeFileSync(join(analysisDir, ARTIFACT_REPO_STRUCTURE), '{}');
    if (report) writeFileSync(join(analysisDir, ARTIFACT_PARSE_HEALTH), JSON.stringify(report));
    return dir;
  };
  const excludedReport = buildParseHealthReport([{
    filePath: 'src/huge.html', language: 'HTML', errorCount: 0, missingCount: 0, errorLines: [],
    exclusion: 'size-cap',
  }])!;

  it('WARNS about a repository whose analysis excluded a file', async () => {
    const r = await checkParseHealth(withReport(excludedReport));
    expect(r.status).toBe('warn');
    expect(r.detail).toContain('1 file excluded (1 size-cap)');
    expect(r.detail).toContain('not analyzed at all');
  });

  it('does NOT call an excluded file "parsed with errors" — it was never parsed', async () => {
    // Mixing an exclusion into a parse-error count sent the reader after a tree-sitter grammar
    // bump for a file the grammar never saw.
    const r = await checkParseHealth(withReport(excludedReport));
    expect(r.detail).not.toMatch(/\d+ file\(s\) parsed with errors/);
    expect(r.fix).not.toContain('tree-sitter');
  });

  it('still reports a genuine parse degradation as such, with the grammar remedy', async () => {
    const degraded = buildParseHealthReport([{
      filePath: 'src/broken.ts', language: 'TypeScript', errorCount: 3, missingCount: 0, errorLines: [7],
    }])!;
    const r = await checkParseHealth(withReport(degraded));
    expect(r.status).toBe('warn');
    expect(r.detail).toContain('1 file(s) parsed with errors');
    expect(r.fix).toContain('tree-sitter');
  });

  it('reports an analyzed repository with no parse report as clean', async () => {
    const r = await checkParseHealth(withReport(null));
    expect(r.status).toBe('ok');
  });

  it('says parse health is NOT ASSESSED when the report cannot be read', async () => {
    // "Absent" was the only cause the catch considered; a report that exists and does not parse
    // was read as a clean one, which is the same false claim on the other branch.
    const dir = withReport(null);
    writeFileSync(join(dir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_PARSE_HEALTH), '{ not json');
    const r = await checkParseHealth(dir);
    expect(r.status).toBe('warn');
    expect(r.detail).toContain('not assessed');
  });

  it('says parse health is NOT ASSESSED when no analysis has been run', async () => {
    // A clean analyze writes no report — and neither does a repository that was never analyzed.
    // Reading the absent artifact as "no files parsed with errors" blessed a repository whose
    // files were never read at all, beside this same report's own "No analysis found".
    const r = await checkParseHealth(mkdtempSync(join(tmpdir(), 'doc-')));
    expect(r.status).toBe('warn');
    expect(r.detail).toContain('not assessed');
    expect(r.detail).toContain('no analysis has been run');
  });
});

describe('analyze renders the skip and exclusion breakdowns', () => {
  // Kept as source guards ONLY because rendering runs deep inside `runAnalysis`; they are paired
  // with the behavioral doctor tests above so the shared record has coverage on both sides.
  const src = (rel: string): string => readFileSync(join(__dirname, '..', '..', rel), 'utf-8');

  it('analyze renders the exclusion line, not merely imports the helper', () => {
    const analyze = src('core/analyzer/analysis-core.ts');
    expect(analyze).toMatch(/const excludedNote = describeExclusions\(/);
    expect(analyze).toMatch(/status: 'warning', detail: excludedNote/);
  });

  it('analyze renders the per-reason skip breakdown, not a bare count', () => {
    const analyze = src('core/analyzer/analysis-core.ts');
    expect(analyze).toContain('skippedReasons');
    expect(analyze).toMatch(/Files skipped:.*skipReasons\.length/);
  });
});

describe('a wide ERROR node is walked in linear time', () => {
  it('reads a wide node\'s child array once instead of indexing each child', () => {
    // The binding answers `child(i)` by scanning from the first child, so indexing every child of a
    // node with k children is O(k²): a 1 MB binary file's single ERROR node took hours.
    let indexed = 0;
    const leaf = (row: number): ParseHealthNode => ({ type: 'ERROR', startPosition: { row }, children: [], childCount: 0, child: () => null });
    const kids = Array.from({ length: 10_000 }, (_, i) => leaf(i));
    const root: ParseHealthNode = {
      type: 'program', startPosition: { row: 0 }, hasError: true, children: kids, childCount: kids.length,
      child: (i: number) => { indexed++; return kids[i] ?? null; },
    };
    const health = tallyParseHealth('TypeScript', root, 'x.ts');
    expect(health?.errorCount).toBe(10_000);
    expect(indexed).toBe(0);
  });
});
