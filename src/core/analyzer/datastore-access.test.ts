/**
 * Datastore access sites (change: add-datastore-access-graph).
 *
 * One fixture repository per ORM the pattern table names. Each test asserts a positive AND the
 * negative next to it, so a scan that reported everything, or nothing, would fail.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { extractSchemas } from './schema-extractor.js';
import {
  bindEntities,
  buildEntityLookup,
  extractDatastoreAccess,
  isSqlShaped,
  MAX_COLUMNS_PER_FILE,
  MAX_COLUMNS_PER_SITE,
  MAX_SITES_PER_FILE,
  repositoryMethodAccess,
  scanDatastoreSource,
  type DatastoreAccessIndex,
  type DatastoreEntity,
  type DatastoreSite,
} from './datastore-access.js';
import { lex, MAX_TOKENS_PER_FILE } from './datastore-tokens.js';

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'openlore-datastore-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function index(files: Record<string, string>): Promise<DatastoreAccessIndex> {
  const paths: string[] = [];
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, text);
    paths.push(abs);
  }
  return extractDatastoreAccess(paths, root, await extractSchemas(paths, root));
}

const at = (ix: DatastoreAccessIndex, file: string, line: number): DatastoreSite[] =>
  ix.sites.filter(s => s.file === file && s.line === line);
const lineOf = (text: string, needle: string): number => text.slice(0, text.indexOf(needle)).split('\n').length;

describe('lexer', () => {
  it('drops comments, keeps strings whole, and pairs brackets', () => {
    const { toks, match } = lex('a(/* x( */ "b)c", `d${e}`) // f(\n', 'js');
    expect(toks.map(t => t.t)).toEqual(['a', '(', 'b)c', ',', 'd${e}', ')']);
    expect(toks[4].dyn).toBe(true);
    expect(toks[2].dyn).toBeUndefined();
    expect(match[1]).toBe(5);
  });

  it('reads a Python f-string as dynamic and a triple-quoted string as one token', () => {
    const { toks } = lex('x = f"a{b}"\ny = """l1\nl2"""\nz = 1 # c\n', 'py');
    const strs = toks.filter(t => t.k === 'str');
    expect(strs.map(t => [t.t, t.dyn === true])).toEqual([['a{b}', true], ['l1\nl2', false]]);
    expect(toks.find(t => t.t === 'z')?.line).toBe(4);
  });

  it('does not read a regex literal or a nested template as code', () => {
    const { toks } = lex('const r = /"(/.test(x); const t = `a${ `b${c}` }d`; ok()', 'js');
    expect(toks.filter(t => t.k === 'id').map(t => t.t)).toEqual(['const', 'r', 'test', 'x', 'const', 't', 'ok']);
  });

  it('stops at the token cap and says so', () => {
    const out = lex('a '.repeat(50), 'js', 10);
    expect(out.toks).toHaveLength(10);
    expect(out.truncated).toBe(true);
    expect(MAX_TOKENS_PER_FILE).toBeGreaterThan(1000);
  });
});

describe('Prisma', () => {
  const schema = [
    'model User {',
    '  id        Int      @id',
    '  email     String',
    '  legacyId  Int?     @map("legacy_id")',
    '  createdAt DateTime',
    '  @@map("users")',
    '}',
    'model Invoice {',
    '  id       Int @id',
    '  subtotal Int',
    '}',
  ].join('\n');
  const code = [
    "import { PrismaClient } from '@prisma/client';",
    'const prisma = new PrismaClient();',
    'export async function readAll() { return prisma.user.findMany(); }',
    'export async function readSome() { return prisma.user.findMany({ select: { id: true, legacyId: true }, where: { email: "a" } }); }',
    'export async function write(id) { return prisma.invoice.update({ where: { id }, data: { subtotal: 1 } }); }',
    'export async function logic() { return prisma.user.findFirst({ select: { id: true }, where: { OR: [{ email: "a" }] } }); }',
    'export async function ghost() { return prisma.ghost.findMany(); }',
    'export async function dyn(m) { return prisma[m].findMany(); }',
    'export async function n() { return prisma.user.count(); }',
  ].join('\n');

  it('binds the accessor, the mapped table and mapped column names, audit fields included', async () => {
    const ix = await index({ 'prisma/schema.prisma': schema });
    const user = ix.entities.find(e => e.name === 'User')!;
    expect(user).toMatchObject({ orm: 'prisma', ident: 'user', dbName: 'users' });
    expect(user.fields.find(f => f.name === 'legacyId')).toEqual({ name: 'legacyId', dbName: 'legacy_id' });
    expect(user.fields.map(f => f.name)).toContain('createdAt');
    expect(ix.entities.find(e => e.name === 'Invoice')?.dbName).toBeUndefined();
  });

  it('classifies reads and writes and names only literal columns', async () => {
    const ix = await index({ 'prisma/schema.prisma': schema, 'src/db.ts': code });
    // No select: every column is read, so the columns are unknown.
    expect(at(ix, 'src/db.ts', 3)).toEqual([{ table: 'User', access: 'read', file: 'src/db.ts', line: 3, orm: 'prisma', confidence: 'partial' }]);
    expect(at(ix, 'src/db.ts', 4)).toEqual([{ table: 'User', access: 'read', file: 'src/db.ts', line: 4, orm: 'prisma', confidence: 'resolved', columns: ['email', 'id', 'legacyId'] }]);
    expect(at(ix, 'src/db.ts', 5)).toEqual([{ table: 'Invoice', access: 'write', file: 'src/db.ts', line: 5, orm: 'prisma', confidence: 'resolved', columns: ['id', 'subtotal'] }]);
    // A logical operator hides columns: the proven ones are listed, the site is not complete.
    expect(at(ix, 'src/db.ts', 6)[0]).toMatchObject({ confidence: 'partial', columns: ['id'] });
    expect(at(ix, 'src/db.ts', 9)[0]).toMatchObject({ confidence: 'resolved', columns: [], access: 'read' });
  });

  it('counts a model outside the inventory and a computed model, and names no table for them', async () => {
    const ix = await index({ 'prisma/schema.prisma': schema, 'src/db.ts': code });
    expect(at(ix, 'src/db.ts', 7)).toEqual([{ file: 'src/db.ts', line: 7, orm: 'prisma', confidence: 'unresolvable', reason: 'unknown-model', ident: 'ghost' }]);
    expect(at(ix, 'src/db.ts', 8)[0]).toMatchObject({ confidence: 'unresolvable', reason: 'dynamic-name' });
    expect(at(ix, 'src/db.ts', 8)[0].table).toBeUndefined();
  });

  it('does not read a generic method on an unproven receiver as a table access', async () => {
    const ix = await index({
      'prisma/schema.prisma': schema,
      'src/state.ts': 'export function f(state) { state.user.update({ name: 1 }); state.user.toString(); }\n',
    });
    expect(ix.sites).toEqual([{ file: 'src/state.ts', line: 1, orm: 'prisma', confidence: 'unresolvable', reason: 'unproven-receiver', table: 'User' }]);
  });
});

describe('TypeORM', () => {
  const entity = [
    "import { Entity, Column, PrimaryGeneratedColumn } from 'typeorm';",
    "@Entity('orders')",
    'export class Order {',
    '  @PrimaryGeneratedColumn()',
    '  id: number;',
    "  @Column({ name: 'total_cents' })",
    '  totalCents: number;',
    '  @Column()',
    '  status: string;',
    '}',
  ].join('\n');
  const service = [
    "import { Repository, DataSource, EntityManager } from 'typeorm';",
    "import { Order } from './order.entity';",
    'export class OrderService {',
    '  constructor(private readonly orders: Repository<Order>, private ds: DataSource, private em: EntityManager) {}',
    "  paid() { return this.orders.find({ select: { id: true, status: true }, where: { status: 'paid' } }); }",
    '  all() { return this.orders.find(); }',
    "  close(id: number) { return this.orders.update({ id }, { status: 'closed' }); }",
    '  add(o: Order) { return this.orders.save(o); }',
    '  viaDs() { return this.ds.getRepository(Order).countBy({ status: 1 }); }',
    '  viaManager() { return this.em.delete(Order, { id: 1 }); }',
    '  builder() { return this.orders.createQueryBuilder("o").where("o.total_cents > 1").getMany(); }',
    '  dyn(name: string) { return this.ds.getRepository(name); }',
    '  unrelated(set: Set<number>) { return set.delete(1); }',
    '}',
  ].join('\n');

  it('binds the table name and a column alias', async () => {
    const ix = await index({ 'src/order.entity.ts': entity });
    expect(ix.entities).toEqual([{
      orm: 'typeorm', name: 'Order', ident: 'Order', dbName: 'orders', file: 'src/order.entity.ts', line: 2,
      fields: [{ name: 'id' }, { name: 'totalCents', dbName: 'total_cents' }, { name: 'status' }],
    }]);
  });

  it('follows a typed repository, an inline getRepository and the manager form', async () => {
    const ix = await index({ 'src/order.entity.ts': entity, 'src/order.service.ts': service });
    const f = 'src/order.service.ts';
    expect(at(ix, f, 5)[0]).toMatchObject({ table: 'Order', access: 'read', confidence: 'resolved', columns: ['id', 'status'] });
    expect(at(ix, f, 6)[0]).toMatchObject({ table: 'Order', access: 'read', confidence: 'partial' });
    expect(at(ix, f, 6)[0].columns).toBeUndefined();
    expect(at(ix, f, 7)[0]).toMatchObject({ access: 'write', confidence: 'resolved', columns: ['id', 'status'] });
    expect(at(ix, f, 8)[0]).toMatchObject({ access: 'write', confidence: 'partial' });
    expect(at(ix, f, 9)[0]).toMatchObject({ access: 'read', confidence: 'resolved', columns: ['status'] });
    expect(at(ix, f, 10)[0]).toMatchObject({ table: 'Order', access: 'write', confidence: 'resolved', columns: ['id'] });
  });

  it('discloses a string query builder and a repository named at run time, and ignores a Set', async () => {
    const ix = await index({ 'src/order.entity.ts': entity, 'src/order.service.ts': service });
    const f = 'src/order.service.ts';
    expect(at(ix, f, 11)[0]).toMatchObject({ confidence: 'unresolvable', reason: 'query-builder', table: 'Order' });
    expect(at(ix, f, 12)[0]).toMatchObject({ confidence: 'unresolvable', reason: 'dynamic-name' });
    expect(at(ix, f, 13)).toEqual([]);
  });

  it('reads QueryRunner migration calls with literal names as ddl', async () => {
    const text = [
      "import { MigrationInterface, QueryRunner } from 'typeorm';",
      'export class M1 implements MigrationInterface {',
      "  async up(queryRunner: QueryRunner) { await queryRunner.dropColumn('orders', 'total_cents'); await queryRunner.dropTable(name); }",
      '}',
    ].join('\n');
    const ix = await index({ 'src/migrations/1-m.ts': text });
    expect(ix.sites).toEqual([
      { table: 'orders', access: 'ddl', op: 'drop', line: 3, orm: 'typeorm', confidence: 'resolved', columns: ['total_cents'], file: 'src/migrations/1-m.ts' },
      { line: 3, orm: 'typeorm', confidence: 'unresolvable', reason: 'dynamic-name', file: 'src/migrations/1-m.ts' },
    ]);
  });
});

describe('Drizzle', () => {
  const schema = [
    "import { pgTable, integer, text } from 'drizzle-orm/pg-core';",
    "export const users = pgTable('users', {",
    "  id: integer('id').primaryKey(),",
    "  legacyId: integer('legacy_id'),",
    "  name: text('name'),",
    '});',
  ].join('\n');
  const code = [
    "import { eq } from 'drizzle-orm';",
    "import { users } from './schema';",
    'export const all = (db) => db.select().from(users);',
    'export const some = (db) => db.select({ id: users.id, legacy: users.legacyId }).from(users);',
    "export const add = (db) => db.insert(users).values({ name: 'a', legacyId: 1 });",
    "export const rename = (db) => db.update(users).set({ name: 'b' }).where(eq(users.id, 1));",
    'export const drop = (db) => db.delete(users);',
    'export const q = (db) => db.query.users.findMany({ columns: { name: true } });',
  ].join('\n');

  it('binds the table variable and each column literal', async () => {
    const ix = await index({ 'src/schema.ts': schema });
    expect(ix.entities[0]).toMatchObject({ orm: 'drizzle', name: 'users', ident: 'users' });
    expect(ix.entities[0].fields).toEqual([{ name: 'id' }, { name: 'legacyId', dbName: 'legacy_id' }, { name: 'name' }]);
  });

  it('reports a wildcard select as a table-level read with columns unknown', async () => {
    const ix = await index({ 'src/schema.ts': schema, 'src/q.ts': code });
    expect(at(ix, 'src/q.ts', 3)).toEqual([{ table: 'users', access: 'read', line: 3, orm: 'drizzle', confidence: 'partial', file: 'src/q.ts' }]);
  });

  it('names literal columns for a projection, an insert and an update', async () => {
    const ix = await index({ 'src/schema.ts': schema, 'src/q.ts': code });
    const from = at(ix, 'src/q.ts', 4).find(s => s.columns?.length === 2);
    expect(from).toMatchObject({ access: 'read', confidence: 'resolved', columns: ['id', 'legacyId'] });
    expect(at(ix, 'src/q.ts', 5)[0]).toMatchObject({ access: 'write', confidence: 'resolved', columns: ['legacyId', 'name'] });
    expect(at(ix, 'src/q.ts', 6).find(s => s.access === 'write')).toMatchObject({ confidence: 'resolved', columns: ['name'] });
    // The `where` column is its own reference site on the same line.
    expect(at(ix, 'src/q.ts', 6).find(s => s.access === 'read')).toMatchObject({ columns: ['id'], confidence: 'resolved' });
    expect(at(ix, 'src/q.ts', 7)[0]).toMatchObject({ access: 'write', confidence: 'resolved', columns: [] });
    expect(at(ix, 'src/q.ts', 8)[0]).toMatchObject({ access: 'read', confidence: 'resolved', columns: ['name'] });
  });

  it('does not read a local variable that shares the table name as the table', async () => {
    const ix = await index({
      'src/schema.ts': schema,
      'src/other.ts': 'export function f(users: number[]) { return Array.from(users).length + users.length; }\nexport const g = (cache, users) => cache.delete(users);\n',
    });
    expect(ix.sites.filter(s => s.file === 'src/other.ts')).toEqual([]);
  });
});

describe('SQLAlchemy', () => {
  const models = [
    'from sqlalchemy import Column, Integer, String',
    'from .base import Base',
    '',
    'class User(Base):',
    "    __tablename__ = 'users'",
    '    id = Column(Integer, primary_key=True)',
    "    legacy_id = Column('legacy', Integer)",
    '    email = Column(String)',
    '',
    'class Team(Base):',
    "    __tablename__ = 'teams'",
    '    id = Column(Integer, primary_key=True)',
  ].join('\n');
  const code = [
    'from sqlalchemy import select, update, text',
    'from .models import User',
    '',
    'def by_email(session, email):',
    '    return session.query(User).filter_by(email=email).first()',
    '',
    'def legacy(session):',
    '    return session.execute(select(User.legacy_id))',
    '',
    'def rename(session):',
    "    session.execute(update(User).values(email='x'))",
    '',
    'def add(session):',
    "    session.add(User(email='a', legacy_id=1))",
    '',
    'def raw(session, table):',
    '    session.execute(text("SELECT legacy FROM users WHERE id = 1"))',
    '    session.execute(text(f"SELECT * FROM {table} WHERE id = 1"))',
    '',
    'def untyped(session, obj):',
    '    session.add(obj)',
    '',
    'def other(Team):',
    '    return Team.id',
  ].join('\n');

  it('binds __tablename__ and a literal column name', async () => {
    const ix = await index({ 'app/models.py': models });
    const user = ix.entities.find(e => e.name === 'User')!;
    expect(user).toMatchObject({ orm: 'sqlalchemy', ident: 'User', dbName: 'users' });
    expect(user.fields).toEqual([{ name: 'id' }, { name: 'legacy_id', dbName: 'legacy' }, { name: 'email' }]);
  });

  it('classifies query, select, update and add, with literal columns only', async () => {
    const ix = await index({ 'app/models.py': models, 'app/repo.py': code });
    const f = 'app/repo.py';
    expect(at(ix, f, 5)[0]).toMatchObject({ table: 'User', access: 'read', confidence: 'partial', columns: ['email'] });
    expect(at(ix, f, 8)).toEqual([{ table: 'User', access: 'read', line: 8, orm: 'sqlalchemy', confidence: 'resolved', columns: ['legacy_id'], file: f }]);
    expect(at(ix, f, 11)[0]).toMatchObject({ access: 'write', confidence: 'resolved', columns: ['email'] });
    expect(at(ix, f, 14)[0]).toMatchObject({ access: 'write', confidence: 'resolved', columns: ['email', 'legacy_id'] });
  });

  it('does not parse SQL text: a static literal and a run-time-built one are both unresolvable, with their lines', async () => {
    const ix = await index({ 'app/models.py': models, 'app/repo.py': code });
    const f = 'app/repo.py';
    expect(at(ix, f, 17)).toEqual([{ line: 17, confidence: 'unresolvable', reason: 'raw-sql', words: ['1', 'from', 'id', 'legacy', 'select', 'users', 'where'], file: f }]);
    expect(at(ix, f, 18)[0]).toMatchObject({ line: 18, confidence: 'unresolvable', reason: 'dynamic-sql' });
    expect(at(ix, f, 18)[0].table).toBeUndefined();
    expect(at(ix, f, 21)[0]).toMatchObject({ confidence: 'unresolvable', reason: 'untyped-object' });
  });

  it('does not read a parameter that shares a model name as the model', async () => {
    const ix = await index({ 'app/models.py': models, 'app/repo.py': code });
    // `Team` is not imported in repo.py: `Team.id` there is a parameter's attribute.
    expect(at(ix, 'app/repo.py', 24)).toEqual([]);
  });

  it('reads Alembic operations with literal names as ddl', async () => {
    const text = "from alembic import op\n\ndef upgrade():\n    op.drop_column('users', 'legacy')\n    op.drop_table('teams')\n    op.drop_column(TABLE, 'x')\n";
    const ix = await index({ 'migrations/versions/1_drop.py': text });
    expect(ix.sites.map(s => [s.line, s.table, s.op, s.columns, s.confidence])).toEqual([
      [4, 'users', 'drop', ['legacy'], 'resolved'],
      [5, 'teams', 'drop', [], 'resolved'],
      [6, undefined, undefined, undefined, 'unresolvable'],
    ]);
  });
});

describe('JPA / Spring Data', () => {
  const entity = [
    'package app;',
    'import jakarta.persistence.*;',
    '@Entity',
    '@Table(name = "invoices")',
    'public class Invoice {',
    '  @Id private Long id;',
    '  @Column(name = "sub_total") private Long subtotal;',
    '  private String status;',
    '}',
  ].join('\n');
  const repo = [
    'package app;',
    'import org.springframework.data.jpa.repository.JpaRepository;',
    'import org.springframework.data.jpa.repository.Query;',
    'public interface InvoiceRepository extends JpaRepository<Invoice, Long> {',
    '  java.util.List<Invoice> findByStatusAndSubtotalGreaterThan(String status, Long subtotal);',
    '  long countByStatus(String status);',
    '  @Query("select i from Invoice i where i.subtotal > 0")',
    '  java.util.List<Invoice> positive();',
    '  java.util.List<Invoice> findByCustomerName(String name);',
    '}',
  ].join('\n');
  const service = [
    'package app;',
    'import jakarta.persistence.EntityManager;',
    'public class InvoiceService {',
    '  private final InvoiceRepository invoices;',
    '  private final EntityManager em;',
    '  private final Mailer mailer;',
    '  long open() { return invoices.countByStatus("open"); }',
    '  void store(Invoice i) { invoices.save(i); }',
    '  Invoice one(Long id) { return em.find(Invoice.class, id); }',
    '  void raw(Object o) { em.persist(o); }',
    '  void mail() { mailer.findRecipients(); }',
    '}',
  ].join('\n');

  it('binds the class to its @Table name and a @Column name', async () => {
    const ix = await index({ 'src/main/java/app/Invoice.java': entity });
    expect(ix.entities).toEqual([{
      orm: 'jpa', name: 'invoices', ident: 'Invoice', file: 'src/main/java/app/Invoice.java', line: 3,
      fields: [{ name: 'id' }, { name: 'subtotal', dbName: 'sub_total' }, { name: 'status' }],
    }]);
  });

  it('reads a derived query method as a use of the fields its name spells', async () => {
    const ix = await index({ 'src/main/java/app/Invoice.java': entity, 'src/main/java/app/InvoiceRepository.java': repo });
    const f = 'src/main/java/app/InvoiceRepository.java';
    // A finder returns whole entities: its predicate columns are proven, the list is not complete.
    expect(at(ix, f, 5)[0]).toMatchObject({ table: 'invoices', access: 'read', confidence: 'partial', columns: ['status', 'subtotal'] });
    expect(at(ix, f, 6)[0]).toMatchObject({ access: 'read', confidence: 'resolved', columns: ['status'] });
    // JPQL in @Query is SQL text: counted, not parsed. The method under it is not derived from its name.
    expect(at(ix, f, 7)[0]).toMatchObject({ confidence: 'unresolvable', reason: 'raw-sql' });
    expect(at(ix, f, 8)).toEqual([]);
    // A nested property is not a field of the entity: no column is guessed.
    expect(at(ix, f, 9)[0]).toMatchObject({ confidence: 'partial' });
    expect(at(ix, f, 9)[0].columns).toBeUndefined();
  });

  it('resolves a call on a typed repository field declared in another file', async () => {
    const ix = await index({
      'src/main/java/app/Invoice.java': entity,
      'src/main/java/app/InvoiceRepository.java': repo,
      'src/main/java/app/InvoiceService.java': service,
    });
    const f = 'src/main/java/app/InvoiceService.java';
    expect(at(ix, f, 7)[0]).toMatchObject({ table: 'invoices', access: 'read', confidence: 'resolved', columns: ['status'] });
    expect(at(ix, f, 8)[0]).toMatchObject({ table: 'invoices', access: 'write', confidence: 'partial' });
    expect(at(ix, f, 9)[0]).toMatchObject({ table: 'invoices', access: 'read', confidence: 'partial' });
    expect(at(ix, f, 10)[0]).toMatchObject({ confidence: 'unresolvable', reason: 'untyped-object' });
    // `mailer.findRecipients()` is a `find*` call on a type that is no repository.
    expect(at(ix, f, 11)).toEqual([]);
  });

  it('parses derived predicates only when every part is a known field', () => {
    const fields = ['email', 'legacyId', 'orderNumber', 'name'];
    expect(repositoryMethodAccess('findByEmailAndLegacyIdIn', fields)).toEqual({ access: 'read', columns: ['email', 'legacyId'], complete: false });
    // `Or` inside `OrderNumber` is not a separator.
    expect(repositoryMethodAccess('existsByOrderNumber', fields)).toEqual({ access: 'read', columns: ['orderNumber'], complete: true });
    expect(repositoryMethodAccess('deleteByNameOrderByEmailDesc', fields)).toEqual({ access: 'write', columns: ['name', 'email'], complete: true });
    expect(repositoryMethodAccess('findByAddressCity', fields)).toEqual({ access: 'read', columns: [], complete: false });
    expect(repositoryMethodAccess('findById', fields)).toEqual({ access: 'read', columns: [], complete: false });
    expect(repositoryMethodAccess('toString', fields)).toBeUndefined();
    expect(repositoryMethodAccess('constructor', fields)).toBeUndefined();
  });
});

describe('files outside the pattern table', () => {
  it('lists a file that imports another data-access library and adds no site for it', async () => {
    const ix = await index({
      'src/knex.ts': "import knex from 'knex';\nexport const rows = () => knex('users').where({ id: 1 });\n",
      'src/plain.ts': "import { x } from './x';\nexport const y = x;\n",
      'app/django_models.py': 'from django.db import models\n\nclass A(models.Model):\n    pass\n',
      'svc/main.go': 'package main\n\nimport (\n\t"database/sql"\n)\n',
      'svc/util.go': 'package main\n\nimport "fmt"\n',
    });
    expect(ix.notScanned).toEqual([
      { file: 'src/knex.ts', library: 'knex' },
      { file: 'app/django_models.py', library: 'django' },
      { file: 'svc/main.go', library: 'database/sql' },
    ]);
    expect(ix.sites).toEqual([]);
  });
});

describe('SQL-shaped literals', () => {
  it('recognizes statements and rejects prose', () => {
    expect(isSqlShaped('SELECT id FROM users')).toBe(true);
    expect(isSqlShaped('  update users set name = 1')).toBe(true);
    expect(isSqlShaped('ALTER TABLE users DROP COLUMN legacy_id')).toBe(true);
    expect(isSqlShaped('Select an option')).toBe(false);
    expect(isSqlShaped('Update available: restart now')).toBe(false);
    expect(isSqlShaped('delete')).toBe(false);
    expect(isSqlShaped('constructor toString valueOf')).toBe(false);
  });

  it('marks concatenated SQL as built at run time', () => {
    const scan = scanDatastoreSource('const q = "SELECT * FROM users WHERE id = " + id;\nconst r = "SELECT a FROM b";\n', 'a.ts', new Map());
    expect(scan.sites.map(s => [s.line, s.reason])).toEqual([[1, 'dynamic-sql'], [2, 'raw-sql']]);
  });
});

describe('determinism and bounds', () => {
  it('returns byte-identical output on a second run', async () => {
    const files: Record<string, string> = {
      'prisma/schema.prisma': 'model User {\n  id Int @id\n  email String\n}\n',
    };
    for (let i = 0; i < 40; i++) files[`src/f${i}.ts`] = `export const f${i} = (prisma) => prisma.user.findMany({ select: { id: true } });\nconst q = "SELECT ${i} FROM t";\n`;
    const first = JSON.stringify(await index(files));
    const paths = Object.keys(files).map(f => join(root, f));
    const second = JSON.stringify(await extractDatastoreAccess(paths, root, await extractSchemas(paths, root)));
    expect(second).toBe(first);
    expect(JSON.parse(first).sites).toHaveLength(80);
  });

  it('resolves two models that share an identifier to neither', () => {
    const a = bindEntities("import { pgTable, integer } from 'd';\nexport const items = pgTable('items_a', {\n  id: integer('id'),\n});\n", '.ts', 'a.ts');
    const b = bindEntities("import { pgTable, integer } from 'd';\nexport const items = pgTable('items_b', {\n  id: integer('id'),\n});\n", '.ts', 'b.ts');
    const scan = scanDatastoreSource("import { items } from './somewhere';\nexport const f = (db) => db.select().from(items);\n", 'c.ts', buildEntityLookup([...a, ...b]));
    expect(scan.sites).toEqual([{ line: 2, orm: 'drizzle', confidence: 'unresolvable', reason: 'ambiguous-model', file: 'c.ts' }]);
  });

  it('caps the sites of one file and discloses the cap', async () => {
    const lines = ["import { users } from './schema';"];
    for (let i = 0; i < MAX_SITES_PER_FILE + 50; i++) lines.push('db.select().from(users);');
    const ix = await index({
      'src/schema.ts': "import { pgTable, integer } from 'd';\nexport const users = pgTable('users', {\n  id: integer('id'),\n});\n",
      'src/many.ts': lines.join('\n'),
    });
    expect(ix.sites.filter(s => s.file === 'src/many.ts')).toHaveLength(MAX_SITES_PER_FILE);
    expect(ix.capped).toEqual([{ file: 'src/many.ts', reason: 'site-cap' }]);
  });

  it('keeps one column apart per table when many tables share its name', async () => {
    let schema = '';
    let code = "import { PrismaClient } from '@prisma/client';\n";
    for (let i = 0; i < 200; i++) {
      schema += `model T${i} {\n  id Int @id\n  status String\n}\n`;
      code += `export const r${i} = (prisma) => prisma.t${i}.findMany({ select: { status: true } });\n`;
    }
    const ix = await index({ 'prisma/schema.prisma': schema, 'src/all.ts': code });
    expect(ix.entities).toHaveLength(200);
    const statusSites = ix.sites.filter(s => s.columns?.includes('status'));
    expect(statusSites).toHaveLength(200);
    expect(new Set(statusSites.map(s => s.table)).size).toBe(200);
    expect(statusSites.find(s => s.line === lineOf(code, 'r137 ='))?.table).toBe('T137');
  });

  it('survives a huge schema and thousands of access sites', async () => {
    let schema = '';
    for (let i = 0; i < 1500; i++) schema += `model M${i} {\n  id Int @id\n  a${i} String\n}\n`;
    const files: Record<string, string> = { 'prisma/schema.prisma': schema };
    for (let f = 0; f < 20; f++) {
      let code = '';
      for (let i = 0; i < 300; i++) code += `export const g${i} = (prisma) => prisma.m${(f * 300 + i) % 1500}.findUnique({ where: { id: ${i} }, select: { id: true } });\n`;
      files[`src/g${f}.ts`] = code;
    }
    const ix = await index(files);
    expect(ix.entities).toHaveLength(1500);
    expect(ix.sites).toHaveLength(6000);
    expect(ix.sites.every(s => s.confidence === 'resolved' && s.columns?.join() === 'id')).toBe(true);
  });

  it('reads deeply nested query chains and brackets without recursion', () => {
    const depth = 20_000;
    const nested = 'f(' + '('.repeat(depth) + 'prisma.user.findMany()' + ')'.repeat(depth) + ')';
    const chainText = 'db' + '.where(x)'.repeat(depth) + '.from(users);';
    const ents = bindEntities('model User {\n  id Int @id\n}\n', '.prisma', 'schema.prisma');
    const scan = scanDatastoreSource(`${nested}\n${chainText}\n`, 'deep.ts', buildEntityLookup(ents));
    expect(scan.sites).toEqual([{ table: 'User', access: 'read', line: 1, orm: 'prisma', confidence: 'partial', file: 'deep.ts' }]);
  });
});

/**
 * Source files are untrusted input. The scan has no regular expression over repository text; this
 * guard is the regression test for that, in the style of `extractor-redos.test.ts`: the cost of a
 * hostile file must grow with its size, not with its square.
 */
describe('hostile input stays linear', () => {
  const ents = [
    ...bindEntities('model User {\n  id Int @id\n  email String\n}\n', '.prisma', 'schema.prisma'),
    ...bindEntities("import { Entity, Column } from 'typeorm';\n@Entity()\nexport class Order {\n  @Column()\n  total: number;\n}\n", '.ts', 'order.ts'),
  ];
  const lookup = buildEntityLookup(ents);
  // The sizes, the bound and the floor of `extractor-redos.test.ts`: the ceiling is asserted
  // always, the ratio only where the run is long enough that a doubling shows above the scheduler.
  const SMALL = 120_000;
  const LARGE = 240_000;
  const MAX_GROWTH = 3;
  const MAX_ABSOLUTE_MS = 4_000;
  const RATIO_FLOOR_MS = 250;
  const best = (run: () => void): number => {
    let min = Infinity;
    for (let i = 0; i < 5; i++) { const t = performance.now(); run(); min = Math.min(min, performance.now() - t); }
    return min;
  };
  const JS_HEAD = "import { PrismaClient } from '@prisma/client';\nimport { getRepository } from 'typeorm';\nconst prisma = new PrismaClient();\n";
  const cases: Array<[label: string, file: string, head: string, unit: string]> = [
    ['unterminated template nesting', 'a.ts', JS_HEAD, '`${'],
    ['unclosed brackets', 'a.ts', JS_HEAD, 'prisma.user.findMany({ where: { AND: ['],
    ['slashes that may open a regex', 'a.ts', JS_HEAD, 'a / b /'],
    ['unterminated strings', 'a.ts', JS_HEAD, "'\\\n"],
    ['SQL-shaped literals', 'a.ts', JS_HEAD, "q('SELECT a, b, c FROM users WHERE a = 1');\n"],
    ['one huge SQL-shaped literal', 'a.ts', `${JS_HEAD}q('SELECT `, 'a, '],
    ['SQL concatenation', 'a.ts', `${JS_HEAD}q('SELECT a FROM t'`, " + x + 'AND b'"],
    ['long member chains', 'a.ts', `${JS_HEAD}prisma`, '.user'],
    ['repository calls on unknown receivers', 'a.ts', JS_HEAD, 'x.find({ where: { a } });'],
    ['open generic brackets', 'A.java', 'import org.springframework.data.jpa.repository.JpaRepository;\n', 'interface R extends JpaRepository<'],
    ['derived query names', 'A.java', 'import org.springframework.data.jpa.repository.JpaRepository;\ninterface R extends JpaRepository<Order, Long> {\n', 'List<Order> findByTotalAndTotalOrTotal'],
    ['python triple quotes and prefixes', 'a.py', 'from sqlalchemy import select\n', 'rb"""'],
    ['python open calls', 'a.py', 'from sqlalchemy import select\n', 'select(User).where('],
    ['prisma model keywords', 'schema.prisma', '', 'model '],
  ];

  it.each(cases)('%s', (_label, file, head, unit) => {
    const text = (bytes: number): string => head + unit.repeat(Math.ceil(bytes / unit.length));
    const small = text(SMALL);
    const large = text(LARGE);
    const run = (src: string) => () => { scanDatastoreSource(src, file, lookup); bindEntities(src, file.slice(file.lastIndexOf('.')), file); };
    run(small)(); // warm-up: the first pass pays for compilation, not for the input
    const a = best(run(small));
    const b = best(run(large));
    expect(b, `absolute cost on one ${LARGE / 1000}KB file`).toBeLessThan(MAX_ABSOLUTE_MS);
    if (b >= RATIO_FLOOR_MS) expect(b / Math.max(a, 0.05), 'growth ratio (quadratic if ~4x)').toBeLessThan(MAX_GROWTH);
  }, 120_000);

  it('a file of SQL literals is cut off at the site cap and says so', () => {
    const src = `${JS_HEAD}${"q('DELETE FROM users WHERE id = 1');\n".repeat(50_000)}`;
    const scan = scanDatastoreSource(src, 'a.ts', lookup);
    expect(scan.sites).toHaveLength(MAX_SITES_PER_FILE);
    expect(scan.sites.every(s => s.confidence === 'unresolvable' && s.reason === 'raw-sql' && s.table === undefined)).toBe(true);
    expect(scan.capped).toBeDefined();
  });
});

/** Text written so that every token looks at all the others: the scan stops at its step budget and says so. */
describe('a file written to make the scan look ahead from every token', () => {
  const entity = (over: Partial<DatastoreEntity>): DatastoreEntity => ({ orm: 'drizzle', name: 't', ident: 't', file: 's.ts', line: 1, fields: [], ...over });
  const drizzle = buildEntityLookup([entity({})]);
  const many = Array.from({ length: 8_000 }, (_, i) => `f${i}`);
  const timed = <T>(run: () => T): T => {
    const t = performance.now();
    const out = run();
    expect(performance.now() - t, 'milliseconds').toBeLessThan(8_000);
    return out;
  };
  const cases: Array<[label: string, file: string, text: string, lookup: ReturnType<typeof buildEntityLookup>]> = [
    ['one chain of inserts', 'a.ts', `import { t } from './s';\nx${'.insert(t)'.repeat(60_000)}`, drizzle],
    ['nested selects', 'a.ts', `import { t } from './s';\n${'a.select('.repeat(40_000)}1${').from(t)'.repeat(40_000)}`, drizzle],
    ['unfinished imports', 'a.ts', 'import '.repeat(120_000), drizzle],
    ['one chain of queries', 'a.py', `from m import M\ns${'.query(M)'.repeat(60_000)}`, buildEntityLookup([entity({ orm: 'sqlalchemy', name: 'M', ident: 'M', file: 'm.py' })])],
  ];
  for (const [label, file, text, lookup] of cases) {
    it(`${label}: stops, keeps what it found, and is reported as capped`, () => {
      expect(timed(() => scanDatastoreSource(text, file, lookup)).capped).toBe('work-cap');
    });
  }

  it('a large ordinary schema of every ORM is bound in full', () => {
    const n = 1_500;
    const of = (one: (i: number) => string): string => Array.from({ length: n }, (_, i) => one(i)).join('');
    const schemas: Array<[ext: string, text: string]> = [
      ['.prisma', of(i => `model M${i} {\n  id Int @id\n  name String @map("n")\n  @@map("m_${i}")\n}\n`)],
      ['.ts', `import { pgTable, text } from 'drizzle-orm/pg-core';\n${of(i => `export const m${i} = pgTable('m_${i}', {\n  name: text('n'),\n});\n`)}`],
      ['.ts', `import { Entity, Column } from 'typeorm';\n${of(i => `@Entity('m_${i}')\nexport class M${i} {\n  @Column({ name: 'n' })\n  name: string;\n}\n`)}`],
      ['.py', of(i => `class M${i}(Base):\n    __tablename__ = 'm_${i}'\n    name = Column('n', String)\n\n`)],
    ];
    for (const [ext, text] of schemas) {
      let capped = false;
      const ents = bindEntities(text, ext, `s${ext}`, () => { capped = true; });
      expect(capped, ext).toBe(false);
      expect(ents, ext).toHaveLength(n);
      expect([ents[n - 1].dbName ?? ents[n - 1].name, ents[n - 1].ident?.toLowerCase(), ents[n - 1].fields.find(f => f.name === 'name')?.dbName], ext).toEqual([`m_${n - 1}`, `m${n - 1}`, 'n']);
    }
  });

  it('many derived query names on a model with many fields are all read', () => {
    const jpa = buildEntityLookup([entity({ orm: 'jpa', name: 'User', ident: 'User', file: 'U.java', fields: many.map(name => ({ name })) })]);
    const text = `interface R extends JpaRepository<User, Long> {\n${many.slice(0, MAX_SITES_PER_FILE - 1).map(f => `void findByF${f.slice(1)}();`).join('\n')}\n}`;
    const scan = timed(() => scanDatastoreSource(text, 'R.java', jpa));
    expect(scan.capped).toBeUndefined();
    expect(scan.sites).toHaveLength(MAX_SITES_PER_FILE - 1);
  });

  it('long method names that try every field length stop at the budget', () => {
    const fields = Array.from({ length: 128 }, (_, i) => ({ name: 'a'.repeat(i + 1) }));
    const jpa = buildEntityLookup([entity({ orm: 'jpa', name: 'User', ident: 'User', file: 'U.java', fields })]);
    const names = Array.from({ length: 20_000 }, (_, i) => `void findBy${'AAnd'.repeat(48)}Z${i}();`).join('\n');
    expect(timed(() => scanDatastoreSource(`interface R extends JpaRepository<User, Long> {\n${names}\n}`, 'R.java', jpa)).capped).toBe('work-cap');
  });

  it('a derived query name takes the longest field it starts with', () => {
    expect(repositoryMethodAccess('findByEmailAddressAndEmail', ['email', 'emailAddress'])?.columns).toEqual(['emailAddress', 'email']);
  });

  it('the columns of one site, and of one file, are bounded and the cut is disclosed', () => {
    const keys = many.slice(0, 4_000).join(',');
    const one = scanDatastoreSource(`import { t } from './s';\ndb.insert(t).values({ ${keys} });\n`, 'a.ts', drizzle);
    expect(one.sites).toHaveLength(1);
    expect(one.sites[0].columns).toHaveLength(MAX_COLUMNS_PER_SITE);
    expect(one.sites[0].confidence).toBe('partial');
    const chained = scanDatastoreSource(`import { t } from './s';\n${`db.insert(t).values({ ${many.slice(0, 250).join(',')} });\n`.repeat(400)}`, 'a.ts', drizzle);
    expect(chained.sites.reduce((n, s) => n + (s.columns?.length ?? 0), 0)).toBeLessThan(MAX_COLUMNS_PER_FILE + MAX_COLUMNS_PER_SITE);
    expect(chained.capped).toBeDefined();
  });

  it('a schema of very many models is bound without one pass per model, and the cut is disclosed', () => {
    const text = Array.from({ length: 16_000 }, (_, i) => `model M${i} {\n  a Int @map("b${i}")\n}\n`).join('');
    let capped = false;
    const ents = timed(() => bindEntities(text, '.prisma', 's.prisma', () => { capped = true; }));
    expect(ents[1]).toMatchObject({ name: 'M1', ident: 'm1', line: 4, fields: [{ name: 'a', dbName: 'b1' }] });
    expect(capped).toBe(true);
  });
});
