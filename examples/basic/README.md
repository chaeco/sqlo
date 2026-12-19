# @chaeco/sqlo 基础示例

一个可运行的示例程序，覆盖 `@chaeco/sqlo` 的公开接口：SQL 文件迁移、schema 定义与类型推导、CRUD、查询构造器、联表查询、事务、JSON 表结构、schema 差异分析与内省、多数据库（`ATTACH`）、多租户（`MultiSqlo`）、生产能力（错误分类、事务重试、在线备份）以及 raw 逃生舱。

<details open>
<summary><strong>架构图 · 基础示例的数据流</strong></summary>

```mermaid
flowchart TD
    App["src/index.ts"] --> Main["Sqlo 内存库"]
    Migrations["migrations 目录中的 SQL"] -->|db.migrate| Main
    Tags["src/tags.json"] -->|定义并同步 tags 表| Main
    Main --> Demo["模型读写、联表查询和事务"]
    Main -->|ATTACH| Audit["审计库 audit.db"]
    App --> Pool["MultiSqlo"]
    Pool --> Tenants["alice 和 bob 的独立租户库"]
    App --> Prod["文件库 prod.db"]
    Prod -->|备份| Backup["backup.db"]
```

主流程在内存中运行。示例另用临时文件演示三种不同的关系：同一连接附加审计库、不同租户使用独立数据库，以及从文件库生成可单独打开的备份。

</details>

## 目录结构

<details>
<summary>示例入口、表定义和迁移文件</summary>

```text
examples/basic/
├── src/index.ts            # 主示例程序
├── src/tags.json           # JSON 表结构定义（loadTableDefSync 演示）
├── migrations/             # SQL 迁移文件，按文件名排序执行
│   ├── 001_create_users.sql
│   └── 002_create_posts.sql
├── package.json            # 通过 file:../.. 引用本地 @chaeco/sqlo
└── tsconfig.json
```

</details>

## 运行

<details open>
<summary>构建本地库并运行示例</summary>

从 `examples/basic/` 目录开始：

```sh
# 1. 在仓库根目录构建库本体（示例通过 file:../.. 引用 dist/）
cd ../..
npm install
npm run build

# 2. 回到示例目录安装依赖并运行
cd examples/basic
npm install
npm start
```

`npm start` 先执行 `tsc -p tsconfig.json`，再用 `node dist/index.js` 运行编译产物。

</details>

## 覆盖的接口

<details>
<summary>示例步骤和对应 API</summary>

| 章节 | 内容 | 涉及的 API |
|---|---|---|
| 1 | 打开数据库 | `new Sqlo({ path })` |
| 2 | SQL 文件迁移 | `loadMigrationsSync`、`db.migrate` |
| 3 | Schema 定义与类型推导 | `db.define`、`RowOf`、`InsertOf` |
| 4 | CRUD | `insert`、`findById`、`findOne`、`findAll`、`update`、`delete` |
| 5 | 查询构造器（`where` 操作符、排序、分页、`pluck`） | `model.query()`、`where`、`orderBy`、`limit`、`offset`、`pluck`、`toSql` |
| 6 | 联表查询 | `join`、`select` |
| 7 | 事务（失败回滚，嵌套使用 SAVEPOINT） | `db.transaction` |
| 7b | JSON 表结构 | `loadTableDefSync` |
| 7c | Schema 差异分析（只生成语句与警告，不自动应用） | `schemaDiff`、`generateMigrationSql` |
| 7d | Schema 内省（读数据库中的真实结构再对比） | `reflectTableSchema`、`schemaDiff` |
| 7e | 多数据库（附加库、跨库模型、附加库迁移、`journalMode: 'WAL'`） | `db.attach`、`db.migrate({ schema })`、`db.detach` |
| 7f | 多租户（每用户独立数据库 + 基线迁移） | `MultiSqlo` |
| 7g | 生产能力：错误分类、事务重试、连接内省、在线备份 | `isBusyError`、`isConstraintError`、`db.transaction({ retry })`、`db.version`、`db.tableExists`、`db.databaseList`、`db.backup` |
| 8 | raw 逃生舱 | `db.raw()` |

</details>

## 运行环境

<details>
<summary>Node.js 版本、内存库与临时文件</summary>

- 主流程使用内存数据库（`:memory:`），进程结束即销毁。
- 附加库、租户库、文件库与备份共用本次运行新建的临时目录，正常运行完成后删除该目录。
- 需要 Node.js 22.x（从 22.18.0 起）或 24.4.0 及以上，无需 SQLite 实验标志，与主包要求一致。

</details>

## 对应主 README 章节

<details>
<summary>按主题查阅主文档</summary>

| 主题 | 章节 |
|---|---|
| 安装与版本要求 | [Install](../../README.md#install) |
| 最小可运行示例 | [Quick start](../../README.md#quick-start) |
| Schema DSL 与类型推导 | [API](../../README.md#api) 中的 `db.define(schema) => Model` |
| 查询与 WHERE 操作符 | [API](../../README.md#api) 中的 `QueryBuilder` 与 WHERE 表达式 |
| 迁移规则 | [API](../../README.md#api) 中的 `db.migrate(...)` 与迁移规则 |
| Schema 演进 | [API](../../README.md#api) 中的 `schemaDiff(...)` |
| 多数据库 | [API](../../README.md#api) 中的 `db.attach(...)` / `db.detach(...)` |
| 多租户 | [API](../../README.md#api) 中的 `MultiSqlo` |
| 错误处理 | [Errors](../../README.md#errors) |
| 行为与并发语义 | [Behavior](../../README.md#behavior) |

</details>
