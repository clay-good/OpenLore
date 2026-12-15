/**
 * What a diff does to the datastore, and the code that still depends on it
 * (change: add-datastore-access-graph).
 *
 * Three facts for one diff, all from the cached datastore access index plus a live re-read of the
 * files that changed since it was built:
 *
 *  1. the tables and columns each CHANGED FUNCTION reads or writes;
 *  2. the tables and columns the diff DROPS, RENAMES or NARROWS — in a raw SQL migration file, or
 *     as a field removed or narrowed in an ORM model (base revision against the working tree);
 *  3. for each such target, the access sites that still name it, their enclosing functions and
 *     the tests that reach them.
 *
 * The join is by declared name and is a LOWER BOUND. A target with no site reads "no reference
 * found in the index"; it never reads "unused". Sites this scan could not resolve (SQL text, a
 * dynamic name, a library outside the pattern table) and statements it could not read are counted
 * in `notAssessed` beside every answer.
 *
 * Read-only and offline: git for the base blobs, confined reads of the working tree, no database.
 */

import { stat } from 'node:fs/promises';
import { extname, isAbsolute, join } from 'node:path';
import { execFileGit } from '../../utils/git-exec.js';
import { gitPathArgs } from '../../utils/git-args.js';
import { readFileConfined } from '../../utils/path-confinement.js';
import { readBlobsAtRef, readBlobsPerFile } from '../../utils/git-blobs.js';
import { OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_DATASTORE_ACCESS, ARTIFACT_SCHEMA_INVENTORY, SOURCE_SCAN_MAX_FILE_BYTES } from '../../constants.js';
import { mapFilesBounded } from '../analyzer/bounded-file-scan.js';
import { parseSchemaSource, type SchemaTable } from '../analyzer/schema-extractor.js';
import { idAt, isP, lex, type LexResult, type Tok } from '../analyzer/datastore-tokens.js';
import {
  bindEntities,
  buildEntityLookup,
  CAP_REASONS,
  isDatastoreScannable,
  isPlainName,
  resolveRepositoryCalls,
  scanDatastoreSource,
  UNRESOLVABLE_REASONS,
  type DatastoreAccessClass,
  type DatastoreAccessIndex,
  type DatastoreEntity,
  type DatastoreSite,
  type FileScan,
  type RepoDecl,
  type UnresolvableReason,
} from '../analyzer/datastore-access.js';
import { isRollbackSqlPath, scanSqlMigration, type MigrationTargetKind } from './sql-migration-scan.js';
import type { ChangedFile } from '../../types/index.js';
import type { FunctionNode, SerializedCallGraph } from '../analyzer/call-graph-types.js';
import type { GovernanceFinding } from './mcp-handlers/enforcement-policy.js';

// ============================================================================
// OUTPUT SHAPES
// ============================================================================

/** One access site as an answer shows it. `columns: 'unknown'`: the site names no column. */
export interface DatastoreSiteFact {
  table: string;
  columns: string[] | 'unknown';
  access: DatastoreAccessClass;
  confidence: 'resolved' | 'partial';
  file: string;
  line: number;
  /** The indexed function that contains the line; absent for module-level code or an unindexed file. */
  function?: string;
}

export interface MigrationTargetFact {
  kind: MigrationTargetKind;
  table: string;
  column?: string;
  /** Where the diff does it: a SQL migration statement, or the model file the field left. */
  source: { via: 'sql-migration' | 'orm-model'; file: string; line?: number };
  /** `still used` only when a site names the target. Otherwise the two honest alternatives. */
  status: 'still used' | 'no reference found in the index' | 'not assessed';
  /** Sites that name the target, at most {@link MAX_LISTED}; `usedByTotal` is the whole count. */
  usedBy: DatastoreSiteFact[];
  usedByTotal: number;
  /** Column target only: sites on the table whose columns are not known. Not proof of a use. */
  tableLevelSites?: number;
  /** Unresolved sites that may touch the table, and SQL-shaped literals that contain its name. */
  notAssessed?: { sites: number; sqlLiteralsNamingIt: number; locations: Array<{ file: string; line: number; reason: string }> };
  /** Test files that reach the functions in `usedBy`, selected by function name. */
  tests?: { count: number; files: string[] };
  testsUnavailable?: string;
}

export interface DatastoreAccessFact {
  /** Changed functions and the tables each reads or writes. `symbol` is absent for a changed file the index does not hold yet. */
  functions?: Array<{ symbol?: string; file: string; sites: DatastoreSiteFact[]; sitesTotal: number }>;
  /** Models the diff edits, with the sites of each table. */
  models?: Array<{ table: string; file: string; sites: DatastoreSiteFact[]; sitesTotal: number; tests?: { count: number; files: string[] }; testsUnavailable?: string }>;
  /** Tables and columns the diff drops, renames or narrows. */
  targets?: MigrationTargetFact[];
  /** Migration files read. Rollback files and sections are counted, not read as targets. */
  migrations?: { files: number; statements: number; rollbackFiles: number; rollbackStatements: number };
}

export interface DatastoreNotAssessed {
  /** The whole check did not run; nothing about the datastore is known for this diff. */
  reason?: string;
  /** Sites with no resolved table, by reason. */
  sites?: { count: number; byReason: Record<string, number>; scope: 'changed-files' | 'repository'; locations: Array<{ file: string; line: number; reason: string }> };
  /** Migration statements the reader could not classify. */
  migrationStatements?: { count: number; locations: Array<{ file: string; line: number; reason: string }> };
  /** Migration calls in changed code (Alembic, TypeORM QueryRunner): recorded as sites, not read as targets. */
  migrationCalls?: { count: number; locations: Array<{ file: string; line: number }> };
  /** Files that use a data-access library outside the pattern table. */
  notScannedFiles?: { count: number; files: Array<{ file: string; library: string }> };
  /** Other gaps, each one sentence. */
  limits?: string[];
}

export interface DatastoreCheck {
  datastoreAccess?: DatastoreAccessFact;
  datastoreNotAssessed?: DatastoreNotAssessed;
}

// ============================================================================
// BOUNDS
// ============================================================================

const MAX_LISTED = 20;
const MAX_FUNCTIONS = 30;
const MAX_TARGETS = 40;
const MAX_CHANGED_FILES = 300;
/** Files changed since the index was built that are re-read for one answer. */
const MAX_REFRESHED_FILES = 400;
const MAX_TEST_FILES = 20;
/** The index artifact is repository content: it is read with a cap and validated. */
const MAX_INDEX_BYTES = 128 * 1024 * 1024;

const SCHEMA_EXT = new Set(['.prisma', '.ts', '.tsx', '.py', '.java']);
const posix = (p: string): string => p.split('\\').join('/');
const lower = (s: string | undefined): string => (s ?? '').toLowerCase();

// ============================================================================
// THE INDEX
// ============================================================================

const isRelPath = (p: unknown): p is string =>
  typeof p === 'string' && p.length > 0 && p.length < 4096 && !isAbsolute(p) && !p.split(/[\\/]/).includes('..');

/** Load and validate the cached index. Null when it is absent or not in the expected shape. */
export async function loadDatastoreIndex(absDir: string): Promise<{ index: DatastoreAccessIndex; builtAtMs: number } | null> {
  const rel = join(OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_DATASTORE_ACCESS);
  try {
    const raw = JSON.parse(await readFileConfined(absDir, rel, MAX_INDEX_BYTES)) as Partial<DatastoreAccessIndex>;
    if (raw.version !== 1 || !Array.isArray(raw.entities) || !Array.isArray(raw.sites)) return null;
    const name = (v: unknown): v is string => typeof v === 'string' && isPlainName(v);
    const line = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
    const index: DatastoreAccessIndex = { version: 1, entities: [], sites: [], notScanned: [], capped: [], repositories: [] };
    for (const e of raw.entities) {
      if (!e || !name(e.name) || !isRelPath(e.file) || typeof e.orm !== 'string') continue;
      index.entities.push({
        orm: e.orm, name: e.name, file: posix(e.file), line: line(e.line) ? e.line : 1,
        ...(name(e.ident) ? { ident: e.ident } : {}),
        ...(name(e.dbName) ? { dbName: e.dbName } : {}),
        fields: (Array.isArray(e.fields) ? e.fields : []).filter(f => f && name(f.name)).map(f => ({ name: f.name, ...(name(f.dbName) ? { dbName: f.dbName } : {}) })),
      });
    }
    for (const s of raw.sites) {
      if (!s || !isRelPath(s.file) || !line(s.line)) continue;
      const confidence = s.confidence === 'resolved' || s.confidence === 'partial' ? s.confidence : 'unresolvable';
      if (confidence !== 'unresolvable' && (!name(s.table) || (s.access !== 'read' && s.access !== 'write' && s.access !== 'ddl'))) continue;
      index.sites.push({
        file: posix(s.file), line: s.line, confidence,
        ...(name(s.table) ? { table: s.table } : {}),
        ...(s.access === 'read' || s.access === 'write' || s.access === 'ddl' ? { access: s.access } : {}),
        ...(Array.isArray(s.columns) ? { columns: s.columns.filter(name) } : {}),
        ...(typeof s.orm === 'string' ? { orm: s.orm } : {}),
        ...(typeof s.reason === 'string' && Object.hasOwn(UNRESOLVABLE_REASONS, s.reason) ? { reason: s.reason } : {}),
        ...(s.op === 'drop' || s.op === 'rename' || s.op === 'alter' || s.op === 'add' || s.op === 'create' ? { op: s.op } : {}),
        ...(name(s.ident) ? { ident: s.ident } : {}),
        ...(Array.isArray(s.words) ? { words: s.words.filter((w): w is string => typeof w === 'string' && w.length <= 128).slice(0, 128) } : {}),
      });
    }
    for (const f of Array.isArray(raw.notScanned) ? raw.notScanned : []) {
      if (f && isRelPath(f.file) && typeof f.library === 'string' && f.library.length <= 64) index.notScanned.push({ file: posix(f.file), library: f.library });
    }
    for (const f of Array.isArray(raw.capped) ? raw.capped : []) {
      if (f && isRelPath(f.file) && CAP_REASONS.has(f.reason)) index.capped.push({ file: posix(f.file), reason: f.reason });
    }
    for (const r of Array.isArray(raw.repositories) ? raw.repositories : []) {
      if (r && name(r.type) && name(r.ident) && isRelPath(r.file)) index.repositories.push({ type: r.type, ident: r.ident, file: posix(r.file) });
    }
    const { mtimeMs } = await stat(join(absDir, rel));
    return { index, builtAtMs: mtimeMs };
  } catch {
    return null;
  }
}

/** The models of an index that has no datastore access artifact, bound from the files its schema inventory names. */
async function modelsOnlyIndex(absDir: string): Promise<DatastoreAccessIndex> {
  const index: DatastoreAccessIndex = { version: 1, entities: [], sites: [], notScanned: [], capped: [], repositories: [] };
  try {
    const raw = JSON.parse(await readFileConfined(absDir, join(OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_SCHEMA_INVENTORY), MAX_INDEX_BYTES)) as unknown;
    const files = [...new Set((Array.isArray(raw) ? raw : []).map(t => (t as { file?: unknown } | null)?.file).filter(isRelPath).map(posix))].sort().slice(0, MAX_CHANGED_FILES);
    for (const file of files) {
      try {
        index.entities.push(...bindEntities(await readFileConfined(absDir, file, SOURCE_SCAN_MAX_FILE_BYTES), extname(file).toLowerCase(), file));
      } catch { /* unreadable model file: its models are not bound */ }
    }
  } catch { /* no schema inventory either: no model is known */ }
  return index;
}

/**
 * Is verify_change's migration-target check incomplete for this diff? Only when the diff names a
 * target, or holds a migration this reader could not read. An unresolved site in a changed
 * function is a gap in `datastoreAccess`, not in the check for targets that are still used.
 */
export function migrationCheckIncomplete(access: DatastoreAccessFact | undefined, open: DatastoreNotAssessed | undefined): boolean {
  if (!open) return false;
  return (access?.targets?.length ?? 0) > 0 || open.reason !== undefined || open.migrationStatements !== undefined || open.migrationCalls !== undefined;
}

// ============================================================================
// TARGETS THE DIFF NAMES
// ============================================================================

interface Target {
  kind: MigrationTargetKind;
  table: string;
  column?: string;
  via: 'sql-migration' | 'orm-model';
  file: string;
  line?: number;
  /** For an ORM target: the ORM and the model's code identifier, so the join stays on that model. */
  orm?: string;
  ident?: string;
}

const targetKey = (t: { kind: string; table: string; column?: string }): string => `${t.kind}\0${lower(t.table)}\0${lower(t.column)}`;

/** Where a declaration of each entity may start, by the name it is written with. Found in one pass over the file. */
function declarationStarts({ toks }: LexResult): Map<string, number[]> {
  const starts = new Map<string, number[]>();
  for (let k = 0; k + 1 < toks.length; k++) {
    const word = idAt(toks, k);
    const name = word === 'model' || word === 'class' ? idAt(toks, k + 1) : isP(toks, k, '(') && toks[k + 1].k === 'str' ? toks[k + 1].t : undefined;
    if (name === undefined) continue;
    const list = starts.get(name);
    if (list) list.push(k); else starts.set(name, [k]);
  }
  return starts;
}

/** The tokens of one entity's declaration body, or of the whole file when it cannot be located. */
function bodyTokens({ toks, match }: LexResult, starts: ReadonlyMap<string, number[]>, e: DatastoreEntity): readonly Tok[] {
  for (const k of starts.get((e.orm === 'prisma' || e.orm === 'drizzle' ? e.name : e.ident) ?? '') ?? []) {
    let open = -1;
    if (e.orm === 'prisma' && idAt(toks, k) === 'model' && idAt(toks, k + 1) === e.name) open = k + 2;
    else if ((e.orm === 'typeorm' || e.orm === 'jpa') && idAt(toks, k) === 'class' && idAt(toks, k + 1) === e.ident) {
      open = k + 2;
      while (open < toks.length && open < k + 80 && !isP(toks, open, '{')) open++;
    } else if (e.orm === 'drizzle' && isP(toks, k, '(') && toks[k + 1]?.k === 'str' && toks[k + 1].t === e.name && isP(toks, k + 2, ',')) open = k + 3;
    else if (e.orm === 'sqlalchemy' && idAt(toks, k) === 'class' && idAt(toks, k + 1) === e.ident) {
      let end = k + 2;
      while (end < toks.length && !(toks[end].line !== toks[end - 1].line && toks[end].col <= toks[k].col)) end++;
      return toks.slice(k + 2, end);
    }
    if (open >= 0 && isP(toks, open, '{') && match[open] > open) return toks.slice(open, match[open]);
  }
  return toks;
}

/**
 * Fields and models a schema source lost or narrowed between `base` and `head`.
 *
 * A model is matched across the two revisions by its CODE identifier, so renaming only the
 * database table of a model is not a dropped model. A removal is reported only when the name is
 * also gone from the model's body as a token: the inventory's parser is line-oriented, and a
 * reformatted declaration must not read as a dropped column.
 */
export function modelTargets(base: string, head: string | undefined, file: string, movedTo: (e: DatastoreEntity) => boolean): { targets: Target[]; notProven: number } {
  const ext = extname(file).toLowerCase();
  const out: Target[] = [];
  let notProven = 0;
  let beforeTables: SchemaTable[];
  let afterTables: SchemaTable[];
  try {
    beforeTables = parseSchemaSource(base, ext, file, { keepAuditFields: true });
    afterTables = head === undefined ? [] : parseSchemaSource(head, ext, file, { keepAuditFields: true });
  } catch {
    return { targets: out, notProven: 1 };
  }
  if (beforeTables.length === 0) return { targets: out, notProven };
  const before = bindEntities(base, ext, file);
  const after = head === undefined ? [] : bindEntities(head, ext, file);
  // The head revision is read once, not once per model.
  const headTokens = head === undefined ? undefined : lex(head, ext === '.py' ? 'py' : ext === '.java' ? 'java' : ext === '.prisma' ? 'prisma' : 'js');
  const starts = headTokens ? declarationStarts(headTokens) : new Map<string, number[]>();
  const identifiers = (toks: readonly Tok[]): Set<string> => new Set(toks.filter(t => t.k === 'id').map(t => t.t));
  const headIdentifiers = identifiers(headTokens?.toks ?? []);
  const keyOf = (e: { orm: string }, name: string | undefined): string => `${e.orm}\0${name ?? ''}`;
  const firstBy = <T>(items: readonly T[], key: (item: T) => string): Map<string, T> => {
    const map = new Map<string, T>();
    for (const item of items) if (!map.has(key(item))) map.set(key(item), item);
    return map;
  };
  const afterByIdent = firstBy(after, e => keyOf(e, e.ident));
  const beforeTable = firstBy(beforeTables, t => keyOf(t, t.name));
  const afterTable = firstBy(afterTables, t => keyOf(t, t.name));
  for (const b of before) {
    if (!b.ident) continue;
    const common = { via: 'orm-model' as const, file, orm: b.orm, ident: b.ident };
    const a = afterByIdent.get(keyOf(b, b.ident));
    if (!a) {
      if (movedTo(b)) continue;
      if (headIdentifiers.has(b.orm === 'prisma' ? b.name : b.ident)) { notProven++; continue; }
      out.push({ kind: 'dropped', table: b.name, ...common });
      continue;
    }
    const bt = beforeTable.get(keyOf(b, b.name));
    const fieldsNow = firstBy(afterTable.get(keyOf(a, a.name))?.fields ?? [], f => f.name);
    let body: Set<string> | undefined;
    for (const f of bt?.fields ?? []) {
      if (!isPlainName(f.name)) continue;
      const now = fieldsNow.get(f.name);
      const where = { table: a.name, column: f.name, line: a.line, ...common };
      if (!now) {
        body ??= identifiers(bodyTokens(headTokens!, starts, a));
        if (body.has(f.name)) { notProven++; continue; }
        out.push({ kind: 'dropped', ...where });
      } else if (now.type.split(' ').join('') !== f.type.split(' ').join('')) out.push({ kind: 'type-changed', ...where });
      else if (f.nullable && !now.nullable) out.push({ kind: 'narrowed', ...where });
    }
  }
  return { targets: out, notProven };
}

// ============================================================================
// THE JOIN
// ============================================================================

interface View {
  entities: DatastoreEntity[];
  sites: DatastoreSite[];
  notScanned: Array<{ file: string; library: string }>;
}

/** Innermost indexed function containing `line` of `file`. */
function enclosingFinder(cg: SerializedCallGraph): (file: string, line: number) => FunctionNode | undefined {
  const byFile = new Map<string, FunctionNode[]>();
  for (const n of cg.nodes) {
    if (n.isExternal || n.isModule || n.startLine === undefined || n.endLine === undefined) continue;
    const list = byFile.get(n.filePath);
    if (list) list.push(n); else byFile.set(n.filePath, [n]);
  }
  return (file, line) => {
    let best: FunctionNode | undefined;
    for (const n of byFile.get(file) ?? []) {
      if (line < n.startLine! || line > n.endLine!) continue;
      if (!best || n.endLine! - n.startLine! < best.endLine! - best.startLine!) best = n;
    }
    return best;
  };
}

const symbolOf = (n: FunctionNode): string => (n.className ? `${n.className}.${n.name}` : n.name);

function fact(site: DatastoreSite, fn: FunctionNode | undefined): DatastoreSiteFact {
  return {
    table: site.table!, columns: site.columns ?? 'unknown', access: site.access!,
    confidence: site.confidence === 'resolved' ? 'resolved' : 'partial',
    file: site.file, line: site.line,
    ...(fn ? { function: symbolOf(fn) } : {}),
  };
}

/**
 * The names a target may carry: at a resolved site (the model's table name and field name), and in
 * SQL text (those plus the database names the model declares).
 */
function namesFor(target: Target, entities: readonly DatastoreEntity[]): { tables: Set<string>; columns: Set<string>; tableWords: Set<string>; columnWords: Set<string> } {
  const tables = new Set<string>();
  const columns = new Set<string>();
  const tableWords = new Set<string>([lower(target.table)]);
  const col = lower(target.column);
  const columnWords = new Set<string>(col ? [col] : []);
  if (col) columns.add(col);
  for (const e of entities) {
    const same = target.via === 'orm-model'
      ? e.orm === target.orm && e.ident === target.ident
      : lower(e.name) === lower(target.table) || lower(e.dbName) === lower(target.table);
    if (!same) continue;
    tables.add(e.name);
    tableWords.add(lower(e.name));
    if (e.dbName) tableWords.add(lower(e.dbName));
    for (const f of e.fields) {
      if (!col || (lower(f.name) !== col && lower(f.dbName) !== col)) continue;
      columns.add(lower(f.name));
      columnWords.add(lower(f.name));
      if (f.dbName) columnWords.add(lower(f.dbName));
    }
  }
  // A model the index no longer holds (dropped before it was built) is still joined by its own name.
  if (target.via === 'orm-model') tables.add(target.table);
  return { tables, columns, tableWords, columnWords };
}

async function testsFor(absDir: string, functions: readonly string[]): Promise<{ tests?: { count: number; files: string[] }; testsUnavailable?: string }> {
  const names = [...new Set(functions)].slice(0, 100);
  if (names.length === 0) return {};
  try {
    const { handleSelectTests } = await import('./mcp-handlers/test-impact.js');
    const sel = await handleSelectTests({ directory: absDir, changedSymbols: names }) as { selectedTests?: Array<{ file: string }>; error?: string };
    if (sel.error) return { testsUnavailable: sel.error };
    const files = [...new Set((sel.selectedTests ?? []).map(t => t.file))].sort();
    return { tests: { count: files.length, files: files.slice(0, MAX_TEST_FILES) } };
  } catch (err) {
    return { testsUnavailable: err instanceof Error ? err.message : String(err) };
  }
}

/** Join one target to the sites that name it. */
async function joinTarget(
  absDir: string,
  target: Target,
  view: View,
  enclosing: (file: string, line: number) => FunctionNode | undefined,
  emitted: (text: string) => string,
): Promise<MigrationTargetFact> {
  const names = namesFor(target, view.entities);
  const usedBy: DatastoreSite[] = [];
  let tableLevel = 0;
  const open: Array<{ file: string; line: number; reason: string }> = [];
  let openSites = 0;
  let sqlNaming = 0;
  for (const s of view.sites) {
    if (s.access === 'ddl') continue; // a migration's own statement is not a use
    if (s.confidence === 'unresolvable') {
      const sqlText = s.reason === 'raw-sql' || s.reason === 'dynamic-sql';
      // A SQL-shaped literal is tied to the target only by the words it contains: a text fact.
      const namesIt = sqlText && s.words !== undefined && s.words.some(w => names.tableWords.has(w)) && (!target.column || s.words.some(w => names.columnWords.has(w)));
      const onTable = s.table !== undefined && names.tables.has(s.table);
      // A site with no proven table may touch any table, so it stays open for every target. The one
      // exception is a static SQL literal whose complete word list does not hold the name.
      if (!namesIt && !onTable && (s.table !== undefined || (s.reason === 'raw-sql' && s.words !== undefined))) continue;
      if (namesIt) sqlNaming++; else openSites++;
      if (open.length < MAX_LISTED && (namesIt || onTable)) open.push({ file: emitted(s.file), line: s.line, reason: namesIt ? 'a SQL-shaped string literal contains this name; SQL is not parsed' : UNRESOLVABLE_REASONS[s.reason as UnresolvableReason] ?? 'not resolved' });
      continue;
    }
    if (s.table === undefined || !names.tables.has(s.table)) continue;
    if (!target.column) { usedBy.push(s); continue; }
    if (s.columns?.some(c => names.columns.has(lower(c)))) usedBy.push(s);
    else if (s.confidence === 'partial') tableLevel++;
  }
  usedBy.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  const facts = usedBy.map(s => fact(s, enclosing(s.file, s.line)));
  const tests = facts.length > 0 ? await testsFor(absDir, facts.map(f => f.function).filter((f): f is string => f !== undefined).map(f => f.slice(f.lastIndexOf('.') + 1))) : {};
  const unassessed = tableLevel + openSites + sqlNaming;
  return {
    kind: target.kind, table: target.table,
    ...(target.column ? { column: target.column } : {}),
    source: { via: target.via, file: emitted(target.file), ...(target.line ? { line: target.line } : {}) },
    status: facts.length > 0 ? 'still used' : unassessed > 0 ? 'not assessed' : 'no reference found in the index',
    usedBy: facts.slice(0, MAX_LISTED).map(f => ({ ...f, file: emitted(f.file) })),
    usedByTotal: facts.length,
    ...(target.column && tableLevel > 0 ? { tableLevelSites: tableLevel } : {}),
    ...(openSites + sqlNaming > 0 ? { notAssessed: { sites: openSites, sqlLiteralsNamingIt: sqlNaming, locations: open } } : {}),
    ...tests,
  };
}

// ============================================================================
// THE CHECK
// ============================================================================

const describeTarget = (t: { kind: string; table: string; column?: string }): string => {
  const verb = t.kind === 'dropped' ? 'DROP' : t.kind === 'renamed' ? 'RENAME' : t.kind === 'narrowed' ? 'NARROW' : 'CHANGE TYPE OF';
  return `${verb} ${t.column ? 'COLUMN' : 'TABLE'} \`${t.table}${t.column ? `.${t.column}` : ''}\``;
};

/**
 * One advisory finding per target that still has an access site. A target with no site yields no
 * finding: its silence is the `status` on the fact, never a claim that nothing uses it.
 */
export function migrationTargetFindings(targets: readonly MigrationTargetFact[] | undefined): GovernanceFinding[] {
  const out: GovernanceFinding[] = [];
  for (const t of targets ?? []) {
    if (t.usedByTotal === 0 || t.usedBy.length === 0) continue;
    const first = t.usedBy[0];
    const where = `${first.function ? `\`${first.function}\` ` : ''}(\`${first.file}:${first.line}\`)`;
    const verb = first.access === 'write' ? 'written' : 'read';
    const tests = t.tests ? `; ${t.tests.count} reaching test file${t.tests.count === 1 ? '' : 's'}${t.tests.count ? `: ${t.tests.files.slice(0, 3).join(', ')}${t.tests.count > 3 ? ', …' : ''}` : ''}` : '; reaching tests not computed';
    out.push({
      code: 'migration-target-still-used',
      severity: 'warning',
      source: 'datastore-access',
      subject: `${t.table}${t.column ? `.${t.column}` : ''}`,
      message: `${describeTarget(t)}: still ${verb} by ${where}${t.usedByTotal > 1 ? ` and ${t.usedByTotal - 1} more` : ''}${tests}.`,
      discriminator: t.kind,
      location: { path: t.source.file, ...(t.source.line ? { line: t.source.line } : {}) },
    });
  }
  return out;
}

/** Files (relative to `absDir`) modified after `sinceMs`, among `candidates`. Unreadable ones are skipped. */
async function modifiedSince(absDir: string, candidates: readonly string[], sinceMs: number): Promise<string[]> {
  const flags = await mapFilesBounded(candidates, async (rel): Promise<boolean> => {
    try {
      return (await stat(join(absDir, rel))).mtimeMs > sinceMs;
    } catch {
      return false;
    }
  });
  return candidates.filter((_, i) => flags[i]);
}

/**
 * Compute the datastore facts of one diff.
 *
 * @param entries       the diff, repository-relative paths
 * @param changedSeeds  the functions the diff changed (blast_radius's narrowed seeds)
 */
export async function checkDatastoreChange(
  absDir: string,
  baseRef: string,
  entries: ReadonlyArray<Pick<ChangedFile, 'path' | 'status' | 'oldPath'>>,
  cg: SerializedCallGraph,
  changedSeeds: ReadonlyArray<Pick<FunctionNode, 'id'>>,
): Promise<DatastoreCheck> {
  const { getRepoPrefix } = await import('../drift/git-diff.js');
  const prefix = (await getRepoPrefix(absDir)) ?? '';
  // A new migration is usually not added to git yet, and the diff does not list a file git does
  // not track: those files are part of the change too.
  let untrackedFailed = false;
  const untracked = await execFileGit('git', gitPathArgs('ls-files', '-z', '--others', '--exclude-standard'), { cwd: absDir })
    .then(r => String(r.stdout).split('\0').filter(Boolean).map(rel => ({ path: prefix + rel, status: 'added' as const, oldPath: undefined })))
    .catch(() => { untrackedFailed = true; return []; });
  const listed = new Set(entries.map(e => e.path));
  const inRoot = [...entries, ...untracked.filter(u => !listed.has(u.path))]
    .filter(e => e.path.startsWith(prefix)).map(e => ({ ...e, rel: posix(e.path.slice(prefix.length)), ext: extname(e.path).toLowerCase() }));
  const relevant = inRoot.filter(e => e.ext === '.sql' || SCHEMA_EXT.has(e.ext) || isDatastoreScannable(e.rel));
  if (relevant.length === 0) return {};

  // An index built before these facts existed has no site list. The changed files are still read
  // live against the models the schema inventory names; only the repository-wide join is lost.
  const loaded = await loadDatastoreIndex(absDir);
  const { index, builtAtMs } = loaded ?? { index: await modelsOnlyIndex(absDir), builtAtMs: 0 };
  const { emittedText } = await import('./generated-file-guard.js');
  const limits: string[] = [];
  if (untrackedFailed) limits.push('Files not yet added to git could not be listed, so a new migration among them was not read.');
  if (relevant.length > MAX_CHANGED_FILES) limits.push(`Datastore facts cover the first ${MAX_CHANGED_FILES} of ${relevant.length} changed files.`);
  const changed = relevant.slice(0, MAX_CHANGED_FILES);
  /** Files that are not there to read (removed since the diff was taken): not a gap, just gone. */
  const missing = new Set<string>();
  const read = async (rel: string): Promise<string | undefined> => {
    try {
      return await readFileConfined(absDir, rel, SOURCE_SCAN_MAX_FILE_BYTES);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') missing.add(rel);
      return undefined;
    }
  };

  // ── Base side: read at the merge-base, as the diff is taken from it ──
  let baseCommit = baseRef;
  try {
    // A ref that starts with `-` would be read as an option: it is never passed to git.
    if (!baseRef.startsWith('-')) baseCommit = String((await execFileGit('git', ['merge-base', baseRef, 'HEAD'], { cwd: absDir })).stdout).trim() || baseRef;
  } catch { /* shallow clone or unrelated histories: the ref itself is the base */ }
  const changedRel = new Set(changed.map(e => e.rel));
  // The old path of a renamed file holds nothing now: what the index says about it is dropped.
  const gone = new Set(changed.flatMap(e => (e.status === 'deleted' ? [e.rel] : e.oldPath?.startsWith(prefix) ? [posix(e.oldPath.slice(prefix.length))] : [])));
  const headText = new Map<string, string | undefined>();
  for (const e of changed) headText.set(e.rel, e.status === 'deleted' ? undefined : await read(e.rel));
  const headEntities: DatastoreEntity[] = [];
  /** Changed model files past a limit of the reader, at either revision. */
  const cappedModels = new Set<string>();
  for (const e of changed) {
    const head = headText.get(e.rel);
    if (SCHEMA_EXT.has(e.ext) && head !== undefined) headEntities.push(...bindEntities(head, e.ext, e.rel, () => cappedModels.add(e.rel)));
  }
  // The base side is read only for a migration and for a file that holds, or held, a model.
  const modelFiles = new Set([...index.entities, ...headEntities].map(e => e.file));
  const needBase = changed.filter(e => e.status !== 'added' && (e.ext === '.sql' || (SCHEMA_EXT.has(e.ext) && (modelFiles.has(e.rel) || (e.oldPath !== undefined && modelFiles.has(posix(e.oldPath.slice(prefix.length))))))));
  const basePaths = needBase.map(e => e.oldPath ?? e.path);
  const blobs = basePaths.length === 0 || baseCommit.startsWith('-')
    ? new Map<string, string>()
    : await readBlobsAtRef(absDir, baseCommit, basePaths).catch(() => readBlobsPerFile(absDir, baseCommit, basePaths));
  const baseOf = (e: { path: string; oldPath?: string }): string | undefined => {
    const text = blobs.get(e.oldPath ?? e.path);
    return text !== undefined && text.length <= SOURCE_SCAN_MAX_FILE_BYTES ? text : undefined;
  };

  // ── Entities: the index's, with changed model files re-read (head) and their base fields kept ──
  const entities: DatastoreEntity[] = index.entities.filter(e => !changedRel.has(e.file) && !gone.has(e.file));
  const baseEntities: DatastoreEntity[] = [];
  for (const e of needBase) {
    const base = SCHEMA_EXT.has(e.ext) ? baseOf(e) : undefined;
    if (base !== undefined) baseEntities.push(...bindEntities(base, e.ext, e.rel, () => cappedModels.add(e.rel)));
  }
  if (cappedModels.size > 0) limits.push(`${cappedModels.size} changed model file${cappedModels.size === 1 ? ' is' : 's are'} past a limit of this reader, so some models or fields were not compared (${[...cappedModels].sort().slice(0, 5).map(emittedText).join(', ')}).`);
  // A site in code that was not updated yet still names a removed model or field: resolve against both.
  // A model is the same model across the two revisions when its code identifier is.
  const sameModel = (a: DatastoreEntity, b: DatastoreEntity): boolean => a.orm === b.orm && a.file === b.file && a.ident !== undefined && a.ident === b.ident;
  /** Index sites of unchanged files name a model's table as the index knew it: the base name. */
  const renamed = new Map<string, string>();
  const merged = [...entities, ...headEntities.map(h => {
    const b = baseEntities.find(x => sameModel(x, h));
    if (b && b.name !== h.name) renamed.set(b.name, h.name);
    return b ? { ...h, fields: [...h.fields, ...b.fields.filter(f => !h.fields.some(x => x.name === f.name))] } : h;
  }), ...baseEntities.filter(b => !headEntities.some(h => sameModel(h, b)))];
  const lookup = buildEntityLookup(merged);

  // ── Targets ──
  const targets: Target[] = [];
  const statements: Array<{ file: string; line: number; reason: string }> = [];
  const migrations = { files: 0, statements: 0, rollbackFiles: 0, rollbackStatements: 0 };
  let notProven = 0;
  for (const e of changed) {
    if (e.ext === '.sql') {
      if (e.status === 'deleted') continue;
      if (isRollbackSqlPath(e.rel)) { migrations.rollbackFiles++; continue; }
      const head = headText.get(e.rel);
      if (head === undefined) { if (!missing.has(e.rel)) statements.push({ file: e.rel, line: 1, reason: 'the file could not be read (too large or unreadable)' }); continue; }
      const scan = scanSqlMigration(head);
      const base = baseOf(e);
      const known = new Set(base === undefined ? [] : scanSqlMigration(base).targets.map(targetKey));
      migrations.files++;
      migrations.statements += scan.statements;
      migrations.rollbackStatements += scan.rollbackStatements;
      // A statement the base revision already held is not something this diff does.
      for (const t of scan.targets) if (!known.has(targetKey(t))) targets.push({ ...t, via: 'sql-migration', file: e.rel });
      for (const s of scan.notAssessed) statements.push({ file: e.rel, line: s.line, reason: s.reason });
      if (scan.truncated) statements.push({ file: e.rel, line: 1, reason: 'the statement cap was reached; the rest of the file was not read' });
    } else if (SCHEMA_EXT.has(e.ext) && e.status !== 'added') {
      const base = baseOf(e);
      if (base === undefined) continue;
      const moved = (m: DatastoreEntity): boolean => [...entities, ...headEntities].some(x => x.orm === m.orm && x.ident === m.ident && x.file !== e.rel);
      const res = modelTargets(base, headText.get(e.rel), e.rel, moved);
      targets.push(...res.targets);
      notProven += res.notProven;
    }
  }
  if (notProven > 0) limits.push(`${notProven} model field${notProven === 1 ? '' : 's'} or model${notProven === 1 ? '' : 's'} left the parsed schema but ${notProven === 1 ? 'is' : 'are'} still named in the file, so no removal is reported for ${notProven === 1 ? 'it' : 'them'}.`);
  // One target per kind, table and column: a model edit and its migration name the same thing.
  const seen = new Set<string>();
  let unique = targets.filter(t => { const k = targetKey(t); if (seen.has(k)) return false; seen.add(k); return true; });
  if (unique.length > MAX_TARGETS) {
    limits.push(`Only the first ${MAX_TARGETS} of ${unique.length} dropped or narrowed tables and columns were joined to their access sites.`);
    unique = unique.slice(0, MAX_TARGETS);
  }

  // ── Sites: the index, refreshed for every file that changed since it was built ──
  const refresh = new Set(changed.filter(e => e.status !== 'deleted' && isDatastoreScannable(e.rel)).map(e => e.rel));
  if (unique.length > 0 && loaded) {
    // A target is joined across the repository, so every file edited since the index was built counts.
    const universe = [...new Set([...cg.nodes.map(n => n.filePath), ...index.sites.map(s => s.file), ...index.notScanned.map(f => f.file)])]
      .filter(f => isRelPath(f) && isDatastoreScannable(f) && !refresh.has(f) && !gone.has(f));
    const stale = await modifiedSince(absDir, universe, builtAtMs);
    if (stale.length > MAX_REFRESHED_FILES - refresh.size) limits.push(`${stale.length} files changed since the index was built and only some were re-read; sites in the others are as of the index. Re-run analyze.`);
    for (const f of stale.slice(0, Math.max(0, MAX_REFRESHED_FILES - refresh.size))) refresh.add(f);
  }
  const live: Array<{ rel: string; scan: FileScan }> = [];
  for (const rel of [...refresh].sort()) {
    const text = headText.has(rel) ? headText.get(rel) : await read(rel);
    if (text === undefined) {
      if (missing.has(rel)) gone.add(rel);
      else limits.push(`A file could not be read (too large or unreadable), so its datastore access is not known (${emittedText(rel)}).`);
      continue;
    }
    live.push({ rel, scan: scanDatastoreSource(text, rel, lookup) });
  }
  const liveFiles = new Set(live.map(l => l.rel));
  const knownRepos: RepoDecl[] = index.repositories.filter(r => !liveFiles.has(r.file) && !gone.has(r.file)).map(r => {
    const list = lookup.get('jpa')?.get(r.ident);
    return { type: r.type, entity: list && list.every(x => x.name === list[0].name) ? list[0] : undefined };
  });
  resolveRepositoryCalls(live, knownRepos);
  const keep = (file: string): boolean => !liveFiles.has(file) && !gone.has(file) && !refresh.has(file);
  const view: View = {
    entities: merged,
    sites: [...index.sites.filter(s => keep(s.file)), ...live.flatMap(l => l.scan.sites)].map(s => {
      if (s.table !== undefined && renamed.has(s.table) && !liveFiles.has(s.file)) return { ...s, table: renamed.get(s.table) };
      // A model the index did not hold when it was built may be one the base revision declares.
      if (s.reason !== 'unknown-model' || !s.ident || !s.orm) return s;
      const list = lookup.get(s.orm)?.get(s.ident);
      return list && list.every(x => x.name === list[0].name) ? { ...s, table: list[0].name } : s;
    }),
    notScanned: [...index.notScanned.filter(f => keep(f.file)), ...live.filter(l => l.scan.library).map(l => ({ file: l.rel, library: l.scan.library! }))],
  };
  const cappedLive = live.filter(l => l.scan.capped).map(l => emittedText(l.rel));
  if (cappedLive.length > 0) limits.push(`The scan of ${cappedLive.length} changed file${cappedLive.length === 1 ? '' : 's'} stopped at a cap, so the sites are a prefix (${cappedLive.slice(0, 5).join(', ')}${cappedLive.length > 5 ? ', …' : ''}).`);
  const cappedStale = index.capped.filter(c => keep(c.file)).length;
  if (unique.length > 0 && cappedStale > 0) limits.push(`${cappedStale} file${cappedStale === 1 ? '' : 's'} hit a size or scan cap when indexed; ${cappedStale === 1 ? 'its' : 'their'} sites are incomplete.`);

  // ── 1. Changed functions ──
  const enclosing = enclosingFinder(cg);
  const seedIds = new Set(changedSeeds.map(s => s.id));
  const indexedFiles = new Set(cg.nodes.map(n => n.filePath));
  const byFunction = new Map<string, { node?: FunctionNode; file: string; sites: DatastoreSite[] }>();
  const openInChanged: DatastoreSite[] = [];
  const migrationCalls: DatastoreSite[] = [];
  for (const s of view.sites) {
    if (!changedRel.has(s.file)) continue;
    const fn = enclosing(s.file, s.line);
    const inChangedFunction = fn !== undefined && seedIds.has(fn.id);
    // A file the index does not hold has no function to attribute to: its sites count as changed.
    const unindexed = !indexedFiles.has(s.file);
    if (!inChangedFunction && !unindexed) continue;
    if (s.confidence === 'unresolvable') { openInChanged.push(s); continue; }
    if (s.access === 'ddl') { migrationCalls.push(s); continue; }
    // Keyed by function, or by file when the index holds no function for the line.
    const key = inChangedFunction ? fn.id : `\0${s.file}`;
    const entry = byFunction.get(key);
    if (entry) entry.sites.push(s); else byFunction.set(key, { ...(inChangedFunction ? { node: fn } : {}), file: s.file, sites: [s] });
  }
  const functions = [...byFunction.values()]
    .sort((a, b) => a.file.localeCompare(b.file) || (a.node?.startLine ?? 0) - (b.node?.startLine ?? 0))
    .slice(0, MAX_FUNCTIONS)
    .map(({ node, file, sites }) => ({
      ...(node ? { symbol: symbolOf(node) } : {}), file: emittedText(file),
      sites: sites.slice(0, MAX_LISTED).map(s => ({ ...fact(s, undefined), file: emittedText(s.file) })),
      sitesTotal: sites.length,
    }));
  if (byFunction.size > MAX_FUNCTIONS) limits.push(`datastoreAccess.functions lists ${MAX_FUNCTIONS} of ${byFunction.size} changed functions that touch a table.`);

  // ── 2. Edited models ──
  const models: NonNullable<DatastoreAccessFact['models']> = [];
  for (const h of headEntities) {
    const b = baseEntities.find(x => sameModel(x, h));
    if (b && JSON.stringify({ ...b, line: 0 }) === JSON.stringify({ ...h, line: 0 })) continue;
    const sites = view.sites.filter(s => s.table === h.name && s.confidence !== 'unresolvable' && s.access !== 'ddl').sort((x, y) => x.file.localeCompare(y.file) || x.line - y.line);
    if (models.length >= MAX_LISTED) { limits.push(`datastoreAccess.models lists the first ${MAX_LISTED} edited models.`); break; }
    const facts = sites.map(s => fact(s, enclosing(s.file, s.line)));
    models.push({
      table: h.name, file: emittedText(h.file),
      sites: facts.slice(0, MAX_LISTED).map(f => ({ ...f, file: emittedText(f.file) })), sitesTotal: facts.length,
      ...(facts.length > 0 ? await testsFor(absDir, facts.slice(0, 100).map(f => f.function).filter((f): f is string => f !== undefined).map(f => f.slice(f.lastIndexOf('.') + 1))) : {}),
    });
  }

  // ── 3. Targets joined to the sites that still name them ──
  const targetFacts: MigrationTargetFact[] = [];
  for (const t of unique) {
    const joined = await joinTarget(absDir, t, view, enclosing, emittedText);
    // With no site list, only the changed files were read: finding nothing there proves nothing.
    targetFacts.push(!loaded && joined.status === 'no reference found in the index' ? { ...joined, status: 'not assessed' } : joined);
  }
  const noSiteList = !loaded && unique.length > 0
    ? 'The index holds no datastore access facts (it was built before they existed, or the artifact is unreadable), so only the changed files were searched for uses. Re-run analyze.'
    : undefined;

  // ── What was not assessed ──
  const repoWide = unique.length > 0;
  const openSites = repoWide ? view.sites.filter(s => s.confidence === 'unresolvable') : openInChanged;
  const byReason: Record<string, number> = {};
  for (const s of openSites) byReason[s.reason ?? 'raw-sql'] = (byReason[s.reason ?? 'raw-sql'] ?? 0) + 1;
  // Sites in the changed files first: they are the ones this diff is about.
  const inChanged = new Set(openInChanged);
  const located = [...openInChanged, ...openSites.filter(s => !inChanged.has(s))].slice(0, MAX_LISTED);
  const outside = repoWide ? view.notScanned : view.notScanned.filter(f => changedRel.has(f.file));
  const notAssessed: DatastoreNotAssessed = {
    ...(noSiteList ? { reason: noSiteList } : {}),
    ...(openSites.length > 0 ? { sites: {
      count: openSites.length, byReason: Object.fromEntries(Object.entries(byReason).sort(([a], [b]) => a.localeCompare(b))),
      scope: repoWide ? 'repository' as const : 'changed-files' as const,
      locations: located.map(s => ({ file: emittedText(s.file), line: s.line, reason: UNRESOLVABLE_REASONS[s.reason as UnresolvableReason] ?? 'not resolved' })),
    } } : {}),
    ...(statements.length > 0 ? { migrationStatements: { count: statements.length, locations: statements.slice(0, MAX_LISTED).map(s => ({ ...s, file: emittedText(s.file) })) } } : {}),
    ...(migrationCalls.length > 0 ? { migrationCalls: { count: migrationCalls.length, locations: migrationCalls.slice(0, MAX_LISTED).map(s => ({ file: emittedText(s.file), line: s.line })) } } : {}),
    ...(outside.length > 0 ? { notScannedFiles: { count: outside.length, files: outside.slice(0, MAX_LISTED).map(f => ({ file: emittedText(f.file), library: emittedText(f.library) })) } } : {}),
    ...(limits.length > 0 ? { limits } : {}),
  };

  const access: DatastoreAccessFact = {
    ...(functions.length > 0 ? { functions } : {}),
    ...(models.length > 0 ? { models } : {}),
    ...(targetFacts.length > 0 ? { targets: targetFacts } : {}),
    ...(migrations.files + migrations.rollbackFiles > 0 ? { migrations } : {}),
  };
  return {
    ...(Object.keys(access).length > 0 ? { datastoreAccess: access } : {}),
    ...(Object.keys(notAssessed).length > 0 ? { datastoreNotAssessed: notAssessed } : {}),
  };
}
