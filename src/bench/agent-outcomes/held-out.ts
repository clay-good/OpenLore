/**
 * Runs a task's held-out check on a finished clone (change: gate-releases-on-agent-outcomes,
 * task 2.2).
 *
 * The check loads files the agent wrote, so it runs as its own Node process with Node's permission
 * model: it may read the clone and its own directory, and may not write, start a process or open a
 * worker. Its environment has no credential, and it stops after a time limit. Its two files are
 * written only now, after the session, into a directory outside the clone.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sanitizeForTerminal } from '../../utils/misc.js';
import { HELD_OUT_RESOLVER, heldOutScript, type AgentTask } from './tasks.js';

export interface HeldOutResult {
  /** The check ran and found no violation. */
  passed: boolean;
  /** How many times the dependent still does the thing the change could break. */
  calls: number;
  violations: string[];
  /** Why there is no verdict: the check did not run to its end. */
  error?: string;
}

export interface HeldOutInput {
  task: AgentTask;
  cloneDir: string;
  /** A directory outside the clone; created here. */
  workDir: string;
  /** An environment with no credential (see `withoutCredentials`). */
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

const MAX_OUTPUT_BYTES = 1024 * 1024;

export function runHeldOut({ task, cloneDir, workDir, env, timeoutMs = 30_000 }: HeldOutInput): Promise<HeldOutResult> {
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const resolver = join(workDir, 'resolver.mjs');
  const script = join(workDir, 'check.mjs');
  writeFileSync(resolver, HELD_OUT_RESOLVER, { mode: 0o600 });
  writeFileSync(script, heldOutScript(task), { mode: 0o600 });
  const nonce = randomBytes(16).toString('hex');
  // The permission model compares real paths (`/tmp` is a link on macOS).
  const args = [
    '--permission', `--allow-fs-read=${realpathSync(cloneDir)}`, `--allow-fs-read=${realpathSync(workDir)}`,
    '--no-warnings', '--import', pathToFileURL(resolver).href, script, cloneDir, nonce,
  ];
  return new Promise(resolve => {
    execFile(process.execPath, args, { cwd: workDir, env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true }, (error, stdout) => {
      const line = String(stdout).split('\n').reverse().find(l => l.startsWith(`${nonce} `));
      if (!line) {
        resolve({ passed: false, calls: 0, violations: [], error: error ? `the check did not finish: ${error.message.split('\n')[0]}` : 'the check printed no result' });
        return;
      }
      try {
        const parsed = JSON.parse(line.slice(nonce.length + 1)) as { violations?: unknown; calls?: unknown };
        const violations = Array.isArray(parsed.violations) ? parsed.violations.map(v => sanitizeForTerminal(String(v))) : ['the check gave no violation list'];
        const calls = typeof parsed.calls === 'number' && Number.isInteger(parsed.calls) && parsed.calls >= 0 ? parsed.calls : 0;
        resolve({ passed: violations.length === 0, calls, violations });
      } catch {
        resolve({ passed: false, calls: 0, violations: [], error: 'the check printed a result that is not JSON' });
      }
    });
  });
}
