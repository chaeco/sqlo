# AGENTS.md

Orientation for a coding agent working in the `@chaeco/sqlo` repository: a synchronous, SQLite-only ORM for Node.js built on the built-in `node:sqlite` module, developed in TypeScript, bundled to `dist/` with Rollup.

## Path map

| Path | Responsibility | Entry points |
|---|---|---|
| `src/core/` | Connection lifecycle and cross-cutting runtime: the `Sqlo` class (open/close, PRAGMAs, `all`/`get`/`run`/`exec`, prepared-statement LRU, transactions with retry, `ATTACH`/`DETACH`, `define`/`syncAll`, `migrate`/`migrationStatus`, `backup`), `MultiSqlo` per-tenant pool, SQLite error classification (`isBusyError`, `isConstraintError`, `SQLITE`), opt-in behaviour logging, boolean-to-1/0 bind normalisation. | `sqlo.ts`, `multi-sqlo.ts`, `error.ts`, `logging.ts`, `bind.ts` |
| `src/model/` | Typed CRUD on one table: `Model` (`sync`, `insert`, `insertMany`, `findById`, `findOne`, `findAll`, `all`, `update`, `delete`, `deleteAll`, `count`, `exists`, `query`) plus the pure insert helpers shared with the async layer (`validateKeys`, `pkColumns`, `buildInsertSql`, `resolveAfterInsertSql`). | `model.ts` |
| `src/query/` | `QueryBuilder` (SELECT compilation and execution, where/orWhere/join/group/having/order/limit/offset, `toSql`, `buildWhere`, `buildFirstSql`, `buildCountSql`, `buildPluckSql`) and safe SQL composition (`sql` tagged template, `raw`, `quoteIdent`, `quoteTable`, `isFragment`, `isIdent`). | `query-builder.ts`, `sql.ts` |
| `src/schema/` | Schema DSL types and type inference (`types.ts`), validation (`validate.ts`), DDL generation (`ddl.ts`), diffing and migration text (`diff.ts`), `PRAGMA`-based introspection (`reflect.ts`), JSON table definitions (`json.ts`). | `types.ts`, `ddl.ts`, `diff.ts`, `reflect.ts`, `validate.ts`, `json.ts` |
| `src/migration/` | Version-table SQL, migration checksum (`sha256(name \0 up \0 down)`), pending computation, and the file loaders `loadMigrationsSync` / `loadMigrations`. | `migration.ts` |
| `src/async/` | Worker-thread mirror of the ORM: `AsyncSqlo` (RPC dispatch lane, transaction ids via `AsyncLocalStorage`, async retry), `AsyncModel` / `AsyncQueryBuilder` (main-thread SQL compilation, one RPC per terminal call), and `async-worker.ts` (stateful worker owning `DatabaseSync`, its own statement cache and transaction depth). | `async.ts`, `async-model.ts`, `async-worker.ts` |
| `src/index.ts` | The single public entry point. Every supported export is listed here; adding an export anywhere else does not make it public. | `index.ts` |
| `test/` | `node:test` suites, compiled by `tsconfig.test.json` into `dist/test/` before running. | — |
| `examples/basic/` | Runnable example program that consumes the built package through `file:../..`. | `src/index.ts` |
| `scripts/` | Build/clean/bench helpers plus `build-llms.mjs`, which regenerates `llms-full.txt`. | `build-llms.mjs` |
| `dist/` | Build output, committed to the repository and published to npm. Never edit by hand. | — |

## Commands

| Command | Effect |
|---|---|
| `npm install` | Install dev dependencies (`node_modules/` is not committed). |
| `npm run build` | Clean `dist/`, bundle with Rollup, typecheck test sources, rewrite test imports. Required before `npm test`. |
| `npm test` | `npm run build`, then `node --test "dist/test/**/*.test.js"`. |
| `npm run test:coverage` | Tests plus the coverage gate: lines 99, branches 94, functions 98. |
| `npm run typecheck` | `tsc --noEmit -p tsconfig.build.json`. |
| `npm run lint` | ESLint over the repository. |
| `npm run bench` | Local micro-benchmarks; not part of CI. |
| `npm run docs:llms` | Regenerate `llms-full.txt` from the fixed file list in `scripts/build-llms.mjs`. |
| `npm run docs:llms:check` | Exit 1 when `llms-full.txt` is stale (same as `node scripts/build-llms.mjs --check`). |
| `npm run docs:readme` | Validate `README.md` and `README.zh-CN.md` against the shared five-package README template: section order, fixed table headers, API heading shape, EN/ZH parity. |
| `node -e "..."` / a scratch `.mjs` file | Drive the built library directly: `import { Sqlo } from './dist/index.js'`. |

## Conventions

| Area | Rule |
|---|---|
| Module system | ESM only (`"type": "module"`). Use `import`/`export`, `node:` prefixes for built-ins. |
| Language | TypeScript with `strict` and `exactOptionalPropertyTypes`; no `any` in public signatures. |
| Public surface | Add exports to `src/index.ts` explicitly; type-only exports go in the `export type { ... }` block. |
| SQL values | Never concatenate values into SQL. Bind through `?`; quote identifiers with `quoteIdent`. |
| Errors | Throw `Error` with an actionable message and no error codes of our own; SQLite failures surface as `node:sqlite` errors carrying `errcode`/`errstr` and `code: 'ERR_SQLITE_ERROR'`. Warnings use `process.emitWarning(message, { code: 'SQLO_*' })`. |
| Tests | One `test/<area>.test.ts` per source area; tests import from `../src/...` and run against `dist/`. Behaviour changes need a test in the matching file. |
| Docs | `README.md` and `README.zh-CN.md` must stay information-equivalent; `llms.txt` and `AGENTS.md` list every public export. |
| Comments | Explain why a rule exists (a bug it prevents), not what the line does. |
| Formatting | Match the surrounding file: 2-space indent, single quotes, semicolons, trailing commas. |

## Gotchas

| Gotcha | Why it matters |
|---|---|
| `dist/` is generated | It is committed and published. Editing it is reverted by the next `npm run build`. Change `src/` and rebuild. |
| `npm test` rebuilds first | Running `node --test` directly uses a stale `dist/` and reports stale results. |
| Node.js >= 22.5.0 is a hard floor | The package imports `node:sqlite`. On releases that still gate that module, `--experimental-sqlite` is required. |
| Statement-cache correctness | Cached statements are keyed by exact SQL text and invalidated on `CREATE`/`ALTER`/`DROP`/`VACUUM`/`ATTACH`/`DETACH` and after each migration. DDL issued through `raw()`/`db.raw().exec()` is invisible to that detection; call `clearStatementCache()`. |
| Schema changes are never automatic | `db.define()` only builds a model; `model.sync()` emits `CREATE TABLE IF NOT EXISTS`; existing tables are never altered. Destructive evolution (type change, `NOT NULL` tightening, added `PRIMARY KEY`/`UNIQUE` column, `strict`/`withoutRowId` change, table `CHECK` change) is reported by `schemaDiff()` as a warning and requires a hand-written rebuild migration. |
| Migrations are immutable once applied | Each applied migration stores a SHA-256 checksum; editing it makes `migrate()` throw. `down` is never executed. |
| One connection per process | Synchronous waits (`busyTimeout`, transaction retry) block the whole thread; two connections in one process can starve each other's write lock. |
| SQLite is single-writer | `isBusyError` (errcode 5) means "retry"; SQLITE_LOCKED (errcode 6) is a different condition and is not retried. |
| `update()` / `delete()` refuse to run without a WHERE | An empty object, an empty operator map or a non-plain object throws instead of degrading to a full-table statement. Bulk work goes through `db.exec()`. |
| `insert()` costs two statements | The row is resolved by `lastInsertRowid` (or by primary-key columns for `WITHOUT ROWID` tables), not by `INSERT ... RETURNING`. |
| Boolean binding | `true`/`false` are normalised to `1`/`0` at the binding boundary; rows read back as `number`. |
| Index names are per-schema | `db.define()` throws when two tables in one schema declare the same index name, because `CREATE INDEX IF NOT EXISTS` would silently skip the second. |
| Async transactions | The callback gets an explicit `tx` handle; `tx.model(m)` binds a model to it. Concurrent work on the same connection is queued, never merged into the open transaction. |
| MultiSqlo eviction | At `maxOpen` (default 100) the least-recently-used tenant connection is closed; a held reference then throws `database is not open`. |
| `files` in `package.json` | Controls what reaches npm: `dist` (minus `dist/test`), `llms.txt`, `llms-full.txt`, `AGENTS.md`. |
| Documentation stays paired | `README.md`, `README.zh-CN.md`, `llms.txt` and `AGENTS.md` describe the same API surface. After editing any file listed in `scripts/build-llms.mjs`, run `npm run docs:llms`; `npm run docs:llms:check` fails when `llms-full.txt` is stale. |
| Version and dependencies are release decisions | `version`, `dependencies` and `engines` in `package.json` change only as part of a release, together with a `CHANGELOG.md` entry. |

## Verification checklist

1. `npm run build` — bundle and test compilation succeed.
2. `npm test` — full suite passes against the rebuilt `dist/`.
3. `npm run typecheck` — no type errors in `src/`.
4. `npm run lint` — no lint errors.
5. `npm run test:coverage` — coverage gates still met (lines 99 / branches 94 / functions 98).
6. `npm run docs:llms` twice — `llms-full.txt` is byte-identical between runs (`node scripts/build-llms.mjs --check` exits 0).
7. Every path linked from `llms.txt` exists on disk.
8. Every export in `dist/index.d.ts` appears in `README.md` and `llms.txt`.
9. `examples/basic` still builds and runs (`cd examples/basic && npm run start`).
