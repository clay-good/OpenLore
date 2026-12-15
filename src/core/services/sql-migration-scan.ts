/**
 * Dropped and narrowed tables and columns in a raw SQL migration (change: add-datastore-access-graph).
 *
 * A closed, pattern-based reader, not a SQL parser. It recognizes the statements that remove or
 * narrow something code may still use (`DROP TABLE`, `ALTER TABLE … DROP COLUMN`, a column rename,
 * a type change, `SET NOT NULL`) and a closed list of statements that do neither. Every other
 * statement is counted as NOT ASSESSED: an unread statement is never treated as safe.
 *
 * The text is untrusted. It is lexed in one linear pass (no regular expression over the file), a
 * statement and token cap bounds the work, and nothing is executed or sent anywhere.
 */

import { isPlainName } from '../analyzer/datastore-access.js';

export type MigrationTargetKind = 'dropped' | 'renamed' | 'narrowed' | 'type-changed';

export interface SqlMigrationTarget {
  kind: MigrationTargetKind;
  table: string;
  /** Absent for a table-level target. */
  column?: string;
  line: number;
}

export interface SqlMigrationScan {
  targets: SqlMigrationTarget[];
  /** Statements this reader could not classify, with the reason. */
  notAssessed: Array<{ line: number; reason: string }>;
  /** Statements read, rollback sections excluded. */
  statements: number;
  /** Statements inside a marked rollback section (`-- +goose Down`, `-- migrate:down`): not read as targets. */
  rollbackStatements: number;
  /** The statement cap was reached: the rest of the file was not read. */
  truncated: boolean;
}

/** Statements read from one file. */
export const MAX_SQL_STATEMENTS = 20_000;
/** Tokens kept for one statement; a longer statement keeps its head, which is where the verb is. */
const MAX_STATEMENT_TOKENS = 4_000;

interface SqlTok { t: string; line: number; quoted?: boolean; word: boolean }

const ROLLBACK_MARKERS = ['+goose down', 'migrate:down', '+migrate down', '@undo'];
const FORWARD_MARKERS = ['+goose up', 'migrate:up', '+migrate up'];

/** Statement heads that neither drop nor narrow a table or column. */
const OTHER_HEADS = new Set([
  'CREATE', 'INSERT', 'UPDATE', 'DELETE', 'SELECT', 'WITH', 'SET', 'BEGIN', 'COMMIT', 'START', 'END', 'ROLLBACK', 'SAVEPOINT',
  'RELEASE', 'COMMENT', 'GRANT', 'REVOKE', 'ANALYZE', 'VACUUM', 'USE', 'LOCK', 'UNLOCK', 'REINDEX', 'PRAGMA', 'EXPLAIN', 'SHOW',
  'TRUNCATE', 'DELIMITER', 'REFRESH', 'CLUSTER',
]);
/** `DROP <this>` removes no table or column. */
const DROP_OTHER = new Set(['INDEX', 'VIEW', 'MATERIALIZED', 'SEQUENCE', 'TYPE', 'TRIGGER', 'FUNCTION', 'PROCEDURE', 'EXTENSION', 'POLICY', 'ROLE', 'USER', 'RULE', 'AGGREGATE', 'DOMAIN', 'EVENT']);
/** `ALTER <this>` changes no table or column shape. */
const ALTER_OTHER = new Set(['INDEX', 'SEQUENCE', 'VIEW', 'MATERIALIZED', 'ROLE', 'USER', 'DEFAULT', 'FUNCTION', 'PROCEDURE', 'EXTENSION', 'DATABASE', 'SYSTEM', 'POLICY', 'TRIGGER', 'PUBLICATION', 'SUBSCRIPTION']);
/** `ALTER TABLE t DROP <this>` drops something that is not a column. */
const DROP_NOT_COLUMN = new Set(['CONSTRAINT', 'INDEX', 'KEY', 'PRIMARY', 'FOREIGN', 'CHECK', 'PARTITION', 'UNIQUE']);
/** `ALTER TABLE t <this> …` actions that neither drop nor narrow. */
const ACTION_OTHER = new Set(['ADD', 'ENABLE', 'DISABLE', 'OWNER', 'VALIDATE', 'CLUSTER', 'REPLICA', 'FORCE', 'NO', 'INHERIT', 'ENGINE', 'AUTO_INCREMENT', 'COMMENT', 'CONVERT', 'ALGORITHM', 'ORDER']);

const isWordChar = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127;

/** Is this path a rollback script by its name alone (`x.down.sql`, `down.sql`, Flyway `U1__x.sql`)? */
export function isRollbackSqlPath(path: string): boolean {
  const name = (path.split('/').pop() ?? '').toLowerCase();
  if (name.endsWith('.down.sql') || name === 'down.sql' || name.endsWith('_down.sql') || name.endsWith('.undo.sql')) return true;
  // Flyway undo migration: `U<version>__description.sql`.
  if (name.charCodeAt(0) === 117 && name.includes('__')) {
    const version = name.slice(1, name.indexOf('__'));
    if (version.length > 0 && [...version].every(ch => (ch >= '0' && ch <= '9') || ch === '.' || ch === '_')) return true;
  }
  return path.toLowerCase().split('/').slice(0, -1).some(seg => seg === 'down' || seg === 'rollback' || seg === 'undo');
}

export function scanSqlMigration(text: string): SqlMigrationScan {
  const out: SqlMigrationScan = { targets: [], notAssessed: [], statements: 0, rollbackStatements: 0, truncated: false };
  const n = text.length;
  let i = 0;
  let line = 1;
  let rollback = false;
  let stmt: SqlTok[] = [];
  /** Whether the statement being collected began inside a rollback section. */
  let stmtRollback = false;
  let count = 0;

  const push = (tok: SqlTok): void => {
    if (stmt.length === 0) stmtRollback = rollback;
    if (stmt.length < MAX_STATEMENT_TOKENS) stmt.push(tok);
  };
  const flush = (): void => {
    if (stmt.length === 0) return;
    count++;
    if (stmtRollback) out.rollbackStatements++;
    else { out.statements++; classify(stmt, out); }
    stmt = [];
  };

  while (i < n) {
    if (count >= MAX_SQL_STATEMENTS) { out.truncated = true; stmt = []; break; }
    const c = text.charCodeAt(i);
    if (c === 10) { line++; i++; continue; }
    if (c <= 32) { i++; continue; }
    // `-- comment`: may carry a migration tool's direction marker.
    if (c === 45 && text.charCodeAt(i + 1) === 45) {
      const nl = text.indexOf('\n', i);
      const end = nl === -1 ? n : nl;
      const comment = text.slice(i, Math.min(end, i + 200)).toLowerCase();
      if (ROLLBACK_MARKERS.some(m => comment.includes(m))) { flush(); rollback = true; }
      else if (FORWARD_MARKERS.some(m => comment.includes(m))) { flush(); rollback = false; }
      i = end;
      continue;
    }
    if (c === 47 && text.charCodeAt(i + 1) === 42) {
      const close = text.indexOf('*/', i + 2);
      const end = close === -1 ? n : close + 2;
      for (let j = i; j < end; j++) if (text.charCodeAt(j) === 10) line++;
      i = end;
      continue;
    }
    // String literal: one opaque token. `''` is an escaped quote.
    if (c === 39) {
      const at = line;
      let j = i + 1;
      while (j < n) {
        const d = text.charCodeAt(j);
        if (d === 10) line++;
        if (d === 39) { if (text.charCodeAt(j + 1) === 39) { j += 2; continue; } break; }
        j++;
      }
      push({ t: "''", line: at, word: false });
      i = Math.min(j + 1, n);
      continue;
    }
    // Dollar-quoted body (`$$ … $$`, `$tag$ … $tag$`): one opaque token.
    if (c === 36) {
      let j = i + 1;
      while (j < n && j < i + 64 && isWordChar(text.charCodeAt(j)) && text.charCodeAt(j) !== 36) j++;
      if (text.charCodeAt(j) === 36) {
        const tag = text.slice(i, j + 1);
        const close = text.indexOf(tag, j + 1);
        const end = close === -1 ? n : close + tag.length;
        const at = line;
        for (let k = i; k < end; k++) if (text.charCodeAt(k) === 10) line++;
        push({ t: '$$', line: at, word: false });
        i = end;
        continue;
      }
    }
    // Quoted identifier: "name", `name`, [name].
    if (c === 34 || c === 96 || c === 91) {
      const closer = c === 91 ? 93 : c;
      let j = i + 1;
      while (j < n && text.charCodeAt(j) !== closer && text.charCodeAt(j) !== 10) j++;
      push({ t: text.slice(i + 1, j), line, quoted: true, word: true });
      i = Math.min(j + 1, n);
      continue;
    }
    if (c === 59) { flush(); i++; continue; }
    if (isWordChar(c)) {
      let j = i + 1;
      while (j < n && isWordChar(text.charCodeAt(j))) j++;
      push({ t: text.slice(i, j), line, word: true });
      i = j;
      continue;
    }
    push({ t: text[i], line, word: false });
    i++;
  }
  if (!out.truncated) flush();
  return out;
}

/** A keyword as it may appear in a reason: repository text is shown only when it is a short plain word. */
const shown = (k: string): string => (k.length <= 24 && isPlainName(k) ? k : '…');

/** Uppercased keyword at `i`, or `''` for a quoted identifier, punctuation or the end. */
const kw = (s: readonly SqlTok[], i: number): string => {
  const t = s[i];
  return t && t.word && !t.quoted ? t.t.toUpperCase() : '';
};

/** Read `[schema.]name` at `i`. Returns the name and the index after it, or undefined. */
function readName(s: readonly SqlTok[], i: number): { name: string; next: number } | undefined {
  let t = s[i];
  if (!t || !t.word) return undefined;
  let next = i + 1;
  while (s[next] && s[next].t === '.' && !s[next].word && s[next + 1]?.word) { t = s[next + 1]; next += 2; }
  return isPlainName(t.t) ? { name: t.t, next } : undefined;
}

/** Skip `IF EXISTS` / `IF NOT EXISTS` at `i`. */
function skipIfExists(s: readonly SqlTok[], i: number): number {
  if (kw(s, i) !== 'IF') return i;
  return kw(s, i + 1) === 'NOT' ? i + 3 : i + 2;
}

function classify(s: readonly SqlTok[], out: SqlMigrationScan): void {
  const line = s[0].line;
  const unknown = (reason: string, at = line): void => { out.notAssessed.push({ line: at, reason }); };
  const head = kw(s, 0);
  const second = kw(s, 1);

  if (head === 'DROP') {
    if (second !== 'TABLE') {
      if (!DROP_OTHER.has(second)) unknown(`DROP ${shown(second)} is not read`);
      return;
    }
    let i = skipIfExists(s, 2);
    for (;;) {
      const name = readName(s, i);
      if (!name) { unknown('DROP TABLE names a table this reader cannot read'); return; }
      out.targets.push({ kind: 'dropped', table: name.name, line: s[i].line });
      i = name.next;
      if (s[i] && s[i].t === ',' && !s[i].word) { i++; continue; }
      break;
    }
    const tail = kw(s, i);
    if (i < s.length && tail !== 'CASCADE' && tail !== 'RESTRICT') unknown('DROP TABLE has a clause this reader does not know');
    return;
  }

  if (head === 'RENAME' && second === 'TABLE') {
    const name = readName(s, 2);
    if (name && kw(s, name.next) === 'TO') out.targets.push({ kind: 'renamed', table: name.name, line });
    else unknown('RENAME TABLE is not in a form this reader knows');
    return;
  }

  if (head === 'ALTER') {
    if (second !== 'TABLE') {
      if (!ALTER_OTHER.has(second)) unknown(`ALTER ${shown(second)} is not read`);
      return;
    }
    let i = skipIfExists(s, 2);
    if (kw(s, i) === 'ONLY') i++;
    const table = readName(s, i);
    if (!table) { unknown('ALTER TABLE names a table this reader cannot read'); return; }
    // Actions are separated by top-level commas.
    let from = table.next;
    let depth = 0;
    for (let k = table.next; k <= s.length; k++) {
      const t = s[k];
      if (t && !t.word) { if (t.t === '(') depth++; else if (t.t === ')') depth--; }
      if (k < s.length && !(t && !t.word && t.t === ',' && depth === 0)) continue;
      if (k > from) alterAction(s.slice(from, k), table.name, out);
      from = k + 1;
    }
    if (table.next >= s.length) unknown('ALTER TABLE has no action');
    return;
  }

  if (!OTHER_HEADS.has(head)) unknown(`${shown(head)} statement is not read`);
}

function alterAction(a: readonly SqlTok[], table: string, out: SqlMigrationScan): void {
  const line = a[0].line;
  const unknown = (reason: string): void => { out.notAssessed.push({ line, reason }); };
  const verb = kw(a, 0);
  let i = 1;
  const column = (): string | undefined => {
    if (kw(a, i) === 'COLUMN') i++;
    i = skipIfExists(a, i);
    const name = readName(a, i);
    if (!name) return undefined;
    i = name.next;
    return name.name;
  };

  if (verb === 'DROP') {
    if (DROP_NOT_COLUMN.has(kw(a, 1))) return;
    const explicit = kw(a, 1) === 'COLUMN';
    const col = column();
    const tail = kw(a, i);
    // `DROP name` with no COLUMN keyword is a column only when nothing else follows.
    if (col && (i >= a.length || tail === 'CASCADE' || tail === 'RESTRICT') && (explicit || a.length <= 3)) out.targets.push({ kind: 'dropped', table, column: col, line });
    else unknown('ALTER TABLE … DROP is not in a form this reader knows');
    return;
  }
  if (verb === 'RENAME') {
    if (kw(a, 1) === 'TO' || kw(a, 1) === 'AS') { out.targets.push({ kind: 'renamed', table, line }); return; }
    if (kw(a, 1) === 'CONSTRAINT' || kw(a, 1) === 'INDEX' || kw(a, 1) === 'KEY') return;
    const col = column();
    if (col && kw(a, i) === 'TO') out.targets.push({ kind: 'renamed', table, column: col, line });
    else unknown('ALTER TABLE … RENAME is not in a form this reader knows');
    return;
  }
  if (verb === 'ALTER') {
    const col = column();
    const next = kw(a, i);
    const after = kw(a, i + 1);
    if (!col) { unknown('ALTER TABLE … ALTER names a column this reader cannot read'); return; }
    if (next === 'TYPE' || (next === 'SET' && after === 'DATA')) out.targets.push({ kind: 'type-changed', table, column: col, line });
    else if (next === 'SET' && after === 'NOT' && kw(a, i + 2) === 'NULL') out.targets.push({ kind: 'narrowed', table, column: col, line });
    else if ((next === 'DROP' && (after === 'NOT' || after === 'DEFAULT' || after === 'IDENTITY' || after === 'EXPRESSION'))
      || (next === 'SET' && (after === 'DEFAULT' || after === 'STATISTICS' || after === 'STORAGE' || after === 'COMPRESSION'))
      || next === 'ADD') return;
    else unknown('ALTER TABLE … ALTER COLUMN is not in a form this reader knows');
    return;
  }
  if (verb === 'MODIFY') {
    const col = column();
    if (col) out.targets.push({ kind: 'type-changed', table, column: col, line });
    else unknown('ALTER TABLE … MODIFY names a column this reader cannot read');
    return;
  }
  if (verb === 'CHANGE') {
    const col = column();
    const to = readName(a, i);
    if (!col || !to) { unknown('ALTER TABLE … CHANGE is not in a form this reader knows'); return; }
    out.targets.push({ kind: col === to.name ? 'type-changed' : 'renamed', table, column: col, line });
    return;
  }
  if (!ACTION_OTHER.has(verb)) unknown(`ALTER TABLE … ${shown(verb)} is not read`);
}
