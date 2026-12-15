/**
 * Datastore access sites (change: add-datastore-access-graph).
 *
 * The schema inventory knows the SHAPE of each table. This module adds which code TOUCHES it: a
 * closed pattern table of query calls for the five ORMs the inventory already parses (Prisma,
 * TypeORM, Drizzle, SQLAlchemy, JPA / Spring Data), read from a token stream.
 *
 * ## Exactness
 *
 * A site names a table only when the syntax proves it: a model reference that resolves to one
 * entity of the schema inventory, or a literal table name in a recognized migration call. A column
 * is named only when it is written literally at the site. Everything else is `unresolvable`, with a
 * closed reason, and is counted, never guessed:
 *
 *  - SQL text in a string literal (static or built at run time) is NOT parsed. It is counted, with
 *    the identifier words of the literal kept so a reader can be told "this string names that word".
 *  - a model the inventory does not hold, a name bound to two different tables, a receiver that is
 *    not proven to be the ORM client, a query builder that takes string expressions, an object whose
 *    type this scan does not follow.
 *
 * So the sites are a LOWER BOUND on access. Nothing here supports "no code uses this column".
 *
 * ## Bounds
 *
 * Source files are untrusted. Every file is read through the bounded scan (size cap, bounded
 * concurrency), lexed in one linear pass with a token cap, and matched by index arithmetic over
 * tokens. No regular expression runs over repository text, nothing is executed, and no database or
 * network is contacted.
 */

import { extname, relative } from 'node:path';
import { mapFilesBounded, readSourceCapped, type OversizedFileObserver } from './bounded-file-scan.js';
import { parseSchemaSource, type OrmType, type SchemaTable } from './schema-extractor.js';
import { ScanLimitError, idAt, isP, lex, objectKeys, spend, splitArgs, strAt, type LexLang, type LexResult } from './datastore-tokens.js';

// ============================================================================
// TYPES
// ============================================================================

export type DatastoreOrm = Exclude<OrmType, 'unknown'>;
export type DatastoreAccessClass = 'read' | 'write' | 'ddl';
/** `resolved`: table known and `columns` is the whole list. `partial`: table known, columns not all known. */
export type DatastoreConfidence = 'resolved' | 'partial' | 'unresolvable';

/** Why a site is `unresolvable`. Closed: each is a construct this scan does not follow. */
export const UNRESOLVABLE_REASONS = {
  'raw-sql': 'SQL text in a string literal; SQL is not parsed',
  'dynamic-sql': 'SQL text built at run time (interpolation or concatenation)',
  'unknown-model': 'the model is not in the schema inventory',
  'ambiguous-model': 'the name is bound to more than one table',
  'unproven-receiver': 'the receiver is not proven to be the ORM client',
  'dynamic-name': 'the table is named by an expression, not a literal or a model reference',
  'query-builder': 'a query builder that takes string expressions',
  'untyped-object': 'the object\'s entity type is not followed',
} as const;
export type UnresolvableReason = keyof typeof UNRESOLVABLE_REASONS;

export interface DatastoreSite {
  /** Schema-inventory table name. Absent when the table is not known. */
  table?: string;
  /** Field names written literally at the site, sorted. Absent: no column is known. */
  columns?: string[];
  /** Absent when the access class is not known (an unresolvable site). */
  access?: DatastoreAccessClass;
  /** For `ddl`: what the migration call does. */
  op?: 'drop' | 'rename' | 'alter' | 'add' | 'create';
  /** Path relative to the analyzed root. */
  file: string;
  line: number;
  orm?: DatastoreOrm;
  confidence: DatastoreConfidence;
  reason?: UnresolvableReason;
  /** `unknown-model`: the model identifier as written, so a base revision's model can still claim it. */
  ident?: string;
  /** SQL-shaped literal: its identifier words, lowercased and sorted. Absent when there are too many to keep. */
  words?: string[];
}

export interface DatastoreEntity {
  orm: DatastoreOrm;
  /** Schema-inventory table name. */
  name: string;
  /** The identifier code uses for it (Prisma accessor, class name, Drizzle table variable). */
  ident?: string;
  /** The database table name, when the model declares one literally and it differs from `name`. */
  dbName?: string;
  file: string;
  line: number;
  fields: Array<{ name: string; dbName?: string }>;
}

export interface DatastoreAccessIndex {
  version: 1;
  entities: DatastoreEntity[];
  sites: DatastoreSite[];
  /** Files that import a data-access library outside the pattern table: not scanned for access. */
  notScanned: Array<{ file: string; library: string }>;
  /** Files whose scan stopped at a cap: their sites are a prefix. */
  capped: Array<{ file: string; reason: CapReason }>;
  /** Spring Data repository interfaces and the entity class each one serves. */
  repositories: Array<{ type: string; ident: string; file: string }>;
}

/** Sites kept per file. A generated data-access file can hold tens of thousands. */
export const MAX_SITES_PER_FILE = 2_000;
/** Sites one index holds. Past it, a file's sites are left out and the file is listed in `capped`. */
export const MAX_INDEX_SITES = 100_000;
/** Columns kept at one site; a site that names more is `partial`. */
export const MAX_COLUMNS_PER_SITE = 256;
/** Columns the sites of one file hold together, and those of one index. */
export const MAX_COLUMNS_PER_FILE = 50_000;
const MAX_INDEX_COLUMNS = 1_000_000;
/** Models bound from one file, and fields of one model. */
export const MAX_ENTITIES_PER_FILE = 2_000;
export const MAX_FIELDS_PER_ENTITY = 2_000;
/** Why a file's sites are incomplete: its own token, site or work cap, the index cap, or the file size cap. */
export type CapReason = 'token-cap' | 'site-cap' | 'work-cap' | 'index-cap' | 'too-large';
export const CAP_REASONS: ReadonlySet<string> = new Set<CapReason>(['token-cap', 'site-cap', 'work-cap', 'index-cap', 'too-large']);
/** Identifier words kept for one SQL-shaped literal. */
const MAX_SQL_WORDS = 64;
/** Longest name kept as a table, column or model identifier. */
const MAX_NAME = 128;

const JS_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);
const PY_EXT = new Set(['.py', '.pyw']);
const langOf = (ext: string): LexLang | undefined =>
  JS_EXT.has(ext) ? 'js' : PY_EXT.has(ext) ? 'py' : ext === '.java' ? 'java' : ext === '.prisma' ? 'prisma' : undefined;

/** A name this scan will carry: identifier characters only, so repository text never becomes output syntax. */
export function isPlainName(s: string | undefined): s is string {
  if (!s || s.length > MAX_NAME) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
    if (!ok) return false;
  }
  return true;
}

// ============================================================================
// ENTITIES: the inventory's tables, with the identifier code refers to them by
// ============================================================================

const TYPEORM_COLUMN_DECORATORS = new Set(['Column', 'PrimaryColumn', 'PrimaryGeneratedColumn', 'CreateDateColumn', 'UpdateDateColumn', 'DeleteDateColumn', 'VersionColumn', 'JoinColumn']);
const TS_MODIFIERS = new Set(['public', 'private', 'protected', 'readonly', 'declare', 'static', 'override']);

/** The literal `name` an options object gives, among the arguments of the call opened at `open`. */
function nameOption(lx: LexResult, open: number, assign: ':' | '='): string | undefined {
  for (const [from, to] of splitArgs(lx, open) ?? []) {
    if (assign === '=') {
      if (idAt(lx.toks, from) === 'name' && isP(lx.toks, from + 1, '=') && to === from + 3) return strAt(lx.toks, from + 2);
      continue;
    }
    const obj = objectKeys(lx, from);
    const key = obj?.keys.find(k => k.name === 'name');
    if (key && key.to === key.from + 1) return strAt(lx.toks, key.from);
  }
  return undefined;
}

/** Step over `@Decorator` / `@Decorator(...)` runs starting at `p`; returns the first token after them. */
function skipAnnotations(lx: LexResult, p: number): number {
  while (isP(lx.toks, p, '@') && idAt(lx.toks, p + 1) !== undefined) {
    spend(lx, 1);
    p += 2;
    while (isP(lx.toks, p, '.') && idAt(lx.toks, p + 1) !== undefined) p += 2;
    if (isP(lx.toks, p, '(')) { const m = lx.match[p]; if (m < 0) return p; p = m + 1; }
  }
  return p;
}

/**
 * Parse one schema source into entities: the inventory's parser gives the tables and fields, and a
 * token pass adds the code identifier and the literal database names. `onCapped` is called when a
 * limit cut the result: models, fields or database names are missing from it.
 */
export function bindEntities(raw: string, ext: string, rel: string, onCapped?: () => void): DatastoreEntity[] {
  const lang = langOf(ext);
  if (!lang) return [];
  let tables: SchemaTable[];
  try {
    tables = parseSchemaSource(raw, ext, rel, { keepAuditFields: true });
  } catch {
    return [];
  }
  if (tables.length === 0) return [];
  const lx = lex(raw, lang);
  const { toks } = lx;
  const out: DatastoreEntity[] = [];
  let capped = lx.truncated || tables.length > MAX_ENTITIES_PER_FILE;
  // Where each `model X`, `class X` and `pgTable('x'` is first written, found in one pass: not one pass per model.
  const declared = new Map<string, number>();
  for (let k = 0; k + 1 < toks.length; k++) {
    const word = idAt(toks, k);
    const key = word === 'class' || (word === 'model' && isP(toks, k + 2, '{')) ? `${word} ${idAt(toks, k + 1) ?? ''}`
      : (word === 'pgTable' || word === 'mysqlTable' || word === 'sqliteTable') && isP(toks, k + 1, '(') ? `table ${strAt(toks, k + 2) ?? ''}`
        : undefined;
    if (key !== undefined && !declared.has(key)) declared.set(key, k);
  }
  for (const t of tables.slice(0, MAX_ENTITIES_PER_FILE)) {
    if (t.orm === 'unknown' || !isPlainName(t.name)) continue;
    const e: DatastoreEntity = { orm: t.orm, name: t.name, file: rel, line: t.line, fields: t.fields.slice(0, MAX_FIELDS_PER_ENTITY).filter(f => isPlainName(f.name)).map(f => ({ name: f.name })) };
    if (t.fields.length > MAX_FIELDS_PER_ENTITY) capped = true;
    out.push(e);
    try { bindNames(lx, t, e, declared); } catch (error) {
      if (!(error instanceof ScanLimitError)) throw error;
      capped = true;
    }
  }
  if (capped) onCapped?.();
  return out;
}

/** Add the code identifier and the literal database names of one parsed table to its entity. */
function bindNames(lx: LexResult, t: SchemaTable, e: DatastoreEntity, declared: ReadonlyMap<string, number>): void {
  const { toks } = lx;
  const fields = new Map<string, { name: string; dbName?: string }>();
  for (const f of e.fields) if (!fields.has(f.name)) fields.set(f.name, f);
  const field = (name: string | undefined): { name: string; dbName?: string } | undefined => (name === undefined ? undefined : fields.get(name));
  const alias = (name: string | undefined, db: string | undefined): void => {
    const f = field(name);
    if (f && isPlainName(db) && db !== f.name) f.dbName = db;
  };
  const setDb = (db: string | undefined): void => { if (isPlainName(db) && db !== e.name) e.dbName = db; };

  if (t.orm === 'prisma') {
    e.ident = t.name.charAt(0).toLowerCase() + t.name.slice(1);
    const k = declared.get(`model ${t.name}`);
    if (k !== undefined) {
      const end = lx.match[k + 2] < 0 ? toks.length : lx.match[k + 2];
      spend(lx, end - k);
      let first = -1;
      for (let j = k + 3; j < end; j++) {
        if (toks[j].line !== toks[j - 1].line) first = j;
        if (!isP(toks, j, '@') || idAt(toks, j + 1) !== 'map' || !isP(toks, j + 2, '(')) continue;
        if (isP(toks, j - 1, '@')) setDb(strAt(toks, j + 3));
        else if (first >= 0) alias(idAt(toks, first), strAt(toks, j + 3));
      }
    }
  } else if (t.orm === 'typeorm') {
    e.ident = t.name;
    const k = declared.get(`class ${t.name}`);
    if (k !== undefined) {
      // The `@Entity(...)` that decorates this class: the nearest one before it, with no class between.
      for (let j = k - 1; j >= 0 && j > k - 400 && idAt(toks, j) !== 'class'; j--) {
        if (idAt(toks, j) === 'Entity' && isP(toks, j - 1, '@') && isP(toks, j + 1, '(')) {
          setDb(strAt(toks, j + 2) ?? nameOption(lx, j + 1, ':'));
          break;
        }
      }
      let open = k + 2;
      while (open < toks.length && open < k + 80 && !isP(toks, open, '{')) open++;
      const end = lx.match[open] ?? -1;
      spend(lx, Math.max(0, end - open));
      for (let j = open + 1; j < end; j++) {
        if (!isP(toks, j, '@') || !TYPEORM_COLUMN_DECORATORS.has(idAt(toks, j + 1) ?? '') || !isP(toks, j + 2, '(') || lx.match[j + 2] < 0) continue;
        const db = nameOption(lx, j + 2, ':');
        let p = skipAnnotations(lx, lx.match[j + 2] + 1);
        while (TS_MODIFIERS.has(idAt(toks, p) ?? '')) p++;
        alias(idAt(toks, p), db);
      }
    }
  } else if (t.orm === 'drizzle') {
    const k = declared.get(`table ${t.name}`);
    if (k !== undefined) {
      if (isP(toks, k - 1, '=') && isPlainName(idAt(toks, k - 2))) e.ident = idAt(toks, k - 2);
      const obj = isP(toks, k + 3, ',') ? objectKeys(lx, k + 4) : undefined;
      for (const key of obj?.keys ?? []) {
        let p = key.from;
        if (idAt(toks, p) === undefined) continue;
        p++;
        while (isP(toks, p, '.') && idAt(toks, p + 1) !== undefined) p += 2;
        if (isP(toks, p, '(')) alias(key.name, strAt(toks, p + 1));
      }
    }
  } else if (t.orm === 'sqlalchemy') {
    e.ident = t.name;
    const k = declared.get(`class ${t.name}`);
    if (k !== undefined) {
      const classCol = toks[k].col;
      let first = -1;
      for (let j = k + 2; j < toks.length; j++) {
        spend(lx, 1);
        if (toks[j].line !== toks[j - 1].line) {
          if (toks[j].col <= classCol) break;
          first = j;
          if (idAt(toks, j) === '__tablename__' && isP(toks, j + 1, '=')) setDb(strAt(toks, j + 2));
        }
        const fn = idAt(toks, j);
        if ((fn === 'Column' || fn === 'mapped_column') && isP(toks, j + 1, '(') && first >= 0) alias(idAt(toks, first), strAt(toks, j + 2));
      }
    }
  } else if (t.orm === 'jpa') {
    for (let k = 0; k < toks.length; k++) {
      const ann = idAt(toks, k + 1);
      if (!isP(toks, k, '@') || (ann !== 'Entity' && ann !== 'MappedSuperclass')) continue;
      let c = k + 2;
      while (c < toks.length && idAt(toks, c) !== 'class') c++;
      const cls = idAt(toks, c + 1);
      if (isPlainName(cls)) e.ident = cls;
      break;
    }
    for (let j = 0; j < toks.length; j++) {
      if (!isP(toks, j, '@') || idAt(toks, j + 1) !== 'Column' || !isP(toks, j + 2, '(') || lx.match[j + 2] < 0) continue;
      const db = nameOption(lx, j + 2, '=');
      let p = skipAnnotations(lx, lx.match[j + 2] + 1);
      let last: string | undefined;
      for (let steps = 0; p < toks.length && steps < 40 && !isP(toks, p, ';') && !isP(toks, p, '='); p++, steps++) last = idAt(toks, p) ?? last;
      alias(last, db);
    }
  }
}

/** Entities by ORM, then by the identifier code uses. */
export type EntityLookup = Map<DatastoreOrm, Map<string, DatastoreEntity[]>>;

export function buildEntityLookup(entities: readonly DatastoreEntity[]): EntityLookup {
  const out: EntityLookup = new Map();
  for (const e of entities) {
    if (!e.ident) continue;
    let byIdent = out.get(e.orm);
    if (!byIdent) out.set(e.orm, byIdent = new Map());
    const list = byIdent.get(e.ident);
    if (list) list.push(e); else byIdent.set(e.ident, [e]);
  }
  return out;
}

// ============================================================================
// SCAN CONTEXT
// ============================================================================

interface Scan {
  rel: string;
  lx: LexResult;
  lookup: EntityLookup;
  sites: DatastoreSite[];
  siteCapHit: boolean;
  /** Columns the sites hold together. */
  columns: number;
  /** Names an import statement binds in this file. */
  imported: Set<string>;
  /** Module specifiers (JS) or imported module words (Python, Java). */
  modules: Set<string>;
}

type Resolved = DatastoreEntity | 'ambiguous' | undefined;

function emit(s: Scan, site: Omit<DatastoreSite, 'file'>): void {
  if (s.sites.length >= MAX_SITES_PER_FILE || s.columns >= MAX_COLUMNS_PER_FILE) { s.siteCapHit = true; return; }
  const out: DatastoreSite = { ...site, file: s.rel };
  if (site.columns) {
    spend(s.lx, site.columns.length);
    out.columns = [...new Set(site.columns.filter(isPlainName))].sort();
    if (out.columns.length > MAX_COLUMNS_PER_SITE) {
      out.columns.length = MAX_COLUMNS_PER_SITE;
      if (out.confidence === 'resolved') out.confidence = 'partial';
    }
    s.columns += out.columns.length;
  }
  s.sites.push(out);
}

/** Emit a site on a resolved entity, or its ambiguity. `complete`: `columns` is the whole list. */
function emitOn(s: Scan, at: number, ent: Exclude<Resolved, undefined>, orm: DatastoreOrm, access: DatastoreAccessClass, columns: string[], complete: boolean): void {
  const line = s.lx.toks[at].line;
  if (ent === 'ambiguous') { emit(s, { line, orm, confidence: 'unresolvable', reason: 'ambiguous-model' }); return; }
  emit(s, {
    table: ent.name, access, line, orm,
    confidence: complete ? 'resolved' : 'partial',
    ...(columns.length > 0 || complete ? { columns } : {}),
  });
}

function unresolved(s: Scan, at: number, orm: DatastoreOrm, reason: UnresolvableReason, extra: Partial<DatastoreSite> = {}): void {
  emit(s, { line: s.lx.toks[at].line, orm, confidence: 'unresolvable', reason, ...extra });
}

/**
 * Resolve the identifier at `i` to one entity of `orm`. `proven`: a reference that is not declared
 * in this file must be imported here (or reached through an imported namespace), so a local
 * variable that happens to share a model's name is never read as the model.
 */
function resolve(s: Scan, orm: DatastoreOrm, i: number, proven = true): Resolved {
  const name = idAt(s.lx.toks, i);
  if (name === undefined) return undefined;
  const list = s.lookup.get(orm)?.get(name);
  if (!list) return undefined;
  spend(s.lx, list.length);
  const local = list.filter(e => e.file === s.rel);
  if (local.length === 0 && proven) {
    const viaNamespace = isP(s.lx.toks, i - 1, '.') && s.imported.has(idAt(s.lx.toks, i - 2) ?? '');
    if (!s.imported.has(name) && !viaNamespace) return undefined;
  }
  const cands = local.length > 0 ? local : list;
  return cands.every(e => e.name === cands[0].name && e.dbName === cands[0].dbName) ? cands[0] : 'ambiguous';
}

const fieldNames = new WeakMap<DatastoreEntity, readonly string[]>();
/** The field names of an entity, one list per entity: {@link derivedColumns} keeps its index by that list. */
function namesOf(ent: DatastoreEntity): readonly string[] {
  let names = fieldNames.get(ent);
  if (!names) { names = ent.fields.map(f => f.name); fieldNames.set(ent, names); }
  return names;
}

function hasField(s: Scan, ent: DatastoreEntity, name: string): boolean {
  spend(s.lx, 1 + (ent.fields.length >> 4));
  return namesOf(ent).includes(name);
}

/** Literal keys of the object at token `i`, pushed into `into`. False when it is not a whole literal object. */
function keysInto(lx: LexResult, i: number, into: string[], skip?: ReadonlySet<string>): boolean {
  const obj = objectKeys(lx, i);
  if (!obj) return false;
  let whole = !obj.opaque;
  for (const k of obj.keys) {
    if (skip?.has(k.name)) whole = false; else into.push(k.name);
  }
  return whole;
}

// ── SQL-shaped string literals ──

const SQL_SECOND = new Map<string, ReadonlySet<string>>([
  ['INSERT', new Set(['INTO'])], ['DELETE', new Set(['FROM'])], ['MERGE', new Set(['INTO'])], ['REPLACE', new Set(['INTO'])],
  ['ALTER', new Set(['TABLE'])], ['DROP', new Set(['TABLE'])], ['TRUNCATE', new Set(['TABLE'])],
  ['CREATE', new Set(['TABLE', 'INDEX', 'UNIQUE', 'VIEW'])],
]);
const SQL_CONTAINS = new Map<string, string>([['SELECT', 'FROM'], ['UPDATE', 'SET'], ['WITH', 'SELECT']]);

/** The identifier words of `text` in order (ASCII word characters), at most `max`. */
function wordsOf(text: string, max: number): { words: string[]; cut: boolean } {
  const words: string[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text.charCodeAt(i);
    const word = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
    if (!word) { i++; continue; }
    let j = i + 1;
    while (j < n) {
      const d = text.charCodeAt(j);
      if (!((d >= 48 && d <= 57) || (d >= 65 && d <= 90) || (d >= 97 && d <= 122) || d === 95)) break;
      j++;
    }
    if (words.length >= max) return { words, cut: true };
    words.push(text.slice(i, j));
    i = j;
  }
  return { words, cut: false };
}

/** Does this literal read as a SQL statement? Decided on its first words only. */
export function isSqlShaped(text: string): boolean {
  const { words } = wordsOf(text, 400);
  if (words.length < 3) return false;
  const head = words[0].toUpperCase();
  const second = SQL_SECOND.get(head);
  if (second) return second.has(words[1].toUpperCase());
  const needs = SQL_CONTAINS.get(head);
  if (!needs) return false;
  for (let i = 1; i < words.length; i++) if (words[i].toUpperCase() === needs) return true;
  return false;
}

function sqlLiteral(s: Scan, i: number): void {
  const tok = s.lx.toks[i];
  if (tok.t.length < 12 || !isSqlShaped(tok.t)) return;
  const prev = s.lx.toks[i - 1];
  const next = s.lx.toks[i + 1];
  const joined = (t: typeof prev): boolean => t !== undefined && t.k === 'p' && (t.t === '+' || t.t === '%');
  const formatted = isP(s.lx.toks, i + 1, '.') && idAt(s.lx.toks, i + 2) === 'format';
  const dynamic = tok.dyn === true || joined(prev) || joined(next) || formatted;
  const { words, cut } = wordsOf(tok.t, 400);
  const unique = [...new Set(words.map(w => w.toLowerCase()))].sort();
  emit(s, {
    line: tok.line, confidence: 'unresolvable', reason: dynamic ? 'dynamic-sql' : 'raw-sql',
    ...(!cut && unique.length <= MAX_SQL_WORDS ? { words: unique } : {}),
  });
}

/** `.name(` calls chained after the token at `p` (which follows a closing bracket). */
function* chain(lx: LexResult, p: number): Generator<{ name: string; open: number }> {
  while (isP(lx.toks, p, '.') && idAt(lx.toks, p + 1) !== undefined && isP(lx.toks, p + 2, '(') && lx.match[p + 2] > 0) {
    spend(lx, 1);
    yield { name: idAt(lx.toks, p + 1)!, open: p + 2 };
    p = lx.match[p + 2] + 1;
  }
}

// ============================================================================
// JS / TS: Prisma, TypeORM, Drizzle
// ============================================================================

const PRISMA_READ = new Set(['findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany', 'count', 'aggregate', 'groupBy']);
const PRISMA_WRITE = new Set(['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']);
/** Method names no other common client object has: enough on their own to prove a Prisma call. */
const PRISMA_DISTINCTIVE = new Set(['findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany', 'createMany', 'createManyAndReturn', 'updateMany', 'deleteMany', 'upsert', 'groupBy']);
const PRISMA_LOGIC = new Set(['AND', 'OR', 'NOT']);
const PRISMA_NO_COLUMNS = new Set(['take', 'skip']);

function prismaColumns(lx: LexResult, open: number, method: string): { columns: string[]; complete: boolean } {
  const columns: string[] = [];
  const args = splitArgs(lx, open) ?? [];
  const obj = args.length > 0 ? objectKeys(lx, args[0][0]) : undefined;
  const countLike = method === 'count' || method === 'deleteMany';
  if (!obj) return { columns, complete: args.length === 0 && countLike };
  let complete = !obj.opaque;
  let selected = false;
  for (const key of obj.keys) {
    if (key.name === 'select') { selected = true; if (!keysInto(lx, key.from, columns)) complete = false; }
    else if (key.name === 'where') { if (!keysInto(lx, key.from, columns, PRISMA_LOGIC)) complete = false; }
    else if (key.name === 'data' || key.name === 'create' || key.name === 'update' || key.name === 'orderBy') { if (!keysInto(lx, key.from, columns)) complete = false; }
    else if (!PRISMA_NO_COLUMNS.has(key.name)) complete = false;
  }
  // A read with no `select` returns every scalar column: the literal keys are not the whole list.
  if (PRISMA_READ.has(method) && method !== 'count' && !selected) complete = false;
  return { columns, complete };
}

const TYPEORM_OPTION_READ = new Set(['find', 'findOne', 'findOneOrFail', 'findAndCount', 'count', 'exists', 'exist']);
const TYPEORM_WHERE_READ = new Set(['findBy', 'findOneBy', 'findOneByOrFail', 'findAndCountBy', 'countBy', 'existsBy']);
const TYPEORM_OTHER_READ = new Set(['sum', 'average', 'minimum', 'maximum', 'findOneById', 'findByIds']);
const TYPEORM_WRITE = new Set(['save', 'insert', 'update', 'upsert', 'delete', 'remove', 'softDelete', 'softRemove', 'restore', 'recover', 'increment', 'decrement', 'clear']);
/** On the entity class itself (`User.find()`): `create`/`merge` build an object and touch no table. */
const TYPEORM_STATIC_SKIP = new Set(['create', 'merge', 'preload', 'getRepository', 'hasId', 'getId']);
const TYPEORM_OPTION_NO_COLUMNS = new Set(['relations', 'take', 'skip', 'withDeleted', 'cache', 'loadEagerRelations', 'relationLoadStrategy', 'lock', 'transaction', 'comment', 'loadRelationIds']);
const TYPEORM_COUNT = new Set(['count', 'exists', 'exist', 'countBy', 'existsBy']);
// Maps, not object literals: the key is a method name from repository text, and `toString` is one.
const QUERY_RUNNER_DDL = new Map<string, NonNullable<DatastoreSite['op']>>([
  ['dropColumn', 'drop'], ['dropTable', 'drop'], ['addColumn', 'add'], ['renameColumn', 'rename'], ['renameTable', 'rename'], ['changeColumn', 'alter'],
]);

const typeormMethod = (m: string): DatastoreAccessClass | undefined =>
  TYPEORM_OPTION_READ.has(m) || TYPEORM_WHERE_READ.has(m) || TYPEORM_OTHER_READ.has(m) ? 'read' : TYPEORM_WRITE.has(m) ? 'write' : undefined;

function typeormColumns(lx: LexResult, args: Array<[number, number]>, method: string): { columns: string[]; complete: boolean } {
  const columns: string[] = [];
  const a0 = args[0]?.[0];
  const a1 = args[1]?.[0];
  let complete = false;
  if (TYPEORM_OPTION_READ.has(method)) {
    const obj = a0 === undefined ? undefined : objectKeys(lx, a0);
    if (!obj) return { columns, complete: args.length === 0 && TYPEORM_COUNT.has(method) };
    complete = !obj.opaque;
    let selected = false;
    for (const key of obj.keys) {
      if (key.name === 'select') {
        selected = true;
        if (isP(lx.toks, key.from, '[')) {
          for (const [from, to] of splitArgs(lx, key.from) ?? []) {
            const col = to === from + 1 ? strAt(lx.toks, from) : undefined;
            if (col === undefined) complete = false; else columns.push(col);
          }
        } else if (!keysInto(lx, key.from, columns)) complete = false;
      } else if (key.name === 'where' || key.name === 'order') { if (!keysInto(lx, key.from, columns)) complete = false; }
      else if (!TYPEORM_OPTION_NO_COLUMNS.has(key.name)) complete = false;
    }
    if (!selected && !TYPEORM_COUNT.has(method)) complete = false;
  } else if (TYPEORM_WHERE_READ.has(method)) {
    complete = a0 !== undefined && keysInto(lx, a0, columns) && TYPEORM_COUNT.has(method);
  } else if (method === 'update') {
    const criteria = a0 !== undefined && keysInto(lx, a0, columns);
    const data = a1 !== undefined && keysInto(lx, a1, columns);
    complete = criteria && data;
  } else if (method === 'insert' || method === 'delete' || method === 'softDelete' || method === 'restore') {
    complete = a0 !== undefined && keysInto(lx, a0, columns);
  } else if (method === 'increment' || method === 'decrement') {
    const criteria = a0 !== undefined && keysInto(lx, a0, columns);
    const col = a1 !== undefined && args[1][1] === a1 + 1 ? strAt(lx.toks, a1) : undefined;
    if (col !== undefined) columns.push(col);
    complete = criteria && col !== undefined;
  }
  return { columns, complete };
}

const DRIZZLE_JOIN = new Set(['from', 'innerJoin', 'leftJoin', 'rightJoin', 'fullJoin', 'crossJoin']);
const DRIZZLE_WRITE = new Set(['insert', 'update', 'delete']);
/** `X.from(...)` on these is not a query. */
const NOT_A_QUERY_RECEIVER = new Set(['Array', 'Buffer', 'Object', 'Set', 'Map', 'Observable', 'Uint8Array', 'Promise']);

function scanJs(s: Scan): void {
  const lx = s.lx;
  const { toks, match } = lx;
  const prisma = s.lookup.get('prisma');
  const typeorm = s.lookup.get('typeorm');
  const drizzle = s.lookup.get('drizzle');

  // ── imports: bound names and module specifiers ──
  for (let i = 0; i < toks.length; i++) {
    const id = idAt(toks, i);
    if (id === 'import' && !isP(toks, i + 1, '.')) {
      for (let j = i + 1; j < toks.length && j < i + 4000; j++) {
        spend(lx, 1);
        const t = toks[j];
        if (t.k === 'str') { s.modules.add(t.t); break; }
        if (isP(toks, j, ';')) break;
        if (t.k === 'id' && t.t !== 'from' && t.t !== 'type' && t.t !== 'as') {
          // `a as b` binds b: drop a when `as` follows it.
          if (idAt(toks, j + 1) !== 'as') s.imported.add(t.t);
        }
      }
    } else if (id === 'require' && isP(toks, i + 1, '(') && toks[i + 2]?.k === 'str') {
      s.modules.add(toks[i + 2].t);
      if (isP(toks, i - 1, '=')) {
        if (idAt(toks, i - 2) !== undefined) s.imported.add(idAt(toks, i - 2)!);
        else if (isP(toks, i - 2, '}') && match[i - 2] >= 0) for (let j = match[i - 2] + 1; j < i - 2; j++) if (toks[j].k === 'id' && !isP(toks, j + 1, ':')) s.imported.add(toks[j].t);
      }
    }
  }
  const importsModule = (needle: string): boolean => { for (const m of s.modules) if (m.includes(needle)) return true; return false; };
  const importsPrisma = importsModule('prisma');
  const importsTypeorm = importsModule('typeorm');

  // ── TypeORM: names bound to a repository of one entity in this file ──
  const repos = new Map<string, Resolved>();
  const bindRepo = (name: string | undefined, ent: Resolved): void => {
    if (name === undefined || ent === undefined) return;
    const had = repos.get(name);
    repos.set(name, had === undefined || had === ent ? ent : 'ambiguous');
  };
  if (typeorm) {
    for (let i = 0; i < toks.length; i++) {
      const id = idAt(toks, i);
      if (id === 'Repository' && isP(toks, i + 1, '<') && isP(toks, i + 3, '>') && isP(toks, i - 1, ':')) {
        // `name: Repository<Entity>` and `name?: Repository<Entity>`
        bindRepo(idAt(toks, isP(toks, i - 2, '?') ? i - 3 : i - 2), resolve(s, 'typeorm', i + 2));
      } else if (id === 'getRepository' && isP(toks, i + 1, '(') && isP(toks, i + 3, ')')) {
        // `const repo = <chain>.getRepository(Entity)` and `this.repo = …`
        let j = i - 1;
        while (j > 0 && (isP(toks, j, '.') || toks[j].k === 'id')) { spend(lx, 1); j--; }
        if (isP(toks, j, '=')) bindRepo(idAt(toks, j - 1), resolve(s, 'typeorm', i + 2));
      }
    }
  }

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.k === 'str') { sqlLiteral(s, i); continue; }
    if (t.k !== 'id') continue;

    // ── Drizzle column reference: `table.column` ──
    if (drizzle && isP(toks, i + 1, '.') && !isP(toks, i - 1, '.') && idAt(toks, i + 2) !== undefined && !isP(toks, i + 3, '(')) {
      const ent = resolve(s, 'drizzle', i);
      if (ent && ent !== 'ambiguous' && hasField(s, ent, toks[i + 2].t)) emitOn(s, i, ent, 'drizzle', 'read', [toks[i + 2].t], true);
    }
    if (!isP(toks, i + 1, '(') || !isP(toks, i - 1, '.')) continue;
    const m = t.t;
    const open = i + 1;
    const close = match[open];
    if (close < 0) continue;
    const args = splitArgs(lx, open) ?? [];
    const oneId = (a: [number, number] | undefined): number => (a && a[1] === a[0] + 1 && toks[a[0]].k === 'id' ? a[0] : a && a[1] === a[0] + 3 && isP(toks, a[0] + 1, '.') ? a[0] + 2 : -1);

    // ── Drizzle ──
    if (drizzle) {
      const tableAt = oneId(args[0]);
      const isJoin = DRIZZLE_JOIN.has(m) && m !== 'from';
      const ent = tableAt >= 0 && (isJoin || args.length === 1) && (DRIZZLE_JOIN.has(m) || DRIZZLE_WRITE.has(m)) ? resolve(s, 'drizzle', tableAt) : undefined;
      if (ent && DRIZZLE_JOIN.has(m) && !NOT_A_QUERY_RECEIVER.has(idAt(toks, i - 2) ?? '')) {
        // `.select({...}).from(table)`: the selection is the argument list just before `.from`.
        const columns: string[] = [];
        let complete = false;
        const prevClose = i - 2;
        const prevOpen = isP(toks, prevClose, ')') ? match[prevClose] : -1;
        if (m === 'from' && prevOpen > 0 && (idAt(toks, prevOpen - 1) === 'select' || idAt(toks, prevOpen - 1) === 'selectDistinct') && prevClose > prevOpen + 1 && ent !== 'ambiguous') {
          complete = true;
          const ident = toks[tableAt].t;
          spend(lx, prevClose - prevOpen);
          for (let j = prevOpen + 1; j < prevClose; j++) {
            if (idAt(toks, j) !== ident || isP(toks, j - 1, '.')) continue;
            const col = isP(toks, j + 1, '.') ? idAt(toks, j + 2) : undefined;
            if (col !== undefined && hasField(s, ent, col)) columns.push(col); else complete = false;
          }
          if (columns.length === 0) complete = false;
        }
        emitOn(s, i, ent, 'drizzle', 'read', columns, complete);
        continue;
      }
      if (ent && DRIZZLE_WRITE.has(m)) {
        const columns: string[] = [];
        let complete = m === 'delete';
        for (const call of chain(lx, close + 1)) {
          if ((m === 'insert' && call.name === 'values') || (m === 'update' && call.name === 'set')) complete = keysInto(lx, call.open + 1, columns);
        }
        emitOn(s, i, ent, 'drizzle', 'write', columns, complete);
        continue;
      }
      // `db.query.<table>.findMany({ columns: {...} })`
      if ((m === 'findMany' || m === 'findFirst') && isP(toks, i - 3, '.') && idAt(toks, i - 4) === 'query' && isP(toks, i - 5, '.')) {
        const q = resolve(s, 'drizzle', i - 2, false);
        if (q) {
          const columns: string[] = [];
          const key = (args[0] ? objectKeys(lx, args[0][0]) : undefined)?.keys.find(k => k.name === 'columns');
          emitOn(s, i, q, 'drizzle', 'read', columns, key !== undefined && keysInto(lx, key.from, columns));
        } else unresolved(s, i, 'drizzle', 'unknown-model', isPlainName(idAt(toks, i - 2)) ? { ident: idAt(toks, i - 2) } : {});
        continue;
      }
    }

    // ── Prisma: `<client>.<model>.<method>(` ──
    const prismaAccess: DatastoreAccessClass | undefined = PRISMA_READ.has(m) ? 'read' : PRISMA_WRITE.has(m) ? 'write' : undefined;
    if (prismaAccess && (prisma || importsPrisma) && isP(toks, i - 3, '.') && idAt(toks, i - 4) !== 'query') {
      const model = idAt(toks, i - 2);
      const receiver = idAt(toks, i - 4) ?? '';
      const proven = PRISMA_DISTINCTIVE.has(m) || importsPrisma || receiver.toLowerCase().includes('prisma');
      const list = model === undefined ? undefined : prisma?.get(model);
      if (list) spend(lx, list.length);
      if (list && proven) {
        const cols = prismaColumns(lx, open, m);
        emitOn(s, i, list.every(e => e.name === list[0].name) ? list[0] : 'ambiguous', 'prisma', prismaAccess, cols.columns, cols.complete);
        continue;
      }
      if (list) { unresolved(s, i, 'prisma', 'unproven-receiver', { table: list[0].name }); continue; }
      if (PRISMA_DISTINCTIVE.has(m) && (importsPrisma || receiver.toLowerCase().includes('prisma'))) {
        if (model !== undefined) unresolved(s, i, 'prisma', 'unknown-model', isPlainName(model) ? { ident: model } : {});
        continue;
      }
    }
    // `prisma[model].findMany(` names the model with an expression.
    if (prismaAccess && PRISMA_DISTINCTIVE.has(m) && importsPrisma && isP(toks, i - 2, ']')) { unresolved(s, i, 'prisma', 'dynamic-name'); continue; }

    // ── TypeORM ──
    if (typeorm || importsTypeorm) {
      if (QUERY_RUNNER_DDL.has(m) && args[0] && args[0][1] === args[0][0] + 1 && (importsTypeorm || (idAt(toks, i - 2) ?? '').toLowerCase().includes('queryrunner'))) {
        const table = strAt(toks, args[0][0]);
        if (!isPlainName(table)) { unresolved(s, i, 'typeorm', 'dynamic-name'); continue; }
        const col = args[1] && args[1][1] === args[1][0] + 1 ? strAt(toks, args[1][0]) : undefined;
        const tableLevel = m === 'dropTable' || m === 'renameTable';
        emit(s, {
          table, access: 'ddl', op: QUERY_RUNNER_DDL.get(m), line: t.line, orm: 'typeorm',
          confidence: tableLevel || isPlainName(col) ? 'resolved' : 'partial',
          ...(!tableLevel && isPlainName(col) ? { columns: [col] } : tableLevel ? { columns: [] } : {}),
        });
        continue;
      }
      if (m === 'getRepository') {
        if (importsTypeorm && resolve(s, 'typeorm', oneId(args[0])) === undefined) unresolved(s, i, 'typeorm', 'dynamic-name');
        continue;
      }
      const access = typeormMethod(m);
      if (access || m === 'createQueryBuilder') {
        let ent: Resolved;
        let shift = 0;
        const recv = idAt(toks, i - 2);
        if (recv !== undefined && repos.has(recv)) ent = repos.get(recv);
        else if (isP(toks, i - 2, ')') && match[i - 2] > 0 && idAt(toks, match[i - 2] - 1) === 'getRepository' && isP(toks, match[i - 2] + 2, ')')) ent = resolve(s, 'typeorm', match[i - 2] + 1);
        else if (recv !== undefined && !TYPEORM_STATIC_SKIP.has(m) && !isP(toks, i - 3, '.')) ent = resolve(s, 'typeorm', i - 2);
        if (!ent && importsTypeorm && args.length > 0 && oneId(args[0]) >= 0) { ent = resolve(s, 'typeorm', oneId(args[0])); shift = 1; }
        if (ent) {
          if (!access) unresolved(s, i, 'typeorm', 'query-builder', ent === 'ambiguous' ? {} : { table: ent.name });
          else {
            const cols = typeormColumns(lx, args.slice(shift), m);
            emitOn(s, i, ent, 'typeorm', access, cols.columns, cols.complete);
          }
          continue;
        }
      }
    }
  }
}

// ============================================================================
// PYTHON: SQLAlchemy, Alembic
// ============================================================================

const SA_STATEMENT = new Map<string, DatastoreAccessClass>([['select', 'read'], ['insert', 'write'], ['update', 'write'], ['delete', 'write']]);
const SA_NAMESPACES = new Set(['sa', 'sqlalchemy', 'db', 'orm']);
const ALEMBIC_DDL = new Map<string, { op: NonNullable<DatastoreSite['op']>; column: boolean }>([
  ['drop_column', { op: 'drop', column: true }], ['drop_table', { op: 'drop', column: false }],
  ['add_column', { op: 'add', column: false }], ['alter_column', { op: 'alter', column: true }],
  ['create_table', { op: 'create', column: false }], ['rename_table', { op: 'rename', column: false }],
]);

/** Keyword-argument names of the call opened at `open`. False when a positional or `**` argument is present. */
function kwargsInto(lx: LexResult, open: number, into: string[]): boolean {
  let whole = true;
  const args = splitArgs(lx, open) ?? [];
  for (const [from] of args) {
    const name = idAt(lx.toks, from);
    if (name !== undefined && isP(lx.toks, from + 1, '=') && !isP(lx.toks, from + 2, '=')) into.push(name); else whole = false;
  }
  return whole && args.length > 0;
}

function scanPython(s: Scan): void {
  const lx = s.lx;
  const { toks, match } = lx;
  const models = s.lookup.get('sqlalchemy');

  for (let i = 0; i < toks.length; i++) {
    const first = i === 0 || toks[i].line !== toks[i - 1].line;
    const id = idAt(toks, i);
    if (!first || (id !== 'import' && id !== 'from')) continue;
    // The statement ends with its line, or with the parenthesis a multi-line import opens on it.
    let parenEnd = -1;
    for (let j = i + 1; j < toks.length && j < i + 4000 && (toks[j].line === toks[i].line || j <= parenEnd); j++) {
      spend(lx, 1);
      const t = toks[j];
      if (isP(toks, j, '(') && parenEnd < 0) parenEnd = match[j];
      if (t.k !== 'id' || t.t === 'import' || t.t === 'as') continue;
      s.modules.add(t.t);
      if (idAt(toks, j + 1) !== 'as') s.imported.add(t.t);
    }
  }
  const usesSqlAlchemy = s.modules.has('sqlalchemy') || s.modules.has('flask_sqlalchemy') || s.modules.has('sqlmodel');
  const sessionLike = (i: number): boolean => (idAt(toks, i) ?? '').toLowerCase().endsWith('session');
  /** Index of the entity identifier when the argument range is exactly `Entity` or `ns.Entity`. */
  const entityArg = (a: [number, number] | undefined): number =>
    !a ? -1 : a[1] === a[0] + 1 && toks[a[0]].k === 'id' ? a[0] : a[1] === a[0] + 3 && isP(toks, a[0] + 1, '.') ? a[0] + 2 : -1;
  /** Columns named by `.filter_by(k=v)` / `.values(k=v)` chained after `p`. Returns whether `.values` was whole. */
  const chained = (p: number, columns: string[]): boolean => {
    let values = false;
    for (const call of chain(lx, p)) {
      if (call.name === 'filter_by') kwargsInto(lx, call.open, columns);
      else if (call.name === 'values') values = kwargsInto(lx, call.open, columns);
    }
    return values;
  };

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.k === 'str') { sqlLiteral(s, i); continue; }
    if (t.k !== 'id') continue;

    if (models && isP(toks, i + 1, '.') && idAt(toks, i + 2) !== undefined) {
      const ent = resolve(s, 'sqlalchemy', i);
      if (ent && ent !== 'ambiguous') {
        const member = toks[i + 2].t;
        if (member === 'query' && !isP(toks, i + 3, '(')) {
          // Flask-SQLAlchemy `Model.query.filter_by(...)`
          const columns: string[] = [];
          chained(i + 3, columns);
          emitOn(s, i, ent, 'sqlalchemy', 'read', columns, false);
        } else if (!isP(toks, i + 3, '(') && hasField(s, ent, member)) {
          emitOn(s, i, ent, 'sqlalchemy', 'read', [member], true);
        }
      }
    }
    if (!isP(toks, i + 1, '(') || match[i + 1] < 0) continue;
    const open = i + 1;
    const close = match[open];
    const method = isP(toks, i - 1, '.');
    const args = splitArgs(lx, open) ?? [];
    const fn = t.t;

    // ── Alembic: `op.drop_column('table', 'column')` ──
    const alembic = method && idAt(toks, i - 2) === 'op' ? ALEMBIC_DDL.get(fn) : undefined;
    if (alembic) {
      const table = args[0] && args[0][1] === args[0][0] + 1 ? strAt(toks, args[0][0]) : undefined;
      if (!isPlainName(table)) { unresolved(s, i, 'sqlalchemy', 'dynamic-name'); continue; }
      const col = args[1] && args[1][1] === args[1][0] + 1 ? strAt(toks, args[1][0]) : undefined;
      const spec = alembic;
      emit(s, {
        table, access: 'ddl', op: spec.op, line: t.line, orm: 'sqlalchemy',
        confidence: !spec.column || isPlainName(col) ? 'resolved' : 'partial',
        ...(spec.column && isPlainName(col) ? { columns: [col] } : !spec.column ? { columns: [] } : {}),
      });
      continue;
    }
    if (!models && !usesSqlAlchemy) continue;

    // ── `session.query(Model, …)` ──
    if (method && fn === 'query') {
      for (const a of args) {
        const ent = resolve(s, 'sqlalchemy', entityArg(a));
        if (!ent) continue;
        const columns: string[] = [];
        chained(close + 1, columns);
        emitOn(s, i, ent, 'sqlalchemy', 'read', columns, false);
      }
      continue;
    }
    // ── `select(Model)`, `insert(Model).values(...)`, `update(Model)`, `delete(Model)` ──
    const statement = SA_STATEMENT.get(fn);
    if (statement && (!method || SA_NAMESPACES.has(idAt(toks, i - 2) ?? ''))) {
      const ent = resolve(s, 'sqlalchemy', entityArg(args[0]));
      if (ent) {
        const columns: string[] = [];
        const values = chained(close + 1, columns);
        emitOn(s, i, ent, 'sqlalchemy', statement, columns, fn === 'delete' || ((fn === 'insert' || fn === 'update') && values));
        continue;
      }
    }
    if (!method || !sessionLike(i - 2)) continue;
    // ── `session.get(Model, id)`, `session.add(Model(col=...))` ──
    if (fn === 'get') {
      const ent = resolve(s, 'sqlalchemy', entityArg(args[0]));
      if (ent) emitOn(s, i, ent, 'sqlalchemy', 'read', [], false);
    } else if (fn === 'add' || fn === 'merge' || fn === 'delete') {
      const ctor = idAt(toks, open + 1) !== undefined && isP(toks, open + 2, '(') && match[open + 2] === close - 1 ? resolve(s, 'sqlalchemy', open + 1) : undefined;
      if (ctor && fn !== 'delete') {
        const columns: string[] = [];
        emitOn(s, i, ctor, 'sqlalchemy', 'write', columns, kwargsInto(lx, open + 2, columns));
      } else if (usesSqlAlchemy) unresolved(s, i, 'sqlalchemy', 'untyped-object');
    }
  }
}

// ============================================================================
// JAVA: JPA, Spring Data repositories
// ============================================================================

/** A repository call the file makes, kept until every repository interface in the repo is known. */
interface PendingRepoCall { type: string; method: string; line: number }
export interface RepoDecl { type: string; entity: DatastoreEntity | 'ambiguous' | undefined }

const SPRING_CRUD = new Map<string, { access: DatastoreAccessClass; complete: boolean }>([
  ['save', { access: 'write', complete: false }], ['saveAll', { access: 'write', complete: false }],
  ['saveAndFlush', { access: 'write', complete: false }], ['saveAllAndFlush', { access: 'write', complete: false }],
  ['delete', { access: 'write', complete: true }], ['deleteAll', { access: 'write', complete: true }],
  ['deleteAllInBatch', { access: 'write', complete: true }], ['deleteInBatch', { access: 'write', complete: true }],
  ['findAll', { access: 'read', complete: false }], ['findOne', { access: 'read', complete: false }],
  ['getOne', { access: 'read', complete: false }], ['count', { access: 'read', complete: true }],
]);
const DERIVED_READ = ['find', 'read', 'get', 'query', 'search', 'stream'];
const DERIVED_COUNT = ['count', 'exists'];
const DERIVED_WRITE = ['delete', 'remove'];
/** Method-name prefixes that can be a repository call; `get`/`read` are too common on other objects to keep. */
const PENDING_PREFIX = ['find', 'save', 'delete', 'exists', 'count', 'remove'];
/** Spring Data predicate keywords, longest first. */
const DERIVED_OPERATORS = [
  'GreaterThanEqual', 'LessThanEqual', 'NotContaining', 'AllIgnoreCase', 'StartingWith', 'GreaterThan', 'StartsWith',
  'EndingWith', 'Containing', 'IgnoreCase', 'IsNotNull', 'LessThan', 'Contains', 'EndsWith', 'Between', 'NotNull',
  'IsFalse', 'NotLike', 'Before', 'Equals', 'IsNull', 'IsTrue', 'After', 'False', 'IsNot', 'NotIn', 'Like', 'Null',
  'True', 'Not', 'In', 'Is',
];

/** Steps to read the repository method names one file calls. */
const MAX_CALL_STEPS = 2_000_000;
/** Longest derived-query predicate read. */
const MAX_PREDICATE = 200;

const isUpper = (c: number): boolean => c >= 65 && c <= 90;

interface CapitalizedFields { byName: ReadonlyMap<string, string>; /** The lengths the names have, longest first. */ lengths: readonly number[] }
const capitalizedNames = new WeakMap<readonly string[], CapitalizedFields>();
/** Each field by its capitalized name; the first of two that differ only there. Kept per list. */
function capitalized(fields: readonly string[]): CapitalizedFields {
  let caps = capitalizedNames.get(fields);
  if (!caps) {
    const byName = new Map<string, string>();
    for (const f of fields) { const cap = f.charAt(0).toUpperCase() + f.slice(1); if (cap && !byName.has(cap)) byName.set(cap, f); }
    const lengths = [...new Set([...byName.keys()].map(n => n.length))].sort((a, b) => b - a);
    capitalizedNames.set(fields, caps = { byName, lengths });
  }
  return caps;
}

/** Steps to read one repository method name at most: each part of it is tried against each field length. */
function methodSteps(method: string, fields: readonly string[]): number {
  return 1 + ((Math.min(method.length, MAX_PREDICATE) * capitalized(fields).lengths.length) >> 3);
}

/**
 * Field names a Spring Data derived-query predicate (`EmailAndLegacyIdIn`) names. Undefined when
 * any part is not a known field of the entity followed by known keywords: never a partial guess.
 */
function derivedColumns(predicate: string, fields: readonly string[]): string[] | undefined {
  if (predicate.length === 0 || predicate.length > MAX_PREDICATE) return undefined;
  const caps = capitalized(fields);
  const out: string[] = [];
  const orderAt = predicate.indexOf('OrderBy');
  const sections = orderAt > 0 ? [predicate.slice(0, orderAt), predicate.slice(orderAt + 7)] : [predicate];
  for (let n = 0; n < sections.length; n++) {
    let rest = sections[n];
    while (rest.length > 0) {
      // The longest field name the rest starts with.
      const length = caps.lengths.find(n => n <= rest.length && caps.byName.has(rest.slice(0, n)));
      if (length === undefined) return undefined;
      out.push(caps.byName.get(rest.slice(0, length))!);
      rest = rest.slice(length);
      for (let k = 0; k < 3; k++) {
        const words = n === 0 ? DERIVED_OPERATORS : ['Desc', 'Asc'];
        const op = words.find(o => rest.startsWith(o) && (rest.length === o.length || isUpper(rest.charCodeAt(o.length))));
        if (!op) break;
        rest = rest.slice(op.length);
      }
      if (rest.length === 0) break;
      if (n === 0 && rest.startsWith('And')) rest = rest.slice(3);
      else if (n === 0 && rest.startsWith('Or')) rest = rest.slice(2);
      else if (n === 0) return undefined;
      if (n === 0 && rest.length === 0) return undefined;
    }
  }
  return out;
}

/** What a Spring Data repository method does to its entity's table. Undefined: not a repository method shape. */
export function repositoryMethodAccess(method: string, fields: readonly string[]): { access: DatastoreAccessClass; columns: string[]; complete: boolean } | undefined {
  const crud = SPRING_CRUD.get(method);
  if (crud) return { ...crud, columns: [] };
  const prefix = [...DERIVED_READ, ...DERIVED_COUNT, ...DERIVED_WRITE, 'save'].find(p => method.startsWith(p));
  if (!prefix) return undefined;
  const access: DatastoreAccessClass = DERIVED_WRITE.includes(prefix) || prefix === 'save' ? 'write' : 'read';
  const by = method.indexOf('By', prefix.length);
  // `findById` and its family name the @Id attribute, whatever the field is called.
  if (by < 0 || method.endsWith('ById') || method.endsWith('ByIdIn') || !isUpper(method.charCodeAt(by + 2))) return { access, columns: [], complete: false };
  const columns = derivedColumns(method.slice(by + 2), fields);
  if (!columns) return { access, columns: [], complete: false };
  // A read returns whole entities, so its predicate columns are not everything it reads.
  return { access, columns, complete: !DERIVED_READ.includes(prefix) };
}

function scanJava(s: Scan, decls: RepoDecl[], pending: PendingRepoCall[]): void {
  const lx = s.lx;
  const { toks, match } = lx;
  const jpa = s.lookup.get('jpa');
  /** `Type name` declarations in this file: a field, a parameter or a local. `''`: two types share the name. */
  const varType = new Map<string, string>();
  for (let i = 0; i + 2 < toks.length; i++) {
    const type = idAt(toks, i);
    const name = idAt(toks, i + 1);
    const after = toks[i + 2];
    if (type === undefined || name === undefined || after.k !== 'p' || !isUpper(type.charCodeAt(0))) continue;
    if (after.t !== ';' && after.t !== ',' && after.t !== ')' && after.t !== '=') continue;
    const had = varType.get(name);
    varType.set(name, had === undefined || had === type ? type : '');
  }

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.k === 'str') { sqlLiteral(s, i); continue; }
    if (t.k !== 'id') continue;

    // ── `interface UserRepository extends JpaRepository<User, Long> { … }` ──
    if (t.t === 'interface' && idAt(toks, i + 1) !== undefined && jpa) {
      let open = i + 2;
      let entityAt = -1;
      for (; open < toks.length && open < i + 80 && !isP(toks, open, '{'); open++) {
        if (entityAt < 0 && isP(toks, open, '<') && (idAt(toks, open - 1) ?? '').endsWith('Repository')) entityAt = open + 1;
      }
      const ent = entityAt > 0 ? resolve(s, 'jpa', entityAt, false) : undefined;
      if (!ent || !isP(toks, open, '{') || match[open] < 0) continue;
      decls.push({ type: toks[i + 1].t, entity: ent });
      // Declared query methods: each is a use of the fields its name spells.
      let queryAnnotated = false;
      for (let j = open + 1; j < match[open]; j++) {
        if (isP(toks, j, '{') && match[j] > j) { j = match[j]; queryAnnotated = false; continue; }
        if (isP(toks, j, ';')) { queryAnnotated = false; continue; }
        if (isP(toks, j, '@') && idAt(toks, j + 1) === 'Query') { queryAnnotated = true; continue; }
        if (toks[j].k === 'str') { sqlLiteral(s, j); continue; }
        if (toks[j].k !== 'id' || !isP(toks, j + 1, '(') || isP(toks, j - 1, '@') || isP(toks, j - 1, '.')) continue;
        if (match[j + 1] > j) {
          if (!queryAnnotated && ent !== 'ambiguous') {
            spend(lx, methodSteps(toks[j].t, namesOf(ent)));
            const use = repositoryMethodAccess(toks[j].t, namesOf(ent));
            if (use) emitOn(s, j, ent, 'jpa', use.access, use.columns, use.complete);
          }
          for (let k = j + 2; k < match[j + 1]; k++) if (toks[k].k === 'str') sqlLiteral(s, k);
          j = match[j + 1];
        }
      }
      i = match[open];
      continue;
    }
    if (!isP(toks, i + 1, '(') || !isP(toks, i - 1, '.')) continue;
    const open = i + 1;
    const recvType = varType.get(idAt(toks, i - 2) ?? '');

    // ── EntityManager ──
    if ((t.t === 'find' || t.t === 'getReference') && jpa && isP(toks, open + 2, '.') && idAt(toks, open + 3) === 'class') {
      const ent = resolve(s, 'jpa', open + 1, false);
      if (ent) { emitOn(s, i, ent, 'jpa', 'read', [], false); continue; }
    }
    if (recvType === 'EntityManager' && (t.t === 'persist' || t.t === 'merge' || t.t === 'remove' || t.t === 'refresh')) {
      unresolved(s, i, 'jpa', 'untyped-object');
      continue;
    }
    if (recvType && PENDING_PREFIX.some(p => t.t.startsWith(p)) && pending.length < MAX_SITES_PER_FILE) {
      pending.push({ type: recvType, method: t.t, line: t.line });
    }
  }
}

// ============================================================================
// FILES THAT USE A LIBRARY OUTSIDE THE PATTERN TABLE
// ============================================================================

/** JS module specifiers of data-access libraries this scan has no patterns for. */
const JS_OTHER = ['sequelize', 'knex', 'mongoose', '@mikro-orm/core', 'kysely', 'objection', 'pg', 'mysql', 'mysql2', 'better-sqlite3', 'sqlite3', 'node:sqlite', 'mongodb', 'bookshelf', 'waterline', 'postgres', 'ioredis', 'redis'];
const PY_OTHER = ['peewee', 'tortoise', 'pony', 'psycopg', 'psycopg2', 'asyncpg', 'pymysql', 'sqlite3', 'pymongo', 'mongoengine', 'redis'];
/** By extension: text that an import of the library contains. Checked with `includes`, never a regex. */
const TEXT_NEEDLES: Record<string, ReadonlyArray<readonly [needle: string, library: string]>> = {
  '.java': [['import org.jooq', 'jooq'], ['import java.sql.', 'jdbc'], ['import org.apache.ibatis', 'mybatis'], ['import org.mybatis', 'mybatis'], ['import org.springframework.jdbc', 'spring-jdbc']],
  '.kt': [['import org.jetbrains.exposed', 'exposed'], ['import org.jooq', 'jooq'], ['import java.sql.', 'jdbc'], ['import jakarta.persistence', 'jpa (kotlin)'], ['import javax.persistence', 'jpa (kotlin)'], ['import org.springframework.data', 'spring-data (kotlin)']],
  '.go': [['"database/sql"', 'database/sql'], ['"gorm.io/gorm"', 'gorm'], ['"github.com/jmoiron/sqlx"', 'sqlx'], ['"github.com/jackc/pgx', 'pgx'], ['"entgo.io/ent', 'ent'], ['"github.com/uptrace/bun"', 'bun']],
  '.rb': [['ActiveRecord::', 'activerecord'], ['< ApplicationRecord', 'activerecord'], ['Sequel.', 'sequel']],
  '.cs': [['using Microsoft.EntityFrameworkCore', 'entity-framework'], ['using Dapper', 'dapper'], ['using System.Data', 'ado.net'], ['using Npgsql', 'npgsql']],
  '.php': [['Illuminate\\Database', 'eloquent'], ['Doctrine\\ORM', 'doctrine'], ['new PDO(', 'pdo']],
  '.rs': [['diesel::', 'diesel'], ['sqlx::', 'sqlx'], ['sea_orm::', 'sea-orm'], ['rusqlite::', 'rusqlite'], ['tokio_postgres::', 'tokio-postgres']],
};
const TEXT_EXT = new Set(Object.keys(TEXT_NEEDLES));

function otherLibrary(raw: string, ext: string, s: Scan | undefined): string | undefined {
  if (s && JS_EXT.has(ext)) {
    for (const m of s.modules) {
      const hit = JS_OTHER.find(lib => m === lib || m.startsWith(lib + '/'));
      if (hit) return hit;
    }
    return undefined;
  }
  if (s && PY_EXT.has(ext)) {
    const hit = PY_OTHER.find(lib => s.modules.has(lib));
    if (hit) return hit;
    return s.modules.has('django') && s.modules.has('db') ? 'django' : undefined;
  }
  for (const [needle, library] of (Object.hasOwn(TEXT_NEEDLES, ext) ? TEXT_NEEDLES[ext] : [])) if (raw.includes(needle)) return library;
  return undefined;
}

// ============================================================================
// PUBLIC API
// ============================================================================

export interface FileScan {
  sites: DatastoreSite[];
  library?: string;
  capped?: CapReason;
  decls: RepoDecl[];
  pending: PendingRepoCall[];
}

/** Is this a file the access scan reads at all? */
export function isDatastoreScannable(path: string): boolean {
  const ext = extname(path).toLowerCase();
  return JS_EXT.has(ext) || PY_EXT.has(ext) || TEXT_EXT.has(ext);
}

/** Scan one file's text. Pure: the same text and entities give the same sites. */
export function scanDatastoreSource(raw: string, rel: string, lookup: EntityLookup): FileScan {
  const ext = extname(rel).toLowerCase();
  const out: FileScan = { sites: [], decls: [], pending: [] };
  const lang = langOf(ext);
  if (!lang || lang === 'prisma') {
    const library = otherLibrary(raw, ext, undefined);
    return library ? { ...out, library } : out;
  }
  const lx = lex(raw, lang);
  const s: Scan = { rel, lx, lookup, sites: out.sites, siteCapHit: false, columns: 0, imported: new Set(), modules: new Set() };
  let outOfSteps = false;
  try {
    if (lang === 'js') scanJs(s);
    else if (lang === 'py') scanPython(s);
    else scanJava(s, out.decls, out.pending);
  } catch (error) {
    if (!(error instanceof ScanLimitError)) throw error;
    outOfSteps = true;
  }
  const library = otherLibrary(raw, ext, s);
  if (library) out.library = library;
  if (lx.truncated) out.capped = 'token-cap';
  else if (outOfSteps) out.capped = 'work-cap';
  else if (s.siteCapHit) out.capped = 'site-cap';
  return out;
}

/** Turn the Java repository calls of every file into sites, now that each repository's entity is known. */
export function resolveRepositoryCalls(files: ReadonlyArray<{ rel: string; scan: FileScan }>, known: readonly RepoDecl[] = []): void {
  const byType = new Map<string, Resolved>();
  for (const f of [{ scan: { decls: known } }, ...files]) {
    for (const d of f.scan.decls) {
      const had = byType.get(d.type);
      byType.set(d.type, had === undefined || had === d.entity ? d.entity : 'ambiguous');
    }
  }
  for (const f of files) {
    let steps = MAX_CALL_STEPS;
    for (const call of f.scan.pending) {
      const ent = byType.get(call.type);
      if (!ent || f.scan.sites.length >= MAX_SITES_PER_FILE) continue;
      if (ent === 'ambiguous') { f.scan.sites.push({ file: f.rel, line: call.line, orm: 'jpa', confidence: 'unresolvable', reason: 'ambiguous-model' }); continue; }
      if ((steps -= methodSteps(call.method, namesOf(ent))) < 0) { f.scan.capped ??= 'work-cap'; break; }
      const use = repositoryMethodAccess(call.method, namesOf(ent));
      if (!use) continue;
      f.scan.sites.push({
        table: ent.name, access: use.access, file: f.rel, line: call.line, orm: 'jpa',
        confidence: use.complete ? 'resolved' : 'partial',
        ...(use.columns.length > 0 || use.complete ? { columns: [...new Set(use.columns)].sort() } : {}),
      });
    }
    f.scan.sites.sort((a, b) => a.line - b.line);
  }
}

/**
 * Extract the datastore access index of a repository: entities from the schema inventory's files,
 * then the access sites of every scannable file. Deterministic: output order is input order.
 *
 * @param filePaths absolute paths
 * @param rootDir   root that output paths are relative to
 * @param schemas   the schema inventory (`extractSchemas`), which names the files that hold models
 */
export async function extractDatastoreAccess(
  filePaths: readonly string[],
  rootDir: string,
  schemas: readonly SchemaTable[],
  onOversized?: OversizedFileObserver,
): Promise<DatastoreAccessIndex> {
  const schemaFiles = new Set(schemas.map(t => t.file));
  const relOf = (p: string): string => relative(rootDir, p).split('\\').join('/');
  const modelPaths = filePaths.filter(p => schemaFiles.has(relative(rootDir, p)) || schemaFiles.has(relOf(p)));
  const cappedModels = new Set<string>();
  const entities = (await mapFilesBounded(modelPaths, async (p): Promise<DatastoreEntity[]> => {
    const raw = await readSourceCapped(p, undefined, onOversized);
    return raw === null ? [] : bindEntities(raw, extname(p).toLowerCase(), relOf(p), () => cappedModels.add(relOf(p)));
  })).flat();
  const lookup = buildEntityLookup(entities);

  const scanPaths = filePaths.filter(isDatastoreScannable);
  const scans = await mapFilesBounded(scanPaths, async (p): Promise<{ rel: string; scan: FileScan }> => {
    const rel = relOf(p);
    const raw = await readSourceCapped(p, undefined, onOversized);
    return { rel, scan: raw === null ? { sites: [], decls: [], pending: [], capped: 'too-large' } : scanDatastoreSource(raw, rel, lookup) };
  });
  resolveRepositoryCalls(scans);

  const index: DatastoreAccessIndex = { version: 1, entities, sites: [], notScanned: [], capped: [], repositories: [] };
  let columns = 0;
  for (const { rel, scan } of scans) {
    for (const d of scan.decls) if (d.entity && d.entity !== 'ambiguous' && d.entity.ident) index.repositories.push({ type: d.type, ident: d.entity.ident, file: rel });
    const held = scan.sites.reduce((n, site) => n + (site.columns?.length ?? 0), 0);
    const fits = index.sites.length + scan.sites.length <= MAX_INDEX_SITES && columns + held <= MAX_INDEX_COLUMNS;
    if (fits) { columns += held; for (const site of scan.sites) index.sites.push(site); }
    if (scan.library) index.notScanned.push({ file: rel, library: scan.library });
    if (!fits) index.capped.push({ file: rel, reason: 'index-cap' });
    else if (scan.capped) index.capped.push({ file: rel, reason: scan.capped });
    else if (cappedModels.delete(rel)) index.capped.push({ file: rel, reason: 'work-cap' });
  }
  // A model file that is not itself scanned for access (a Prisma schema).
  for (const { file } of index.capped) cappedModels.delete(file);
  for (const rel of [...cappedModels].sort()) index.capped.push({ file: rel, reason: 'work-cap' });
  return index;
}
