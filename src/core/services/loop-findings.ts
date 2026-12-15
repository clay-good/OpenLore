/**
 * The findings every client is told (change: serve-every-client-from-one-core, task 2.1; spec
 * `EveryClientUsesOneCore`).
 *
 * One place decides what a finding is: its code and subject, the ONE action the agent takes with it
 * (`fix`, `decide` or `raise`), and its proof. Every surface states that answer: the hook adapter
 * (`cli/commands/hook.ts`) and the `verify_change` tool (`tool-dispatch.ts`). An adapter may only
 * translate its client's events, remove repeats, fit the budget and choose what to hand back;
 * `one-core.test.ts` fails when `hook.ts` decides an action or builds a proof.
 *
 * This module imports no check module statically: the hook loads it on every event, and its
 * fail-open contract is that a check which does not load costs only that check's facts.
 */

import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { sanitizeForTerminal } from '../../utils/misc.js';
import { COVERED_CHECKS } from './mcp-handlers/check-coverage.js';
import { findingIdentity, isStatement, type FindingProof, type PushedKind, type PushedRefs, type SessionRecord } from './hook-session.js';
import type { StopNotice } from './stop-notices.js';
import { applyPatch, applyPendingEdit, isNotAssessed, parseApplyPatch, type NotAssessed, type PendingEdit, type PendingFile } from './pending-edits.js';

/**
 * What the agent does with a finding (change: reframe-governance-as-agent-evidence, design 4):
 * `fix` — the repair is in its own diff; `decide` — a trade-off it may take (and record);
 * `raise` — only a human can accept it.
 */
export type FindingAction = 'fix' | 'decide' | 'raise';

/**
 * One stated fact. `code`, `subject`, and `proof` give its identity for the per-session dedupe
 * (`findingIdentity`; without a code, the `key` is the identity); `key` is still recorded for an
 * older CLI reading the same session record.
 *
 * A disclosure (severity `info`: what was not observed) states a limit, not a problem, so it
 * carries no action.
 */
export interface StatedFinding {
  key: string; severity: string; text: string; next?: string; action?: FindingAction; code?: string; subject?: string; proof?: FindingProof; id?: string; check?: string; file?: string;
  /** The fact behind the finding (verify_change's `nextAction`), printed as `fact:` beside its action. */
  fact?: string;
  /** The line's kind and what it names, for the evidence-yield record (change: add-pushed-evidence-yield). */
  pushed?: PushedRefs & { kind: PushedKind };
  /** A first-touch briefing line: stated once per file, never again, so it is not a shown finding. */
  once?: true;
  /**
   * The stop may hand it back to the agent: an exact, registered finding (or a still-set env key)
   * whose identity holds while the agent works. Everything else is the user's line.
   */
  handBack?: true;
}

/** `p`, or `fallback` once `ms` pass. */
export async function withinMs<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<T>(r => { timer = setTimeout(() => r(fallback), ms); timer.unref?.(); });
  try { return await Promise.race([p, limit]); } finally { if (timer) clearTimeout(timer); }
}

/** Longest line cited as a proof. */
const MAX_CITED_CHARS = 4_096;

/** The text of line `line` of a repository path (`prefix` + root-relative), or undefined. */
async function citedLine(root: string, prefix: string, repoFile: string, line: number): Promise<string | undefined> {
  // A repository path below the root, or (as checks below a monorepo root give it) a root path.
  const rootFile = prefix && repoFile.startsWith(prefix) ? repoFile.slice(prefix.length) : repoFile;
  try {
    const { readFileConfined } = await import('../../utils/path-confinement.js');
    const text = await readFileConfined(root, rootFile, MAX_PENDING_BYTES);
    const cited = text.split(/\r?\n/)[line - 1];
    // Longer than any line a person reads, so no proof; and the credential patterns are for lines.
    if (cited !== undefined && cited.length > MAX_CITED_CHARS) return undefined;
    // A line that holds a credential is never a proof: it would print the value. The finding keeps
    // its source's discriminator instead.
    if (cited !== undefined) {
      const { detectSelfIdentifyingSecrets, redactSecretString } = await import('./secret-redaction.js');
      if (detectSelfIdentifyingSecrets(cited).length || redactSecretString(cited) !== cited) return undefined;
    }
    return cited;
  } catch {
    return undefined;
  }
}

/** Where `root` sits in its git repository (`packages/app/`), so git-based checks get repo paths. */
export async function repoPrefix(root: string): Promise<string> {
  const { getRepoPrefix } = await import('../drift/git-diff.js');
  return (await getRepoPrefix(root)) ?? '';
}

/** A pending change as its client gives it: Claude Code's edit of one file, or a Codex patch. */
export type PendingSource =
  | { kind: 'edit'; file: string; edit: PendingEdit }
  /** `resolve`: a patch path (relative to the client's working directory) as a repository path. */
  | { kind: 'patch'; text: string; resolve: (path: string) => string | undefined };

/**
 * The generated-file facts of the files an edit targets (generated, vendored, or a lockfile), and
 * the references the pending change would add that do not resolve. Reads; writes nothing.
 */
export async function beforeEditFindings(root: string, files: string[], pending?: PendingSource): Promise<StatedFinding[]> {
  const { classifyGeneratedFiles } = await import('./generated-file-guard.js');
  const { facts } = await classifyGeneratedFiles(root, files);
  const items: StatedFinding[] = [...facts.values()].map(f => ({
    key: `generated:${f.file}`,
    code: 'generated-file', subject: f.file, proof: { path: f.file, discriminator: f.kind }, check: 'generated', file: f.file,
    severity: 'warning', action: 'fix' as const,
    // Followed by editing the source it names (editing the generated file again is not following
    // it): only a source the text prints that is a file at that path. A lockfile line names none.
    ...((src => (src.length ? { pushed: { kind: 'generated-file' as const, files: src } } : {}))(namedSources(root, f))),
    text: generatedText(f),
    ...(f.kind !== 'lockfile' ? { next: f.regenerateWith !== 'unknown' ? `regenerate with \`${f.regenerateWith}\`` : 'edit the source and regenerate' } : {}),
  }));
  if (pending) {
    // Bounded on its own: the generated-file facts above never wait on it.
    const graded = (async () => {
      const content = await pendingContent(root, pending);
      return isNotAssessed(content) ? [] : pendingEditFindings(root, content);
    })().catch(() => [] as StatedFinding[]);
    items.push(...(await withinMs(graded, PENDING_CHECK_MS, [])));
  }
  return items;
}

/** Time for the pending-edit reference check, inside the before-edit moment's 3 s limit. */
const PENDING_CHECK_MS = 2_000;
/** Pending-edit facts per call: the budget keeps room for the generated-file facts. */
const MAX_PENDING_FACTS = 3;
/** The size the after-write check reads (`phantom-references` MAX_FILE_BYTES): the same files are graded. */
const MAX_PENDING_BYTES = 2 * 1024 * 1024;

/**
 * The exact content a pending change would write, per file, or why it is not assessed. Every path
 * is read confined to `root`; a patch's files are read as strict UTF-8 (a byte that does not decode
 * cannot be matched exactly).
 */
export async function pendingContent(root: string, pending: PendingSource): Promise<PendingFile[] | NotAssessed> {
  const { readFileConfined } = await import('../../utils/path-confinement.js');
  const read = async (file: string, strict: boolean): Promise<string | null> => {
    try { return await readFileConfined(root, file, MAX_PENDING_BYTES, false, strict); } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw e;
    }
  };
  if (pending.kind === 'patch') {
    const parsed = parseApplyPatch(pending.text);
    return isNotAssessed(parsed) ? parsed : applyPatch(parsed.ops, pending.resolve, f => read(f, true));
  }
  let current: string | null;
  try { current = await read(pending.file, false); } catch { return { notAssessed: `${pending.file} could not be read` }; }
  const next = applyPendingEdit(current, pending.edit);
  return next === undefined ? { notAssessed: 'the edit does not apply exactly to the file' } : [{ file: pending.file, current, next }];
}

/**
 * The references a pending change would add that do not resolve, graded on the pending text in
 * memory before the client writes it.
 *
 * The check reads every OTHER file from disk, so a finding is stated only when no other file of the
 * same change can alter it: no file of the change was read from disk in its old form, and no other
 * file is created by it (a created module can be the one an import names). Otherwise nothing is
 * stated; the after-edit moment grades the files as written.
 */
export async function pendingEditFindings(root: string, pending: readonly PendingFile[]): Promise<StatedFinding[]> {
  const graded = pending.filter((p): p is PendingFile & { next: string } => p.next !== null && p.next !== p.current);
  if (!graded.length || graded.some(p => Buffer.byteLength(p.next) > MAX_PENDING_BYTES)) return [];
  const prefix = await repoPrefix(root);
  const { classifyFile } = await import('../drift/git-diff.js');
  const changed = graded.map(p => {
    const path = prefix + p.file;
    return { path, status: p.current === null ? 'added' as const : 'modified' as const, additions: 0, deletions: 0, ...classifyFile(path) };
  });
  const diskReads = new Set<string>();
  const { checkPhantomReferences } = await import('./phantom-references.js');
  const r = await checkPhantomReferences(root, 'HEAD', changed, undefined, {
    head: new Map(graded.map(p => [p.file, p.next])), base: new Map(graded.map(p => [p.file, p.current])), diskReads,
  }).catch(() => undefined);
  if (!r || pending.some(p => diskReads.has(p.file))) return [];
  const created = pending.filter(p => p.current === null && p.next !== null).map(p => p.file);
  const lines = new Map(graded.map(p => [p.file, p.next.split(/\r?\n/)]));
  const out: StatedFinding[] = [];
  for (const f of r.findings) {
    const file = f.location?.path;
    if (file === undefined || !lines.has(file) || created.some(c => c !== file)) continue;
    // Own keys and codes: a denied or failed edit must not silence the after-write fact of a later,
    // real one. Identity: the cited line's text in the pending content (the line number is left out).
    const stated = {
      key: `pending:${f.code}:${file}:${f.subject}`, code: `pending:${f.code}`, subject: f.subject,
      proof: { path: file, ...(f.location?.line ? { lineText: lines.get(file)![f.location.line - 1] ?? '' } : {}) },
      pushed: { kind: 'pending-reference' as const, files: [file] }, action: 'fix' as const,
    };
    out.push(f.code === 'unresolved-internal-import'
      // The module may be the agent's next write: a pending state, not yet an error.
      ? { ...stated, severity: 'warning', text: `Before the write: ${f.message.replace(', which is not a module in this repository', ', which does not exist yet')}`, next: 'create that module, or fix the path' }
      : { ...stated, severity: f.severity, text: `Before the write: ${f.message}`, ...(f.remediation ? { next: f.remediation } : {}) });
    if (out.length >= MAX_PENDING_FACTS) break;
  }
  return out;
}


/** The sources a generated-file line prints that are files at that root-relative path. */
function namedSources(root: string, f: { kind: string; generatedFrom: string[] | 'unknown'; sourceNotFound?: string[] }): string[] {
  if (f.kind === 'lockfile' || f.generatedFrom === 'unknown') return [];
  return f.generatedFrom.filter(s => !f.sourceNotFound?.includes(s) && !isAbsolute(s) && (() => {
    try { return statSync(join(root, s)).isFile(); } catch { return false; }
  })());
}

function generatedText(f: { file: string; kind: string; generatedFrom: string[] | 'unknown'; matched: string }): string {
  if (f.kind === 'lockfile') return `${f.file} is a lockfile; its manifest and the package manager produce it.`;
  const from = f.generatedFrom !== 'unknown' && f.generatedFrom.length ? `, from ${f.generatedFrom.join(', ')}` : ' (source not named)';
  return `${f.file} is ${f.kind === 'vendored' ? 'vendored' : 'generated'} (${f.matched})${from}; a hand edit is lost when it is regenerated.`;
}

/**
 * `after-tools`: record the agent's edit for the session ledger, then the facts new since the last
 * delivery — the live ledger's background changes and edit loops, and for the edited file its
 * generated-file, phantom-reference and check-weakening findings.
 */
export async function afterEditFindings(root: string, files: string[], baseline: string | undefined, ran: Set<string> = new Set()): Promise<StatedFinding[]> {
  const items: StatedFinding[] = [];
  const { recordAgentEdit, readLiveLedger } = await import('./session-ledger.js');
  for (const f of files) recordAgentEdit(root, f);

  const live = readLiveLedger(root);
  if ('ledger' in live) {
    for (const c of live.ledger.backgroundChanges) {
      items.push({ key: `bg:${c.id}@${c.changedAt}`, code: 'background-change', subject: c.id, proof: { path: c.file, discriminator: String(c.changedAt) }, pushed: { kind: 'background-change', files: [c.file], symbols: [{ name: c.name, file: c.file }] }, action: 'decide', severity: 'warning', text: `${c.name} (${c.file}) changed since this session read it (another process's edit).` });
    }
    for (const o of live.ledger.editOscillation) {
      items.push({ key: `loop:${o.id}#${o.returns}`, code: 'edit-loop', subject: o.id, proof: { path: o.file, discriminator: String(o.returns) }, pushed: { kind: 'edit-loop', files: [o.file], symbols: [{ name: o.name, file: o.file }] }, action: 'decide', severity: 'warning', text: `${o.name} (${o.file}) returned to an earlier version ${o.returns} times this session.` });
    }
  }
  // A peer changed a symbol this worktree's agent declared it reads or was served (changes:
  // add-peer-change-notices, add-peer-notices-served-set-and-fleet-records).
  try {
    const { peerChangeNotices } = await import('./peer-notices.js');
    const { emittedText: t } = await import('./generated-file-guard.js');
    for (const n of await peerChangeNotices(root)) {
      items.push({
        key: `peer:${n.peer.actorId}:${n.repoPath}#${n.symbol}`,
        code: 'peer-change', subject: `${n.peer.actorId}:${n.repoPath}#${n.symbol}`,
        proof: { path: n.file, discriminator: n.at }, pushed: { kind: 'peer-change', files: [n.file], symbols: [{ name: n.symbol, file: n.file }] }, action: 'decide', severity: 'warning',
        // Board fields are peer-written: screened before they reach the agent.
        text: sanitizeForTerminal(`Peer ${t(n.peer.actorId)} (${t(n.peer.branch || 'detached')} in ${t(n.peer.worktree)}) changed ${t(n.symbol)} (${t(n.file)}), which ${n.via === 'served' ? 'was served in this worktree' : 'an agent in this worktree declared reading'} at ${t(n.at).slice(11, 16)} UTC.`),
        next: `re-read ${t(n.symbol)} before relying on it`,
      });
    }
  } catch { /* the board is optional */ }
  if (!files.length) return items;

  items.push(...(await beforeEditFindings(root, files)));
  ran.add('generated');

  if (!baseline) return items; // no commit to compare with (an unborn branch)
  // Compared with the commit this harness session started from: a finding in an earlier commit is
  // not this session's, and is not raised again in every session.
  const prefix = await repoPrefix(root);
  const repoFiles = files.map(f => prefix + f);
  const { classifyFile } = await import('../drift/git-diff.js');
  const changed = repoFiles.map(path => ({ path, status: 'modified' as const, additions: 0, deletions: 0, ...classifyFile(path) }));
  const { checkPhantomReferences } = await import('./phantom-references.js');
  const phantom = await checkPhantomReferences(root, baseline, changed).catch(() => undefined);
  // A run that skipped part of the files (a cap, path aliases) proves nothing about them.
  if (phantom && !phantom.incomplete?.length) ran.add('phantom');
  const rel = (p?: string) => (p && p.startsWith(prefix) ? p.slice(prefix.length) : p);
  for (const f of phantom?.findings ?? []) {
    // Identity: the cited line's text, not its number (the source's discriminator carries the number).
    const lineText = f.location?.line ? await citedLine(root, prefix, f.location.path, f.location.line) : undefined;
    items.push({
      key: `${f.code}:${f.location?.path ?? ''}:${f.subject}`, code: f.code, subject: f.subject, check: 'phantom', file: rel(f.location?.path),
      proof: lineText !== undefined ? { path: f.location!.path, lineText } : { path: f.location?.path, discriminator: f.discriminator },
      ...(rel(f.location?.path) ? { pushed: { kind: 'phantom-reference' as const, files: [rel(f.location?.path)!] } } : {}),
      action: 'fix', severity: f.severity, text: f.message, ...(f.remediation ? { next: f.remediation } : {}),
    });
  }

  const { checkWeakening } = await import('./check-weakening.js');
  // The repository top, derived from this root and its prefix (git's own spelling of the path can
  // differ on Windows: forward slashes, a long name for an 8.3 one).
  const top = resolve(root, ...prefix.split('/').filter(Boolean).map(() => '..'));
  const weak = top ? await checkWeakening({ root: top, baseRef: baseline, files: repoFiles }).catch(() => undefined) : undefined;
  if (weak && !weak.incomplete?.length) ran.add('weakening');
  // Check-weakening discriminators are text-based (the added ignore line, the step), not line numbers.
  for (const f of weak?.findings ?? []) {
    const file = rel(f.location?.path);
    items.push({ key: `${f.code}:${f.subject}:${f.discriminator ?? ''}`, code: f.code, subject: f.subject, proof: { path: f.location?.path, discriminator: f.discriminator }, check: 'weakening', file, ...(file ? { pushed: { kind: 'check-weakening' as const, files: [file] } } : {}), action: 'decide', severity: f.severity, text: f.message });
  }
  return items;
}

/**
 * The symbols this session edited after its last observed test run, and the tests that reach them
 * (change: add-session-ledger-runs-contracts-tokens). OpenLore runs no test.
 */
async function testRunFinding(root: string, sessionId: string | undefined): Promise<StatedFinding | undefined> {
  if (!sessionId) return undefined;
  const { editsAfterLastRun } = await import('./test-run-ledger.js');
  const r = await editsAfterLastRun(root, sessionId);
  if (!r) return undefined;
  const when = (t: number) => new Date(t).toISOString().slice(11, 16);
  const shellNote = 'Edits made through shell commands are not tracked.';
  if (r.kind === 'not-observed') {
    return { key: 'test-runs:not-observed', code: 'test-runs', subject: 'not-observed', proof: { discriminator: 'no-shell-command-observed' }, severity: 'info', text: 'Test runs are not observed in this session (no shell command reached the after-tools hook), so edits after the last run are not stated.' };
  }
  if (r.kind === 'no-run') {
    const files = r.files!.slice(0, 5).join(', ');
    return {
      key: `test-runs:none:${r.files!.length}`, code: 'test-runs', subject: 'no-run', proof: { discriminator: String(r.files!.length) }, action: 'fix', severity: 'warning',
      text: `No completed test run was observed this session after editing ${files}${r.files!.length > 5 ? ` and ${r.files!.length - 5} more` : ''}${r.interruptedSince ? ` (${r.interruptedSince} run(s) were interrupted)` : ''}.`,
      next: 'run the tests that reach these files',
    };
  }
  const run = r.lastRun!;
  const runText = `\`${run.command.slice(0, 80)}\` at ${when(run.at)} UTC${run.exit !== undefined ? `, exit ${run.exit}` : ''}`;
  if (r.kind === 'clean') {
    return run.exit !== undefined && run.exit !== 0
      ? { key: `test-runs:failed:${run.at}`, code: 'test-runs', subject: 'failed', proof: { discriminator: String(run.at) }, action: 'fix', severity: 'warning', text: `The last test run (${runText}) failed, and nothing was edited after it.`, next: 'fix the failure and rerun' }
      : undefined;
  }
  const symbols = r.symbols ?? [];
  const parts: string[] = [];
  if (symbols.length) parts.push(`${symbols.slice(0, 8).map(s => `${s.name} (${s.file})${s.removed ? ' [removed]' : ''}`).join(', ')}${symbols.length > 8 ? ` and ${symbols.length - 8} more` : ''}`);
  if (r.undetermined?.length) parts.push(`${r.undetermined.slice(0, 5).join(', ')} (which symbols is not determined)`);
  // Only names the index knows exactly: a fuzzy name would seed tests for other symbols.
  let testText: string;
  let testFiles: string[] = [];
  try {
    const { readCachedContext } = await import('./mcp-handlers/utils.js');
    const ctx = await readCachedContext(root);
    const known = new Set((ctx?.callGraph?.nodes ?? []).map(n => n.name));
    const names = [...new Set(symbols.filter(s => !s.removed).map(s => s.name))].filter(n => known.has(n));
    const unknown = symbols.filter(s => !s.removed && !known.has(s.name)).length;
    if (!ctx?.callGraph) testText = ' Tests that reach them are not computed (no index: run `openlore analyze`).';
    else if (!names.length) testText = unknown ? ' Tests that reach them are not computed (the symbols are not in the index yet).' : '';
    else {
      const { handleSelectTests } = await import('./mcp-handlers/test-impact.js');
      const sel = await handleSelectTests({ directory: root, changedSymbols: names.slice(0, 50) }) as { selectedTests?: Array<{ test: string; file: string }>; error?: string };
      if (sel.error || !sel.selectedTests) testText = ` Tests that reach them are not computed (${sel.error ?? 'no result'}).`;
      else {
        const tests = [...new Set(sel.selectedTests.map(t => `${t.file} › ${t.test}`))];
        // The test files the printed line names: a later command that runs one follows it.
        testFiles = [...new Set(sel.selectedTests.filter(t => tests.slice(0, 6).includes(`${t.file} › ${t.test}`)).map(t => t.file))];
        testText = tests.length
          ? ` Tests that reach them: ${tests.slice(0, 6).join(', ')}${tests.length > 6 ? ` and ${tests.length - 6} more` : ''}.`
          : ' No indexed test reaches them.';
        if (unknown) testText += ` ${unknown} symbol(s) are not in the index yet.`;
      }
    }
  } catch (e) {
    testText = ` Tests that reach them are not computed (${e instanceof Error ? e.message.split('\n')[0] : String(e)}).`;
  }
  const keyBase = [...symbols.map(s => `${s.file}#${s.name}`), ...(r.undetermined ?? [])].join('\0');
  return {
    key: `test-runs:after:${run.at}:${createHash('sha256').update(keyBase).digest('hex').slice(0, 12)}`,
    code: 'test-runs', subject: 'edited-after-run', proof: { discriminator: `${run.at}:${createHash('sha256').update(keyBase).digest('hex')}` }, action: 'fix',
    ...(testFiles.length ? { pushed: { kind: 'test-runs' as const, tests: testFiles } } : {}),
    severity: 'warning',
    text: sanitizeForTerminal(`Edited after the last test run (${runText}): ${parts.join('; ')}.${testText}${r.interruptedSince ? ` ${r.interruptedSince} later run(s) were interrupted.` : ''} ${shellNote}`),
    next: 'rerun the tests that reach these edits',
  };
}

/** Each certificate's own limit inside before-stop, and its item cap (change:
 *  reframe-governance-as-agent-evidence, design section 3). */
export const CERTIFICATE_MS = 10_000;
const CERTIFICATE_ITEMS = 3;

/**
 * Run one certificate source. Its items (at most {@link CERTIFICATE_ITEMS}), or none when it throws,
 * rejects, or passes its limit: a certificate that did not finish says nothing, never "passed".
 */
export async function certificateSlice(run: () => Promise<StatedFinding[]>, ms = CERTIFICATE_MS): Promise<StatedFinding[]> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<StatedFinding[]>(r => { timer = setTimeout(() => r([]), ms); timer.unref?.(); });
  try {
    const work = Promise.resolve().then(run).catch(() => [] as StatedFinding[]);
    return (await Promise.race([work, limit])).slice(0, CERTIFICATE_ITEMS);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The before-stop certificates (design section 3) beside verify_change: the change-impact
 * certificate, started only when surfaces are declared, limited by {@link certificateSlice}. Base
 * ref = the session baseline. The public-surface and service-contract verdicts are part of the
 * verify_change receipt (change: add-verification-feedback-loop).
 */
async function certificateFindings(root: string, baseRef: string): Promise<StatedFinding[][]> {
  const slices: Array<Promise<StatedFinding[]>> = [];
  const { readOpenLoreConfig } = await import('./config-manager.js');
  const config = await readOpenLoreConfig(root).catch(() => null);
  if (config?.impactCertificate?.surfaces?.length) {
    slices.push(certificateSlice(async () => {
      const { handleChangeImpactCertificate } = await import('./mcp-handlers/impact-certificate.js');
      const r = await handleChangeImpactCertificate({ directory: root, baseRef, persist: false }) as {
        findings?: Array<{ code: string; severity: string; subject: string; message: string; remediation: string }>;
        newlyOpenedPaths?: Array<{ surface: string; openingEdge: { from: string; to: string } }>;
      };
      return (r.findings ?? []).filter(f => f.code === 'surface-critical' || f.code === 'surface-newly-reached').map(f => {
        const edge = r.newlyOpenedPaths?.find(p => p.surface === f.subject)?.openingEdge;
        return {
          key: `impact:${f.subject}`, code: f.code, subject: f.subject, check: 'impact_certificate', action: 'raise' as const,
          severity: f.severity === 'error' ? 'error' : 'warning',
          proof: { discriminator: edge ? `${edge.from}->${edge.to}` : f.message },
          text: sanitizeForTerminal(f.message), next: f.remediation,
        };
      });
    }));
  }
  return Promise.all(slices);
}

/** What the agent does with each verify_change check's items; any other check's is a fix. */
const VERIFY_CHANGE_ACTION: Record<string, FindingAction> = {
  blast_radius: 'decide', check_weakening: 'decide', public_surface: 'decide', check_spec_drift: 'decide',
  // ADR-0038 item 5: only a human can accept these.
  secret_added: 'raise',
};
/** Finding codes only a human can accept (the ADR-0038 raise list): a broken service contract. */
const RAISE_CODES = new Set(['contract-breaking', 'secret-added']);

/**
 * The verify_change checks whose items the after-edit hook also states, under the check name it
 * records (so one problem keeps one identity and one outcome; change: hook-reliability, task 7.2).
 */
const SAME_FINDING: Record<string, string> = { phantom_references: 'phantom', check_weakening: 'weakening', test_evidence: 'test-evidence', generated_file_guard: 'generated' };
/** The checks whose finding line is a line the diff added (so the working tree holds it). */
const CITES_ADDED_LINE = new Set(['phantom_references']);

/**
 * The checks whose finding can only be caused by the content of the file it cites: a secret in
 * that file, a check relaxed in that file, a generated file edited by hand, a declaration removed
 * or re-signed in that file. Only these may be withheld when their file is somebody else's
 * pre-existing change.
 *
 * Every other check reports a finding a change ELSEWHERE can cause — a phantom reference to a
 * module this session deleted, a layer rule broken by a new import, a contract the session's
 * schema edit stopped covering — so its finding is kept whoever last wrote the file it names
 * (round 2 review). A check absent from this set is never withheld.
 */
const CAUSED_BY_ITS_FILE = new Set(['secret_added', 'generated_file_guard', 'check_weakening', 'weakening', 'generated', 'structural_diff', 'public_surface']);
const PUSHED_KIND: Record<string, PushedKind> = {
  phantom_references: 'phantom-reference', check_weakening: 'check-weakening', test_evidence: 'test-evidence',
  public_surface: 'public-surface', service_contract: 'service-contract',
};

/**
 * What the agent does with a changed export, from the evidence verify_change carries: the uses
 * checked against the new declaration, and whether the symbol is published (change:
 * make-stop-quiet-and-fast, task 2.1). ONE action, the first that applies:
 *
 * - `fix` — a known use is incompatible with the new declaration. The repair is in this diff.
 * - `raise` — every known use fits, but the symbol is published or is a declared contract, so
 *   consumers outside this repository may break and only a human can accept that (ADR-0038 item 5).
 * - `decide` — a use could not be checked (spread arguments, a changed parameter or return type, a
 *   binding with no call to attribute). The agent weighs it, and may record the decision.
 * - no action — every known use fits, nothing is unchecked, and the symbol is private: the line
 *   stays the user's and the stop never holds for it.
 *
 * Without the use check (it did not run) the item keeps the action its check gave it: silence must
 * never be read as "every use fits".
 */
function exportAction(i: {
  consumers?: string[];
  useCompatibility?: { incompatible: unknown[]; unchecked: unknown[]; fits: number };
  published?: { published: boolean };
}, oldNameAbsent = false): { action?: FindingAction; handBack?: true } {
  const v = i.useCompatibility;
  // The check did not run: the item keeps the action its check gave it.
  if (!v) return {};
  if (v.incompatible.length) return { action: 'fix', handBack: true };
  if (i.published?.published !== false) return { action: 'raise', handBack: true };
  if (v.unchecked.length) return { action: 'decide', handBack: true };
  // All three empty means NO use was checked, not that every use fits: the consumer census is a
  // lower bound (no index, a const or type with no resolved call, an unresolved import), and its
  // emptiness proves nothing. Only a use actually checked and found to fit may clear the action.
  //
  // `fits` alone is not proof that the census ENUMERATED every use, which is why the ways it can
  // be short are each turned into an unchecked use above and caught by the branch before this one:
  // a capped census, a sibling-repository consumer, and a call the index knows only by name whose
  // argument count the new declaration refuses (round 2 review).
  //
  // The one exception is a second source that does not use the graph: a complete text search of
  // the working tree that finds the old name nowhere ({@link absentOldNames}). Then nothing in this
  // repository can still bind it, and the package is private, so nobody outside can either.
  if (!v.fits && !oldNameAbsent) return {};
  // Nothing to repair and nobody outside to warn. The finding is still stated, to the user: the
  // action and the hand-back the check gave it are CLEARED, so the stop never holds for it.
  return { action: undefined, handBack: undefined };
}

type ExportItem = {
  finding?: { code: string; subject: string; location?: { path: string } };
  useCompatibility?: { incompatible: unknown[]; unchecked: unknown[]; fits: number };
  published?: { published: boolean };
};

/** The old name of a private export renamed or removed with no use in its census, else undefined. */
function clearableName(i: ExportItem): string | undefined {
  const f = i.finding;
  const v = i.useCompatibility;
  if (!f || !['export-renamed', 'export-removed'].includes(f.code) || !f.location?.path) return undefined;
  if (!v || v.fits || v.incompatible.length || v.unchecked.length || i.published?.published !== false) return undefined;
  return f.subject.slice(f.subject.lastIndexOf('::') + 2) || undefined;
}

/** The most time the one text search behind an export's action may take. */
const ABSENT_NAME_SEARCH_MS = 2_000;

/**
 * The old names, of private exports renamed or removed with no use in their census, that are named
 * nowhere in the working tree: ONE complete word-bounded search for all of them (strings, re-exports,
 * dynamic access and plain imports count; comments do not), bounded by the stop's deadline. A
 * search that could not finish clears nothing, and nor does a root below the git top level, whose
 * search would not cover the rest of the repository (review round 1).
 */
async function absentOldNames(root: string, prefix: string, items: readonly ExportItem[], deadline?: number): Promise<Set<string>> {
  const targets = new Map<string, string>();
  for (const i of items) { const name = clearableName(i); if (name) targets.set(name, i.finding!.location!.path); }
  if (!targets.size || prefix) return new Set();
  const timeLimitMs = deadline ? deadline - Date.now() - STOP_MARGIN_MS : undefined;
  if (timeLimitMs !== undefined && timeLimitMs <= 0) return new Set();
  const { findUnexplainedUses } = await import('./unexplained-uses.js');
  // The old declarations are gone from the working tree, so no span is skipped.
  const scan = await findUnexplainedUses(root, [...targets].map(([name, filePath]) => ({ id: name, name, filePath, startIndex: 0, endIndex: 0, explainedSites: [] })),
    // Bounded for every caller: the tool answer has no deadline of its own.
    { countImports: true, timeLimitMs: Math.min(timeLimitMs ?? ABSENT_NAME_SEARCH_MS, ABSENT_NAME_SEARCH_MS) }).catch(() => undefined);
  if (!scan?.complete) return new Set();
  return new Set([...targets.keys()].filter(n => !scan.uses.has(n)));
}

/** A stop's items, the policy block when there is one, and the checks that ran to completion. */
export interface StopResult {
  items: StatedFinding[]; block?: string; settled?: Set<string>; off?: Set<string>; unread?: Set<string>;
  /**
   * Notices that state a limit of the run rather than a finding about the change: they leave the
   * user line and go to `openlore status` (change: make-stop-quiet-and-fast, task 1.5).
   */
  notices?: StopNotice[];
}

/** Time kept back from the before-stop limit for the record, the render, and the write. */
export const STOP_MARGIN_MS = 4_000;

/** One item of the verify_change receipt, as this module reads it. */
export interface ReceiptItemView {
  subject: string; check: string; severity: string; nextAction: string;
  finding?: { code: string; subject: string; discriminator?: string; location?: { path: string; line?: number } };
  consumers?: string[]; env?: { name: string; files: string[] };
  /** The hand-back rule's evidence (change: make-stop-quiet-and-fast): see {@link exportAction}. */
  useCompatibility?: { incompatible: unknown[]; unchecked: unknown[]; fits: number }; published?: { published: boolean };
}

/**
 * The verify_change receipt's items as stated findings, one per item and in order: the identity,
 * the one action and the proof every surface gives for it. `prefix` is where `root` sits in its git
 * repository; `deadline` bounds the one text search an export's action may need.
 */
export async function stateReceiptItems(root: string, prefix: string, receiptItems: readonly ReceiptItemView[], deadline?: number): Promise<StatedFinding[]> {
  const rel = (p?: string) => (p && prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p);
  const items: StatedFinding[] = [];
  const absent = await absentOldNames(root, prefix, receiptItems.filter(i => i.check === 'public_surface'), deadline);
  for (const i of receiptItems) {
    // The verify_change receipt is the proof of its own items; a trade-off (who else this reaches)
    // is the agent's to weigh, everything else is repaired in its diff.
    const item: StatedFinding = {
      key: `${i.check}:${i.subject}`, code: i.check, subject: i.subject, severity: i.severity, text: `${i.subject} [${i.check}]`, fact: i.nextAction,
      proof: { discriminator: `verify_change:${i.check}` }, action: isStatement(i.check) ? undefined : VERIFY_CHANGE_ACTION[i.check] ?? 'fix', check: i.check,
    };
    // An item that states a registered finding takes that finding's identity, the same one the
    // after-edit hook gave it: one problem is one finding, so its outcome is counted once.
    const f = i.finding;
    // A still-set env key is exact (file and line of each site); it is identified by its name alone,
    // so removing one of its sites leaves it the same finding until no site sets it.
    if (i.check === 'env_declarations' && i.env) {
      Object.assign(item, { subject: `env ${i.env.name}`, proof: { discriminator: `env:${i.env.name}` }, handBack: true as const });
    }
    if (f) {
      const check = SAME_FINDING[i.check] ?? i.check;
      // A finding located on a line the diff added (an import, a request body) is identified by the
      // text of that line, not its number, so lines added above it do not make it new; the
      // after-edit hook identifies a phantom reference the same way. Every other finding keeps its
      // source's discriminator, exactly as the after-edit hook does: a removed test or operation
      // cites a BASE line, which the working tree does not hold, and a credential's line is never
      // read back (its discriminator holds a hash of the line).
      const lineText = f.location?.line && CITES_ADDED_LINE.has(i.check) ? await citedLine(root, prefix, f.location.path, f.location.line) : undefined;
      // A request body is identified by what it lacks for which operation (an edit of the call line
      // that leaves it lacking is the same finding), not by the line's text.
      if (i.check === 'contract_payload') {
        Object.assign(item, { code: f.code, subject: f.location?.path ?? f.subject, check: i.check, file: rel(f.location?.path), handBack: true as const,
          proof: { path: f.location?.path, discriminator: `${f.discriminator ?? ''}|${i.subject.replace(/^\S+:\d+ /, '').replace(/:\d+\)/g, ')')}` } });
        items.push(item);
        continue;
      }
      const file = rel(f.location?.path);
      // An unproven export is not a break, so it stays the user's line.
      if (f.code !== 'signature-unprovable') item.handBack = true;
      const kind = PUSHED_KIND[i.check];
      // A file a public-surface line names: the export's own, then its consumers (at most three).
      const named = [...(file ? [file] : []), ...(i.consumers ?? []).slice(0, 3)];
      // A generated file edited by hand is the after-edit hook's `generated-file` finding.
      const sameCode = i.check === 'generated_file_guard' ? 'generated-file' : f.code;
      Object.assign(item, {
        // `file:12` subjects drop the number when the cited line stands for it.
        code: sameCode, subject: lineText !== undefined && f.subject === `${f.location!.path}:${f.location!.line}` ? f.location!.path : f.subject, check, file,
        ...(kind && named.length ? { pushed: { kind, files: named, ...(i.check === 'public_surface' && file ? { symbols: [{ name: f.subject.slice(f.subject.lastIndexOf('::') + 2), file }] } : {}) } } : {}),
        ...(RAISE_CODES.has(f.code) ? { action: 'raise' as const } : {}),
        // An export whose known uses were checked against the new declaration (change:
        // make-stop-quiet-and-fast, task 2.1): one action, the first that applies.
        ...(i.check === 'public_surface' ? exportAction(i, (n => !!n && absent.has(n))(clearableName(i))) : {}),
        // A finding that carries no location or discriminator keeps the receipt as its proof.
        proof: lineText !== undefined ? { path: f.location!.path, lineText }
          : i.check === 'generated_file_guard' ? { path: f.subject, discriminator: f.discriminator }
          : f.location?.path || f.discriminator ? { path: f.location?.path, discriminator: f.discriminator } : item.proof,
      });
    }
    items.push(item);
  }
  return items;
}

/**
 * The `verify_change` tool's answer: the receipt, and on each item the finding every surface states
 * for it (`stated`: code, subject, action, proof and id), so a client with no hook gets the same
 * action and proof the before-stop hook gives. A receipt that could not be stated is returned as
 * it is: an item with no `stated` claims nothing.
 */
export async function verifyChangeStated(input: { directory: string; baseRef?: string; staged?: boolean }): Promise<unknown> {
  const { handleVerifyChange } = await import('./mcp-handlers/verify-change.js');
  const r = await handleVerifyChange(input) as { error?: string; items?: ReceiptItemView[] };
  if (r.error || !r.items?.length) return r;
  try {
    const root = resolve(input.directory);
    const stated = await stateReceiptItems(root, await repoPrefix(root).catch(() => ''), r.items);
    const { emittedText } = await import('./generated-file-guard.js');
    return {
      ...r,
      items: r.items.map((item, k) => {
        const s = stated[k];
        const proof = s.proof ?? {};
        return {
          ...item,
          stated: {
            code: s.code, subject: s.subject, ...(s.action ? { action: s.action } : {}),
            // The cited line is repository text: screened like every other served line.
            proof: { ...proof, ...(proof.lineText !== undefined ? { lineText: emittedText(proof.lineText.slice(0, MAX_PROOF_LINE_CHARS)) } : {}) },
            id: findingIdentity(s.code ?? s.key, s.subject ?? '', s.proof).id,
          },
        };
      }),
    };
  } catch {
    return r;
  }
}
/** Characters of a cited line the tool answer carries. */
const MAX_PROOF_LINE_CHARS = 200;

/**
 * The stop's findings: the verify_change receipt's stated items, the certificates and the test-run
 * line, less the files that are not this session's work (`preexisting`), with the checks that ran
 * to completion, the limits of the run as notices, and the policy block when there is one.
 */
export async function stopFindings(root: string, baseline: string | undefined, sessionId?: string, deadline?: number, preexisting?: ReadonlySet<string>, itemPrefix?: string): Promise<StopResult> {
  const runItem = await testRunFinding(root, sessionId).catch(() => undefined);
  const { handleVerifyChange } = await import('./mcp-handlers/verify-change.js');
  // The certificates start with verify_change and run beside it; a failure there costs only them.
  const certificates = certificateFindings(root, baseline ?? 'HEAD').catch(() => [] as StatedFinding[][]);
  // Every check folded in after blast_radius answers before the hook's own limit, or is incomplete:
  // past the limit the hook prints nothing, and the whole hand-back would be lost.
  const r = await handleVerifyChange({ directory: root, ...(baseline ? { baseRef: baseline } : {}), ...(deadline ? { deadline: deadline - STOP_MARGIN_MS } : {}) }) as {
    error?: string;
    items?: ReceiptItemView[];
    findings?: Array<{ code: string; subject: string; message: string; enforcementClass?: string; remediation?: string; discriminator?: string; location?: { path: string; line?: number } }>;
    gated?: boolean;
    checksIncomplete?: string[];
    checksNotApplicable?: string[];
    codesOff?: string[];
    notAssessedFiles?: string[];
    truncated?: { omitted: number };
  };
  const certified = (await certificates).flat();
  if (r.error) return { items: [...certified, ...(runItem ? [runItem] : [])] };
  // Given by the caller when it already resolved one, so the items and the pre-existing set are
  // always named in the same form: two independent reads could disagree and drop every item.
  const prefix = itemPrefix ?? await repoPrefix(root).catch(() => '');
  const rel = (p?: string) => (p && prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p);
  const items = await stateReceiptItems(root, prefix, r.items ?? [], deadline);
  items.push(...certified);
  if (runItem) items.push(runItem);
  // Not this session's work (change: make-stop-quiet-and-fast, task 1.1): a file the tree already
  // held dirty when the session started, and whose content has not moved since, is somebody else's
  // change and is not reported as if it were the agent's.
  //
  // ONLY those files. A file the session never touched can still hold a finding the session caused
  // — the importer of a module it deleted, the call site of a schema it changed — so "not in the
  // changed set" is NOT a reason to drop an item. An item with no file of its own is always kept.
  //
  // And only the checks whose finding is caused by the content of the file it cites. A phantom
  // reference, a broken layer rule or an uncovered contract in somebody else's dirty file can be
  // the session's own doing — it deleted the module, moved the layer, changed the schema — so
  // those are kept whatever the file is. Dropping them was a false silence the round 2 review
  // proved: a session that deleted a module said nothing about the importer that was already
  // dirty. The cost of keeping them is a finding attributed to the wrong author, which the agent
  // can see is not its work; the cost of dropping them is a broken build nobody mentions.
  const dropped: StatedFinding[] = [];
  if (preexisting?.size) {
    for (let k = items.length - 1; k >= 0; k--) {
      const f = items[k].file;
      const check = items[k].check;
      if (f !== undefined && preexisting.has(f) && check !== undefined && CAUSED_BY_ITS_FILE.has(check)) {
        dropped.push(...items.splice(k, 1));
      }
    }
  }
  // A check that ran to completion over a receipt that was not cut proves its absent findings
  // fixed. A check that was not applicable to this diff proved nothing, and a check whose item was
  // dropped above was not allowed to speak: neither may settle anything (round 1 review).
  const notApplicable = new Set(r.checksNotApplicable ?? []);
  // An item that carries a finding holds that finding's check name, which is already mapped
  // through `SAME_FINDING`; `COVERED_CHECKS` holds the raw names. Comparing the two directly let
  // a dropped `phantom`, `weakening`, `test-evidence` or `generated` finding be marked fixed by
  // the very check that was not allowed to speak (round 2 review), so both forms are subtracted.
  const silenced = new Set(dropped.flatMap(d => (d.check ? [d.check, SAME_FINDING[d.check] ?? d.check] : [])));
  const settled = r.truncated?.omitted ? new Set<string>() : new Set(
    COVERED_CHECKS
      .filter(c => !(r.checksIncomplete ?? []).includes(c) && !notApplicable.has(c)
        && !silenced.has(c) && !silenced.has(SAME_FINDING[c] ?? c))
      .map(c => SAME_FINDING[c] ?? c),
  );
  const off = new Set(r.codesOff ?? []);
  const unread = new Set((r.notAssessedFiles ?? []).map(p => rel(p) ?? p));
  // What did not fully run is recorded for `openlore status`, not stated on the user line: a check
  // cut by the time limit or a cap reads as silence otherwise, but the user can act on none of it
  // (change: make-stop-quiet-and-fast, task 1.5). A check with no file of its own in this diff is
  // not named at all: verify_change reports it as not applicable.
  const notices: StopNotice[] = [];
  const incompleteChecks = [...new Set(r.checksIncomplete ?? [])].sort();
  if (incompleteChecks.length) {
    notices.push({
      code: 'notice', subject: `incomplete:${incompleteChecks.join(',')}`,
      text: `Not fully assessed at the last stop (failed, out of time, capped, or a file skipped), so their silence is not a clean result: ${incompleteChecks.join(', ')}.`,
    });
  }
  // A disclosure that states no finding about the change is a notice too: the test-run line that
  // only says runs were not observed. An item that carries a registered finding id is never one of
  // those, even with no action left: a settled export break is still stated (round 1 review).
  for (let k = items.length - 1; k >= 0; k--) {
    const it = items[k];
    if (it.severity !== 'info' || it.action || it.id || (it.check !== undefined && isStatement(it.check))) continue;
    notices.push({ code: it.code ?? it.key, subject: it.subject ?? it.key, text: it.text });
    items.splice(k, 1);
  }
  const blocking = (r.findings ?? []).filter(f => f.enforcementClass === 'blocking');
  if (!r.gated || !blocking.length) return { items, settled, off, unread, notices };
  const reason = [
    `[openlore before-stop] ${blocking.length} finding(s) are blocking under this repository's enforcement.policy:`,
    ...blocking.map(f => `- ${f.code}: ${f.message}${f.remediation ? ` (next action: ${f.remediation})` : ''}`),
  ].join('\n');
  return { items, block: reason, settled, off, unread, notices };
}

/** How a hand-back is read: what each action means, and that it holds the stop once. */
export const HAND_BACK_NOTE = 'These findings were not handed back before in this session. action fix: the repair is in this diff. action decide: a trade-off; a decision that cites the [f:id] records it (`openlore decisions record`). action raise: only a human can accept it, so it belongs in the final message or the pull-request body. This holds the stop once; it is not enforcement.';

/**
 * The first-touch briefing of `file` as receipt items (change: add-first-touch-file-briefing). A
 * symbol an OpenLore tool served in this worktree since the session started is left out.
 */
export async function briefingFindings(root: string, file: string, moment: 'after-read' | 'before-edit', session: SessionRecord, only?: 'tests'): Promise<StatedFinding[] | undefined> {
  const started = session.startedAt ? Date.parse(session.startedAt) : NaN;
  let served: Array<{ name: string; file: string; start?: number; end?: number }> = [];
  if (Number.isFinite(started)) {
    try {
      const { recentServedFunctions } = await import('./lease-tokens.js');
      served = await recentServedFunctions(root, Math.max(0, Date.now() - started));
    } catch { /* no served set: nothing is left out */ }
  }
  const { renderFileBriefing } = await import('./file-briefing.js');
  const lines = await renderFileBriefing(root, file, moment, { served, ...(only ? { only } : {}) });
  // Undefined: the index could not be read now (none yet, not ready): the file is tried again later.
  return lines?.map(l => ({
    key: `first-touch:${l.kind}:${file}`, code: `first-touch-${l.kind}`, subject: file,
    proof: { discriminator: `first-touch:${l.kind}` }, severity: 'info', text: l.text, once: true as const,
    ...(l.pushed ? { pushed: l.pushed } : {}),
  }));
}


/**
 * The log-origin items for printed text (change: add-log-anchor-conclusions): per printed line that
 * matches a message template, its emitting call site, re-checked on disk. One origin, or up to three
 * tied ones with the tie named; a larger tie states nothing. The prompt-submitted moment states the
 * same {@link originStatements} with the same identity, so one origin is stated once per session.
 */
export async function logOriginFindings(root: string, text: string): Promise<StatedFinding[]> {
  const { originStatements } = await import('./log-origin.js');
  return (await originStatements(root, text)).map(o => ({
    key: `log-origin:${o.subject}`, code: 'log-origin', subject: o.subject, proof: o.proof,
    severity: 'info', text: o.text, pushed: { kind: 'log-origin' as const, files: o.files },
  }));
}
