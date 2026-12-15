/**
 * Graceful shutdown handling for openlore CLI
 */

import * as fs from 'fs';
import * as path from 'path';
import { OPENLORE_DIR, ARTIFACT_SHUTDOWN_STATE } from '../constants.js';
import { confinedAtomicWriteFileSync, confinedUnlinkSync, outputWriteRoot } from './path-confinement.js';

export interface ShutdownState {
  /** Current phase when interrupted */
  phase: 'init' | 'analyze' | 'generate' | 'verify';
  /** Files that were being processed */
  currentFiles?: string[];
  /** Partial results that were saved */
  savedResults?: string;
  /** Timestamp of interruption */
  timestamp: number;
}

type CleanupCallback = () => void | Promise<void>;

/**
 * Manages graceful shutdown with cleanup callbacks
 */
export class ShutdownManager {
  private callbacks: CleanupCallback[] = [];
  private isShuttingDown = false;
  private state: ShutdownState | null = null;
  private stateFile: string;
  private projectPath: string;
  private handlers: Map<string, (...args: unknown[]) => void> = new Map();
  private handlersAttached = false;

  constructor(projectPath: string = process.cwd(), options?: { skipHandlers?: boolean }) {
    this.projectPath = projectPath;
    this.stateFile = path.join(projectPath, OPENLORE_DIR, ARTIFACT_SHUTDOWN_STATE);
    // Skip handlers in test environment or when explicitly disabled
    if (!options?.skipHandlers && process.env.NODE_ENV !== 'test') {
      this.setupHandlers();
    }
  }

  private setupHandlers(): void {
    if (this.handlersAttached) return;
    this.handlersAttached = true;

    const sigintHandler = () => this.handleShutdown('SIGINT');
    const sigtermHandler = () => this.handleShutdown('SIGTERM');
    const exceptionHandler = (error: Error) => {
      console.error('\n❌ Uncaught exception:', error.message);
      this.handleShutdown('uncaughtException');
    };
    const rejectionHandler = (reason: unknown) => {
      console.error('\n❌ Unhandled rejection:', reason);
      this.handleShutdown('unhandledRejection');
    };

    // Store handlers for potential cleanup
    this.handlers.set('SIGINT', sigintHandler);
    this.handlers.set('SIGTERM', sigtermHandler);
    this.handlers.set('uncaughtException', exceptionHandler as (...args: unknown[]) => void);
    this.handlers.set('unhandledRejection', rejectionHandler as (...args: unknown[]) => void);

    // Handle Ctrl+C
    process.on('SIGINT', sigintHandler);

    // Handle termination signal
    process.on('SIGTERM', sigtermHandler);

    // Handle uncaught exceptions
    process.on('uncaughtException', exceptionHandler);

    // Handle unhandled promise rejections
    process.on('unhandledRejection', rejectionHandler);
  }

  /**
   * Remove all registered signal handlers (for testing)
   */
  removeHandlers(): void {
    for (const [event, handler] of this.handlers) {
      process.removeListener(event, handler);
    }
    this.handlers.clear();
    this.handlersAttached = false;
  }

  private async handleShutdown(signal: string): Promise<void> {
    if (this.isShuttingDown) {
      console.log('\n⚠️  Force quitting...');
      process.exit(1);
    }

    this.isShuttingDown = true;
    console.log('\n\n🛑 Interrupted! Cleaning up...');

    // Save state if we have one
    if (this.state) {
      await this.saveState();
    }

    // Run cleanup callbacks in reverse order (copy to avoid mutating the array)
    for (const callback of [...this.callbacks].reverse()) {
      try {
        await callback();
      } catch (error) {
        console.error('Cleanup error:', error);
      }
    }

    // Show resume suggestion
    this.showResumeSuggestion();

    process.exit(signal === 'SIGINT' ? 130 : 1);
  }

  /**
   * Register a cleanup callback to run on shutdown
   */
  onCleanup(callback: CleanupCallback): void {
    this.callbacks.push(callback);
  }

  /**
   * Remove a cleanup callback
   */
  removeCleanup(callback: CleanupCallback): void {
    const index = this.callbacks.indexOf(callback);
    if (index !== -1) {
      this.callbacks.splice(index, 1);
    }
  }

  /**
   * Set the current state for potential resume
   */
  setState(state: Partial<ShutdownState>): void {
    this.state = {
      phase: state.phase ?? 'init',
      currentFiles: state.currentFiles,
      savedResults: state.savedResults,
      timestamp: Date.now(),
    };
  }

  /**
   * Clear state (call on successful completion)
   */
  clearState(): void {
    this.state = null;
    // Remove state file if it exists
    try {
      if (fs.existsSync(this.stateFile)) {
        confinedUnlinkSync(outputWriteRoot(path.dirname(this.stateFile)), this.stateFile);
      }
    } catch {
      // Ignore errors
    }
  }

  /**
   * Save state to file for potential resume
   */
  private async saveState(): Promise<void> {
    if (!this.state) return;

    try {
      // Confined: a repository can commit a link at the state file's path, and a plain write
      // would follow it out of the repository.
      confinedAtomicWriteFileSync(this.projectPath, this.stateFile, JSON.stringify(this.state, null, 2));
      console.log(`📝 State saved to ${this.stateFile}`);
    } catch (error) {
      console.error('Failed to save state:', error);
    }
  }

  /**
   * Load previous shutdown state
   */
  loadState(): ShutdownState | null {
    try {
      if (fs.existsSync(this.stateFile)) {
        const content = fs.readFileSync(this.stateFile, 'utf-8');
        return JSON.parse(content);
      }
    } catch {
      // Ignore errors
    }
    return null;
  }

  /**
   * Check if there's a previous interrupted session
   */
  hasPreviousState(): boolean {
    return this.loadState() !== null;
  }

  private showResumeSuggestion(): void {
    if (!this.state) return;

    console.log('\n📋 To resume from where you left off:');

    switch (this.state.phase) {
      case 'init':
        console.log('   Run: openlore init');
        break;
      case 'analyze':
        console.log('   Run: openlore analyze');
        if (this.state.savedResults) {
          console.log(`   Partial analysis saved to: ${this.state.savedResults}`);
        }
        break;
      case 'generate':
        console.log('   Run: openlore generate   (resumes the interrupted generation)');
        if (this.state.savedResults) {
          console.log(`   Partial specs saved to: ${this.state.savedResults}`);
        }
        break;
      case 'verify':
        console.log('   Run: openlore verify');
        break;
    }

    console.log('');
  }

  /**
   * Check if shutdown is in progress
   */
  isInProgress(): boolean {
    return this.isShuttingDown;
  }
}

// ============================================================================
// Transport-lifetime coordinator (change: fix-process-exit-lifecycle)
// ============================================================================

/**
 * A single idempotent teardown path for a surface whose lifetime is bound to a
 * transport — the MCP stdio server, whose lifetime is its stdin. Distinct from
 * {@link ShutdownManager}, which is the analyze/generate pipeline's interrupt
 * handler (resume state, banner, exit 130). This one has no state file and no
 * banner: a closed transport is ordinary end-of-work, so it exits 0 by default.
 *
 * Every way the surface can end — stdin EOF, `SIGINT`, `SIGTERM` — routes
 * through one `shutdown()`, so no signal implements a partial teardown of its
 * own and running it twice is harmless. Teardown is bounded: a handle that hangs
 * on close cannot turn "exit on EOF" back into a hang, because the process
 * exits once the grace window elapses regardless.
 */
export interface ShutdownCoordinator {
  /** Register a teardown to run once, on the first shutdown. */
  register(teardown: CleanupCallback): void;
  /**
   * Register work that must FINISH before the process exits, and return the callback that
   * reports it done. Call it exactly once; calling it twice is ignored.
   *
   * A stdio MCP session ends when the client closes stdin, and shutdown ran the teardowns and
   * called `process.exit` — which killed any `tools/call` still computing. The caller got no
   * response line for that id, no error object, nothing on stderr, and exit code 0: a dropped
   * answer indistinguishable from an empty one, which is the failure mode the north star exists
   * to prevent. Teardowns could not express it: a teardown is work shutdown STARTS, and this is
   * work it must WAIT FOR, already running and owning the response the caller is waiting on.
   */
  track(label: string): () => void;
  /** Labels of work still in flight, in the order it started. */
  readonly inFlight: readonly string[];
  /**
   * Run every teardown once (bounded), then exit. Idempotent.
   *
   * Tracked work is drained FIRST, so a call that finishes in time still writes its response.
   * Work still in flight when the drain budget expires is reported to `onAbandoned` — the caller
   * answers those ids with an error — and the exit code becomes non-zero, because an exit that
   * abandoned a request did not succeed.
   */
  shutdown(code?: number): Promise<void>;
  /** True once shutdown has begun. */
  readonly isShuttingDown: boolean;
}

export function createShutdownCoordinator(
  options: {
    /** Exit hook — defaults to process.exit; injected in tests. */
    exit?: (code: number) => void;
    /** Max ms to wait for teardowns before exiting anyway (default 2000). */
    graceMs?: number;
    /** Max ms to wait for tracked in-flight work before abandoning it (default 10000). */
    drainMs?: number;
    /** Called with the labels of work abandoned at the end of the drain budget. */
    onAbandoned?: (labels: readonly string[]) => void | Promise<void>;
  } = {},
): ShutdownCoordinator {
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const graceMs = options.graceMs ?? 2_000;
  // Longer than the teardown grace on purpose: a teardown that hangs is a leak to cut, while
  // tracked work is a request whose answer somebody is waiting for.
  const drainMs = options.drainMs ?? 10_000;
  const teardowns: CleanupCallback[] = [];
  const inFlight = new Map<number, string>();
  let nextTicket = 0;
  let drained: (() => void) | undefined;
  let shuttingDown = false;

  return {
    get isShuttingDown(): boolean {
      return shuttingDown;
    },
    track(label: string): () => void {
      const ticket = nextTicket++;
      inFlight.set(ticket, label);
      let released = false;
      return (): void => {
        if (released) return;
        released = true;
        inFlight.delete(ticket);
        // Only the LAST one to finish wakes the drain, so a shutdown already waiting proceeds the
        // moment the work it is waiting for is done rather than at the end of its budget.
        if (inFlight.size === 0 && drained) drained();
      };
    },
    get inFlight(): readonly string[] {
      return [...inFlight.values()];
    },
    register(teardown: CleanupCallback): void {
      if (shuttingDown) {
        // Shutdown already snapshotted its teardowns. A late registrant — e.g. a
        // watcher started by a tool call that was in flight when stdin EOF began
        // the shutdown — would otherwise be silently dropped. Run it now so the
        // "every registered teardown runs once" contract holds even when `exit`
        // is injected (tests) or non-terminating. Errors swallowed, matching the
        // allSettled path in shutdown().
        void Promise.resolve().then(teardown).catch(() => { /* best-effort */ });
        return;
      }
      teardowns.push(teardown);
    },
    async shutdown(code = 0): Promise<void> {
      if (shuttingDown) return;
      shuttingDown = true;
      // Tracked work drains BEFORE the teardowns, which close the very stores and handles it is
      // reading: tearing down first would turn a request that was about to answer into a failure.
      let abandoned: readonly string[] = [];
      if (inFlight.size > 0) {
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
        await new Promise<void>((resolve) => {
          drained = resolve;
          drainTimer = setTimeout(resolve, drainMs);
          drainTimer.unref?.();
        }).finally(() => {
          drained = undefined;
          if (drainTimer) clearTimeout(drainTimer);
        });
        abandoned = [...inFlight.values()];
        if (abandoned.length > 0) {
          // The caller writes the error responses. Awaited, so the lines are on the wire before
          // the exit below, and bounded by the same grace a teardown gets.
          try {
            await Promise.race([
              Promise.resolve().then(() => options.onAbandoned?.(abandoned)),
              new Promise<void>((resolve) => { const t = setTimeout(resolve, graceMs); t.unref?.(); }),
            ]);
          } catch { /* best-effort: an exit must not depend on the notice landing */ }
        }
      }
      // Bound teardown: a watcher/store handle that hangs on close must not
      // reintroduce the very hang this coordinator exists to prevent. The grace
      // timer is unref'd so it never by itself keeps the loop alive.
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const grace = new Promise<void>((resolve) => {
        graceTimer = setTimeout(resolve, graceMs);
        graceTimer.unref?.();
      });
      try {
        await Promise.race([
          Promise.allSettled(teardowns.map((t) => Promise.resolve().then(t))),
          grace,
        ]);
      } finally {
        if (graceTimer) clearTimeout(graceTimer);
      }
      // An exit that abandoned a request did not succeed, whatever the caller asked for: exit 0
      // beside a dropped response is what made "no answer" read as "no result".
      exit(abandoned.length > 0 ? (code === 0 ? 1 : code) : code);
    },
  };
}

// Global shutdown manager instance
let globalManager: ShutdownManager | null = null;

/**
 * Get or create the global shutdown manager
 */
export function getShutdownManager(projectPath?: string): ShutdownManager {
  if (!globalManager) {
    globalManager = new ShutdownManager(projectPath);
  }
  return globalManager;
}

/**
 * Register a cleanup callback with the global manager
 */
export function onShutdown(callback: CleanupCallback): void {
  getShutdownManager().onCleanup(callback);
}

/**
 * Set current state for potential resume
 */
export function setShutdownState(state: Partial<ShutdownState>): void {
  getShutdownManager().setState(state);
}

/**
 * Clear shutdown state (call on successful completion)
 */
export function clearShutdownState(): void {
  getShutdownManager().clearState();
}

/**
 * Create a scope that sets/clears state automatically
 */
export async function withShutdownState<T>(
  state: Partial<ShutdownState>,
  fn: () => Promise<T>
): Promise<T> {
  const manager = getShutdownManager();
  manager.setState(state);

  const result = await fn();
  manager.clearState();
  return result;
}
