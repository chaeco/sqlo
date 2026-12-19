# @chaeco/sqlo

`@chaeco/sqlo` 是一个构建在 Node.js 内置 `node:sqlite` 之上的同步、仅支持 SQLite 的 ORM：普通对象 schema DSL、类型化 CRUD 模型、流式查询构造器、SQL 迁移与可选的 worker 线程封装，零第三方运行时依赖。

[English](./README.md) · [安装](#安装) · [快速开始](#快速开始) · [API](#api) · [错误](#错误)

<details open>
<summary><strong>架构图 · SQLite 的同步与异步执行路径</strong></summary>

```mermaid
flowchart TD
    App["应用"] --> Sync["Model 与 QueryBuilder"]
    App --> Async["AsyncModel 与 AsyncQueryBuilder"]
    Sync --> Core["Sqlo"]
    Async --> Client["AsyncSqlo"]
    Client -->|RPC| Worker["工作线程"]
    Core --> Local["调用线程的 DatabaseSync"]
    Worker --> Remote["工作线程的 DatabaseSync"]
    Pool["MultiSqlo"] -->|每个已打开的租户拥有独立实例| Core
```

两种查询构造器都在调用线程生成 SQL。`Sqlo` 直接在该线程执行，`AsyncSqlo` 则把操作发给持有独立 `node:sqlite` 连接的工作线程。`MultiSqlo` 按租户管理同步连接。

</details>

**[English](./README.md) · [简体中文](./README.zh-CN.md) · [更新日志](./CHANGELOG.md) · [llms.txt](./llms.txt) · [AGENTS.md](./AGENTS.md)**

## 安装

<details open>
<summary>安装命令、运行环境与模块要求</summary>

**0.9.0：** Worker 中同一层的嵌套事务请逐个等待；回调返回后，对应句柄和绑定的模型不再可用。详见[更新日志](./CHANGELOG.md)。

```bash
npm install @chaeco/sqlo
```

| 要求 | 取值 | 说明 |
|---|---|---|
| Node.js | 22.x 从 22.18.0 起，或 24.4.0 及以上 | 依赖原生连接状态和整数、约束选项；不支持 Node 23 或 24.0–24.3。无需 SQLite 实验标志。 |
| 模块体系 | 仅 ESM | `"type": "module"`；`main` 与 `types` 指向 `dist/index.js` 与 `dist/index.d.ts`。不提供 CommonJS 构建。 |
| 运行时依赖 | 无 | 没有 postinstall，没有原生二进制，没有编译步骤。 |
| 数据库 | SQLite | 通过 `node:sqlite` 的 `DatabaseSync` 访问；不支持其它数据库引擎。 |

```ts
import { Sqlo } from '@chaeco/sqlo';

const db = new Sqlo({ path: './app.db' }); // 或 new Sqlo('./app.db')，或 { path: ':memory:' }
```

</details>

## 快速开始

<details open>
<summary>定义、创建并查询内存表</summary>

保存为 `quick-start.mjs`，运行 `node quick-start.mjs`。示例使用内存库，不会创建数据库文件。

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

users.sync();                                   // DDL 显式执行：不会隐式建表
const alice = users.insert({ name: 'alice', email: 'a@x.io', age: 30 });
//    ^? { id: number; name: string; email: string; age: number | null }

const found = users.findById(alice.id);            // Row | undefined
const adults = users.findAll({ age: { gte: 18 } }); // Row[]
db.close();
```

| 步骤 | API | 说明 |
|---|---|---|
| 打开 | `new Sqlo(options)` | `path` 默认为 `':memory:'`。 |
| 声明 | `db.define(schema)` | 校验 schema 并生成带类型的方法，不接触数据库。 |
| 建表 | `model.sync()` | 生成 `CREATE TABLE IF NOT EXISTS` 与 `CREATE INDEX IF NOT EXISTS`。 |
| 读写 | `insert`、`findById`、`findOne`、`findAll`、`update`、`delete`、`count`、`exists` | 所有值都以参数绑定。 |
| 查询 | `model.query()` | 流式 SELECT 构造器；终端方法是 `all`、`first`、`count`、`pluck`。 |
| 关闭 | `db.close()` | 在事务内调用会抛错。 |

</details>

## API

<details>
<summary>连接、模型、查询与表结构工具</summary>

本节代码片段沿用[快速开始](#快速开始)中创建的 `db` 与 `users`。类成员与顶层导出使用同一套契约结构，只是层级更深一层。

| 导出 | 类型 | 签名 |
|---|---|---|
| `Sqlo` | 类 | `new Sqlo(options?: SqloOptions \| string)` |
| `Model` | 类 | `new Model(exec, schema)` |
| `QueryBuilder` | 类 | `new QueryBuilder(exec, table)` |
| `MultiSqlo` | 类 | `new MultiSqlo(options: MultiSqloOptions)` |
| `AsyncSqlo` | 类 | `new AsyncSqlo(path: string, options?: AsyncSqloOptions)` |
| `AsyncModel` | 类 | `new AsyncModel(exec, schema)` |
| `AsyncQueryBuilder` | 类 | `new AsyncQueryBuilder(exec, table)` |
| `sql`、`sql.ident`、`raw` | 值 / 函数 | 片段构造器 |
| `quoteIdent`、`quoteTable`、`isFragment`、`isIdent` | 函数 | 标识符与类型守卫辅助 |
| `tableDDL`、`columnDDL`、`indexDDLs` | 函数 | DDL 生成器 |
| `schemaDiff`、`generateMigrationSql` | 函数 | schema 比较 |
| `reflectTableSchema` | 函数 | 读取数据库中的真实结构 |
| `loadTableDefSync` | 函数 | JSON 表结构加载器 |
| `loadMigrationsSync`、`loadMigrations` | 函数 | 迁移文件加载器 |
| `isBusyError`、`isConstraintError`、`SQLITE` | 函数 / 值 | SQLite 错误分类 |

### `new Sqlo(options?) => Sqlo`

<details>
<summary>创建连接并设置 SQLite 参数</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `options` | `SqloOptions \| string` | 否 | `{ path: ':memory:' }` | 选项对象，或直接的路径字符串。 |

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `path` | `string` | `':memory:'` | 数据库文件路径，或 `':memory:'` 表示私有的内存数据库。内存数据库在 `close()` 后销毁。 |
| `open` | `boolean` | `true` | 在构造函数中打开连接。为 `false` 时连接保持关闭，直到调用 `db.open()`。 |
| `readBigInts` | `boolean` | `false` | 以 `bigint` 读取 `INTEGER` 值。行类型仍为 `number`，见[兼容性](#兼容性)。 |
| `enableForeignKeyConstraints` | `boolean` | `true` | 设置 `PRAGMA foreign_keys`；只有开启时 `ON DELETE` / `ON UPDATE` 才会生效。 |
| `enableDoubleQuotedStringLiterals` | `boolean` | `false` | 透传给 `node:sqlite`。 |
| `allowExtension` | `boolean` | `false` | 透传给 `node:sqlite`。 |
| `busyTimeout` | `number` | `5000` | `PRAGMA busy_timeout` 的毫秒数，即语句等待写锁多久后报 SQLITE_BUSY。`0` 表示不设置该 PRAGMA（即 SQLite 自带的快速失败默认）。必须为 `>= 0` 的整数。 |
| `journalMode` | `'DELETE' \| 'TRUNCATE' \| 'PERSIST' \| 'MEMORY' \| 'WAL' \| 'OFF'` | 不应用 | 仅在显式传入时执行 `PRAGMA journal_mode`。日志模式是文件的持久属性，已有的 WAL 数据库会一直保持 WAL，直到显式传 `'DELETE'`。对 `:memory:` 无效果。 |
| `statementCache` | `number` | `128` | 每连接预编译语句 LRU 缓存的最大条目数。`0` 表示关闭缓存。必须为 `>= 0` 的整数。 |
| `onLog` | `(entry: LogEntry) => void` | 未设置 | 行为日志窗口，见[日志](#日志)。 |
| `logLevel` | `'debug' \| 'info' \| 'warn' \| 'error'` | `'warn'` | 投递给 `onLog` 的最低级别；阈值为包含式。 |
| `baseColumns` | `Record<string, ColumnDef>` | `{}` | 合并进本连接上每次 `db.define()` 的字段，见[共享基础字段](#共享基础字段)。 |

**返回** `Sqlo` —— 一个实现内部 `Executor` 接口（`prepare`，可选 `transaction`）的连接，因此模型与查询构造器可以直接在其上执行。
**抛出** —— `journalMode` 不受支持、`busyTimeout` 非整数或为负、`statementCache` 非整数或为负时抛 `Error`；文件无法打开时抛 `node:sqlite` 错误。

```ts
import { Sqlo } from '@chaeco/sqlo';

const memory = new Sqlo();
const file = new Sqlo({ path: './app.db', journalMode: 'WAL', busyTimeout: 2000 });
const lazy = new Sqlo({ path: './app.db', open: false });
lazy.open(); // 执行第一条语句前必须调用

memory.close();
file.close();
lazy.close();
```

#### 连接状态

<details>
<summary>查看与管理连接状态</summary>

| 成员 | 类型 | 行为 |
|---|---|---|
| `db.isOpen` | `boolean`（getter） | 反映 `DatabaseSync.isOpen`。`close()` 之后或构造时 `open: false` 时为 `false`。 |
| `db.version` | `string`（getter） | 当前 Node 构建的 `sqlite_version()`（例如 `'3.54.1'`）。需要连接处于打开状态。 |
| `db.statementCacheSize` | `number`（getter） | 当前缓存的语句数；`statementCache` 为 `0` 时恒为 `0`。 |
| `db.raw()` | `() => DatabaseSync` | 底层的 `node:sqlite` 实例。逃生舱；通过它执行的 DDL 不会触发语句缓存失效。 |
| `db.clearStatementCache()` | `() => void` | 清空全部缓存语句，之后按需重新预编译。通过 `raw()` 执行 DDL 后应调用它。 |
| `db.close()` | `() => void` | 关闭连接并清空缓存。事务打开时**抛出** `Error('Cannot close the database inside a transaction — commit or roll back first.')`。幂等。 |
| `db.open()` | `() => void` | 在构造时给定的路径上重新打开，并重新应用 `busy_timeout`（显式设置过 `journal_mode` 时也重新应用）。幂等。`:memory:` 的内容不会在关闭后保留。 |

```ts
db.exec('CREATE TABLE raw_side (id INTEGER PRIMARY KEY)');
db.raw().exec('ALTER TABLE raw_side ADD COLUMN note TEXT'); // 不会被 DDL 自动检测发现
db.clearStatementCache();
console.log(db.isOpen, db.version, db.statementCacheSize);
```

</details>

</details>

### `db.define(schema) => Model`

<details>
<summary>从表定义得到类型化模型</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `schema` | `TableDef` | 是 | — | 表定义。连接上的 `baseColumns` 会先合并进来；同名时 schema 自己的字段覆盖基础字段。 |

**返回** `Model<Row, Insert, Patch>` —— 依据推导出的 `RowOf` / `InsertOf` / `PatchOf` 生成的带类型 CRUD。表**不会**被创建；请调用 `model.sync()` 或 `db.syncAll()`。
**抛出** —— `Error('Invalid schema for table "<name>": …')` 并列出全部校验错误；同一 schema 中索引名已被其它表占用时抛 `Error`（SQLite 的索引名按 schema 唯一）。列类型非标准时以 `SQLO_SCHEMA_WARNING` 触发 `process.emitWarning`；在关闭外键约束的连接上声明 `references` 时以 `SQLO_FOREIGN_KEYS_DISABLED` 触发警告。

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

#### Schema DSL：`TableDef`

<details>
<summary>表属性与约束</summary>

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `name` | `string` | 是 | `"table"`，或附加库使用的 `"schema.table"`。必须匹配 `/^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)?$/`。 |
| `columns` | `Record<string, ColumnDef>` | 是 | 至少一列。声明顺序会保留到 DDL 中。 |
| `indexes` | `readonly IndexDef[]` | 否 | 额外索引；由 `model.sync()` 与 `indexDDLs()` 生成。 |
| `checks` | `readonly (SqlFragment \| string)[]` | 否 | 表级 `CHECK` 约束，生成 `CONSTRAINT "chk_<table>_<i>" CHECK (...)`。不得包含绑定参数。 |
| `strict` | `boolean` | 否 | 追加 `STRICT`（SQLite ≥ 3.37）。此时列类型只能是 `INT`、`INTEGER`、`REAL`、`TEXT`、`BLOB`、`ANY`。 |
| `withoutRowId` | `boolean` | 否 | 追加 `WITHOUT ROWID`。要求至少一个 `primaryKey` 字段，且禁止 `autoIncrement`。 |
| `comment` | `string` | 否 | 仅供文档：不会出现在 DDL 中，被 `schemaDiff` 忽略，`reflectTableSchema` 读不到。 |

表选项按 SQLite 要求的顺序输出：`WITHOUT ROWID, STRICT`（`STRICT WITHOUT ROWID` 是语法错误）。

</details>

#### Schema DSL：`ColumnDef`

<details>
<summary>字段选项与默认值</summary>

| 字段 | 类型 | 默认值 | 生成的 SQL / 效果 |
|---|---|---|---|
| `type` | `string` | — | 列类型，转大写后原样输出。必须匹配 `/^[A-Za-z_][A-Za-z0-9_ ]*(?:\(\s*\d+\s*(?:,\s*\d+\s*)?\))?$/`，且不得包含约束关键字（`PRIMARY`、`KEY`、`NOT`、`NULL`、`DEFAULT`、`UNIQUE`、`CHECK`、`REFERENCES`、`COLLATE`、`CONSTRAINT`、`AUTOINCREMENT`、`GENERATED`、`AS`、`WITHOUT`、`ROWID`、`STRICT`）。 |
| `primaryKey` | `boolean` | `false` | `PRIMARY KEY`。若多于一个字段标记，则改为一条表级 `PRIMARY KEY (a, b)`。 |
| `autoIncrement` | `boolean` | `false` | `AUTOINCREMENT`；要求唯一主键列为 `type: 'INTEGER'` 且 `primaryKey: true`，在 `WITHOUT ROWID` 表中被拒绝。 |
| `notNull` | `boolean` | `false` | `NOT NULL`。 |
| `unique` | `boolean` | `false` | `UNIQUE`。 |
| `collate` | `string` | — | `COLLATE <name>`；名称必须是普通标识符（`BINARY`、`NOCASE`、`RTRIM`，或已注册的自定义排序规则）。 |
| `default` | `unknown` | — | `DEFAULT <字面量>`。接受 number、bigint、boolean（`1`/`0`）、string（单引号会转义）、`null`，或不带参数的 `sql` 片段，例如 ``sql`(datetime('now'))` ``。带绑定参数会被拒绝。 |
| `check` | `SqlFragment \| string` | — | `CHECK (<expr>)`。字符串按原始 SQL 处理；片段不得带参数。 |
| `references.table` | `string` | — | `REFERENCES "<table>"`；必须是普通标识符，且只能是同一个库。 |
| `references.column` | `string` | — | 被引用的列。 |
| `references.onDelete` | `RefAction` | — | `ON DELETE <action>`。 |
| `references.onUpdate` | `RefAction` | — | `ON UPDATE <action>`。 |
| `comment` | `string` | — | 仅供文档，不会存储。 |

`RefAction` 取值：`'CASCADE'`、`'SET NULL'`、`'SET DEFAULT'`、`'RESTRICT'`、`'NO ACTION'`。

</details>

#### Schema DSL：`IndexDef`

<details>
<summary>索引属性和唯一性</summary>

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `name` | `string` | 是 | 普通 SQL 标识符，在同一 schema 内唯一。 |
| `columns` | `readonly (string \| { name: string; direction?: 'ASC' \| 'DESC' })[]` | 是 | 至少一列；每列都必须存在于 `columns` 中。 |
| `unique` | `boolean` | 否 | 生成 `CREATE UNIQUE INDEX`。 |
| `where` | `SqlFragment \| string` | 否 | 部分索引谓词，追加为 `WHERE <expr>`；不得带参数。 |

</details>

#### 列类型与 JavaScript 类型

<details>
<summary>SQLite 与 JS 值的对应关系</summary>

| SQLite 类型 | TypeScript 行类型 | TypeScript 写入类型 | 允许用于 `STRICT` |
|---|---|---|---|
| `INTEGER` | `number` | `number` | 是 |
| `INT` | `number` | `number` | 是 |
| `INT2`、`INT8` | `number` | `number` | 否 |
| `TINYINT`、`SMALLINT`、`MEDIUMINT`、`BIGINT` | `number` | `number` | 否 |
| `REAL`、`DOUBLE`、`FLOAT` | `number` | `number` | 仅 `REAL` |
| `NUMERIC`、`DECIMAL` | `number` | `number` | 否 |
| `BOOLEAN` | `number` | `number \| boolean` | 否 |
| `TEXT`、`CLOB` | `string` | `string` | 仅 `TEXT` |
| `CHAR`、`VARCHAR`、`NCHAR`、`NVARCHAR` | `string` | `string` | 否 |
| `DATE`、`DATETIME`、`TIMESTAMP` | `string` | `string` | 否 |
| `BLOB` | `Uint8Array` | `Uint8Array` | 是 |
| `ANY` | `string` | `string` | 是 |
| 其它安全名称（例如 `UNSIGNED BIG INT`、`LONGTEXT`） | `string` | `string` | 否 |

非标准名称合法（SQLite 按类型亲和性处理），但会触发 `SQLO_SCHEMA_WARNING`；由于不在映射集合内，TypeScript 侧按 `string` 处理。`ANY` 在 `STRICT` 表中可用；在非 `STRICT` 表中它同样不在映射集合内，因此会告警并按 `string` 处理。

</details>

#### 可空性与插入必填规则

<details>
<summary>哪些字段允许为空或省略</summary>

| 字段形态 | 行类型 | 插入时是否必填 |
|---|---|---|
| `autoIncrement: true` | 非空 | 否 |
| `primaryKey: true`、`type: 'INTEGER'`、rowid 表 | 非空 | 否——SQLite 会分配下一个 rowid |
| `primaryKey: true`、其它类型、rowid 表 | 非空 | 是 |
| `primaryKey: true`、`WITHOUT ROWID` 表 | 非空 | 是——这类表没有 rowid 别名 |
| `notNull: true` | 非空 | 是，除非该列带 `default` |
| `notNull: false` | `T \| null` | 否；可显式传 `null` |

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

type Post = RowOf<typeof postsSchema>;        // { id: number; userId: number; title: string; body: string | null; status: string; createdAt: string }
type NewPost = InsertOf<typeof postsSchema>;  // id 与 createdAt 可选
type PostPatch = PatchOf<typeof postsSchema>;
```

</details>

#### 通过 JSON 定义表结构

<details>
<summary>从文件加载表定义</summary>

`check`、`checks` 与部分索引的 `where` 也接受普通 SQL 字符串，因此整份表定义可以放在 JSON 文件里，用 `loadTableDefSync` 加载。JSON 无法表达带绑定参数的片段，因此其中的约束必须是字符串表达式。

</details>

#### 共享基础字段

<details>
<summary>跨表复用字段</summary>

`baseColumns`（用于 `Sqlo`、`AsyncSqlo` 和 `MultiSqlo.options`）在连接级别声明一次字段。它们会在校验与 DDL 生成之前合并进每个 `define()` schema，同名时 schema 自己的字段优先，并且和普通字段一样参与 `RowOf` / `InsertOf` / `PatchOf`。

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
users.sync(); // 创建 id、created_at、name
const row = users.insert({ name: 'alice' }); // { id: number; created_at: string; name: string }
```

</details>

#### 复合主键与 `WITHOUT ROWID`

<details>
<summary>声明多列联合主键</summary>

多于一个 `primaryKey` 字段会生成表级 `PRIMARY KEY (a, b)`；若在每个字段上都写 `PRIMARY KEY`，SQLite 会直接拒绝。`WITHOUT ROWID` 表受支持，要求存在主键，且通常是复合主键。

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

`findById()` 只接受单个值，在复合主键表上会抛错，而不是只匹配第一个键列。`AUTOINCREMENT` 在 `WITHOUT ROWID` 表中于 `define()` 阶段即被拒绝，因为它依赖 rowid。

</details>

#### 注释仅供文档参考

<details>
<summary>表结构注释的作用范围</summary>

| 位置 | 效果 |
|---|---|
| `TableDef.comment` | 保留在 schema 对象中；不出现在 DDL；被 `schemaDiff` 忽略；`reflectTableSchema` 不返回；`loadTableDefSync` 原样保留。 |
| `ColumnDef.comment` | 规则同上。SQLite 没有列注释语法，因此不存在经过数据库的往返。 |

</details>

#### 外键默认开启

<details>
<summary>引用约束对关联表的影响</summary>

`enableForeignKeyConstraints` 默认为 `true`，因此声明的 `ON DELETE` / `ON UPDATE` 会生效。在关闭外键约束的连接上声明 `references`，会在 `define()` 时触发一次 `SQLO_FOREIGN_KEYS_DISABLED` 警告，因为这些动作会静默失效。

</details>

</details>

### `db.syncAll() => void`

<details>
<summary>为已注册的模型创建缺失对象</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| — | — | — | — | 无参数。 |

**返回** `void` —— 按定义顺序对本连接上的每个模型调用 `sync()`。
**抛出** —— 与 `model.sync()` 相同的 DDL 错误。

```ts
db.syncAll();
```

</details>

### `db.exec(sql) => void`

<details>
<summary>执行不带绑定参数的 SQL</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `sql` | `string` | 是 | — | 一条或多条 SQL 语句。不做参数绑定。 |

**返回** `void`。当文本匹配可能改动 schema 的语句（`CREATE`/`ALTER`/`DROP` 表、索引、视图、触发器、虚拟表；`VACUUM`、`ATTACH`、`DETACH`）时，清空预编译语句缓存。
**抛出** —— `Error('Database is closed.')` / `Error('Database connection is not open.')`；SQL 非法时抛 `node:sqlite` 错误。

```ts
db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
```

</details>

### `db.all(sql, ...params) => Row[]`

<details>
<summary>读取全部匹配行</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `sql` | `string` | 是 | — | 带 `?` 占位符的语句。 |
| `...params` | `unknown[]` | 否 | `[]` | 绑定值；`boolean` 会转成 `1`/`0`。 |

**返回** `Row[]` —— 全部行，每行都从 `node:sqlite` 的无原型对象规范化为普通对象。
**抛出** —— 连接已关闭错误；`node:sqlite` 的绑定与 SQL 错误。

```ts
const rows = db.all('SELECT * FROM t WHERE id > ?', 10);
```

</details>

### `db.get(sql, ...params) => Row | undefined`

<details>
<summary>读取单行或返回 undefined</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `sql` | `string` | 是 | — | 带 `?` 占位符的语句。 |
| `...params` | `unknown[]` | 否 | `[]` | 绑定值。 |

**返回** `Row | undefined` —— 第一行；结果集为空时返回 `undefined`。
**抛出** —— 同 `db.all()`。

```ts
const one = db.get('SELECT * FROM t WHERE id = ?', 1);
```

</details>

### `db.run(sql, ...params) => { changes, lastInsertRowid }`

<details>
<summary>写入数据并获取影响行数</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `sql` | `string` | 是 | — | 带 `?` 占位符的语句。 |
| `...params` | `unknown[]` | 否 | `[]` | 绑定值。 |

**返回** `{ changes: number | bigint; lastInsertRowid: number | bigint }` —— 来自 `node:sqlite`；开启 `readBigInts` 时为 `bigint`。对可能改动 schema 的 SQL 会清空语句缓存。
**抛出** —— 连接已关闭错误；`node:sqlite` 的约束与 SQL 错误。

```ts
const info = db.run('INSERT INTO t (name) VALUES (?)', 'alice');
console.log(info.changes, info.lastInsertRowid);
```

</details>

### `db.prepare(sql) => { all, get, run }`

<details>
<summary>复用参数化语句</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `sql` | `string` | 是 | — | 预编译一次并走缓存的语句。 |

**返回** 一个执行器对象，其 `all(...params)`、`get(...params)`、`run(...params)` 与 `db.all` / `db.get` / `db.run` 行为一致。这就是 `Model` 与 `QueryBuilder` 使用的 `Executor` 接口。
**抛出** —— 连接已关闭错误；预编译阶段的 `node:sqlite` SQL 错误。

```ts
const stmt = db.prepare('SELECT * FROM t WHERE name = ?');
const alice = stmt.get('alice');
```

</details>

### `db.transaction(fn, options?) => T`

<details>
<summary>提交、回滚与重试</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `fn` | `() => T` | 是 | — | 同步回调。若返回 thenable，会以 `TypeError` 拒绝。 |
| `options.retry` | `number` | 否 | `0` | 数据库繁忙时整段事务（从新的 `BEGIN` 开始）自动重跑的次数。 |

**返回** `T` —— `fn` 的返回值。顶层使用 `BEGIN` / `COMMIT`；嵌套调用使用 `SAVEPOINT "sqlo_sp_<depth>"` / `RELEASE`。
**抛出** —— `fn` 返回 thenable 时抛 `TypeError('Sqlo.transaction() received an async callback (returned a Promise). … use AsyncSqlo.transaction() instead.')`；`fn` 抛错时先 `ROLLBACK` 再抛出原错误；提交失败时先尝试 `ROLLBACK` 再抛出 `COMMIT`/`RELEASE` 的错误；连接已关闭错误。

```ts
db.transaction(() => {
  db.run('INSERT INTO t (name) VALUES (?)', 'a');
  db.run('INSERT INTO t (name) VALUES (?)', 'b');
}, { retry: 5 });
```

重试规则：退避为 `50 * 2 ** (attempt - 1)` 毫秒（`50`、`100`、`200`……），通过 `Atomics.wait` 实现，因此会阻塞线程。只有 SQLITE_BUSY 会被重试，且只对顶层事务生效——嵌套的 SAVEPOINT 事务属于外层事务，永不重试。`retry: n` 表示首次失败后最多再跑 `n` 次。

</details>

### `db.migrate(migrations, options?) => MigrationDef[]`

<details>
<summary>显式应用待执行迁移</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `migrations` | `MigrationDef[]` | 是 | — | 有序定义：`{ name: string; up: string \| (db: { exec(sql: string): void }) => void; down?: … }`。名称必须非空且在同一次调用内唯一。 |
| `options.schema` | `string` | 否 | `'main'` | 使用哪个附加库的 `_sqlo_migrations` 表与迁移历史。 |

**返回** `MigrationDef[]` —— 本次调用实际应用的迁移，按顺序；已应用的（包括本调用等待写锁期间由其它进程应用的）不会出现在结果中。
**抛出** —— `Error('Every migration must have a non-empty name.')`；`Error('Duplicate migration name: "<name>".')`；`Error('Migration "<name>" changed after it was applied (checksum mismatch). …')`；`Error('Migration "<name>" failed (transaction rolled back).')` 或 `(rolled back to savepoint)`，原始错误在 `cause` 中（异步 `up()` 的 `TypeError` 就出现在这里）。

```ts
import { loadMigrationsSync } from '@chaeco/sqlo';

const applied = db.migrate(loadMigrationsSync('./migrations'));
const status = db.migrationStatus(loadMigrationsSync('./migrations'));
// [{ name: '001_create_users', appliedAt: '2026-12-11T12:00:00.000Z' }]
```

#### 迁移规则

<details>
<summary>执行顺序、校验和与历史记录</summary>

| 规则 | 说明 |
|---|---|
| 版本表 | `_sqlo_migrations`，字段为 `name TEXT PRIMARY KEY NOT NULL`、`applied_at TEXT NOT NULL`、`checksum TEXT`，创建在目标 schema 中（附加库为 `"audit"."_sqlo_migrations"`）。缺少 `checksum` 的旧表会通过 `ALTER TABLE ... ADD COLUMN` 补齐；并发产生的 duplicate-column 错误会被忽略。 |
| 每个迁移一个事务 | 每个待执行迁移在 `BEGIN IMMEDIATE` 中运行，因此两个进程竞争迁移时会在写锁上串行化。已应用集合会在事务内重新读取，以关闭竞态窗口。失败只回滚该迁移，之前的迁移保持已应用。 |
| 校验和 | `sha256(name \0 up \0 down)`。已应用迁移的内容变化会在执行任何语句之前被拒绝。校验和机制之前写入的行会在下一次 `migrate()` 时回填一次。 |
| 只有 up | `down` 永不执行；它只是给你自己的工具链用的元数据。 |
| SQL 文件 | `.sql` 文件变成 `{ name: <去掉扩展名的文件名>, up: <文件内容> }`。 |
| JS 文件 | `.js` / `.cjs` 可以默认导出单个 `MigrationDef` 或它的数组（`.mjs` 通过异步加载器）。 |
| 读取状态 | `migrationStatus()` 是只读的：它不会创建版本表。 |

</details>

#### 附加库的迁移

<details>
<summary>为指定附加库应用迁移</summary>

```ts
db.attach('./data/audit.db', 'audit');

db.migrate([
  { name: '001_events', up: 'CREATE TABLE audit.events (id INTEGER PRIMARY KEY, msg TEXT NOT NULL)' },
  { name: '002_index', up: 'CREATE INDEX audit.idx_events_msg ON events (msg)' },
], { schema: 'audit' });

db.migrationStatus(auditMigrations, { schema: 'audit' });
```

跨 schema 的 DDL 把 schema 前缀加在索引名上，而不是表名：`CREATE INDEX audit.idx ON events (msg)`（SQLite 不接受 `ON audit.events`）。

</details>

</details>

### `db.migrationStatus(migrations, options?) => MigrationStatus[]`

<details>
<summary>查询待执行与已执行记录</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `migrations` | `MigrationDef[]` | 是 | — | 需要报告的定义；只用到 `name`。 |
| `options.schema` | `string` | 否 | `'main'` | 要检查的附加库。 |

**返回** `MigrationStatus[]` —— 按输入顺序的 `{ name: string; appliedAt: string | null }`；未记录时 `appliedAt` 为 `null`。
**抛出** —— 连接已关闭错误；schema 未知时抛 `node:sqlite` 错误。

```ts
const status = db.migrationStatus([{ name: '001_init', up: 'SELECT 1' }]);
```

</details>

### `db.attach(path, name) => void`

<details>
<summary>在当前连接上附加数据库</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `path` | `string` | 是 | — | 要附加的数据库文件路径。始终以绑定参数传入。 |
| `name` | `string` | 是 | — | schema 名（`"audit"`），在 `schema.table` 中作为前缀。不得包含点号；会作为标识符校验并加引号。 |

**返回** `void`。`attach()` 会清空预编译语句缓存，因为 schema 名可能被复用。
**抛出** —— `Error('Invalid database name: "<name>". ATTACH requires a plain name without dots.')`；文件缺失时抛 `node:sqlite` 错误。

```ts
db.attach('./data/audit.db', 'audit');
const logs = db.define({
  name: 'audit.logs',
  columns: { id: { type: 'INTEGER', primaryKey: true }, msg: { type: 'TEXT', notNull: true } },
});
logs.sync();
logs.insert({ msg: 'user created' });
db.detach('audit'); // 见下一节
```

</details>

### `db.detach(name) => void`

<details>
<summary>解除数据库关联</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `name` | `string` | 是 | — | 要分离的 schema 名（`"audit"`）。不得包含点号。 |

**返回** `void`。`detach()` 会清空预编译语句缓存，因为 schema 名可能被复用。

</details>

### `db.databaseList() => Array<{ name, file }>`

<details>
<summary>列出库名和文件位置</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| — | — | — | — | 无参数。 |

**返回** `Array<{ name: string; file: string }>` —— 来自 `PRAGMA database_list`，已规范化为普通对象。第一项始终是 `main`；内存数据库的 `file` 为空字符串。
**抛出** —— 连接已关闭错误。

```ts
db.databaseList(); // [{ name: 'main', file: '' }]
```

</details>

### `db.tableExists(name) => boolean`

<details>
<summary>判断指定表是否存在</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `name` | `string` | 是 | — | `"table"` 或 `"schema.table"`。 |

**返回** `boolean` —— 是否存在该表，查询自 `sqlite_master`。只关心存在性时比 `reflectTableSchema()` 更轻。
**抛出** —— 出现两个以上点号时抛 `Error('Invalid table name "<name>": expected "table" or "schema.table".')`；连接已关闭错误。

```ts
db.tableExists('users');      // true
db.tableExists('audit.logs'); // 未附加该 schema 时为 false
```

</details>

### `db.backup(target) => void`

<details>
<summary>将数据库快照写入文件</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `target` | `string` | 是 | — | 要生成的快照文件路径。以绑定参数传入。 |

**返回** `void` —— 执行 SQLite 的 `VACUUM INTO`，在数据库使用中也能取得一致快照，也能把内存数据库落盘。
**抛出** —— `Error('backup() cannot run inside a transaction — SQLite cannot VACUUM inside a transaction.')`；目标已存在或无法写入时抛 `node:sqlite` 错误。

```ts
db.backup('/backups/app-2026-12-11.db');
```

</details>

### `Model`

<details>
<summary>单表的类型化读写接口</summary>

由 `db.define()` 返回；同时对外导出，便于配合自定义 `Executor` 直接使用。成员如下：

| 成员 | 签名 | 行为 |
|---|---|---|
| `model.table` | `string` | schema 中的表名，包含可能的 `schema.` 前缀。 |
| `model.sync()` | `() => void` | 先执行 `tableDDL()`，再执行每条 `indexDDLs()`。幂等（`IF NOT EXISTS`）。 |
| `model.insert(data)` | `(data: Insert) => Row` | 校验字段名、插入，然后把该行读回。 |
| `model.insertMany(rows, options?)` | `(rows: Insert[], options?: { chunkSize?: number }) => Row[]` | 批量插入，见下。 |
| `model.findById(id)` | `(id: number \| bigint \| string) => Row \| undefined` | 仅支持单列主键。 |
| `model.findOne(where)` | `(where: WhereExpr \| SqlFragment) => Row \| undefined` | `LIMIT 1` 查询。 |
| `model.findAll(where?)` | `(where?: WhereExpr \| SqlFragment) => Row[]` | 所有匹配行。 |
| `model.all()` | `() => Row[]` | `findAll()` 的别名。 |
| `model.update(patch, where)` | `(patch: Patch, where: WhereExpr \| SqlFragment) => number` | 返回受影响行数。 |
| `model.delete(where)` | `(where: WhereExpr \| SqlFragment) => number` | 返回删除行数。 |
| `model.deleteAll()` | `() => number` | 清空表；无需 `WHERE`。 |
| `model.count(where?)` | `(where?: WhereExpr \| SqlFragment) => number` | 构造 `COUNT(*)` 查询。 |
| `model.exists(where)` | `(where: WhereExpr \| SqlFragment) => boolean` | `SELECT 1 … LIMIT 1`。 |
| `model.query()` | `() => QueryBuilder<Row>` | 该表的新查询构造器。 |

细节与抛出：

- `insert()` 生成 `INSERT INTO "<table>" (<cols>) VALUES (?, …)`，跳过值为 `undefined` 的键；没有可用键时生成 `INSERT INTO "<table>" DEFAULT VALUES`。随后用第二条语句把行读回：rowid 表用 `WHERE rowid = ?`（`lastInsertRowid`），`WITHOUT ROWID` 表用 `WHERE <pk1> = ? AND <pk2> = ?`。**抛出** `Error('Unknown column "<key>" on table "<table>". Valid columns: …')`；`Error('Cannot resolve row after insert on WITHOUT ROWID table "<table>": primary key column "<pk>" was not provided in insert data.')`。
- `insertMany()` 在执行器支持事务时（`Sqlo` 支持）把整批包进 `db.transaction()`，默认全成功或全不保留。传 `chunkSize` 时每块各自成事务（除非已有外层事务）——后面的块失败时，前面已提交的块保留。**抛出** `Error('insertMany: chunkSize must be a positive integer, got <value>.')`；空数组返回 `[]`。
- `findById()` **抛出** `Error('Table "<table>" has no primary key column defined. Use findOne() instead.')` 与 `Error('Table "<table>" has a composite primary key (<cols>). Use findOne({ ... }) with all key columns instead.')`。
- `update()` 在条件编译为空子句时**抛出** `Error('update() requires a WHERE condition. Use db.exec() for bulk updates.')`；patch 全为 `undefined` 时返回 `0`。
- `delete()` 在条件为空时**抛出** `Error('delete() requires a WHERE condition. Use db.exec() for bulk deletes.')`。

```ts
const u = users.insert({ name: 'bob', email: 'b@x.io', age: null });
users.findById(u.id);                    // Row | undefined
users.findOne({ email: 'b@x.io' });      // Row | undefined
users.findAll({ age: { gte: 18 } });     // Row[]
users.count({ age: { gte: 18 } });       // number
users.exists({ name: 'bob' });           // boolean
users.update({ age: 31, email: undefined }, { id: u.id }); // 1 —— email 不变
users.delete({ id: u.id });              // 1
users.deleteAll();                       // 删除的行数
```

#### `update()` / `delete()` 的迁移安全

<details>
<summary>哪些条件会阻止写入</summary>

`update()` 与 `delete()` 在没有可用 `WHERE` 子句时拒绝执行，因此写错的条件既不会覆盖也不会清空整张表。有意为之的批量语句请走 `db.exec()`。无法安全绑定的条件同样会抛错，而不是退化成匹配全部：

| 条件 | 结果 |
|---|---|
| `{}` | 无子句；`update()` / `delete()` 抛错。 |
| `{ col: {} }` | `Error('Empty WHERE condition for column …')` |
| `{ col: { eq: undefined } }` | 同样报错——`undefined` 操作符会被跳过，最终没有任何有效操作符的对象会被拒绝。 |
| `{ col: new Date() }`、`Map`、`Set`、类实例 | `Error('Invalid WHERE value for column … expected a scalar, an array, a binary value, or an operator object, got …')` |

```ts
db.exec("UPDATE users SET age = 0 WHERE email LIKE '%@example.com'"); // 显式批量更新
```

</details>

</details>

### `QueryBuilder`

<details>
<summary>构造 SELECT 并执行查询</summary>

由 `model.query()` 获得；同时对外导出，便于配合自定义 `Executor` 使用。链式调用是同步的，终端方法才会执行。

| 方法 | 签名 | 生成的 SQL |
|---|---|---|
| `select` | `(...cols: (string \| SqlFragment)[]) => this` | `SELECT <cols>`；字符串作为标识符加引号，片段原样插入（别名、聚合）。不带参数调用时重置为 `SELECT *`。 |
| `distinct` | `() => this` | `SELECT DISTINCT`。 |
| `join` | `(table, on: SqlFragment) => this` | `JOIN "<table>" ON <fragment>`。 |
| `leftJoin` | `(table, on: SqlFragment) => this` | `LEFT JOIN`。 |
| `rightJoin` | `(table, on: SqlFragment) => this` | `RIGHT JOIN`。 |
| `fullJoin` | `(table, on: SqlFragment) => this` | `FULL JOIN`。需要 SQLite ≥ 3.39；`db.version` 可查看内置版本。 |
| `where` | `(cond: WhereExpr \| SqlFragment) => this` | AND 组合的条件组。 |
| `orWhere` | `(cond: WhereExpr \| SqlFragment) => this` | OR 组合的条件组。 |
| `raw` | `(fragment: SqlFragment \| string) => this` | 由原始 SQL 生成 AND 条件，不做绑定。 |
| `groupBy` | `(...cols: (string \| SqlFragment)[]) => this` | `GROUP BY`。 |
| `having` | `(cond: WhereExpr \| SqlFragment) => this` | `HAVING`（AND 组合）。 |
| `orderBy` | `(col: string \| SqlFragment, dir: OrderDir = 'ASC') => this` | `ORDER BY <col> ASC\|DESC`。 |
| `limit` | `(n: number) => this` | `LIMIT ?`；`n >= -1`。 |
| `offset` | `(n: number) => this` | `OFFSET ?`；`n >= 0`。 |
| `buildWhere` | `() => { clause, params }` | 仅 `WHERE …` 片段，供 `Model#update` / `Model#delete` 组合语句。 |
| `toSql` | `() => { sql, params }` | 完整语句及其绑定值。 |
| `buildFirstSql` | `() => { sql, params }` | 构造器的 `LIMIT 1` 副本；纯函数。 |
| `buildCountSql` | `() => { sql, params }` | 构造器的 `COUNT(*)` 形式；纯函数。 |
| `buildPluckSql` | `(col) => { sql, params }` | 构造器的单列投影；纯函数。 |
| `all` | `() => Row[]` | 执行并返回全部行。 |
| `first` | `() => Row \| undefined` | 执行 `LIMIT 1` 副本；原构造器仍可复用。 |
| `count` | `() => number` | 执行计数查询；始终返回 `number`。 |
| `pluck` | `(col) => Row[C][]` | 执行单列投影。 |

**抛出** —— `Error('Invalid orderBy direction: "<dir>". Expected "ASC" or "DESC".')`；`Error('Invalid limit: <n>. Expected an integer >= -1.')`；`Error('Invalid offset: <n>. Expected an integer >= 0.')`；下文列出的操作符错误。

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

#### WHERE 表达式

<details>
<summary>筛选运算符与逻辑组合</summary>

条件既可以是 `sql` 片段，也可以是「列名 → 值」的对象。列名会作为标识符加引号，所有值都会绑定。同一对象内的多个条目用 AND 连接；`orWhere()` 开启一个新的 OR 条件组。条件组按从左到右的顺序合并，当操作符发生变化时，已累积的复合子句会被加括号，使生成的 SQL 与链式调用顺序一致。

| 操作符 | 生成的 SQL | 示例 | 边界情况 |
|---|---|---|---|
| 标量值 | `"col" = ?` | `{ age: 30 }` | 值为 `undefined` 的条目不参与。 |
| `null` | `"col" IS NULL` | `{ deletedAt: null }` | — |
| 数组 | `"col" IN (?, …)` | `{ id: [1, 2, 3] }` | 空数组编译为 `0`（不匹配任何行）。 |
| `Uint8Array` | `"col" = ?` | `{ blob: bytes }` | 作为标量处理，不会被当成操作符对象。 |
| `eq` | `"col" = ?` | `{ age: { eq: 30 } }` | — |
| `ne` | `"col" <> ?` | `{ age: { ne: 30 } }` | — |
| `gt` | `"col" > ?` | `{ age: { gt: 18 } }` | — |
| `gte` | `"col" >= ?` | `{ age: { gte: 18 } }` | — |
| `lt` | `"col" < ?` | `{ age: { lt: 65 } }` | — |
| `lte` | `"col" <= ?` | `{ age: { lte: 65 } }` | — |
| `like` | `"col" LIKE ?` | `{ name: { like: 'a%' } }` | — |
| `notLike` | `"col" NOT LIKE ?` | `{ email: { notLike: '%@spam.io' } }` | — |
| `glob` | `"col" GLOB ?` | `{ name: { glob: 'a*' } }` | 区分大小写，`*`/`?` 通配。 |
| `notGlob` | `"col" NOT GLOB ?` | `{ name: { notGlob: 'a*' } }` | — |
| `in` | `"col" IN (?, …)` | `{ id: { in: [1, 2] } }` | 空数组编译为 `0`；非数组抛错。 |
| `notIn` | `"col" NOT IN (?, …)` | `{ id: { notIn: [1, 2] } }` | 空数组编译为 `1`（匹配所有行）；非数组抛错。 |
| `between` | `"col" BETWEEN ? AND ?` | `{ age: { between: [18, 30] } }` | 必须恰好两个元素。 |
| `is` | `"col" IS ?` | `{ age: { is: null } }` | 绑定该值。 |
| `isNot` | `"col" IS NOT ?` | `{ age: { isNot: null } }` | 绑定该值。 |
| `isNull` | `"col" IS NULL` / `"col" IS NOT NULL` | `{ age: { isNull: true } }` | `false` 生成 `IS NOT NULL`。 |
| `notNull` | `"col" IS NOT NULL` / `"col" IS NULL` | `{ age: { notNull: true } }` | `false` 生成 `IS NULL`。 |

同一列上的多个操作符按对象顺序用 AND 连接：`{ age: { gte: 18, lt: 65 } }` → `"age" >= ? AND "age" < ?`。

| 非法条件 | 错误消息 |
|---|---|
| 未知操作符名 | `Unknown where operator: "<op>"` |
| 没有任何有效操作符的对象 | `Empty WHERE condition for column "<col>": an operator object must set at least one operator (…)` |
| 非普通对象值 | `Invalid WHERE value for column "<col>": expected a scalar, an array, a binary value, or an operator object, got <described>. Wrap raw SQL expressions in a sql fragment instead.` |
| `in` / `notIn` / `between` 传入非数组 | `Where operator "<op>" requires an array, got <type>.` |
| `between` 元素个数不对 | `Where operator "between" requires a [min, max] tuple with exactly 2 elements, got <n>.` |

传给 `where()` / `orWhere()` 的 `sql` 片段在包含顶层 `AND` / `OR` 时会被加括号，使其自身的优先级不会泄漏到外层条件；只有单个谓词的片段保持原样。

```ts
users.query().where({ age: { gte: 18, lt: 65 } });
// SELECT * FROM "users" WHERE "age" >= ? AND "age" < ?

users.query().where({ age: 1 }).orWhere({ name: 'x' }).where({ id: 9 });
// SELECT * FROM "users" WHERE ("age" = ? OR "name" = ?) AND "id" = ?

users.query().where(sql`age = 1 OR age = 2`).where({ name: 'x' });
// SELECT * FROM "users" WHERE (age = 1 OR age = 2) AND "name" = ?
```

</details>

#### 联表查询

<details>
<summary>合并多张表的记录</summary>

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

`ON` 子句始终是片段：标识符保持原样，插值出的值变成绑定参数。`rightJoin` 与 `fullJoin` 需要支持 `RIGHT` / `FULL OUTER JOIN` 的 SQLite 构建（3.39 及以上）。

</details>

#### 聚合、分页与投影

<details>
<summary>分组、选列与限制结果行数</summary>

```ts
users.query().count();                                    // number
posts.query().where({ userId: 1 }).pluck('title');        // string[]
users.query().groupBy('age').having({ age: { gte: 30 } }).all();
users.query().orderBy('age', 'DESC').limit(10).offset(20).all();
users.query().distinct().select('age').all();
users.query().offset(20).all();                           // LIMIT -1 OFFSET ?

users.query().select(sql`COUNT(*) AS "n"`, sql`status`).groupBy(sql`status`).all();
```

| 构造器状态 | `count()` 的编译结果 |
|---|---|
| 只有普通条件 | `SELECT COUNT(*) AS "c" FROM "<table>" WHERE …` |
| `distinct()` 且恰好一个普通投影列 | `SELECT COUNT(DISTINCT "<col>") AS "c" FROM "<table>" WHERE …` |
| 存在 join、`groupBy`、`having`、`limit`、`offset`，或 `distinct()` 配合多列 / 片段投影 | `SELECT COUNT(*) AS "c" FROM (<完整查询>)` |

因此 `count()` 统计的是同一个构造器实际会返回的行数，包含 `limit()` / `offset()`。`pluck()` 与 `first()` 在构造器的副本上执行，原构造器可以继续复用。

</details>

</details>

### `MultiSqlo`

<details>
<summary>按租户管理独立连接</summary>

每个租户一个 SQLite 文件和一个 `Sqlo` 连接。

| 选项 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `dir` | `string` | 是 | — | 存放每用户数据库文件的目录；不存在时递归创建。 |
| `migrations` | `MigrationDef[]` | 否 | `[]` | 首次访问时应用的基础迁移，并在每次首次访问时重新检查，因此被崩溃中断的数据库会自愈（已应用的迁移由版本表跳过）。 |
| `options` | `SqloOptions` | 否 | `{}` | 透传给每个租户连接。`path` 与 `open` 总会被覆盖。 |
| `fileName` | `(userId: string) => string` | 否 | `` `${userId}.db` `` | 不带扩展名的文件名。不得包含 `/`、`\`、`:`、NUL，也不得等于 `..` 或 `.`。 |
| `maxOpen` | `number` | 否 | `100` | 同时打开的租户连接上限；`Infinity` 表示不淘汰。必须为正整数或 `Infinity`。 |

**返回** `MultiSqlo`。成员如下：

| 成员 | 签名 | 行为 |
|---|---|---|
| `pool.for(userId)` | `(userId: string) => Sqlo` | 返回缓存的连接，或打开文件、执行基础迁移后缓存；并把该项标记为最近使用。 |
| `pool.has(userId)` | `(userId: string) => boolean` | 当前是否缓存了该连接。 |
| `pool.close(userId)` | `(userId: string) => void` | 关闭并移除单个租户连接。 |
| `pool.closeAll()` | `() => void` | 关闭所有缓存连接；关闭失败的保留在缓存中，并重新抛出第一个错误。 |
| `pool.size` | `number`（getter） | 当前缓存的连接数。 |

**抛出** —— `Error('Invalid userId: "<id>". Must match /^[A-Za-z0-9][A-Za-z0-9._-]*$/ to be used as a file name.')`；`Error('fileName() for "<id>" must be a plain file name, got "<name>".')`；`Error('fileName() maps both "<a>" and "<b>" to "<file>" — each tenant must have its own database file.')`；`Error('Invalid maxOpen: <n>. Expected a positive integer or Infinity.')`；基础迁移的错误（新开的连接会在错误传播前关闭）。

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

pool.for('bob');    // 独立文件，看不到 alice 的行
pool.close('alice');
pool.closeAll();
```

达到 `maxOpen` 时，最久未使用的连接会在新连接打开前被关闭。你仍持有的、已被淘汰的连接在下一次使用时抛错；重新调用 `pool.for(userId)` 即可。

</details>

### `AsyncSqlo`

<details>
<summary>将数据库操作交给工作线程</summary>

Worker 线程封装：类型与 SQL 构造留在主线程，执行交给持有 `DatabaseSync` 连接的工作线程。每个终端调用都是一次 RPC。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `path` | `string` | 是 | — | 数据库文件路径或 `':memory:'`，在 worker 内打开。 |
| `options` | `AsyncSqloOptions` | 否 | `{}` | `readBigInts`、`enableForeignKeyConstraints`、`enableDoubleQuotedStringLiterals`、`allowExtension`、`busyTimeout`（默认 `5000`）、`statementCache`（默认 `128`）、`journalMode`（仅在设置时应用）、`onLog`、`logLevel`（默认 `'warn'`）、`baseColumns`。`baseColumns`、`onLog` 与 `logLevel` 留在主线程。 |

**返回** `AsyncSqlo` —— 与 `Sqlo` 相同的接口，但成员返回 `Promise`：

| 成员 | 签名 | 说明 |
|---|---|---|
| `exec` | `(sql: string) => Promise<void>` | — |
| `all` | `<T>(sql: string, ...params) => Promise<T[]>` | — |
| `get` | `<T>(sql: string, ...params) => Promise<T \| undefined>` | — |
| `run` | `(sql: string, ...params) => Promise<{ changes, lastInsertRowid }>` | 值可能是 `bigint`。 |
| `define` | `(schema: TableDef) => AsyncModel` | 同步方法：校验与类型推导在主线程完成。 |
| `syncAll` | `() => Promise<void>` | 逐个等待模型的 `sync()`。 |
| `transaction` | `(fn: (tx: AsyncTransaction) => Promise<T>, options?: { retry?: number }) => Promise<T>` | 见下文。 |
| `migrate` | `(migrations, options?) => Promise<MigrationDef[]>` | 规则与同步版一致。 |
| `migrationStatus` | `(migrations, options?) => Promise<MigrationStatus[]>` | 只读。 |
| `attach` / `detach` | `(path, name) => Promise<void>` / `(name) => Promise<void>` | 校验规则与同步方法一致。 |
| `databaseList` | `() => Promise<Array<{ name, file }>>` | — |
| `tableExists` | `(name: string) => Promise<boolean>` | — |
| `version` | `() => Promise<string>` | 是方法，不是 getter。 |
| `backup` | `(target: string) => Promise<void>` | 在事务回调内**抛出**。 |
| `close` | `() => Promise<void>` | 等待已入队的工作后关闭 Worker。重复调用返回同一个完成 Promise，不再接受新发起的外部工作。**禁止**在事务回调内调用。 |
| `isOpen` | `boolean`（getter） | `close()`、`terminate()` 之后，或 worker 已死亡时为 `false`。 |
| `terminate` | `() => void` | 立即终止 worker；进行中与后续操作全部拒绝。 |

与同步类的差异：没有 `raw()`、`open()`、`prepare()`、`clearStatementCache()`、`statementCacheSize`——这些属于 worker。worker 退出或报错后，后续每次调用都会拒绝，而不是挂起。

**抛出** —— 构造函数重新抛出 `Error('Invalid journalMode: …')`、`Error('Invalid busyTimeout: …')`、`Error('Invalid statementCache: …')`；操作错误在主线程重建为带原始 `name`、`stack`、`errcode`、`errstr` 的 `Error`，因此 `isBusyError` / `isConstraintError` 依然可用。

```ts
import { AsyncSqlo } from '@chaeco/sqlo';

const db = new AsyncSqlo('./app.db', { journalMode: 'WAL' });
await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
await db.run('INSERT INTO t (id, name) VALUES (?, ?)', 1, 'alice');
const rows = await db.all('SELECT * FROM t');
await db.close();
```

#### 异步事务

<details>
<summary>用同一个事务句柄执行多项操作</summary>

```ts
const users = db.define({
  name: 'users',
  columns: { id: { type: 'INTEGER', primaryKey: true, autoIncrement: true }, email: { type: 'TEXT', notNull: true } },
});
await db.syncAll();

await db.transaction(async (tx) => {
  const u = tx.model(users);            // 绑定到本事务的副本
  await u.insert({ email: 'c@example.com' });
  await tx.run('INSERT INTO audit (msg) VALUES (?)', 'user created');
}, { retry: 5 });
```

| 行为 | 说明 |
|---|---|
| 事务句柄 | 回调收到 `AsyncTransaction`：`exec`、`all`、`get`、`run`、`transaction`、`model`。句柄与 `tx.model()` 绑定的模型在所属回调结束后失效。 |
| 连接语义 | 在回调内 await 的 `db` 级操作使用其所属的事务作用域。回调结束后，从其作用域派生的延迟操作会被拒绝。 |
| 并发 | 共享该连接的其它流程会排在 FIFO 队列上直到事务结束，因此两个请求不会互相提交或回滚对方的数据。 |
| 嵌套 | `tx.transaction(async (inner) => …)` 在 worker 中编译为 `SAVEPOINT` / `RELEASE`，与外层事务同命运。 |
| 重试 | `retry` 会整段重跑事务，使用真正的 `setTimeout` 退避（`50`、`100`、`200`……毫秒），期间派发通道保持空闲。仅重试 SQLITE_BUSY；嵌套事务永不重试。 |
| 限制 | 在事务回调内调用 `close()` 与 `backup()` 会抛错。没有查询超时或取消：长语句会让它的 Promise 一直挂起。 |

</details>

</details>

### `AsyncModel`

<details>
<summary>异步操作类型化模型</summary>

由 `AsyncSqlo#define()` 返回。方法与 `Model` 一一对应，均返回 `Promise`：

| 成员 | 签名 |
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

校验、SQL 构造与错误消息与 `Model` 完全一致；两层共用同一批辅助函数。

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
<summary>在调用线程组装 SQL，由工作线程执行</summary>

由 `AsyncModel#query()` 返回。链式调用同步执行并在主线程编译 SQL；只有终端调用返回 Promise：

| 成员 | 签名 | 说明 |
|---|---|---|
| `select`、`distinct`、`join`、`leftJoin`、`rightJoin`、`fullJoin`、`where`、`orWhere`、`raw`、`groupBy`、`having`、`orderBy`、`limit`、`offset` | 与 `QueryBuilder` 相同的签名 | 返回 `this` 以便继续链式调用。 |
| `toSql`、`buildWhere`、`buildFirstSql`、`buildCountSql`、`buildPluckSql` | 与 `QueryBuilder` 相同 | 纯函数且同步。 |
| `all()` | `() => Promise<Row[]>` | 一次 RPC。 |
| `first()` | `() => Promise<Row \| undefined>` | 一次 RPC。 |
| `count()` | `() => Promise<number>` | 一次 RPC。 |
| `pluck(col)` | `(col) => Promise<Row[C][]>` | 一次 RPC。 |

```ts
const adults = await users.query().where({ email: { notLike: '%@spam.io' } }).orderBy('email').all();
const total = await users.query().where({ email: { notLike: '%@spam.io' } }).count();
```

</details>

### `sql`

<details>
<summary>使用绑定参数组合语句片段</summary>

标签模板，用于构造 `SqlFragment`：插值成为 `?` 占位符并收集到 `params`。`SqlFragment` 会连同自身文本与参数拼接；`Ident` 会被加引号；其它值被绑定。片段是冻结对象。

**返回** `SqlFragment` —— `{ text, params }`，冻结。
**抛出** —— 作为普通函数调用时抛 `TypeError('sql`...` must be used as a tagged template literal, not a function call.')`。

```ts
import { sql, raw, quoteIdent, quoteTable, isFragment } from '@chaeco/sqlo';

const email = 'a@x.io';
const frag = sql`SELECT * FROM users WHERE email = ${email} AND age > ${18}`;
// { text: 'SELECT * FROM users WHERE email = ? AND age > ?', params: ['a@x.io', 18] }

sql`SELECT ${sql.ident('name')} FROM users`;  // SELECT "name" FROM users
raw('1 = 1');                                // 调用方自己负责的原始 SQL
quoteIdent('users.email');                   // "users"."email"
quoteTable('users as u');                    // "users" AS "u"
isFragment(frag);                            // true
```

`Model` 与 `QueryBuilder` 生成的每条语句都经过这套机制：值始终绑定，从不字符串拼接。

</details>

### `sql.ident(name) => Ident`

<details>
<summary>将插值内容标记为标识符</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `name` | `string` | 是 | — | 要校验并标记为待加引号的标识符。必须匹配 `/^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)*$/`。 |

**返回** `Ident` —— 冻结；插入到 `sql\`...\`` 时会被加引号。
**抛出** —— `Error('Invalid identifier: "<name>". Must match /…/')`。

</details>

### `raw(text, params?) => SqlFragment`

<details>
<summary>提供 SQL 片段和绑定参数</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `text` | `string` | 是 | — | 原始 SQL。不做校验或转义，安全由调用方负责。 |
| `params` | `readonly unknown[]` | 否 | `[]` | 按顺序绑定到 `text` 中 `?` 占位符的值。 |

**返回** `SqlFragment` —— `{ text, params }`，冻结；`isFragment()` 可识别。

</details>

### `quoteIdent(name) => string`

<details>
<summary>引用单个标识符</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `name` | `string` | 是 | — | 要加引号的标识符或点分路径；`/^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)*$/` 之外的输入会被拒绝。 |

**返回** `string` —— 按 `.` 拆分后逐段加双引号（`a.b` → `"a"."b"`）。
**抛出** —— 出现其它字符时抛 `Error('Invalid SQL identifier: "<name>". …')`。

</details>

### `quoteTable(ref) => string`

<details>
<summary>引用可带库名前缀的表名</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `ref` | `string` | 是 | — | `table`、`table alias` 或 `table as alias`。 |

**返回** `string` —— `"table"` 或 `"table" AS "alias"`。

</details>

### `isFragment(v) => boolean`

<details>
<summary>识别 SQL 片段</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `v` | `unknown` | 是 | — | 待测值。 |

**返回** `boolean` —— 对 `sql\`...\`` 或 `raw()` 生成的值返回 `true`。

</details>

### `isIdent(v) => boolean`

<details>
<summary>识别标识符包装对象</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `v` | `unknown` | 是 | — | 待测值。 |

**返回** `boolean` —— 对 `sql.ident()` 生成的值返回 `true`。

</details>

### `tableDDL(schema) => string`

<details>
<summary>生成建表语句</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `schema` | `TableDef` | 是 | — | 表定义。 |

**返回** `string` —— `CREATE TABLE IF NOT EXISTS "name" (\n … \n)`，包含列定义、复合主键的表级 `PRIMARY KEY`、`CONSTRAINT "chk_<table>_<i>" CHECK (…)`，以及 `WITHOUT ROWID, STRICT` 选项列表。
**抛出** —— `Error('Column "<col>": AUTOINCREMENT is not allowed in a WITHOUT ROWID table.')`；`Error('Column "<col>": AUTOINCREMENT cannot be combined with a composite primary key.')`；以及任何 `columnDDL()` 错误。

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
<summary>生成单个字段的定义</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `col` | `ColumnDef` | 是 | — | 列定义。 |
| `options.omitPrimaryKey` | `boolean` | 否 | `false` | 省略列级 `PRIMARY KEY`，复合主键场景需要。 |

**返回** `string` —— 列名之后的部分：类型、`PRIMARY KEY` / `AUTOINCREMENT`、`NOT NULL`、`UNIQUE`、`COLLATE`、`DEFAULT`、`CHECK`、`REFERENCES`。
**抛出** —— `Error('Invalid/unsafe column type: "<type>". …')`；`Error('AUTOINCREMENT requires a single-column INTEGER PRIMARY KEY.')`；`Error('Invalid collation name: "<name>". …')`；`Error('DEFAULT clause cannot contain bound parameters. …')`；`Error('Column CHECK constraint cannot contain bound parameters.')`。

```ts
import { columnDDL } from '@chaeco/sqlo';

columnDDL({ type: 'TEXT', notNull: true, default: 'draft' });  // TEXT NOT NULL DEFAULT 'draft'
columnDDL({ type: 'INTEGER' }, { omitPrimaryKey: true });      // INTEGER
```

</details>

### `indexDDLs(schema) => string[]`

<details>
<summary>生成创建索引的语句</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `schema` | `TableDef` | 是 | — | 其 `indexes` 会被编译的表定义。 |

**返回** `string[]` —— 每个索引一条 `CREATE [UNIQUE] INDEX IF NOT EXISTS "name" ON "table" (cols) [WHERE …]`，按声明顺序；无索引时返回 `[]`。语句末尾不带分号（逐条执行需要；`generateMigrationSql` 会补上）。
**抛出** —— `Error('Invalid index direction "<dir>" for index "<name>". Expected "ASC" or "DESC".')`；`Error('Index "<name>": WHERE clause cannot contain bound parameters.')`。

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
<summary>对比表定义但不执行变更</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `from` | `TableDef` | 是 | — | 当前表定义——例如 `reflectTableSchema()` 的返回值。 |
| `to` | `TableDef` | 是 | — | 目标表定义。 |

**返回** `SchemaDiff`：

| 字段 | 类型 | 含义 |
|---|---|---|
| `addedColumns` | `string[]` | 仅存在于 `to` 的列。 |
| `removedColumns` | `string[]` | 仅存在于 `from` 的列。 |
| `changedColumns` | `string[]` | 类型或约束发生变化的列。 |
| `addedIndexes` | `string[]` | 新增（或以不同定义重建）的索引名。 |
| `removedIndexes` | `string[]` | 被删除的索引名。 |
| `statements` | `string[]` | 可直接执行的 SQL：`ALTER TABLE … ADD COLUMN …;`、`CREATE INDEX …;`、`DROP INDEX IF EXISTS …;`。 |
| `warnings` | `string[]` | SQLite 无法就地完成的变更；每条都需要手写重建迁移。 |

**抛出** —— `to` 定义非法时抛 `columnDDL()` / `indexDDLs()` 的错误。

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

#### SQLite 无法就地完成的列与表变更

<details>
<summary>识别需要重建表的变更</summary>

| 变更 | 输出 |
|---|---|
| 新增列：既不是 `PRIMARY KEY` 也不是 `UNIQUE`，不是没有 `default` 的 `NOT NULL`，也没有带非 NULL `default` 的外键 | `ALTER TABLE … ADD COLUMN …;` |
| 新增列是 `PRIMARY KEY` 或 `UNIQUE` | 警告：无法用 `ALTER TABLE` 添加，需要重建 |
| 新增列带 `references` 且 `default` 非 NULL | 警告：SQLite 无法用 `ALTER TABLE` 添加，需要重建 |
| 新增 `NOT NULL` 列且没有 `default` | 警告：无法添加到非空表，请加 `DEFAULT` 或允许 NULL |
| 新增、修改或删除索引 | `CREATE INDEX IF NOT EXISTS …;` / `DROP INDEX IF EXISTS …;` + `CREATE INDEX …;` |
| 列类型或约束变化（`columnKey` 比较 type、`primaryKey`、`autoIncrement`、`notNull`、`unique`、`collate`、`default`、`check`、`references`） | 警告：SQLite 不能 `ALTER COLUMN`，需要重建 |
| 删除列 | 警告：`DROP COLUMN` 需 SQLite ≥ 3.35，且在带索引或约束的列上可能失败——先验证，否则重建 |
| 切换 `strict` 或 `withoutRowId` | 警告：需要重建 |
| 表级 `checks` 变化（作为与顺序无关的集合比较） | 警告：需要重建 |

`comment` 不参与比较：修改文档永远不会被报告为结构变更。`DEFAULT` 值会被规范化（`(datetime('now'))` ≡ `datetime('now')`、boolean ≡ `1`/`0`、`undefined` ≡ `null`），外键对象按字段比较，因此反射出的 schema 不会产生虚假差异。

表重建迁移的含义是：用目标定义创建新表，`INSERT INTO new SELECT … FROM old`，`DROP TABLE old`，`ALTER TABLE new RENAME TO old`。

</details>

</details>

### `generateMigrationSql(from, to, header?) => string`

<details>
<summary>将表结构差异转换为 SQL 脚本</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `from` | `TableDef` | 是 | — | 当前定义。 |
| `to` | `TableDef` | 是 | — | 目标定义。 |
| `header` | `string` | 否 | `''` | 放在生成注释块之前的文本。 |

**返回** `string` —— 可审查的脚本：可选 header、`-- Migration: <table> (generated by schemaDiff)`、`-- Safe statements` 区块，以及把警告列为注释的 `-- ⚠️  Manual review required (SQLite cannot apply in place):` 区块。每条语句以 `;` 结尾。没有任何差异时输出以 `-- No schema differences.` 结束。
**抛出** —— `schemaDiff()` 的错误。

```ts
import { generateMigrationSql } from '@chaeco/sqlo';

const text = generateMigrationSql(actual, desired, '-- 003_add_email.sql');
// 审查后保存为 migrations/003_add_email.sql，再执行 db.migrate(loadMigrationsSync('./migrations'))
```

</details>

### `reflectTableSchema(exec, table) => TableDef`

<details>
<summary>读取数据库中的实际表结构</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `exec` | `Executor` | 是 | — | 任何带 `prepare()` 的对象：`Sqlo` 或自定义执行器。 |
| `table` | `string` | 是 | — | `"table"` 或 `"schema.table"`。 |

**返回** `TableDef` —— 描述数据库中真实存在的表，可作为 `schemaDiff()` 的 `from` 参数。可识别：列（类型、`notNull`、`primaryKey`、`default`、`unique`）、`autoIncrement`、索引（`unique`、多列 `UNIQUE` 约束）、外键（表、列、`ON DELETE` / `ON UPDATE`，`NO ACTION` 会被省略），以及 `strict` / `withoutRowId`。无法识别：列级 `CHECK`、`COLLATE` 与列注释——请把它们保留在 schema 文件中。默认值尽量还原为 JS 字面量，表达式则还原为无参数片段，因此可以往返比较。
**抛出** —— `Error('Table "<table>" does not exist.')`；schema 未知时抛 `node:sqlite` 错误。

```ts
import { reflectTableSchema } from '@chaeco/sqlo';

const actual = reflectTableSchema(db, 'users');
const auditLogs = reflectTableSchema(db, 'audit.logs');
```

</details>

### `loadTableDefSync(path) => TableDef`

<details>
<summary>同步读取 JSON 表定义</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `path` | `string` | 是 | — | 存放单个 `TableDef` 对象的 JSON 文件路径。 |

**返回** `TableDef` —— 按 `db.define()` 相同的规则解析并校验，因此结构错误会在加载时连同文件路径一起抛出。
**抛出** —— `Error('Failed to parse table definition JSON "<path>": <reason>')`；`Error('Table definition JSON "<path>" must contain a single object, got <kind>.')`；`Error('Invalid table definition "<path>":\n  <errors>')`。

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
<summary>同步读取迁移文件</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `dir` | `string` | 是 | — | 扫描迁移文件的目录（不递归）。 |

**返回** `MigrationDef[]` —— 文件按名称排序；`.sql` 变成 `{ name, up: <内容> }`，`.js` / `.cjs` 通过 `require()` 加载并把默认导出（单个 `MigrationDef` 或数组）追加进去，其它扩展名被忽略。
**抛出** —— `Error('Cannot load .mjs migration synchronously: "<file>". Use loadMigrations() (async) instead.')`；ESM 模块或含顶层 await 的模块抛 `Error('Cannot load ESM migration "<file>" synchronously. Use loadMigrations() (async) instead.')`；文件系统错误。

```ts
import { loadMigrationsSync } from '@chaeco/sqlo';

const migrations = loadMigrationsSync('./migrations');
```

</details>

### `loadMigrations(dir) => Promise<MigrationDef[]>`

<details>
<summary>异步读取迁移文件</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `dir` | `string` | 是 | — | 扫描迁移文件的目录（不递归）。 |

**返回** `Promise<MigrationDef[]>` —— 排序与映射规则与同步加载器一致，`.js`、`.mjs`、`.cjs` 通过 `import()` 加载。
**抛出** —— 文件系统错误；模块求值错误。

```ts
import { AsyncSqlo, loadMigrations } from '@chaeco/sqlo';

const db = new AsyncSqlo('./app.db');
await db.migrate(await loadMigrations('./migrations'));
await db.close();
```

</details>

### `isBusyError(e) => boolean`

<details>
<summary>识别数据库繁忙错误</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `e` | `unknown` | 是 | — | 任意抛出的值。 |

**返回** `boolean` —— `errcode & 0xff === 5`（SQLITE_BUSY）时为 `true`。缺少 `errcode` 时退化为匹配 `/database is locked/i`；`SQLITE_LOCKED`（errcode 6）是另一种情况，不会匹配。
**抛出** —— 无。

```ts
import { isBusyError } from '@chaeco/sqlo';

try {
  db.exec('INSERT INTO t (id) VALUES (1)');
} catch (err) {
  if (isBusyError(err)) {
    // 另一个连接持有写锁：退避后重试
  }
}
```

</details>

### `isConstraintError(e) => boolean`

<details>
<summary>识别违反约束的错误</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `e` | `unknown` | 是 | — | 任意抛出的值。 |

**返回** `boolean` —— `errcode & 0xff === 19`（SQLITE_CONSTRAINT）时为 `true`，覆盖 UNIQUE、NOT NULL、CHECK 与外键违规；缺少 `errcode` 时退化为匹配 `/constraint failed/i`。
**抛出** —— 无。

```ts
import { isConstraintError } from '@chaeco/sqlo';

try {
  db.exec("INSERT INTO users (email) VALUES ('dup@x.io')");
} catch (err) {
  if (isConstraintError(err)) {
    // UNIQUE / NOT NULL / CHECK / 外键违规
  }
}
```

</details>

### `SQLITE`

<details>
<summary>用于错误分类的 SQLite 结果码</summary>

| 常量 | 值 | 含义 |
|---|---|---|
| `SQLITE.ERROR` | `1` | 通用 SQL 错误或数据库不存在。 |
| `SQLITE.BUSY` | `5` | 数据库文件被其它连接锁定。 |
| `SQLITE.LOCKED` | `6` | 数据库中的某张表被锁定。 |
| `SQLITE.READONLY` | `8` | 试图写入只读数据库。 |
| `SQLITE.INTERRUPT` | `9` | 操作被中断。 |
| `SQLITE.CORRUPT` | `11` | 数据库文件损坏。 |
| `SQLITE.FULL` | `13` | 磁盘已满。 |
| `SQLITE.CONSTRAINT` | `19` | UNIQUE / NOT NULL / CHECK / 外键违规。 |

```ts
import { SQLITE } from '@chaeco/sqlo';

SQLITE.BUSY;       // 5
SQLITE.CONSTRAINT; // 19
```

</details>

### 类型

<details>
<summary>导出接口与类型推导</summary>

全部导出类型。均为类型导出（`import type { … } from '@chaeco/sqlo'`）。

| 类型 | 结构 | 用途 |
|---|---|---|
| `SqloOptions<B>` | object | `new Sqlo()` 的连接选项；`B` 是 `baseColumns` 的结构。 |
| `MigrateOptions` | `{ schema?: string }` | 由哪个附加库持有迁移历史。 |
| `MultiSqloOptions<B>` | `{ dir, migrations?, options?, fileName?, maxOpen? }` | 多租户池配置。 |
| `AsyncSqloOptions<B>` | object | `SqloOptions` 去掉 `path` / `open`。 |
| `TableDef` | `{ name, columns, comment?, indexes?, checks?, strict?, withoutRowId? }` | `db.define()` 的输入。 |
| `ColumnDef<T>` | `{ type, primaryKey?, autoIncrement?, notNull?, unique?, collate?, default?, check?, references?, comment? }` | 单个列。 |
| `IndexDef` | `{ name, columns, unique?, where? }` | 单个索引。 |
| `BaseColumns` | `Record<string, ColumnDef<string>>` | `baseColumns` 选项的值类型。 |
| `WithBaseColumns<S, B>` | 条件类型 | 把基础字段合并进 schema，并保留全部表选项。 |
| `RowOf<S>` | object | 从表中读出的行（可空处为 `null`）。 |
| `InsertOf<S>` | object | 接受的插入对象；SQLite 能自行提供值的键为可选。 |
| `PatchOf<S>` | object | 接受的补丁对象；自增主键被排除。 |
| `TypeToJs` | interface | `SqliteType` → JavaScript 类型映射。 |
| `SqliteType` | union | `keyof TypeToJs`；其它安全名称回退为 `string`。 |
| `ColumnValue<D>` | 条件类型 | 列值的 JavaScript 类型。 |
| `ColumnInputValue<D>` | 条件类型 | 写入侧类型；`BOOLEAN` 放宽为 `number \| boolean`。 |
| `WhereExpr<T>` | `{ [K in keyof T]?: WhereValue<T[K]> }` | `WHERE` 条件的对象形式。 |
| `WhereValue<T>` | union | 标量、`null`、数组或 `WhereOps`。 |
| `WhereOps<T>` | interface | [WHERE 表达式](#where-表达式)中列出的 17 个操作符。 |
| `OrderDir` | `'asc' \| 'desc' \| 'ASC' \| 'DESC'` | `orderBy()` 的方向。 |
| `SqlFragment` | `{ text, params }` + 品牌标记 | `` sql`...` `` / `raw()` 的返回值。 |
| `Ident` | `{ value }` + 品牌标记 | `sql.ident()` 的返回值。 |
| `MigrationDef` | `{ name, up, down? }` | 单个迁移。 |
| `MigrationStatus` | `{ name, appliedAt: string \| null }` | `migrationStatus()` 的一行。 |
| `SchemaDiff` | object | `schemaDiff()` 的结果：列/索引名列表、`statements`、`warnings`。 |
| `RefAction` | `'CASCADE' \| 'SET NULL' \| 'SET DEFAULT' \| 'RESTRICT' \| 'NO ACTION'` | 外键动作。 |
| `SqlOptions` | object | `SqloOptions` 镜像的 `node:sqlite` 构造选项。 |
| `SqliteErrorLike` | `Error & { errcode?, errstr? }` | `isBusyError` / `isConstraintError` 匹配的结构。 |
| `LogEntry` | `{ level, event, message, sql?, params?, durationMs?, detail?, timestamp }` | 传给 `onLog` 的载体。 |
| `LogEvent` | `'query' \| 'transaction' \| 'schema' \| 'connection' \| 'migrate'` | 日志分类。 |
| `LogLevel` | `'debug' \| 'info' \| 'warn' \| 'error'` | 日志级别。 |
| `AsyncExecutor` | interface | `all` / `get` / `run` / `exec`，以及可选的 `transaction`。 |
| `AsyncTransaction` | interface | 事务句柄：`AsyncExecutor` + `transaction` + `model`。 |

`journalMode` 选项接受 `'DELETE'`、`'TRUNCATE'`、`'PERSIST'`、`'MEMORY'`、`'WAL'`、`'OFF'` 六个字面量；`dist/index.d.ts` 中声明的 `SqliteJournalMode` 别名不在包的导出列表内，请直接写联合类型或字符串字面量。

</details>

</details>

## 行为

<details>
<summary>运行时行为与并发语义</summary>

这里记录无法从签名直接看出的语义，按主题分组，每条都指向实现位置。

### 外键与约束

<details>
<summary>约束生效条件与警告</summary>

| 行为 | 实际语义 | 源码 |
|---|---|---|
| 外键默认开启 | `enableForeignKeyConstraints` 默认 `true` 并传给 `DatabaseSync` 构造函数，因此 `ON DELETE` / `ON UPDATE` 会生效。在关闭外键的连接上声明 `references` 时，`define()` 会发出一次 `SQLO_FOREIGN_KEYS_DISABLED` 警告，除此之外不做改动。 | `src/core/sqlo.ts:709`、`src/core/sqlo.ts:717` |

</details>

### `WITHOUT ROWID` 与复合主键

<details>
<summary>插入后如何定位记录</summary>

| 行为 | 实际语义 | 源码 |
|---|---|---|
| `WITHOUT ROWID` 约束 | 要求至少一个主键列（`Error('Table "<t>": WITHOUT ROWID requires a PRIMARY KEY.')`），在校验阶段与 `columnDDL`/`tableDDL` 阶段都禁止 `AUTOINCREMENT`，并以 `WITHOUT ROWID[, STRICT]` 的形式输出在右括号之后。 | `src/schema/validate.ts:174`、`src/schema/ddl.ts:158`、`src/schema/ddl.ts:202` |
| 复合主键 | 多于一个 `primaryKey` 字段时省略列级子句，改为一条表级 `PRIMARY KEY ("a", "b")`。`findById()` 拒绝猜测。 | `src/schema/ddl.ts:156`、`src/model/model.ts:243` |

</details>

### 显式 DDL 与 schema 状态

<details>
<summary>定义模型与同步表结构的区别</summary>

| 行为 | 实际语义 | 源码 |
|---|---|---|
| 仅显式 DDL | `define()` 从不接触数据库。`sync()` / `syncAll()` 生成 `CREATE TABLE IF NOT EXISTS` + `CREATE INDEX IF NOT EXISTS`；`migrate()` 执行给定的 SQL。任何 diff 都不会被自动应用。 | `src/model/model.ts:149`、`src/core/sqlo.ts:749`、`src/schema/diff.ts:4` |
| 索引名按 schema 唯一 | `Sqlo.define()` 和 `AsyncSqlo.define()` 都拒绝同一连接、同一 schema 内跨表重名的索引，名称不区分大小写。失败的定义不占用名称，不同附加库可重用同名索引。 | `src/schema/validate.ts` |
| `column.comment` 无效力 | 仅供文档：不进 DDL、不进 `schemaDiff` 的比较键、无法从数据库读取。 | `src/schema/types.ts:61`、`src/schema/diff.ts:96` |

</details>

### 查询构造

<details>
<summary>SQL 的生成和执行时机</summary>

| 行为 | 实际语义 | 源码 |
|---|---|---|
| WHERE 安全网 | 没有任何有效操作符的对象、未知操作符、元素个数不对的 `between`、或非普通对象值都会抛错。空的 `in` / 数组条件编译为 `0`（不匹配行），空的 `notIn` 编译为 `1`（匹配所有行），而不是生成非法 SQL。 | `src/query/query-builder.ts:571`、`src/query/query-builder.ts:592` |
| AND/OR 优先级 | 条件组按从左到右合并；操作符变化时，只有已累积的子句是复合的才加括号。调用方片段在包含顶层 `AND`/`OR` 时加括号，检测是结构化的（跳过引号、方括号与圆括号）。 | `src/query/query-builder.ts:459`、`src/query/query-builder.ts:648` |

</details>

### 模型写入

<details>
<summary>写入行为与限制</summary>

| 行为 | 实际语义 | 源码 |
|---|---|---|
| `update()` / `delete()` 必须有 WHERE | 先编译条件；空子句会抛错，而不是生成全表语句。`deleteAll()` 是显式的全表逃生舱。 | `src/model/model.ts:303`、`src/model/model.ts:325`、`src/model/model.ts:343` |
| 插入用第二条语句取回行 | rowid 表使用 `run().lastInsertRowid`，`WITHOUT ROWID` 表使用主键列。刻意不用 `INSERT … RETURNING`，因为它返回 `AFTER` 触发器之前的值。 | `src/model/model.ts:85`、`src/model/model.ts:161` |

</details>

### 事务与锁竞争

<details>
<summary>事务等待、回滚和重试的条件</summary>

| 行为 | 实际语义 | 源码 |
|---|---|---|
| 事务形态 | 顶层 `BEGIN` / `COMMIT` / `ROLLBACK`；嵌套 `SAVEPOINT "sqlo_sp_<depth>"` / `RELEASE`，嵌套回滚失败时也会释放保存点，长事务不会无限累积。`COMMIT` 失败会触发 `ROLLBACK` 并恢复深度，连接不会停在孤立事务里。 | `src/core/sqlo.ts:543`、`src/core/sqlo.ts:579` |
| 锁竞争重试 | `transaction(fn, { retry })` 在 SQLITE_BUSY 时从新的 `BEGIN` 重跑，退避为 `50 * 2 ** (n - 1)` 毫秒，通过 `Atomics.wait`（阻塞线程）。其它错误立即传播；嵌套 SAVEPOINT 事务永不重试；最多重跑 `retry` 次。 | `src/core/sqlo.ts:511`、`src/core/sqlo.ts:533` |
| 异步重试 | 算术相同，但等待是 `setTimeout` 的 Promise，退避期间派发通道保持空闲。 | `src/async/async.ts:594` |
| 异步回调被拒绝 | 同步 `transaction()` 的回调返回 thenable 时抛 `TypeError`，因为回调会在事务提交之后才继续。 | `src/core/sqlo.ts:563` |
| 事务内 `close()` | 抛错，避免外层 `transaction()` 误以为还能在重新打开的连接上提交。仅取值的 getter 与语句辅助函数同样会先检查连接状态。 | `src/core/sqlo.ts:880`、`src/core/sqlo.ts:941` |

</details>

### 单连接语义

<details>
<summary>调用线程上的执行方式</summary>

| 行为 | 实际语义 | 源码 |
|---|---|---|
| 每进程一个同步连接 | 每条语句、`busy_timeout` 等待与重试退避都跑在调用线程上。同一进程内两个连接争抢写锁时，持锁方无法在另一方等待期间提交，等待只能到期。跨进程竞争不受影响。 | `src/core/sqlo.ts:191`、`src/core/sqlo.ts:538` |
| 行规范化 | `node:sqlite` 返回无原型对象；`all` / `get` / `prepare().all()` 会复制为普通对象，因此展开、`JSON.stringify` 与深比较行为正常。`db.raw()` 返回原始对象。 | `src/core/sqlo.ts:1071` |
| boolean 绑定 | 同步层与 worker 层都把 `true`/`false` 转成 `1`/`0`；`node:sqlite` 不接受 boolean。读回时为 `number`。 | `src/core/bind.ts:11`、`src/async/async-worker.ts:122` |
| `journalMode` 仅在设置时应用 | 只有显式传入选项才执行 PRAGMA，因为日志模式持久化在文件中：已是 WAL 的数据库只有显式传 `'DELETE'` 才会切回。 | `src/core/sqlo.ts:203`、`src/core/sqlo.ts:239` |

</details>

### 预编译语句缓存

<details>
<summary>缓存复用、淘汰和失效</summary>

| 行为 | 实际语义 | 源码 |
|---|---|---|
| 预编译语句缓存 | 每连接一份，键为精确的 SQL 文本，删除+重插维护 LRU 顺序，上限由 `statementCache` 决定（默认 128；`0` 关闭缓存但仍会预编译）。当 `exec()` / `run()` 看到表、索引、视图、触发器或虚拟表的 `CREATE`/`ALTER`/`DROP`，或 `VACUUM`/`ATTACH`/`DETACH` 时清空；`attach()`、`detach()`、每次迁移、`open()`/`close()` 之后也会清空。 | `src/core/sqlo.ts:960`、`src/core/sqlo.ts:1068` |
| 通过 `raw()` 执行 DDL 与缓存 | `db.raw()` 返回驱动对象，其 DDL 不会被上述检测发现；请自行调用 `clearStatementCache()`。 | `src/core/sqlo.ts:254`、`src/core/sqlo.ts:901` |

</details>

### 迁移

<details>
<summary>记录已执行的变更</summary>

| 行为 | 实际语义 | 源码 |
|---|---|---|
| 迁移记账 | 每个 schema 一张 `_sqlo_migrations(name, applied_at, checksum)`；每个迁移一个 `BEGIN IMMEDIATE`；已应用集合在事务内重新读取；校验和为 `sha256(name \0 up \0 down)`；只有 up。 | `src/migration/migration.ts:43`、`src/core/sqlo.ts:819`、`src/migration/migration.ts:97` |
| 迁移失败报告 | 任何失败都包装成 `Error('Migration "<name>" failed (<scope>).', { cause })`；原始错误（包括异步 `up()` 的 `TypeError`）在 `cause` 中。 | `src/core/sqlo.ts:829`、`src/core/sqlo.ts:1042` |
| `migrationStatus()` 只读 | 版本表只会由 `migrate()` 创建；表不存在时状态返回 `appliedAt: null`。 | `src/core/sqlo.ts:864` |

</details>

### 异步与多租户隔离

<details>
<summary>工作线程与租户连接的边界</summary>

| 行为 | 实际语义 | 源码 |
|---|---|---|
| 异步 worker 归属 | 每个 `AsyncSqlo` 一个 worker，各自持有 `DatabaseSync`、语句缓存与事务深度。普通操作在 FIFO 通道上串行；事务打开期间，只有来自该事务 `AsyncLocalStorage` 上下文的调用才会绕过通道。worker 死亡后每次调用都拒绝，不会挂起。 | `src/async/async.ts:390`、`src/async/async.ts:407` |
| 异步事务隔离 | 共享连接的并发流程绝不会加入已打开的事务，而是排队等待。每项嵌套事务或迁移必须等待完成后再使用外层作用域。子作用域运行期间，外层操作及并行的同级操作会被拒绝。如果回调返回时子作用域仍在运行，Sqlo 会先等其结束，再回滚外层作用域。 | `src/async/async.ts` |
| 租户隔离 | `MultiSqlo` 校验 `userId`，拒绝包含分隔符或 `..` 的文件名，拒绝两个用户映射到同一文件，并覆盖调用方传入的 `path`。基础迁移在首次访问时执行且幂等。 | `src/core/multi-sqlo.ts:104`、`src/core/multi-sqlo.ts:169` |
| 租户淘汰 | 达到 `maxOpen`（默认 100）时，最久未使用的连接会在新连接打开前被关闭并移除；`closeAll()` 会保留关闭失败的连接，便于调用方重试。 | `src/core/multi-sqlo.ts:151`、`src/core/multi-sqlo.ts:219` |
| 附加库的硬限制 | 附加属于 SQLite 自身机制：默认构建最多 10 个附加库（`SQLITE_MAX_ATTACHED`），`REFERENCES` 不能指向另一个库（解析期报错），原子性按文件而非跨文件保证。 | `src/core/sqlo.ts:644`、`src/core/sqlo.ts:668` |

</details>

### 日志

<details>
<summary>配置和读取运行事件</summary>

| 行为 | 实际语义 | 源码 |
|---|---|---|
| 行为日志 | 通过 `onLog` 选择性开启；按 `logLevel` 过滤（默认 `warn`，包含式阈值）；`query` 条目原样携带 SQL 文本与绑定参数，因此敏感值脱敏由调用方负责。处理函数抛错会被吞掉，重入保护会丢弃在处理函数内部产生的事件。 | `src/core/logging.ts:51`、`src/core/sqlo.ts:455` |
| 日志事件 | `query`（exec/all/get/run）、`transaction`（BEGIN/COMMIT/ROLLBACK/SAVEPOINT/retry）、`schema`（define）、`connection`（open/close/attach/detach/backup）、`migrate`（applied/pending/failed）。 | `src/core/logging.ts:13` |

```ts
const db = new Sqlo({
  path: './app.db',
  onLog: (entry) => {
    // entry: { level, event, message, sql?, params?, durationMs?, detail?, timestamp }
    myLogger.log(entry.level, `[${entry.event}] ${entry.message}`, entry);
  },
  logLevel: 'info',        // 'debug' | 'info' | 'warn'（默认）| 'error'
});

db.all('SELECT * FROM users WHERE email = ?', 'a@b.c');
// onLog 收到 { event: 'query', sql: 'SELECT ...', params: ['a@b.c'], durationMs: 0.3, ... }
```

</details>

</details>

## 错误

<details>
<summary>错误消息、原因与处理方式</summary>

`Sqlo` 不新增自己的错误码：消息就是契约，`node:sqlite` 的错误保留其 `errcode` / `errstr`，可用 `isBusyError` / `isConstraintError` 分类。

| 报错 / 消息 | 触发条件 | 处理方式 |
|---|---|---|
| `ERR_SQLITE_ERROR`（附带 `errcode`、`errstr`） | `node:sqlite` 抛出的任何 SQLite 失败：语法错误、约束、锁、I/O。 | 用 `isConstraintError` / `isBusyError` 分支，或对照 `SQLITE` 读 `errcode`。依据：`src/core/error.ts:13`。 |
| `Invalid journalMode: "<value>". Expected one of: DELETE, TRUNCATE, PERSIST, MEMORY, WAL, OFF.` | `journalMode` 不在六个模式内。 | 传入列出的模式，或省略该选项。依据：`src/core/sqlo.ts:184`、`src/async/async.ts:231`。 |
| `Invalid busyTimeout: <value>. Expected an integer >= 0.` | `busyTimeout` 不是非负整数。 | 传 `0` 表示快速失败，或传正整数。依据：`src/core/sqlo.ts:192`。 |
| `Invalid statementCache: <value>. Expected an integer >= 0.` | `statementCache` 不是非负整数。 | 传 `0` 关闭缓存。依据：`src/core/sqlo.ts:197`。 |
| `Invalid schema for table "<name>":` + 缩进列表 | `validateSchema` 报错：缺少 `type`、类型名不安全、`autoIncrement` 用法错误、`WITHOUT ROWID` 没有主键、`STRICT` 使用了不允许的类型、`references` 标识符或动作非法、`DEFAULT`/`CHECK`/索引 `WHERE` 携带绑定参数、索引重复或为空声明。 | 修正 schema；列表会指出出问题的列或索引。依据：`src/schema/validate.ts:66`、`src/core/sqlo.ts:705`。 |
| `Index name "<name>" is already used by table "<owner>" in schema "<schema>". …` | 同一连接上的两个表在同一 schema 声明了同名索引。 | 改名；SQLite 的索引名按 schema 唯一。依据：`src/schema/validate.ts`。 |
| `Invalid/unsafe column type: "<type>". …` | 类型包含字母/数字/空格/可选数字长度之外的字符，或包含约束关键字。 | 使用普通类型名。依据：`src/schema/validate.ts:54`、`src/schema/ddl.ts:78`。 |
| `AUTOINCREMENT requires a single-column INTEGER PRIMARY KEY.` | `columnDDL` 收到 `autoIncrement` 但没有 `INTEGER` 主键。 | 使用 `{ type: 'INTEGER', primaryKey: true, autoIncrement: true }`。依据：`src/schema/ddl.ts:91`。 |
| `Column "<col>": AUTOINCREMENT is not allowed in a WITHOUT ROWID table.` | `WITHOUT ROWID` 与 `autoIncrement` 同时使用。 | 去掉其中一个。依据：`src/schema/ddl.ts:161`、`src/schema/validate.ts:111`。 |
| `Column "<col>": AUTOINCREMENT cannot be combined with a composite primary key.` | 两个及以上主键列，其中一个为 `autoIncrement`。 | 使用单一整型主键。依据：`src/schema/ddl.ts:167`。 |
| `Invalid collation name: "<name>". …` | `collate` 不是普通标识符。 | 使用 `BINARY`、`NOCASE`、`RTRIM` 或已注册的排序规则。依据：`src/schema/ddl.ts:105`。 |
| `DEFAULT clause cannot contain bound parameters. …` | `default` 片段带参数。 | 使用不带参数的片段，例如 ``sql`(datetime('now'))` ``。依据：`src/schema/ddl.ts:35`、`src/schema/validate.ts:119`。 |
| `Column CHECK constraint cannot contain bound parameters.` / `CHECK constraint #<i> on table "<t>" cannot contain bound parameters.` / `Index "<name>": WHERE clause cannot contain bound parameters.` | `check` / `checks` / 部分索引 `where` 片段带参数。 | 使用字符串表达式或不带参数的片段。依据：`src/schema/ddl.ts:116`、`src/schema/ddl.ts:187`、`src/schema/ddl.ts:243`。 |
| `Invalid orderBy direction: "<dir>". Expected "ASC" or "DESC".` | `orderBy()` 的方向不是这四种写法之一。 | 传 `'ASC'` 或 `'DESC'`（不区分大小写）。依据：`src/query/query-builder.ts:202`。 |
| `Invalid limit: <n>. Expected an integer >= -1.` | `limit()` 收到非整数或小于 `-1` 的值。 | 用 `-1` 表示「不限制」。依据：`src/query/query-builder.ts:218`。 |
| `Invalid offset: <n>. Expected an integer >= 0.` | `offset()` 收到非整数或负数。 | 传非负整数。依据：`src/query/query-builder.ts:227`。 |
| `Unknown where operator: "<op>"` | 操作符键不在支持集合内。 | 使用 `eq`、`ne`、`gt`、`gte`、`lt`、`lte`、`like`、`notLike`、`glob`、`notGlob`、`in`、`notIn`、`between`、`is`、`isNot`、`isNull`、`notNull` 之一。依据：`src/query/query-builder.ts:633`。 |
| `Empty WHERE condition for column "<col>": …` | 操作符对象的值全为 `undefined`，或没有任何键。 | 至少设置一个操作符，或直接传标量。依据：`src/query/query-builder.ts:575`。 |
| `Invalid WHERE value for column "<col>": … got <described>. …` | 用 `Date`、`Map`、`Set` 或类实例作为条件值。 | 传标量、数组、`Uint8Array`、操作符对象或 `sql` 片段。依据：`src/query/query-builder.ts:556`。 |
| `Where operator "<op>" requires an array, got <type>.` / `Where operator "between" requires a [min, max] tuple with exactly 2 elements, got <n>.` | `in` / `notIn` / `between` 收到非数组或元素个数不对。 | 传数组；`between` 恰好两个元素。依据：`src/query/query-builder.ts:619`、`src/query/query-builder.ts:721`。 |
| `update() requires a WHERE condition. Use db.exec() for bulk updates.` / `delete() requires a WHERE condition. Use db.exec() for bulk deletes.` | 条件编译为空子句。 | 有意批量操作时使用 `deleteAll()` 或 `db.exec()`。依据：`src/model/model.ts:305`、`src/model/model.ts:327`。 |
| `Unknown column "<key>" on table "<table>". Valid columns: …` | 插入或补丁对象包含未声明的列名。 | 修正键名；这是编程错误，不是运行时数据问题。依据：`src/model/model.ts:35`。 |
| `Cannot resolve row after insert on WITHOUT ROWID table "<table>": primary key column "<pk>" was not provided in insert data.` | 向 `WITHOUT ROWID` 表插入时缺少主键列。 | 提供全部主键列。依据：`src/model/model.ts:97`。 |
| `Table "<table>" has no primary key column defined. Use findOne() instead.` / `Table "<table>" has a composite primary key (<cols>). Use findOne({ ... }) with all key columns instead.` | 对无法用单个值定位的表调用 `findById()`。 | 使用 `findOne({ … })`。依据：`src/model/model.ts:239`、`src/model/model.ts:246`。 |
| `insertMany: chunkSize must be a positive integer, got <value>.` | `chunkSize` 不是 `>= 1` 的整数。 | 省略它（单事务），或传正整数。依据：`src/model/model.ts:200`。 |
| `Database is closed.` / `Database connection is not open.` | 在 `close()` 之后发语句，或连接被 `raw()` 关闭。 | 调用 `db.open()` 或新建 `Sqlo`。依据：`src/core/sqlo.ts:942`。 |
| `Cannot close the database inside a transaction — commit or roll back first.` | 事务打开时调用 `close()`。 | 先结束事务。依据：`src/core/sqlo.ts:884`。 |
| `backup() cannot run inside a transaction — SQLite cannot VACUUM inside a transaction.` | 事务内调用 `backup()`。 | 移到事务之外。依据：`src/core/sqlo.ts:343`。 |
| `Sqlo.transaction() received an async callback (returned a Promise). …` | 同步 `transaction()` 的回调返回 thenable。 | 使用 `AsyncSqlo.transaction()`，或改用同步回调。依据：`src/core/sqlo.ts:567`。 |
| `Invalid table name "<name>": expected "table" or "schema.table".` | `tableExists()` 收到两个以上点号的名称。 | 传 `"table"` 或 `"schema.table"`。依据：`src/core/sqlo.ts:318`。 |
| `Invalid database name: "<name>". ATTACH requires a plain name without dots.` | `attach()` 的 schema 名含点号。 | 使用 `'audit'` 这类普通名称。依据：`src/core/sqlo.ts:650`。 |
| `Every migration must have a non-empty name.` / `Duplicate migration name: "<name>".` | 数组中存在空名迁移，或两个迁移同名。 | 为每个迁移取唯一且非空的名称。依据：`src/core/sqlo.ts:780`、`src/core/sqlo.ts:783`。 |
| `Migration "<name>" changed after it was applied (checksum mismatch). Applied migrations must stay immutable.` | 已应用迁移的 `name`/`up`/`down` 文本被修改。 | 撤销修改，改为新增一个迁移。依据：`src/core/sqlo.ts:801`、`src/core/sqlo.ts:735`。 |
| `Migration "<name>" failed (transaction rolled back).` / `… (rolled back to savepoint).` / `Migration "<name>" failed. DB has been rolled back.` | 迁移 SQL 或 `up()` 抛错。原始错误在 `cause` 中。 | 修正迁移；之前的迁移保持已应用。依据：`src/core/sqlo.ts:829`、`src/async/async.ts:782`。 |
| `Migration "<name>" returned a Promise from an async up(). …` | 同步 `migrate()` 收到异步 `up()`。通过 `cause` 访问。 | 使用同步 `up()`，或 `AsyncSqlo.migrate()`。依据：`src/core/sqlo.ts:1042`。 |
| `Cannot load .mjs migration synchronously: "<file>". …` / `Cannot load ESM migration "<file>" synchronously. …` | `loadMigrationsSync` 遇到 `.mjs`，或遇到 ESM / 含顶层 await 的 `.js`/`.cjs`。 | 使用 `loadMigrations()`。依据：`src/migration/migration.ts:148`、`src/migration/migration.ts:162`。 |
| `Failed to parse table definition JSON "<path>": <reason>` / `Table definition JSON "<path>" must contain a single object, got <kind>.` / `Invalid table definition "<path>":` + 列表 | `loadTableDefSync` 解析或校验失败。 | 修正 JSON；校验错误会指出列或索引。依据：`src/schema/json.ts:43`、`src/schema/json.ts:47`、`src/schema/json.ts:54`。 |
| `Table "<table>" does not exist.` | `reflectTableSchema()` 查询不存在的表。 | 检查名称，或先用 `db.tableExists()`。依据：`src/schema/reflect.ts:94`。 |
| `Invalid SQL identifier: "<name>". …` / `Invalid identifier: "<name>". …` | `quoteIdent` / `sql.ident` 收到 `/^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)*$/` 之外的字符。 | 传普通标识符；值请改用绑定参数。依据：`src/query/sql.ts:33`、`src/query/sql.ts:146`。 |
| `sql`...` must be used as a tagged template literal, not a function call.` | 以 `sql('…')` 形式调用 `sql`。 | 使用 `` sql`…` ``。依据：`src/query/sql.ts:96`。 |
| `Invalid userId: "<id>". Must match /^[A-Za-z0-9][A-Za-z0-9._-]*$/ …` / `fileName() for "<id>" must be a plain file name, got "<name>".` / `fileName() maps both "<a>" and "<b>" to "<file>" — each tenant must have its own database file.` / `Invalid maxOpen: <n>. Expected a positive integer or Infinity.` | `MultiSqlo` 的输入校验。 | 修正租户 id、`fileName` 策略或 `maxOpen`。依据：`src/core/multi-sqlo.ts:106`、`src/core/multi-sqlo.ts:133`、`src/core/multi-sqlo.ts:139`、`src/core/multi-sqlo.ts:89`。 |
| `AsyncSqlo worker exited unexpectedly (code <n>). Create a new AsyncSqlo instance.` / `AsyncSqlo worker has exited. Create a new AsyncSqlo instance to continue.` / `AsyncSqlo worker was terminated. Create a new AsyncSqlo instance.` | worker 线程退出或被终止。 | 新建 `AsyncSqlo`；之后每次调用都会拒绝。依据：`src/async/async.ts:318`、`src/async/async.ts:319`、`src/async/async.ts:919`。 |
| 警告 `SQLO_SCHEMA_WARNING`：`Column "<col>" has a non-standard type "<type>". …` | `define()` 接受了映射集合之外的类型。 | 若是有意为之：类型会原样输出；否则修正拼写。依据：`src/schema/validate.ts:99`、`src/core/sqlo.ts:711`。 |
| 警告 `SQLO_FOREIGN_KEYS_DISABLED` | 在 `enableForeignKeyConstraints: false` 的连接上声明了 `references`。 | 打开外键约束，或接受动作不生效。依据：`src/core/sqlo.ts:718`。 |

</details>

## 兼容性

<details>
<summary>平台与版本限制</summary>

| 项目 | 取值 | 说明 |
|---|---|---|
| Node.js | 22.x 从 22.18.0 起，或 24.4.0 及以上 | 依赖原生连接状态和整数、约束选项；不支持 Node 23 或 24.0–24.3。无需 SQLite 实验标志。 |
| 测试矩阵 | Node 22 与 24 跑 Ubuntu；Node 24 跑 macOS 与 Windows | 完整套件跑在 Ubuntu 上。 |
| 模块体系 | 仅 ESM | `"type": "module"`，单一入口。使用 `import { Sqlo } from '@chaeco/sqlo'`。 |
| 运行时依赖 | 无 | 仅使用 `node:sqlite`、`node:worker_threads`、`node:async_hooks`、`node:fs`、`node:path`、`node:crypto`、`node:url`。 |
| 打包 | `dist/index.js` | `src/` 的 Rollup 产物；`dist/async-worker.js` 由异步封装按路径加载；`dist/index.d.ts` 由 TypeScript 源生成。 |
| 用到的 SQLite 特性 | `STRICT` 表（≥ 3.37）、`VACUUM INTO`（≥ 3.27）、`ALTER TABLE DROP COLUMN` 相关建议（≥ 3.35）、`RIGHT` / `FULL` 联表（≥ 3.39） | 联表只是 `rightJoin` / `fullJoin` 的入口；`db.version` 返回当前 Node 构建内置的版本。 |
| 数据库 | 仅 SQLite | `ATTACH` 把文件加到同一连接上；默认最多 10 个附加库，不支持跨库外键，原子性按文件保证。 |
| 并发模型 | 单写者 | 受支持的部署方式是每进程一个连接；`AsyncSqlo` 把工作移出事件循环，但不会让 SQLite 变成并发。 |
| Schema 变更 | 仅显式 | `sync()` 创建缺失的表与索引；`migrate()` 执行你的 SQL。`schemaDiff()` 只是规划工具，永远不会自动应用。 |
| 迁移 | 只有 up，已应用迁移受校验和保护 | 已应用的迁移会校验且必须保持不可变；`down` 供你自己的工具链使用，永远不会执行。 |
| 带 TypeScript 推导的 schema DSL（`RowOf`、`InsertOf`、`PatchOf`） | 包含 | **不包含：** 其它数据库引擎或 SQL 方言。 |
| `Model` CRUD、`QueryBuilder`、单连接内的聚合与联表 | 包含 | **不包含：** 连接池。 |
| SQL 文件与 JS 迁移，带校验和的版本表 | 包含 | **不包含：** 自动 schema 迁移或自动 diff。 |
| 每连接的预编译语句 LRU | 包含 | **不包含：** 模拟的跨进程锁。 |
| Schema 反射、差异比较与迁移文本生成 | 包含 | **不包含：** 强制异步；同步 API 是主线。 |
| 每租户数据库（`MultiSqlo`）与 `ATTACH` | 包含 | **不包含：** 作为依赖的原生 SQLite 包。 |
| 可选的**行为日志**与在线备份（`backup()`） | 包含 | **不包含：** 钩子、中间件或查询缓存。 |
| 反射受 PRAGMA 限制 | 已知限制 | 可读取列、类型、可空性、默认值、主键、索引、`STRICT` / `WITHOUT ROWID` 与外键。列级 `CHECK` 与 `COLLATE` 读不到，因此反射出的 schema 会把它报告为差异。表达式默认值返回片段而不是字符串。 |
| `readBigInts: true` 仅是运行时设置 | 已知限制 | 行里是 `bigint`，但生成的行类型仍写 `number`；暂无按连接的类型参数。 |
| `insert()` 使用两条语句 | 已知限制 | `INSERT` 加一条定位用的 `SELECT`，因为 `INSERT … RETURNING` 返回 `AFTER` 触发器之前的值。 |
| `down` 永不执行 | 已知限制 | 迁移只有 up；`down` 供你自己的工具链使用。 |
| 没有查询超时或取消 | 已知限制 | 长语句会让 `AsyncSqlo` 的 Promise 一直挂起，在 `Sqlo` 中则阻塞调用线程。需要时请自行为调用方加超时。 |
| 语句缓存按条目数限制 | 已知限制 | 不按字节。产生大量不同 SQL 的工作负载应降低 `statementCache` 或关闭缓存。 |
| `journalMode` 默认不应用 | 已知限制 | 日志模式持久化在数据库文件中；需要变更时必须显式传选项。 |
| 列类型名原样输出 | 已知限制 | 非标准名称按类型亲和性处理，会触发 `SQLO_SCHEMA_WARNING`，在 TypeScript 中按 `string` 处理。 |

</details>

## 文档

<details>
<summary>参考文档与可运行示例</summary>

| 文件 | 内容 |
|---|---|
| [README.md](README.md) | 英文主文档：安装、快速开始、完整 API、行为、错误与兼容性。 |
| [README.zh-CN.md](README.zh-CN.md) | 本文件，上述文档的简体中文版。 |
| [CHANGELOG.md](CHANGELOG.md) | 版本记录，每个版本一条。 |
| [AGENTS.md](AGENTS.md) | 贡献规则与提交前检查要求。 |
| [llms.txt](llms.txt) | 给 LLM 上下文的紧凑机器可读包概览与 API 速查。 |
| [llms-full.txt](llms-full.txt) | `llms.txt`、`AGENTS.md`、两份 README 与示例的单文件汇编，由 `npm run docs:llms` 生成。 |
| [examples/basic/README.md](examples/basic/README.md) | 可运行的端到端示例：迁移、schema DSL、CRUD、联表、事务、`ATTACH`、`MultiSqlo`、备份。 |

</details>

## 许可证

<details>
<summary>授权条款</summary>

MIT，完整文本见 [LICENSE](./LICENSE)。

</details>
