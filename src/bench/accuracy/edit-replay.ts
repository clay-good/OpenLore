/**
 * Runs the edit replay (change: gate-releases-on-agent-outcomes, task 1.3) through the real
 * `verify_change` and the real before-stop hook: no mocked receipt. One analyzed base, then each
 * case in turn: write its edit, ask, put every file back.
 */
import { execFileGitSync } from '../../utils/git-exec.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { applyEditCase, EDIT_CASES, judgeEditCase, ORDERS_SERVICE, type EditCase, type EditFailure, type EditOutcome } from './edit-cases.js';
import type { FixtureFiles } from './fixtures.js';

let noConfigDir: string | undefined;
/**
 * An empty directory of this process's own, for the config locations a run must not read: git's
 * `$XDG_CONFIG_HOME/git/{ignore,attributes}` and OpenLore's global config. A fixed shared path
 * could be filled by another user of the machine (round 4 review). Made on first use, so importing
 * this module creates nothing; `check-accuracy.ts` removes it.
 */
export function noConfigDirectory(): string {
  noConfigDir ??= mkdtempSync(join(tmpdir(), 'openlore-accuracy-no-config-'));
  return noConfigDir;
}

/**
 * Git with no user or system config and no inherited `GIT_*` variable (a hook's `GIT_DIR` would
 * point `git init` at the real repository), so a developer's settings cannot change a run.
 */
export const ISOLATED_GIT_ENV: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  get XDG_CONFIG_HOME() { return noConfigDirectory(); },
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_CONFIG_SYSTEM: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_AUTHOR_NAME: 'accuracy', GIT_AUTHOR_EMAIL: 'accuracy@example.invalid',
  GIT_COMMITTER_NAME: 'accuracy', GIT_COMMITTER_EMAIL: 'accuracy@example.invalid',
};

export function writeFiles(root: string, files: FixtureFiles): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
}

/**
 * Write `files` to the empty directory `root`, commit them, and build the index. Files under
 * `.openlore/` are written after `openlore init`, which owns that folder.
 */
export async function buildFixtureRepo(root: string, files: FixtureFiles): Promise<void> {
  const own = Object.entries(files).filter(([rel]) => !rel.startsWith('.openlore/'));
  const config = Object.entries(files).filter(([rel]) => rel.startsWith('.openlore/'));
  writeFiles(root, Object.fromEntries(own));
  const { withLoggerOptions } = await import('../../utils/logger.js');
  const { openloreInit } = await import('../../api/init.js');
  const { openloreAnalyze } = await import('../../api/analyze.js');
  await withLoggerOptions({ quiet: true }, () => openloreInit({ rootPath: root }));
  writeFiles(root, Object.fromEntries(config));
  const git = (...args: string[]) => execFileGitSync('git', args, { cwd: root, env: ISOLATED_GIT_ENV, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'base');
  await withLoggerOptions({ quiet: true }, () => openloreAnalyze({ rootPath: root }));
}

interface VerifyChangeReceipt {
  error?: string;
  items?: Array<{ check: string; finding?: { code: string } }>;
  findings?: Array<{ code: string }>;
}

/** Every code a receipt reports: its findings, its items' findings, and the checks of items with none. */
export function receiptCodes(r: VerifyChangeReceipt): string[] {
  const codes = new Set<string>();
  for (const f of r.findings ?? []) codes.add(f.code);
  for (const i of r.items ?? []) codes.add(i.finding?.code ?? i.check);
  return [...codes].sort();
}

/** Replay one case on the analyzed `root`, and put every file back. */
export async function replayEditCase(root: string, c: EditCase): Promise<EditOutcome> {
  const edit = applyEditCase(ORDERS_SERVICE, c);
  const { handleVerifyChange } = await import('../../core/services/mcp-handlers/verify-change.js');
  const { runHook } = await import('../../cli/commands/hook.js');
  const { readSession, writeSession } = await import('../../core/services/hook-session.js');
  const { withLoggerOptions } = await import('../../utils/logger.js');
  const session = `accuracy-${c.id}`;
  // The edits are the session's own change: an empty record of what was dirty at its start.
  const startSession = async () => {
    const rec = readSession(root, session);
    rec.dirtyAtStart = {};
    rec.startedAt = new Date().toISOString();
    await writeSession(root, session, rec);
  };
  const stop = async () => {
    // As Claude Code sends it for a stop after new work, not the continuation of a held stop.
    const out = (await runHook('before-stop', JSON.stringify({ session_id: session, cwd: root, stop_hook_active: false }))).stdout;
    return out ? JSON.parse(out) as { decision?: string; reason?: string } : {};
  };
  try {
    await startSession();
    if (c.prior) {
      writeFiles(root, applyEditCase(ORDERS_SERVICE, { ...c, prior: undefined, steps: c.prior }));
      // The first stop must hand its finding back, or the second proves nothing.
      // It must hand back the prior edit's own item, or the second stop proves nothing.
      const first = await stop();
      if (first.decision !== 'block' || !c.priorMentions?.length || !c.priorMentions.every(m => (first.reason ?? '').includes(m))) {
        throw new Error(`${c.id}: the first stop did not hand back ${c.priorMentions?.join(', ') ?? 'its prior edit'}`);
      }
    }
    writeFiles(root, edit);
    const receipt = await withLoggerOptions({ quiet: true }, () => handleVerifyChange({ directory: root })) as VerifyChangeReceipt;
    if (receipt.error) throw new Error(`${c.id}: verify_change failed: ${receipt.error}`);
    const said = await stop();
    const handedBack = said.decision === 'block';
    return { codes: receiptCodes(receipt), handedBack, handBackText: handedBack ? said.reason ?? '' : '' };
  } finally {
    for (const rel of Object.keys(edit)) {
      const base = ORDERS_SERVICE[rel];
      if (base === undefined) rmSync(join(root, rel), { force: true });
      else writeFiles(root, { [rel]: base });
    }
  }
}

export interface ReplayResult {
  id: string;
  kind: EditCase['kind'];
  codes: readonly string[];
  handedBack: boolean;
  handBackText: string;
  pass: boolean;
  failure?: EditFailure;
  why?: string;
}

/** Replay every case on a fresh fixture in `root` (an empty directory). */
export async function runEditReplay(root: string, cases: readonly EditCase[] = EDIT_CASES): Promise<ReplayResult[]> {
  await buildFixtureRepo(root, ORDERS_SERVICE);
  const results: ReplayResult[] = [];
  for (const c of cases) {
    const o = await replayEditCase(root, c);
    results.push({ id: c.id, kind: c.kind, ...o, ...judgeEditCase(c, o) });
  }
  return results;
}
