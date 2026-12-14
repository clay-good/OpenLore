import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import type { ChildProcess, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bootstrapAnalysisInBackground,
  buildIndexInChildProcess,
  enableChildProcessBuilds,
  stopChildProcessBuilds,
  _terminateBuildChildForTesting,
  repairInBackground,
  repairStatusFor,
  repairDisclosureText,
  takeFirstTouchNotice,
  BOOTSTRAP_RETRY_COOLDOWN_MS,
  isInsideGitWorkTree,
  autoInitSuppression,
  countFilesBounded,
  registerRepairBuilder,
  registerRepairHost,
  requestRepairFromHost,
  startBackgroundVectorPass,
  _resetRepairServiceForTesting,
} from './cold-start-bootstrap.js';
import { OPENLORE_ANALYSIS_REL_PATH, OPENLORE_CONFIG_REL_PATH } from '../../constants.js';
import { DatabaseSync } from 'node:sqlite';
import { EdgeStore } from './edge-store.js';

const dirs: string[] = [];
/**
 * A temp directory that IS a git work tree by default — auto-init refuses to run
 * anywhere else (change: unify-onboarding-entrypoint), so every repair test needs
 * the marker. Pass `git: false` to exercise the guard itself.
 */
function freshDir(withAnalysis = false, opts: { git?: boolean } = {}): string {
  const d = mkdtempSync(join(tmpdir(), 'openlore-cold-'));
  dirs.push(d);
  if (opts.git !== false) mkdirSync(join(d, '.git'), { recursive: true });
  if (withAnalysis) {
    mkdirSync(join(d, OPENLORE_ANALYSIS_REL_PATH), { recursive: true });
    writeFileSync(join(d, OPENLORE_ANALYSIS_REL_PATH, 'llm-context.json'), '{}');
  }
  return d;
}

afterEach(() => {
  delete process.env.OPENLORE_NO_AUTO_ANALYZE;
  _resetRepairServiceForTesting();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('bootstrapAnalysisInBackground', () => {
  it('runs the analyzer once when no index exists', async () => {
    const dir = freshDir(false);
    let calls = 0;
    const seen = new Set<string>();
    const p = bootstrapAnalysisInBackground(dir, { seen, analyze: async () => { calls++; }, log: () => {} });
    expect(p).not.toBeNull();
    await p;
    expect(calls).toBe(1);
  });

  it('does nothing when an index already exists', () => {
    const dir = freshDir(true);
    const seen = new Set<string>();
    const p = bootstrapAnalysisInBackground(dir, { seen, analyze: async () => { throw new Error('should not run'); }, log: () => {} });
    expect(p).toBeNull();
  });

  it('builds at most once per directory', async () => {
    const dir = freshDir(false);
    let calls = 0;
    const seen = new Set<string>();
    const opts = { seen, analyze: async () => { calls++; }, log: () => {} };
    await bootstrapAnalysisInBackground(dir, opts);
    const second = bootstrapAnalysisInBackground(dir, opts);
    expect(second).toBeNull();
    expect(calls).toBe(1);
  });

  it('is disabled by the opt-out env var', () => {
    process.env.OPENLORE_NO_AUTO_ANALYZE = '1';
    const dir = freshDir(false);
    expect(bootstrapAnalysisInBackground(dir, { seen: new Set(), analyze: async () => {}, log: () => {} })).toBeNull();
  });

  it('is fail-soft and clears its guard so a later call can retry', async () => {
    const dir = freshDir(false);
    const seen = new Set<string>();
    const logs: string[] = [];
    await bootstrapAnalysisInBackground(dir, {
      seen,
      analyze: async () => { throw new Error('boom'); },
      log: (m) => logs.push(m),
    });
    expect(seen.has(dir)).toBe(false); // guard cleared on failure
    expect(logs.some((l) => l.includes('boom'))).toBe(true);
  });

  // #809: a first build that died is started again by a later call, after the cooldown.
  it('restarts a failed first build after the cooldown, and discloses the first touch once', async () => {
    const dir = freshDir(false);
    const seen = new Set<string>();
    let clock = 1_000_000;
    let calls = 0;
    const opts = {
      seen,
      now: () => clock,
      analyze: async () => { calls++; if (calls === 1) throw new Error('analyze child exited with code null'); },
      log: () => {},
    };
    await bootstrapAnalysisInBackground(dir, opts);
    expect(takeFirstTouchNotice(dir)).toBeDefined();

    clock += BOOTSTRAP_RETRY_COOLDOWN_MS - 1;
    expect(bootstrapAnalysisInBackground(dir, opts)).toBeNull();
    clock += 1;
    await bootstrapAnalysisInBackground(dir, opts);
    expect(calls).toBe(2);
    expect(takeFirstTouchNotice(dir)).toBeUndefined();
  });

  it('ignores an empty directory', () => {
    expect(bootstrapAnalysisInBackground('', { seen: new Set(), analyze: async () => {} })).toBeNull();
  });

  it('runs exactly the injected builder and nothing else (no hidden default)', async () => {
    const dir = freshDir(false);
    const ran: string[] = [];
    await bootstrapAnalysisInBackground(dir, {
      seen: new Set(),
      analyze: async (d) => { ran.push(d); },
      log: () => {},
    });
    // The directory is built once, by the caller's builder — there is no
    // module-internal fallback that could run a different (e.g. BM25-less) build.
    expect(ran).toEqual([dir]);
  });

  // Architectural invariant: this module must stay dependency-light and never
  // pick an index builder itself. A wrong-by-default builder hidden here (e.g.
  // one that skips the BM25 search corpus) silently half-warms orient. The
  // builder is REQUIRED and injected by the caller; guard that it never sneaks
  // an analyzer/install import back in.
  it('never imports the analyzer or install layer (builder is injected, not chosen)', () => {
    const src = readFileSync(fileURLToPath(new URL('./cold-start-bootstrap.ts', import.meta.url)), 'utf8');
    expect(src).not.toMatch(/api\/(analyze|init|run)/);
    expect(src).not.toMatch(/install\/index/);
  });
});

describe('startBackgroundVectorPass', () => {
  it('starts the detached vector pass with the given CLI', () => {
    const calls: Array<readonly string[]> = [];
    const spawnProcess = ((_: string, args: readonly string[]) => {
      calls.push(args);
      const child = new EventEmitter() as ChildProcess;
      child.unref = vi.fn();
      return child;
    }) as typeof spawn;
    startBackgroundVectorPass('/repo', { cliPath: '/openlore/dist/cli/index.js', spawnProcess });
    expect(calls).toEqual([['/openlore/dist/cli/index.js', 'analyze', '--background-vectors']]);
  });

  it("never launches a host's own argv[1]: with no built OpenLore CLI it starts nothing", () => {
    // Running from TypeScript source there is no dist/cli/index.js beside the module.
    const spawnProcess = vi.fn() as unknown as typeof spawn;
    startBackgroundVectorPass('/repo', { spawnProcess });
    expect(spawnProcess).not.toHaveBeenCalled();
  });
});

describe('buildIndexInChildProcess', () => {
  function spawnHarness(calls: Array<{ command: string; args: readonly string[]; options: unknown }>): typeof spawn {
    return ((command: string, args: readonly string[], options: unknown) => {
      calls.push({ command, args, options });
      const child = new EventEmitter() as ChildProcess;
      child.unref = vi.fn();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    }) as typeof spawn;
  }

  it('initializes and analyzes an unconfigured repository in child processes', async () => {
    const dir = freshDir(false);
    const calls: Array<{ command: string; args: readonly string[]; options: unknown }> = [];
    await buildIndexInChildProcess(dir, {
      cliPath: '/openlore/dist/cli/index.js',
      spawnProcess: spawnHarness(calls),
    });

    expect(calls.map(call => call.args)).toEqual([
      ['/openlore/dist/cli/index.js', 'init'],
      ['/openlore/dist/cli/index.js', 'analyze', '--embedded', '--partial-serving'],
      // Local vectors follow the published keyword index, in a process nobody awaits.
      ['/openlore/dist/cli/index.js', 'analyze', '--background-vectors'],
    ]);
    expect(calls.every(call => call.command === process.execPath)).toBe(true);
    expect(calls.every(call => (call.options as { detached: boolean }).detached)).toBe(true);
    expect(calls.every(call => (call.options as { stdio: string }).stdio === 'ignore')).toBe(true);
  });

  it('still initializes a repository when only the user-wide config exists (even a malformed one)', async () => {
    const dir = freshDir(false);
    const prior = process.env.OPENLORE_GLOBAL_CONFIG;
    const userFile = join(dir, 'user-config.json');
    process.env.OPENLORE_GLOBAL_CONFIG = userFile;
    try {
      for (const content of ['{"generation":{"provider":"openai"}}', '{not json']) {
        writeFileSync(userFile, content);
        const calls: Array<{ command: string; args: readonly string[]; options: unknown }> = [];
        await buildIndexInChildProcess(dir, {
          cliPath: '/openlore/dist/cli/index.js',
          spawnProcess: spawnHarness(calls),
        });
        expect(calls.map(call => call.args[1])).toEqual(['init', 'analyze', 'analyze']);
      }
    } finally {
      if (prior === undefined) delete process.env.OPENLORE_GLOBAL_CONFIG;
      else process.env.OPENLORE_GLOBAL_CONFIG = prior;
    }
  });

  it('runs a repair analyze without blocking on in-process analyzer work', async () => {
    const dir = freshDir(true);
    mkdirSync(join(dir, '.openlore'), { recursive: true });
    writeFileSync(join(dir, OPENLORE_CONFIG_REL_PATH), '{}');
    const calls: Array<{ command: string; args: readonly string[]; options: unknown }> = [];

    await buildIndexInChildProcess(dir, {
      repair: true,
      cliPath: '/openlore/dist/cli/index.js',
      spawnProcess: spawnHarness(calls),
    });

    expect(calls.map(call => call.args)).toEqual([
      ['/openlore/dist/cli/index.js', 'analyze', '--reanalyze', '--embedded', '--partial-serving'],
      ['/openlore/dist/cli/index.js', 'analyze', '--background-vectors'],
    ]);
  });

  it('sheds the embedding pass for a degraded auto-init build', async () => {
    const dir = freshDir(true);
    mkdirSync(join(dir, '.openlore'), { recursive: true });
    writeFileSync(join(dir, OPENLORE_CONFIG_REL_PATH), '{}');
    const calls: Array<{ command: string; args: readonly string[]; options: unknown }> = [];

    await buildIndexInChildProcess(dir, {
      mode: 'degraded',
      cliPath: '/openlore/dist/cli/index.js',
      spawnProcess: spawnHarness(calls),
    });

    expect(calls.map(call => call.args)).toEqual([
      ['/openlore/dist/cli/index.js', 'analyze', '--no-embed', '--embedded', '--partial-serving'],
    ]);
  });

  it('keeps the parent event loop responsive while the analyzer child is running', async () => {
    const dir = freshDir(true);
    writeFileSync(join(dir, OPENLORE_CONFIG_REL_PATH), '{}');
    let child!: ChildProcess;
    const build = buildIndexInChildProcess(dir, {
      cliPath: '/openlore/dist/cli/index.js',
      spawnProcess: ((() => {
        child = new EventEmitter() as ChildProcess;
        child.unref = vi.fn();
        return child;
      }) as typeof spawn),
    });

    let ticked = false;
    await new Promise<void>(resolve => setImmediate(() => { ticked = true; resolve(); }));
    expect(ticked).toBe(true);
    child.emit('close', 0);
    await expect(build).resolves.toBeUndefined();
  });

  it('terminates an analyzer child when the MCP transport shuts down', async () => {
    const dir = freshDir(true);
    writeFileSync(join(dir, OPENLORE_CONFIG_REL_PATH), '{}');
    enableChildProcessBuilds();
    let child!: ChildProcess;
    const build = buildIndexInChildProcess(dir, {
      cliPath: '/openlore/dist/cli/index.js',
      spawnProcess: ((() => {
        child = new EventEmitter() as ChildProcess;
        child.unref = vi.fn();
        child.kill = vi.fn(() => {
          queueMicrotask(() => child.emit('close', null));
          return true;
        });
        return child;
      }) as typeof spawn),
    });
    await new Promise<void>(resolve => setImmediate(resolve));

    await stopChildProcessBuilds();

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    await expect(build).rejects.toThrow(/exited with code unknown/);
  });

  it('terminates the detached POSIX process group so heap-reexec descendants cannot survive', async () => {
    if (process.platform === 'win32') return;
    const dir = freshDir(true);
    writeFileSync(join(dir, OPENLORE_CONFIG_REL_PATH), '{}');
    enableChildProcessBuilds();
    let child!: ChildProcess;
    const processKill = vi.spyOn(process, 'kill').mockImplementation((_pid, _signal) => {
      queueMicrotask(() => child.emit('close', null));
      return true;
    });
    const build = buildIndexInChildProcess(dir, {
      cliPath: '/openlore/dist/cli/index.js',
      spawnProcess: ((() => {
        child = new EventEmitter() as ChildProcess;
        Object.defineProperty(child, 'pid', { value: 43_210 });
        child.unref = vi.fn();
        child.kill = vi.fn();
        return child;
      }) as typeof spawn),
    });
    await new Promise<void>(resolve => setImmediate(resolve));

    await stopChildProcessBuilds();

    expect(processKill).toHaveBeenCalledWith(-43_210, 'SIGTERM');
    expect(child.kill).not.toHaveBeenCalled();
    await expect(build).rejects.toThrow(/exited with code unknown/);
  });

  it('uses shell-free Windows process-tree termination with forced escalation', () => {
    const child = new EventEmitter() as ChildProcess;
    Object.defineProperty(child, 'pid', { value: 54_321 });
    child.kill = vi.fn();
    const calls: Array<{ command: string; args: readonly string[]; options: unknown }> = [];
    const spawnTreeKiller = ((command: string, args: readonly string[], options: unknown) => {
      calls.push({ command, args, options });
      const killer = new EventEmitter() as ChildProcess;
      killer.unref = vi.fn();
      return killer;
    }) as typeof spawn;

    _terminateBuildChildForTesting(child, 'SIGTERM', 'win32', spawnTreeKiller);
    _terminateBuildChildForTesting(child, 'SIGKILL', 'win32', spawnTreeKiller);

    expect(calls.map(call => call.args)).toEqual([
      ['/PID', '54321', '/T'],
      ['/PID', '54321', '/T', '/F'],
    ]);
    expect(calls.every(call => win32.isAbsolute(call.command))).toBe(true);
    expect(calls.every(call => call.command.toLowerCase().endsWith('\\system32\\taskkill.exe'))).toBe(true);
    expect(calls.every(call => (call.options as { stdio: string; windowsHide: boolean }).stdio === 'ignore')).toBe(true);
    expect(calls.every(call => (call.options as { windowsHide: boolean }).windowsHide)).toBe(true);
    expect(child.kill).not.toHaveBeenCalled();
  });
});

describe('repairInBackground (make-index-self-healing)', () => {
  afterEach(() => {
    _resetRepairServiceForTesting();
    delete process.env.OPENLORE_NO_AUTO_ANALYZE;
  });

  it('fires the injected builder for a staleness reason and records in-progress status', async () => {
    const dir = freshDir(true);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let ran = 0;
    const p = repairInBackground(dir, 'integrity-mismatched', {
      analyze: async () => { ran++; await gate; },
      log: () => {},
    });
    expect(p).not.toBeNull();
    // While the build is gated, the repair is disclosed as in-progress with its reason.
    expect(repairStatusFor(dir)).toEqual({ inProgress: true, reason: 'integrity-mismatched' });
    release();
    await p;
    expect(ran).toBe(1);
    // Completed → no longer in-progress (a later call serves fresh, no marker).
    expect(repairStatusFor(dir)).toBeUndefined();
  });

  it('is at-most-once per process per repo — a persistent trigger never thrashes', async () => {
    const dir = freshDir(true);
    let calls = 0;
    const opts = { analyze: async () => { calls++; }, log: () => {} };
    await repairInBackground(dir, 'stale-region', opts);
    // Same (or any) trigger still observed after a completed repair → disclose and stop.
    expect(repairInBackground(dir, 'stale-region', opts)).toBeNull();
    expect(repairInBackground(dir, 'analysis-age', opts)).toBeNull();
    expect(calls).toBe(1);
  });

  // #936: a call graph left at an older schema by a version upgrade.
  function writeOldSchemaStore(dir: string): string {
    const dbPath = EdgeStore.dbPath(join(dir, OPENLORE_ANALYSIS_REL_PATH));
    const old = new DatabaseSync(dbPath);
    old.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
    old.prepare('INSERT INTO schema_version (version) VALUES (1)').run();
    old.close();
    return dbPath;
  }

  it('a cold-start check over an existing index does not block a later schema-reset repair (#936)', async () => {
    const dir = freshDir(true);
    // The stdio server runs this on each tool call; it must not take the repair latch.
    expect(bootstrapAnalysisInBackground(dir, { analyze: async () => { throw new Error('should not run'); }, log: () => {} })).toBeNull();
    let calls = 0;
    const p = repairInBackground(dir, 'schema-reset', { analyze: async () => { calls++; }, log: () => {} });
    expect(p).not.toBeNull();
    await p;
    expect(calls).toBe(1);
  });

  it('does not claim a schema-reset repair succeeded while the store is still at the old schema (#936)', async () => {
    const dir = freshDir(true);
    writeOldSchemaStore(dir);
    const lines: string[] = [];
    await repairInBackground(dir, 'schema-reset', { analyze: async () => { /* skipped: wrote nothing */ }, log: m => lines.push(m) });
    expect(lines.join('\n')).not.toMatch(/Index rebuilt/);
    expect(lines.join('\n')).toMatch(/completed without producing an index/);
  });

  it('reports a schema-reset repair as rebuilt once the store opens at the current schema (#936)', async () => {
    const dir = freshDir(true);
    const dbPath = writeOldSchemaStore(dir);
    const lines: string[] = [];
    await repairInBackground(dir, 'schema-reset', {
      analyze: async () => { EdgeStore.openForAnalyze(dbPath).close(); },
      log: m => lines.push(m),
    });
    expect(lines.join('\n')).toMatch(/Index rebuilt/);
  });

  it('clears its guard on failure so a genuine retry can run', async () => {
    const dir = freshDir(true);
    let calls = 0;
    await repairInBackground(dir, 'schema-reset', {
      analyze: async () => { calls++; throw new Error('boom'); },
      log: () => {},
    });
    const p2 = repairInBackground(dir, 'schema-reset', { analyze: async () => { calls++; }, log: () => {} });
    expect(p2).not.toBeNull();
    await p2;
    expect(calls).toBe(2);
  });

  it('uses the process-registered builder when none is injected', async () => {
    const dir = freshDir(true);
    let ran = 0;
    registerRepairBuilder(async () => { ran++; });
    const p = repairInBackground(dir, 'analysis-age', { log: () => {} });
    expect(p).not.toBeNull();
    await p;
    expect(ran).toBe(1);
  });

  it('is a silent no-op when no builder is registered or injected (CLI/tests)', () => {
    const dir = freshDir(true);
    expect(repairInBackground(dir, 'analysis-age', { log: () => {} })).toBeNull();
    expect(repairStatusFor(dir)).toBeUndefined();
  });

  it('respects the OPENLORE_NO_AUTO_ANALYZE opt-out', () => {
    process.env.OPENLORE_NO_AUTO_ANALYZE = '1';
    const dir = freshDir(true);
    expect(repairInBackground(dir, 'stale-region', { analyze: async () => {}, log: () => {} })).toBeNull();
  });

  it('respects the .openlore/config.json autoInit:false opt-out', () => {
    const dir = freshDir(true);
    writeFileSync(join(dir, OPENLORE_CONFIG_REL_PATH), JSON.stringify({ autoInit: false }));
    expect(repairInBackground(dir, 'stale-region', { analyze: async () => {}, log: () => {} })).toBeNull();
  });
});

describe('host-scoped cited-file repair handoff', () => {
  afterEach(() => {
    _resetRepairServiceForTesting();
  });

  it('hands stale cited files only to the host registered for that exact root', () => {
    const hosted = freshDir(true);
    const other = freshDir(true);
    const received: Array<readonly string[]> = [];
    registerRepairHost(hosted, (files) => {
      received.push(files);
      return true;
    });

    expect(requestRepairFromHost(other, ['src/other.ts'])).toBe(false);
    expect(requestRepairFromHost(hosted, ['src/payments.ts', 'src/refunds.ts'])).toBe(true);
    expect(received).toEqual([['src/payments.ts', 'src/refunds.ts']]);
  });

  it('canonicalizes aliases while keeping sibling roots isolated', () => {
    const hosted = freshDir(true);
    const sibling = freshDir(true);
    let calls = 0;
    registerRepairHost(join(hosted, '.'), () => {
      calls++;
      return true;
    });

    expect(requestRepairFromHost(hosted, ['src/a.ts'])).toBe(true);
    expect(requestRepairFromHost(sibling, ['src/a.ts'])).toBe(false);
    expect(calls).toBe(1);
  });

  it('reports acceptance exactly as the host returns and fails soft on exceptions', () => {
    const declined = freshDir(true);
    registerRepairHost(declined, () => false);
    expect(requestRepairFromHost(declined, ['src/a.ts'])).toBe(false);

    const broken = freshDir(true);
    registerRepairHost(broken, () => { throw new Error('host stopped'); });
    expect(requestRepairFromHost(broken, ['src/b.ts'])).toBe(false);
    expect(requestRepairFromHost(broken, [])).toBe(false);
  });

  it('uses an identity-safe disposer when a host is replaced for the same root', () => {
    const dir = freshDir(true);
    const disposeOld = registerRepairHost(dir, () => false);
    const disposeCurrent = registerRepairHost(dir, () => true);

    disposeOld();
    expect(requestRepairFromHost(dir, ['src/a.ts'])).toBe(true);

    disposeCurrent();
    expect(requestRepairFromHost(dir, ['src/a.ts'])).toBe(false);
  });

  it('restores the prior same-root host when the newest registration is disposed', () => {
    const dir = freshDir(true);
    const calls: string[] = [];
    const disposeOld = registerRepairHost(dir, () => {
      calls.push('old');
      return false;
    });
    const disposeCurrent = registerRepairHost(dir, () => {
      calls.push('current');
      return true;
    });

    expect(requestRepairFromHost(dir, ['src/a.ts'])).toBe(true);
    disposeCurrent();
    expect(requestRepairFromHost(dir, ['src/a.ts'])).toBe(false);
    expect(calls).toEqual(['current', 'old']);

    disposeOld();
    expect(requestRepairFromHost(dir, ['src/a.ts'])).toBe(false);
  });
});

// ── Auto-init consent guardrails (change: unify-onboarding-entrypoint) ────────

describe('auto-init guardrails', () => {
  it('never bootstraps a directory that is not inside a git work tree', () => {
    const dir = freshDir(false, { git: false });
    let ran = 0;
    const p = bootstrapAnalysisInBackground(dir, { analyze: async () => { ran++; }, log: () => {} });
    expect(p).toBeNull();
    expect(ran).toBe(0);
    expect(takeFirstTouchNotice(dir)).toBeUndefined();
  });

  it('does not latch the non-repo refusal — a later `git init` can still bootstrap', async () => {
    const dir = freshDir(false, { git: false });
    let ran = 0;
    const opts = { analyze: async () => { ran++; }, log: () => {} };
    expect(bootstrapAnalysisInBackground(dir, opts)).toBeNull();
    mkdirSync(join(dir, '.git'), { recursive: true });
    await bootstrapAnalysisInBackground(dir, opts);
    expect(ran).toBe(1);
  });

  it('bootstraps a subdirectory of a work tree, and refuses inside .git itself', () => {
    const repo = freshDir(false);
    const nested = join(repo, 'packages', 'api');
    mkdirSync(nested, { recursive: true });
    expect(isInsideGitWorkTree(nested)).toBe(true);
    expect(isInsideGitWorkTree(join(repo, '.git', 'hooks'))).toBe(false);
  });

  it('discloses the first touch exactly once per repo, then never again', async () => {
    const dir = freshDir(false);
    await bootstrapAnalysisInBackground(dir, { analyze: async () => {}, log: () => {} });
    const notice = takeFirstTouchNotice(dir);
    expect(notice).toBeDefined();
    expect(notice).toContain('First OpenLore touch');
    expect(notice).toContain('autoInit');
    expect(notice).toContain('OPENLORE_NO_AUTO_ANALYZE');
    expect(takeFirstTouchNotice(dir)).toBeUndefined();
  });

  it('survives a build that finishes before any caller reads the notice', async () => {
    const dir = freshDir(false);
    await bootstrapAnalysisInBackground(dir, { analyze: async () => {}, log: () => {} });
    expect(repairStatusFor(dir)).toBeUndefined(); // build already done
    expect(takeFirstTouchNotice(dir)).toBeDefined(); // notice still owed
  });

  it('raises no first-touch notice for a staleness repair over an existing index', async () => {
    const dir = freshDir(true);
    await repairInBackground(dir, 'stale-region', { analyze: async () => {}, log: () => {} });
    expect(takeFirstTouchNotice(dir)).toBeUndefined();
  });

  it('degrades to a signatures/keyword build above the file-count ceiling, and says so', async () => {
    const dir = freshDir(false);
    const modes: Array<string | undefined> = [];
    const logs: string[] = [];
    await bootstrapAnalysisInBackground(dir, {
      analyze: async (_d, o) => { modes.push(o?.mode); },
      log: m => logs.push(m),
      degradeAboveFiles: 10,
      countFiles: () => 11,
    });
    expect(modes).toEqual(['degraded']);
    expect(logs.join('\n')).toContain('signatures + keyword index only');
    const notice = takeFirstTouchNotice(dir);
    expect(notice).toContain('semantic-embedding pass was shed');
  });

  it('takes the full lane at or below the ceiling', async () => {
    const dir = freshDir(false);
    const modes: Array<string | undefined> = [];
    await bootstrapAnalysisInBackground(dir, {
      analyze: async (_d, o) => { modes.push(o?.mode); },
      log: () => {},
      degradeAboveFiles: 10,
      countFiles: () => 10,
    });
    expect(modes).toEqual(['full']);
    expect(takeFirstTouchNotice(dir)).not.toContain('shed');
  });

  it('counts files with a bound — it stops as soon as the ceiling is passed', () => {
    const dir = freshDir(false);
    mkdirSync(join(dir, 'src'), { recursive: true });
    for (let i = 0; i < 12; i++) writeFileSync(join(dir, 'src', `f${i}.ts`), 'x');
    // node_modules and .git are never descended.
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), 'x');
    expect(countFilesBounded(dir, 5)).toBe(6); // stopped one past the limit
    expect(countFilesBounded(dir, 1000)).toBe(12);
  });

  it('sizes the tree exactly once, before the build — a sizing failure takes the full lane', async () => {
    const dir = freshDir(false);
    const modes: Array<string | undefined> = [];
    const order: string[] = [];
    await bootstrapAnalysisInBackground(dir, {
      analyze: async (_d, o) => { order.push('build'); modes.push(o?.mode); },
      log: () => {},
      countFiles: () => { order.push('size'); throw new Error('unreadable'); },
    });
    expect(modes).toEqual(['full']);
    expect(order).toEqual(['size', 'build']);
  });

  it('sizes the tree once per repair, not once per call', async () => {
    const dir = freshDir(false);
    let sizings = 0;
    const opts = {
      analyze: async () => {},
      log: () => {},
      countFiles: () => { sizings++; return 0; },
    };
    await bootstrapAnalysisInBackground(dir, opts);
    // The at-most-once latch means the second call starts no repair at all.
    expect(bootstrapAnalysisInBackground(dir, opts)).toBeNull();
    expect(sizings).toBe(1);
  });

  it('keeps healing a NON-git directory that already has an index', async () => {
    // The git guard exists to stop auto-init from indexing directories nobody
    // asked about. A repo with an index the user built deliberately — an imported
    // bundle, a vendored tree — must still self-heal.
    const dir = freshDir(true, { git: false });
    let ran = 0;
    const p = repairInBackground(dir, 'integrity-mismatched', {
      analyze: async () => { ran++; },
      log: () => {},
    });
    expect(p).not.toBeNull();
    await p;
    expect(ran).toBe(1);
  });

  it('refuses a directory whose .git is neither a directory nor a gitdir pointer', () => {
    const dir = freshDir(false, { git: false });
    writeFileSync(join(dir, '.git'), 'this is not a git pointer\n');
    expect(isInsideGitWorkTree(dir)).toBe(false);
    writeFileSync(join(dir, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n');
    expect(isInsideGitWorkTree(dir)).toBe(true);
  });

  it('refuses to auto-init a home directory that is itself a git repository', () => {
    const home = freshDir(false); // a dotfiles repo rooted at $HOME
    const under = join(home, 'Downloads');
    mkdirSync(under, { recursive: true });
    expect(isInsideGitWorkTree(home, home)).toBe(false);
    expect(isInsideGitWorkTree(under, home)).toBe(false);
    // A real project below it is still fine.
    const project = join(home, 'code', 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    expect(isInsideGitWorkTree(project, home)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('recognizes the home directory through a symbolic link, not just by string equality', () => {
    // A home on another volume (/home/u -> /mnt/data/u) or reached through any
    // symlink would compare unequal under a naive `resolve()` check, and the
    // dotfiles-repo refusal above would silently stop applying.
    const real = freshDir(false); // the dotfiles repo, at its real path
    const linkParent = mkdtempSync(join(tmpdir(), 'openlore-homelink-'));
    dirs.push(linkParent);
    const linked = join(linkParent, 'home');
    symlinkSync(real, linked, 'dir');
    const under = join(real, 'Downloads');
    mkdirSync(under, { recursive: true });

    // home spelled through the link, directory spelled really — and vice versa.
    expect(isInsideGitWorkTree(under, linked)).toBe(false);
    expect(isInsideGitWorkTree(join(linked, 'Downloads'), real)).toBe(false);
  });

  it('refuses a repository rooted ABOVE the home directory', () => {
    const parent = freshDir(false); // a `.git` above $HOME
    const home = join(parent, 'user');
    mkdirSync(join(home, 'projects'), { recursive: true });
    expect(isInsideGitWorkTree(join(home, 'projects'), home)).toBe(false);
  });

  it('discloses the first touch on the very call that triggered the build', async () => {
    const dir = freshDir(false);
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const p = bootstrapAnalysisInBackground(dir, {
      analyze: async () => { await gate; },
      log: () => {},
    });
    // Synchronously after the trigger, with the build still running: the response
    // that started this must be the one that carries the consent disclosure.
    const notice = takeFirstTouchNotice(dir);
    expect(notice).toContain('First OpenLore touch');
    expect(notice).toContain('autoInit');
    release();
    await p;
  });

  it('describes the lane actually chosen, even when the notice is taken late', async () => {
    const dir = freshDir(false);
    await bootstrapAnalysisInBackground(dir, {
      analyze: async () => {},
      log: () => {},
      degradeAboveFiles: 1,
      countFiles: () => 99,
    });
    // Build already finished; the retained lane still renders the degraded wording.
    expect(takeFirstTouchNotice(dir)).toContain('semantic-embedding pass was shed');
  });

  it('does no filesystem sizing on the caller\'s stack', () => {
    const dir = freshDir(false);
    let sized = false;
    const p = bootstrapAnalysisInBackground(dir, {
      analyze: async () => {},
      log: () => {},
      countFiles: () => { sized = true; return 0; },
    });
    // repairInBackground returned; the walk has not run yet. A synchronous walk
    // here would stall the tool call this service promises never to block.
    expect(sized).toBe(false);
    return p;
  });

  it('names the absent case without calling it stale', () => {
    expect(repairDisclosureText('index-absent')).toContain('No index existed');
    expect(repairDisclosureText('index-absent')).not.toContain('stale');
    expect(repairDisclosureText('stale-region')).toContain('stale index');
  });
});

describe('autoInitSuppression', () => {
  it('is undefined for an ordinary git repo with no opt-out', () => {
    expect(autoInitSuppression(freshDir(false))).toBeUndefined();
  });

  it('names the config opt-out', () => {
    const dir = freshDir(false);
    mkdirSync(join(dir, '.openlore'), { recursive: true });
    writeFileSync(join(dir, OPENLORE_CONFIG_REL_PATH), JSON.stringify({ autoInit: false }));
    expect(autoInitSuppression(dir)).toEqual({
      reason: 'config',
      detail: '"autoInit": false in the effective OpenLore configuration (user defaults or this repository\'s .openlore/config.json)',
    });
  });

  it('names the environment opt-out ahead of everything else', () => {
    const dir = freshDir(false);
    process.env.OPENLORE_NO_AUTO_ANALYZE = '1';
    expect(autoInitSuppression(dir)?.reason).toBe('env');
  });

  it('names a non-repository directory', () => {
    expect(autoInitSuppression(freshDir(false, { git: false }))?.reason).toBe('not-a-git-work-tree');
  });
});
