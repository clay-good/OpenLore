import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_INPUT_LINES, MAX_LINE_CHARS, MIN_TEMPLATE_CONSTANT_CHARS, MAX_TIED_ORIGINS,
  confirmOnDisk, containsInOrder, templateKeys, indexReport, inputLines, loadLogTemplateIndex, matchLine, resolveLogLines, statedOrigins,
  type LogOriginCandidate,
} from './log-origin.js';
import { LOG_TEMPLATE_SCHEMA_VERSION, type LogTemplateReport } from '../analyzer/log-template-extractor.js';

const rec = (file: string, line: number, parts: string[], symbol = 'fn') => ({ file, records: [{ parts, line, endLine: line, symbol, kind: 'log' as const, via: 'logger.error' }] });
const report = (files: Array<{ file: string; records: LogTemplateReport['files'][number]['records'] }>, unmatchable = 0): LogTemplateReport => ({
  version: LOG_TEMPLATE_SCHEMA_VERSION, languages: ['JavaScript', 'Python', 'TypeScript'], filesScanned: { TypeScript: files.length },
  files: files.map((f, i) => ({ ...f, language: 'TypeScript', unmatchable: i === 0 ? unmatchable : 0 })),
});
const templates = (r: LogTemplateReport): LogOriginCandidate[] => indexReport(r).templates;

describe('log-origin matching', () => {
  it('one match: the template whose parts appear in order', () => {
    const t = templates(report([rec('src/pay.ts', 42, ['payment ', ' failed after ', ' retries']), rec('src/ship.ts', 7, ['shipment ', ' delayed by carrier'])]));
    const r = matchLine('2026-11-28T10:00:00Z ERROR payment 84c2 failed after 3 retries', t);
    expect(r.best.map(c => `${c.file}:${c.line}`)).toEqual(['src/pay.ts:42']);
    expect(r.candidates).toHaveLength(1);
  });

  it('parts out of order do not match', () => {
    expect(containsInOrder('b then a', ['a', 'b'])).toBe(false);
    expect(containsInOrder('a then b', ['a', 'b'])).toBe(true);
    // Earliest-first containment: a repeated part does not hide a later one.
    expect(containsInOrder('x y x z', ['x', ' z'])).toBe(true);
  });

  it('a tie: equal constant length gives several best candidates, a weaker one ranks below', () => {
    const t = templates(report([
      rec('src/a.ts', 1, ['payment ', ' failed after ', ' retries']),
      rec('src/b.ts', 9, ['payment ', ' failed after ', ' retries']),
      rec('src/c.ts', 3, ['payment ', ' failed after ']),
    ]));
    const r = matchLine('payment 1 failed after 2 retries', t);
    expect(r.best.map(c => c.file)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(r.candidates.map(c => c.file)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });

  it('no match: nothing returned', () => {
    const t = templates(report([rec('src/pay.ts', 42, ['payment ', ' failed after ', ' retries'])]));
    expect(resolveLogLines('build succeeded\nall green', t)).toEqual([]);
  });

  it('an under-floor template is never matched, only counted', () => {
    const idx = indexReport(report([rec('src/x.ts', 1, ['failed ', ' x']), rec('src/y.ts', 2, ['connection refused by peer'])], 4));
    expect('failed x'.replace(/\s/g, '').length).toBeLessThan(MIN_TEMPLATE_CONSTANT_CHARS);
    expect(idx.templates.map(t => t.file)).toEqual(['src/y.ts']);
    expect(idx.underFloor).toBe(1);
    expect(idx.unmatchable).toBe(4);
    expect(matchLine('failed 1 x', idx.templates).candidates).toEqual([]);
  });

  it('the input is bounded: last lines only, long lines cut, color codes removed', () => {
    const many = Array.from({ length: MAX_INPUT_LINES + 50 }, (_, i) => `line ${i}`).join('\n');
    const lines = inputLines(many);
    expect(lines).toHaveLength(MAX_INPUT_LINES);
    expect(lines[0]).toBe('line 50');
    expect(inputLines('x'.repeat(MAX_LINE_CHARS * 3))[0]).toHaveLength(MAX_LINE_CHARS);
    expect(inputLines('\u001b[31mpayment 1 failed\u001b[0m')).toEqual(['payment 1 failed']);
  });

  it('a source line (a code frame or grep hit) is not a printed message', () => {
    const t = templates(report([rec('src/pay.ts', 42, ['payment ', ' failed after ', ' retries'])]));
    expect(resolveLogLines('  42 |   logger.error(`payment ${id} failed after ${n} retries`);', t)).toEqual([]);
    // Review round 1: these source shapes are skipped too.
    for (const src of [
      'src/a.ts:3:    this._logger.error("payment " + id + " failed after " + n + " retries");',
      'auditLogger.warn("payment %s failed after %d retries", id, n)',
      'throw Error("payment " + id + " failed after " + n + " retries")',
      'self._log.error("payment %s failed after %d retries", id, n)',
      'winston.error("payment " + id + " failed after " + n + " retries")',
    ]) expect(resolveLogLines(src, t), src).toEqual([]);
    // A printed line that merely mentions a word like "catalog" is still matched.
    expect(resolveLogLines('catalog: payment 1 failed after 2 retries', t)).toHaveLength(1);
  });

  it('leading indentation of a printed line is kept for matching', () => {
    const t = templates(report([rec('src/pay.ts', 1, ['    second indented line here'])]));
    expect(resolveLogLines('first\n    second indented line here', t)).toHaveLength(1);
  });
});

describe('the word index never hides a match', () => {
  it('keys a template only on a word bounded inside one part', () => {
    expect(templateKeys(['payment ', ' failed after ', ' retries'])).toEqual(['failed', 'after']);
    // Edge words may be glued to an interpolated value: never keys.
    expect(templateKeys(['payment', 'retries'])).toEqual([]);
    expect(templateKeys(['id=', ' ok'])).toEqual([]);
  });

  it('matches exactly what a linear scan matches, glued edges included', () => {
    const t = templates(report([
      rec('src/a.ts', 1, ['payment ', ' failed after ', ' retries']),
      rec('src/b.ts', 2, ['user', 'logged out of session']),
      rec('src/c.ts', 3, ['token', 'expired', 'refresh-now']),
      rec('src/d.ts', 4, ['cache miss on shard ']),
    ]));
    const lines = [
      'payment 9 failed after 2 retries', 'xpayment 9 failed after 2 retriesx', 'user42logged out of session',
      'tokenABCexpiredXrefresh-now', 'cache miss on shard 3', 'nothing here at all', 'failed after',
    ];
    const linear = (line: string) => t.filter(x => containsInOrder(line, x.parts)).map(x => x.file).sort();
    for (const line of lines) expect(matchLine(line, t).candidates.map(c => c.file).sort(), line).toEqual(linear(line));
    expect(matchLine('user42logged out of session', t).candidates.map(c => c.file)).toEqual(['src/b.ts']);
  });
});

describe('stated origins are re-checked on disk', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'log-origin-'));
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/pay.ts'), 'export function charge(id, n) {\n  logger.error(`payment ${id} failed after ${n} retries`);\n}\n');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('a template that still holds is stated; one the file no longer holds is not', async () => {
    const t = templates(report([rec('src/pay.ts', 2, ['payment ', ' failed after ', ' retries'], 'charge')]));
    const out = await statedOrigins(root, 'payment 84c2 failed after 3 retries', t);
    expect(out).toHaveLength(1);
    expect(out[0].origins[0]).toMatchObject({ file: 'src/pay.ts', line: 2, symbol: 'charge' });
    // The file moved under the index: the recorded line no longer holds the parts.
    writeFileSync(join(root, 'src/pay.ts'), '// moved\nexport function charge(id, n) {\n  logger.error(`payment ${id} failed after ${n} retries`);\n}\n');
    expect(await confirmOnDisk(root, t[0])).toBe(false);
    expect(await statedOrigins(root, 'payment 84c2 failed after 3 retries', t)).toEqual([]);
  });

  it('more than three tied candidates state nothing', async () => {
    const files = Array.from({ length: MAX_TIED_ORIGINS + 1 }, (_, i) => rec(`src/p${i}.ts`, 1, ['payment ', ' failed after ', ' retries']));
    for (const f of files) writeFileSync(join(root, f.file), 'logger.error(`payment ${id} failed after ${n} retries`);\n');
    expect(await statedOrigins(root, 'payment 1 failed after 2 retries', templates(report(files)))).toEqual([]);
    // Three tied: stated, as a tie.
    const three = await statedOrigins(root, 'payment 1 failed after 2 retries', templates(report(files.slice(0, 3))));
    expect(three[0].origins).toHaveLength(3);
  });

  it('a path outside the root is never read', async () => {
    expect(await confirmOnDisk(root, { file: '../etc/passwd', line: 1, endLine: 1, parts: ['root'] })).toBe(false);
  });

  it('the index: absent, unreadable, and well-formed', async () => {
    expect(await loadLogTemplateIndex(root)).toEqual({ status: 'absent' });
    mkdirSync(join(root, '.openlore/analysis'), { recursive: true });
    writeFileSync(join(root, '.openlore/analysis/log-templates.json'), '{"version":99}');
    expect((await loadLogTemplateIndex(root)).status).toBe('unreadable');
    writeFileSync(join(root, '.openlore/analysis/log-templates.json'), JSON.stringify(report([rec('src/pay.ts', 2, ['payment ', ' failed after ', ' retries'])])));
    const idx = await loadLogTemplateIndex(root);
    expect(idx.status === 'ok' && idx.templates.length).toBe(1);
  });
});
