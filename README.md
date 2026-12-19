# @chaeco/sqlo

`@chaeco/sqlo` is a synchronous, SQLite-only ORM for Node.js on `node:sqlite`: plain-object schema DSL, typed CRUD models, a fluent query builder, SQL migrations and an optional worker-thread wrapper, zero dependencies.

[简体中文](./README.zh-CN.md) · [Install](#install) · [Quick start](#quick-start) · [API](#api) · [Errors](#errors)

<details open>
<summary><strong>Architecture · Two execution paths to SQLite</strong></summary>

```mermaid
flowchart TD
    App["Application"] --> Sync["Model and QueryBuilder"]
    App --> Async["AsyncModel and AsyncQueryBuilder"]
    Sync --> Core["Sqlo"]
    Async --> Client["AsyncSqlo"]
    Client -->|RPC| Worker["Worker thread"]
    Core --> Local["DatabaseSync on the calling thread"]
    Worker --> Remote["DatabaseSync on the worker"]
    Pool["MultiSqlo"] -->|One Sqlo per open tenant| Core
```

Both query builders compile SQL on the calling thread. `Sqlo` runs it there; `AsyncSqlo` delegates execution to a worker that owns a separate `node:sqlite` connection. `MultiSqlo` manages synchronous tenant connections.

</details>

**[English](./README.md) · [简体中文](./README.zh-CN.md) · [CHANGELOG](./CHANGELOG.md) · [llms.txt](./llms.txt) · [AGENTS.md](./AGENTS.md)**

## Install

<details open>
<summary>Package, runtime and ESM requirements</summary>

**0.9.0:** Await nested worker transactions one at a time. A transaction handle and its bound models expire when its callback returns. See the [release notes](./CHANGELOG.md).

```bash
npm install @chaeco/sqlo
```

| Requirement | Value | Detail |
|---|---|---|
| Node.js | 22.x from 22.18.0, or 24.4.0 and later | Both ranges support native connection state and integer/constraint options. Node 23 and Node 24.0–24.3 are outside the contract; no SQLite flag is required. |
| Module system | ESM only | `"type": "module"`; `main` and `types` point at `dist/index.js` and `dist/index.d.ts`. No CommonJS build. |
| Runtime dependencies | none | No postinstall step, no native binary, no compilation. |
| Database | SQLite | Accessed through `node:sqlite`'s `DatabaseSync`. No other engine is supported. |

```ts
import { Sqlo } from '@chaeco/sqlo';

const db = new Sqlo({ path: './app.db' }); // or new Sqlo('./app.db'), or { path: ':memory:' }
```

</details>

## Quick start

<details open>
<summary>Define, sync and query an in-memory table</summary>

Save this as `quick-start.mjs` and run `node quick-start.mjs`. It uses an in-memory database and leaves no database files.

```ts
import { Sqlo } from '@chaeco/sqlo';

const db = new Sqlo({ path: ':memory:' });

const users = db.define({
  name: 'users',
  columns: {
    id: { type: 'INTEGER', primaryKey: true, autoIncrement: true },
    name: { type: 'TEXT', notNull: true },
    email: { type: 'TEXT', notNull: true },
    age: { type: 'INTEGER' },
  },
  indexes: [{ name: 'idx_users_email', columns: ['email'], unique: true }],
});

users.sync();                                   // DDL is explicit: nothing is created implicitly
const alice = users.insert({ name: 'alice', email: 'a@x.io', age: 30 });
//    ^? { id: number; name: string; email: string; age: number | null }

const found = users.findById(alice.id);         // Row | undefined
const adults = users.findAll({ age: { gte: 18 } }); // Row[]
db.close();
```

| Step | API | Notes |
|---|---|---|
| Open | `new Sqlo(options)` | `path` defaults to `':memory:'`. |
| Declare | `db.define(schema)` | Validates the schema and builds typed methods. Does not touch the database. |
| Create | `model.sync()` | Emits `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS`. |
| Read/write | `insert`, `findById`, `findOne`, `findAll`, `update`, `delete`, `count`, `exists` | Every value is bound as a parameter. |
| Query | `model.query()` | Fluent SELECT builder; terminal calls are `all`, `first`, `count`, `pluck`. |
| Close | `db.close()` | Throws when called inside a transaction. |

</details>

## API

<details>
<summary>Connection, models, queries and schema tools</summary>

Snippets in this section assume the `db` and `users` values created in [Quick start](#quick-start). Class members use the same contract layout as top-level exports, one level deeper.

| Export | Kind | Signature |
|---|---|---|
| `Sqlo` | class | `new Sqlo(options?: SqloOptions \| string)` |
| `Model` | class | `new Model(exec, schema)` |
| `QueryBuilder` | class | `new QueryBuilder(exec, table)` |
| `MultiSqlo` | class | `new MultiSqlo(options: MultiSqloOptions)` |
| `AsyncSqlo` | class | `new AsyncSqlo(path: string, options?: AsyncSqloOptions)` |
| `AsyncModel` | class | `new AsyncModel(exec, schema)` |
| `AsyncQueryBuilder` | class | `new AsyncQueryBuilder(exec, table)` |
| `sql`, `sql.ident`, `raw` | value / function | fragment builders |
| `quoteIdent`, `quoteTable`, `isFragment`, `isIdent` | function | identifier and type-guard helpers |
| `tableDDL`, `columnDDL`, `indexDDLs` | function | DDL generators |
| `schemaDiff`, `generateMigrationSql` | function | schema comparison |
| `reflectTableSchema` | function | live-schema introspection |
| `loadTableDefSync` | function | JSON schema loader |
| `loadMigrationsSync`, `loadMigrations` | function | migration-file loaders |
| `isBusyError`, `isConstraintError`, `SQLITE` | function / value | SQLite error classification |

### `new Sqlo(options?) => Sqlo`

<details>
<summary>Open a connection and configure SQLite</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `options` | `SqloOptions \| string` | no | `{ path: ':memory:' }` | Options object, or a bare path string. |

| Option | Type | Default | Description |
|---|---|---|---|
| `path` | `string` | `':memory:'` | Database file path, or `':memory:'` for a private in-memory database. An in-memory database is destroyed on `close()`. |
| `open` | `boolean` | `true` | Open the connection in the constructor. With `false`, the connection stays closed until `db.open()`. |
| `readBigInts` | `boolean` | `false` | Read `INTEGER` values as `bigint`. Row types still say `number`; see [Compatibility](#compatibility). |
| `enableForeignKeyConstraints` | `boolean` | `true` | Sets `PRAGMA foreign_keys`; `ON DELETE` / `ON UPDATE` actions fire only when enabled. |
| `enableDoubleQuotedStringLiterals` | `boolean` | `false` | Passed through to `node:sqlite`. |
| `allowExtension` | `boolean` | `false` | Passed through to `node:sqlite`. |
| `busyTimeout` | `number` | `5000` | Milliseconds for `PRAGMA busy_timeout`, i.e. how long a statement waits for the write lock before failing with SQLITE_BUSY. `0` disables the PRAGMA (SQLite's own fail-fast default). Must be an integer `>= 0`. |
| `journalMode` | `'DELETE' \| 'TRUNCATE' \| 'PERSIST' \| 'MEMORY' \| 'WAL' \| 'OFF'` | not applied | Applied as `PRAGMA journal_mode` only when the option is present. The mode is a persistent property of the file, so an existing WAL database stays in WAL until you pass `'DELETE'` explicitly. A no-op for `:memory:`. |
| `statementCache` | `number` | `128` | Maximum number of prepared statements held in the per-connection LRU cache. `0` disables caching. Must be an integer `>= 0`. |
| `onLog` | `(entry: LogEntry) => void` | not set | Behaviour-logging window; see [Logging](#logging). |
| `logLevel` | `'debug' \| 'info' \| 'warn' \| 'error'` | `'warn'` | Minimum severity delivered to `onLog`; the threshold is inclusive. |
| `baseColumns` | `Record<string, ColumnDef>` | `{}` | Columns merged into every `db.define()` call on this connection; see [Shared base columns](#shared-base-columns). |

**Returns** `Sqlo` — a connection that implements the internal `Executor` interface (`prepare`, optional `transaction`), so models and query builders can run against it.
**Throws** — `Error` for an unsupported `journalMode`, a non-integer or negative `busyTimeout`, a non-integer or negative `statementCache`; `node:sqlite` errors when the file cannot be opened.

```ts
import { Sqlo } from '@chaeco/sqlo';

const memory = new Sqlo();
const file = new Sqlo({ path: './app.db', journalMode: 'WAL', busyTimeout: 2000 });
const lazy = new Sqlo({ path: './app.db', open: false });
lazy.open(); // required before the first statement

memory.close();
file.close();
lazy.close();
```

#### Connection state

<details>
<summary>Inspect and manage the connection</summary>

| Member | Type | Behaviour |
|---|---|---|
| `db.isOpen` | `boolean` (getter) | Mirrors `DatabaseSync.isOpen`. `false` after `close()` or when constructed with `open: false`. |
| `db.version` | `string` (getter) | `sqlite_version()` of the running Node build (for example `'3.54.1'`). Requires an open connection. |
| `db.statementCacheSize` | `number` (getter) | Number of statements currently cached; always `0` when `statementCache` is `0`. |
| `db.raw()` | `() => DatabaseSync` | The underlying `node:sqlite` instance. Escape hatch; DDL executed through it bypasses statement-cache invalidation. |
| `db.clearStatementCache()` | `() => void` | Drops every cached statement; they are re-prepared lazily. Call it after DDL performed through `raw()`. |
| `db.close()` | `() => void` | Closes the connection and clears the cache. **Throws** `Error('Cannot close the database inside a transaction — commit or roll back first.')` while a transaction is open. Idempotent. |
| `db.open()` | `() => void` | Reopens a closed connection at the construction path and re-applies `busy_timeout` (and `journal_mode` when it was set explicitly). Idempotent. `:memory:` contents do not survive a close. |

```ts
db.exec('CREATE TABLE raw_side (id INTEGER PRIMARY KEY)');
db.raw().exec('ALTER TABLE raw_side ADD COLUMN note TEXT'); // invisible to DDL auto-detection
db.clearStatementCache();
console.log(db.isOpen, db.version, db.statementCacheSize);
```

</details>

</details>

### `db.define(schema) => Model`

<details>
<summary>Map a table definition to a typed model</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `schema` | `TableDef` | yes | — | Table definition. `baseColumns` from the connection are merged in first; a schema column with the same name overrides the base column. |

**Returns** `Model<Row, Insert, Patch>` — typed CRUD bound to the table, using the inferred `RowOf` / `InsertOf` / `PatchOf` shapes. The table is **not** created; call `model.sync()` or `db.syncAll()`.
**Throws** — `Error('Invalid schema for table "<name>": …')` listing every validation error; `Error` when an index name is already declared by another table in the same schema (SQLite index names are per-schema). Emits `process.emitWarning` with code `SQLO_SCHEMA_WARNING` for non-standard column types and `SQLO_FOREIGN_KEYS_DISABLED` when `references` is declared on a connection with foreign-key enforcement disabled.

```ts
const users = db.define({
  name: 'users',
  columns: {
    id: { type: 'INTEGER', primaryKey: true, autoIncrement: true },
    name: { type: 'TEXT', notNull: true },
  },
});
users.sync();
```

#### Schema DSL: `TableDef`

<details>
<summary>Table properties and constraints</summary>

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | `string` | yes | `"table"` or `"schema.table"` for an attached database. Must match `/^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)?$/`. |
| `columns` | `Record<string, ColumnDef>` | yes | At least one column. Declaration order is preserved in the DDL. |
| `indexes` | `readonly IndexDef[]` | no | Extra indexes; emitted by `model.sync()` and by `indexDDLs()`. |
| `checks` | `readonly (SqlFragment \| string)[]` | no | Table-level `CHECK` constraints, emitted as `CONSTRAINT "chk_<table>_<i>" CHECK (...)`. Must not contain bound parameters. |
| `strict` | `boolean` | no | Appends `STRICT` (SQLite ≥ 3.37). Column types are then limited to `INT`, `INTEGER`, `REAL`, `TEXT`, `BLOB`, `ANY`. |
| `withoutRowId` | `boolean` | no | Appends `WITHOUT ROWID`. Requires at least one `primaryKey` column and forbids `autoIncrement`. |
| `comment` | `string` | no | Documentation only: never emitted in DDL, ignored by `schemaDiff`, not readable by `reflectTableSchema`. |

Table options are emitted in SQLite's required order, `WITHOUT ROWID, STRICT` (`STRICT WITHOUT ROWID` is a syntax error).

</details>

#### Schema DSL: `ColumnDef`

<details>
<summary>Column options and defaults</summary>

| Field | Type | Default | Emitted as / effect |
|---|---|---|---|
| `type` | `string` | — | Column type, uppercased and emitted verbatim. Must match `/^[A-Za-z_][A-Za-z0-9_ ]*(?:\(\s*\d+\s*(?:,\s*\d+\s*)?\))?$/` and must not contain a constraint keyword (`PRIMARY`, `KEY`, `NOT`, `NULL`, `DEFAULT`, `UNIQUE`, `CHECK`, `REFERENCES`, `COLLATE`, `CONSTRAINT`, `AUTOINCREMENT`, `GENERATED`, `AS`, `WITHOUT`, `ROWID`, `STRICT`). |
| `primaryKey` | `boolean` | `false` | `PRIMARY KEY`. With more than one such column, a single table-level `PRIMARY KEY (a, b)` is emitted instead. |
| `autoIncrement` | `boolean` | `false` | `AUTOINCREMENT`; requires `type: 'INTEGER'` and `primaryKey: true` on the only primary-key column, and is rejected for `WITHOUT ROWID` tables. |
| `notNull` | `boolean` | `false` | `NOT NULL`. |
| `unique` | `boolean` | `false` | `UNIQUE`. |
| `collate` | `string` | — | `COLLATE <name>`; the name must be a plain identifier (`BINARY`, `NOCASE`, `RTRIM`, or a registered custom collation). |
| `default` | `unknown` | — | `DEFAULT <literal>`. Accepts number, bigint, boolean (`1`/`0`), string (single quotes doubled), `null`, or a **parameterless** `sql` fragment such as ``sql`(datetime('now'))` ``. Bound parameters are rejected. |
| `check` | `SqlFragment \| string` | — | `CHECK (<expr>)`. A plain string is treated as raw SQL; a fragment must not carry parameters. |
| `references.table` | `string` | — | `REFERENCES "<table>"`; plain identifier, same database only. |
| `references.column` | `string` | — | Referenced column. |
| `references.onDelete` | `RefAction` | — | `ON DELETE <action>`. |
| `references.onUpdate` | `RefAction` | — | `ON UPDATE <action>`. |
| `comment` | `string` | — | Documentation only; never stored. |

`RefAction` is one of `'CASCADE'`, `'SET NULL'`, `'SET DEFAULT'`, `'RESTRICT'`, `'NO ACTION'`.

</details>

#### Schema DSL: `IndexDef`

<details>
<summary>Index properties and uniqueness</summary>

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | `string` | yes | Plain SQL identifier, unique within the schema. |
| `columns` | `readonly (string \| { name: string; direction?: 'ASC' \| 'DESC' })[]` | yes | At least one column; each must exist in `columns`. |
| `unique` | `boolean` | no | Emits `CREATE UNIQUE INDEX`. |
| `where` | `SqlFragment \| string` | no | Partial-index predicate, appended as `WHERE <expr>`; must not carry parameters. |

</details>

#### Column types and JavaScript types

<details>
<summary>Mapping SQLite values to JS values</summary>

| SQLite type | TypeScript row type | TypeScript input type | Allowed in `STRICT` |
|---|---|---|---|
| `INTEGER` | `number` | `number` | yes |
| `INT` | `number` | `number` | yes |
| `INT2`, `INT8` | `number` | `number` | no |
| `TINYINT`, `SMALLINT`, `MEDIUMINT`, `BIGINT` | `number` | `number` | no |
| `REAL`, `DOUBLE`, `FLOAT` | `number` | `number` | `REAL` only |
| `NUMERIC`, `DECIMAL` | `number` | `number` | no |
| `BOOLEAN` | `number` | `number \| boolean` | no |
| `TEXT`, `CLOB` | `string` | `string` | `TEXT` only |
| `CHAR`, `VARCHAR`, `NCHAR`, `NVARCHAR` | `string` | `string` | no |
| `DATE`, `DATETIME`, `TIMESTAMP` | `string` | `string` | no |
| `BLOB` | `Uint8Array` | `Uint8Array` | yes |
| `ANY` | `string` | `string` | yes |
| any other safe name (for example `UNSIGNED BIG INT`, `LONGTEXT`) | `string` | `string` | no |

Non-standard names are legal (SQLite applies type affinity) but raise a `SQLO_SCHEMA_WARNING`; they are mapped to `string` in TypeScript because they are not part of the mapped set. `ANY` is accepted inside `STRICT` tables; outside `STRICT` it is not in the mapped set either, so it warns and types as `string`.

</details>

#### Nullability and insert requirements

<details>
<summary>Which fields can be null or omitted</summary>

| Column shape | Row type | Required on insert |
|---|---|---|
| `autoIncrement: true` | non-null | no |
| `primaryKey: true`, `type: 'INTEGER'`, rowid table | non-null | no — SQLite assigns the next rowid |
| `primaryKey: true`, any other type, rowid table | non-null | yes |
| `primaryKey: true` in a `WITHOUT ROWID` table | non-null | yes — such tables have no rowid alias |
| `notNull: true` | non-null | yes, unless the column has a `default` |
| `notNull: false` | `T \| null` | no; `null` is accepted explicitly |

```ts
import { sql, type TableDef, type RowOf, type InsertOf, type PatchOf } from '@chaeco/sqlo';

const postsSchema = {
  name: 'posts',
  columns: {
    id: { type: 'INTEGER', primaryKey: true, autoIncrement: true },
    userId: { type: 'INTEGER', notNull: true, references: { table: 'users', column: 'id', onDelete: 'CASCADE' } },
    title: { type: 'TEXT', notNull: true },
    body: { type: 'TEXT' },
    status: { type: 'TEXT', notNull: true, default: 'draft' },
    createdAt: { type: 'TEXT', notNull: true, default: sql`(datetime('now'))` },
  },
  checks: [sql`length(title) > 0`],
  strict: true,
} as const satisfies TableDef;

type Post = RowOf<typeof postsSchema>;      // { id: number; userId: number; title: string; body: string | null; status: string; createdAt: string }
type NewPost = InsertOf<typeof postsSchema>; // id and createdAt optional
type PostPatch = PatchOf<typeof postsSchema>;
```

</details>

#### Schemas from JSON

<details>
<summary>Load a table definition from a file</summary>

`check`, `checks` and a partial index `where` also accept plain SQL strings, so a whole table definition can live in JSON and be loaded with `loadTableDefSync`. JSON cannot express bound-parameter fragments, so constraints there must be string expressions.

</details>

#### Shared base columns

<details>
<summary>Reuse a common set of columns</summary>

`baseColumns` (on `Sqlo`, `AsyncSqlo` and `MultiSqlo.options`) declares columns once per connection. They are merged into each `define()` schema before validation and DDL generation, with the schema's own columns winning on name collisions, and they participate in `RowOf` / `InsertOf` / `PatchOf` like ordinary columns.

```ts
import { Sqlo, sql } from '@chaeco/sqlo';

const db = new Sqlo({
  path: ':memory:',
  baseColumns: {
    id: { type: 'INTEGER', primaryKey: true, autoIncrement: true },
    created_at: { type: 'TEXT', notNull: true, default: sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))` },
  },
});

const users = db.define({ name: 'users', columns: { name: { type: 'TEXT', notNull: true } } });
users.sync(); // creates id, created_at, name
const row = users.insert({ name: 'alice' }); // { id: number; created_at: string; name: string }
```

</details>

#### Composite primary keys and `WITHOUT ROWID`

<details>
<summary>Declare keys spanning multiple columns</summary>

More than one `primaryKey` column compiles to a table-level `PRIMARY KEY (a, b)` constraint; emitting `PRIMARY KEY` on each column would be rejected by SQLite. `WITHOUT ROWID` tables are supported, require a primary key, and are usually composite.

```ts
const memberships = db.define({
  name: 'memberships',
  withoutRowId: true,
  columns: {
    orgId: { type: 'INTEGER', primaryKey: true },
    userId: { type: 'INTEGER', primaryKey: true },
    role: { type: 'TEXT' },
  },
});
memberships.sync();
// CREATE TABLE IF NOT EXISTS "memberships" (
//   "orgId" INTEGER,
//   "userId" INTEGER,
//   "role" TEXT,
//   PRIMARY KEY ("orgId", "userId")
// ) WITHOUT ROWID

const m = memberships.findOne({ orgId: 1, userId: 2 });
```

`findById()` accepts a single value and throws on a composite-key table instead of matching only the first key column. `AUTOINCREMENT` is rejected in a `WITHOUT ROWID` table at `define()` time, because it depends on the rowid.

</details>

#### Comments are documentation-only

<details>
<summary>Where schema comments apply</summary>

| Location | Effect |
|---|---|
| `TableDef.comment` | Kept in the schema object; never emitted in DDL; ignored by `schemaDiff`; not returned by `reflectTableSchema`; preserved by `loadTableDefSync`. |
| `ColumnDef.comment` | Same rules. SQLite has no column-comment syntax, so no round trip through the database exists. |

</details>

#### Foreign keys are enforced by default

<details>
<summary>How references affect related tables</summary>

`enableForeignKeyConstraints` defaults to `true`, so declared `ON DELETE` / `ON UPDATE` actions fire. Declaring `references` on a connection with enforcement disabled emits one `SQLO_FOREIGN_KEYS_DISABLED` warning at `define()` time, because the actions would silently not run.

</details>

</details>

### `db.syncAll() => void`

<details>
<summary>Create missing objects for registered models</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| — | — | — | — | No parameters. |

**Returns** `void` — calls `sync()` on every model defined on this connection, in definition order.
**Throws** — the same DDL errors as `model.sync()`.

```ts
db.syncAll();
```

</details>

### `db.exec(sql) => void`

<details>
<summary>Execute SQL without bound parameters</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `sql` | `string` | yes | — | One or more SQL statements. No parameter binding. |

**Returns** `void`. Clears the prepared-statement cache when the text matches a schema-mutating statement (`CREATE`/`ALTER`/`DROP` of table, index, view, trigger, virtual table; `VACUUM`, `ATTACH`, `DETACH`).
**Throws** — `Error('Database is closed.')` / `Error('Database connection is not open.')`; `node:sqlite` errors for invalid SQL.

```ts
db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
```

</details>

### `db.all(sql, ...params) => Row[]`

<details>
<summary>Read all matching rows</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `sql` | `string` | yes | — | Statement with `?` placeholders. |
| `...params` | `unknown[]` | no | `[]` | Bound values; `boolean` becomes `1`/`0`. |

**Returns** `Row[]` — every row, each normalised from `node:sqlite`'s null-prototype object to a plain object.
**Throws** — connection-closed errors; `node:sqlite` binding and SQL errors.

```ts
const rows = db.all('SELECT * FROM t WHERE id > ?', 10);
```

</details>

### `db.get(sql, ...params) => Row | undefined`

<details>
<summary>Read one row or return undefined</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `sql` | `string` | yes | — | Statement with `?` placeholders. |
| `...params` | `unknown[]` | no | `[]` | Bound values. |

**Returns** `Row | undefined` — the first row, or `undefined` when the result set is empty.
**Throws** — same as `db.all()`.

```ts
const one = db.get('SELECT * FROM t WHERE id = ?', 1);
```

</details>

### `db.run(sql, ...params) => { changes, lastInsertRowid }`

<details>
<summary>Write data and inspect change counts</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `sql` | `string` | yes | — | Statement with `?` placeholders. |
| `...params` | `unknown[]` | no | `[]` | Bound values. |

**Returns** `{ changes: number | bigint; lastInsertRowid: number | bigint }` — from `node:sqlite`; values are `bigint` when `readBigInts` is enabled. Clears the statement cache for schema-mutating SQL.
**Throws** — connection-closed errors; `node:sqlite` constraint and SQL errors.

```ts
const info = db.run('INSERT INTO t (name) VALUES (?)', 'alice');
console.log(info.changes, info.lastInsertRowid);
```

</details>

### `db.prepare(sql) => { all, get, run }`

<details>
<summary>Reuse a parameterized statement</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `sql` | `string` | yes | — | Statement compiled once and served from the cache. |

**Returns** an executor object whose `all(...params)`, `get(...params)` and `run(...params)` behave exactly like the `db.all` / `db.get` / `db.run` triple. This is the `Executor` interface consumed by `Model` and `QueryBuilder`.
**Throws** — connection-closed errors; `node:sqlite` SQL errors at prepare time.

```ts
const stmt = db.prepare('SELECT * FROM t WHERE name = ?');
const alice = stmt.get('alice');
```

</details>

### `db.transaction(fn, options?) => T`

<details>
<summary>Commit, roll back and retry work</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `fn` | `() => T` | yes | — | Synchronous callback. A returned thenable is rejected with `TypeError`. |
| `options.retry` | `number` | no | `0` | Number of automatic re-runs of the whole transaction (fresh `BEGIN`) when the database is busy. |

**Returns** `T` — whatever `fn` returns. The top level uses `BEGIN` / `COMMIT`; nested calls use `SAVEPOINT "sqlo_sp_<depth>"` / `RELEASE`.
**Throws** — `TypeError('Sqlo.transaction() received an async callback (returned a Promise). … use AsyncSqlo.transaction() instead.')` when `fn` returns a thenable; the original error after `ROLLBACK` when `fn` throws; the `COMMIT`/`RELEASE` error after attempting `ROLLBACK` when the commit fails; connection-closed errors.

```ts
db.transaction(() => {
  db.run('INSERT INTO t (name) VALUES (?)', 'a');
  db.run('INSERT INTO t (name) VALUES (?)', 'b');
}, { retry: 5 });
```

Retry rules: the backoff is `50 * 2 ** (attempt - 1)` ms (`50`, `100`, `200`, …) implemented with `Atomics.wait`, so it blocks the thread. Only SQLITE_BUSY errors are retried, and only for top-level transactions — a nested savepoint transaction shares the outer transaction's fate and is never retried. `retry: n` allows at most `n` re-runs after the first failure.

</details>

### `db.migrate(migrations, options?) => MigrationDef[]`

<details>
<summary>Apply pending migrations explicitly</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `migrations` | `MigrationDef[]` | yes | — | Ordered definitions: `{ name: string; up: string \| (db: { exec(sql: string): void }) => void; down?: … }`. Names must be non-empty and unique within the call. |
| `options.schema` | `string` | no | `'main'` | Attached database whose `_sqlo_migrations` table and history are used. |

**Returns** `MigrationDef[]` — the migrations applied by this call, in order. Already-applied migrations (including ones another process applied while this call waited for the write lock) are excluded.
**Throws** — `Error('Every migration must have a non-empty name.')`; `Error('Duplicate migration name: "<name>".')`; `Error('Migration "<name>" changed after it was applied (checksum mismatch). …')`; `Error('Migration "<name>" failed (transaction rolled back).')` or `(rolled back to savepoint)` with the original error in `cause` (an async `up()` surfaces its `TypeError` there).

```ts
import { loadMigrationsSync } from '@chaeco/sqlo';

const applied = db.migrate(loadMigrationsSync('./migrations'));
const status = db.migrationStatus(loadMigrationsSync('./migrations'));
// [{ name: '001_create_users', appliedAt: '2026-12-11T12:00:00.000Z' }]
```

#### Migration rules

<details>
<summary>Ordering, checksums and applied history</summary>

| Rule | Detail |
|---|---|
| Version table | `_sqlo_migrations` with `name TEXT PRIMARY KEY NOT NULL`, `applied_at TEXT NOT NULL`, `checksum TEXT`, created in the target schema (`"audit"."_sqlo_migrations"` for an attached database). Legacy tables without `checksum` are migrated with `ALTER TABLE ... ADD COLUMN`; a concurrent duplicate-column error is ignored. |
| One transaction per migration | Each pending migration runs in `BEGIN IMMEDIATE`, so two processes racing to migrate serialize on the write lock. The applied set is re-read inside the transaction to close the race. A failure rolls back that migration only; earlier ones stay applied. |
| Checksums | `sha256(name \0 up \0 down)`. An applied migration whose checksum changed is rejected before anything runs. Rows written before checksums existed are backfilled once on the next `migrate()`. |
| Up only | `down` is never executed; it is metadata for your own tooling. |
| SQL files | A `.sql` file becomes `{ name: <file name without extension>, up: <file contents> }`. |
| JS files | `.js` / `.cjs` may default-export a `MigrationDef` or an array of them (`.mjs` too, through the async loader). |
| Reading status | `migrationStatus()` is read-only: it never creates the version table. |

</details>

#### Migrating an attached database

<details>
<summary>Target a specific attached schema</summary>

```ts
db.attach('./data/audit.db', 'audit');

db.migrate([
  { name: '001_events', up: 'CREATE TABLE audit.events (id INTEGER PRIMARY KEY, msg TEXT NOT NULL)' },
  { name: '002_index', up: 'CREATE INDEX audit.idx_events_msg ON events (msg)' },
], { schema: 'audit' });

db.migrationStatus(auditMigrations, { schema: 'audit' });
```

Cross-schema DDL puts the schema prefix on the index name, not on the table: `CREATE INDEX audit.idx ON events (msg)` (SQLite rejects `ON audit.events`).

</details>

</details>

### `db.migrationStatus(migrations, options?) => MigrationStatus[]`

<details>
<summary>Inspect pending and applied entries</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `migrations` | `MigrationDef[]` | yes | — | Definitions to report on; only `name` is used. |
| `options.schema` | `string` | no | `'main'` | Attached database to inspect. |

**Returns** `MigrationStatus[]` — `{ name: string; appliedAt: string | null }` in the input order; `appliedAt` is `null` when the migration is not recorded.
**Throws** — connection-closed errors; `node:sqlite` errors for an unknown schema.

```ts
const status = db.migrationStatus([{ name: '001_init', up: 'SELECT 1' }]);
```

</details>

### `db.attach(path, name) => void`

<details>
<summary>Open another database on the same connection</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `path` | `string` | yes | — | File path of the database to attach. Always bound as a parameter. |
| `name` | `string` | yes | — | Schema name (`"audit"`), used as the prefix in `schema.table`. Must not contain a dot; it is validated and quoted as an identifier. |

**Returns** `void`. `attach()` clears the prepared-statement cache, because schema names can be reused.
**Throws** — `Error('Invalid database name: "<name>". ATTACH requires a plain name without dots.')`; `node:sqlite` errors for a missing file.

```ts
db.attach('./data/audit.db', 'audit');
const logs = db.define({
  name: 'audit.logs',
  columns: { id: { type: 'INTEGER', primaryKey: true }, msg: { type: 'TEXT', notNull: true } },
});
logs.sync();
logs.insert({ msg: 'user created' });
db.detach('audit'); // see the next section
```

</details>

### `db.detach(name) => void`

<details>
<summary>Release an attached database</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `name` | `string` | yes | — | Plain schema name to detach (`"audit"`). Must not contain a dot. |

**Returns** `void`. `detach()` clears the prepared-statement cache, because schema names can be reused.

</details>

### `db.databaseList() => Array<{ name, file }>`

<details>
<summary>List database names and files</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| — | — | — | — | No parameters. |

**Returns** `Array<{ name: string; file: string }>` from `PRAGMA database_list`, normalised to plain objects. The first entry is always `main`; an in-memory database reports an empty `file`.
**Throws** — connection-closed errors.

```ts
db.databaseList(); // [{ name: 'main', file: '' }]
```

</details>

### `db.tableExists(name) => boolean`

<details>
<summary>Check whether a named table exists</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `name` | `string` | yes | — | `"table"` or `"schema.table"`. |

**Returns** `boolean` — whether a table with that name exists, queried from `sqlite_master`. Cheaper than `reflectTableSchema()` when only existence matters.
**Throws** — `Error('Invalid table name "<name>": expected "table" or "schema.table".')` for two or more dots; connection-closed errors.

```ts
db.tableExists('users');      // true
db.tableExists('audit.logs'); // false when the schema is not attached
```

</details>

### `db.backup(target) => void`

<details>
<summary>Save a database snapshot</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `target` | `string` | yes | — | File path of the snapshot to create. Bound as a parameter. |

**Returns** `void` — runs SQLite's `VACUUM INTO`, which takes a consistent snapshot while the database is in use and also persists an in-memory database to disk.
**Throws** — `Error('backup() cannot run inside a transaction — SQLite cannot VACUUM inside a transaction.')`; `node:sqlite` errors when the target exists or cannot be written.

```ts
db.backup('/backups/app-2026-12-11.db');
```

</details>

### `Model`

<details>
<summary>Typed reads and writes on one table</summary>

`db.define()` returns this class; it is exported so a custom `Executor` can be used directly. Members:

| Member | Signature | Behaviour |
|---|---|---|
| `model.table` | `string` | The table name from the schema, including any `schema.` prefix. |
| `model.sync()` | `() => void` | Runs `tableDDL()` then every `indexDDLs()` statement. Idempotent (`IF NOT EXISTS`). |
| `model.insert(data)` | `(data: Insert) => Row` | Validates keys, inserts, then reads the row back. |
| `model.insertMany(rows, options?)` | `(rows: Insert[], options?: { chunkSize?: number }) => Row[]` | Batch insert; see below. |
| `model.findById(id)` | `(id: number \| bigint \| string) => Row \| undefined` | Single-column primary key only. |
| `model.findOne(where)` | `(where: WhereExpr \| SqlFragment) => Row \| undefined` | `LIMIT 1` query. |
| `model.findAll(where?)` | `(where?: WhereExpr \| SqlFragment) => Row[]` | All matching rows. |
| `model.all()` | `() => Row[]` | Alias for `findAll()`. |
| `model.update(patch, where)` | `(patch: Patch, where: WhereExpr \| SqlFragment) => number` | Returns affected row count. |
| `model.delete(where)` | `(where: WhereExpr \| SqlFragment) => number` | Returns deleted row count. |
| `model.deleteAll()` | `() => number` | Truncating `DELETE`; no `WHERE` required. |
| `model.count(where?)` | `(where?: WhereExpr \| SqlFragment) => number` | Builds a `COUNT(*)` query. |
| `model.exists(where)` | `(where: WhereExpr \| SqlFragment) => boolean` | `SELECT 1 … LIMIT 1`. |
| `model.query()` | `() => QueryBuilder<Row>` | New builder for this table. |

Details and throws:

- `insert()` compiles `INSERT INTO "<table>" (<cols>) VALUES (?, …)`, skipping keys whose value is `undefined`. With no usable keys it emits `INSERT INTO "<table>" DEFAULT VALUES`. The row is then resolved with a second statement: `WHERE rowid = ?` using `lastInsertRowid`, or `WHERE <pk1> = ? AND <pk2> = ?` on `WITHOUT ROWID` tables. **Throws** `Error('Unknown column "<key>" on table "<table>". Valid columns: …')`; `Error('Cannot resolve row after insert on WITHOUT ROWID table "<table>": primary key column "<pk>" was not provided in insert data.')`.
- `insertMany()` wraps the batch in `db.transaction()` when the executor provides one, so it is all-or-nothing by default. With `chunkSize`, each chunk gets its own transaction (unless an outer transaction is already open) — earlier chunks stay committed when a later chunk fails. **Throws** `Error('insertMany: chunkSize must be a positive integer, got <value>.')`; returns `[]` for an empty array.
- `findById()` **throws** `Error('Table "<table>" has no primary key column defined. Use findOne() instead.')` and `Error('Table "<table>" has a composite primary key (<cols>). Use findOne({ ... }) with all key columns instead.')`.
- `update()` **throws** `Error('update() requires a WHERE condition. Use db.exec() for bulk updates.')` when the condition compiles to an empty clause, and returns `0` when every patch value is `undefined`.
- `delete()` **throws** `Error('delete() requires a WHERE condition. Use db.exec() for bulk deletes.')` for an empty condition.

```ts
const u = users.insert({ name: 'bob', email: 'b@x.io', age: null });
users.findById(u.id);                    // Row | undefined
users.findOne({ email: 'b@x.io' });      // Row | undefined
users.findAll({ age: { gte: 18 } });     // Row[]
users.count({ age: { gte: 18 } });       // number
users.exists({ name: 'bob' });           // boolean
users.update({ age: 31, email: undefined }, { id: u.id }); // 1 — email untouched
users.delete({ id: u.id });              // 1
users.deleteAll();                       // number of rows removed
```

#### Migration safety on `update()` and `delete()`

<details>
<summary>Which conditions reject a write</summary>

`update()` and `delete()` refuse to run without a usable `WHERE` clause, so a mistaken condition cannot overwrite or wipe a whole table. Intentional bulk statements go through `db.exec()`. Conditions that cannot be bound safely also throw instead of degrading into a match-all:

| Condition | Result |
|---|---|
| `{}` | No clause; `update()` / `delete()` throw. |
| `{ col: {} }` | `Error('Empty WHERE condition for column …')` |
| `{ col: { eq: undefined } }` | Same error — `undefined` operators are skipped, and an operator object with no effective operator is rejected. |
| `{ col: new Date() }`, `Map`, `Set`, class instance | `Error('Invalid WHERE value for column … expected a scalar, an array, a binary value, or an operator object, got …')` |

```ts
db.exec("UPDATE users SET age = 0 WHERE email LIKE '%@example.com'"); // explicit bulk update
```

</details>

</details>

### `QueryBuilder`

<details>
<summary>Compose a SELECT and run terminal operations</summary>

Obtained from `model.query()`; exported for direct use with a custom `Executor`. Chaining is synchronous; terminal methods execute.

| Method | Signature | Emitted SQL |
|---|---|---|
| `select` | `(...cols: (string \| SqlFragment)[]) => this` | `SELECT <cols>`; strings are quoted identifiers, fragments are inserted verbatim (aliases, aggregates). Called with no arguments, it resets to `SELECT *`. |
| `distinct` | `() => this` | `SELECT DISTINCT`. |
| `join` | `(table, on: SqlFragment) => this` | `JOIN "<table>" ON <fragment>`. |
| `leftJoin` | `(table, on: SqlFragment) => this` | `LEFT JOIN`. |
| `rightJoin` | `(table, on: SqlFragment) => this` | `RIGHT JOIN`. |
| `fullJoin` | `(table, on: SqlFragment) => this` | `FULL JOIN`. Requires SQLite ≥ 3.39; `db.version` reports the bundled version. |
| `where` | `(cond: WhereExpr \| SqlFragment) => this` | AND-combined condition group. |
| `orWhere` | `(cond: WhereExpr \| SqlFragment) => this` | OR-combined condition group. |
| `raw` | `(fragment: SqlFragment \| string) => this` | AND condition from literal SQL, no binding. |
| `groupBy` | `(...cols: (string \| SqlFragment)[]) => this` | `GROUP BY`. |
| `having` | `(cond: WhereExpr \| SqlFragment) => this` | `HAVING` (AND-combined). |
| `orderBy` | `(col: string \| SqlFragment, dir: OrderDir = 'ASC') => this` | `ORDER BY <col> ASC\|DESC`. |
| `limit` | `(n: number) => this` | `LIMIT ?`; `n >= -1`. |
| `offset` | `(n: number) => this` | `OFFSET ?`; `n >= 0`. |
| `buildWhere` | `() => { clause, params }` | The `WHERE …` fragment alone, used by `Model#update` / `Model#delete`. |
| `toSql` | `() => { sql, params }` | The complete statement and its bound values. |
| `buildFirstSql` | `() => { sql, params }` | `LIMIT 1` copy of the builder; pure. |
| `buildCountSql` | `() => { sql, params }` | `COUNT(*)` form of the builder; pure. |
| `buildPluckSql` | `(col) => { sql, params }` | Single-column projection of the builder; pure. |
| `all` | `() => Row[]` | Executes and returns every row. |
| `first` | `() => Row \| undefined` | Executes the `LIMIT 1` copy; the builder stays reusable. |
| `count` | `() => number` | Executes the count query; always returns a `number`. |
| `pluck` | `(col) => Row[C][]` | Executes a single-column projection. |

**Throws** — `Error('Invalid orderBy direction: "<dir>". Expected "ASC" or "DESC".')`; `Error('Invalid limit: <n>. Expected an integer >= -1.')`; `Error('Invalid offset: <n>. Expected an integer >= 0.')`; the where-operator errors listed below.

```ts
const rows = users
  .query()
  .where({ age: { gte: 18 } })
  .orWhere({ name: { like: 'a%' } })
  .orderBy('age', 'DESC')
  .limit(10)
  .all();

const { sql, params } = users.query().where({ age: { gte: 18 } }).toSql();
// sql:    'SELECT * FROM "users" WHERE "age" >= ?'
// params: [18]
```

#### Where expressions

<details>
<summary>Filter operators and logical groups</summary>

A condition is either a `sql` fragment or an object mapping column names to values. Column names are quoted as identifiers; every value is bound. Several entries in one object are AND-joined; `orWhere()` starts a new OR-combined group. Groups are joined left to right, and an accumulated group is parenthesised when the operator changes, so the emitted SQL matches the chaining order.

| Operator | SQL generated | Example | Edge case |
|---|---|---|---|
| scalar value | `"col" = ?` | `{ age: 30 }` | `undefined` entries are skipped. |
| `null` | `"col" IS NULL` | `{ deletedAt: null }` | — |
| array | `"col" IN (?, …)` | `{ id: [1, 2, 3] }` | An empty array compiles to `0` (matches no rows). |
| `Uint8Array` | `"col" = ?` | `{ blob: bytes }` | Treated as a scalar, not as an operator object. |
| `eq` | `"col" = ?` | `{ age: { eq: 30 } }` | — |
| `ne` | `"col" <> ?` | `{ age: { ne: 30 } }` | — |
| `gt` | `"col" > ?` | `{ age: { gt: 18 } }` | — |
| `gte` | `"col" >= ?` | `{ age: { gte: 18 } }` | — |
| `lt` | `"col" < ?` | `{ age: { lt: 65 } }` | — |
| `lte` | `"col" <= ?` | `{ age: { lte: 65 } }` | — |
| `like` | `"col" LIKE ?` | `{ name: { like: 'a%' } }` | — |
| `notLike` | `"col" NOT LIKE ?` | `{ email: { notLike: '%@spam.io' } }` | — |
| `glob` | `"col" GLOB ?` | `{ name: { glob: 'a*' } }` | Case-sensitive, `*`/`?` wildcards. |
| `notGlob` | `"col" NOT GLOB ?` | `{ name: { notGlob: 'a*' } }` | — |
| `in` | `"col" IN (?, …)` | `{ id: { in: [1, 2] } }` | Empty array compiles to `0`; a non-array throws. |
| `notIn` | `"col" NOT IN (?, …)` | `{ id: { notIn: [1, 2] } }` | Empty array compiles to `1` (matches every row); a non-array throws. |
| `between` | `"col" BETWEEN ? AND ?` | `{ age: { between: [18, 30] } }` | Requires exactly two elements. |
| `is` | `"col" IS ?` | `{ age: { is: null } }` | Binds the value. |
| `isNot` | `"col" IS NOT ?` | `{ age: { isNot: null } }` | Binds the value. |
| `isNull` | `"col" IS NULL` / `"col" IS NOT NULL` | `{ age: { isNull: true } }` | `false` emits `IS NOT NULL`. |
| `notNull` | `"col" IS NOT NULL` / `"col" IS NULL` | `{ age: { notNull: true } }` | `false` emits `IS NULL`. |

Several operators on one column are AND-joined in object order: `{ age: { gte: 18, lt: 65 } }` → `"age" >= ? AND "age" < ?`.

| Invalid condition | Error message |
|---|---|
| Unknown operator name | `Unknown where operator: "<op>"` |
| Operator object without a usable operator | `Empty WHERE condition for column "<col>": an operator object must set at least one operator (…)` |
| Non-plain object value | `Invalid WHERE value for column "<col>": expected a scalar, an array, a binary value, or an operator object, got <described>. Wrap raw SQL expressions in a sql fragment instead.` |
| `in` / `notIn` / `between` with a non-array | `Where operator "<op>" requires an array, got <type>.` |
| `between` with the wrong arity | `Where operator "between" requires a [min, max] tuple with exactly 2 elements, got <n>.` |

A `sql` fragment passed to `where()` / `orWhere()` is wrapped in parentheses when it contains a top-level `AND` / `OR`, so its own precedence cannot leak into the surrounding conditions. A fragment holding a single predicate stays bare.

```ts
users.query().where({ age: { gte: 18, lt: 65 } });
// SELECT * FROM "users" WHERE "age" >= ? AND "age" < ?

users.query().where({ age: 1 }).orWhere({ name: 'x' }).where({ id: 9 });
// SELECT * FROM "users" WHERE ("age" = ? OR "name" = ?) AND "id" = ?

users.query().where(sql`age = 1 OR age = 2`).where({ name: 'x' });
// SELECT * FROM "users" WHERE (age = 1 OR age = 2) AND "name" = ?
```

</details>

#### Joins

<details>
<summary>Combine rows from multiple tables</summary>

```ts
import { sql } from '@chaeco/sqlo';

const rows = posts
  .query()
  .join('users', sql`users.id = posts.userId`)
  .where({ status: 'published' })
  .select('posts.id', 'posts.title', 'users.name')
  .all();
// SELECT "posts"."id", "posts"."title", "users"."name" FROM "posts" JOIN "users" ON users.id = posts.userId WHERE "status" = ?
```

The `ON` clause is always a fragment: identifiers stay raw, interpolated values become bound parameters. `rightJoin` and `fullJoin` need a SQLite build that supports `RIGHT` / `FULL OUTER JOIN` (3.39 or newer).

</details>

#### Aggregates, paging and projection

<details>
<summary>Group results, select columns and limit rows</summary>

```ts
users.query().count();                                    // number
posts.query().where({ userId: 1 }).pluck('title');        // string[]
users.query().groupBy('age').having({ age: { gte: 30 } }).all();
users.query().orderBy('age', 'DESC').limit(10).offset(20).all();
users.query().distinct().select('age').all();
users.query().offset(20).all();                           // LIMIT -1 OFFSET ?

users.query().select(sql`COUNT(*) AS "n"`, sql`status`).groupBy(sql`status`).all();
```

| Builder state | Compiled `count()` |
|---|---|
| Plain condition | `SELECT COUNT(*) AS "c" FROM "<table>" WHERE …` |
| `distinct()` with exactly one plain projected column | `SELECT COUNT(DISTINCT "<col>") AS "c" FROM "<table>" WHERE …` |
| A join, `groupBy`, `having`, `limit`, `offset`, or a multi-column / fragment projection with `distinct()` | `SELECT COUNT(*) AS "c" FROM (<full query>)` |

`count()` therefore counts the rows the same builder would return, including any `limit()` / `offset()`. `pluck()` and `first()` operate on a copy of the builder, so the original stays reusable.

</details>

</details>

### `MultiSqlo`

<details>
<summary>Manage one connection per tenant</summary>

One SQLite file and one `Sqlo` connection per tenant.

| Option | Type | Required | Default | Description |
|---|---|---|---|---|
| `dir` | `string` | yes | — | Directory holding one database file per user; created recursively if missing. |
| `migrations` | `MigrationDef[]` | no | `[]` | Baseline migrations applied on first access and re-checked on every first access, so a database left half-migrated by a crash heals itself (already-applied migrations are skipped by the version table). |
| `options` | `SqloOptions` | no | `{}` | Forwarded to each tenant connection. `path` and `open` are always overridden. |
| `fileName` | `(userId: string) => string` | no | `` `${userId}.db` `` | File name without extension. Must not contain `/`, `\`, `:`, NUL, or equal `..` / `.`. |
| `maxOpen` | `number` | no | `100` | Maximum simultaneously open tenant connections; `Infinity` disables eviction. Must be a positive integer or `Infinity`. |

**Returns** `MultiSqlo`. Members:

| Member | Signature | Behaviour |
|---|---|---|
| `pool.for(userId)` | `(userId: string) => Sqlo` | Returns the cached connection, or opens the file, runs the baseline migrations and caches it. Marks the entry most-recently used. |
| `pool.has(userId)` | `(userId: string) => boolean` | Whether a connection is currently cached. |
| `pool.close(userId)` | `(userId: string) => void` | Closes and evicts one tenant connection. |
| `pool.closeAll()` | `() => void` | Closes every cached connection, keeping the ones that fail in the cache and rethrowing the first error. |
| `pool.size` | `number` (getter) | Number of cached connections. |

**Throws** — `Error('Invalid userId: "<id>". Must match /^[A-Za-z0-9][A-Za-z0-9._-]*$/ to be used as a file name.')`; `Error('fileName() for "<id>" must be a plain file name, got "<name>".')`; `Error('fileName() maps both "<a>" and "<b>" to "<file>" — each tenant must have its own database file.')`; `Error('Invalid maxOpen: <n>. Expected a positive integer or Infinity.')`; migration errors from the baseline (the freshly opened connection is closed before the error propagates).

```ts
import { MultiSqlo } from '@chaeco/sqlo';

const pool = new MultiSqlo({
  dir: './data',
  migrations: [
    { name: '001_users', up: 'CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)' },
    { name: '002_posts', up: 'CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, userId INTEGER NOT NULL, title TEXT NOT NULL)' },
  ],
});

const aliceDb = pool.for('alice');
const posts = aliceDb.define({
  name: 'posts',
  columns: {
    id: { type: 'INTEGER', primaryKey: true, autoIncrement: true },
    userId: { type: 'INTEGER', notNull: true },
    title: { type: 'TEXT', notNull: true },
  },
});
posts.insert({ userId: 1, title: 'alice post' });

pool.for('bob');    // separate file, no access to alice's rows
pool.close('alice');
pool.closeAll();
```

When `maxOpen` is reached the least-recently-used connection is closed before a new one opens. A reference you still hold to an evicted connection throws on its next use; call `pool.for(userId)` again.

</details>

### `AsyncSqlo`

<details>
<summary>Send database work to a worker thread</summary>

Worker-thread wrapper: types and SQL compilation stay on the main thread, execution crosses to a worker that owns the `DatabaseSync` connection. Every terminal call is one RPC.

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `path` | `string` | yes | — | Database file path or `':memory:'`, opened inside the worker. |
| `options` | `AsyncSqloOptions` | no | `{}` | `readBigInts`, `enableForeignKeyConstraints`, `enableDoubleQuotedStringLiterals`, `allowExtension`, `busyTimeout` (default `5000`), `statementCache` (default `128`), `journalMode` (applied only when set), `onLog`, `logLevel` (default `'warn'`), `baseColumns`. `baseColumns`, `onLog` and `logLevel` stay on the main thread. |

**Returns** `AsyncSqlo` — the same surface as `Sqlo`, with `Promise`-returning members:

| Member | Signature | Notes |
|---|---|---|
| `exec` | `(sql: string) => Promise<void>` | — |
| `all` | `<T>(sql: string, ...params) => Promise<T[]>` | — |
| `get` | `<T>(sql: string, ...params) => Promise<T \| undefined>` | — |
| `run` | `(sql: string, ...params) => Promise<{ changes, lastInsertRowid }>` | Values may be `bigint`. |
| `define` | `(schema: TableDef) => AsyncModel` | Synchronous: validation and typing happen on the main thread. |
| `syncAll` | `() => Promise<void>` | Awaits each model's `sync()`. |
| `transaction` | `(fn: (tx: AsyncTransaction) => Promise<T>, options?: { retry?: number }) => Promise<T>` | See below. |
| `migrate` | `(migrations, options?) => Promise<MigrationDef[]>` | Same rules as the sync runner. |
| `migrationStatus` | `(migrations, options?) => Promise<MigrationStatus[]>` | Read-only. |
| `attach` / `detach` | `(path, name) => Promise<void>` / `(name) => Promise<void>` | Same validation as the sync methods. |
| `databaseList` | `() => Promise<Array<{ name, file }>>` | — |
| `tableExists` | `(name: string) => Promise<boolean>` | — |
| `version` | `() => Promise<string>` | Method, not a getter. |
| `backup` | `(target: string) => Promise<void>` | **Throws** inside a transaction callback. |
| `close` | `() => Promise<void>` | Waits for existing queued work; repeated calls return the same completion promise and new external work is rejected. **Throws** inside a transaction callback. |
| `isOpen` | `boolean` (getter) | `false` after `close()`, after `terminate()`, or when the worker died. |
| `terminate` | `() => void` | Kills the worker immediately; pending and later operations reject. |

Differences from the sync class: there is no `raw()`, no `open()`, no `prepare()`, no `clearStatementCache()` and no `statementCacheSize` — those belong to the worker. After the worker exits or errors, every later call rejects instead of hanging.

**Throws** — the constructor rethrows `Error('Invalid journalMode: …')`, `Error('Invalid busyTimeout: …')`, `Error('Invalid statementCache: …')`; operation errors are re-created on the main thread as `Error` with the original `name`, `stack`, `errcode` and `errstr`, so `isBusyError` / `isConstraintError` work on them.

```ts
import { AsyncSqlo } from '@chaeco/sqlo';

const db = new AsyncSqlo('./app.db', { journalMode: 'WAL' });
await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
await db.run('INSERT INTO t (id, name) VALUES (?, ?)', 1, 'alice');
const rows = await db.all('SELECT * FROM t');
await db.close();
```

#### Async transactions

<details>
<summary>Keep operations on the same transaction handle</summary>

```ts
const users = db.define({
  name: 'users',
  columns: { id: { type: 'INTEGER', primaryKey: true, autoIncrement: true }, email: { type: 'TEXT', notNull: true } },
});
await db.syncAll();

await db.transaction(async (tx) => {
  const u = tx.model(users);            // copy bound to this transaction
  await u.insert({ email: 'c@example.com' });
  await tx.run('INSERT INTO audit (msg) VALUES (?)', 'user created');
}, { retry: 5 });
```

| Behaviour | Detail |
|---|---|
| Handle | The callback receives an `AsyncTransaction`: `exec`, `all`, `get`, `run`, `transaction`, `model`. The handle and models bound with `tx.model()` expire when their callback ends. |
| Connection semantics | A `db`-level operation awaited from the callback uses its scope. Detached continuations with an expired scope are rejected. |
| Concurrency | Work from another flow that shares the connection is queued on a FIFO lane until the transaction finishes, so two requests can never commit or roll back each other's writes. |
| Nesting | `tx.transaction(async (inner) => …)` compiles to `SAVEPOINT` / `RELEASE` in the worker and shares the outer transaction's fate. |
| Retry | `retry` re-runs the whole transaction with a real `setTimeout` backoff (`50`, `100`, `200`, … ms) while the dispatch lane stays free. Only SQLITE_BUSY is retried; nested transactions never are. |
| Limitations | `close()` and `backup()` throw inside a transaction callback. There is no query timeout or cancellation: a long statement keeps its promise pending. |

</details>

</details>

### `AsyncModel`

<details>
<summary>Use typed models through asynchronous calls</summary>

`AsyncSqlo#define()` returns this class. Its methods mirror `Model` one-for-one and return `Promise`s:

| Member | Signature |
|---|---|
| `table` | `string` |
| `sync()` | `() => Promise<void>` |
| `insert(data)` | `(data: Insert) => Promise<Row>` |
| `insertMany(rows, options?)` | `(rows: Insert[], options?: { chunkSize?: number }) => Promise<Row[]>` |
| `findById(id)` | `(id) => Promise<Row \| undefined>` |
| `findOne(where)` | `(where) => Promise<Row \| undefined>` |
| `findAll(where?)` | `(where?) => Promise<Row[]>` |
| `all()` | `() => Promise<Row[]>` |
| `update(patch, where)` | `(patch, where) => Promise<number>` |
| `delete(where)` | `(where) => Promise<number>` |
| `deleteAll()` | `() => Promise<number>` |
| `count(where?)` | `(where?) => Promise<number>` |
| `exists(where)` | `(where) => Promise<boolean>` |
| `query()` | `() => AsyncQueryBuilder<Row>` |
| `withExecutor(exec)` | `(exec: AsyncExecutor) => AsyncModel<Row, Insert, Patch>` |

Validation, SQL construction and error messages are identical to `Model`; both layers share the same helpers.

```ts
const row = await users.insert({ email: 'a@example.com' });
const byId = await users.findById(row.id);
const adults = await users.query().where({ email: { like: '%@example.com' } }).limit(10).all();
await users.update({ email: 'b@example.com' }, { id: row.id });
await users.delete({ id: row.id });
```

</details>

### `AsyncQueryBuilder`

<details>
<summary>Compile locally and execute on the worker</summary>

`AsyncModel#query()` returns this class. Chaining is synchronous and compiles SQL on the main thread; only the terminal calls return promises:

| Member | Signature | Notes |
|---|---|---|
| `select`, `distinct`, `join`, `leftJoin`, `rightJoin`, `fullJoin`, `where`, `orWhere`, `raw`, `groupBy`, `having`, `orderBy`, `limit`, `offset` | same signatures as `QueryBuilder` | Return `this` for chaining. |
| `toSql`, `buildWhere`, `buildFirstSql`, `buildCountSql`, `buildPluckSql` | same as `QueryBuilder` | Pure and synchronous. |
| `all()` | `() => Promise<Row[]>` | One RPC. |
| `first()` | `() => Promise<Row \| undefined>` | One RPC. |
| `count()` | `() => Promise<number>` | One RPC. |
| `pluck(col)` | `(col) => Promise<Row[C][]>` | One RPC. |

```ts
const adults = await users.query().where({ email: { notLike: '%@spam.io' } }).orderBy('email').all();
const total = await users.query().where({ email: { notLike: '%@spam.io' } }).count();
```

</details>

### `sql`

<details>
<summary>Compose fragments with bound parameters</summary>

Tagged template that builds a `SqlFragment`: interpolated values become `?` placeholders and are collected into `params`. A `SqlFragment` is spliced with its own text and params; an `Ident` is quoted; anything else is bound. The fragment is frozen.

**Returns** `SqlFragment` — `{ text, params }`, frozen.
**Throws** — `TypeError('sql`...` must be used as a tagged template literal, not a function call.')` when invoked as a plain function.

```ts
import { sql, raw, quoteIdent, quoteTable, isFragment } from '@chaeco/sqlo';

const email = 'a@x.io';
const frag = sql`SELECT * FROM users WHERE email = ${email} AND age > ${18}`;
// { text: 'SELECT * FROM users WHERE email = ? AND age > ?', params: ['a@x.io', 18] }

sql`SELECT ${sql.ident('name')} FROM users`;  // SELECT "name" FROM users
raw('1 = 1');                                // caller-supplied literal SQL
quoteIdent('users.email');                   // "users"."email"
quoteTable('users as u');                    // "users" AS "u"
isFragment(frag);                            // true
```

Every generated statement in `Model` and `QueryBuilder` goes through this machinery: values are always bound, never concatenated.

</details>

### `sql.ident(name) => Ident`

<details>
<summary>Mark an interpolated value as an identifier</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `name` | `string` | yes | — | Identifier to validate and mark for quoting. Must match `/^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)*$/`. |

**Returns** `Ident` — frozen; quoted when interpolated into `sql\`...\``.
**Throws** — `Error('Invalid identifier: "<name>". Must match /…/')`.

</details>

### `raw(text, params?) => SqlFragment`

<details>
<summary>Provide a SQL fragment and explicit bindings</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `text` | `string` | yes | — | Literal SQL. Nothing is validated or escaped; the caller owns safety. |
| `params` | `readonly unknown[]` | no | `[]` | Values bound to the `?` placeholders in `text`, in order. |

**Returns** `SqlFragment` — `{ text, params }`, frozen; `isFragment()` recognises it.

</details>

### `quoteIdent(name) => string`

<details>
<summary>Quote a single identifier</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `name` | `string` | yes | — | Identifier, or dotted path, to quote. Anything outside `/^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)*$/` is rejected. |

**Returns** `string` — splits on `.` and double-quotes each part (`a.b` → `"a"."b"`).
**Throws** — `Error('Invalid SQL identifier: "<name>". …')` on any other character.

</details>

### `quoteTable(ref) => string`

<details>
<summary>Quote a table name with an optional schema</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `ref` | `string` | yes | — | `table`, `table alias` or `table as alias`. |

**Returns** `string` — `"table"` or `"table" AS "alias"`.

</details>

### `isFragment(v) => boolean`

<details>
<summary>Recognize a SQL fragment</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `v` | `unknown` | yes | — | Value to test. |

**Returns** `boolean` — true for values produced by `sql\`...\`` or `raw()`.

</details>

### `isIdent(v) => boolean`

<details>
<summary>Recognize an identifier wrapper</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `v` | `unknown` | yes | — | Value to test. |

**Returns** `boolean` — true for values produced by `sql.ident()`.

</details>

### `tableDDL(schema) => string`

<details>
<summary>Generate a CREATE TABLE statement</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `schema` | `TableDef` | yes | — | Table definition. |

**Returns** `string` — `CREATE TABLE IF NOT EXISTS "name" (\n … \n)`, including column definitions, the table-level `PRIMARY KEY` for composite keys, `CONSTRAINT "chk_<table>_<i>" CHECK (…)` entries, and the `WITHOUT ROWID, STRICT` option list.
**Throws** — `Error('Column "<col>": AUTOINCREMENT is not allowed in a WITHOUT ROWID table.')`; `Error('Column "<col>": AUTOINCREMENT cannot be combined with a composite primary key.')`; any `columnDDL()` error.

```ts
import { tableDDL } from '@chaeco/sqlo';

tableDDL({
  name: 'users',
  columns: {
    id: { type: 'INTEGER', primaryKey: true, autoIncrement: true },
    name: { type: 'TEXT', notNull: true },
  },
});
// CREATE TABLE IF NOT EXISTS "users" (
//   "id" INTEGER PRIMARY KEY AUTOINCREMENT,
//   "name" TEXT NOT NULL
// )
```

</details>

### `columnDDL(col, options?) => string`

<details>
<summary>Generate the definition of a single column</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `col` | `ColumnDef` | yes | — | Column definition. |
| `options.omitPrimaryKey` | `boolean` | no | `false` | Skip the column-level `PRIMARY KEY` clause, as required for composite keys. |

**Returns** `string` — everything after the column name: type, `PRIMARY KEY` / `AUTOINCREMENT`, `NOT NULL`, `UNIQUE`, `COLLATE`, `DEFAULT`, `CHECK`, `REFERENCES`.
**Throws** — `Error('Invalid/unsafe column type: "<type>". …')`; `Error('AUTOINCREMENT requires a single-column INTEGER PRIMARY KEY.')`; `Error('Invalid collation name: "<name>". …')`; `Error('DEFAULT clause cannot contain bound parameters. …')`; `Error('Column CHECK constraint cannot contain bound parameters.')`.

```ts
import { columnDDL } from '@chaeco/sqlo';

columnDDL({ type: 'TEXT', notNull: true, default: 'draft' });  // TEXT NOT NULL DEFAULT 'draft'
columnDDL({ type: 'INTEGER' }, { omitPrimaryKey: true });      // INTEGER
```

</details>

### `indexDDLs(schema) => string[]`

<details>
<summary>Generate index creation statements</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `schema` | `TableDef` | yes | — | Table definition whose `indexes` are compiled. |

**Returns** `string[]` — one `CREATE [UNIQUE] INDEX IF NOT EXISTS "name" ON "table" (cols) [WHERE …]` per index, in declaration order; `[]` when there are no indexes. Statements carry no trailing semicolon (needed for per-statement execution; `generateMigrationSql` adds them).
**Throws** — `Error('Invalid index direction "<dir>" for index "<name>". Expected "ASC" or "DESC".')`; `Error('Index "<name>": WHERE clause cannot contain bound parameters.')`.

```ts
import { indexDDLs } from '@chaeco/sqlo';

indexDDLs({
  name: 'users',
  columns: { email: { type: 'TEXT' }, name: { type: 'TEXT' } },
  indexes: [{ name: 'idx_users_name', columns: [{ name: 'name', direction: 'DESC' }], unique: true }],
});
// ['CREATE UNIQUE INDEX IF NOT EXISTS "idx_users_name" ON "users" ("name" DESC)']
```

</details>

### `schemaDiff(from, to) => SchemaDiff`

<details>
<summary>Compare two definitions without applying changes</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `from` | `TableDef` | yes | — | Current table definition — for example the result of `reflectTableSchema()`. |
| `to` | `TableDef` | yes | — | Desired table definition. |

**Returns** `SchemaDiff`:

| Field | Type | Meaning |
|---|---|---|
| `addedColumns` | `string[]` | Columns present only in `to`. |
| `removedColumns` | `string[]` | Columns present only in `from`. |
| `changedColumns` | `string[]` | Columns whose type or constraints differ. |
| `addedIndexes` | `string[]` | Index names added (or replaced with a different definition). |
| `removedIndexes` | `string[]` | Index names dropped. |
| `statements` | `string[]` | Executable SQL: `ALTER TABLE … ADD COLUMN …;`, `CREATE INDEX …;`, `DROP INDEX IF EXISTS …;`. |
| `warnings` | `string[]` | Changes SQLite cannot apply in place; each needs a hand-written rebuild migration. |

**Throws** — `columnDDL()` / `indexDDLs()` errors for an invalid `to` definition.

```ts
import { reflectTableSchema, schemaDiff, type TableDef } from '@chaeco/sqlo';

const desired: TableDef = {
  name: 'users',
  columns: {
    id: { type: 'INTEGER', primaryKey: true },
    age: { type: 'INTEGER' },
    email: { type: 'TEXT' },
  },
};

const actual = reflectTableSchema(db, 'users');
const diff = schemaDiff(actual, desired);
// diff.addedColumns → ['email']
// diff.statements   → ['ALTER TABLE "users" ADD COLUMN "email" TEXT;']
```

#### Column and table changes SQLite cannot apply in place

<details>
<summary>Identify changes that need a table rebuild</summary>

| Change | Emitted as |
|---|---|
| Added column that is neither `PRIMARY KEY` nor `UNIQUE`, is not `NOT NULL` without a `default`, and has no foreign key with a non-NULL `default` | `ALTER TABLE … ADD COLUMN …;` |
| Added column that is `PRIMARY KEY` or `UNIQUE` | Warning: cannot be added with `ALTER TABLE`; requires a rebuild |
| Added column with `references` and a non-NULL `default` | Warning: SQLite cannot add it with `ALTER TABLE`; requires a rebuild |
| Added `NOT NULL` column without a `default` | Warning: cannot be added to a non-empty table; add a `DEFAULT` or allow NULL |
| Added, changed or removed index | `CREATE INDEX IF NOT EXISTS …;` / `DROP INDEX IF EXISTS …;` + `CREATE INDEX …;` |
| Column type or constraint change (`columnKey` compares type, `primaryKey`, `autoIncrement`, `notNull`, `unique`, `collate`, `default`, `check`, `references`) | Warning: SQLite cannot `ALTER COLUMN`; requires a rebuild |
| Removed column | Warning: `DROP COLUMN` exists on SQLite ≥ 3.35 but may fail on indexed or constrained columns — verify, otherwise rebuild |
| `strict` or `withoutRowId` toggled | Warning: requires a rebuild |
| Table-level `checks` changed (compared as an order-independent set) | Warning: requires a rebuild |

`comment` is excluded from the comparison: editing documentation never reports a structural change. `DEFAULT` values are normalised (`(datetime('now'))` ≡ `datetime('now')`, booleans ≡ `1`/`0`, `undefined` ≡ `null`), and foreign-key objects are compared by field, so a reflected schema does not produce false differences.

A table rebuild migration means: create a new table with the target definition, `INSERT INTO new SELECT … FROM old`, `DROP TABLE old`, `ALTER TABLE new RENAME TO old`.

</details>

</details>

### `generateMigrationSql(from, to, header?) => string`

<details>
<summary>Turn schema differences into a SQL script</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `from` | `TableDef` | yes | — | Current definition. |
| `to` | `TableDef` | yes | — | Desired definition. |
| `header` | `string` | no | `''` | Text placed before the generated comment block. |

**Returns** `string` — a reviewable script: an optional header, `-- Migration: <table> (generated by schemaDiff)`, a `-- Safe statements` block, and a `-- ⚠️  Manual review required (SQLite cannot apply in place):` block listing the warnings as comments. Every statement ends with `;`. When nothing differs the output ends with `-- No schema differences.`
**Throws** — `schemaDiff()` errors.

```ts
import { generateMigrationSql } from '@chaeco/sqlo';

const text = generateMigrationSql(actual, desired, '-- 003_add_email.sql');
// Review it, save it as migrations/003_add_email.sql, then run db.migrate(loadMigrationsSync('./migrations'))
```

</details>

### `reflectTableSchema(exec, table) => TableDef`

<details>
<summary>Read a table definition from SQLite</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `exec` | `Executor` | yes | — | Anything with `prepare()`: a `Sqlo`, or a custom executor. |
| `table` | `string` | yes | — | `"table"` or `"schema.table"`. |

**Returns** `TableDef` describing the live table, for use as the `from` argument of `schemaDiff()`. Detected: columns (type, `notNull`, `primaryKey`, `default`, `unique`), `autoIncrement`, indexes (`unique`, multi-column `UNIQUE` constraints), foreign keys (table, column, `ON DELETE`/`ON UPDATE`, with `NO ACTION` omitted), and `strict` / `withoutRowId`. Not detected: column-level `CHECK`, `COLLATE`, and column comments — keep those in your schema files. Defaults come back as JS literals where possible and as parameterless fragments for expressions, so they round-trip.
**Throws** — `Error('Table "<table>" does not exist.')`; `node:sqlite` errors for an unknown schema.

```ts
import { reflectTableSchema } from '@chaeco/sqlo';

const actual = reflectTableSchema(db, 'users');
const auditLogs = reflectTableSchema(db, 'audit.logs');
```

</details>

### `loadTableDefSync(path) => TableDef`

<details>
<summary>Read a JSON table definition synchronously</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `path` | `string` | yes | — | Path to a JSON file holding a single `TableDef` object. |

**Returns** `TableDef` — parsed and validated with the same rules as `db.define()`, so structural mistakes throw at load time with the file path.
**Throws** — `Error('Failed to parse table definition JSON "<path>": <reason>')`; `Error('Table definition JSON "<path>" must contain a single object, got <kind>.')`; `Error('Invalid table definition "<path>":\n  <errors>')`.

```ts
import { Sqlo, loadTableDefSync } from '@chaeco/sqlo';

const db = new Sqlo({ path: ':memory:' });
const users = db.define(loadTableDefSync('./schemas/users.json'));
users.sync();
```

```json
{
  "name": "users",
  "columns": {
    "id": { "type": "INTEGER", "primaryKey": true, "autoIncrement": true },
    "name": { "type": "TEXT", "notNull": true },
    "age": { "type": "INTEGER", "check": "age >= 0" }
  },
  "indexes": [{ "name": "idx_users_name", "columns": ["name"] }]
}
```

</details>

### `loadMigrationsSync(dir) => MigrationDef[]`

<details>
<summary>Load migration files synchronously</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `dir` | `string` | yes | — | Directory scanned for migration files (non-recursive). |

**Returns** `MigrationDef[]` — files sorted by name; `.sql` files become `{ name, up: <contents> }`, `.js` / `.cjs` files are `require()`d and their default export (a `MigrationDef` or an array) is appended, other extensions are ignored.
**Throws** — `Error('Cannot load .mjs migration synchronously: "<file>". Use loadMigrations() (async) instead.')`; `Error('Cannot load ESM migration "<file>" synchronously. Use loadMigrations() (async) instead.')` for ESM or top-level-await modules; filesystem errors.

```ts
import { loadMigrationsSync } from '@chaeco/sqlo';

const migrations = loadMigrationsSync('./migrations');
```

</details>

### `loadMigrations(dir) => Promise<MigrationDef[]>`

<details>
<summary>Load migration files asynchronously</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `dir` | `string` | yes | — | Directory scanned for migration files (non-recursive). |

**Returns** `Promise<MigrationDef[]>` — same ordering and mapping as the sync loader, with `.js`, `.mjs` and `.cjs` loaded through `import()`.
**Throws** — filesystem errors; module evaluation errors.

```ts
import { AsyncSqlo, loadMigrations } from '@chaeco/sqlo';

const db = new AsyncSqlo('./app.db');
await db.migrate(await loadMigrations('./migrations'));
await db.close();
```

</details>

### `isBusyError(e) => boolean`

<details>
<summary>Recognize SQLite contention errors</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `e` | `unknown` | yes | — | Any thrown value. |

**Returns** `boolean` — `true` when `errcode & 0xff === 5` (SQLITE_BUSY). When `errcode` is absent it falls back to matching `/database is locked/i`; `SQLITE_LOCKED` (errcode 6) is a different condition and is not matched.
**Throws** — nothing.

```ts
import { isBusyError } from '@chaeco/sqlo';

try {
  db.exec('INSERT INTO t (id) VALUES (1)');
} catch (err) {
  if (isBusyError(err)) {
    // another connection holds the write lock: back off and retry
  }
}
```

</details>

### `isConstraintError(e) => boolean`

<details>
<summary>Detect constraint violations</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `e` | `unknown` | yes | — | Any thrown value. |

**Returns** `boolean` — `true` when `errcode & 0xff === 19` (SQLITE_CONSTRAINT), covering UNIQUE, NOT NULL, CHECK and foreign-key violations; falls back to `/constraint failed/i` when `errcode` is absent.
**Throws** — nothing.

```ts
import { isConstraintError } from '@chaeco/sqlo';

try {
  db.exec("INSERT INTO users (email) VALUES ('dup@x.io')");
} catch (err) {
  if (isConstraintError(err)) {
    // UNIQUE / NOT NULL / CHECK / foreign-key violation
  }
}
```

</details>

### `SQLITE`

<details>
<summary>SQLite result codes for error handling</summary>

| Constant | Value | Meaning |
|---|---|---|
| `SQLITE.ERROR` | `1` | Generic SQL error or missing database. |
| `SQLITE.BUSY` | `5` | Database file locked by another connection. |
| `SQLITE.LOCKED` | `6` | A table in the database is locked. |
| `SQLITE.READONLY` | `8` | Attempt to write a read-only database. |
| `SQLITE.INTERRUPT` | `9` | Operation interrupted. |
| `SQLITE.CORRUPT` | `11` | Database file is corrupt. |
| `SQLITE.FULL` | `13` | Disk full. |
| `SQLITE.CONSTRAINT` | `19` | UNIQUE / NOT NULL / CHECK / foreign-key violation. |

```ts
import { SQLITE } from '@chaeco/sqlo';

SQLITE.BUSY;       // 5
SQLITE.CONSTRAINT; // 19
```

</details>

### Types

<details>
<summary>Exported interfaces and inferred types</summary>

Every exported type. All are type-only exports (`import type { … } from '@chaeco/sqlo'`).

| Type | Shape | Use |
|---|---|---|
| `SqloOptions<B>` | object | Connection options for `new Sqlo()`; `B` is the `baseColumns` shape. |
| `MigrateOptions` | `{ schema?: string }` | Which attached database owns the migration history. |
| `MultiSqloOptions<B>` | `{ dir, migrations?, options?, fileName?, maxOpen? }` | Tenant pool configuration. |
| `AsyncSqloOptions<B>` | object | `SqloOptions` minus `path` / `open`. |
| `TableDef` | `{ name, columns, comment?, indexes?, checks?, strict?, withoutRowId? }` | Input of `db.define()`. |
| `ColumnDef<T>` | `{ type, primaryKey?, autoIncrement?, notNull?, unique?, collate?, default?, check?, references?, comment? }` | One column. |
| `IndexDef` | `{ name, columns, unique?, where? }` | One index. |
| `BaseColumns` | `Record<string, ColumnDef<string>>` | Value type of the `baseColumns` option. |
| `WithBaseColumns<S, B>` | conditional type | Merges base columns into a schema, keeping every table option. |
| `RowOf<S>` | object | Row read from the table (`null` where nullable). |
| `InsertOf<S>` | object | Accepted insert object; optional keys where SQLite can supply a value. |
| `PatchOf<S>` | object | Accepted patch object; the auto-increment key is excluded. |
| `TypeToJs` | interface | `SqliteType` → JavaScript type map. |
| `SqliteType` | union | `keyof TypeToJs`; other safe names fall back to `string`. |
| `ColumnValue<D>` | conditional type | JavaScript type of a column value. |
| `ColumnInputValue<D>` | conditional type | Write-side type; widens `BOOLEAN` to `number \| boolean`. |
| `WhereExpr<T>` | `{ [K in keyof T]?: WhereValue<T[K]> }` | Object form of a `WHERE` condition. |
| `WhereValue<T>` | union | Scalar, `null`, array, or `WhereOps`. |
| `WhereOps<T>` | interface | The 17 operators listed in [Where expressions](#where-expressions). |
| `OrderDir` | `'asc' \| 'desc' \| 'ASC' \| 'DESC'` | `orderBy()` direction. |
| `SqlFragment` | `{ text, params }` + brand | Output of `sql\`...\`` / `raw()`. |
| `Ident` | `{ value }` + brand | Output of `sql.ident()`. |
| `MigrationDef` | `{ name, up, down? }` | One migration. |
| `MigrationStatus` | `{ name, appliedAt: string \| null }` | One row of `migrationStatus()`. |
| `SchemaDiff` | object | Result of `schemaDiff()`: column/index name lists, `statements`, `warnings`. |
| `RefAction` | `'CASCADE' \| 'SET NULL' \| 'SET DEFAULT' \| 'RESTRICT' \| 'NO ACTION'` | Foreign-key action. |
| `SqlOptions` | object | `node:sqlite` constructor options mirrored by `SqloOptions`. |
| `SqliteErrorLike` | `Error & { errcode?, errstr? }` | Shape matched by `isBusyError` / `isConstraintError`. |
| `LogEntry` | `{ level, event, message, sql?, params?, durationMs?, detail?, timestamp }` | Payload passed to `onLog`. |
| `LogEvent` | `'query' \| 'transaction' \| 'schema' \| 'connection' \| 'migrate'` | Log category. |
| `LogLevel` | `'debug' \| 'info' \| 'warn' \| 'error'` | Log severity. |
| `AsyncExecutor` | interface | `all` / `get` / `run` / `exec` plus optional `transaction`. |
| `AsyncTransaction` | interface | Transaction handle: `AsyncExecutor` + `transaction` + `model`. |

The `journalMode` option accepts the six literals `'DELETE'`, `'TRUNCATE'`, `'PERSIST'`, `'MEMORY'`, `'WAL'`, `'OFF'`; the `SqliteJournalMode` alias declared in `dist/index.d.ts` is not part of the package's export list, so write the union inline or use a string literal.

</details>

</details>

## Behavior

<details>
<summary>Runtime contracts and concurrency</summary>

Semantics that are not obvious from the signatures, grouped by topic and each traced to its implementation.

### Foreign keys and constraints

<details>
<summary>Enforcement and warnings</summary>

| Behavior | Actual semantics | Source |
|---|---|---|
| Foreign keys enforced by default | `enableForeignKeyConstraints` defaults to `true` and is passed to the `DatabaseSync` constructor, so `ON DELETE` / `ON UPDATE` actions fire. Declaring `references` while enforcement is off emits a `SQLO_FOREIGN_KEYS_DISABLED` warning at `define()` time; nothing else changes. | `src/core/sqlo.ts:709`, `src/core/sqlo.ts:717` |

</details>

### `WITHOUT ROWID` and composite keys

<details>
<summary>How rows are identified after inserts</summary>

| Behavior | Actual semantics | Source |
|---|---|---|
| `WITHOUT ROWID` constraints | Requires at least one primary-key column (`Error('Table "<t>": WITHOUT ROWID requires a PRIMARY KEY.')`), forbids `AUTOINCREMENT` at validation and again in `columnDDL`/`tableDDL`, and is emitted after the closing parenthesis as `WITHOUT ROWID[, STRICT]`. | `src/schema/validate.ts:174`, `src/schema/ddl.ts:158`, `src/schema/ddl.ts:202` |
| Composite primary keys | More than one `primaryKey` column suppresses the per-column clause and emits one table-level `PRIMARY KEY ("a", "b")`. `findById()` refuses to guess. | `src/schema/ddl.ts:156`, `src/model/model.ts:243` |

</details>

### Explicit DDL and schema state

<details>
<summary>What definition and synchronization actually change</summary>

| Behavior | Actual semantics | Source |
|---|---|---|
| Explicit DDL only | `define()` never touches the database. `sync()` / `syncAll()` emit `CREATE TABLE IF NOT EXISTS` + `CREATE INDEX IF NOT EXISTS`; `migrate()` runs the given SQL. No diff is ever applied automatically. | `src/model/model.ts:149`, `src/core/sqlo.ts:749`, `src/schema/diff.ts:4` |
| Index names are per-schema | `Sqlo.define()` and `AsyncSqlo.define()` reject case-insensitive name collisions across tables on one connection. A failed definition reserves no names. Attached schemas have separate namespaces. | `src/schema/validate.ts` |
| `column.comment` is inert | Documentation only: not in DDL, not in `schemaDiff`'s comparison key, not readable from the database. | `src/schema/types.ts:61`, `src/schema/diff.ts:96` |

</details>

### Query building

<details>
<summary>When SQL is compiled or executed</summary>

| Behavior | Actual semantics | Source |
|---|---|---|
| WHERE safety net | An operator object with no effective operator, an unknown operator, a `between` without two elements, or a non-plain object value throws. Empty `in` / array conditions compile to `0` (no rows) and empty `notIn` to `1` (all rows) rather than to invalid SQL. | `src/query/query-builder.ts:571`, `src/query/query-builder.ts:592` |
| AND/OR precedence | Condition groups are joined left to right; when the operator changes, the accumulated SQL is parenthesised only if it is already compound. Caller fragments are parenthesised when they contain a top-level `AND`/`OR`, detected structurally (quotes, brackets and parentheses are skipped). | `src/query/query-builder.ts:459`, `src/query/query-builder.ts:648` |

</details>

### Model writes

<details>
<summary>Write semantics and safeguards</summary>

| Behavior | Actual semantics | Source |
|---|---|---|
| `update()` / `delete()` need a WHERE | The condition is compiled first; an empty clause throws instead of producing a full-table statement. `deleteAll()` is the explicit full-table escape hatch. | `src/model/model.ts:303`, `src/model/model.ts:325`, `src/model/model.ts:343` |
| Insert resolves the row with a second statement | `run().lastInsertRowid` is used for rowid tables and the primary-key columns for `WITHOUT ROWID` tables. `INSERT … RETURNING` is deliberately avoided because it returns pre-`AFTER`-trigger values. | `src/model/model.ts:85`, `src/model/model.ts:161` |

</details>

### Transactions and lock contention

<details>
<summary>When a transaction waits, rolls back or retries</summary>

| Behavior | Actual semantics | Source |
|---|---|---|
| Transaction shape | Top level `BEGIN` / `COMMIT` / `ROLLBACK`; nested `SAVEPOINT "sqlo_sp_<depth>"` / `RELEASE`, and a failed nested rollback also releases the savepoint so a long transaction cannot accumulate them. A failing `COMMIT` triggers `ROLLBACK` and restores the depth so the connection is never left inside an orphaned transaction. | `src/core/sqlo.ts:543`, `src/core/sqlo.ts:579` |
| Lock contention retry | `transaction(fn, { retry })` re-runs from a fresh `BEGIN` on SQLITE_BUSY with backoff `50 * 2 ** (n - 1)` ms via `Atomics.wait` (blocking the thread). Other errors propagate immediately; nested savepoint transactions are never retried; at most `retry` re-runs. | `src/core/sqlo.ts:511`, `src/core/sqlo.ts:533` |
| Async retry | Same arithmetic, but the wait is a `setTimeout` promise, so the dispatch lane stays free while backing off. | `src/async/async.ts:594` |
| Async callbacks rejected | Returning a thenable from the sync `transaction()` throws `TypeError`, because the callback would resume after the transaction committed. | `src/core/sqlo.ts:563` |
| `close()` inside a transaction | Throws, so the enclosing `transaction()` block cannot believe it can still commit against a reopened connection. Type-only getters and statement helpers also re-check the connection state before use. | `src/core/sqlo.ts:880`, `src/core/sqlo.ts:941` |

</details>

### Single-connection semantics

<details>
<summary>What runs on the calling thread</summary>

| Behavior | Actual semantics | Source |
|---|---|---|
| One synchronous connection per process | Every statement, `busy_timeout` wait and retry backoff runs on the calling thread. Two connections in one process contending for the write lock cannot let the lock holder commit while the other waits, so the wait only expires. Cross-process contention is unaffected. | `src/core/sqlo.ts:191`, `src/core/sqlo.ts:538` |
| Row normalisation | `node:sqlite` returns null-prototype rows; `all` / `get` / `prepare().all()` copy them to plain objects so spreading, `JSON.stringify` and deep equality behave as expected. `db.raw()` returns the raw objects. | `src/core/sqlo.ts:1071` |
| Boolean binding | `true`/`false` are converted to `1`/`0` for every statement in both the sync and the worker layer; `node:sqlite` rejects booleans. Rows read back as `number`. | `src/core/bind.ts:11`, `src/async/async-worker.ts:122` |
| `journalMode` is applied only when set | The PRAGMA runs only when the option is present, because the mode persists in the file: a database already in WAL stays in WAL unless `'DELETE'` is passed explicitly. | `src/core/sqlo.ts:203`, `src/core/sqlo.ts:239` |

</details>

### Prepared-statement cache

<details>
<summary>Reuse, eviction and invalidation</summary>

| Behavior | Actual semantics | Source |
|---|---|---|
| Prepared-statement cache | Per connection, keyed by the exact SQL text, LRU order maintained by delete+set, bounded by `statementCache` (default 128; `0` disables caching but statements are still prepared). Cleared when `exec()` / `run()` see `CREATE`/`ALTER`/`DROP` of a table, index, view, trigger or virtual table, or `VACUUM`/`ATTACH`/`DETACH`, and after `attach()`, `detach()`, each migration, and `open()`/`close()`. | `src/core/sqlo.ts:960`, `src/core/sqlo.ts:1068` |
| Statement cache and DDL through `raw()` | `db.raw()` returns the driver object, so its DDL is invisible to the detection above; call `clearStatementCache()` after it. | `src/core/sqlo.ts:254`, `src/core/sqlo.ts:901` |

</details>

### Migrations

<details>
<summary>Tracking applied changes</summary>

| Behavior | Actual semantics | Source |
|---|---|---|
| Migration bookkeeping | `_sqlo_migrations(name, applied_at, checksum)` per schema; `BEGIN IMMEDIATE` per migration; applied set re-read inside the transaction; checksum `sha256(name \0 up \0 down)`; up-only. | `src/migration/migration.ts:43`, `src/core/sqlo.ts:819`, `src/migration/migration.ts:97` |
| Migration failure reporting | Every failure is wrapped as `Error('Migration "<name>" failed (<scope>).', { cause })`; the original error — including the `TypeError` for an async `up()` — is on `cause`. | `src/core/sqlo.ts:829`, `src/core/sqlo.ts:1042` |
| `migrationStatus()` is read-only | The version table is created only by `migrate()`; status reports `appliedAt: null` when the table does not exist. | `src/core/sqlo.ts:864` |

</details>

### Async and multi-tenant isolation

<details>
<summary>Worker ownership and tenant connection boundaries</summary>

| Behavior | Actual semantics | Source |
|---|---|---|
| Async worker ownership | One worker per `AsyncSqlo`, with its own `DatabaseSync`, statement cache and transaction depth. Ordinary operations are serialised on a FIFO lane; while a transaction is open, only calls from that transaction's `AsyncLocalStorage` context bypass the lane. A dead worker makes every later call reject instead of hanging. | `src/async/async.ts:390`, `src/async/async.ts:407` |
| Async transaction isolation | A concurrent flow that shares the connection never joins an open transaction; it queues. Await each nested transaction or migration before using the enclosing scope again. Operations through the enclosing scope and overlapping siblings are rejected while a child is active. If a callback returns while its child is still running, Sqlo waits for the child to finish and rolls back the enclosing scope. | `src/async/async.ts` |
| Tenant isolation | `MultiSqlo` validates `userId`, rejects file names containing separators or `..`, rejects two users mapped to one file, and overrides any caller-supplied `path`. Baseline migrations run on first access and are idempotent. | `src/core/multi-sqlo.ts:104`, `src/core/multi-sqlo.ts:169` |
| Tenant eviction | At `maxOpen` (default 100) the least-recently-used connection is closed and dropped before a new one opens; `closeAll()` keeps connections that fail to close so the caller can retry. | `src/core/multi-sqlo.ts:151`, `src/core/multi-sqlo.ts:219` |
| Attached-database limits | Attaching is SQLite's own mechanism: at most 10 attached databases in a default build (`SQLITE_MAX_ATTACHED`), no `REFERENCES` into another database (parse error), and atomicity per file rather than across files. | `src/core/sqlo.ts:644`, `src/core/sqlo.ts:668` |

</details>

### Logging

<details>
<summary>Configure and interpret emitted events</summary>

| Behavior | Actual semantics | Source |
|---|---|---|
| Behaviour logging | Opt-in through `onLog`; filtered by `logLevel` (default `warn`, inclusive threshold); `query` entries carry the SQL text and bound params verbatim, so masking sensitive values is the caller's job. A throwing handler is swallowed, and a re-entrancy guard drops events emitted from inside the handler. | `src/core/logging.ts:51`, `src/core/sqlo.ts:455` |
| Log events | `query` (exec/all/get/run), `transaction` (BEGIN/COMMIT/ROLLBACK/SAVEPOINT/retry), `schema` (define), `connection` (open/close/attach/detach/backup), `migrate` (applied/pending/failed). | `src/core/logging.ts:13` |

```ts
import { Sqlo } from '@chaeco/sqlo';

const db = new Sqlo({
  path: './app.db',
  onLog: (entry) => {
    // entry: { level, event, message, sql?, params?, durationMs?, detail?, timestamp }
    myLogger.log(entry.level, `[${entry.event}] ${entry.message}`, entry);
  },
  logLevel: 'info',        // 'debug' | 'info' | 'warn' (default) | 'error'
});

db.all('SELECT * FROM users WHERE email = ?', 'a@b.c');
// onLog receives { event: 'query', sql: 'SELECT ...', params: ['a@b.c'], durationMs: 0.3, ... }
```

`onLog` is called for `query`, `transaction`, `schema`, `connection` and `migrate` events; the entry carries the SQL text and bound parameters verbatim, so masking sensitive values is the caller's responsibility. A throwing handler is swallowed, and events emitted from inside the handler are dropped by a re-entrancy guard, so a handler may itself use the database.

</details>

</details>

## Errors

<details>
<summary>Messages, causes and handling</summary>

`Sqlo` adds no error codes of its own: messages are the contract, and `node:sqlite` failures keep their `errcode` / `errstr`. `isBusyError` / `isConstraintError` classify them.

| Code / message | When it is raised | How to handle |
|---|---|---|
| `ERR_SQLITE_ERROR` (+ `errcode`, `errstr`) | Any SQLite failure raised by `node:sqlite`: syntax errors, constraints, locks, I/O. | Branch with `isConstraintError` / `isBusyError`, or read `errcode` against `SQLITE`. Source: `src/core/error.ts:13`. |
| `Invalid journalMode: "<value>". Expected one of: DELETE, TRUNCATE, PERSIST, MEMORY, WAL, OFF.` | `journalMode` is not one of the six modes. | Pass a listed mode, or omit the option. Source: `src/core/sqlo.ts:184`, `src/async/async.ts:231`. |
| `Invalid busyTimeout: <value>. Expected an integer >= 0.` | `busyTimeout` is not a non-negative integer. | Pass `0` for fail-fast behaviour or a positive integer. Source: `src/core/sqlo.ts:192`. |
| `Invalid statementCache: <value>. Expected an integer >= 0.` | `statementCache` is not a non-negative integer. | Pass `0` to disable the cache. Source: `src/core/sqlo.ts:197`. |
| `Invalid schema for table "<name>":` + indented list | `validateSchema` produced errors: missing `type`, unsafe type name, `autoIncrement` misuse, `WITHOUT ROWID` without a primary key, `STRICT` with a disallowed type, invalid `references` identifiers or actions, bound parameters in `DEFAULT`/`CHECK`/index `WHERE`, duplicate or empty index declarations. | Fix the schema; the list names the offending column or index. Source: `src/schema/validate.ts:66`, `src/core/sqlo.ts:705`. |
| `Index name "<name>" is already used by table "<owner>" in schema "<schema>". …` | Two tables on one connection declare the same index name in the same schema. | Rename one index; SQLite index names are per-schema. Source: `src/schema/validate.ts`. |
| `Invalid/unsafe column type: "<type>". …` | The type contains characters outside letters/digits/spaces/optional numeric size, or a constraint keyword. | Use a plain type name. Source: `src/schema/validate.ts:54`, `src/schema/ddl.ts:78`. |
| `AUTOINCREMENT requires a single-column INTEGER PRIMARY KEY.` | `columnDDL` receives `autoIncrement` without an `INTEGER` primary key. | Use `{ type: 'INTEGER', primaryKey: true, autoIncrement: true }`. Source: `src/schema/ddl.ts:91`. |
| `Column "<col>": AUTOINCREMENT is not allowed in a WITHOUT ROWID table.` | `WITHOUT ROWID` combined with `autoIncrement`. | Drop one of the two. Source: `src/schema/ddl.ts:161`, `src/schema/validate.ts:111`. |
| `Column "<col>": AUTOINCREMENT cannot be combined with a composite primary key.` | Two or more primary-key columns, one of them `autoIncrement`. | Use a single integer key. Source: `src/schema/ddl.ts:167`. |
| `Invalid collation name: "<name>". …` | `collate` is not a plain identifier. | Use `BINARY`, `NOCASE`, `RTRIM` or a registered collation. Source: `src/schema/ddl.ts:105`. |
| `DEFAULT clause cannot contain bound parameters. …` | A `default` fragment carries params. | Use a parameterless fragment such as ``sql`(datetime('now'))` ``. Source: `src/schema/ddl.ts:35`, `src/schema/validate.ts:119`. |
| `Column CHECK constraint cannot contain bound parameters.` / `CHECK constraint #<i> on table "<t>" cannot contain bound parameters.` / `Index "<name>": WHERE clause cannot contain bound parameters.` | A `check` / `checks` / partial-index `where` fragment carries params. | Use a string expression or a parameterless fragment. Source: `src/schema/ddl.ts:116`, `src/schema/ddl.ts:187`, `src/schema/ddl.ts:243`. |
| `Invalid orderBy direction: "<dir>". Expected "ASC" or "DESC".` | `orderBy()` direction is not one of those four spellings. | Pass `'ASC'` or `'DESC'` (case-insensitive). Source: `src/query/query-builder.ts:202`. |
| `Invalid limit: <n>. Expected an integer >= -1.` | `limit()` received a non-integer or a value below `-1`. | Use `-1` for "no limit". Source: `src/query/query-builder.ts:218`. |
| `Invalid offset: <n>. Expected an integer >= 0.` | `offset()` received a non-integer or a negative value. | Pass a non-negative integer. Source: `src/query/query-builder.ts:227`. |
| `Unknown where operator: "<op>"` | An operator key outside the supported set. | Use one of `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `like`, `notLike`, `glob`, `notGlob`, `in`, `notIn`, `between`, `is`, `isNot`, `isNull`, `notNull`. Source: `src/query/query-builder.ts:633`. |
| `Empty WHERE condition for column "<col>": …` | An operator object with only `undefined` values, or no keys. | Set at least one operator, or pass a scalar. Source: `src/query/query-builder.ts:575`. |
| `Invalid WHERE value for column "<col>": … got <described>. …` | A `Date`, `Map`, `Set` or class instance was used as a condition value. | Pass a scalar, an array, a `Uint8Array`, an operator object, or a `sql` fragment. Source: `src/query/query-builder.ts:556`. |
| `Where operator "<op>" requires an array, got <type>.` / `Where operator "between" requires a [min, max] tuple with exactly 2 elements, got <n>.` | `in` / `notIn` / `between` received a non-array or the wrong arity. | Pass an array; `between` takes exactly two elements. Source: `src/query/query-builder.ts:619`, `src/query/query-builder.ts:721`. |
| `update() requires a WHERE condition. Use db.exec() for bulk updates.` / `delete() requires a WHERE condition. Use db.exec() for bulk deletes.` | The condition compiled to an empty clause. | Use `deleteAll()` or `db.exec()` for intentional bulk statements. Source: `src/model/model.ts:305`, `src/model/model.ts:327`. |
| `Unknown column "<key>" on table "<table>". Valid columns: …` | An insert or patch object contains a key that is not a declared column. | Fix the key; this is a programming error, not a runtime data issue. Source: `src/model/model.ts:35`. |
| `Cannot resolve row after insert on WITHOUT ROWID table "<table>": primary key column "<pk>" was not provided in insert data.` | Inserting into a `WITHOUT ROWID` table without every key column. | Supply all primary-key columns. Source: `src/model/model.ts:97`. |
| `Table "<table>" has no primary key column defined. Use findOne() instead.` / `Table "<table>" has a composite primary key (<cols>). Use findOne({ ... }) with all key columns instead.` | `findById()` on a table it cannot address by one value. | Use `findOne({ … })`. Source: `src/model/model.ts:239`, `src/model/model.ts:246`. |
| `insertMany: chunkSize must be a positive integer, got <value>.` | `chunkSize` is not an integer `>= 1`. | Omit it (single transaction) or pass a positive integer. Source: `src/model/model.ts:200`. |
| `Database is closed.` / `Database connection is not open.` | A statement is issued after `close()`, or the raw connection was closed through `raw()`. | Call `db.open()` or create a new `Sqlo`. Source: `src/core/sqlo.ts:942`. |
| `Cannot close the database inside a transaction — commit or roll back first.` | `close()` while a transaction is open. | Finish the transaction first. Source: `src/core/sqlo.ts:884`. |
| `backup() cannot run inside a transaction — SQLite cannot VACUUM inside a transaction.` | `backup()` inside a transaction. | Run it outside the transaction. Source: `src/core/sqlo.ts:343`. |
| `Sqlo.transaction() received an async callback (returned a Promise). …` | The sync `transaction()` callback returned a thenable. | Use `AsyncSqlo.transaction()`, or a synchronous callback. Source: `src/core/sqlo.ts:567`. |
| `Invalid table name "<name>": expected "table" or "schema.table".` | `tableExists()` received a name with more than one dot. | Pass `"table"` or `"schema.table"`. Source: `src/core/sqlo.ts:318`. |
| `Invalid database name: "<name>". ATTACH requires a plain name without dots.` | `attach()` schema name contains a dot. | Use a plain name such as `'audit'`. Source: `src/core/sqlo.ts:650`. |
| `Every migration must have a non-empty name.` / `Duplicate migration name: "<name>".` | A migration in the array has an empty name, or two share a name. | Give every migration a unique, non-empty name. Source: `src/core/sqlo.ts:780`, `src/core/sqlo.ts:783`. |
| `Migration "<name>" changed after it was applied (checksum mismatch). Applied migrations must stay immutable.` | An already-applied migration's `name`/`up`/`down` text changed. | Revert the edit and add a new migration instead. Source: `src/core/sqlo.ts:801`, `src/core/sqlo.ts:735`. |
| `Migration "<name>" failed (transaction rolled back).` / `… (rolled back to savepoint).` / `Migration "<name>" failed. DB has been rolled back.` | The migration SQL or `up()` threw. The original error is in `cause`. | Fix the migration; earlier migrations stay applied. Source: `src/core/sqlo.ts:829`, `src/async/async.ts:782`. |
| `Migration "<name>" returned a Promise from an async up(). …` | A sync `migrate()` received an async `up()`. Reached through `cause`. | Use a synchronous `up()`, or `AsyncSqlo.migrate()`. Source: `src/core/sqlo.ts:1042`. |
| `Cannot load .mjs migration synchronously: "<file>". …` / `Cannot load ESM migration "<file>" synchronously. …` | `loadMigrationsSync` met an `.mjs` file, or a `.js`/`.cjs` file that is ESM or has top-level await. | Use `loadMigrations()`. Source: `src/migration/migration.ts:148`, `src/migration/migration.ts:162`. |
| `Failed to parse table definition JSON "<path>": <reason>` / `Table definition JSON "<path>" must contain a single object, got <kind>.` / `Invalid table definition "<path>":` + list | `loadTableDefSync` failed to parse or to validate the file. | Fix the JSON; validation errors name the column or index. Source: `src/schema/json.ts:43`, `src/schema/json.ts:47`, `src/schema/json.ts:54`. |
| `Table "<table>" does not exist.` | `reflectTableSchema()` for a missing table. | Check the name, or use `db.tableExists()`. Source: `src/schema/reflect.ts:94`. |
| `Invalid SQL identifier: "<name>". …` / `Invalid identifier: "<name>". …` | `quoteIdent` / `sql.ident` received characters outside `/^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)*$/`. | Pass a plain identifier; bind the value instead. Source: `src/query/sql.ts:33`, `src/query/sql.ts:146`. |
| `sql`...` must be used as a tagged template literal, not a function call.` | `sql` was called as `sql('…')`. | Use `` sql`…` ``. Source: `src/query/sql.ts:96`. |
| `Invalid userId: "<id>". Must match /^[A-Za-z0-9][A-Za-z0-9._-]*$/ …` / `fileName() for "<id>" must be a plain file name, got "<name>".` / `fileName() maps both "<a>" and "<b>" to "<file>" — each tenant must have its own database file.` / `Invalid maxOpen: <n>. Expected a positive integer or Infinity.` | `MultiSqlo` input validation. | Fix the tenant id, the `fileName` strategy or `maxOpen`. Source: `src/core/multi-sqlo.ts:106`, `src/core/multi-sqlo.ts:133`, `src/core/multi-sqlo.ts:139`, `src/core/multi-sqlo.ts:89`. |
| `AsyncSqlo worker exited unexpectedly (code <n>). Create a new AsyncSqlo instance.` / `AsyncSqlo worker has exited. Create a new AsyncSqlo instance to continue.` / `AsyncSqlo worker was terminated. Create a new AsyncSqlo instance.` | The worker thread died or was terminated. | Create a new `AsyncSqlo`; every later call rejects. Source: `src/async/async.ts:318`, `src/async/async.ts:319`, `src/async/async.ts:919`. |
| Warning `SQLO_SCHEMA_WARNING`: `Column "<col>" has a non-standard type "<type>". …` | `define()` accepted a type outside the mapped set. | Intentional: the type is emitted verbatim. Otherwise fix the typo. Source: `src/schema/validate.ts:99`, `src/core/sqlo.ts:711`. |
| Warning `SQLO_FOREIGN_KEYS_DISABLED` | `references` declared on a connection with `enableForeignKeyConstraints: false`. | Enable enforcement, or accept that actions do not fire. Source: `src/core/sqlo.ts:718`. |

</details>

## Compatibility

<details>
<summary>Platform and version constraints</summary>

| Item | Value | Notes |
|---|---|---|
| Node.js | 22.x from 22.18.0, or 24.4.0 and later | Both ranges support native connection state and integer/constraint options. Node 23 and Node 24.0–24.3 are outside the contract; no SQLite flag is required. |
| Tested matrix | Node 22 and 24 on Ubuntu; Node 24 on macOS and Windows | The full suite runs on Ubuntu. |
| Module system | ESM only | `"type": "module"`, one entry point. Import with `import { Sqlo } from '@chaeco/sqlo'`. |
| Runtime dependencies | none | `node:sqlite`, `node:worker_threads`, `node:async_hooks`, `node:fs`, `node:path`, `node:crypto` and `node:url` are the only imports. |
| Bundling | `dist/index.js` | A Rollup bundle of `src/`, plus `dist/async-worker.js` loaded by path from the async wrapper, and `dist/index.d.ts` generated from the TypeScript sources. |
| SQLite features used | `STRICT` tables (≥ 3.37), `VACUUM INTO` (≥ 3.27), `ALTER TABLE DROP COLUMN` guidance (≥ 3.35), `RIGHT` / `FULL` joins (≥ 3.39) | `rightJoin` / `fullJoin` are the only entry points for the join forms. `db.version` reports the version bundled with the running Node build. |
| Databases | SQLite only | `ATTACH` adds files to the same connection; at most 10 attached databases by default, no cross-database foreign keys, atomicity per file. |
| Concurrency model | Single writer | One connection per process is the supported arrangement; `AsyncSqlo` moves work off the event loop without making SQLite concurrent. |
| Schema changes | Explicit only | `sync()` creates missing tables and indexes; `migrate()` runs your SQL. `schemaDiff()` is a planning aid, never applied automatically. |
| Migrations | Up-only with checksum verification | Applied migrations are checksummed and must stay immutable; `down` exists for your own tooling and is never executed. |
| Schema DSL with TypeScript inference (`RowOf`, `InsertOf`, `PatchOf`) | included | **Not included:** other database engines or SQL dialects. |
| `Model` CRUD, `QueryBuilder`, aggregates, joins across one connection | included | **Not included:** connection pooling. |
| SQL-file and JS migrations with a checksum-verified version table | included | **Not included:** automatic schema migration or diffing. |
| Prepared-statement LRU per connection | included | **Not included:** simulated cross-process locks. |
| Schema reflection, diff and migration-text generation | included | **Not included:** forced asynchrony; the synchronous API is primary. |
| Per-tenant databases (`MultiSqlo`) and `ATTACH` | included | **Not included:** native SQLite packages as a dependency. |
| Opt-in behaviour logging, online backup | included | **Not included:** hooks, middleware, or a query cache. |
| Reflection is PRAGMA-shaped | known limitation | Columns, types, nullability, defaults, primary keys, indexes, `STRICT` / `WITHOUT ROWID` and foreign keys are read. Column-level `CHECK` and `COLLATE` are not, so a reflected schema reports them as differences. Expression defaults come back as fragments, not strings. |
| `readBigInts: true` is runtime-only | known limitation | Rows carry `bigint` values while the generated types still say `number`; there is no per-connection type parameter for it. |
| `insert()` uses two statements | known limitation | `INSERT` plus a resolving `SELECT`, because `INSERT … RETURNING` returns pre-`AFTER`-trigger values. |
| `down` is never executed | known limitation | Migrations are up-only; `down` exists for your own tooling. |
| No query timeout or cancellation | known limitation | A long statement keeps its promise pending in `AsyncSqlo` and blocks the calling thread in `Sqlo`. Race it with your own timeout if the caller needs one. |
| Statement cache is bounded by entry count | known limitation | Not by bytes. A workload that generates unbounded distinct SQL should lower `statementCache` or disable it. |
| `journalMode` is not applied by default | known limitation | The mode persists in the database file; pass the option explicitly to change it. |
| Column type names are emitted verbatim | known limitation | Affinity applies for non-standard names, which raise `SQLO_SCHEMA_WARNING` and map to `string` in TypeScript. |

</details>

## Docs

<details>
<summary>Reference files and the runnable example</summary>

| File | Contents |
|---|---|
| [README.md](README.md) | This document: install, quick start, the full API, behaviour, errors and compatibility. |
| [README.zh-CN.md](README.zh-CN.md) | Simplified Chinese version of this document. |
| [CHANGELOG.md](CHANGELOG.md) | Release history, one entry per version. |
| [AGENTS.md](AGENTS.md) | Contribution rules and required checks. |
| [llms.txt](llms.txt) | Compact, machine-readable overview of the package and its API for LLM context. |
| [llms-full.txt](llms-full.txt) | Single-file bundle of `llms.txt`, `AGENTS.md`, both READMEs and the basic example, generated by `npm run docs:llms`. |
| [examples/basic/README.md](examples/basic/README.md) | Runnable end-to-end example (in Chinese): migrations, schema DSL, CRUD, joins, transactions, `ATTACH`, `MultiSqlo`, backup. |

</details>

## License

<details>
<summary>License terms</summary>

MIT. See [LICENSE](./LICENSE) for the full text.

</details>
