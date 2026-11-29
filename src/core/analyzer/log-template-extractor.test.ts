import { describe, it, expect } from 'vitest';
import { extractFileLogTemplates } from './call-graph.js';
import { buildLogTemplateReport, isLoggerCall } from './log-template-extractor.js';

const ts = (content: string) => extractFileLogTemplates({ path: 'src/pay.ts', content, language: 'TypeScript' });
const js = (content: string) => extractFileLogTemplates({ path: 'src/pay.js', content, language: 'JavaScript' });
const py = (content: string) => extractFileLogTemplates({ path: 'pay.py', content, language: 'Python' });

describe('log-template extractor', () => {
  it('a template literal yields its ordered constant parts, file line, and enclosing function', async () => {
    const r = await ts([
      'export class PaymentService {',
      '  charge(id: string, n: number) {',
      '    logger.error(`payment ${id} failed after ${n} retries`);',
      '  }',
      '}',
    ].join('\n'));
    expect(r?.records).toEqual([{
      parts: ['payment ', ' failed after ', ' retries'], line: 3, endLine: 3,
      symbol: 'PaymentService.charge', kind: 'log', via: 'logger.error',
    }]);
    expect(r?.unmatchable).toBe(0);
  });

  it('a printf-style call yields the parts between its placeholders', async () => {
    const r = await js('function f(id) { console.error("order %s rejected: %d%% over limit", id, 5); }');
    expect(r?.records[0]?.parts).toEqual(['order ', ' rejected: ', ' over limit']);
    expect(r?.records[0]?.symbol).toBe('f');
    const p = await py('def f(id):\n    logging.warning("order %s rejected after %(n)d tries", id)\n');
    expect(p?.records[0]?.parts).toEqual(['order ', ' rejected after ', ' tries']);
  });

  it('throw new Error("…") yields its message; escapes are gaps, never part text', async () => {
    const r = await ts('function g() { throw new Error("cannot open \\"cfg\\" file\\n twice"); }');
    expect(r?.records).toEqual([{
      parts: ['cannot open ', 'cfg', ' file', ' twice'], line: 1, endLine: 1, symbol: 'g', kind: 'throw', via: 'new Error',
    }]);
    // Every part is a verbatim substring of the source.
    const src = 'function g() { throw new Error("cannot open \\"cfg\\" file\\n twice"); }';
    for (const part of r!.records[0].parts) expect(src).toContain(part);
  });

  it('a raise in Python yields f-string, %-format, and str.format parts', async () => {
    const r = await py([
      'class Pay:',
      '    def charge(self, id, n):',
      '        if n > 3:',
      '            raise ValueError(f"payment {id} failed after {n} retries") from None',
      '        raise PaymentError("charge %s declined" % id)',
      '',
      'def top():',
      '    log.info("batch {} of {} done".format(1, 2))',
    ].join('\n'));
    expect(r?.records.map(x => [x.parts, x.line, x.symbol, x.kind, x.via])).toEqual([
      [['payment ', ' failed after ', ' retries'], 4, 'Pay.charge', 'throw', 'ValueError'],
      [['charge ', ' declined'], 5, 'Pay.charge', 'throw', 'PaymentError'],
      [['batch ', ' of ', ' done'], 8, 'top', 'log', 'log.info'],
    ]);
  });

  it('a % is a placeholder only where the runtime formats it (review round 1)', async () => {
    // No argument follows: Node and Python logging print the text as written.
    expect((await js('function f() { console.log("Progress: 50% done with the migration"); }'))?.records[0]?.parts)
      .toEqual(['Progress: 50% done with the migration']);
    expect((await py('def f():\n    logger.info("Progress: 50% done with the migration", extra={"a": 1})\n'))?.records[0]?.parts)
      .toEqual(['Progress: 50% done with the migration']);
    // Node formats only its own conversions: `% d` is not one of them.
    expect((await js('function f(n) { console.log("Progress: 50% done, %d rows copied", n); }'))?.records[0]?.parts)
      .toEqual(['Progress: 50% done, ', ' rows copied']);
    // Python's `%` operator always formats.
    expect((await py('def f(x):\n    raise ValueError("bad %s value" % x)\n'))?.records[0]?.parts).toEqual(['bad ', ' value']);
  });

  it('a nested format spec is one gap (review round 1)', async () => {
    const r = await py('def f(x, n):\n    log.info("{0:>{1}} items are left in the queue".format(x, n))\n');
    expect(r?.records[0]?.parts).toEqual([' items are left in the queue']);
  });

  it('a level name before the message is skipped (review round 1)', async () => {
    const r = await js('function f() { logger.log("error", "the payment gateway timed out"); }');
    expect(r?.records[0]?.parts).toEqual(['the payment gateway timed out']);
    // Only for `log`: `logger.info("error", x)` keeps its first string.
    expect((await js('function f(x) { logger.info("error rate above limit", x); }'))?.records[0]?.parts).toEqual(['error rate above limit']);
  });

  it('a concatenation keeps its literal operands as parts', async () => {
    const r = await ts('function h(x) { log.warn("retrying " + x + " in 5s"); }');
    expect(r?.records[0]?.parts).toEqual(['retrying ', ' in 5s']);
  });

  it('a structured logger message after a context object is found', async () => {
    const r = await ts('function h(ctx) { this.logger.info({ ctx }, "session expired for tenant"); }');
    expect(r?.records[0]?.parts).toEqual(['session expired for tenant']);
    expect(r?.records[0]?.via).toBe('logger.info');
  });

  it('a fully dynamic message adds one to the file\'s unmatchable count and writes no record', async () => {
    const r = await ts('function h(ctx) { logger.info(buildMessage(ctx)); logger.debug(`${a}${b}`); }');
    expect(r?.records).toEqual([]);
    expect(r?.unmatchable).toBe(2);
    const p = await py('def h(ctx):\n    logger.info(build(ctx))\n');
    expect(p?.unmatchable).toBe(1);
  });

  it('a rethrow, a non-logger call, and an empty call are not messages at all', async () => {
    const r = await ts('function h(err) { try {} catch (e) { throw e; } Math.log(2); list.error("x is a long message"); logger.info(); throw new Error(); }');
    expect(r).toBeUndefined();
  });

  it('a language outside the table yields no records and no count', async () => {
    const r = await extractFileLogTemplates({ path: 'main.go', content: 'package main\nfunc f() { log.Printf("payment %s failed after retries", id); panic("boom happened here") }\n', language: 'Go' });
    expect(r).toBeUndefined();
  });

  it('hostile literals stay linear: unclosed %( keys (review round 2)', async () => {
    const content = `def f(x):\n    logger.info("${'%('.repeat(50_000)}", x)\n`;
    const t0 = Date.now();
    const r = await py(content);
    expect(Date.now() - t0, 'quadratic PY_PRINTF_RE took 1.8 s here').toBeLessThan(1_000);
    expect(r?.records.length ?? 0).toBeLessThanOrEqual(1);
  });

  it('a 5,000-operand concatenation is unmatchable, and the file keeps its functions (review round 2)', async () => {
    const chain = Array.from({ length: 5000 }, (_, i) => `"p${i}"`).join('+');
    const { dispatchFileExtract } = await import('./call-graph.js');
    const facts = await dispatchFileExtract({ path: 'src/big.ts', language: 'TypeScript', content: `export function big() { console.error(${chain}); throw new Error(${chain}); }\n` });
    expect(facts?.nodes.map(n => n.name)).toContain('big');
    expect(facts?.logTemplates).toEqual({ contentHash: expect.any(String), records: [], unmatchable: 2 });
    // A shallow chain is still a template.
    expect((await ts('function g(x) { console.error("a long " + "message " + x + " here"); }'))?.records[0]?.parts).toEqual(['a long ', 'message ', ' here']);
  });

  it('a name written across lines is one line in the record (review round 2)', async () => {
    const r = await ts('function g() {\n  throw new errors\n    .PaymentError("payment declined by the bank");\n}');
    expect(r?.records[0]?.via).toBe('new errors.PaymentError');
  });

  it('scripts inside a .vue or HTML file are not recorded: not assessed, as documented', async () => {
    const { CallGraphBuilder } = await import('./call-graph.js');
    const vue = '<template><p/></template>\n<script>\nexport default { m() { console.error("checkout widget failed to mount"); } }\nfunction f() { console.error("checkout widget failed to mount"); }\n</script>\n';
    // An HTML file reaches Pass 1 as its blanked inline scripts, labeled JavaScript (review round 4).
    const html = ' '.repeat(40) + '\nfunction h() { console.error("checkout widget failed to mount"); }\n';
    const r = await new CallGraphBuilder().build([
      { path: 'src/W.vue', content: vue, language: 'Vue' },
      { path: 'src/page.html', content: html, language: 'JavaScript' },
      { path: 'src/a.ts', content: 'function f() { console.error("checkout widget failed to mount"); }', language: 'TypeScript' },
    ]);
    expect([...(r.logTemplatesByFile?.keys() ?? [])]).toEqual(['src/a.ts']);
    expect(r.logTemplateFilesScanned).toEqual({ TypeScript: 1 });
  });

  it('the callee table is closed', () => {
    expect(isLoggerCall('console', 'error')).toBe(true);
    expect(isLoggerCall('this._logger', 'warn')).toBe(true);
    expect(isLoggerCall('auditLogger', 'info')).toBe(true);
    expect(isLoggerCall('self.log', 'exception')).toBe(true);
    expect(isLoggerCall('Math', 'log')).toBe(false);
    expect(isLoggerCall('logger', 'child')).toBe(false);
    expect(isLoggerCall('list', 'error')).toBe(false);
  });

  it('the report is in path order and absent when no template language was walked', () => {
    const byFile = new Map([
      ['b.ts', { language: 'TypeScript', contentHash: 'h', records: [], unmatchable: 1 }],
      ['a.ts', { language: 'TypeScript', contentHash: 'h', records: [], unmatchable: 2 }],
    ]);
    const report = buildLogTemplateReport(byFile, { TypeScript: 3 });
    expect(report?.files.map(f => f.file)).toEqual(['a.ts', 'b.ts']);
    expect(report?.filesScanned).toEqual({ TypeScript: 3 });
    expect(buildLogTemplateReport(undefined, undefined)).toBeUndefined();
    expect(buildLogTemplateReport(undefined, { Python: 1 })?.files).toEqual([]);
  });
});
