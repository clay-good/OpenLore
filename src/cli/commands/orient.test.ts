/**
 * Tests for the `openlore orient` CLI command.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../utils/logger.js', () => ({
  logger: {
    error: vi.fn(), info: vi.fn(), section: vi.fn(), success: vi.fn(),
    warning: vi.fn(), discovery: vi.fn(), blank: vi.fn(), debug: vi.fn(),
  },
  withLoggerOptions: (_options: unknown, callback: () => unknown) => callback(),
}));

vi.mock('../../core/services/mcp-handlers/orient.js', () => ({
  handleOrient: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, existsSync: vi.fn().mockReturnValue(false) };
});

vi.mock('../../core/services/one-shot-index-build.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/services/one-shot-index-build.js')>();
  return {
    ...actual,
    startDetachedIndexBuild: vi.fn().mockReturnValue({ state: 'unavailable' }),
    registerOneShotRepair: vi.fn(),
    runBackgroundIndexBuild: vi.fn(),
  };
});

import { TIMED_OUT, autoAcceptLine, implicitOrientRoot, intentItemLines, orientCommand, promptSubmittedOff, readStdin, withinLimit } from './orient.js';
import { appendLedgerEntries } from '../../core/decisions/ledger.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { startDetachedIndexBuild } from '../../core/services/one-shot-index-build.js';
import { EdgeStore } from '../../core/services/edge-store.js';
import { SILENCE_CONTRACT_LINE } from './orient-inject-render.js';
import { handleOrient } from '../../core/services/mcp-handlers/orient.js';
import { existsSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { join, resolve } from 'node:path';

const mockHandleOrient = vi.mocked(handleOrient);
const mockExistsSync = vi.mocked(existsSync);
const mockStartBuild = vi.mocked(startDetachedIndexBuild);

describe('orient command', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockHandleOrient.mockReset();
    mockExistsSync.mockReset().mockReturnValue(false);
    mockStartBuild.mockReset().mockReturnValue({ state: 'unavailable' });
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue('/fake/proj');
    process.exitCode = undefined;
    delete process.env.OPENLORE_INJECT_DEBUG;
    // orientCommand is a module-level singleton; commander retains option
    // values between parseAsync() calls, so reset them so one test's flags
    // (e.g. --limit 0) don't bleed into the next.
    for (const opt of ['task', 'directory', 'limit', 'json', 'lean', 'tokenBudget', 'metrics', 'inject', 'harness']) {
      orientCommand.setOptionValue(opt, undefined);
    }
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    cwdSpy.mockRestore();
    process.exitCode = undefined;
    delete process.env.OPENLORE_INJECT_DEBUG;
  });

  function output(): string {
    return consoleSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
  }

  describe('command configuration', () => {
    it('has correct name and description', () => {
      expect(orientCommand.name()).toBe('orient');
      expect(orientCommand.description().toLowerCase()).toContain('insertion');
    });

    it('exposes --task, --json, --directory and --limit options', () => {
      const longs = orientCommand.options.map(o => o.long);
      expect(longs).toContain('--task');
      expect(longs).toContain('--json');
      expect(longs).toContain('--directory');
      expect(longs).toContain('--limit');
      expect(longs).toContain('--metrics');
      expect(longs).toContain('--inject');
    });
  });

  // Regression (v2.1.4 QA): `openlore orient "<task>"` — the most natural thing a user/agent
  // types — used to silently fall through to the no-task session primer and exit 0, doing no
  // orientation. A bare positional task must now be honored, while NO task still prints the
  // primer (so the install SessionStart hook `orient --json` is unaffected).
  describe('positional [task] argument', () => {
    it('honors a bare positional task instead of printing the no-task primer', async () => {
      mockHandleOrient.mockResolvedValue({ coverage: { verdict: 'covered', questionKind: 'where-is' },
        task: 'add rate limiting',
        searchMode: 'keyword',
        relevantFiles: ['src/rl.ts'],
        relevantFunctions: [{ name: 'rateLimit', filePath: 'src/rl.ts', score: 0.9, fanIn: 3 }],
        specDomains: [],
        callPaths: [],
        suggestedTools: ['orient'],
      });
      await orientCommand.parseAsync(['add rate limiting'], { from: 'user' });
      const out = output();
      expect(mockHandleOrient).toHaveBeenCalled();
      expect(out).toContain('rateLimit'); // it actually oriented…
      expect(out).not.toContain('architectural memory is active'); // …NOT the no-task primer
    });

    it('says on the terminal which build-named folders git opened, as the JSON caller is told', async () => {
      // Without this the JSON caller learns that some of the files below come from a folder named
      // like build output and the terminal caller does not — and an insertion point in one of
      // them is a file the next build overwrites. The sibling disclosures are carried on both
      // faces for exactly this reason.
      mockHandleOrient.mockResolvedValue({
        coverage: { verdict: 'covered', questionKind: 'where-is' },
        task: 'add an entry point',
        searchMode: 'keyword',
        relevantFiles: ['bin/cli.js'],
        relevantFunctions: [{ name: 'handCraftedEntry', filePath: 'bin/cli.js', score: 0.9, fanIn: 0 }],
        specDomains: [],
        callPaths: [],
        suggestedTools: ['orient'],
        trackedSourceAdmitted: 'Some indexed files come from folders named like build output,'
          + ' opened because git tracks source in them: `bin/` (1).',
      });

      await orientCommand.parseAsync(['add an entry point'], { from: 'user' });

      expect(output()).toContain('`bin/` (1)');
    });

    it('with NO task still prints the session-start primer (install hook unaffected)', async () => {
      await orientCommand.parseAsync([], { from: 'user' });
      // Both primer variants (analysis present / absent) guide to `orient --task`,
      // and neither runs an orientation — that's what keeps the SessionStart hook safe.
      expect(output()).toContain('orient --task');
      expect(output()).not.toContain('rateLimit');
    });
  });

  describe('--inject (task-scoped injection hook)', () => {
    it('emits an attributed, ignorable block for an exact anchor, showing only what it names', async () => {
      mockExistsSync.mockImplementation((p: unknown) => String(p).endsWith('llm-context.json'));
      mockHandleOrient.mockResolvedValue({ coverage: { verdict: 'covered', questionKind: 'where-is' },
        task: 'auth flow',
        searchMode: 'hybrid',
        relevantFiles: ['src/auth/mw.ts'],
        relevantFunctions: [
          { name: 'authMiddleware', filePath: 'src/auth/mw.ts', score: 0.8, fanIn: 5 },
          { name: 'verify', filePath: 'src/auth/mw.ts', score: 0.6, fanIn: 2 },
        ],
        specDomains: ['auth'],
        callPaths: [],
        suggestedTools: ['orient'],
      });
      await orientCommand.parseAsync(['--inject', '--task', 'why does `authMiddleware` reject this?'], { from: 'user' });
      expect(output()).toContain('[OpenLore]');
      expect(output().toLowerCase()).toContain('ignore');
      expect(output()).toContain('authMiddleware — src/auth/mw.ts');
      expect(output()).not.toContain('Spec domains');
      expect(mockHandleOrient).toHaveBeenCalledWith('/fake/proj', 'authMiddleware', 8, undefined, true, 'distance', expect.objectContaining({ repoWideParseHealth: false }));
      expect(process.exitCode).toBeUndefined();
    });

    it('Gemini BeforeAgent: emits JSON context for a documented prompt payload', async () => {
      mockExistsSync.mockImplementation((p: unknown) => String(p).endsWith('llm-context.json'));
      mockHandleOrient.mockResolvedValue({ coverage: { verdict: 'covered', questionKind: 'where-is' },
        relevantFiles: ['src/auth.ts'], relevantFunctions: [{ name: 'authMiddleware', filePath: 'src/auth.ts', score: 0.8, fanIn: 5 }],
        specDomains: [], callPaths: [], suggestedTools: ['orient'],
      });
      const stdin = new PassThrough();
      const input = vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as typeof process.stdin);
      stdin.end(JSON.stringify({ session_id: 'gemini-prompt', cwd: '/fake/proj', hook_event_name: 'BeforeAgent', prompt: 'why does `authMiddleware` reject this?' }));
      try {
        await orientCommand.parseAsync(['--inject', '--harness', 'gemini'], { from: 'user' });
        const parsed = JSON.parse(output());
        expect(parsed.hookSpecificOutput.additionalContext).toContain('authMiddleware — src/auth.ts');
        expect(parsed.hookSpecificOutput).not.toHaveProperty('hookEventName');
      } finally { input.mockRestore(); }
    });

    it('prints nothing (never throws) when handleOrient returns an error result', async () => {
      mockHandleOrient.mockResolvedValue({ error: 'No analysis found.' });
      await orientCommand.parseAsync(['--inject', '--task', 'whatever'], { from: 'user' });
      // A failed lookup is silent to the agent (change: hook-reliability).
      expect(output()).toBe('');
      expect(process.exitCode).toBeUndefined();
    });

    it('prints nothing (never throws) when handleOrient throws', async () => {
      mockHandleOrient.mockRejectedValue(new Error('index mid-rebuild'));
      await orientCommand.parseAsync(['--inject', '--task', 'auth flow'], { from: 'user' });
      expect(output()).toBe('');
      expect(process.exitCode).toBeUndefined();
    });

    it('a prose prompt is not searched; silence is explained once, and the reason goes to stderr only in debug', async () => {
      mockExistsSync.mockImplementation((p: unknown) => String(p).endsWith('llm-context.json'));
      mockHandleOrient.mockResolvedValue({ coverage: { verdict: 'weak', questionKind: 'where-is' },
        task: 'update the documentation',
        searchMode: 'bm25_fallback',
        relevantFunctions: [
          { name: 'chargeCard', filePath: 'src/payments.ts', score: 18, fanIn: 0 },
          { name: 'validateAmount', filePath: 'src/payments.ts', score: 8, fanIn: 0 },
        ],
      });
      process.env.OPENLORE_INJECT_DEBUG = '1';
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

      await orientCommand.parseAsync(['--inject', '--task', 'update the documentation'], { from: 'user' });

      // No anchor: no lookup at all, and (with no session id to deduplicate on) the silence
      // contract line (change: anchor-gated-prompt-briefing).
      expect(mockHandleOrient).not.toHaveBeenCalled();
      expect(output()).toBe(SILENCE_CONTRACT_LINE);
      const stderrText = stderrSpy.mock.calls.map(c => String(c[0])).join('');
      expect(stderrText).toContain('[openlore:inject] verdict=suppressed');
      expect(stderrText).toContain('reason=no-anchor');
      expect(output()).not.toContain('verdict=suppressed');

      stderrSpy.mockClear();
      delete process.env.OPENLORE_INJECT_DEBUG;
      await orientCommand.parseAsync(['--inject', '--task', 'update the documentation'], { from: 'user' });
      expect(stderrSpy.mock.calls.map(c => String(c[0])).join('')).not.toContain('[openlore:inject]');
      stderrSpy.mockRestore();
    });
  });

  describe('no-task primer (used by the install SessionStart hook)', () => {
    it('prints a primer and does NOT call handleOrient when no task is given', async () => {
      await orientCommand.parseAsync([], { from: 'user' });
      expect(mockHandleOrient).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    });

    it('--json primer emits parseable JSON with openlore status', async () => {
      mockExistsSync.mockReturnValue(false);
      await orientCommand.parseAsync(['--json'], { from: 'user' });
      const parsed = JSON.parse(output());
      expect(parsed.openlore).toBe('no-analysis');
    });

    // change: default-decision-autopilot-with-visible-trace
    it('names decisions auto-accepted since the previous session in one line, once', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'openlore-primer-'));
      try {
        const at = '2020-01-01T00:00:00Z';
        await appendLedgerEntries(dir, [
          { id: 'aaaa1111', title: 'Use UUIDs', from: null, to: 'auto-approved', actor: 'agent', at },
          { id: 'bbbb2222', title: 'Cache specs', from: null, to: 'auto-approved', actor: 'agent', at },
        ]);
        await orientCommand.parseAsync(['--directory', dir], { from: 'user' });
        const lines = output().split('\n').filter((l) => l.includes('auto-accepted'));
        expect(lines).toEqual(['Decisions auto-accepted since last session (2): "Use UUIDs", "Cache specs" — review: openlore decisions review']);
        consoleSpy.mockClear();
        await orientCommand.parseAsync(['--directory', dir], { from: 'user' });
        expect(output()).not.toContain('auto-accepted');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('bounds the auto-accept line to three named decisions', () => {
      const line = autoAcceptLine(['a', 'b', 'c', 'd', 'e'].map((title) => ({ title })));
      expect(line).toBe('Decisions auto-accepted since last session (5): "a", "b", "c" and 2 more — review: openlore decisions review');
      expect(autoAcceptLine([])).toBeUndefined();
    });

    it('--json primer reports "ready" when analysis exists', async () => {
      mockExistsSync.mockReturnValue(true);
      await orientCommand.parseAsync(['--json'], { from: 'user' });
      const parsed = JSON.parse(output());
      expect(parsed.openlore).toBe('ready');
    });
  });

  describe('self-bootstrap (change: bootstrap-index-from-one-shot-orient)', () => {
    const notReady = { error: 'No analysis found. Run "openlore analyze" first.', notReady: true, reason: 'index-absent', remedy: 'openlore analyze' };

    it('starts a build for an absent index and tells a task caller to retry', async () => {
      mockStartBuild.mockReturnValue({ state: 'started' });
      mockHandleOrient.mockResolvedValue({ ...notReady });
      await orientCommand.parseAsync(['--json', '--task', 'x'], { from: 'user' });
      expect(mockStartBuild).toHaveBeenCalledWith(resolve('/fake/proj'), 'index-absent');
      const parsed = JSON.parse(output());
      expect(parsed.error).toContain('background build has started');
      expect(parsed.error).not.toContain('Run "openlore analyze"');
      expect(parsed).toMatchObject({ notReady: true, remedy: 'retry', indexBuild: { state: 'started' } });
      expect(process.exitCode).toBeUndefined();
    });

    it('names the reason when the build is suppressed', async () => {
      mockStartBuild.mockReturnValue({ state: 'suppressed', detail: 'OPENLORE_NO_AUTO_ANALYZE is set in this environment' });
      mockHandleOrient.mockResolvedValue({ ...notReady });
      await orientCommand.parseAsync(['--json', '--task', 'x'], { from: 'user' });
      const parsed = JSON.parse(output());
      expect(parsed.error).toContain('OPENLORE_NO_AUTO_ANALYZE');
      expect(parsed.remedy).toBe('openlore analyze');
    });

    it('the primer reports the running build', async () => {
      mockStartBuild.mockReturnValue({ state: 'running' });
      await orientCommand.parseAsync(['--json'], { from: 'user' });
      expect(JSON.parse(output()).message).toContain('a build is already running');
    });

    it('--inject says nothing to the agent while a build runs: no build note, no "run analyze" pointer (hook-reliability 9.4)', async () => {
      for (const state of ['started', 'running'] as const) {
        consoleSpy.mockClear();
        mockStartBuild.mockReturnValue({ state });
        mockHandleOrient.mockResolvedValue({ ...notReady });
        await orientCommand.parseAsync(['--inject', '--task', 'fix the auth flow bug'], { from: 'user' });
        expect(output()).toBe('');
        expect(mockStartBuild).toHaveBeenCalled();
      }
    });

    it('--inject says nothing outside a git work tree with no index and no build', async () => {
      mockStartBuild.mockReturnValue({ state: 'suppressed', detail: 'this directory is not inside a git work tree' });
      mockHandleOrient.mockResolvedValue({ ...notReady });
      await orientCommand.parseAsync(['--inject', '--task', 'fix the auth flow bug'], { from: 'user' });
      expect(output()).toBe('');
    });

    it('starts no build when an analysis exists', async () => {
      mockExistsSync.mockReturnValue(true);
      await orientCommand.parseAsync(['--json'], { from: 'user' });
      expect(mockStartBuild).not.toHaveBeenCalled();
    });

    it('starts a stale-region rebuild when analysis exists but the call graph is empty (schema reset)', async () => {
      // Regression (change: self-heal-empty-graph-index): a version-upgrade schema reset
      // empties the edge store. Before the fix, orient saw hasAnalysis=true and started NO
      // build, so the one-shot install hooks degraded to search every turn and never
      // self-healed — the async read-path repair dies on the CLI's process.exit(0). The
      // empty graph must now kick a SYNCHRONOUS rebuild, exactly as an absent index does.
      mockExistsSync.mockReturnValue(true); // llm-context.json present → hasAnalysis(root)
      const existsSpy = vi.spyOn(EdgeStore, 'exists').mockReturnValue(true);
      const dbPathSpy = vi.spyOn(EdgeStore, 'dbPath').mockReturnValue('/fake/proj/.openlore/analysis/call-graph.db');
      const openSpy = vi.spyOn(EdgeStore, 'open').mockReturnValue(
        { notReady: null, countNodes: () => 0, close: () => {} } as unknown as ReturnType<typeof EdgeStore.open>,
      );
      mockStartBuild.mockReturnValue({ state: 'started' });
      mockHandleOrient.mockResolvedValue({ task: 'x', searchMode: 'bm25_fallback', relevantFunctions: [] });
      try {
        await orientCommand.parseAsync(['--json', '--task', 'x'], { from: 'user' });
        expect(mockStartBuild).toHaveBeenCalledWith(resolve('/fake/proj'), 'stale-region');
      } finally {
        existsSpy.mockRestore();
        dbPathSpy.mockRestore();
        openSpy.mockRestore();
      }
    });
  });

  describe('with a task', () => {
    it('passes task, directory and limit through to handleOrient', async () => {
      mockHandleOrient.mockResolvedValue({ coverage: { verdict: 'uncovered', questionKind: 'where-is' }, task: 't', searchMode: 'bm25_fallback', relevantFunctions: [] });
      await orientCommand.parseAsync(['--task', 'add rate limiting', '--limit', '7'], { from: 'user' });
      // args: (dir, task, limit, tokenBudget=undefined, lean=false).
      expect(mockHandleOrient).toHaveBeenCalledWith('/fake/proj', 'add rate limiting', 7, undefined, false);
    });

    it('passes --token-budget through to handleOrient', async () => {
      mockHandleOrient.mockResolvedValue({ coverage: { verdict: 'uncovered', questionKind: 'where-is' }, task: 't', searchMode: 'bm25_fallback', relevantFunctions: [] });
      await orientCommand.parseAsync(['--task', 'auth flow', '--limit', '5', '--token-budget', '400'], { from: 'user' });
      expect(mockHandleOrient).toHaveBeenCalledWith('/fake/proj', 'auth flow', 5, 400, false);
    });

    it('passes --lean through to handleOrient (Spec 27)', async () => {
      // Commander v12 retains option values across parseAsync on the same command
      // instance, so clear --token-budget that a prior test set.
      orientCommand.setOptionValue('tokenBudget', undefined);
      mockHandleOrient.mockResolvedValue({ coverage: { verdict: 'uncovered', questionKind: 'where-is' }, task: 't', searchMode: 'bm25_fallback', relevantFunctions: [], lean: true });
      await orientCommand.parseAsync(['--task', 'who calls foo', '--lean'], { from: 'user' });
      expect(mockHandleOrient).toHaveBeenCalledWith('/fake/proj', 'who calls foo', 5, undefined, true);
    });

    it('--json emits the full result object as JSON', async () => {
      mockHandleOrient.mockResolvedValue({ coverage: { verdict: 'uncovered', questionKind: 'where-is' }, task: 'x', searchMode: 'hybrid', relevantFunctions: [] });
      await orientCommand.parseAsync(['--json', '--task', 'x'], { from: 'user' });
      const parsed = JSON.parse(output());
      expect(parsed.searchMode).toBe('hybrid');
    });

    it('--json carries cited-file staleness in the single JSON document', async () => {
      mockHandleOrient.mockResolvedValue({ coverage: { verdict: 'uncovered', questionKind: 'where-is' },
        task: 'refundCard behavior',
        searchMode: 'bm25_fallback',
        relevantFunctions: [],
        indexStaleness: {
          staleFiles: ['src/payments.ts'],
          note: 'The index is behind the working tree for: "src/payments.ts".',
        },
      });
      await orientCommand.parseAsync(['--json', '--task', 'refundCard behavior'], { from: 'user' });

      const parsed = JSON.parse(output());
      expect(parsed.indexStaleness.staleFiles).toEqual(['src/payments.ts']);
      expect(consoleSpy).toHaveBeenCalledTimes(1);
    });

    it('rejects a non-positive --limit', async () => {
      await orientCommand.parseAsync(['--task', 'x', '--limit', '0'], { from: 'user' });
      expect(process.exitCode).toBe(1);
      expect(mockHandleOrient).not.toHaveBeenCalled();
    });

    it('sets exitCode=1 and emits JSON error when handleOrient throws (--json)', async () => {
      mockHandleOrient.mockRejectedValue(new Error('boom'));
      await orientCommand.parseAsync(['--json', '--task', 'x'], { from: 'user' });
      expect(process.exitCode).toBe(1);
      const parsed = JSON.parse(output());
      expect(parsed.error).toBe('boom');
    });

    it('--json keeps stdout pure JSON even when the handler logs to stdout', async () => {
      // handleOrient → validateDirectory writes "[ok] Successfully validated…"
      // to stdout via console.log. In --json mode that must be routed away so
      // wrapper scripts get parseable JSON. Simulate the stray write.
      mockHandleOrient.mockImplementation(async () => {
        console.log('[ok] Successfully validated directory: /fake/proj');
        return { task: 'x', searchMode: 'bm25_fallback', relevantFunctions: [], coverage: { verdict: 'uncovered', questionKind: 'where-is' } };
      });
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      await orientCommand.parseAsync(['--json', '--task', 'x'], { from: 'user' });
      // The stray line must NOT be on the captured console.log stdout…
      expect(output()).not.toContain('Successfully validated');
      // …and what IS on stdout must be valid JSON.
      const parsed = JSON.parse(output());
      expect(parsed.searchMode).toBe('bm25_fallback');
      // The stray line was redirected to stderr instead.
      const stderrText = stderrSpy.mock.calls.map(c => String(c[0])).join('');
      expect(stderrText).toContain('Successfully validated');
      stderrSpy.mockRestore();
    });
  });

  describe('--metrics (opt-in performance readout, Issue #128)', () => {
    it('reports wall time and output size to stderr, leaving stdout JSON clean', async () => {
      mockHandleOrient.mockResolvedValue({ coverage: { verdict: 'uncovered', questionKind: 'where-is' }, task: 'x', searchMode: 'hybrid', relevantFunctions: [] });
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      await orientCommand.parseAsync(['--json', '--metrics', '--task', 'x'], { from: 'user' });
      const stderrText = stderrSpy.mock.calls.map(c => String(c[0])).join('');
      expect(stderrText).toContain('[orient:metrics]');
      expect(stderrText).toMatch(/wall=[\d.]+ms/);
      expect(stderrText).toMatch(/output≈\d+ tokens/);
      // The metrics line must not leak onto stdout (wrappers parse stdout as JSON).
      const parsed = JSON.parse(output());
      expect(parsed.searchMode).toBe('hybrid');
      stderrSpy.mockRestore();
    });

    it('writes no metrics line when --metrics is omitted (off by default)', async () => {
      mockHandleOrient.mockResolvedValue({ coverage: { verdict: 'uncovered', questionKind: 'where-is' }, task: 'x', searchMode: 'hybrid', relevantFunctions: [] });
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      await orientCommand.parseAsync(['--json', '--task', 'x'], { from: 'user' });
      const stderrText = stderrSpy.mock.calls.map(c => String(c[0])).join('');
      expect(stderrText).not.toContain('[orient:metrics]');
      stderrSpy.mockRestore();
    });
  });

  // readStdin underlies --inject's stdin path. The load-bearing property is that
  // it never keeps the process alive: a writer that opens the pipe but never
  // closes it must not stall the user's turn (regression: the fallback timer
  // resolved the promise but left stdin referenced, so the process hung at EOF).
  describe('readStdin (hook stdin, fail-open)', () => {
    function fakeStream(): PassThrough & { isTTY?: boolean } {
      return new PassThrough() as PassThrough & { isTTY?: boolean };
    }

    it('resolves with the piped payload when the stream ends', async () => {
      const s = fakeStream();
      const p = readStdin(s as unknown as NodeJS.ReadStream, 1000);
      s.write('{"prompt":"hi"}');
      s.end();
      expect(await p).toBe('{"prompt":"hi"}');
    });

    it('resolves via the fallback (and detaches) when stdin stays open past EOF', async () => {
      const s = fakeStream();
      const p = readStdin(s as unknown as NodeJS.ReadStream, 30);
      s.write('partial');
      // deliberately never call s.end() — simulate a writer holding the pipe open
      expect(await p).toBe('partial');
      // The stream must be torn down so it can't keep the event loop alive.
      expect(s.isPaused()).toBe(true);
      expect(s.listenerCount('data')).toBe(0);
    });

    it('resolves empty immediately for a TTY (nothing piped)', async () => {
      const s = fakeStream();
      s.isTTY = true;
      expect(await readStdin(s as unknown as NodeJS.ReadStream, 1000)).toBe('');
    });
  });
});

describe('implicitOrientRoot', () => {
  beforeEach(() => mockExistsSync.mockReset().mockReturnValue(false));

  it('serves the nearest ancestor index from a subdirectory instead of building a second one', () => {
    const repo = resolve('/work/repo');
    mockExistsSync.mockImplementation((p) => String(p) === join(repo, '.openlore', 'analysis', 'llm-context.json'));
    expect(implicitOrientRoot(join(repo, 'src', 'deep'))).toBe(repo);
  });

  it('stops at the git work-tree root and never takes a parent repository index', () => {
    const outer = resolve('/work/outer');
    const inner = join(outer, 'vendor', 'inner');
    mockExistsSync.mockImplementation((p) => String(p) === join(inner, '.git')
      || String(p) === join(outer, '.openlore', 'analysis', 'llm-context.json'));
    expect(implicitOrientRoot(join(inner, 'src'))).toBe(inner);
  });

  it('keeps the start directory when nothing encloses it', () => {
    expect(implicitOrientRoot('/fake/proj')).toBe('/fake/proj');
  });
});

describe('the prompt-submitted moment (change: hook-reliability)', () => {
  it('withinLimit: a passed limit settles to TIMED_OUT, a throw to silence, an answer to itself', async () => {
    await expect(withinLimit(() => new Promise(r => setTimeout(() => r('late'), 200)), 5)).resolves.toBe(TIMED_OUT);
    await expect(withinLimit(async () => { throw new Error('boom'); }, 1000)).resolves.toBe('');
    await expect(withinLimit(async () => 'block', 1000)).resolves.toBe('block');
  });

  it('promptSubmittedOff reads hooks.prompt-submitted, and an unreadable config is on', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await vi.importActual<typeof import('node:fs')>('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'olpromptoff-'));
    try {
      expect(promptSubmittedOff(dir)).toBe(false);
      mkdirSync(join(dir, '.openlore'));
      writeFileSync(join(dir, '.openlore', 'config.json'), JSON.stringify({ hooks: { 'prompt-submitted': false } }));
      expect(promptSubmittedOff(dir)).toBe(true);
      writeFileSync(join(dir, '.openlore', 'config.json'), JSON.stringify({ hooks: { 'prompt-submitted': true } }));
      expect(promptSubmittedOff(dir)).toBe(false);
      writeFileSync(join(dir, '.openlore', 'config.json'), '{"hooks": {');
      expect(promptSubmittedOff(dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('intentItemLines: the text output shows the other spec sources (task 12.4)', () => {
  it('prints nothing for a result with none of the fields (an OpenSpec-only repository)', () => {
    expect(intentItemLines({ task: 't', specDomains: [{ domain: 'billing' }] })).toEqual([]);
  });

  it('states the sources, each item with file and line, and how many matches are not shown', () => {
    const lines = intentItemLines({
      specSources: { found: ['adr', 'spec-kit'], lookedFor: ['openspec', 'spec-kit', 'adr'] },
      adrItems: [{ title: 'Use one gateway', file: 'docs/adr/0001.md', line: 1, status: 'Accepted' }, { title: 'No status', file: 'docs/adr/0002.md', line: 3 }],
      adrItemsMatched: 7,
      specItems: [{ source: 'spec-kit', kind: 'requirement', text: 'FR-001: System MUST refund', file: 'specs/001/spec.md', line: 13 }],
      notAssessed: [{ source: 'adr', file: 'docs/adr/big.md', reason: 'larger than 256 KB: not read' }],
    });
    expect(lines).toEqual([
      '', 'Spec sources: adr, spec-kit (looked for: openspec, spec-kit, adr)',
      '', 'ADR items (matched by words of the task; not anchored to code):',
      '  docs/adr/0001.md:1  Use one gateway [Accepted]',
      '  docs/adr/0002.md:3  No status',
      '  2 of 7 matches shown',
      '', 'Spec items (matched by words of the task; not anchored to code):',
      '  specs/001/spec.md:13  [spec-kit requirement] FR-001: System MUST refund',
      '', 'Found and not read:',
      '  adr docs/adr/big.md: larger than 256 KB: not read',
    ]);
  });

  it('says "none found" with what was looked for, and strips terminal escapes from repository text', () => {
    expect(intentItemLines({ specSources: { found: [], lookedFor: ['openspec', 'adr'] } })).toEqual(['', 'Spec sources: none found (looked for: openspec, adr)']);
    const [, , line] = intentItemLines({ adrItems: [{ title: 'Evil \u001b[2J\u001b]0;owned\u0007title', file: 'docs/adr/x.md', line: 1 }] });
    expect(line).not.toContain('\u001b');
    expect(line).not.toContain('\u0007');
    expect(line).toContain('docs/adr/x.md:1');
  });
});
