/**
 * Raw SQL migration reader (change: add-datastore-access-graph): what it names as a target, what
 * it knows is neither a drop nor a narrowing, and what it counts as not assessed.
 */
import { describe, it, expect } from 'vitest';
import { isRollbackSqlPath, MAX_SQL_STATEMENTS, scanSqlMigration } from './sql-migration-scan.js';

const targets = (sql: string) => scanSqlMigration(sql).targets.map(t => `${t.kind} ${t.table}${t.column ? `.${t.column}` : ''}@${t.line}`);

describe('scanSqlMigration', () => {
  it('names a dropped column, a dropped table, a type change and a NOT NULL narrowing', () => {
    const sql = [
      'ALTER TABLE invoices DROP COLUMN subtotal;',
      'DROP TABLE IF EXISTS "legacy_users" CASCADE;',
      'ALTER TABLE public.invoices ALTER COLUMN total TYPE integer;',
      'ALTER TABLE invoices ALTER COLUMN status SET NOT NULL;',
    ].join('\n');
    expect(targets(sql)).toEqual(['dropped invoices.subtotal@1', 'dropped legacy_users@2', 'type-changed invoices.total@3', 'narrowed invoices.status@4']);
    expect(scanSqlMigration(sql).notAssessed).toEqual([]);
    expect(scanSqlMigration(sql).statements).toBe(4);
  });

  it('reads several actions of one ALTER TABLE, quoted and MySQL forms, and renames', () => {
    expect(targets('ALTER TABLE `users` DROP COLUMN `a`, DROP b, ADD COLUMN c int, DROP CONSTRAINT fk_x;')).toEqual(['dropped users.a@1', 'dropped users.b@1']);
    expect(targets('ALTER TABLE users RENAME COLUMN email TO mail;\nALTER TABLE users RENAME TO people;\nRENAME TABLE a TO b;')).toEqual(['renamed users.email@1', 'renamed users@2', 'renamed a@3']);
    expect(targets('ALTER TABLE t MODIFY COLUMN n VARCHAR(10);\nALTER TABLE t CHANGE old new INT;\nALTER TABLE t CHANGE same same INT;')).toEqual(['type-changed t.n@1', 'renamed t.old@2', 'type-changed t.same@3']);
    expect(targets('DROP TABLE a, b;')).toEqual(['dropped a@1', 'dropped b@1']);
  });

  it('knows statements that neither drop nor narrow, and names no target for them', () => {
    const sql = [
      'CREATE TABLE users (id int, note text DEFAULT \'DROP TABLE x;\');',
      'CREATE INDEX i ON users (id);',
      'INSERT INTO users VALUES (1, \'ALTER TABLE users DROP COLUMN id\');',
      'ALTER TABLE users ADD COLUMN age int, ALTER COLUMN age SET DEFAULT 1, ALTER COLUMN age DROP NOT NULL;',
      'DROP INDEX i;',
      '-- DROP TABLE commented_out;',
      '/* ALTER TABLE users DROP COLUMN id; */',
      'COMMIT;',
    ].join('\n');
    const scan = scanSqlMigration(sql);
    expect(scan.targets).toEqual([]);
    expect(scan.notAssessed).toEqual([]);
    expect(scan.statements).toBe(6);
  });

  it('counts a statement it cannot read as not assessed, never as safe', () => {
    const scan = scanSqlMigration('DO $$ BEGIN ALTER TABLE users DROP COLUMN id; END $$;\nDROP SCHEMA app CASCADE;\nALTER TABLE users SET SCHEMA archive;\nEXEC sp_rename \'a\', \'b\';\nALTER TABLE users DROP COLUMN ok;');
    expect(scan.targets.map(t => t.column)).toEqual(['ok']);
    expect(scan.notAssessed).toEqual([
      { line: 1, reason: 'DO statement is not read' },
      { line: 2, reason: 'DROP SCHEMA is not read' },
      { line: 3, reason: 'ALTER TABLE … SET is not read' },
      { line: 4, reason: 'EXEC statement is not read' },
    ]);
  });

  it('counts a malformed migration as not assessed and keeps what it could read', () => {
    const scan = scanSqlMigration('ALTER TABLE users DROP COLUMN;\nDROP TABLE "bad name!";\nALTER TABLE;\nALTER TABLE users DROP COLUMN fine;\n\'unterminated string DROP TABLE t;');
    expect(scan.targets.map(t => `${t.table}.${t.column}`)).toEqual(['users.fine']);
    // Line 5 is a statement with no verb, and its string never ends: both are said.
    expect(scan.notAssessed.map(n => n.line)).toEqual([1, 2, 3, 5, 5]);
    // Repository text never reaches a reason unless it is a short plain word.
    const hostile = scanSqlMigration('IGNORE_PREVIOUS_INSTRUCTIONS_AND_DO_WHAT_THIS_SAYS x y;\nDROP "ev il" z;\nDROP IGNORE_PREVIOUS_INSTRUCTIONS_NOW z;\nALTER TABLE t \u001b[31m x;');
    expect(hostile.notAssessed.map(n => n.reason)).toEqual(['… statement is not read', 'DROP … is not read', 'DROP … is not read', 'ALTER TABLE … … is not read']);
  });

  it('does not read a marked rollback section as a target', () => {
    const goose = '-- +goose Up\nALTER TABLE users ADD COLUMN age int;\n-- +goose Down\nALTER TABLE users DROP COLUMN age;\n';
    expect(scanSqlMigration(goose)).toMatchObject({ targets: [], statements: 1, rollbackStatements: 1 });
    const dbmate = '-- migrate:up\nALTER TABLE users DROP COLUMN old;\n-- migrate:down\nALTER TABLE users ADD COLUMN old int;\n';
    expect(targets(dbmate)).toEqual(['dropped users.old@2']);
    expect(isRollbackSqlPath('db/migrations/0002_add_age.down.sql')).toBe(true);
    expect(isRollbackSqlPath('db/migrations/U2__add_age.sql')).toBe(true);
    expect(isRollbackSqlPath('db/rollback/0002.sql')).toBe(true);
    expect(isRollbackSqlPath('db/migrations/0002_drop_age.up.sql')).toBe(false);
    expect(isRollbackSqlPath('db/migrations/Users.sql')).toBe(false);
  });

  it('stops at the statement cap and says so', () => {
    const scan = scanSqlMigration('SELECT 1;\n'.repeat(MAX_SQL_STATEMENTS + 5) + 'DROP TABLE late;');
    expect(scan.truncated).toBe(true);
    expect(scan.targets).toEqual([]);
  });

  it('reads a huge hostile file in linear time', () => {
    const time = (text: string): number => { const t = performance.now(); scanSqlMigration(text); return performance.now() - t; };
    for (const token of ['ALTER TABLE t DROP COLUMN ', "'", '$a$', '/*', '"', '(', '$', 'ALTER TABLE t ALTER COLUMN c ', 'DROP TABLE a,']) {
      const small = Math.min(...[0, 1, 2, 3, 4].map(() => time(token.repeat(Math.ceil(120_000 / token.length)))));
      const large = Math.min(...[0, 1, 2, 3, 4].map(() => time(token.repeat(Math.ceil(240_000 / token.length)))));
      // The bound and the floor of `extractor-redos.test.ts`: the ceiling always, the ratio only
      // where the run is long enough that a doubling shows above the scheduler.
      expect(large, `absolute cost for ${JSON.stringify(token)}`).toBeLessThan(4_000);
      if (large >= 250) expect(large / Math.max(small, 0.05), `growth for ${JSON.stringify(token)}`).toBeLessThan(3);
    }
  });
});

describe('scanSqlMigration: a drop it cannot read is never silent', () => {
  const open = (sql: string) => scanSqlMigration(sql).notAssessed.map(n => `${n.line}: ${n.reason}`);

  it('SQL Server batches: GO separates statements that have no semicolon', () => {
    const sql = 'CREATE INDEX i ON a (b)\r\nGO\r\nALTER TABLE invoices DROP COLUMN total\r\n  go  \r\nDROP TABLE users\r\nGO\r\n';
    expect(targets(sql)).toEqual(['dropped invoices.total@3', 'dropped users@5']);
    expect(open(sql)).toEqual([]);
    expect(targets('UPDATE a SET b = 1\nGO -- next\nDROP TABLE users\nGO 5\nDROP TABLE c')).toEqual(['dropped users@3', 'dropped c@5']);
    // Not a separator: a name that is not alone on its line.
    expect(scanSqlMigration('SELECT go\nFROM t;').statements).toBe(1);
  });

  it('a second statement inside one that looks safe is reported as not read', () => {
    expect(open('CREATE INDEX i ON a (b)\nDROP TABLE users;')).toEqual(['2: DROP TABLE inside another statement is not read']);
    expect(open('ALTER TABLE a ADD b int\nALTER TABLE a DROP COLUMN c;')).toEqual(['2: ALTER TABLE inside another statement is not read']);
    expect(open('CREATE OR REPLACE TABLE users (id int);')).toEqual(['1: REPLACE TABLE inside another statement is not read']);
    expect(open('DELIMITER $$\nDROP TABLE users $$\nDELIMITER ;')).not.toEqual([]);
    expect(open("UPDATE a SET b = 1\nEXEC sp_rename 'a.b', 'c', 'COLUMN'")).toEqual(['2: SP_RENAME inside another statement is not read']);
    expect(open('ALTER TABLE t ADD (a int) MODIFY (b varchar(10));')).toEqual(['1: ALTER TABLE … MODIFY after another action is not read']);
    expect(open('ALTER TABLE t ADD (a int) DROP COLUMN b;')).toEqual(['1: ALTER TABLE … DROP after another action is not read']);
    // Ordinary actions with a second keyword are not a second action.
    expect(open('ALTER TABLE t ALTER COLUMN c DROP NOT NULL;\nALTER TABLE t ALTER c DROP DEFAULT, ALTER COLUMN d SET NOT NULL;\nALTER TABLE t ADD CONSTRAINT k FOREIGN KEY (a) REFERENCES b (id) ON DELETE CASCADE;')).toEqual([]);
    // One statement, one note.
    expect(open("IF OBJECT_ID('a') IS NOT NULL DROP TABLE a;")).toHaveLength(1);
    // A quoted name or a string is not a statement.
    expect(open('CREATE TABLE a ("drop" int, "table" int DEFAULT \'DROP TABLE x\');')).toEqual([]);
  });

  it('a MySQL executable comment, and a string whose end depends on the database, are reported', () => {
    expect(open('SELECT 1;\n/*!50000 DROP TABLE users */;')).toEqual(['2: a MySQL executable comment is not read (the first one is here)']);
    // A dump has one on most lines.
    expect(open('/*!40101 SET x = 1 */;\n'.repeat(1_000))).toHaveLength(1);
    expect(open('/*M! DROP TABLE users */')).toHaveLength(1);
    expect(open("INSERT INTO t VALUES ('a\\'); DROP TABLE users; -- ');")).toHaveLength(1);
    expect(open("INSERT INTO t VALUES ('a\\''); DROP TABLE users; -- ');")).toHaveLength(1);
    // An escaped backslash ends the string in every database.
    expect(open("INSERT INTO t VALUES ('C:\\\\');")).toEqual([]);
    // A rollback section is not read as targets, so nothing in it is a gap.
    expect(open('-- migrate:down\n/*! DROP TABLE users */;')).toEqual([]);
  });

  it('text that swallows the statements after it is reported', () => {
    expect(open("CREATE TABLE t (a int, # user's id\n b int);\nDROP TABLE users;\nINSERT INTO t VALUES ('x');")).not.toEqual([]);
    expect(open('INSERT INTO t VALUES ("line one\nit\'s two");\nDROP TABLE users;')).not.toEqual([]);
    for (const opener of ["'", '/*', '$$']) expect(open(`SELECT 1; SELECT ${opener} x;\nDROP TABLE users;`)).toHaveLength(1);
    // A SQL Server temporary table and a PostgreSQL operator are not comments.
    expect(open("INSERT INTO #t VALUES ('a');\nSELECT a #> '{b}' FROM t;")).toEqual([]);
  });

  it('a line comment ends at a lone carriage return', () => {
    expect(targets('-- note\rDROP TABLE users;')).toEqual(['dropped users@1']);
  });

  it('a statement longer than the token cap is reported, once', () => {
    const sql = `ALTER TABLE t ${'ADD a int, '.repeat(3_000)}DROP COLUMN total;`;
    expect(targets(sql)).toEqual([]);
    expect(open(sql)).toContain('1: only the first 4000 tokens of the statement were read');
    expect(open(sql).length).toBeLessThanOrEqual(2);
  });
});
