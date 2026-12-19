# Changelog

本项目所有值得记录的变更都会汇总在此文件。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.9.0] - 2026-12-19

### Changed

- **Runtime compatibility:** use Node 22.18.0 or newer within 22.x, or Node 24.4.0 or later. Node 23 and Node 24.0–24.3 are unsupported. Previously declared Node 22.5 could not honor the same native connection, integer and constraint semantics. Upgrade Node before installing; no data migration is needed.
- **运行环境：** 最低版本收紧；请先升级 Node，再升级 Sqlo。以前仅因内置 SQLite 可导入而声明支持，不能保证外键、双引号或 64 位整数行为。

This release fixes attached-schema indexes and worker transaction lifetimes. Await nested transactions sequentially and discard their handles after their callbacks. No schema or stored-data migration is required.

### Fixed

- Published JavaScript source maps now embed the actual TypeScript sources, not intermediate JavaScript labeled as TypeScript; both entry points are checked during the build.

- 同步和异步模型共用按 schema 区分的索引名检查，识别仅大小写不同的冲突。定义失败不再占用索引名。
- 为附加库建索引时把 schema 名放在索引名前，修复模型同步和差异迁移产生的 SQLite 语法错误。
- 基础示例在正常完成后清理本次创建的数据库与备份临时目录。
- 异步事务的句柄与已绑定模型在回调结束后失效；拒绝彼此重叠的同级保存点以及子作用域运行时的外层操作，避免回滚到错误的保存点。
- 并发调用 AsyncSqlo.close() 共享同一个完成 Promise，关闭请求发出后不再接收新的外部工作。
- CI 对 Node 22.18.0 和 24.4.0 分别运行 SQLite 契约检查，并验证不支持的旧版本在打开数据库之前明确失败。


- **重复的 `run` 查询日志** — 0.8.1 的缓存失效修复在 `Sqlo#run()` 中留下了
  重复的 `#log` 调用；开启 `onLog` 时同一条 `run` 语句会收到两次事件。已移除，
  日志计数与 0.8.0 一致。
- **npm 包误带测试产物** — 发布包保留运行时、类型声明及文档，通过 `!dist/test` 排除编译测试。

## [0.8.1] - 2026-12-11

0.8.0 的发布在 Node 22 测试阶段失败，**未发布到 npm**；0.8.1 包含修复，
是可发布的版本。

### Fixed

- **Node 22 上预编译缓存未失效** — 缓存的 `SELECT *` 在 `ALTER TABLE` 后
  仍返回旧列清单（Node 24 会自动重编译，Node 22 不会）。`exec()` / `run()`
  现在识别 DDL 并清空语句缓存；迁移与 ATTACH/DETACH 也会清理。新增
  `statementCacheSize` 便于观察。通过 `raw()` 执行的 DDL 仍需手动
  `clearStatementCache()`。

## [0.8.0] - 2026-12-11

第二轮全项目审计：修复真实场景下会导致建表失败、租户数据串库、异步事务互相
吞写、索引静默缺失、分页 SQL 非法、查询结果错误的缺陷，并补上性能与类型层面
的改进。

### Fixed

- **`STRICT` + `WITHOUT ROWID` 建表失败** — 表选项现在以逗号分隔
  （`WITHOUT ROWID, STRICT`）；此前生成的 `STRICT WITHOUT ROWID` 是 SQLite
  语法错误。
- **复合主键无法建表 / `WITHOUT ROWID` 不可用** — 多列 `primaryKey` 现在生成
  表级 `PRIMARY KEY (a, b)` 约束，不再在每列上重复 `PRIMARY KEY`；
  `WITHOUT ROWID` 通常依赖复合主键，因此现在可正常创建与读写。
- **`offset()` 缺少 `limit()` 时生成非法 SQL** — 编译为 `LIMIT -1 OFFSET ?`；
  同时 `count()` 现在尊重 `limit()` / `offset()`，与该查询实际返回行数一致。
- **``where(sql`...`)`` 的 AND/OR 优先级泄漏** — 含顶层 `AND` / `OR` 的片段会
  自动加括号（简单谓词保持原样），不再把 `a AND (b OR c)` 变成
  `a AND b OR c` 而静默返回错误行。
- **异步事务可能合并** — 并发请求的 `db.transaction()` 不再以 SAVEPOINT 加入
  另一个请求已打开的事务；它会在 FIFO 队列中等待。此前 B 请求的「提交」会
  随 A 请求的回滚一起消失。事务身份改为 `AsyncLocalStorage` 中的唯一 id，
  泄漏到事务结束后的继续执行也不会误加入下一个事务。
- **MultiSqlo 租户共库** — `options.path` 不再覆盖每个租户的独立文件；
  `fileName()` 映射到同一文件的不同用户会直接报错，而不是共享一个数据库。
- **索引名跨表冲突被静默忽略** — SQLite 索引名按 schema 全局唯一，
  `CREATE INDEX IF NOT EXISTS` 会跳过第二个同名索引。`define()` 现在抛出
  明确错误。
- **显式 `journalMode: 'DELETE'` 不生效** — 日志模式持久化在文件中，此前显式
  要求 DELETE 仍停留在 WAL；现在会真正切回。
- **保存点泄漏** — 嵌套事务回滚现在执行 `ROLLBACK TO` 后再 `RELEASE`，长事务
  内反复失败不会无限累积 savepoint（同步与 worker 两侧）。
- **反射默认值导致 `schemaDiff` 假变更** — `DEFAULT NULL`、`CURRENT_TIMESTAMP`、
  `(datetime('now'))` 等现在以字面量或片段返回，并能与 ``sql`...` `` 默认值比较；
  引用对象的键顺序、`Date` 默认值也不再产生假差异。
- **`close()` 中断事务** — 事务中调用同步 `close()` 会抛出明确错误，而不是让
  外层 `COMMIT` 在重新打开的连接上失败。
- **异步 worker 参数绑定** — worker 同样把 boolean 归一化为 1/0（Node 22 的
  node:sqlite 不接受 boolean）；不可克隆参数（如函数）会立即 reject，不再泄漏
  pending 项。
- **迁移重名 / 空名** — 同步与异步 `migrate()` 均提前报错，不再让第二个同名
  迁移被静默跳过。
- **复合主键 `findById()`** — 单值查找在复合主键表上会抛错并提示使用
  `findOne({...})`，不再只匹配第一列而返回错误的行。
- **DDL / schema 校验补强** — `WITHOUT ROWID` 必须有主键；`STRICT` 拒绝
  `VARCHAR(255)` 等非 STRICT 类型；类型名不得夹带 `NOT NULL` 等约束关键字；
  `DEFAULT` 片段不得带参数；`references` 与索引名需为合法标识符。
- **`WITHOUT ROWID` + `AUTOINCREMENT`** — `define()` 与 DDL 生成阶段即报错，
  不再等到 `sync()` 才收到 SQLite 的模糊错误。
- **多索引迁移脚本缺少分号** — `schemaDiff` / `generateMigrationSql` 输出的
  每条索引语句以 `;` 结尾；此前两个新增索引拼在一起执行会报
  `near "CREATE": syntax error`。
- **表级 CHECK 顺序误报** — CHECK 约束按集合比较，重新排序不再触发
  “需要重建表”的警告。
- **反射被 SQL 注释误导** — `reflectTableSchema` 现在忽略 `--` 与 `/* ... */`
  注释里的 `STRICT` / `WITHOUT ROWID` / `AUTOINCREMENT` 关键词。
- **MultiSqlo 关闭健壮性** — 强制以 `open: true` 创建租户连接（`options.open`
  不再破坏基线迁移）；`closeAll()` 遇到无法关闭的连接会保留实例，方便调用方
  修复后重试，而不是把连接泄漏到池外。
- **反射缺少外键** — `reflectTableSchema` 现在通过 `PRAGMA
  foreign_key_list` 读取外键表/列与 `ON DELETE` / `ON UPDATE` 动作，
  `NO ACTION` 归一化为未设置，反射 → diff 不再把这些列误报为差异。
- **迁移漂移无检测** — `_sqlo_migrations` 新增 `checksum` 列（旧表自动 `ALTER
  TABLE` 补列）；修改已应用的迁移会抛 checksum mismatch，而不是静默保留旧
  结构。没有 checksum 的旧行会在下一次 `migrate()` 时回填。

### Added

- **预编译语句 LRU 缓存** — `statementCache` 选项（默认 128，0 关闭），同步连接与
  异步 worker 各自维护；`clearStatementCache()` 手动清空。基准中 5000 次重复查询
  从约 221ms 降到约 53ms。
- **类型层写入修正** — `ColumnInputValue` 允许 `BOOLEAN` 列写入 `true` / `false`；
  `INTEGER PRIMARY KEY` 在插入类型中可省略；`WITHOUT ROWID` 的所有主键列必填。
- **异步连接自省** — `AsyncSqlo` 新增 `isOpen`、`version()`、`tableExists()`、
  `attach()` / `detach()`、`databaseList()`，并在事务回调内拒绝 `close()` /
  `backup()`。
- **查询构建器片段投影** — `select()` / `groupBy()` 接受 ``sql`...` `` 片段（聚合、
  别名、表达式），参数按 SQL 出现顺序绑定。
- **`AsyncSqlo` 行为日志** — 新增与同步侧一致的 `onLog` / `logLevel`；查询、
  事务与连接事件在 worker 内产生并转发到主线程，`define` / `migrate` 在主线程
  产生。

## [0.7.1] - 2026-09-15

本次为 0.7.0 之后的构建 / CI 修复补丁：**运行时行为与 0.7.0 完全一致**，发布的
`dist/` 产物字节相同。

### Fixed

- **Windows 构建路径** — `scripts/rewrite-tests.mjs` 用 `new URL(...).pathname`
  拼接路径，在 Windows 上得到 `/D:/...`，最终解析成 `D:\D:\...` 并抛出 `ENOENT`，
  导致 Windows 上的 `npm test` 在构建阶段即中断。改用 `fileURLToPath` 取得真实
  平台路径。（`scripts/rewrite-dts.mjs` 有同样写法，已随死代码一并删除。）

### Changed

- **GitHub Actions 升级到 Node 24 运行时** — `actions/checkout@v7`、
  `actions/setup-node@v7`、`actions/upload-pages-artifact@v5`、
  `actions/deploy-pages@v5`，消除 Node 20 弃用告警。

### Removed

- **`scripts/rewrite-dts.mjs`** — 无任何引用的死代码。`rollup-plugin-dts` 已产出
  单个打包的 `dist/index.d.ts`，其中不含相对 `.ts` 引用，该脚本运行时为空操作。

## [0.7.0] - 2026-09-15

本次为一次全面审计后的修复版本，包含若干**破坏性行为变更**（见“Changed”），
发布前请阅读。

### Security

- **列类型进入 DDL 前强制校验** — 新增 `isSafeColumnType`：列类型必须是
  `[A-Za-z_][A-Za-z0-9_ ]*` 可选 `(n)` / `(n, m)` 的形式，`;`、引号、注释、
  越界括号等一律判为错误（此前仅告警），`validateSchema` 与 `columnDDL` 双层
  拦截，DDL 注入不再是可达路径。
- **`journalMode` 白名单校验** — 同步构造器此前可经该选项注入 PRAGMA；现在只
  接受已知的 journal mode，非法值立即抛错（异步侧原本已校验）。

### Fixed

- **事务提交失败导致深度损坏与静默丢数据（P0）** — 重写同步 `#transactionOnce`：
  事务深度只在 `COMMIT` / `RELEASE` 成功后复位，失败时先回滚再精确恢复深度；
  异步 worker 的 `txCommit` / `txRollback` 采用“先执行、成功才改深度、失败先回滚”
  并在主线程用 `commitStarted` 避免重复回滚。延迟外键导致的提交失败后，后续写入
  可正常持久化。
- **`WHERE` 条件退化为恒真（P0）** — 空操作符对象（`{}`）与操作符值全为 `undefined`
  的对象此前生成恒真条件，使带“必须存在 WHERE”保护的 `update()` / `delete()` 仍可
  全表生效；现在直接抛错。`Date` / `Map` / 类实例等非普通对象同样抛错并提示改用
  `sql` 片段。
- **异步 `insert(DEFAULT VALUES)` 并发返回错误行（P0）** — 删除基于全局
  `SELECT last_insert_rowid()` 的跨 RPC 竞态，统一改用语句自带的
  `run().lastInsertRowid`；并发插入各自返回正确行。
- **`AsyncSqlo` 将无关并发操作拉入当前事务（P1）** — 引入 `AsyncLocalStorage`
  标记事务上下文：只有从事务回调异步上下文发起的操作才加入事务，其它并发操作
  走 FIFO 排队，不再被他人回滚。
- **`migrate()` 不等待 async `up`（P1）** — 回调返回 thenable 时立即抛错（并吞掉
  孤立 rejection），不再“谎报已应用”；失败迁移不写入版本表。
- **多列 UNIQUE 反射丢失（P1）** — `reflect` 现在保留 `origin=u` 的多列唯一约束，
  `schemaDiff` 结果收敛。
- **空 WHERE group 破坏 AND/OR 对齐（P2）** — 生成条件前先过滤空组，操作符不再错位。
- **`ORDER BY` 片段参数丢失（P2）** — 片段参数现在按占位符位置正确绑定（此前被
  静默绑成 NULL）。
- **`migrationStatus()` 只读（P2）** — 同步与异步都不再以建表作为副作用。
- **`MultiSqlo` 迁移失败泄漏连接（P2）** — 引导失败时先 `close()` 再抛出。
- **`loadMigrations` 加载** — 异步路径统一用 `pathToFileURL`（跨平台 / `.cjs`），
  同步路径对 ESM 文件给出明确错误，不再是不透明的 `ERR_REQUIRE_ESM`。
- **反射 `STRICT` 判定大小写不敏感** — 匹配 SQLite 的实际语义。
- **`attach()` / `tableExists()` 标识符** — 拒绝带点数据库名与多义 `a.b.c`。

### Changed

- **破坏性：无法安全绑定的 WHERE 值改为抛错** — 依赖 `{ col: {} }` / `{ eq: undefined }`
  匹配全表、或把 `Date` 当条件的调用方需改用显式条件或 `sql` 片段。
- **破坏性：`AsyncSqlo` 事务加入语义收紧** — 仅事务回调自身异步上下文内的操作加入
  当前事务。
- **破坏性：`define()` 同名不再静默覆盖** — 连接按定义顺序保存全部模型，
  `syncAll()` 同步每一个定义（DDL 幂等），不再丢失早期定义。
- **多进程迁移竞态** — 同步与异步 `migrate()` 均改用 `BEGIN IMMEDIATE`，并在事务内
  二次核对已应用状态。
- **`MultiSqlo` 新增 `maxOpen`（默认 `100`）LRU 上限** — 超出上限时关闭并淘汰最近
  最少使用的连接；传 `Infinity` 保留旧的无限缓存行为。已淘汰连接的旧引用下次
  使用时抛错。

### Added

- **`baseColumns` — 连接级共享基础字段** — 在 `SqloOptions`（同步 `Sqlo`）与
  `AsyncSqloOptions`（`AsyncSqlo`）上新增 `baseColumns`：为连接一次性声明公共列
  （如 `id`、`created_at`），会在 `define()` 校验与生成 DDL 之前合并进每个
  schema，各表无需重复书写。合并后的列完整参与类型推导（`RowOf` / `InsertOf` /
  `PatchOf`），插入输入中基础字段保持可选（自增 / 默认值填充）；schema 中与
  基础字段同名的列会覆盖该表的基础定义。`MultiSqloOptions.options` 同样透传。

### Build

- **ESLint 接入** — 新增 flat config 与 `npm run lint`，CI 与发布流程都会执行。
- **跨平台构建** — `build` 脚本中的 `rm -rf` 替换为 `node scripts/clean.mjs`，
  并新增 macOS / Windows CI 矩阵，构建不再依赖 POSIX shell。
- **CI 矩阵扩展** — Node 22 / 24 × Linux / macOS / Windows（macOS、Windows 仅
  在 Node 24 上运行）。
- **迁移加载器兼容现代 Node** — `loadMigrationsSync` 现在同时映射
  `ERR_REQUIRE_ESM`（Node < 22.12）与 `ERR_REQUIRE_ASYNC_MODULE`（现代 Node
  用 `require()` 加载带顶层 await 的 ESM 时的报错码）。

### Tests

- **`test/robustness.test.ts` — 真实场景回归（15 条）** — 多进程迁移竞态（同步 /
  异步各两个子进程，断言恰好一个应用）、worker 引导失败 fail-fast、迁移加载器
  ESM 处理、`open()` 重开重放非默认 `journalMode`、故障注入（损坏库 → `file is
  not a database`；只读库 → `attempt to write a readonly database`），以及种子化
  安全 fuzz（列类型 / 标识符 / WHERE 值各 4000 次，断言不可注入）。
- **并发迁移者二次核对（确定性）** — 由独立连接在 `BEGIN IMMEDIATE` 中提交版本行，
  使迁移者在写锁上阻塞后走事务内二次核对分支，同步与异步两条路径都被覆盖。
- **覆盖率门槛进 CI** — `npm run test:coverage` 设行 / 分支 / 函数 = 99 / 94 / 98；
  当前实测 **行 99.76% / 分支 95.07% / 函数 98.99%**，仅剩两处故意不可达的防御分支
  （`UNREACHABLE_EXECUTOR.prepare` 与 worker 未知 op 兜底）。
- **`npm run bench` 微基准** — 手动运行、不进 CI；覆盖 SQL 构建、单事务插入、
  `insertMany` 与 200 行查询。

## [0.6.0] - 2026-09-04

### Added

- **`Sqlo.open()` — 延迟打开与重开连接** — 构造时传 `{ open: false }` 推迟建立连接（此刻不执行任何 PRAGMA），调用 `open()` 激活；也用于 `close()` 后按构造路径重开（文件库数据持久，`:memory:` 不持久）。幂等：对已打开连接调用是无操作。重开时重新应用 `busyTimeout` / `journalMode` 两个连接级 PRAGMA，与构造时打开行为一致。

### Fixed

- **`busyTimeout` 实际默认值与文档一致（0 → 5000ms）** — README 一直写默认 5000，代码实际是 `?? 0`（SQLite 原生 fail-fast：并发写入立即抛 SQLITE_BUSY）。现在同步侧与 AsyncSqlo 的真实默认均为 5000ms；显式传 `0` 保留原生行为。AsyncSqlo 同时修复了显式传 `{ busyTimeout: undefined }` 穿透 spread 使兜底失效的缝隙（此前 worker 会静默落到 SQLite 原生 0，与同步侧不一致）。
- **`open: false` 构造不再立即抛错** — 构造函数此前在 `open: false` 时仍无条件执行 `PRAGMA busy_timeout`，而 node:sqlite 对未打开连接的 `exec` 直接抛 `database is not open`，导致该选项事实上不可用。现在 PRAGMA 与连接日志只在真正打开时执行。
- **`isBusyError` 不再误报 SQLITE_LOCKED** — 消息回退匹配从 `/locked/i` 收窄为仅 `database is locked`（SQLITE_BUSY 文本）；`table X is locked` 是 SQLITE_LOCKED（不同条件，重试无意义），此前会被误判为 busy 并触发无意义的重试。
- **`insert` / `update` 跳过显式 `undefined` 值** — 显式 `undefined` 视为「未提供」（与 `InsertOf` / `PatchOf` 类型语义一致），不再是 node:sqlite 拒绝绑定的不透明 TypeError；全为 `undefined` 的 patch 是返回 0 的无操作。
- **布尔值绑定** — `BOOLEAN` 是本 ORM 文档化列类型（按 SQLite 类型亲和存为 INTEGER），但 node:sqlite 拒绝绑定 boolean。现在在绑定边界统一将 `true` / `false` 归一化为 `1` / `0`——insert、update、where 子句全路径生效。
- **`count()` / `count` 返回纯 number** — `readBigInts: true` 时驱动返回 bigint，现在统一 `Number()` 归一化（COUNT 在实际使用中不会超出安全整数范围），同步 QueryBuilder 与 AsyncModel 一致。
- **MultiSqlo 崩溃自愈** — 迁移改为无条件幂等重放（版本表记录已应用项，对已迁移库是无操作），自愈上次运行在迁移完成前崩溃留下的库文件——旧的 `existsSync` 检查恰好在那种情况下永久跳过迁移。
- **同步 `transaction()` 拒绝 async 回调** — 传入 async 函数此前静默失效：回调返回 Promise 后事务已提交，await 之后的语句运行在事务外。现在立即抛 `TypeError` 并提示改用 `AsyncSqlo.transaction()`。
- **迁移失败时回滚自身不再掩盖原始错误** — 回滚语句本身失败（如失败语句已中止事务）时不再吞掉原始错误。

### Changed

- **DDL / 查询生成层校验收紧（运行时防线）** — TypeScript 只能约束编译期，运行时调用方可能传入任意字符串：
  - `collate` 必须是合法 SQL 标识符（此前可注入 DDL）
  - 索引 `direction` 与 `orderBy` 方向仅接受 ASC / DESC（大小写不敏感），非法值抛错
  - `in` / `notIn` / `between` 操作符值必须是数组，`between` 必须是二元组，非法输入带明确错误消息抛出（此前静默产出错误 SQL 或绑定异常）
- **`reflectTableSchema` 关键字检测剥离字符串与引号标识符** — 表名/默认值文本含 `STRICT`、`WITHOUT ROWID`、`AUTOINCREMENT` 字样不再产生误报；`parseDefaultLiteral` 补齐科学计数法与 `.5` 形式。
- **`schemaDiff` 识别「带非 NULL 默认值的外键列」为需重建** — SQLite 不允许 ALTER TABLE 添加此类列。
- **`insertMany` 校验 `chunkSize`** — 非正整数立即抛错（此前 `0` / 负数 / 非整数会死循环或产生错误分块）。
- **AsyncSqlo 事务语义对齐同步侧** — 事务打开期间，db 级操作（包括 await 的 db 绑定模型调用）加入当前事务（连接语义），而非排队在 FIFO 通道后面导致死锁；`tx.model()` 仍是无歧义的推荐用法。worker 死亡后所有后续操作快速失败而非永久挂起。
- **CI 不再重复构建** — `npm test` 已内含全量构建，移除独立的 Build 步骤。

### Tests

- **322 个测试**（0.5.0 为 269）：
  - busyTimeout 四态（显式值 / `undefined` 穿透 / 省略 / 显式 0）、worker 内 journalMode PRAGMA
  - `open: false` 延迟打开、`open()` 重开与幂等、PRAGMA 重放
  - 布尔绑定全路径、`undefined` 插入/更新跳过、空 patch 无操作
  - DDL 标识符安全（collate 注入拒绝、非法索引方向）、`in`/`between` 非法输入
  - MultiSqlo 崩溃自愈与重复访问不重复迁移
  - AsyncSqlo 事务内 db 绑定模型加入事务（无死锁）、嵌套事务 SAVEPOINT、worker 终止后错误传播
  - `count()` bigint 归一化、`chunkSize` 校验、async 回调拒绝

## [0.5.0] - 2026-09-01

### Added

- **AsyncSqlo 轻量执行器重构：完整 ORM 面镜像为异步类** — 架构从「worker 持有完整 Sqlo 实例、全量转发」改为「大脑在主线程、双手在 worker」：所有类型与查询构建逻辑留在主线程（纯函数、零阻塞），worker 仅作为远端连接执行最终 SQL。新增 `AsyncModel<Row, Insert, Patch>`（由 `AsyncSqlo#define()` 创建，覆盖 insert / insertMany / findById / findOne / findAll / update / delete / deleteAll / count / exists / query）与 `AsyncQueryBuilder<Row>`（流式 SELECT 构造器，链式同步、终结调用一次 RPC，支持 distinct / join 系列 / orWhere / raw / groupBy / orderBy / limit 等）。
- **异步事务：显式 `tx` 句柄** — `db.transaction(async (tx) => {...})` 回调接收显式句柄：经 `tx.model(...)` 获得绑定到该事务的模型类型安全副本，事务内操作不会被其他工作交错；`db` 绑定的模型会串行排在运行中的事务之后；嵌套事务用 `tx.transaction(async (inner) => {...})`（SAVEPOINT）。`{ retry }` 走真实的异步退避（`setTimeout`），非 busy 错误立即抛出。
- **异步迁移面** — `db.migrate(migrations, { schema })` 支持与同步侧一致的按迁移独立事务语义。
- **导出面扩充** — `index.ts` 新增导出 `AsyncModel` / `AsyncQueryBuilder` / `AsyncExecutor` / `AsyncTransaction` 类型。

### Fixed

- **同步事务 busy 退避在打包产物中失效（发布产物级 bug）** — `dist/index.js` 中的退避自旋此前使用空体 `while` 循环实现，rollup tree-shaking 把空体循环当作无副作用语句从 bundle 删除，导致 `retry: N` 在锁释放前瞬间耗尽重试次数而抛 BUSY。现改为 `Atomics.wait` 同步睡眠（有副作用调用，不会被 tree-shake），发布产物退避真实生效——集成测试实测 `retry: 5` 从 1.8ms 变为完整走完 50/100/200/400/800ms 退避后成功。

### Changed

- **AsyncSqlo 全类接口文档同步** — README 英文版与中文版补全新 ORM 面镜像的示例（define / syncAll / CRUD / query 链式 / 显式事务句柄 / migrate）与类表（`AsyncModel`、`AsyncQueryBuilder`）。

### Tests

- **269 个测试**（此前 254）：
  - **真实场景端到端集成测试**（`test/integration.test.ts`）——博客 CMS 在真实文件库（非 `:memory:`）上的完整生命周期：持久化重开、迁移、CRUD、联表查询、事务回滚、外键级联、MultiSqlo、attach、备份、日志、异步场景与 busy retry。
  - **AsyncQueryBuilder 缺口补齐**——join / leftJoin / rightJoin / fullJoin / distinct / orWhere / raw 纯同步 toSql 断言。
  - **事务边界**——insertMany 外层回滚、retry 耗尽后仍抛 busy、非 busy 错误不重试、并发不交错。
  - **构造选项**——readBigInts 透传 worker、FK 关闭警告 `SQLO_FOREIGN_KEYS_DISABLED`。
  - **三个低风险缺口**——`Sqlo.prepare()` 直接断言、同步 `Model.update({})` 空 patch 返回 0、`AsyncSqlo.terminate()` 停止 worker。

## [0.4.0] - 2026-08-28

### Added

- **Schema 注释（纯文档元数据）** — `TableDef.comment`（表级）与 `ColumnDef.comment`（列级）接受自由文本注释，只存在于 schema 定义中，适合配置驱动 / 多租户场景的自我文档化与数据字典生成。SQLite 无注释语法，故三个边界明确：不进入 DDL、`schemaDiff()` / `generateMigrationSql()` 忽略（仅改注释不会触发 changedColumns / 表重建）、`reflectTableSchema()` 无法回读；JSON 表定义天然透传。

### Changed

- **`loadTableDefSync()` 加载时即校验 schema** — 校验层 `validateSchema` / `schemaHasReferences` 从 `core/sqlo.ts` 迁移至 `src/schema/validate.ts`，与 `db.define()` 共用同一校验器。JSON 表定义的结构性错误（列缺 `type`、索引指向未知列、重复索引名等）在加载瞬间带文件路径抛出，而非延迟到 `define()`；非标准类型名仍保持 warning 不抛（SQLite 类型亲和语义不变）。

### Fixed

- **根 `tsconfig.json` 孤儿 NodeNext 配置修复** — 根配置曾是无人消费的 `moduleResolution: node16` 配置，IDE 默认加载后对无扩展名相对导入报 TS2835，并级联产生 TS18046「`'x'` is of type `'unknown'`」幽灵错误；现对齐真实构建链（`moduleResolution: bundler` + `allowImportingTsExtensions`），严格选项全部保留。

### Tests

- **206 个单元测试**，新增覆盖：列级 / 表级 comment 不进 DDL、diff 忽略 comment 变更、JSON 透传、Row 类型不含 comment、名为 `comment` 的合法列、JSON 加载即校验与 warning 语义、表级 comment 编译期 string 强制。

## [0.3.2] - 2026-08-19

### Changed

- **构建系统 → Rollup** — 源码入口改为单一 ESM bundle（`dist/index.js` + `dist/index.d.ts`），异步 worker 独立产出 `dist/async-worker.js`；测试改用独立 `tsc` 编译到 `dist/test`。源码相对导入不再需要 `.ts` 后缀，`moduleResolution` 为 `bundler`。发布产物从 `dist/src/*` 变为 `dist/index.js`（`exports` 已同步更新）。

## [0.3.1] - 2026-08-14

### Fixed

- **`Model.update()` / `Model.delete()` 不再字符串截取** — 两个方法此前通过 `sql.indexOf(' WHERE ')` 从完整 SELECT 中切片提取 WHERE 子句；`QueryBuilder` 现暴露公开的 `buildWhere()` 返回 `{ clause, params }`，Model 直接复用，彻底消除条件中包含 `" WHERE "` 子串时的截取风险。
- **`#ensureOpen()` 与 `raw()` 逃生舱一致** — 现在同时检查底层 `DatabaseSync.isOpen`。若用户通过 `db.raw().close()` 在外部关闭连接，后续调用会抛出清晰的 "Database connection is not open." 而非 node:sqlite 的原生晦涩错误。

### Changed

- **网站对齐统一模板** — `website/` 落地页同步为 Chaeco 统一深色终端模板，终端演示改为 JSON 配置驱动（`#terminalSteps`），风格与其余项目完全一致。

## [0.3.0] - 2026-08-14

### Added

- **生产能力：错误分类、事务重试、分块插入、连接内省、在线备份**（生产场景深度思考落地）
  - **错误分类**（`src/core/error.ts`）：`isBusyError(e)` / `isConstraintError(e)` 类型守卫 + `SQLITE` 结果码常量。node:sqlite 所有错误 `code` 都是 `ERR_SQLITE_ERROR`，但 `errcode` 携带 SQLite 扩展结果码（busy=5、constraint=19，含扩展位 `& 0xff` 处理）；Sqlo 不包装错误（保持薄封装），提供识别工具
  - **`db.transaction(fn, { retry })`**：SQLITE_BUSY 时指数退避（50/100/200ms…）重跑整个事务；嵌套事务永不重试；非 busy 错误立即抛出
  - **`model.insertMany(rows, { chunkSize })`**：分块插入，每块独立事务，写锁持有时间和内存有界
  - **连接内省**：`db.isOpen`（DatabaseSync 透传）、`db.version`（`sqlite_version()`）、`db.databaseList()`（main + 附加库的 name/file，归一化 PRAGMA database_list 行）、`db.tableExists(name)`（支持 `schema.table`，查对应 schema 的 sqlite_master）
  - **`db.backup(targetPath)`**：`VACUUM INTO` 在线一致性备份（参数绑定路径），内存库也可持久化到磁盘
  - **`model.deleteAll()`**：显式全表清空（delete() 强制 WHERE 的逃生舱）
  - **行为日志窗口**（`SqloOptions.onLog` + `logLevel`）：所有操作可观察——`query`（exec/all/get/run，含**完整暴露**的绑定参数，脱敏由调用方负责）、`transaction`（BEGIN/COMMIT/ROLLBACK/SAVEPOINT/重试）、`schema`（define）、`connection`（open/close/attach/detach/backup）、`migrate`（applied/pending/failed）。默认 `logLevel: 'warn'`，`'debug'` 观察每条查询；`onLog` 抛异常不会破坏数据库操作。`LogEntry`/`LogEvent`/`LogLevel` 类型公开导出
  - **196 个单元测试**（`node --test`），覆盖行 **97.72%** / 分支 **91.76%** / 函数 **94.09%**；`sqlo.js`、`sql.js`、`ddl.js`、`error.js`、`logging.js`、`multi-sqlo.js` 等 100% 行覆盖。测试审计补齐：`rightJoin`/`fullJoin`/`join(INNER)`/`leftJoin`、空 `IN []`、count 分组子查询、where 字符串参数、`quoteTable` 别名、`sql\`\`` 非 tag 调用抛错、`busyTimeout`、表名校验、DEFAULT 含参数抛错、`.cjs` 单对象迁移加载

### Changed

- 包名从 `sqlo` 改为 scoped 包名 **`@chaeco/sqlo`**（package.json / package-lock.json / 两份 README 同步更新）
- README 完整重写：对齐实际 API，覆盖 Quick start / schema / CRUD / 查询构造器 / 迁移 / 异步封装 / 原始访问 / 设计原则 / 生产场景

### Fixed

- 修复 `node:sqlite` 返回 null-prototype 行对象导致的 `deepEqual` 断言失败与 DX 问题（ORM 层归一化为普通对象）
- 修复 LIMIT / OFFSET 未参数化的问题（改为绑定参数）
- 修复可空列无法显式插入 `null` 的类型缺陷（`InsertOf` 类型联合包含 `null`）
- 修复 Node 24 下 `node --test` 不接受目录路径的问题（改用 glob）
- 修复 `run()` 结果 `changes` / `lastInsertRowid` 为 `number | bigint` 的强制转换
- **修复 `having()` 生成 `WHERE` 而非 `HAVING` 的问题**（`#buildWhereClauses` 现支持关键字参数）
- 修复示例项目 `examples/basic` 的 `node:*` 类型解析（本地安装 `@types/node` + tsconfig 显式 `types: ["node"]`）
- **`insertMany()` 改为原子事务**（`Executor` 新增可选 `transaction`，Sqlo 实现；支持在外层事务中通过 SAVEPOINT 嵌套）——修复批量插入半写入问题
- **`migrate()` 支持在外层 `transaction()` 内运行**（复用 `#txDepth` 走 SAVEPOINT，不再裸 `BEGIN` 冲突）
- **`schemaDiff()` 检测表级选项变更**（`strict` / `withoutRowId` / 表级 `checks` 变化加入 warnings）
- **`first()` / `pluck()` 不再污染 builder 状态**（终结操作在状态副本上进行，builder 可复用）
- `AsyncSqlo.run()` 返回类型与同步版统一（`changes: number | bigint`）
- `Model.exists()` 改用 `LIMIT 1` 查询，大表性能更优
- **日志回调重入保护**：`onLog` 执行期间触发的嵌套日志事件被丢弃，杜绝回调内执行数据库操作导致的无限递归（实测深度从 2296 降到有界）——日志只允许观察，不允许触发超出框架权限的事件

## [0.2.0] - 2026-08-14

### Added

- **`journalMode` 连接选项**（`SqloOptions`）：`'WAL'` / `'DELETE'` / `'TRUNCATE'` / `'PERSIST'` / `'MEMORY'` / `'OFF'`，构造器自动执行 `PRAGMA journal_mode`（WAL 持久化到库文件），与 `busyTimeout` 同为常用连接设置的一等公民
- **`SqliteType` 类型约束**（`src/schema/types.ts`）：`ColumnDef` 默认约束为已知 SQLite 类型名（拼错编译期提示），同时 `TableDef` 允许自定义类型名（SQLite 类型亲和，如 `UUID` / `JSON` / `VARCHAR(255)`），运行时对非标准类型名发一次性 `SQLO_SCHEMA_WARNING` 警告而非报错

- **Sqlo 核心类**（`src/core/sqlo.ts`）
  - 基于 Node.js 内置 `node:sqlite` 的 `DatabaseSync` 薄封装，零第三方原生依赖
  - 同步优先 API：`exec` / `all` / `get` / `run`
  - `raw()` 逃生舱，直接暴露底层 `DatabaseSync` 实例
  - 事务支持：`transaction(fn)`，嵌套事务自动使用 SAVEPOINT / RELEASE
  - 行归一化：`all` / `get` / `prepare` 返回普通对象（node:sqlite 的行是 null-prototype）
  - `migrate()` / `migrationStatus()`：迁移执行与状态查询

- **Schema 驱动的类型系统**（`src/schema/types.ts`）
  - 纯对象 schema 驱动 TypeScript 类型推导：`RowOf` / `InsertOf` / `PatchOf`
  - JS ↔ SQLite 类型映射覆盖全部存储类别（INTEGER / REAL / TEXT / BLOB / NUMERIC 等）
  - 可空性推导：未标 `notNull` 的列在插入参数类型中显式包含 `null`
  - `WhereExpr` / `WhereOps` 操作符类型（`eq` / `ne` / `gt` / `gte` / `lt` / `lte` / `like` / `in` / `between` / `isNull` 等）

- **DDL 生成**（`src/schema/ddl.ts`）
  - `tableDDL`：CREATE TABLE 生成，支持主键、自增、外键引用、列级/表级 CHECK
  - `indexDDLs`：CREATE INDEX 生成，支持唯一索引、部分索引、升降序列
  - DDL 中拒绝绑定参数（DEFERRED、CHECK、部分索引 WHERE 不能含占位符）

- **JSON 表结构**（`src/schema/json.ts`）
  - `loadTableDefSync(path)`：从 JSON 文件加载表定义，走与对象字面量相同的 `define()` 校验
  - `check` / `checks` / 部分索引 `where` 现接受 `SqlFragment | string`（纯 SQL 字符串），JSON 可表达

- **Schema 演进分析**（`src/schema/diff.ts`）
  - `schemaDiff(from, to)`：对比两张表定义，产出 `addedColumns` / `removedColumns` / `changedColumns` / `addedIndexes` / `removedIndexes`
  - 安全语句：`ALTER TABLE ADD COLUMN`、`CREATE INDEX IF NOT EXISTS`、`DROP INDEX`
  - 警告项：列类型/约束变更、删列、新增 PRIMARY KEY/UNIQUE 列、无默认值 NOT NULL 列（需手写重建表迁移）
  - `generateMigrationSql(from, to)`：生成可保存为 `.sql` 迁移文件的文本（含人工审查提示）
  - 保持 #30 原则：只做差异分析辅助，永不自动应用 schema 变更

- **Schema 内省**（`src/schema/reflect.ts`）
  - `reflectTableSchema(db, table)`：从数据库读取**实际**表结构（列/类型/可空/默认值/主键/自增/UNIQUE/索引/strict/withoutRowId）
  - 与 `schemaDiff` 组合成真实工作流：数据库旧结构 vs 代码新 schema → 生成迁移 SQL（无需手动维护旧 schema 副本）

- **外键约束默认开启**
  - `enableForeignKeyConstraints` 默认值改为 `true`，声明的 `ON DELETE` / `ON UPDATE` 动作真正生效
  - 显式关闭且 schema 含 `references` 时发出一次性警告（`SQLO_FOREIGN_KEYS_DISABLED`）

- **`findById` 支持字符串主键**
  - 类型签名放宽为 `number | bigint | string`，TEXT/UUID 主键可直接使用（运行时本已支持）

- **多数据库支持**（ATTACH / DETACH）
  - `Sqlo.attach(path, name)`：把额外 SQLite 库挂载到同一连接，文件路径参数绑定、schema 名标识符校验后内联
  - `Sqlo.detach(name)`：卸载已附加库
  - `db.define({ name: 'schema.table' })`：跨库模型定义（表名校验支持可选 schema 前缀）
  - `reflectTableSchema` 跨库适配（`PRAGMA schema.table_info` / 按 schema 查 `sqlite_master`）
  - 跨库 CRUD / 联表 / 内省 / 迁移均可用
  - **`db.migrate(migrations, { schema })`**：每个附加库独立的版本化迁移历史（版本表建在目标 schema 内）
  - 文档明确边界：不支持跨库外键、跨库提交非原子、最多 10 个附加库、非租户隔离

- **多用户数据库（多租户隔离）**（`src/core/multi-sqlo.ts`）
  - `MultiSqlo`：按 `userId` 路由到独立的 `Sqlo` 实例，每用户一个数据库文件，数据完全隔离
  - 首次访问自动创建库文件 + 应用基线迁移（已存在库不重复迁移）
  - 实例缓存复用；`close(userId)` / `closeAll()` 管理连接生命周期
  - 安全：`userId` 按 `^[A-Za-z0-9][A-Za-z0-9._-]*$` 校验防路径穿越；`fileName` 自定义命名策略

- **安全 SQL 组合**（`src/query/sql.ts`）
  - `sql\`...\`` 标签模板：插值自动变 `?` 占位符并收集参数
  - `sql.ident()` / `quoteIdent` / `quoteTable`：标识符自动加引号并校验
  - `raw()` / `isFragment` / `isIdent`：手动片段与类型守卫

- **流式查询构造器**（`src/query/query-builder.ts`）
  - `where` / `orWhere` / `having` / `groupBy` / `orderBy` / `limit` / `offset`
  - `join` / `leftJoin` / `rightJoin` / `fullJoin`
  - `select` / `distinct` / `count` / `first` / `all` / `pluck`
  - `toSql()`：查看编译后的 SQL 与参数
  - **全部生成的查询使用参数绑定，从不字符串拼接 SQL**

- **Model 层**（`src/model/model.ts`）
  - `insert` / `findById` / `findOne` / `findAll` / `all`
  - `update(patch, where)` / `delete(where)`：**强制要求 WHERE 条件**，防止误操作全表
  - `count` / `exists` / `query`
  - `sync()`：显式建表，永不自动建表

- **SQL 文件迁移**（`src/migration/migration.ts`）
  - `loadMigrationsSync(dir)`：同步加载 `.sql` / `.js` / `.cjs`
  - `loadMigrations(dir)`：异步加载，支持 `.mjs`
  - 迁移按名称记录到内部 `_sqlo_migrations` 版本表，重复执行是空操作
  - 每个迁移独立事务，失败自动回滚

- **可选异步封装**（`src/async/`）
  - `AsyncSqlo`：基于 `worker_threads`，数据库操作移出主线程，避免事件循环阻塞
  - 诚实声明：底层 SQLite 仍同步、单写者；不模拟并发

- **工程基础设施**
  - TypeScript 严格模式（`exactOptionalPropertyTypes` / `noUncheckedIndexedAccess` 等）
  - 源码按职责分组：`core` / `schema` / `query` / `model` / `migration` / `async`
  - 源码相对导入使用 `.ts` 后缀 + `rewriteRelativeImportExtensions`，产物自动改写回 `.js`
  - `scripts/rewrite-dts.mjs`：修复 `.d.ts` 声明文件中的导入后缀
  - tsconfig 显式声明 `types: ["node"]`，消除编辑器对 `node:*` 模块的解析歧义
  - `node:*` 内置模块一律静态导入，禁止 `await import('node:fs/promises')` 动态导入（`loadMigrations` 已改为顶层静态导入）
  - **`dist/src` 构建产物提交到仓库**：JS 项目可直接 `npm install github:chaeco/sqlo` 或 clone 后使用，无需构建步骤（`dist/test` 为测试编译产物，不入库）
  - **GitHub Actions 三套 workflow**：`ci.yml`（测试矩阵）、`pages.yml`（website 变更自动部署 GitHub Pages）、`publish.yml`（`v*` tag 触发 npm 发布）
  - **示例项目**（`examples/basic/`）：独立可运行的 TS 项目，演示 SQL 迁移 / schema / CRUD / 查询构造器 / 联表 / 事务 / raw / JSON 表结构 / schema 演进与内省 / 多数据库（含 `journalMode: 'WAL'`）/ 多用户隔离
  - 英文 README + 中文 README（`README.zh-CN.md`）+ CHANGELOG 文档体系，含完整 API 参考
  - **`journalMode` 连接选项**（`SqloOptions`）：`'WAL'` / `'DELETE'` / `'TRUNCATE'` / `'PERSIST'` / `'MEMORY'` / `'OFF'`，构造器自动执行 `PRAGMA journal_mode`（WAL 持久化到库文件），与 `busyTimeout` 同为常用连接设置的一等公民
  - **`SqliteType` 类型约束**（`src/schema/types.ts`）：`ColumnDef` 默认约束为已知 SQLite 类型名（拼错编译期提示），同时 `TableDef` 允许自定义类型名（SQLite 类型亲和，如 `UUID` / `JSON` / `VARCHAR(255)`），运行时对非标准类型名发一次性 `SQLO_SCHEMA_WARNING` 警告而非报错
  - **150 个单元测试**（`node --test`）覆盖全部核心模块，包括 `AsyncSqlo` worker 封装、JSON 表结构、schema 差异分析/内省、多数据库与附加库迁移、多用户隔离、`journalMode` 与类型约束
