/**
 * Symbol-level changed-sets between a base revision and the working tree
 * (change: add-symbol-content-hashes).
 *
 * `blast_radius`, `select_tests` and `briefing_since` used to seed from every production symbol in
 * every changed file. This module narrows that to the symbols that actually changed. Each changed
 * file is extracted twice with normalized content hashes, once at the base revision and once from the
 * working tree, and the two hash sets are compared: a symbol is `changed` when its hash differs,
 * `appeared` or `disappeared` when it exists on one side only. Only the files the diff names are ever
 * read, so the cost is bounded by the diff and never by the repository.
 *
 * Narrowing must never drop a symbol that file-level seeding would have caught for a reason that
 * still holds. A file therefore stays FILE-granular, with a named reason, whenever the evidence is
 * incomplete:
 *
 *  - either side could not be read, parsed cleanly, or hashed (`unreadable`, `parse-errors`,
 *    `language-not-hashed`, `span-not-contiguous`, `invalid-span`);
 *  - anything outside every symbol changed: an import, a module-level constant, a class field, or
 *    the order of the symbols (`module-level-change`);
 *  - module-level code NAMES a changed symbol, so it may bind it (`module-level-reference`);
 *  - the index does not match what the working tree extracts to (`index-mismatch`);
 *  - a bound is spent: files, per-file bytes, total bytes, or wall clock (`file-cap`, `size-cap`,
 *    `time-cap`) — every one of which keeps all of that file's symbols seeded;
 *  - the changed-set could not assess the file at all (`not-assessed`).
 *
 * Inside a symbol-granular file, two more groups stay seeded because a same-file caller can reach a
 * changed symbol without a resolved edge: symbols whose text names a changed symbol (`referencing`),
 * and symbols that hold a dynamic-dispatch site (`dynamicDispatch`). Cross-file effects are no worse
 * than file-level seeding, which never seeded other files either.
 *
 * A disappeared/appeared pair that symbol-identity continuity (`analyzer/continuity.ts`) matches is
 * also reported as a carried rename or move. Both ids stay in the seed set — which seeds nothing at
 * all when the index holds neither path yet, and the receipt says so through `changedSymbolsNotIndexed`
 * rather than letting the caller read the silence as "unchanged".
 */

import { isModuleCaller } from '../analyzer/call-graph-types.js';
import { escapeRegExp } from '../../utils/misc.js';
import type { ChangedFile } from '../../types/index.js';
import { emittedText } from './generated-file-guard.js';
import type { FunctionNode, SerializedCallGraph } from '../analyzer/call-graph.js';
import { extractFileWithContentHashes } from '../analyzer/call-graph.js';
import type { FileExtractResult } from '../analyzer/call-graph-types.js';
import type { ImportStatementHash } from '../analyzer/symbol-content-hash.js';
import { detectLanguage } from '../analyzer/language-detection.js';
import { languageSupport } from '../analyzer/language-support.js';
import { isTestFile } from '../analyzer/test-file.js';
import {
  computeContinuity,
  normalizedBodyHash,
  type AppearedSymbol,
  type ContinuityPair,
  type DisappearedSymbol,
} from '../analyzer/continuity.js';
import { hashSpan } from '../decisions/anchor.js';
import { getRepoPrefix, reframeRepoPath, resolveBaseRef } from '../drift/git-diff.js';
import { execFileGit } from '../../utils/git-exec.js';
import { gitPathArgs } from '../../utils/git-args.js';
import { readFileConfined, safeJoin } from '../../utils/path-confinement.js';
import { lstat } from 'node:fs/promises';
import { SOURCE_SCAN_MAX_FILE_BYTES } from '../../constants.js';

/**
 * Most changed files hashed per call. Each costs two reads and two parses. A diff that names more
 * code files than this keeps the rest file-granular (`file-cap`), which is today's behavior and is
 * disclosed. A cost bound, not a change-detection threshold: detection is hash equality only.
 */
export const MAX_SYMBOL_HASHED_FILES = 200;

/**
 * Cumulative source bytes (both revisions) hashed per call. The file bound alone says nothing about
 * cost — 200 large files parse far longer than 200 small ones — so the byte bound is what keeps the
 * worst case bounded. Deterministic (files are read in path order), and disclosed as `size-cap`.
 */
export const MAX_SYMBOL_HASHED_BYTES = 4 * 1024 * 1024;

/**
 * Largest single file hashed. A file this big is parsed twice, and its parse dominates the call's
 * cost; a diff that touches one is better served whole (`size-cap`) than by a briefing that takes
 * a minute. Deterministic and disclosed, like every other bound here.
 */
export const MAX_SYMBOL_HASHED_FILE_BYTES = 512 * 1024;

/**
 * Wall-clock the hashing pass may spend before the remaining files keep file granularity
 * (`time-cap`). Bytes are a poor proxy for parse cost — a file of 900 tiny functions parses far
 * slower than one function of the same size — and these tools run in a pre-commit hook and an agent
 * turn, where minutes are not available. Like the analyzer's per-file parse budget, this trades
 * PRECISION for a bounded answer: the degraded direction is always the conservative one (the whole
 * file counts as changed), so a slow machine can only ever seed MORE, never fewer, and the receipt
 * names every file it skipped.
 */
export const SYMBOL_HASHING_BUDGET_MS = 8_000;

/** Base blobs read concurrently. Each is a `git cat-file` spawn; the byte bound caps what is held. */
const READ_CONCURRENCY = 8;

/** Bound on the one `ls-tree` listing; past it, sizes are unknown and the files are read as before. */
const LS_TREE_MAX_BYTES = 8 * 1024 * 1024;

/** Per-read git timeout. A slow read falls back to file granularity; it never blocks the tool. */
const GIT_READ_TIMEOUT_MS = 10_000;

/** Why a changed file keeps file-level granularity. A closed vocabulary. */
export type FileGranularityReason =
  | 'language-not-hashed'
  | 'parse-errors'
  | 'module-level-change'
  | 'module-level-reference'
  | 'span-not-contiguous'
  | 'invalid-span'
  | 'unreadable'
  | 'index-mismatch'
  | 'file-cap'
  | 'size-cap'
  | 'file-too-large'
  | 'time-cap'
  | 'not-assessed';

export const FILE_GRANULARITY_REASONS: Record<FileGranularityReason, string> = {
  'language-not-hashed': 'the language has no native parse tree to hash (no extractor, a WASM grammar, or a script container)',
  'parse-errors': 'one side parsed with errors, was truncated, or decoded lossily, so its tree is not trustworthy evidence',
  'module-level-change': 'code outside every symbol the index holds changed — imports, module-level statements, class fields, or a function this language\'s extraction does not index — or code moved across a symbol',
  'module-level-reference': 'module-level code names a changed symbol, so it may reach it through a binding no call edge records',
  'span-not-contiguous': 'a symbol span does not map to one contiguous run of the parse tree',
  'invalid-span': 'a symbol span lies outside its file',
  'unreadable': 'one side could not be read (missing blob, over the size bound, or a failed read)',
  'index-mismatch': 'the index lists symbols in this file that neither revision extracts to (re-run analyze)',
  'file-cap': `the diff names more than ${MAX_SYMBOL_HASHED_FILES} code files; the rest are not hashed`,
  'time-cap': `hashing spent its ${Math.round(SYMBOL_HASHING_BUDGET_MS / 1000)}s budget before reaching this file; the rest are not hashed`,
  'size-cap': `the diff's earlier code files spent the ${Math.round(MAX_SYMBOL_HASHED_BYTES / 1024)} KB hashing budget before this one`,
  'file-too-large': `the file is larger than the ${Math.round(MAX_SYMBOL_HASHED_FILE_BYTES / 1024)} KB per-file bound, so hashing it would dominate the call`,
  'not-assessed': 'the diff path did not map onto this indexed file exactly, or the changed-set could not be computed',
};

export interface SymbolGranularChange {
  granularity: 'symbol';
  /** Present on both sides with a different normalized hash. */
  changed: string[];
  /** Present only in the working tree. */
  appeared: string[];
  /** Present only at the base revision. */
  disappeared: string[];
  /** Unchanged symbols whose text names a changed, appeared, or disappeared symbol. */
  referencing: string[];
  /** Unchanged symbols that hold a dynamic-dispatch site the resolver cannot follow. */
  dynamicDispatch: string[];
  /**
   * Module-level code outside the imports is identical, and the imports gained bindings the file did
   * not have. Present so a consumer can disclose the one thing this narrowing does not attribute to
   * the file's other symbols: the load-time side effects of the newly imported module.
   */
  importsAdded?: true;
  /**
   * Symbols proven behavior-neutral (change: add-behavior-neutral-change-verdict): present on both
   * sides, span text different, normalized hash equal, and not seeded for another reason. Sorted by
   * id; absent when there is none. Never part of the seed set.
   */
  provenNeutral?: ProvenNeutralSymbol[];
  /**
   * Every difference in the file is of that kind: the two revisions differ, no symbol changed,
   * appeared or disappeared, no import was added, every symbol whose text differs is in
   * {@link provenNeutral}, and the file mode is the same. Text outside every symbol (a module-level
   * comment) is covered by the equal residual hash.
   */
  neutralFile?: true;
}

/** One proven-neutral symbol with its proof: the raw span hashes differ, the normalized hash does not. */
export interface ProvenNeutralSymbol {
  id: string;
  /** The normalized content hash, equal at the base and in the working tree. */
  normalizedHash: string;
  /** `hashSpan` of the span text at the base, and in the working tree. They differ. */
  baseTextHash: string;
  headTextHash: string;
}

export interface FileGranularChange {
  granularity: 'file';
  reason: FileGranularityReason;
}

export type FileSymbolChange = SymbolGranularChange | FileGranularChange;

export interface CarriedSymbol {
  from: string;
  to: string;
  reason: ContinuityPair['reason'];
  basis: ContinuityPair['basis'];
}

export interface SymbolChangedSet {
  /** The base revision this set was computed against, so a reusing caller can check it matches. */
  baseRef?: string;
  /** Keyed by the analyzed-root-relative path the index uses. */
  byFile: Map<string, FileSymbolChange>;
  /** Renames and moves continuity matched, sorted by `from`. */
  carried: CarriedSymbol[];
}

/** Entry shape the consumers already hold: `getChangedFiles` output. */
export type DiffEntry = Pick<ChangedFile, 'path' | 'status' | 'oldPath'>;

interface Side {
  present: boolean;
  content: string;
  result?: FileExtractResult;
}

/** The commit old content is read from: the merge base (as `base...HEAD` diffs), else the base. */
export async function diffBaseCommit(absDir: string, resolvedBase: string): Promise<string> {
  try {
    const { stdout } = await execFileGit('git', ['merge-base', resolvedBase, 'HEAD'], { cwd: absDir, timeout: GIT_READ_TIMEOUT_MS });
    const sha = String(stdout).trim();
    if (/^[0-9a-f]{40,64}$/.test(sha)) return sha;
  } catch { /* no common ancestor: git diffed base..HEAD */ }
  return resolvedBase;
}

export async function readBase(absDir: string, key: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileGit('git', ['cat-file', 'blob', key], {
      cwd: absDir,
      timeout: GIT_READ_TIMEOUT_MS,
      maxBuffer: SOURCE_SCAN_MAX_FILE_BYTES,
      encoding: 'utf-8',
    });
    return String(stdout);
  } catch {
    return undefined;
  }
}

async function readHead(absDir: string, localPath: string): Promise<string | undefined> {
  try {
    return await readFileConfined(absDir, localPath, SOURCE_SCAN_MAX_FILE_BYTES);
  } catch {
    return undefined;
  }
}

/**
 * Blob sizes for the base revision's paths, from ONE `git ls-tree -r --long -z` rather than a spawn
 * per file — and without a stdin-fed child, so the read-only tools that reach this code still reach
 * no process primitive beyond the audited git helper. A path git cannot resolve is simply absent.
 */
async function baseBlobSizes(
  absDir: string,
  commit: string,
  paths: readonly string[],
  /** Filled with each path's git file mode (`100644`, `100755`, `120000`). */
  modes: Map<string, string>,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (paths.length === 0) return out;
  try {
    const { stdout } = await execFileGit(
      // `--full-tree` makes the pathspecs repo-root-relative (they come from the git diff, which is
      // repo-root framed) and `--full-name` prints them the same way — without both, an analyzed
      // root BELOW the repository root matches nothing, every base blob is charged zero bytes, and
      // the byte budget silently stops bounding anything.
      'git', [...gitPathArgs('ls-tree', '-r', '--long', '-z', '--full-tree', '--full-name', commit, '--'), ...paths],
      { cwd: absDir, timeout: GIT_READ_TIMEOUT_MS, maxBuffer: LS_TREE_MAX_BYTES, encoding: 'utf-8' },
    );
    for (const record of String(stdout).split('\0')) {
      // `<mode> blob <sha> <size>\t<path>`; the size column is right-aligned with spaces.
      const tab = record.indexOf('\t');
      if (tab < 0) continue;
      const fields = record.slice(0, tab).split(/\s+/);
      if (fields[1] !== 'blob') continue;
      const size = Number(fields[3]);
      if (Number.isFinite(size)) out.set(record.slice(tab + 1), size);
      modes.set(record.slice(tab + 1), fields[0]);
    }
  } catch {
    // No sizes: every file reads as unknown-size, which the caller treats as 0 and reads anyway.
  }
  return out;
}

/** Every id's hashes on one side, in document order, joined — a twin id changes if either twin does. */
function hashesById(result: FileExtractResult): Map<string, string> {
  const out = new Map<string, string>();
  for (const s of result.contentHashes!.symbols) out.set(s.id, out.has(s.id) ? `${out.get(s.id)}+${s.hash}` : s.hash);
  return out;
}

/**
 * The file's shape projected onto what both revisions have: residual runs (`T:<count>`), the shared
 * symbols' runs, and the imports they share, with runs that adjoin after a dropped entry summed.
 * Equal projections mean nothing at module level moved across a symbol or an import; adding or
 * removing a symbol, or adding an import, never changes it.
 */
function projectLayout(
  layout: readonly string[],
  shared: ReadonlySet<string>,
  sharedImports: ReadonlyMap<string, number>,
): string {
  const out: string[] = [];
  const importBudget = new Map(sharedImports);
  for (const entry of layout) {
    if (entry.startsWith('S:')) {
      if (!shared.has(entry.slice(2))) continue;   // a symbol only one revision has
      out.push(entry);
      continue;
    }
    if (entry.startsWith('I:')) {
      // Keep the imports both revisions have, in order: an ADDED import is dropped like an added
      // symbol, while one that MOVED lands between different neighbours and the projections differ.
      const left = importBudget.get(entry.slice(2)) ?? 0;
      if (left === 0) continue;
      importBudget.set(entry.slice(2), left - 1);
      out.push(entry);
      continue;
    }
    const last = out[out.length - 1];
    if (last !== undefined && last.startsWith('T:')) out[out.length - 1] = `T:${Number(last.slice(2)) + Number(entry.slice(2))}`;
    else out.push(entry);
  }
  return out.join('\u0000');
}

/** Every symbol's span text, indexed once per side rather than re-scanned per symbol. */
function spanTextsById(side: Side): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const n of side.result?.nodes ?? []) {
    (out.get(n.id) ?? out.set(n.id, []).get(n.id)!).push(side.content.slice(n.startIndex, n.endIndex));
  }
  return out;
}

/** Import statements in `a` that `b` does not have, as a multiset difference by hash. */
function diffImports(a: readonly ImportStatementHash[], b: readonly ImportStatementHash[]): ImportStatementHash[] {
  const remaining = new Map<string, number>();
  for (const i of b) remaining.set(i.hash, (remaining.get(i.hash) ?? 0) + 1);
  const out: ImportStatementHash[] = [];
  for (const i of a) {
    const left = remaining.get(i.hash) ?? 0;
    if (left > 0) remaining.set(i.hash, left - 1);
    else out.push(i);
  }
  return out;
}

/**
 * A path git printed C-quoted, because it holds a control character, a quote, or a backslash. Such a
 * path does not resolve to an indexed file, and the changed-set says so rather than dropping it.
 */
function isQuotedPath(path: string): boolean {
  if (path.startsWith('"')) return true;
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/** The same path with control characters replaced, so it can never steer a terminal that prints it. */
function sanitizePath(path: string): string {
  let out = '';
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    out += code < 0x20 || (code >= 0x7f && code <= 0x9f) ? '?' : path[i];
  }
  return out;
}

/** How many copies of each import statement BOTH revisions have. */
function sharedImportCounts(
  a: readonly ImportStatementHash[],
  b: readonly ImportStatementHash[],
): Map<string, number> {
  const count = (xs: readonly ImportStatementHash[]): Map<string, number> => {
    const m = new Map<string, number>();
    for (const i of xs) m.set(i.hash, (m.get(i.hash) ?? 0) + 1);
    return m;
  };
  const left = count(a);
  const right = count(b);
  const out = new Map<string, number>();
  for (const [hash, n] of left) {
    const shared = Math.min(n, right.get(hash) ?? 0);
    if (shared > 0) out.set(hash, shared);
  }
  return out;
}

const IDENTIFIER_RE = /(?<![\p{L}\p{N}_$])[\p{L}_$][\p{L}\p{N}_$]*/gu;

/**
 * Does `text` name any of `wanted`, as a whole identifier? Two strategies, same answer: a few names
 * are cheapest as precompiled whole-word probes that stop at the first hit, while many names are
 * cheapest as one identifier scan intersected against the set. Without the second strategy a file
 * where hundreds of symbols changed costs names × symbols regex passes; without the first, a
 * one-symbol edit pays a full tokenization of every sibling.
 */
function namesAppearIn(text: string, wanted: ReadonlySet<string>, probes: readonly RegExp[]): boolean {
  if (probes.length > 0) return probes.some(probe => probe.test(text));
  IDENTIFIER_RE.lastIndex = 0;
  for (const match of text.matchAll(IDENTIFIER_RE)) if (wanted.has(match[0])) return true;
  return false;
}

/** Above this many names, one scan per text beats one regex pass per name. */
const NAME_PROBE_LIMIT = 8;

/** Whole-identifier probes for a small name set, compiled once and reused across every text. */
function nameProbes(names: ReadonlySet<string>): RegExp[] {
  if (names.size === 0 || names.size > NAME_PROBE_LIMIT) return [];
  return [...names].map(name => new RegExp(`(?<![\\p{L}\\p{N}_$])${escapeRegExp(name)}(?![\\p{L}\\p{N}_$])`, 'u'));
}

function sideUsable(side: Side): FileGranularityReason | undefined {
  if (!side.present) return undefined;
  const r = side.result;
  if (!r || r.grammarUnavailable || r.grammarUnavailableAll?.length || !r.contentHashes) return 'language-not-hashed';
  if (r.parseHealth) return 'parse-errors';
  if (r.contentHashes.residualUnavailable) return r.contentHashes.residualUnavailable;
  return undefined;
}

/** Compare one file's two sides. `indexIds` are the index's production symbols in the file. */
function compareFile(
  base: Side,
  head: Side,
  indexIds: string[],
  /** The file mode is known on both sides and equal. Only {@link SymbolGranularChange.neutralFile} reads it. */
  sameMode = false,
): FileSymbolChange {
  const reason = sideUsable(base) ?? sideUsable(head);
  if (reason) return { granularity: 'file', reason };
  /** Names the head revision imports and the base did not: a symbol naming one may now mean it. */
  let importedNames = new Set<string>();

  const baseHashes = base.present ? hashesById(base.result!) : new Map<string, string>();
  const headHashes = head.present ? hashesById(head.result!) : new Map<string, string>();
  let importsAdded = false;
  if (base.present && head.present) {
    if (base.result!.contentHashes!.residual !== head.result!.contentHashes!.residual) {
      return { granularity: 'file', reason: 'module-level-change' };
    }
    const shared = new Set([...baseHashes.keys()].filter(id => headHashes.has(id)));
    const sharedImports = sharedImportCounts(base.result!.contentHashes!.imports, head.result!.contentHashes!.imports);
    if (projectLayout(base.result!.contentHashes!.layout, shared, sharedImports)
        !== projectLayout(head.result!.contentHashes!.layout, shared, sharedImports)) {
      return { granularity: 'file', reason: 'module-level-change' };
    }
    const added = diffImports(head.result!.contentHashes!.imports, base.result!.contentHashes!.imports);
    const removed = diffImports(base.result!.contentHashes!.imports, head.result!.contentHashes!.imports);
    // A removed or rewritten import REBINDS a name the file's existing symbols may use — module-level
    // change. A bare side-effect import (binds nothing, runs code) is one too. Purely additive,
    // name-binding imports are not: nothing an existing symbol referred to changed meaning.
    if (removed.length > 0 || added.some(i => !i.binds)) {
      return { granularity: 'file', reason: 'module-level-change' };
    }
    importedNames = new Set(added.flatMap(i => i.names));
    importsAdded = added.length > 0;
  }
  if (indexIds.some(id => !baseHashes.has(id) && !headHashes.has(id))) {
    return { granularity: 'file', reason: 'index-mismatch' };
  }

  const changed = [...headHashes].filter(([id, h]) => baseHashes.has(id) && baseHashes.get(id) !== h).map(([id]) => id);
  const appeared = [...headHashes.keys()].filter(id => !baseHashes.has(id));
  const disappeared = [...baseHashes.keys()].filter(id => !headHashes.has(id));
  const moved = new Set([...changed, ...appeared, ...disappeared]);

  const names = new Set<string>();
  for (const side of [base, head]) {
    for (const n of side.result?.nodes ?? []) if (moved.has(n.id)) names.add(n.name);
  }
  // Module-level code that NAMES a changed symbol may bind it (`const h = get;`, a handler table)
  // and hand it to a sibling that never spells the name. The residual is unchanged here, so the
  // binding itself is invisible; keep the whole file rather than guess which sibling reaches it.
  // One pass over each text collecting its identifiers, intersected with the names of interest —
  // never a regex per (symbol, name) pair, which is quadratic on a file with many changed symbols.
  const wanted = new Set([...names, ...importedNames].filter(n => n.length > 0));
  const wantedProbes = nameProbes(wanted);
  if (base.present && head.present && wanted.size > 0) {
    // Module-level code that NAMES a changed symbol may bind it (`const h = get;`, a handler table)
    // and hand it to a sibling that never spells the name — and a module-level binding that names a
    // NEWLY IMPORTED name (`const handler = doThing;` above a new `import { doThing }`) now means
    // something else entirely, for every symbol that uses the binding. The names come from the walk,
    // so a comment mentioning the symbol is not evidence of a binding.
    const moduleNames = [
      ...(base.result!.contentHashes!.residualNames),
      ...(head.result!.contentHashes!.residualNames),
    ];
    if (moduleNames.some(name => wanted.has(name))) {
      return { granularity: 'file', reason: 'module-level-reference' };
    }
  }
  const referencing = new Set<string>();
  const dynamicDispatch = new Set<string>();
  const all = new Set([...baseHashes.keys(), ...headHashes.keys()]);
  const textsById = [spanTextsById(base), spanTextsById(head)];
  if (wanted.size > 0) {
    for (const id of all) {
      if (moved.has(id)) continue;
      const texts = textsById.flatMap(index => index.get(id) ?? []);
      if (texts.some(text => namesAppearIn(text, wanted, wantedProbes))) referencing.add(id);
    }
  }
  for (const side of [base, head]) {
    for (const c of side.result?.dynamicBoundary ?? []) {
      if (c.symbolId && all.has(c.symbolId) && !moved.has(c.symbolId)) dynamicDispatch.add(c.symbolId);
    }
  }
  // Proven-neutral symbols (change: add-behavior-neutral-change-verdict). The proof is the hash
  // rule alone: the span text differs and the normalized hash does not. A symbol seeded for another
  // reason (it names a changed symbol, or holds a dispatch site) is left out, so "neutral" always
  // means "not seeded".
  const provenNeutral: ProvenNeutralSymbol[] = [];
  let textDiffers = 0;
  if (base.present && head.present && base.content !== head.content) {
    const [baseTexts, headTexts] = textsById;
    for (const [id, hash] of headHashes) {
      if (moved.has(id) || baseHashes.get(id) !== hash) continue;
      const before = baseTexts.get(id) ?? [];
      const after = headTexts.get(id) ?? [];
      if (before.length === after.length && before.every((text, i) => text === after[i])) continue;
      textDiffers++;
      if (before.length === 0 || after.length === 0 || referencing.has(id) || dynamicDispatch.has(id)) continue;
      provenNeutral.push({ id, normalizedHash: hash, baseTextHash: hashSpan(before.join('\u0000')), headTextHash: hashSpan(after.join('\u0000')) });
    }
    provenNeutral.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  const neutralFile = base.present && head.present && base.content !== head.content && sameMode
    && moved.size === 0 && !importsAdded && provenNeutral.length === textDiffers;
  const sorted = (xs: Iterable<string>) => [...xs].sort();
  return {
    granularity: 'symbol',
    ...(importsAdded ? { importsAdded: true as const } : {}),
    ...(provenNeutral.length > 0 ? { provenNeutral } : {}),
    ...(neutralFile ? { neutralFile: true as const } : {}),
    changed: sorted(changed),
    appeared: sorted(appeared),
    disappeared: sorted(disappeared),
    referencing: sorted(referencing),
    dynamicDispatch: sorted([...dynamicDispatch].filter(id => !referencing.has(id))),
  };
}

/**
 * Compute the symbol-level changed-set for the code files a diff names. `baseRef` is resolved the
 * way `getChangedFiles` resolves it, and old content is read at the merge base it diffs from.
 * Never throws: any failure keeps the affected file file-granular.
 */
export async function computeSymbolChangedSet(input: {
  absDir: string;
  baseRef: string;
  diff: readonly DiffEntry[];
  callGraph: SerializedCallGraph;
  /** Overrides {@link MAX_SYMBOL_HASHED_FILES} (tests). */
  maxFiles?: number;
  /** Overrides {@link MAX_SYMBOL_HASHED_BYTES} (tests). */
  maxBytes?: number;
  /** Overrides {@link MAX_SYMBOL_HASHED_FILE_BYTES} (tests). */
  maxFileBytes?: number;
  /** Overrides {@link SYMBOL_HASHING_BUDGET_MS} (tests). */
  budgetMs?: number;
}): Promise<SymbolChangedSet> {
  const maxFiles = input.maxFiles ?? MAX_SYMBOL_HASHED_FILES;
  const byFile = new Map<string, FileSymbolChange>();
  const prefix = await getRepoPrefix(input.absDir);
  if (prefix === null) return { byFile, carried: [] };

  const indexByFile = new Map<string, FunctionNode[]>();
  for (const n of input.callGraph.nodes) {
    if (n.isExternal || n.isTest || isModuleCaller(n)) continue;
    (indexByFile.get(n.filePath) ?? indexByFile.set(n.filePath, []).get(n.filePath)!).push(n);
  }

  // Every changed file in a call-graph language, whether or not the index holds a symbol for it:
  // a file of constants seeds nothing, but a change in it must still stop the callers of this
  // changed-set from reporting "the code edits are formatting or comments only". Sorted for a
  // stable cap.
  // A path git printed C-quoted (control characters, a quote, a backslash) does not resolve to an
  // indexed file, and dropping it would let a consumer report a diff as unchanged over a file
  // nobody looked at. Disclose it instead, under a rendering-safe name.
  for (const entry of input.diff) {
    if (isQuotedPath(entry.path)) {
      byFile.set(sanitizePath(entry.path), { granularity: 'file', reason: 'not-assessed' });
    }
  }
  const work = input.diff
    .filter(entry => !isQuotedPath(entry.path))
    .map(entry => ({ entry, local: reframeRepoPath(entry.path, prefix) }))
    .filter((w): w is { entry: DiffEntry; local: string } =>
      w.local !== null
      // A test file holds no production symbol to seed, and calling it "kept whole" would promise
      // production symbols it does not have. `select_tests` selects changed test files by tier.
      && !isTestFile(w.local)
      && (indexByFile.has(w.local) || languageSupport(detectLanguage(w.local)).capabilities.includes('callGraph')))
    .sort((a, b) => (a.local < b.local ? -1 : a.local > b.local ? 1 : 0));
  if (work.length === 0) return { byFile, carried: [] };

  let commit: string;
  try {
    commit = await diffBaseCommit(input.absDir, await resolveBaseRef(input.absDir, input.baseRef));
  } catch {
    for (const w of work) byFile.set(w.local, { granularity: 'file', reason: 'unreadable' });
    return { byFile, carried: [] };
  }

  // Phase 1 — SIZE first, bytes second. Reading every revision of every file and only then
  // applying the budget would retain `files × 2 × SOURCE_SCAN_MAX_FILE_BYTES`, which is an OOM, not
  // a bound. Base sizes come from ONE `git ls-tree`; head sizes from a stat. The
  // budget is then spent in path order, so which files are hashed is a function of the two
  // revisions, never of timing.
  interface Planned { entry: DiffEntry; local: string; basePath: string; baseKey?: string; wantHead: boolean }
  const planned: Planned[] = [];
  for (const [i, { entry, local }] of work.entries()) {
    if (i >= maxFiles) { byFile.set(local, { granularity: 'file', reason: 'file-cap' }); continue; }
    const renamed = entry.status === 'renamed' && !!entry.oldPath && entry.oldPath !== entry.path;
    const oldRepoPath = renamed ? entry.oldPath! : entry.path;
    // A moved file's symbols carry NEW ids: every importer must be updated, and the index has never
    // seen them. Extract the base side under the path its ids were minted at, so the move reads as
    // disappeared + appeared (every symbol seeded, continuity reporting the carry) rather than as
    // an identical hash set — which would silently drop every symbol in the file.
    const basePath = renamed ? (reframeRepoPath(oldRepoPath, prefix) ?? oldRepoPath) : local;
    planned.push({
      entry, local, basePath,
      ...(entry.status === 'added' ? {} : { baseKey: `${commit}:${oldRepoPath}` }),
      wantHead: entry.status !== 'deleted',
    });
  }
  const basePaths = [...new Set(planned.flatMap(p => (p.baseKey ? [p.baseKey.slice(p.baseKey.indexOf(':') + 1)] : [])))];
  const baseModes = new Map<string, string>();
  const baseSizes = await baseBlobSizes(input.absDir, commit, basePaths, baseModes);
  const headSizes = new Map<string, number>();
  /** Working-tree regular files, and whether the owner may execute them (the bit git tracks). */
  const headExecutable = new Map<string, boolean>();
  await Promise.all(planned.filter(p => p.wantHead).map(async p => {
    try {
      const st = await lstat(safeJoin(input.absDir, p.local));
      if (st.isFile()) { headSizes.set(p.local, st.size); headExecutable.set(p.local, (st.mode & 0o100) !== 0); }
    } catch { /* missing or unreadable: the read below reports it */ }
  }));
  /** Both sides are regular files with the same executable bit. Unknown on either side: false. */
  const sameMode = (p: Planned): boolean => {
    const mode = p.baseKey === undefined ? undefined : baseModes.get(p.baseKey.slice(p.baseKey.indexOf(':') + 1));
    const exec = headExecutable.get(p.local);
    if ((mode !== '100644' && mode !== '100755') || exec === undefined) return false;
    // Windows has no executable bit to read, and git does not track one there.
    return process.platform === 'win32' || (mode === '100755') === exec;
  };

  interface Loaded { entry: DiffEntry; local: string; basePath: string; baseContent?: string; headContent?: string; failed?: boolean; sameMode: boolean }
  const selected: Planned[] = [];
  let budget = input.maxBytes ?? MAX_SYMBOL_HASHED_BYTES;
  for (const p of planned) {
    const baseBytes = p.baseKey ? baseSizes.get(p.baseKey.slice(p.baseKey.indexOf(':') + 1)) : 0;
    const headBytes = p.wantHead ? headSizes.get(p.local) : 0;
    // An unknown size is a missing blob or a non-regular working-tree entry; the read reports it.
    const bytes = (baseBytes ?? 0) + (headBytes ?? 0);
    const perFile = input.maxFileBytes ?? MAX_SYMBOL_HASHED_FILE_BYTES;
    if ((baseBytes ?? 0) > perFile || (headBytes ?? 0) > perFile) {
      byFile.set(p.local, { granularity: 'file', reason: 'file-too-large' });
      continue;
    }
    if (bytes > budget) {
      byFile.set(p.local, { granularity: 'file', reason: 'size-cap' });
      continue;
    }
    budget -= bytes;
    selected.push(p);
  }

  const deadline = Date.now() + (input.budgetMs ?? SYMBOL_HASHING_BUDGET_MS);
  const loaded: Loaded[] = [];
  const queue = [...selected];
  const readOne = async (p: Planned): Promise<Loaded> => {
    const [baseContent, headContent] = await Promise.all([
      p.baseKey === undefined ? undefined : readBase(input.absDir, p.baseKey),
      p.wantHead ? readHead(input.absDir, p.local) : undefined,
    ]);
    const failed = (p.baseKey !== undefined && baseContent === undefined)
      || (p.wantHead && headContent === undefined);
    return { entry: p.entry, local: p.local, basePath: p.basePath, baseContent, headContent, failed, sameMode: sameMode(p) };
  };
  const workers = Array.from({ length: Math.min(READ_CONCURRENCY, queue.length) }, async () => {
    for (;;) {
      const next = queue.shift();
      if (!next) return;
      // The budget covers the READS too: 200 blobs at a 10s per-read timeout would otherwise run
      // for minutes before the hashing loop's deadline was even created.
      if (Date.now() >= deadline) { byFile.set(next.local, { granularity: 'file', reason: 'time-cap' }); continue; }
      loaded.push(await readOne(next));
    }
  });
  await Promise.all(workers);
  loaded.sort((a, b) => (a.local < b.local ? -1 : a.local > b.local ? 1 : 0));

  // Phase 2 — extract and compare, in path order, until the byte budget is spent.
  const sides = new Map<string, { base: Side; head: Side }>();
  /** Every hashed head side: the clone census the continuity uniqueness guard needs. */
  const headSides: Side[] = [];
  for (const item of loaded) {
    const { local, basePath } = item;
    if (Date.now() >= deadline) { byFile.set(local, { granularity: 'file', reason: 'time-cap' }); continue; }
    if (item.failed) { byFile.set(local, { granularity: 'file', reason: 'unreadable' }); continue; }
    const language = detectLanguage(local);
    const load = async (content: string | undefined, path: string): Promise<Side> => {
      if (content === undefined) return { present: false, content: '' };
      let result: FileExtractResult | undefined;
      try {
        result = await extractFileWithContentHashes({ path, content, language });
      } catch {
        result = undefined;
      }
      return { present: true, content, result };
    };
    const base = await load(item.baseContent, basePath);
    const head = await load(item.headContent, local);
    const change = compareFile(base, head, (indexByFile.get(local) ?? []).map(n => n.id), item.sameMode);
    byFile.set(local, change);
    if (head.present) headSides.push(head);
    // Only a file that lost or gained a symbol can take part in a continuity pair (a move crosses
    // two files); retaining the rest would hold every changed file's contents and extract result
    // for nothing.
    if (change.granularity === 'symbol' && (change.disappeared.length > 0 || change.appeared.length > 0)) {
      sides.set(local, { base, head });
    }
  }

  return { baseRef: input.baseRef, byFile, carried: carriedSymbols(byFile, sides, headSides) };
}

/** One node per id: the last one, as the index keeps it (`allNodes.set` is last-write-wins). */
function lastPerId(nodes: readonly FunctionNode[]): FunctionNode[] {
  return [...new Map(nodes.map(n => [n.id, n])).values()];
}

/** Continuity over the symbol-granular files: which disappeared symbols reappeared elsewhere. */
function carriedSymbols(
  byFile: Map<string, FileSymbolChange>,
  sides: Map<string, { base: Side; head: Side }>,
  /** Every hashed head side, including the file-granular ones: a clone there still defeats a match. */
  headSides: readonly Side[],
): CarriedSymbol[] {
  // Nothing disappeared means nothing can be carried — skip the name-normalized body hashing of
  // every appeared symbol, which is the common case on an ordinary diff.
  const anyGone = [...sides.keys()].some(file => {
    const change = byFile.get(file);
    return change?.granularity === 'symbol' && change.disappeared.length > 0;
  });
  if (!anyGone) return [];

  const disappeared: DisappearedSymbol[] = [];
  const appeared: AppearedSymbol[] = [];
  const newNormBodyCount = new Map<string, number>();
  // The census counts EVERY symbol the head revision of every hashed file has, not just the
  // candidates: continuity refuses a match whose body also occurs elsewhere, and a clone in a
  // file-granular changed file would otherwise be invisible and the refusal would not fire.
  for (const side of headSides) {
    for (const n of lastPerId(side.result?.nodes ?? [])) {
      const norm = normalizedBodyHash(side.content.slice(n.startIndex, n.endIndex), n.name);
      newNormBodyCount.set(norm, (newNormBodyCount.get(norm) ?? 0) + 1);
    }
  }
  for (const [file, { base, head }] of sides) {
    const change = byFile.get(file) as SymbolGranularChange;
    const gone = new Set(change.disappeared);
    const fresh = new Set(change.appeared);
    for (const n of lastPerId(base.result?.nodes ?? [])) {
      if (!gone.has(n.id)) continue;
      disappeared.push({ nodeId: n.id, name: n.name, filePath: file, contentHash: hashSpan(base.content.slice(n.startIndex, n.endIndex)) });
    }
    for (const n of lastPerId(head.result?.nodes ?? [])) {
      if (!fresh.has(n.id)) continue;
      const spanText = head.content.slice(n.startIndex, n.endIndex);
      appeared.push({ id: n.id, name: n.name, filePath: file, contentHash: hashSpan(spanText), spanText, normBodyHash: normalizedBodyHash(spanText, n.name) });
    }
  }
  if (disappeared.length === 0 || appeared.length === 0) return [];
  return computeContinuity(disappeared, appeared, newNormBodyCount).pairs
    .map(p => ({ from: p.from.nodeId, to: p.to.id, reason: p.reason, basis: p.basis }));
}

/**
 * Narrow file-level seeds to the symbols the changed-set implicates. A seed in a file the set did
 * not cover, or covered at file granularity, is kept: narrowing only ever removes a seed on evidence.
 */
export function narrowSeedsToChangedSymbols(seeds: FunctionNode[], set: SymbolChangedSet): FunctionNode[] {
  const keep = new Map<string, Set<string>>();
  for (const [file, change] of set.byFile) {
    if (change.granularity !== 'symbol') continue;
    keep.set(file, new Set([...change.changed, ...change.appeared, ...change.disappeared,
      ...change.referencing, ...change.dynamicDispatch]));
  }
  return seeds.filter(seed => keep.get(seed.filePath)?.has(seed.id) ?? true);
}

/**
 * Record every seed file the changed-set did not cover as file-granular `not-assessed`, so the
 * receipt accounts for each file that contributed seeds. Returns a new set; the input is unchanged.
 */
export function coverSeedFiles(set: SymbolChangedSet, seeds: readonly FunctionNode[]): SymbolChangedSet {
  const byFile = new Map(set.byFile);
  for (const seed of seeds) {
    if (!byFile.has(seed.filePath)) byFile.set(seed.filePath, { granularity: 'file', reason: 'not-assessed' });
  }
  return { ...set, byFile };
}

/** The ids that genuinely changed in a symbol-granular file (for a "what changed" briefing). */
export function changedSymbolIds(change: SymbolGranularChange): Set<string> {
  return new Set([...change.changed, ...change.appeared, ...change.disappeared]);
}

/** Bounded, consumer-facing receipt of how precise the changed-set was. */
export interface ChangeGranularityReceipt {
  symbolExactFiles: number;
  fileGranularFiles: number;
  /** Symbol-exact files whose module level gained imports (see {@link SymbolGranularChange.importsAdded}). */
  importsAddedFiles: number;
  /** Symbols the hashes found changed, appeared, or disappeared — whatever the index knows. */
  changedSymbolsFound: number;
  /** Of those, the ones no indexed symbol matches: the index predates the edit. */
  changedSymbolsNotIndexed: number;
  /** How many file-granular files each reason accounts for (all of them, not the sample). */
  reasons: Partial<Record<FileGranularityReason, number>>;
  /** Which files stayed file-granular and why, bounded to {@link GRANULARITY_FALLBACK_SAMPLE}. */
  fallbacks: Array<{ file: string; reason: FileGranularityReason }>;
  fallbacksOmitted?: number;
  /**
   * Symbols proven behavior-neutral (change: add-behavior-neutral-change-verdict): their text
   * differs from the base and their normalized hash is equal, so only comments or layout changed.
   * `symbols` counts all of them, `files` the files in which every difference is of that kind, and
   * `sample` names at most {@link GRANULARITY_FALLBACK_SAMPLE} with the proof. A file kept whole adds
   * nothing here: it is in `fallbacks`, not assessed. None of these symbols is seeded.
   */
  provenNeutral: {
    symbols: number;
    files: number;
    sample: Array<{ symbol: string; file: string } & Omit<ProvenNeutralSymbol, 'id'>>;
    sampleOmitted?: number;
  };
}

export const GRANULARITY_FALLBACK_SAMPLE = 20;

export function granularityReceipt(
  set: SymbolChangedSet,
  /** Whether an id exists in the index. Absent → nothing is counted as not-indexed. */
  isIndexed?: (id: string) => boolean,
): ChangeGranularityReceipt {
  const fallbacks: ChangeGranularityReceipt['fallbacks'] = [];
  const reasons: ChangeGranularityReceipt['reasons'] = {};
  let symbolExactFiles = 0;
  let importsAddedFiles = 0;
  let changedSymbolsFound = 0;
  let changedSymbolsNotIndexed = 0;
  let neutralSymbols = 0;
  let neutralFiles = 0;
  const sample: ChangeGranularityReceipt['provenNeutral']['sample'] = [];
  for (const [file, change] of [...set.byFile].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (change.granularity === 'symbol') {
      symbolExactFiles++;
      if (change.importsAdded) importsAddedFiles++;
      if (change.neutralFile) neutralFiles++;
      for (const { id, ...proof } of change.provenNeutral ?? []) {
        neutralSymbols++;
        if (sample.length < GRANULARITY_FALLBACK_SAMPLE) sample.push({ symbol: printableName(id), file, ...proof });
      }
      for (const id of changedSymbolIds(change)) {
        changedSymbolsFound++;
        if (isIndexed && !isIndexed(id)) changedSymbolsNotIndexed++;
      }
      continue;
    }
    fallbacks.push({ file, reason: change.reason });
    reasons[change.reason] = (reasons[change.reason] ?? 0) + 1;
  }
  const shown = fallbacks.slice(0, GRANULARITY_FALLBACK_SAMPLE);
  return {
    symbolExactFiles,
    fileGranularFiles: fallbacks.length,
    importsAddedFiles,
    changedSymbolsFound,
    changedSymbolsNotIndexed,
    reasons,
    fallbacks: shown,
    ...(fallbacks.length > shown.length ? { fallbacksOmitted: fallbacks.length - shown.length } : {}),
    provenNeutral: {
      symbols: neutralSymbols,
      files: neutralFiles,
      sample,
      ...(neutralSymbols > sample.length ? { sampleOmitted: neutralSymbols - sample.length } : {}),
    },
  };
}

/** Longest symbol id printed. A string-named method can be as long as its file. */
const PRINTED_NAME_MAX = 200;

/** A symbol id made safe to serve: no terminal escape, control character or instruction text, bounded length. */
function printableName(id: string): string {
  const clean = emittedText(id.length > PRINTED_NAME_MAX * 4 ? id.slice(0, PRINTED_NAME_MAX * 4) : id);
  return clean.length > PRINTED_NAME_MAX ? `${clean.slice(0, PRINTED_NAME_MAX - 1)}…` : clean;
}

/** What a consumer may say about the proven-neutral part of a diff. */
export interface ProvenNeutralClaim {
  /** Every file the diff names is proven neutral: nothing else changed, and nothing was left unassessed. */
  whole: boolean;
  /** Counts only, so it is a stable identity for a once-per-session line. */
  subject: string;
  /** The full sentence, for a caveat: the counts, the rule, and a few names. */
  text: string;
}

/** Symbol names a claim's sentence spells out; the rest are in `changeGranularity.provenNeutral.sample`. */
const CLAIM_NAMES = 3;

/**
 * The proven-neutral claim, or `undefined` when no symbol is proven neutral (change:
 * add-behavior-neutral-change-verdict). "The diff is neutral" is said only when the caller gives
 * the number of files the diff names and EVERY one of them is a hashed file whose every difference
 * is comments or layout. A file kept whole, a file in no hashed language, a test file, a changed
 * symbol, an added import or a changed file mode each leave it at the partial claim.
 */
export function provenNeutralClaim(
  receipt: ChangeGranularityReceipt,
  /** How many files the diff names, of every kind. Absent: the whole-diff claim is never made. */
  changedFiles?: number,
): ProvenNeutralClaim | undefined {
  const { symbols, files, sample } = receipt.provenNeutral;
  if (symbols === 0) return undefined;
  const whole = changedFiles !== undefined && changedFiles > 0 && files === changedFiles
    && receipt.symbolExactFiles === files && receipt.fileGranularFiles === 0 && receipt.changedSymbolsFound === 0;
  const named = sample.slice(0, CLAIM_NAMES).map(s => s.symbol).join(', ');
  const names = `${named}${symbols > CLAIM_NAMES ? ` and ${symbols - CLAIM_NAMES} more` : ''}`;
  const rule = 'their text differs from the base and their normalized content hash is equal '
    + '(proof per symbol in changeGranularity.provenNeutral). Strings, docstrings, decorators and directive comments count as code.';
  if (whole) {
    return {
      whole,
      subject: `the diff is proven behavior-neutral: ${symbols} symbol(s) in ${files} file(s) differ only in comments or layout`,
      text: `The diff is proven behavior-neutral: all ${files} changed file(s) differ from the base only in comments or layout. `
        + `${symbols} symbol(s) (${names}) were not seeded: ${rule}`,
    };
  }
  const rest = receipt.changedSymbolsFound > 0 ? ` ${receipt.changedSymbolsFound} other symbol(s) changed in code, were added, or were removed.` : '';
  const keptWhole = receipt.fileGranularFiles > 0
    ? ` ${receipt.fileGranularFiles} changed file(s) were kept whole and are not assessed, not neutral.` : '';
  return {
    whole,
    subject: `${symbols} touched symbol(s) are proven behavior-neutral (comments or layout only)`,
    text: `${symbols} touched symbol(s) are proven behavior-neutral (comments or layout only) and were not seeded (${names}): ${rule}${rest}${keptWhole}`,
  };
}

/** What a consumer may say when nothing was seeded: one sentence, and a headline-length form. */
export interface NoChangeClaim {
  kind: 'unchanged' | 'not-indexed' | 'not-seeded' | 'not-assessed';
  /** The full sentence, for a caveat. */
  text: string;
  /** The same claim in headline length. Derived here so a headline cannot drift from the caveat. */
  headline: string;
}

/**
 * The claim a consumer may make when nothing was seeded, or `undefined` when it may make none.
 * "Nothing differs" is only ever true when every changed code file was hashed AND the hashes found
 * no changed symbol. A symbol that changed but is absent from the index is "not indexed", never
 * "unchanged" — that is the stale-index case, and it is the most common one.
 */
export function noChangeClaim(
  receipt: ChangeGranularityReceipt,
  /**
   * How many files the diff touched, when the caller knows. The receipt alone cannot tell an
   * EMPTY diff from one that touched only files the changed-set declines to assess — both leave
   * it at zero — and the "touched only files this changed-set does not assess" sentence
   * contradicted the caller's own "no changes" line and sent the agent looking for file kinds
   * that were not there.
   */
  changedFiles?: number,
): NoChangeClaim {
  if (changedFiles === 0) {
    return {
      kind: 'unchanged',
      headline: 'the diff touched no file',
      text: 'The diff touched no file at all, so there is nothing to assess.',
    };
  }
  if (receipt.changedSymbolsNotIndexed > 0) {
    return {
      kind: 'not-indexed',
      headline: `${receipt.changedSymbolsNotIndexed} symbol(s) differ but are not in the index — re-run analyze`,
      text: `${receipt.changedSymbolsNotIndexed} symbol(s) differ from the base and are absent from the index — it predates these edits, so nothing could be seeded. Re-run analyze_codebase. This is "not indexed", NOT "unchanged".`,
    };
  }
  if (receipt.changedSymbolsFound > 0) {
    return {
      kind: 'not-seeded',
      headline: `${receipt.changedSymbolsFound} symbol(s) differ but are out of scope here`,
      text: `${receipt.changedSymbolsFound} symbol(s) differ from the base, but none of them is in scope here — generated, vendored and declaration files are excluded from this conclusion. This is "out of scope", NOT "unchanged".`,
    };
  }
  if (receipt.symbolExactFiles === 0) {
    return {
      kind: 'not-assessed',
      headline: receipt.fileGranularFiles > 0
        ? `${receipt.fileGranularFiles} changed file(s) not assessed at symbol level`
        : 'no changed code file was hashed',
      text: receipt.fileGranularFiles > 0
        ? `No changed code file could be assessed at symbol level (${receipt.fileGranularFiles} file(s), see changeGranularity.fallbacks) — "not assessed", NOT "unchanged".`
        : 'No changed code file was hashed: the diff touched only files this changed-set does not assess (tests, generated or vendored code, or files in no indexed language) — "not assessed", NOT "unchanged".',
    };
  }
  return {
    kind: 'unchanged',
    headline: receipt.importsAddedFiles > 0
      ? 'no symbol\'s behavior differs (formatting, comments, or added imports nothing uses)'
      : 'no symbol differs from the base (formatting or comments only, or already reverted)',
    text: `No symbol's behavior differs from the base: in every changed code file that was hashed, the symbols are unchanged`
      + (receipt.importsAddedFiles > 0
        ? `. The edits are formatting or comments, imports that bind new names no existing symbol uses (${receipt.importsAddedFiles} file(s)), or changes already reverted in the working tree.`
        : ' — the edits are formatting or comments only, or were reverted in the working tree before this call.')
      + (receipt.fileGranularFiles > 0
        ? ` ${receipt.fileGranularFiles} other changed file(s) were not assessed at symbol level — "not assessed", not "unchanged".`
        : ''),
  };
}

/** One caveat line for a consumer, or undefined when every changed file was symbol-exact. */
/**
 * The phrase each of this module's caveats is built around. A renderer decides whether a caveat
 * qualifies the changed-set by asking {@link isChangedSetCaveat}, never by matching prose of its
 * own: three renderers carrying three regexes over wording defined here is a silent-drop waiting to
 * happen the next time a sentence is reworded. `changed-set-caveats` in the tests pins the pairing.
 */
export const CHANGED_SET_CAVEAT_MARKERS = [
  'stayed at FILE granularity',
  'bind new names',
  'did not themselves change',
  'renamed or moved with an unchanged body',
  'absent from the index',
  'none of them is in scope here',
  'not assessed at symbol level',
  'No changed code file could be assessed',
  'formatting or comments only',
  'No symbol\'s behavior differs',
  'No changed code file',
  'proven behavior-neutral',
] as const;

/** True when a caveat came from this module and qualifies WHAT the changed-set covered. */
export function isChangedSetCaveat(caveat: string): boolean {
  return CHANGED_SET_CAVEAT_MARKERS.some(marker => caveat.includes(marker));
}

/** Seeds kept for a reason other than their own change: the caller must not call them "changed". */
export function seededUnchangedCaveat(count: number): string | undefined {
  if (count === 0) return undefined;
  return `${count} of the analyzed symbols did not themselves change: they are seeded because they name a ` +
    'changed symbol, or hold a dynamic-dispatch site, in the same file.';
}

/** Renames and moves whose body is unchanged: their callers change even though their behavior does not. */
export function carriedCaveat(carried: readonly CarriedSymbol[]): string | undefined {
  if (carried.length === 0) return undefined;
  return `${carried.length} symbol(s) were renamed or moved with an unchanged body ` +
    `(e.g. ${carried[0].from} → ${carried[0].to}); their callers change even though their behavior does not. ` +
    'The pairing is matched within the diff\'s hashed files, so an identical body elsewhere in the repository ' +
    'could make a pair ambiguous.';
}

export function importsAddedCaveat(receipt: ChangeGranularityReceipt): string | undefined {
  if (receipt.importsAddedFiles === 0) return undefined;
  return `In ${receipt.importsAddedFiles} changed file(s) the only module-level change was imports that bind new names; ` +
    'the file\'s unchanged symbols were seeded only if they name one. The imported module\'s own load-time ' +
    'side effects are not attributed to them.';
}

export function granularityCaveat(receipt: ChangeGranularityReceipt): string | undefined {
  if (receipt.fileGranularFiles === 0) return undefined;
  const reasons = (Object.keys(receipt.reasons) as FileGranularityReason[]).sort()
    .map(r => `${r} (${receipt.reasons[r]}): ${FILE_GRANULARITY_REASONS[r]}`);
  return `${receipt.fileGranularFiles} changed file(s) stayed at FILE granularity: every production symbol the index holds ` +
    'for them counts as changed — for a file the index holds none for (a new or moved path, or one whose ' +
    'symbols this language\'s extraction does not index), that is none ' +
    `(see changeGranularity.fallbacks and changedSymbolsNotIndexed). Reasons: ${reasons.join('; ')}.`;
}
