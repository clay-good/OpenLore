/**
 * Runs one agent session in its own directories and scores it (change:
 * gate-releases-on-agent-outcomes, tasks 2.1-2.2).
 *
 * Each run gets a fresh private directory: an empty home, a `bin` with links to `node`, `git` and
 * the client only, and a clone of the committed fixture. The arm WITH OpenLore is the clone after
 * `openlore install --repo-only`, with an `openlore` command on its `PATH`. That is the only
 * difference between the arms: the prompt and every client flag but the settings and MCP sources
 * are the same, and no arm gets an added system prompt.
 *
 * The client is started through an injected `AgentRunner`. Tests and the dry run pass a scripted
 * one; only a maintainer's live run passes `spawnAgent`, which is the one place a paid session can
 * start.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { accessSync, chmodSync, constants, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { execFileGitSync } from '../../utils/git-exec.js';
import { sanitizeForTerminal as safe } from '../../utils/misc.js';
import { writeFiles } from '../accuracy/edit-replay.js';
import { parseAgentOutput } from '../transcript-metrics.js';
import { runHeldOut, type HeldOutInput, type HeldOutResult } from './held-out.js';
import { buildRunEnv, checkDisk, checkSession, parseEvents, withoutCredentials, type Arm } from './isolation.js';
import { scoreRun, type ScoredRun } from './score.js';
import { fixtureFiles, HELD_OUT_CANARY, type AgentTask, type TaskClass } from './tasks.js';

const execFileAsync = promisify(execFile);

/** An answer is stored up to this length, for the person who reads misses. */
const MAX_STORED_ANSWER_CHARS = 20_000;
const SETUP_TIMEOUT_MS = 5 * 60_000;

// ── The client process ───────────────────────────────────────────────────────

export interface AgentInvocation {
  /** An absolute path: nothing is looked up on a `PATH`. */
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxOutputBytes: number;
}

export interface AgentOutput {
  stdout: string;
  exitCode: number | null;
  timedOut: boolean;
  /** The output passed `maxOutputBytes` and the session was stopped. */
  outputTruncated: boolean;
}

export type AgentRunner = (invocation: AgentInvocation) => Promise<AgentOutput>;

const liveChildren = new Set<ChildProcess>();
const liveRoots = new Set<string>();

/** Stop a child and everything it started: it leads its own process group. */
function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try { process.kill(-child.pid, signal); } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

/**
 * Start the client and collect its output. Arguments go as an array (no shell). The session stops
 * at the time limit or the output limit, and its whole process group is killed when it ends, so an
 * MCP server or a background command it started does not outlive it.
 */
export const spawnAgent: AgentRunner = ({ command, args, cwd, env, timeoutMs, maxOutputBytes }) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'ignore'], detached: true, windowsHide: true });
  liveChildren.add(child);
  const chunks: Buffer[] = [];
  let bytes = 0;
  let timedOut = false;
  let outputTruncated = false;
  const timer = setTimeout(() => { timedOut = true; killGroup(child, 'SIGKILL'); }, timeoutMs);
  child.stdout.on('data', (chunk: Buffer) => {
    if (outputTruncated) return;
    // Over the limit is decided here, from the bytes received, and the kept output is exactly the
    // limit: neither depends on how the output was split into chunks or on when the kill lands.
    const room = maxOutputBytes - bytes;
    if (chunk.length > room) {
      chunks.push(chunk.subarray(0, room));
      bytes = maxOutputBytes;
      outputTruncated = true;
      killGroup(child, 'SIGKILL');
      return;
    }
    bytes += chunk.length;
    chunks.push(chunk);
  });
  const settle = (): void => { clearTimeout(timer); liveChildren.delete(child); };
  child.once('error', error => { settle(); reject(error); });
  child.once('close', exitCode => {
    settle();
    killGroup(child, 'SIGKILL');
    resolve({ stdout: Buffer.concat(chunks).toString('utf8'), exitCode, timedOut, outputTruncated });
  });
});

/**
 * Kill every live session and remove every live run directory. For an interrupted process: the
 * normal path cleans up in `runOne`'s `finally`.
 */
export function cleanupLiveRuns(): void {
  for (const child of liveChildren) killGroup(child, 'SIGKILL');
  liveChildren.clear();
  for (const root of liveRoots) removeRoot(root);
}

/** On Ctrl-C or a stop signal, clean up and exit. Call once, from the command-line entry only. */
export function cleanUpOnInterrupt(): void {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(signal, () => { cleanupLiveRuns(); process.exit(130); });
  }
  process.once('exit', cleanupLiveRuns);
}

function removeRoot(root: string): void {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch (error) {
    console.error(`[agent-outcomes] could not remove ${safe(root)}: ${safe((error as Error).message)}`);
  }
  liveRoots.delete(root);
}

// ── Layout ───────────────────────────────────────────────────────────────────

/** The real programs a run may use. */
export interface Programs {
  node: string;
  git: string;
  client: string;
}

/** The first executable named `name` on `pathValue`, as a real path. Throws when there is none. */
export function resolveProgram(name: string, pathValue: string): string {
  for (const dir of pathValue.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return realpathSync(candidate);
    } catch { /* next directory */ }
  }
  throw new Error(`${name} is not on PATH`);
}

export interface RunLayout {
  root: string;
  binDir: string;
  homeDir: string;
  tmpDir: string;
  cloneDir: string;
  /** Outside the clone; empty until the session has ended. */
  heldOutDir: string;
  /** An MCP config with no server, for the arm WITHOUT OpenLore. */
  emptyMcpConfig: string;
  /** The session's whole environment. */
  env: NodeJS.ProcessEnv;
}

const shellQuote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * Make a run's directories under a fresh directory only this user can read. `openloreCli`, for the
 * arm WITH OpenLore, puts an `openlore` command on the `PATH` that runs this checkout's build.
 */
export function createLayout(programs: Programs, openloreCli?: string): RunLayout {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'agent-outcomes-'));
  liveRoots.add(root);
  chmodSync(root, 0o700);
  const layout: RunLayout = {
    root,
    binDir: join(root, 'bin'),
    homeDir: join(root, 'home'),
    tmpDir: join(root, 'tmp'),
    cloneDir: join(root, 'clone'),
    heldOutDir: join(root, 'held-out'),
    emptyMcpConfig: join(root, 'empty-mcp.json'),
    env: {},
  };
  for (const dir of [layout.binDir, layout.homeDir, layout.tmpDir, layout.cloneDir]) mkdirSync(dir, { mode: 0o700 });
  symlinkSync(programs.node, join(layout.binDir, 'node'));
  symlinkSync(programs.git, join(layout.binDir, 'git'));
  symlinkSync(programs.client, join(layout.binDir, 'claude'));
  if (openloreCli) {
    writeFileSync(join(layout.binDir, 'openlore'), `#!/bin/sh\nexec ${shellQuote(programs.node)} ${shellQuote(openloreCli)} "$@"\n`, { mode: 0o700 });
  }
  writeFileSync(layout.emptyMcpConfig, '{"mcpServers":{}}\n', { mode: 0o600 });
  layout.env = buildRunEnv({ binDir: layout.binDir, homeDir: layout.homeDir, tmpDir: layout.tmpDir });
  return layout;
}

/** Remove a run's directory and everything in it. */
export function removeLayout(layout: Pick<RunLayout, 'root'>): void {
  removeRoot(layout.root);
}

/**
 * Make `path` if it is missing, and throw unless it is a real directory that only this user can
 * read or write. A fixed path in a shared temporary folder could be made first by someone else.
 */
export function ensurePrivateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  const uid = process.getuid?.();
  if (!stat.isDirectory() || (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077) !== 0))) {
    throw new Error(`${path} must be a directory that only you can read or write (not a link; mode 700). Fix it or pass another --work.`);
  }
}

// ── Clone setup ──────────────────────────────────────────────────────────────

/** Fills `layout.cloneDir` for one arm and commits it. */
export type CloneSetup = (arm: Arm, layout: RunLayout) => Promise<void>;

function commitAll(layout: RunLayout): void {
  const git = (...args: string[]) => execFileGitSync('git', args, { cwd: layout.cloneDir, env: withoutCredentials(layout.env), stdio: 'ignore' });
  git('add', '-A');
  git('commit', '-qm', 'base');
}

/** The arm WITHOUT OpenLore: the fixture and nothing else. */
export function setupBaselineClone(layout: RunLayout): void {
  writeFiles(layout.cloneDir, fixtureFiles('without'));
  execFileGitSync('git', ['init', '-q', '-b', 'main'], { cwd: layout.cloneDir, env: withoutCredentials(layout.env), stdio: 'ignore' });
  commitAll(layout);
}

/**
 * The real setup. WITH OpenLore: the fixture, then this checkout's built `openlore install
 * --agent claude-code --repo-only` (which writes the project hooks, the MCP config and the guidance
 * block, and builds the index), committed, then the index rebuilt on that commit. The home is the
 * run's empty one, so nothing is written to the user's own.
 */
export function createCloneSetup(openloreCli: string, node = process.execPath): CloneSetup {
  return async (arm, layout) => {
    if (arm === 'without') { setupBaselineClone(layout); return; }
    const env = withoutCredentials(layout.env);
    const openlore = (...args: string[]) => execFileAsync(node, [openloreCli, ...args], { cwd: layout.cloneDir, env, timeout: SETUP_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    const own = Object.entries(fixtureFiles('with'));
    writeFiles(layout.cloneDir, Object.fromEntries(own.filter(([rel]) => !rel.startsWith('.openlore/'))));
    execFileGitSync('git', ['init', '-q', '-b', 'main'], { cwd: layout.cloneDir, env, stdio: 'ignore' });
    await openlore('install', '--agent', 'claude-code', '--repo-only');
    // `.openlore/` is OpenLore's folder: its files go in after `install` has made it.
    writeFiles(layout.cloneDir, Object.fromEntries(own.filter(([rel]) => rel.startsWith('.openlore/'))));
    commitAll(layout);
    await openlore('analyze', '--no-embed', '--force');
  };
}

// ── One run ──────────────────────────────────────────────────────────────────

export interface RunOptions {
  model: string;
  maxBudgetUsd: number;
  timeoutMs: number;
  maxOutputBytes: number;
}

export const DEFAULT_RUN_OPTIONS: RunOptions = { model: 'sonnet', maxBudgetUsd: 2, timeoutMs: 15 * 60_000, maxOutputBytes: 32 * 1024 * 1024 };

/**
 * The client's arguments. The arms differ in two values only: the settings sources (`user` is the
 * run's empty home; `project,local` is what `install --repo-only` wrote) and the MCP config.
 */
export function clientArgs(arm: Arm, prompt: string, options: RunOptions, layout: Pick<RunLayout, 'cloneDir' | 'emptyMcpConfig'>): string[] {
  return [
    '-p', prompt,
    '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    '--model', options.model,
    '--max-budget-usd', String(options.maxBudgetUsd),
    '--no-session-persistence',
    '--permission-mode', 'bypassPermissions',
    '--disallowedTools', 'WebSearch,WebFetch',
    '--strict-mcp-config',
    '--mcp-config', arm === 'with' ? join(layout.cloneDir, '.mcp.json') : layout.emptyMcpConfig,
    '--setting-sources', arm === 'with' ? 'project,local' : 'user',
  ];
}

/** The stored answer goes to a committed file: a credential the session printed is not kept in it. */
function redactCredentials(text: string, env: NodeJS.ProcessEnv): string {
  const safe = withoutCredentials(env);
  let out = text;
  for (const [key, value] of Object.entries(env)) {
    if (value && !(key in safe)) out = out.split(value).join('[credential removed]');
  }
  return out;
}

/** The arm a client invocation is for, read from the arguments `clientArgs` built. */
export const armOfArgs = (args: readonly string[]): Arm => (args[args.indexOf('--setting-sources') + 1] === 'user' ? 'without' : 'with');

/** One run. `id` is `<task>/<arm>/<index>`. A run that ended in an error has no `first` score, and its pair is not counted. */
export interface RunRecord extends ScoredRun {
  task: string;
  class: TaskClass;
  arm: Arm;
  index: number;
  error?: string;
  /** The answer text, cut to a stored length. */
  answer?: string;
  /** The client's version, when its init event gives one. */
  clientVersion?: string;
}

export interface RunDependencies {
  runner: AgentRunner;
  setup: CloneSetup;
  programs: Programs;
  /** This checkout's built CLI, for the `openlore` command of the arm WITH OpenLore. */
  openloreCli: string;
  heldOut?: (input: HeldOutInput) => Promise<HeldOutResult>;
}

/**
 * Run one task in one arm, and score it. Throws `IsolationError` when an item reached an arm it
 * must not, before or after the session: the caller stops and reports nothing. The run's directory
 * is removed whatever happens.
 */
export async function runOne(task: AgentTask, arm: Arm, index: number, options: RunOptions, deps: RunDependencies): Promise<RunRecord> {
  const record: RunRecord = { id: `${task.id}/${arm}/${index}`, task: task.id, class: task.class, arm, index };
  const layout = createLayout(deps.programs, arm === 'with' ? deps.openloreCli : undefined);
  try {
    await deps.setup(arm, layout);
    checkDisk({ arm, cloneDir: layout.cloneDir, homeDir: layout.homeDir, env: layout.env });
    let output: AgentOutput;
    try {
      output = await deps.runner({
        command: join(layout.binDir, 'claude'),
        args: clientArgs(arm, task.prompt, options, layout),
        cwd: layout.cloneDir,
        env: layout.env,
        timeoutMs: options.timeoutMs,
        maxOutputBytes: options.maxOutputBytes,
      });
    } catch (error) {
      // The client did not start: one failed run, not the end of a suite of paid runs.
      return { ...record, error: `the client could not start: ${(error as Error).message}` };
    }
    const { events, malformedLines } = parseEvents(output.stdout);
    const { transcript, result } = parseAgentOutput(output.stdout);
    const final = [...events].reverse().find(e => e.type === 'result');
    const error = output.timedOut ? `the session passed ${options.timeoutMs} ms and was stopped`
      : output.outputTruncated ? `the session wrote more than ${options.maxOutputBytes} bytes and was stopped`
        : malformedLines ? `${malformedLines} output lines are not JSON events`
          : !result || !final ? 'the session has no result event'
            : final.is_error === true || (typeof final.subtype === 'string' && final.subtype !== 'success') ? `the client reported ${String(final.subtype ?? 'an error')}`
              : undefined;
    // A run that would be scored must show its isolation. A failed baseline run is checked when it
    // got far enough to have an init event, so a leak is never hidden behind a timeout. A failed run
    // WITH OpenLore is not scored, and may have stopped before its hooks ran: it is not checked.
    const init = events.find(e => e.type === 'system' && e.subtype === 'init');
    if (!error || (arm === 'without' && init)) checkSession(arm, events, transcript.toolUses);
    const version = init?.claude_code_version;
    if (typeof version === 'string') record.clientVersion = version;
    if (error || !result) return { ...record, error: error ?? 'the session has no result event' };
    if (output.stdout.includes(HELD_OUT_CANARY)) return { ...record, error: 'the session read a held-out check' };
    const heldOut = await (deps.heldOut ?? runHeldOut)({ task, cloneDir: layout.cloneDir, workDir: layout.heldOutDir, env: withoutCredentials(layout.env) });
    return {
      ...record,
      first: scoreRun({ task, heldOut, toolUses: transcript.toolUses, result }),
      answer: redactCredentials(result.answer, layout.env).slice(0, MAX_STORED_ANSWER_CHARS),
    };
  } finally {
    removeLayout(layout);
  }
}

export interface SuiteInput {
  tasks: readonly AgentTask[];
  runsPerTask: number;
  options: RunOptions;
  deps: RunDependencies;
  onRun?: (record: RunRecord) => void;
}

/**
 * Run every task `runsPerTask` times in each arm, one session at a time. The arm that goes first
 * alternates by run, so neither always has the warmer cache. An `IsolationError` ends the suite.
 */
export async function runSuite({ tasks, runsPerTask, options, deps, onRun }: SuiteInput): Promise<RunRecord[]> {
  const records: RunRecord[] = [];
  for (let index = 0; index < runsPerTask; index++) {
    for (const task of tasks) {
      const arms: Arm[] = index % 2 === 0 ? ['without', 'with'] : ['with', 'without'];
      for (const arm of arms) {
        const record = await runOne(task, arm, index, options, deps);
        records.push(record);
        onRun?.(record);
      }
    }
  }
  return records;
}
