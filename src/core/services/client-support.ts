/**
 * The client support table (change: serve-every-client-from-one-core, task 5.1; spec architecture
 * `ClientSupportIsProvenPerMoment`).
 *
 * Each client and hook moment is `live`, `replayed` or `not supported`:
 *
 *  - `live`: a saved run of the real client is committed under `bench/client-runs/`, names the
 *    client's version, and its saved transcript holds the text the model received.
 *  - `replayed`: a named test runs the real hook on the client's documented payload. No real
 *    session shows the model received the text.
 *  - `not supported`: neither.
 *
 * Only `live` is called supported. The table in `docs/install.md` and the claim in `README.md` are
 * generated here, and `client-support.test.ts` fails when either differs from what this module
 * generates. There is no way to list a moment as `live` except a saved run that passes
 * {@link readLiveRuns}.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { HARNESS_NAME, HOOK_HARNESSES, type HookHarness } from './hook-health.js';
import { readSmallRegularFile, type LoopMoment } from './hook-session.js';

export type SupportStatus = 'live' | 'replayed' | 'not supported';

/** The moments of the table, in loop order. `before-subagent` only queues the task `subagent-start` delivers. */
export const SUPPORT_MOMENTS: ReadonlyArray<{ moment: LoopMoment; label: string }> = [
  { moment: 'prompt-submitted', label: 'You send a prompt' },
  { moment: 'after-read', label: 'It first reads a file' },
  { moment: 'before-edit', label: 'Before an edit' },
  { moment: 'after-tools', label: 'After an edit or a shell command' },
  { moment: 'before-stop', label: 'Before it stops' },
  { moment: 'after-compact', label: 'After a compaction' },
  { moment: 'subagent-start', label: 'A sub-agent starts' },
];

/** A test that runs the real hook on one client's documented payload for one moment. */
export interface ReplayTest { client: HookHarness; moment: LoopMoment; file: string; title: string }

export const REPLAY_TESTS: readonly ReplayTest[] = [
  { client: 'claude-code', moment: 'prompt-submitted', file: 'src/cli/commands/orient.test.ts', title: 'emits an attributed, ignorable block for an exact anchor, showing only what it names' },
  { client: 'claude-code', moment: 'after-read', file: 'src/cli/commands/hook.test.ts', title: 'the first read prints the briefing as additionalContext; the second prints nothing and computes nothing' },
  { client: 'claude-code', moment: 'before-edit', file: 'src/cli/commands/hook.test.ts', title: 'names a generated target before the write, and writes nothing to it' },
  { client: 'claude-code', moment: 'after-tools', file: 'src/cli/commands/hook.test.ts', title: 'states an import of something that does not exist' },
  { client: 'claude-code', moment: 'before-stop', file: 'src/cli/commands/hook.test.ts', title: 'hands a new finding back to the agent once, with the user line; the held stop says nothing' },
  { client: 'claude-code', moment: 'after-compact', file: 'src/cli/commands/hook-fail-open.test.ts', title: 'after-compact on a broken store states the git state, not the breakage' },
  { client: 'claude-code', moment: 'subagent-start', file: 'src/core/services/subagent-briefing.test.ts', title: "the parent's Agent call is queued silently; the sub-agent gets the briefing for its own task" },
  { client: 'codex', moment: 'before-edit', file: 'src/cli/commands/hook.test.ts', title: 'a Codex apply_patch onto a generated file gets the before-edit fact' },
  { client: 'codex', moment: 'after-tools', file: 'src/cli/commands/hook-codex-replay.test.ts', title: 'Codex after-tools: an applied patch that skips a test is stated on PostToolUse' },
  { client: 'codex', moment: 'before-stop', file: 'src/cli/commands/hook.test.ts', title: 'a harness that does not send stop_hook_active: the stop after a held one is its retry' },
  { client: 'codex', moment: 'after-compact', file: 'src/cli/commands/hook-codex-replay.test.ts', title: 'Codex after-compact: a SessionStart with source compact gets the handoff of the work in flight' },
  { client: 'pi', moment: 'after-tools', file: 'src/pi/loop-receipts.test.ts', title: 'an edit of a generated file gets the after-tools receipt appended, via the real hook' },
  { client: 'pi', moment: 'after-compact', file: 'src/pi/loop-receipts.test.ts', title: 'compaction is not held open; the next turn carries the latest briefing once, hidden in the transcript' },
  { client: 'gemini', moment: 'prompt-submitted', file: 'src/cli/commands/orient.test.ts', title: 'Gemini BeforeAgent: emits JSON context for a documented prompt payload' },
  { client: 'gemini', moment: 'after-read', file: 'src/cli/commands/hook.test.ts', title: 'Gemini AfterTool read_file: injects the first-touch briefing once' },
  { client: 'gemini', moment: 'after-tools', file: 'src/cli/commands/hook-codex-replay.test.ts', title: 'Gemini AfterTool replace: states a skipped test through the shared findings' },
  { client: 'gemini', moment: 'before-stop', file: 'src/cli/commands/hook.test.ts', title: 'Gemini AfterAgent: hands back a finding once using deny and honors retry state' },
];

/** Where saved live runs are committed, from the repository root. */
export const LIVE_RUNS_DIR = join('bench', 'client-runs');

/** A saved run of a real client that shows the model received OpenLore's text at one moment. */
export interface LiveRun { client: HookHarness; moment: LoopMoment; clientVersion: string; recordedAt: string }

const MAX_RUN_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;

/**
 * The saved live runs under `dir`: `<client>/<moment>.json`, each beside the transcript it names.
 *
 * A run counts only when every field is present and well-formed, its client and moment are the
 * ones its path names, and the transcript file holds the `received` text word for word. A file
 * that fails is named in `problems` and counts for nothing.
 */
export function readLiveRuns(dir: string): { runs: LiveRun[]; problems: string[] } {
  const runs: LiveRun[] = [];
  const problems: string[] = [];
  for (const client of HOOK_HARNESSES) {
    let names: string[];
    try { names = readdirSync(join(dir, client)).filter(n => n.endsWith('.json')).sort(); } catch { continue; }
    for (const name of names) {
      const where = `${client}/${name}`;
      const bad = (why: string) => { problems.push(`${where}: ${why}`); };
      const moment = SUPPORT_MOMENTS.find(m => `${m.moment}.json` === name)?.moment;
      if (!moment) { bad('the file name is not a moment of the table'); continue; }
      const text = readSmallRegularFile(join(dir, client, name), MAX_RUN_BYTES);
      let r: Record<string, unknown> | null = null;
      try { r = text === undefined ? null : JSON.parse(text) as Record<string, unknown> | null; } catch { /* not JSON */ }
      if (!r || typeof r !== 'object' || Array.isArray(r)) { bad('not a readable JSON object'); continue; }
      if (r.client !== client || r.moment !== moment) { bad('`client` and `moment` must be the ones the path names'); continue; }
      if (typeof r.clientVersion !== 'string' || !/^\d+\.\d+[\w.+-]{0,32}$/.test(r.clientVersion)) { bad('`clientVersion` must be the client\'s version number'); continue; }
      if (typeof r.recordedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(r.recordedAt) || !Number.isFinite(Date.parse(r.recordedAt))) { bad('`recordedAt` must be a date, YYYY-MM-DD'); continue; }
      if (typeof r.received !== 'string' || r.received.trim().length < 20 || r.received.length > 8000) { bad('`received` must be the text the model received (20 to 8000 characters)'); continue; }
      if (typeof r.transcript !== 'string' || !/^[\w.-]+$/.test(r.transcript) || r.transcript.endsWith('.json')) { bad('`transcript` must name a file beside this one (not a .json run file)'); continue; }
      const transcript = readSmallRegularFile(join(dir, client, r.transcript), MAX_TRANSCRIPT_BYTES);
      if (transcript === undefined) { bad(`the transcript ${r.transcript} is missing, not a regular file, or too large`); continue; }
      // A transcript is often JSON lines: the text is then held with JSON escapes.
      if (!transcript.includes(r.received) && !transcript.includes(JSON.stringify(r.received).slice(1, -1))) { bad('the transcript does not hold the `received` text'); continue; }
      runs.push({ client, moment, clientVersion: r.clientVersion, recordedAt: r.recordedAt });
    }
  }
  return { runs, problems };
}

/** Whether `source` holds a test with this title that is not skipped. */
function hasTest(source: string, title: string): boolean {
  return ['\'', '"', '`'].some(q => source.includes(`it(${q}${title.split(q).join(`\\${q}`)}${q}`));
}

/** The replay tests of `tests` that exist in the repository at `repoRoot`. */
export function presentReplayTests(repoRoot: string, tests: readonly ReplayTest[] = REPLAY_TESTS): ReplayTest[] {
  const sources = new Map<string, string>();
  const source = (file: string) => {
    if (!sources.has(file)) sources.set(file, readSmallRegularFile(join(repoRoot, file), MAX_TRANSCRIPT_BYTES) ?? '');
    return sources.get(file)!;
  };
  return tests.filter(t => hasTest(source(t.file), t.title));
}

export interface SupportCell { client: HookHarness; moment: LoopMoment; status: SupportStatus; run?: LiveRun }

/** One cell per client and moment. A saved live run is the only way to `live`. */
export function supportCells(runs: readonly LiveRun[], replays: readonly ReplayTest[]): SupportCell[] {
  return SUPPORT_MOMENTS.flatMap(({ moment }) => HOOK_HARNESSES.map((client): SupportCell => {
    const run = runs.find(r => r.client === client && r.moment === moment);
    if (run) return { client, moment, status: 'live', run };
    return { client, moment, status: replays.some(t => t.client === client && t.moment === moment) ? 'replayed' : 'not supported' };
  }));
}

/** The table as markdown, with the meaning of each word under it. */
export function renderSupportTable(cells: readonly SupportCell[]): string {
  const cell = (c: SupportCell) => (c.run ? `live (${c.run.clientVersion}, ${c.run.recordedAt})` : c.status);
  return [
    `| Moment | ${HOOK_HARNESSES.map(c => HARNESS_NAME[c]).join(' | ')} |`,
    `|---|${HOOK_HARNESSES.map(() => '---').join('|')}|`,
    ...SUPPORT_MOMENTS.map(({ moment, label }) => `| ${label} (\`${moment}\`) | ${HOOK_HARNESSES.map(client => cell(cells.find(c => c.client === client && c.moment === moment)!)).join(' | ')} |`),
    '',
    '- `live`: a saved run of the real client, with its version, shows the model received the text. Only `live` is called supported.',
    '- `replayed`: a test runs the real hook on the client\'s documented payload. No saved run of a real session exists.',
    '- `not supported`: no hook delivers this moment to the client.',
  ].join('\n');
}

/** The sentences `README.md` must carry, word for word. */
export function renderReadmeClaim(cells: readonly SupportCell[]): string {
  const count = (client: HookHarness, status: SupportStatus) => cells.filter(c => c.client === client && c.status === status).length;
  const list = (status: SupportStatus) => HOOK_HARNESSES.filter(c => count(c, status) > 0)
    .map((c, i) => `${HARNESS_NAME[c]} (${count(c, status)}${i === 0 ? ` moment${count(c, status) === 1 ? '' : 's'}` : ''})`).join(', ');
  const live = list('live');
  const replayed = list('replayed');
  return [
    live ? `Supported, with a saved live run: ${live}.` : 'No moment has a saved live run yet, so none is listed as supported.',
    ...(replayed ? [`Replay-tested with documented payloads: ${replayed}.`] : []),
  ].join(' ');
}

/** The lines that hold the generated table in `docs/install.md`. */
export const SUPPORT_BLOCK_START = '<!-- client-support:start (generated by `npm run docs:client-support`; do not edit) -->';
export const SUPPORT_BLOCK_END = '<!-- client-support:end -->';

/** `doc` with the text between the two marker lines replaced by `table`; undefined when a marker is missing. */
export function withSupportTable(doc: string, table: string): string | undefined {
  const start = doc.indexOf(SUPPORT_BLOCK_START);
  const end = doc.indexOf(SUPPORT_BLOCK_END);
  if (start < 0 || end < start) return undefined;
  // The document's own line ending: a Windows checkout holds CRLF.
  const block = `\n${table}\n`;
  return doc.slice(0, start + SUPPORT_BLOCK_START.length) + (doc.includes('\r\n') ? block.replace(/\n/g, '\r\n') : block) + doc.slice(end);
}

/** The table and the README claim for the repository at `repoRoot`, and the saved runs that did not count. */
export function generateClientSupport(repoRoot: string): { table: string; claim: string; problems: string[] } {
  const { runs, problems } = readLiveRuns(join(repoRoot, LIVE_RUNS_DIR));
  const cells = supportCells(runs, presentReplayTests(repoRoot));
  return { table: renderSupportTable(cells), claim: renderReadmeClaim(cells), problems };
}
