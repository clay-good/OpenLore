// THROWAWAY PROBE for #868 — never merged. Measures whether a file's mtime (filesystem clock)
// can land AFTER Date.now() (process clock) for a write that finished before the Date.now() call,
// and how often the provenance read then labels a clean file `local-unreviewed`.
import { describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { reviewedFileContentProvenance } from './served-content.js';

const run = promisify(execFile);
const enabled = process.platform === 'win32' || process.env.PROBE_ANY === '1';

describe('zz clock probe (#868)', () => {
  it.runIf(enabled)('measures fs-clock vs Date.now and the resulting labels', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openlore-clock-probe-'));
    const lines: string[] = [`node ${process.version} ${process.platform}`];
    try {
      for (const argv of [['init', '-b', 'main'], ['config', 'user.email', 't@e.com'], ['config', 'user.name', 'T'],
        ['config', 'commit.gpgsign', 'false'], ['config', 'gc.auto', '0']]) await run('git', argv, { cwd: root });
      await mkdir(join(root, 'openspec', 'decisions'), { recursive: true });
      const file = join(root, 'openspec/decisions/adr.md');
      await writeFile(file, '# adr\n', 'utf8');
      await run('git', ['add', '-A'], { cwd: root });
      await run('git', ['commit', '-m', 'init'], { cwd: root });

      // 1. Raw skew: write, then Date.now(), then stat. ahead = floor(mtime) - now (>0 is the bug).
      const deadline = Date.now() + 20_000;
      let n = 0; let ahead = 0; let maxAhead = -Infinity; let minAhead = Infinity;
      const perSecond = new Map<number, number>();
      const t0 = Date.now();
      while (Date.now() < deadline) {
        await writeFile(file, '# adr\n', 'utf8');
        const now = Date.now();
        const m = Math.floor((await stat(file)).mtimeMs);
        const d = m - now;
        n++; if (d > 0) ahead++;
        maxAhead = Math.max(maxAhead, d); minAhead = Math.min(minAhead, d);
        const sec = Math.floor((now - t0) / 1000);
        perSecond.set(sec, Math.max(perSecond.get(sec) ?? -Infinity, d));
      }
      lines.push(`skew: n=${n} mtimeAheadOfDateNow=${ahead} (${(100 * ahead / n).toFixed(1)}%) max=${maxAhead}ms min=${minAhead}ms`);
      lines.push(`per-second max(ahead ms): ${[...perSecond.values()].join(',')}`);

      // 2. The product answer for the exact test step: rewrite identical bytes, then classify.
      let local = 0; const tries = 150;
      for (let i = 0; i < tries; i++) {
        await writeFile(file, '# adr\n', 'utf8');
        if (await reviewedFileContentProvenance(root, 'openspec/decisions/adr.md') === 'local-unreviewed') local++;
      }
      lines.push(`labels right after rewrite: local-unreviewed ${local}/${tries}`);

      // 3. Control: same, but let 50 ms pass before classifying.
      let localLate = 0;
      for (let i = 0; i < 40; i++) {
        await writeFile(file, '# adr\n', 'utf8');
        await new Promise((r) => setTimeout(r, 50));
        if (await reviewedFileContentProvenance(root, 'openspec/decisions/adr.md') === 'local-unreviewed') localLate++;
      }
      lines.push(`labels 50 ms after rewrite: local-unreviewed ${localLate}/40`);
    } finally {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
    // Always fail so the numbers land in the windows-unit-report artifact.
    expect(lines.join('\n')).toBe('PROBE-RESULTS');
  }, 120_000);
});
