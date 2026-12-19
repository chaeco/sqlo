/**
 * Regression tests for the second full-project audit (v0.7.x).
 *
 * Each test pins a defect that was real in production terms: invalid DDL for
 * common schema shapes, multi-tenant data sharing, missing indexes, silent
 * transaction merging, lost fragments, and prepared-statement churn.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Sqlo,
  AsyncSqlo,
  MultiSqlo,
  sql,
  tableDDL,
  columnDDL,
  reflectTableSchema,
  schemaDiff,
  type TableDef,
} from '../src/index.ts';
import type { LogEntry } from '../src/core/logging.ts';

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'sqlo-audit2-'));
}

describe('DDL: table options and composite primary keys', () => {
  it('creates a STRICT, WITHOUT ROWID table (comma-separated options)', () => {
    const db = new Sqlo(':memory:');
    const t = db.define({
      name: 'strict_kv',
      strict: true,
      withoutRowId: true,
      columns: {
        k: { type: 'TEXT', primaryKey: true },
        v: { type: 'TEXT' },
      },
    });
    t.sync();
    t.insert({ k: 'a', v: '1' });
    assert.equal(t.findById('a')?.v, '1');
    db.close();
  });

  it('emits a table-level PRIMARY KEY for a composite key', () => {
    const ddl = tableDDL({
      name: 'cp',
      withoutRowId: true,
      columns: {
        org: { type: 'INTEGER', primaryKey: true },
        id: { type: 'INTEGER', primaryKey: true },
        v: { type: 'TEXT' },
      },
    });
    assert.match(ddl, /PRIMARY KEY \("org", "id"\)/);
    assert.equal((ddl.match(/PRIMARY KEY/g) ?? []).length, 1);
    assert.match(ddl, /\) WITHOUT ROWID$/);
  });

  it('creates and uses a composite-PK WITHOUT ROWID table', () => {
    const db = new Sqlo(':memory:');
    const t = db.define({
      name: 'cp_rows',
      withoutRowId: true,
      columns: {
        org: { type: 'INTEGER', primaryKey: true },
        id: { type: 'INTEGER', primaryKey: true },
        v: { type: 'TEXT' },
      },
    });
    t.sync();
    t.insert({ org: 1, id: 2, v: 'x' });
    assert.equal(t.findOne({ org: 1, id: 2 })?.v, 'x');
    assert.throws(() => t.findById(1), /composite primary key/);
    assert.equal(t.update({ v: 'y' }, { org: 1, id: 2 }), 1);
    assert.equal(t.findAll()[0]?.v, 'y');
    assert.equal(t.delete({ org: 1, id: 2 }), 1);
    db.close();
  });

  it('rejects schema shapes SQLite cannot create', () => {
    const db = new Sqlo(':memory:');
    assert.throws(
      () => db.define({ name: 'nopk', withoutRowId: true, columns: { a: { type: 'TEXT' } } }),
      /WITHOUT ROWID requires a PRIMARY KEY/,
    );
    assert.throws(
      () => db.define({ name: 'strict_bad', strict: true, columns: { a: { type: 'VARCHAR(255)' } } }),
      /not allowed in a STRICT table/,
    );
    assert.throws(
      () => db.define({ name: 'bad_default', columns: { a: { type: 'TEXT', default: sql`${'x'}` } } }),
      /DEFAULT clause cannot contain bound parameters/,
    );
    assert.throws(
      () => db.define({ name: 'bad_type', columns: { a: { type: 'TEXT NOT NULL' } as never } }),
      /unsafe type/,
    );
    assert.throws(
      () => db.define({ name: 'bad_ref', columns: { a: { type: 'INTEGER', references: { table: 'a;b', column: 'id' } } } }),
      /invalid references.table/,
    );
    assert.throws(
      () => db.define({ name: 'bad_idx', columns: { a: { type: 'TEXT' } }, indexes: [{ name: 'x;y', columns: ['a'] }] }),
      /Invalid index name/,
    );
    db.close();
  });
});

describe('query builder: pagination and fragment precedence', () => {
  function seeded() {
    const db = new Sqlo(':memory:');
    const t = db.define({
      name: 'qb_audit',
      columns: {
        id: { type: 'INTEGER', primaryKey: true },
        a: { type: 'INTEGER' },
        b: { type: 'INTEGER' },
      },
    });
    t.sync();
    t.insertMany([
      { id: 1, a: 1, b: 0 },
      { id: 2, a: 0, b: 1 },
      { id: 3, a: 1, b: 2 },
    ]);
    return { db, t };
  }

  it('compiles OFFSET without LIMIT to `LIMIT -1 OFFSET ?`', () => {
    const { db, t } = seeded();
    assert.deepEqual(t.query().orderBy('id').offset(2).all().map((r) => r.id), [3]);
    assert.match(t.query().offset(2).toSql().sql, /LIMIT -1 OFFSET \?/);
    db.close();
  });

  it('count() honours limit/offset', () => {
    const { db, t } = seeded();
    assert.equal(t.query().count(), 3);
    assert.equal(t.query().limit(2).count(), 2);
    assert.equal(t.query().limit(2).offset(1).count(), 2);
    db.close();
  });

  it('parenthesizes a fragment that contains a top-level OR', () => {
    const { db, t } = seeded();
    const qb = t.query().where({ b: 1 }).where(sql`a = 1 OR b = 1`);
    assert.equal(
      qb.toSql().sql,
      'SELECT * FROM "qb_audit" WHERE "b" = ? AND (a = 1 OR b = 1)',
    );
    assert.deepEqual(qb.all().map((r) => r.id), [2]);
    db.close();
  });

  it('leaves a simple fragment unparenthesized (readable SQL)', () => {
    const { db, t } = seeded();
    assert.equal(t.query().where(sql`a >= 1`).toSql().sql, 'SELECT * FROM "qb_audit" WHERE a >= 1');
    db.close();
  });

  it('supports fragments in select()/groupBy() with bound params', () => {
    const { db, t } = seeded();
    const rows = t
      .query()
      .select(sql`b, COUNT(*) + ${0} AS "n"`)
      .groupBy(sql`b`)
      .orderBy('b')
      .all() as unknown as Array<{ b: number; n: number }>;
    assert.deepEqual(rows.map((r) => [r.b, r.n]), [[0, 1], [1, 1], [2, 1]]);
    db.close();
  });

  it('rejects non-integer limit/offset', () => {
    const { db, t } = seeded();
    assert.throws(() => t.query().limit(1.5), /Invalid limit/);
    assert.throws(() => t.query().offset(-1), /Invalid offset/);
    db.close();
  });
});

describe('Sqlo: statement cache, journal mode, lifecycle', () => {
  it('re-prepares a cached statement after DDL', () => {
    const db = new Sqlo(':memory:');
    db.exec('CREATE TABLE cache_t (a INTEGER)');
    db.run('INSERT INTO cache_t (a) VALUES (?)', 1);
    assert.deepEqual(db.all('SELECT * FROM cache_t'), [{ a: 1 }]);
    assert.ok(db.statementCacheSize >= 1);
    db.exec('ALTER TABLE cache_t ADD COLUMN b TEXT');
    // DDL invalidates: Node 22's cached StatementSync can otherwise keep the
    // old SELECT * column list.
    assert.equal(db.statementCacheSize, 0);
    assert.deepEqual(db.all('SELECT * FROM cache_t'), [{ a: 1, b: null }]);
    db.clearStatementCache();
    assert.deepEqual(db.all('SELECT * FROM cache_t'), [{ a: 1, b: null }]);
    db.close();
  });

  it('supports disabling the statement cache and validates its size', () => {
    const db = new Sqlo({ path: ':memory:', statementCache: 0 });
    db.exec('CREATE TABLE t (a INTEGER)');
    assert.deepEqual(db.all('SELECT * FROM t'), []);
    db.close();
    assert.throws(() => new Sqlo({ statementCache: -1 }), /Invalid statementCache/);
  });

  it('an explicit journalMode DELETE reverts a WAL file', () => {
    const dir = tmpDir();
    const path = join(dir, 'jm.db');
    try {
      const wal = new Sqlo({ path, journalMode: 'WAL' });
      wal.close();
      const del = new Sqlo({ path, journalMode: 'DELETE' });
      const row = del.get<{ journal_mode: string }>('PRAGMA journal_mode');
      assert.equal(row?.journal_mode, 'delete');
      del.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to close or back up inside a transaction', () => {
    const db = new Sqlo(':memory:');
    db.exec('CREATE TABLE t (a INTEGER)');
    assert.throws(
      () => db.transaction(() => { db.close(); }),
      /Cannot close the database inside a transaction/,
    );
    assert.throws(
      () => db.transaction(() => { db.backup(':memory:'); }),
      /backup\(\) cannot run inside a transaction/,
    );
    // The failed guards must not have broken the transaction state.
    db.transaction(() => { db.run('INSERT INTO t (a) VALUES (?)', 1); });
    assert.equal(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM t')?.n, 1);
    db.close();
  });
});

describe('Schema: index namespace, defaults, migrations', () => {
  it('rejects an index name reused by a different table', () => {
    const db = new Sqlo(':memory:');
    db.define({
      name: 'idx_a',
      columns: { id: { type: 'INTEGER' } },
      indexes: [{ name: 'idx_shared', columns: ['id'] }],
    });
    assert.throws(
      () => db.define({
        name: 'idx_b',
        columns: { id: { type: 'INTEGER' } },
        indexes: [{ name: 'idx_shared', columns: ['id'] }],
      }),
      /already used by table "idx_a"/,
    );
    db.close();
  });

  it('reserves index names only after the entire definition succeeds', () => {
    const db = new Sqlo(':memory:');
    const columns = { id: { type: 'INTEGER' } } as const;
    const used = { name: 'idx_used', columns: ['id'] };
    const free = { name: 'idx_free', columns: ['id'] };
    try {
      db.define({ name: 'first', columns, indexes: [used] });
      assert.throws(
        () => db.define({ name: 'second', columns, indexes: [free, used] }),
        /already used by table "first"/,
      );
      db.define({ name: 'third', columns, indexes: [free] });
      db.syncAll();
      assert.equal(db.get<{ tbl_name: string }>(
        "SELECT tbl_name FROM sqlite_master WHERE name = 'idx_free'",
      )?.tbl_name, 'third');
    } finally {
      db.close();
    }
  });

  it('treats index names as case-insensitive within each schema', () => {
    const db = new Sqlo(':memory:');
    const columns = { id: { type: 'INTEGER' } } as const;
    const lower = { name: 'idx_name', columns: ['id'] };
    const upper = { name: 'IDX_NAME', columns: ['id'] };
    try {
      assert.throws(
        () => db.define({ name: 'first', columns, indexes: [lower, upper] }),
        /Duplicate index name/,
      );
      db.define({ name: 'first', columns, indexes: [lower] });
      db.define({ name: 'main.FIRST', columns, indexes: [upper] });
      assert.throws(
        () => db.define({ name: 'MAIN.second', columns, indexes: [upper] }),
        /already used by table/,
      );
    } finally {
      db.close();
    }
  });

  it('allows re-defining the same table with the same index name', () => {
    const db = new Sqlo(':memory:');
    const schema = {
      name: 'redef',
      columns: { id: { type: 'INTEGER' as const } },
      indexes: [{ name: 'idx_redef', columns: ['id'] }],
    };
    db.define(schema);
    db.define(schema);
    db.close();
  });

  it('round-trips literal, NULL and expression defaults through reflect + diff', () => {
    const db = new Sqlo(':memory:');
    db.exec(`CREATE TABLE defaults (
      a TEXT DEFAULT 'draft',
      b INTEGER DEFAULT 0,
      c TEXT DEFAULT NULL,
      d TEXT DEFAULT CURRENT_TIMESTAMP,
      e TEXT DEFAULT (datetime('now'))
    )`);
    const actual = reflectTableSchema(db, 'defaults');
    const desired: TableDef = {
      name: 'defaults',
      columns: {
        a: { type: 'TEXT', default: 'draft' },
        b: { type: 'INTEGER', default: 0 },
        c: { type: 'TEXT', default: null },
        d: { type: 'TEXT', default: sql`CURRENT_TIMESTAMP` },
        e: { type: 'TEXT', default: sql`(datetime('now'))` },
      },
    };
    const diff = schemaDiff(actual, desired);
    assert.deepEqual(diff.changedColumns, []);
    assert.deepEqual(diff.addedColumns, []);
    db.close();
  });

  it('schema-qualifies DROP INDEX for attached databases', () => {
    const diff = schemaDiff(
      {
        name: 'aux.items',
        columns: { a: { type: 'TEXT' } },
        indexes: [{ name: 'idx_items_a', columns: ['a'], unique: true }],
      },
      {
        name: 'aux.items',
        columns: { a: { type: 'TEXT' } },
        indexes: [{ name: 'idx_items_a', columns: ['a'] }],
      },
    );
    assert.ok(diff.statements.includes('DROP INDEX IF EXISTS "aux"."idx_items_a";'));
  });

  it('rejects duplicate or empty migration names', () => {
    const db = new Sqlo(':memory:');
    assert.throws(
      () => db.migrate([
        { name: 'm1', up: 'SELECT 1' },
        { name: 'm1', up: 'SELECT 1' },
      ]),
      /Duplicate migration name/,
    );
    assert.throws(() => db.migrate([{ name: '', up: 'SELECT 1' }]), /non-empty name/);
    db.close();
  });
});

describe('MultiSqlo: tenant isolation', () => {
  it('ignores options.path — every tenant keeps its own file', () => {
    const dir = tmpDir();
    try {
      const pool = new MultiSqlo({ dir, options: { path: join(dir, 'override.db') } });
      pool.for('u1');
      pool.for('u2');
      assert.deepEqual(readdirSync(dir).sort(), ['u1.db', 'u2.db']);
      pool.closeAll();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a fileName strategy that maps two tenants to one file', () => {
    const dir = tmpDir();
    try {
      const pool = new MultiSqlo({ dir, fileName: () => 'same.db' });
      pool.for('u1');
      assert.throws(() => pool.for('u2'), /each tenant must have its own database file/);
      pool.closeAll();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('AsyncSqlo: transaction isolation and parity', () => {
  it('never merges a concurrent transaction into an open one', async () => {
    const db = new AsyncSqlo(':memory:');
    await db.exec('CREATE TABLE t (v INTEGER)');

    let releaseA!: () => void;
    const gate = new Promise<void>((resolve) => { releaseA = resolve; });
    let startedA!: () => void;
    const aStarted = new Promise<void>((resolve) => { startedA = resolve; });

    const a = db.transaction(async (tx) => {
      await tx.run('INSERT INTO t VALUES (1)');
      startedA();
      await gate;
      throw new Error('A fails');
    }).catch((err: Error) => err);

    await aStarted;
    const b = db.transaction(async (tx) => {
      await tx.run('INSERT INTO t VALUES (2)');
    });

    // Give B every chance to (incorrectly) join A before A fails.
    await new Promise((resolve) => setTimeout(resolve, 25));
    releaseA();
    await a;
    await b;

    assert.deepEqual(await db.all('SELECT v FROM t'), [{ v: 2 }]);
    await db.close();
  });

  it('validates journalMode and busyTimeout like the sync API', () => {
    assert.throws(
      () => new AsyncSqlo(':memory:', { journalMode: 'BOGUS' as never }),
      /Invalid journalMode/,
    );
    assert.throws(() => new AsyncSqlo(':memory:', { busyTimeout: -1 }), /Invalid busyTimeout/);
    assert.throws(() => new AsyncSqlo(':memory:', { statementCache: -1 }), /Invalid statementCache/);
  });

  it('refuses close()/backup() inside a transaction callback', async () => {
    const db = new AsyncSqlo(':memory:');
    await db.exec('CREATE TABLE t (v INTEGER)');
    await assert.rejects(
      db.transaction(async () => { await db.close(); }),
      /close\(\) cannot run inside a transaction/,
    );
    await assert.rejects(
      db.transaction(async () => { await db.backup(':memory:'); }),
      /backup\(\) cannot run inside a transaction/,
    );
    await db.close();
  });

  it('binds booleans and exposes the introspection surface', async () => {
    const dir = tmpDir();
    const file = join(dir, 'async.db');
    const db = new AsyncSqlo(file);
    try {
      const t = db.define({
        name: 'flags',
        columns: {
          id: { type: 'INTEGER', primaryKey: true, autoIncrement: true },
          flag: { type: 'BOOLEAN' },
        },
      });
      await t.sync();
      const row = await t.insert({ flag: true });
      assert.equal(row.flag, 1);
      assert.equal((await t.findAll({ flag: true })).length, 1);

      assert.match(await db.version(), /^\d+\.\d+\.\d+/);
      assert.equal(await db.tableExists('flags'), true);
      assert.equal(await db.tableExists('missing'), false);

      const aux = join(dir, 'aux.db');
      await db.attach(aux, 'aux');
      assert.ok((await db.databaseList()).some((entry) => entry.name === 'aux'));
      await db.detach('aux');
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects duplicate migration names', async () => {
    const db = new AsyncSqlo(':memory:');
    await assert.rejects(
      db.migrate([
        { name: 'dup', up: 'SELECT 1' },
        { name: 'dup', up: 'SELECT 1' },
      ]),
      /Duplicate migration name/,
    );
    await db.close();
  });
});

describe('types: input ergonomics', () => {
  it('accepts boolean writes for BOOLEAN columns and optional INTEGER keys', () => {
    const db = new Sqlo(':memory:');
    const t = db.define({
      name: 'typed',
      columns: {
        id: { type: 'INTEGER', primaryKey: true },
        flag: { type: 'BOOLEAN' },
      },
    });
    t.sync();
    const row = t.insert({ flag: true });
    assert.equal(row.flag, 1);
    assert.equal(row.id, 1);
    db.close();
  });

  it('requires primary-key values on WITHOUT ROWID inserts', () => {
    const db = new Sqlo(':memory:');
    const t = db.define({
      name: 'typed_cp',
      withoutRowId: true,
      columns: {
        org: { type: 'INTEGER', primaryKey: true },
        id: { type: 'INTEGER', primaryKey: true },
      },
    });
    t.sync();
    assert.throws(() => {
      // @ts-expect-error WITHOUT ROWID has no rowid alias — both keys are required.
      t.insert({ org: 1 });
    }, /NOT NULL constraint failed/);
    db.close();
  });
});

describe('defensive paths', () => {
  it('validates connection options and evicts cached statements', () => {
    assert.throws(() => new Sqlo({ busyTimeout: -1 }), /Invalid busyTimeout/);
    assert.throws(() => new Sqlo({ busyTimeout: 1.5 }), /Invalid busyTimeout/);
    const db = new Sqlo({ path: ':memory:', statementCache: 1 });
    db.exec('CREATE TABLE cache_evict (a INTEGER)');
    db.all('SELECT 1 AS a');
    db.all('SELECT 2 AS a'); // evicts the first statement
    db.all('SELECT 1 AS a');
    db.close();
  });

  it('does not treat quoted AND/OR as top-level boolean operators', () => {
    const db = new Sqlo(':memory:');
    const t = db.define({ name: 'quoted', columns: { note: { type: 'TEXT' }, a: { type: 'INTEGER' } } });
    t.sync();
    assert.equal(
      t.query().where(sql`note = 'x OR y'`).toSql().sql,
      'SELECT * FROM "quoted" WHERE note = \'x OR y\'',
    );
    assert.equal(
      t.query().where(sql`note = 'it''s OR x'`).toSql().sql,
      'SELECT * FROM "quoted" WHERE note = \'it\'\'s OR x\'',
    );
    assert.equal(
      t.query().where(sql`"a" = 1`).toSql().sql,
      'SELECT * FROM "quoted" WHERE "a" = 1',
    );
    assert.match(t.query().where(sql`[a] = 1 OR [a] = 2`).toSql().sql, /\(\[a\] = 1 OR \[a\] = 2\)/);
    db.close();
  });

  it('normalizes reference key order, Date defaults and non-wrapping parens in diff', () => {
    const ref = (reordered: boolean): TableDef => ({
      name: 'refs',
      columns: {
        p: {
          type: 'INTEGER',
          references: reordered
            ? { onDelete: 'CASCADE', column: 'id', table: 'parent' }
            : { table: 'parent', column: 'id', onDelete: 'CASCADE' },
        },
      },
    });
    assert.deepEqual(schemaDiff(ref(true), ref(false)).changedColumns, []);

    const dated = (): TableDef => ({ name: 'd', columns: { x: { type: 'TEXT', default: new Date(0) } } });
    assert.deepEqual(schemaDiff(dated(), dated()).changedColumns, []);

    const expr = (): TableDef => ({ name: 'e', columns: { v: { type: 'TEXT', default: sql`(a) + (b)` } } });
    assert.deepEqual(schemaDiff(expr(), expr()).changedColumns, []);
  });

  it('async findById rejects composite keys; unclonable params reject cleanly', async () => {
    const db = new AsyncSqlo(':memory:');
    const t = db.define({
      name: 'cp_async',
      withoutRowId: true,
      columns: {
        a: { type: 'INTEGER', primaryKey: true },
        b: { type: 'INTEGER', primaryKey: true },
      },
    });
    await t.sync();
    await assert.rejects(t.findById(1), /composite primary key/);

    await assert.rejects(db.run('SELECT ? AS v', () => {}), /could not be cloned/);
    assert.deepEqual(await db.get('SELECT 1 AS v'), { v: 1 });

    await assert.rejects(db.migrate([{ name: '', up: 'SELECT 1' }]), /non-empty name/);
    await assert.rejects(db.tableExists('a.b.c'), /expected "table" or "schema.table"/);
    await assert.rejects(db.attach(':memory:', 'a.b'), /requires a plain name/);
    await db.close();
  });

  it('worker protocol rejects unknown ops and unbalanced transaction commands', async () => {
    const workerPath = fileURLToPath(new URL('../async-worker.js', import.meta.url));
    const worker = new Worker(workerPath, {
      workerData: { path: ':memory:', options: { statementCache: 2 } },
    });
    let nextId = 1;
    const call = (op: string, sql = '', params: unknown[] = []): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const onMessage = (msg: { id: number; ok: boolean; data?: unknown; error?: { message: string } }) => {
          if (msg.id !== id) return;
          worker.off('message', onMessage);
          if (msg.ok) resolve(msg.data);
          else reject(new Error(msg.error?.message ?? 'worker error'));
        };
        worker.on('message', onMessage);
        worker.postMessage({ id, op, sql, params });
      });

    try {
      await call('exec', 'CREATE TABLE w (a INTEGER)');
      await call('exec', 'INSERT INTO w (a) VALUES (1)');
      for (let i = 0; i < 4; i++) await call('all', `SELECT ${i} AS v`);
      await assert.rejects(call('bogus'), /Unknown operation/);
      await assert.rejects(call('txCommit'), /txCommit without an open transaction/);
      await assert.rejects(call('txRollback'), /txRollback without an open transaction/);
      const exited = new Promise<void>((resolve) => worker.once('exit', () => resolve()));
      await call('close');
      await exited;
    } finally {
      await worker.terminate().catch(() => undefined);
    }
  });
});

describe('remaining edges', () => {
  it('rejects AUTOINCREMENT with WITHOUT ROWID, including direct DDL', () => {
    const db = new Sqlo(':memory:');
    assert.throws(
      () => db.define({
        name: 'wr_auto',
        withoutRowId: true,
        columns: { id: { type: 'INTEGER', primaryKey: true, autoIncrement: true } },
      }),
      /AUTOINCREMENT is not allowed in a WITHOUT ROWID table/,
    );
    assert.throws(
      () => columnDDL({ type: 'INTEGER', autoIncrement: true } as never),
      /single-column INTEGER PRIMARY KEY/,
    );
    db.close();
  });

  it('emits executable migration statements for multiple added indexes', () => {
    const db = new Sqlo(':memory:');
    db.exec('CREATE TABLE t_idx (a TEXT, b TEXT)');
    const diff = schemaDiff(
      { name: 't_idx', columns: { a: { type: 'TEXT' }, b: { type: 'TEXT' } } },
      {
        name: 't_idx',
        columns: { a: { type: 'TEXT' }, b: { type: 'TEXT' } },
        indexes: [
          { name: 'i_a', columns: ['a'] },
          { name: 'i_b', columns: ['b'] },
        ],
      },
    );
    assert.equal(diff.statements.length, 2);
    for (const statement of diff.statements) assert.match(statement, /;$/);
    // Without the terminators this throws "near CREATE: syntax error".
    db.exec(diff.statements.join('\n'));
    db.close();
  });

  it('treats table-level CHECK constraints as an order-insensitive set', () => {
    const from: TableDef = {
      name: 'checked',
      columns: { x: { type: 'INTEGER' } },
      checks: ['x > 0', 'x < 10'],
    };
    const to: TableDef = {
      name: 'checked',
      columns: { x: { type: 'INTEGER' } },
      checks: ['x < 10', 'x > 0'],
    };
    assert.deepEqual(schemaDiff(from, to).warnings, []);
  });

  it('ignores keywords inside SQL comments when reflecting table options', () => {
    const db = new Sqlo(':memory:');
    db.exec('CREATE TABLE c_block (a INTEGER /* STRICT */, b TEXT /* WITHOUT ROWID AUTOINCREMENT */)');
    const block = reflectTableSchema(db, 'c_block');
    assert.ok(!block.strict);
    assert.ok(!block.withoutRowId);

    db.exec('CREATE TABLE c_line (a INTEGER PRIMARY KEY) -- STRICT WITHOUT ROWID AUTOINCREMENT');
    const line = reflectTableSchema(db, 'c_line');
    assert.ok(!line.strict);
    assert.ok(!line.withoutRowId);
    assert.ok(!line.columns.a?.autoIncrement);
    db.close();
  });

  it('MultiSqlo forces open connections and retains instances that fail to close', () => {
    const dir = tmpDir();
    try {
      const pool = new MultiSqlo({ dir, options: { open: false } });
      const db = pool.for('u1');
      assert.equal(db.isOpen, true);
      const t = db.define({
        name: 'u_notes',
        columns: { id: { type: 'INTEGER', primaryKey: true }, body: { type: 'TEXT' } },
      });
      t.sync();
      t.insert({ id: 1, body: 'x' });

      // closeAll cannot close a connection with an open transaction; the
      // instance must stay in the pool so it can be retried.
      assert.throws(
        () => db.transaction(() => pool.closeAll()),
        /Cannot close the database inside a transaction/,
      );
      assert.equal(pool.size, 1);
      pool.closeAll();
      assert.equal(pool.size, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('reflection, checksums and async logging', () => {
  it('reflects foreign keys and round-trips them through schemaDiff', () => {
    const db = new Sqlo(':memory:');
    db.exec('CREATE TABLE parents (id INTEGER PRIMARY KEY)');
    db.exec(
      'CREATE TABLE children ('
      + 'id INTEGER PRIMARY KEY, '
      + 'parent_id INTEGER REFERENCES parents(id) ON DELETE CASCADE ON UPDATE SET NULL)',
    );
    const actual = reflectTableSchema(db, 'children');
    assert.deepEqual(actual.columns.parent_id?.references, {
      table: 'parents',
      column: 'id',
      onDelete: 'CASCADE',
      onUpdate: 'SET NULL',
    });
    const desired: TableDef = {
      name: 'children',
      columns: {
        id: { type: 'INTEGER', primaryKey: true },
        parent_id: {
          type: 'INTEGER',
          references: { table: 'parents', column: 'id', onDelete: 'CASCADE', onUpdate: 'SET NULL' },
        },
      },
    };
    assert.deepEqual(schemaDiff(actual, desired).changedColumns, []);
    db.close();
  });

  it('detects an edited applied migration and backfills legacy rows', () => {
    const db = new Sqlo(':memory:');
    // Legacy version table (no checksum column).
    db.exec('CREATE TABLE _sqlo_migrations (name TEXT PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL)');
    db.run('INSERT INTO _sqlo_migrations (name, applied_at) VALUES (?, ?)', '001', new Date().toISOString());
    db.migrate([{ name: '001', up: 'CREATE TABLE legacy_ok (id INTEGER)' }]);
    const row = db.get<{ checksum: string | null }>('SELECT checksum FROM _sqlo_migrations WHERE name = ?', '001');
    assert.equal(typeof row?.checksum, 'string');

    assert.throws(
      () => db.migrate([{ name: '001', up: 'CREATE TABLE legacy_ok (id INTEGER, x TEXT)' }]),
      /changed after it was applied.*checksum mismatch/,
    );
    // The unchanged definition is still accepted.
    db.migrate([{ name: '001', up: 'CREATE TABLE legacy_ok (id INTEGER)' }]);
    db.close();
  });

  it('forwards worker log events through AsyncSqlo onLog', async () => {
    const entries: LogEntry[] = [];
    const db = new AsyncSqlo(':memory:', {
      onLog: (entry) => entries.push(entry),
      logLevel: 'debug',
    });
    await db.exec('CREATE TABLE logged (a INTEGER)');
    await db.run('INSERT INTO logged (a) VALUES (?)', 1);
    await db.transaction(async (tx) => {
      await tx.run('INSERT INTO logged (a) VALUES (?)', 2);
    });
    await db.close();

    assert.ok(entries.some((entry) => entry.event === 'query' && entry.sql?.startsWith('INSERT')));
    assert.ok(entries.some((entry) => entry.event === 'transaction' && entry.message === 'BEGIN transaction'));
    assert.ok(entries.some((entry) => entry.event === 'transaction' && entry.message === 'COMMIT transaction'));
  });
});
