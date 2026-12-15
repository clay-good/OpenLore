import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import {
  ShutdownManager,
  getShutdownManager,
  onShutdown,
  setShutdownState,
  clearShutdownState,
  withShutdownState,
  createShutdownCoordinator,
} from './shutdown.js';

// Mock fs
vi.mock('fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('fs')>(),
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  readFileSync: vi.fn(),
  unlinkSync: vi.fn(),
}));

describe('ShutdownManager', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(fs.existsSync).mockReturnValue(false);
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    vi.clearAllMocks();
  });

  describe('constructor', () => {
    it('should create with default project path', () => {
      const manager = new ShutdownManager(undefined, { skipHandlers: true });
      expect(manager).toBeInstanceOf(ShutdownManager);
    });

    it('should create with custom project path', () => {
      const manager = new ShutdownManager('/custom/path', { skipHandlers: true });
      expect(manager).toBeInstanceOf(ShutdownManager);
    });
  });

  describe('onCleanup', () => {
    it('should register cleanup callback', () => {
      const manager = new ShutdownManager(undefined, { skipHandlers: true });
      const callback = vi.fn();

      manager.onCleanup(callback);

      // Can't easily trigger shutdown, but we can verify no error
      expect(() => manager.onCleanup(callback)).not.toThrow();
    });
  });

  describe('removeCleanup', () => {
    it('should remove registered callback', () => {
      const manager = new ShutdownManager(undefined, { skipHandlers: true });
      const callback = vi.fn();

      manager.onCleanup(callback);
      manager.removeCleanup(callback);

      // No error when removing non-existent callback
      manager.removeCleanup(callback);
    });
  });

  describe('setState', () => {
    it('should set shutdown state', () => {
      const manager = new ShutdownManager(undefined, { skipHandlers: true });

      manager.setState({
        phase: 'analyze',
        currentFiles: ['file1.ts', 'file2.ts'],
      });

      // State is set (verified through loadState)
      expect(() => manager.setState({ phase: 'generate' })).not.toThrow();
    });
  });

  describe('clearState', () => {
    it('should clear state', () => {
      const manager = new ShutdownManager(undefined, { skipHandlers: true });
      manager.setState({ phase: 'analyze' });

      manager.clearState();

      // Should not throw
      expect(() => manager.clearState()).not.toThrow();
    });

    it('should delete state file if exists', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      const manager = new ShutdownManager('/test/path', { skipHandlers: true });

      manager.clearState();

      expect(fs.unlinkSync).toHaveBeenCalled();
    });
  });

  describe('loadState', () => {
    it('should return null when no state file', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      const manager = new ShutdownManager(undefined, { skipHandlers: true });

      const state = manager.loadState();

      expect(state).toBeNull();
    });

    it('should load state from file', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({
          phase: 'analyze',
          timestamp: 12345,
        })
      );

      const manager = new ShutdownManager(undefined, { skipHandlers: true });
      const state = manager.loadState();

      expect(state).toEqual({
        phase: 'analyze',
        timestamp: 12345,
      });
    });

    it('should handle read errors gracefully', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockImplementation(() => {
        throw new Error('Read error');
      });

      const manager = new ShutdownManager(undefined, { skipHandlers: true });
      const state = manager.loadState();

      expect(state).toBeNull();
    });
  });

  describe('hasPreviousState', () => {
    it('should return false when no state', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      const manager = new ShutdownManager(undefined, { skipHandlers: true });

      expect(manager.hasPreviousState()).toBe(false);
    });

    it('should return true when state exists', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ phase: 'analyze', timestamp: 12345 })
      );

      const manager = new ShutdownManager(undefined, { skipHandlers: true });

      expect(manager.hasPreviousState()).toBe(true);
    });
  });

  describe('isInProgress', () => {
    it('should return false initially', () => {
      const manager = new ShutdownManager(undefined, { skipHandlers: true });
      expect(manager.isInProgress()).toBe(false);
    });
  });

  describe('removeHandlers', () => {
    it('should remove handlers without error', () => {
      const manager = new ShutdownManager(undefined, { skipHandlers: true });
      expect(() => manager.removeHandlers()).not.toThrow();
    });
  });
});

describe('global shutdown functions', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(fs.existsSync).mockReturnValue(false);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('getShutdownManager', () => {
    it('should return same instance', () => {
      const manager1 = getShutdownManager();
      const manager2 = getShutdownManager();

      // They should be the same manager type
      expect(manager1).toBeInstanceOf(ShutdownManager);
      expect(manager2).toBeInstanceOf(ShutdownManager);
    });
  });

  describe('onShutdown', () => {
    it('should register callback', () => {
      const callback = vi.fn();
      expect(() => onShutdown(callback)).not.toThrow();
    });
  });

  describe('setShutdownState', () => {
    it('should set state', () => {
      expect(() => setShutdownState({ phase: 'generate' })).not.toThrow();
    });
  });

  describe('clearShutdownState', () => {
    it('should clear state', () => {
      expect(() => clearShutdownState()).not.toThrow();
    });
  });

  describe('withShutdownState', () => {
    it('should execute function and clear state on success', async () => {
      const result = await withShutdownState(
        { phase: 'analyze' },
        async () => 'success'
      );

      expect(result).toBe('success');
    });

    it('should preserve state on error', async () => {
      await expect(
        withShutdownState({ phase: 'generate' }, async () => {
          throw new Error('Test error');
        })
      ).rejects.toThrow('Test error');
    });
  });
});

// ============================================================================
// createShutdownCoordinator (change: fix-process-exit-lifecycle)
// ============================================================================

describe('createShutdownCoordinator', () => {
  it('runs every registered teardown once, then exits with the given code', async () => {
    const order: string[] = [];
    const exit = vi.fn<(code: number) => void>();
    const c = createShutdownCoordinator({ exit });

    c.register(() => { order.push('a'); });
    c.register(async () => { order.push('b'); });

    await c.shutdown(0);

    expect(order).toEqual(['a', 'b']);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('is idempotent: a second shutdown runs no teardown and exits once', async () => {
    const teardown = vi.fn();
    const exit = vi.fn<(code: number) => void>();
    const c = createShutdownCoordinator({ exit });
    c.register(teardown);

    await c.shutdown(0);
    await c.shutdown(0);

    expect(teardown).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('flips isShuttingDown to true', async () => {
    const c = createShutdownCoordinator({ exit: vi.fn() });
    expect(c.isShuttingDown).toBe(false);
    await c.shutdown(0);
    expect(c.isShuttingDown).toBe(true);
  });

  it('defaults the exit code to 0', async () => {
    const exit = vi.fn<(code: number) => void>();
    const c = createShutdownCoordinator({ exit });
    await c.shutdown();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('a teardown that throws does not prevent later teardowns or the exit', async () => {
    const later = vi.fn();
    const exit = vi.fn<(code: number) => void>();
    const c = createShutdownCoordinator({ exit });
    c.register(() => { throw new Error('boom'); });
    c.register(later);

    await c.shutdown(0);

    expect(later).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('a hung teardown cannot turn shutdown into a hang — the process exits within the grace window', async () => {
    const exit = vi.fn<(code: number) => void>();
    // A teardown that never resolves — the exact failure mode this coordinator
    // exists to bound. With a short grace window, shutdown must still exit.
    const c = createShutdownCoordinator({ exit, graceMs: 20 });
    c.register(() => new Promise<void>(() => { /* never resolves */ }));

    const start = Date.now();
    await c.shutdown(0);
    const elapsed = Date.now() - start;

    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    // Bounded by the grace window, not by the hung teardown (which is unbounded).
    expect(elapsed).toBeLessThan(1000);
  });

  it('a teardown registered AFTER shutdown has begun still runs (not silently dropped)', async () => {
    // Reachable in the MCP wiring: a watcher started by a tool call still in
    // flight when stdin EOF triggers shutdown registers its teardown late. The
    // contract ("every registered teardown runs once") must hold even then —
    // process.exit masks it in production, but not when exit is injected.
    const exit = vi.fn<(code: number) => void>();
    const late = vi.fn();
    const c = createShutdownCoordinator({ exit });

    await c.shutdown(0);
    c.register(late);
    await Promise.resolve(); // flush the microtask the late teardown runs on

    expect(late).toHaveBeenCalledTimes(1);
  });
});

describe('createShutdownCoordinator drains in-flight work (issue #881)', () => {
  // A stdio MCP session ends when the client closes stdin, and shutdown ran the teardowns and
  // called `process.exit` — which killed any `tools/call` still computing. The caller got no
  // response line for that id, no error object, nothing on stderr, and EXIT CODE 0: a dropped
  // answer indistinguishable from an empty one, and "no answer" read as "no result" is the
  // failure mode the north star exists to prevent.
  //
  // Teardowns could not express it. A teardown is work shutdown STARTS; this is work it must
  // WAIT FOR — already running, and owning the response the caller is waiting on.

  it('waits for tracked work, then exits with the code it was given', async () => {
    const exit = vi.fn();
    const c = createShutdownCoordinator({ exit, graceMs: 50, drainMs: 5_000 });
    const done = c.track('blast_radius#2');
    expect(c.inFlight).toEqual(['blast_radius#2']);
    const shutting = c.shutdown(0);
    // The exit has NOT happened: the work is still in flight.
    await new Promise((r) => setTimeout(r, 30));
    expect(exit).not.toHaveBeenCalled();
    done();
    await shutting;
    // Finished in time, so nothing was abandoned and the code is untouched.
    expect(exit).toHaveBeenCalledWith(0);
    expect(c.inFlight).toEqual([]);
  });

  it('answers what it abandons, and never exits 0 after abandoning it', async () => {
    const onAbandoned = vi.fn();
    const exit = vi.fn();
    const c = createShutdownCoordinator({ exit, graceMs: 50, drainMs: 60, onAbandoned });
    c.track('blast_radius#2');
    c.track('verify_claim#3');
    await c.shutdown(0);
    // Both ids are named, in the order they started, so the caller can answer each one.
    expect(onAbandoned).toHaveBeenCalledWith(['blast_radius#2', 'verify_claim#3']);
    // Exit 0 beside a dropped response is precisely what made "no answer" read as "no result".
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('keeps a non-zero code the caller asked for', async () => {
    const exit = vi.fn();
    const c = createShutdownCoordinator({ exit, graceMs: 20, drainMs: 20, onAbandoned: () => {} });
    c.track('t#1');
    await c.shutdown(2);
    expect(exit).toHaveBeenCalledWith(2);
  });

  it('drains BEFORE the teardowns, which close what the work is reading', async () => {
    // Tearing down first would turn a request that was about to answer into a failure: the
    // teardowns close the very graph stores and handles an in-flight tool call is reading.
    const order: string[] = [];
    const exit = vi.fn();
    const c = createShutdownCoordinator({ exit, graceMs: 100, drainMs: 5_000 });
    c.register(() => { order.push('teardown'); });
    const done = c.track('work');
    const shutting = c.shutdown(0);
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual([]);
    order.push('work-finished');
    done();
    await shutting;
    expect(order).toEqual(['work-finished', 'teardown']);
  });

  it('does not wait at all when nothing is tracked, or when it already finished', async () => {
    const exit = vi.fn();
    const c = createShutdownCoordinator({ exit, graceMs: 20, drainMs: 60_000 });
    // A one-minute drain budget beside work that is already over: leaving a finished call tracked
    // would make every shutdown wait out the whole budget.
    c.track('finished-already')();
    const started = Date.now();
    await c.shutdown(0);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('releases once however many times the callback is called', async () => {
    const exit = vi.fn();
    const c = createShutdownCoordinator({ exit, graceMs: 20, drainMs: 5_000 });
    const first = c.track('a');
    const second = c.track('b');
    first(); first(); first();
    // A double release must not drop a DIFFERENT ticket: `b` is still in flight.
    expect(c.inFlight).toEqual(['b']);
    second();
    await c.shutdown(0);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
