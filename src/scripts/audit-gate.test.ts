import { afterEach, describe, expect, it } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const execFileAsync = promisify(execFile);
const created: string[] = [];
// The gate's ALLOWLIST is a module constant with no injection hook, so read its keys from source.
const allowlistedIds = [
  ...readFileSync('scripts/audit-gate.mjs', 'utf-8').matchAll(/^ {2}'(GHSA-[\w-]+)': \{/gm),
].map(m => m[1]);

async function runGate(report: unknown): Promise<{ code: number; output: string }> {
  const bin = await mkdtemp(join(tmpdir(), 'openlore-audit-gate-'));
  created.push(bin);
  await writeFile(
    join(bin, 'npm'),
    `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(report)}'\n`,
    { mode: 0o755 },
  );
  try {
    const result = await execFileAsync(process.execPath, ['scripts/audit-gate.mjs'], {
      cwd: process.cwd(),
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` },
    });
    return { code: 0, output: result.stdout + result.stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failure.code ?? 1, output: (failure.stdout ?? '') + (failure.stderr ?? '') };
  }
}

afterEach(async () => {
  for (const path of created.splice(0)) await rm(path, { recursive: true, force: true });
});

// The gate is driven by a fake `npm` on PATH, written as a `#!/bin/sh` script with an exec bit.
// Windows honours neither: an extension-less file is not executable there, so the shim can never be
// invoked and every case fails on scaffolding rather than on the behaviour under test. The gate's
// report parsing is platform-independent and is covered on the Linux and macOS runners. Matches the
// repo's existing `skipIf(win32)` convention for POSIX-only test scaffolding.
describe.skipIf(process.platform === 'win32')('audit-gate malformed report handling', () => {
  it('accepts a complete clean npm audit report', async () => {
    // "Clean" means nothing beyond the allowlist. A report missing an allowlisted advisory is
    // stale by design, so the fake report carries exactly the advisories the allowlist names.
    const vulnerabilities = Object.fromEntries(
      allowlistedIds.map(id => [
        `pkg-${id}`,
        { severity: 'high', via: [{ severity: 'high', title: id, url: `https://github.com/advisories/${id}` }] },
      ]),
    );
    const result = await runGate({
      vulnerabilities,
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: allowlistedIds.length, critical: 0 } },
    });
    expect(result.code).toBe(0);
    expect(result.output).toContain('audit-gate: OK');
  });

  it.skipIf(allowlistedIds.length === 0)('fails when an allowlisted advisory has left the tree', async () => {
    const result = await runGate({
      vulnerabilities: {},
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } },
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain('Stale audit allowlist');
  });

  it('fails closed when a high advisory has no stable identifier', async () => {
    const result = await runGate({
      vulnerabilities: {
        unsafe: { severity: 'high', via: [{ severity: 'high', title: 'unsafe', url: '' }] },
      },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain('has no stable URL-derived id');
  });

  it.each(['info', 'low', 'moderate', 'high', 'critical'])('blocks a %s advisory', async severity => {
    const result = await runGate({
      vulnerabilities: {
        unsafe: {
          severity,
          via: [{ severity, title: 'unsafe', url: 'https://github.com/advisories/GHSA-test-0000-0000' }],
        },
      },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, [severity]: 1 } },
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain('BLOCKING');
    expect(result.output).toContain('GHSA-test-0000-0000');
  });

  it.each(['info', 'low', 'moderate'])('fails closed when the %s count is missing', async severity => {
    const counts: Record<string, number> = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
    delete counts[severity];
    const result = await runGate({ vulnerabilities: {}, metadata: { vulnerabilities: counts } });
    expect(result.code).toBe(1);
    expect(result.output).toContain(`invalid metadata count for ${severity}`);
  });

  it('fails closed when metadata and the vulnerability map disagree', async () => {
    const result = await runGate({
      vulnerabilities: {},
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain('metadata reports 1 gated vulnerabilities');
  });
});

// A lockfile the gate does not audit is a dependency tree nothing gates: that is how a batch of
// high `tar` advisories accumulated in plugin/runtime while the root-only gate reported OK. These
// cases pin both halves — that the gate really visits every tree, and that TREES lists them all.
describe('audit-gate tree coverage', () => {
  const gateSource = readFileSync('scripts/audit-gate.mjs', 'utf-8');

  it('audits every lockfile tracked in the repo', () => {
    const lockfiles = execFileSync('git', ['ls-files', '*package-lock.json'], { encoding: 'utf-8' })
      .split('\n')
      .filter(Boolean);
    // Non-vacuity: the repo has the root lockfile and at least one nested one.
    expect(lockfiles.length).toBeGreaterThan(1);
    expect(lockfiles).toContain('package-lock.json');
    for (const lockfile of lockfiles) {
      const dir = lockfile === 'package-lock.json' ? 'root' : lockfile.replace(/\/package-lock\.json$/, '');
      expect(gateSource, `${lockfile} is not in the gate's TREES list`).toContain(`label: '${dir}'`);
    }
  });

  it.skipIf(process.platform === 'win32')('names each audited tree when it passes', async () => {
    const vulnerabilities = Object.fromEntries(
      allowlistedIds.map(id => [
        `pkg-${id}`,
        { severity: 'high', via: [{ severity: 'high', title: id, url: `https://github.com/advisories/${id}` }] },
      ]),
    );
    const result = await runGate({
      vulnerabilities,
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: allowlistedIds.length, critical: 0 } },
    });
    expect(result.code).toBe(0);
    expect(result.output).toContain('root, plugin/runtime, bench/container');
  });

  it.skipIf(process.platform === 'win32')('blocks a high advisory and says which tree it came from', async () => {
    const result = await runGate({
      vulnerabilities: {
        tar: {
          severity: 'high',
          via: [{ name: 'tar', severity: 'high', title: 'symlink escape', url: 'https://github.com/advisories/GHSA-test-0000-0000' }],
        },
      },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain('GHSA-test-0000-0000  [root, plugin/runtime, bench/container]');
  });
});
