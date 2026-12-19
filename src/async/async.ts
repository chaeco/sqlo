/**
 * Async wrapper for Sqlo.
 *
 * Removes database operations from the main thread by delegating to a
 * worker thread. This prevents synchronous SQLite operations from blocking
 * the event loop in web server / request‑handling contexts.
 *
 * ⚠️  Honest disclaimer:
 * The underlying SQLite is still synchronous.  Using the async wrapper
 * only avoids event‑loop blocking — it does not make SQLite concurrent.
 * SQLite's single‑writer lock still applies.
 *
 * Architecture — "brain on the main thread, hands in the worker":
 * The main thread owns all types and query construction (pure functions,
 * zero blocking); the worker is a remote connection that only executes
 * final SQL. `define` / models / the query builder live on the main thread
 * and mirror the sync API exactly; every terminal call is a single RPC.
 * Only execution crosses the worker boundary, so the sync and async layers
 * share one place that knows how a query is built.
 */

import { Worker } from 'node:worker_threads';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import type { AsyncExecutor, AsyncTransaction } from './async-model';
import { AsyncModel } from './async-model';
import type { TableDef, RowOf, InsertOf, PatchOf, MigrationDef, MigrationStatus, BaseColumns, WithBaseColumns } from '../schema/types';
import { assertSqliteRuntime, isSqliteJournalMode, type SqliteJournalMode } from '../core/sqlo';
import { quoteIdent } from '../query/sql';
import { registerIndexes, validateSchema, schemaHasReferences } from '../schema/validate';
import {
  ensureMigrationTableSql,
  migrationTableExistsSql,
  migrationTableInfoSql,
  ensureMigrationChecksumColumnSql,
  getAppliedMigrationsSql,
  getAppliedChecksumsSql,
  backfillChecksumSql,
  insertMigrationRecordSql,
  migrationChecksum,
  computePending,
} from '../migration/migration';
import type { MigrateOptions } from '../core/sqlo';
import { isBusyError } from '../core/error';
import type { SqliteErrorLike } from '../core/error';
import { shouldLog, type LogEntry, type LogEvent, type LogLevel } from '../core/logging';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ---------------------------------------------------------------------------
// Worker message types
// ---------------------------------------------------------------------------

interface WorkerRequest {
  id: number;
  op:
    | 'exec'
    | 'all'
    | 'get'
    | 'run'
    | 'close'
    | 'txBegin'
    | 'txBeginImmediate'
    | 'txCommit'
    | 'txRollback'
    | 'backup';
  sql: string;
  params: unknown[];
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  data?: unknown;
  error?: {
    message: string;
    stack?: string;
    name?: string;
    errcode: number | undefined;
    errstr: string | undefined;
  };
}

/** Unsolicited log event from the worker (not tied to a request id). */
interface WorkerLogMessage {
  type: 'log';
  entry: LogEntry;
}

type WorkerIncoming = WorkerResponse | WorkerLogMessage;

/** Each SQLite savepoint has a distinct callback lifetime and at most one active child. */
interface TransactionScope {
  active: boolean;
  child?: Promise<void>;
}

// ---------------------------------------------------------------------------
// AsyncSqlo
// ---------------------------------------------------------------------------

/**
 * Options for `AsyncSqlo`, forwarded to the worker's `DatabaseSync`
 * connection. `baseColumns` are consumed on the main thread (merged into
 * every `define()` schema) and never forwarded to the worker.
 */
export interface AsyncSqloOptions<B extends BaseColumns = BaseColumns> {
  readBigInts?: boolean;
  enableForeignKeyConstraints?: boolean;
  enableDoubleQuotedStringLiterals?: boolean;
  allowExtension?: boolean;
  /**
   * Busy timeout in ms for `PRAGMA busy_timeout` — how long a statement
   * waits for the write lock before failing with SQLITE_BUSY. Defaults to
   * 5000ms (matching the sync `Sqlo`); pass `0` for SQLite's raw fail-fast
   * behaviour.
   */
  busyTimeout?: number | undefined;
  /**
   * Maximum number of prepared statements cached inside the worker.
   * Defaults to `128`; pass `0` to disable caching.
   */
  statementCache?: number | undefined;
  /**
   * Journal mode applied via `PRAGMA journal_mode` on open. Defaults to
   * SQLite's default; pass `'DELETE'` explicitly to revert a persistent
   * WAL file. Use `'WAL'` for concurrent read/write workloads.
   */
  journalMode?: SqliteJournalMode | undefined;
  /**
   * Behaviour logging window — the async mirror of `SqloOptions.onLog`.
   * Query/transaction/connection events are emitted inside the worker and
   * forwarded to this callback on the main thread.
   */
  onLog?: (entry: LogEntry) => void;
  /** Minimum level emitted through `onLog`. Defaults to `'warn'`. */
  logLevel?: LogLevel;
  /**
   * Base columns shared by every model defined on this connection. They are
   * merged into each `define()` call's columns before the schema is validated
   * and its DDL is generated, so a table never has to repeat them. A column
   * with the same name declared directly on a schema overrides the base
   * definition for that schema.
   *
   * ```ts
   * const db = new AsyncSqlo(':memory:', {
   *   baseColumns: {
   *     id: { type: 'INTEGER', primaryKey: true, autoIncrement: true },
   *     created_at: { type: 'TEXT', notNull: true, default: sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))` },
   *   },
   * });
   * const users = db.define({ name: 'users', columns: { name: { type: 'TEXT' } } });
   * // users has id, created_at, name
   * ```
   */
  baseColumns?: B;
}

/**
 * Async wrapper around Sqlo that delegates database operations to a worker
 * thread, avoiding event-loop blocking in request-handling contexts.
 *
 * **Honest disclaimer:** SQLite underneath is still synchronous and
 * single-writer. `AsyncSqlo` only avoids event-loop blocking — it does not
 * make SQLite concurrent, and multi-process writes still surface as lock
 * timeout errors.
 *
 * Mirrors the synchronous `Sqlo` API for schema (`define` / `syncAll`),
 * models (`AsyncModel`), transactions, and migrations. Query construction
 * stays on the main thread; only execution crosses to the worker.
 */
export class AsyncSqlo<const B extends BaseColumns = {}> implements AsyncExecutor {
  readonly #worker: Worker;
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  /** Index declarations must be checked before any DDL reaches the worker. */
  readonly #indexOwners = new Map<string, string>();
  readonly #models: Array<{ sync(): Promise<void> }> = [];
  #nextId = 1;
  /** Used for migration diagnostics; scope identity is independent of the worker's stack depth. */
  #txDepth = 0;
  readonly #txContext = new AsyncLocalStorage<TransactionScope>();
  /** Every close caller must wait for the same queued shutdown, including failures. */
  #closePromise: Promise<void> | undefined;
  /**
   * Worker liveness. Once the worker has errored or exited, every future
   * `#send` fails fast instead of posting a message that would never be
   * answered (which would leave callers awaiting forever).
   */
  #dead = false;
  #deadError: Error | undefined;
  /**
   * Tail of the FIFO dispatch lane. Outside transactions, every operation
   * (exec/all/get/run, backup, close) and every transaction is enqueued onto
   * this chain, so concurrent transactions cannot merge into one physical
   * transaction. While a transaction is open, ordinary operations bypass the
   * lane and join the open transaction instead (see {@link #dispatch}) —
   * connection semantics, mirroring the sync `Sqlo`.
   */
  #tail: Promise<void> = Promise.resolve();
  readonly #fkEnabled: boolean;
  readonly #baseColumns: B;
  readonly #onLog: ((entry: LogEntry) => void) | undefined;
  readonly #logLevel: LogLevel;

  /**
   * @param path Database file path (or `':memory:'`) opened inside the worker.
   * @param options Options forwarded to the worker's `DatabaseSync`
   *   constructor. `journalMode` and `busyTimeout` are applied as PRAGMAs
   *   inside the worker (node:sqlite has no constructor options for them) —
   *   same behaviour as the synchronous `Sqlo`. Foreign-key enforcement
   *   defaults to `true` (matching the synchronous `Sqlo`), so `define()` can
   *   warn when it is disabled while the schema declares references.
   *   `baseColumns` are kept on the main thread and merged into every
   *   `define()` schema — they are never sent to the worker.
   */
  constructor(path: string, options?: AsyncSqloOptions<B>) {
    assertSqliteRuntime();
    // Align the foreign-key default with the sync Sqlo (#60): enforcement is
    // ON by default. Pass the resolved flag to the worker's DatabaseSync and
    // remember it here for the define() warning.
    if (options?.journalMode !== undefined && !isSqliteJournalMode(options.journalMode)) {
      throw new Error(
        `Invalid journalMode: "${String(options.journalMode)}". ` +
        'Expected one of: DELETE, TRUNCATE, PERSIST, MEMORY, WAL, OFF.',
      );
    }
    const busyTimeout = options?.busyTimeout ?? 5000;
    if (!Number.isInteger(busyTimeout) || busyTimeout < 0) {
      throw new Error(`Invalid busyTimeout: ${String(options?.busyTimeout)}. Expected an integer >= 0.`);
    }
    const statementCache = options?.statementCache ?? 128;
    if (!Number.isInteger(statementCache) || statementCache < 0) {
      throw new Error(
        `Invalid statementCache: ${String(options?.statementCache)}. Expected an integer >= 0.`
      );
    }

    const fkEnabled = options?.enableForeignKeyConstraints !== false;
    this.#fkEnabled = fkEnabled;
    this.#baseColumns = options?.baseColumns ?? ({} as B);
    this.#onLog = options?.onLog;
    this.#logLevel = options?.logLevel ?? 'warn';
    // baseColumns and the log callback are main-thread concerns — strip them
    // (a function cannot be structured-cloned to the worker).
    const {
      baseColumns: _baseColumns,
      onLog: _onLog,
      logLevel: _logLevel,
      ...forwarded
    } = options ?? {};
    // busyTimeout defaults to 5000ms for parity with the sync Sqlo; an
    // explicit value (including 0) wins. Resolve the default BEFORE the spread
    // so an explicit `busyTimeout: undefined` can't punch through and leave
    // the worker with SQLite's raw fail-fast default (0) while the sync Sqlo
    // would apply 5000ms.
    const workerOptions = {
      ...forwarded,
      busyTimeout,
      statementCache,
      enableForeignKeyConstraints: fkEnabled,
      logging: this.#onLog !== undefined,
      logLevel: this.#logLevel,
    };

    const workerPath = resolve(__dirname, 'async-worker.js');
    this.#worker = new Worker(workerPath, {
      workerData: { path, options: workerOptions },
    });

    this.#worker.on('message', (msg: WorkerIncoming) => {
      if ('type' in msg && msg.type === 'log') {
        this.#emitLog(msg.entry);
        return;
      }
      const response = msg as WorkerResponse;
      const pending = this.#pending.get(response.id);
      if (!pending) return;
      this.#pending.delete(response.id);

      if (response.ok) {
        pending.resolve(response.data);
      } else {
        // Rebuild the SQLite error carrying errcode/errstr so the main thread
        // can classify it with isBusyError / isConstraintError — postMessage
        // would otherwise strip the extended result codes.
        const err = new Error(response.error?.message ?? 'Unknown worker error') as Error & SqliteErrorLike;
        err.name = response.error?.name ?? 'Error';
        if (response.error?.stack) err.stack = response.error.stack;
        if (typeof response.error?.errcode === 'number') err.errcode = response.error.errcode;
        if (typeof response.error?.errstr === 'string') err.errstr = response.error.errstr;
        pending.reject(err);
      }
    });

    this.#worker.on('error', (err: Error) => {
      // Mark dead first so queued operations also fail fast, then reject all
      // in-flight requests.
      this.#markDead(err);
      for (const [, p] of this.#pending) {
        p.reject(err);
      }
      this.#pending.clear();
    });

    this.#worker.on('exit', (code: number) => {
      this.#markDead(
        code !== 0
          ? new Error(`AsyncSqlo worker exited unexpectedly (code ${code}). Create a new AsyncSqlo instance.`)
          : new Error('AsyncSqlo worker has exited. Create a new AsyncSqlo instance to continue.'),
      );
      // Even a clean exit cannot answer messages still pending at this point.
      for (const [, p] of this.#pending) {
        p.reject(this.#deadError!);
      }
      this.#pending.clear();
    });
  }

  #markDead(err: Error): void {
    if (!this.#dead) {
      this.#dead = true;
      this.#deadError = err;
    }
  }

  /** A user handler must never break the connection. */
  #emitLog(entry: LogEntry): void {
    const onLog = this.#onLog;
    if (onLog === undefined) return;
    try {
      onLog(entry);
    } catch {
      // deliberate: logging is observational
    }
  }

  /** Main-thread events (define / migrate) — worker events arrive via RPC. */
  #logLocal(
    event: LogEvent,
    message: string,
    fields?: { detail?: string; level?: LogLevel },
  ): void {
    if (this.#onLog === undefined) return;
    const level = fields?.level ?? 'info';
    if (!shouldLog(level, this.#logLevel)) return;
    this.#emitLog({
      level,
      event,
      message,
      timestamp: Date.now(),
      ...(fields?.detail !== undefined ? { detail: fields.detail } : {}),
    });
  }

  // ---- Dispatch lane ----

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    if (this.#closePromise) return Promise.reject(new Error('AsyncSqlo connection is closing or closed.'));
    const run = this.#tail.then(task);
    // Keep the chain alive even when a task rejects.
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Dispatch an ordinary db-level operation. While a transaction is open on
   * the connection, operations join it directly (mirroring the sync `Sqlo`,
   * where any statement issued inside `transaction()` participates in the
   * transaction). Outside a transaction they are serialized on the FIFO lane.
   *
   * Dispatching around the lane during a transaction is what makes an awaited
   * db-bound model call inside `db.transaction(async (tx) => ...)` work
   * instead of deadlocking: the lane is blocked by the transaction until the
   * callback finishes, so a queued op could never run while the callback
   * awaits it.
   */
  #dispatch<T>(op: WorkerRequest['op'], sql: string, params: unknown[] = []): Promise<T> {
    // Only operations issued from within the *current* transaction callback's
    // async context join the open transaction. Anything else — e.g. another
    // concurrent request sharing this connection — is queued on the FIFO
    // lane, so it can never be silently rolled back or committed with
    // someone else's work. Retained async continuations keep their expired scope.
    const scope = this.#txContext.getStore();
    if (scope) return this.#dispatchInScope<T>(scope, op, sql, params);
    return this.#enqueue(() => this.#send<T>(op, sql, params));
  }

  #assertScope(scope: TransactionScope): void {
    if (!scope.active) {
      throw new Error('AsyncSqlo transaction scope has ended. Use a new transaction or a database-bound model.');
    }
    if (scope.child) {
      throw new Error('AsyncSqlo nested scope is active. Use its handle inside the callback and await it before continuing in the outer scope.');
    }
  }

  async #dispatchInScope<T>(
    scope: TransactionScope, op: WorkerRequest['op'], sql: string, params: unknown[] = [],
  ): Promise<T> {
    this.#assertScope(scope);
    return this.#send<T>(op, sql, params);
  }

  /** SQLite has one LIFO savepoint stack, so sibling scopes cannot overlap. */
  async #withChild<T>(scope: TransactionScope, run: () => Promise<T>): Promise<T> {
    this.#assertScope(scope);
    const result = run().finally(() => { delete scope.child; });
    // The outer scope must not commit or roll back until this child unwinds.
    // Keep a non-rejecting lifetime promise separate from the child's result.
    scope.child = result.then(() => undefined, () => undefined);
    return result;
  }

  #send<T>(op: WorkerRequest['op'], sql: string, params: unknown[] = []): Promise<T> {
    if (this.#dead) {
      return Promise.reject(
        this.#deadError ?? new Error('AsyncSqlo worker is no longer running.'),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const id = this.#nextId++;
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      try {
        this.#worker.postMessage({ id, op, sql, params });
      } catch (err) {
        // Unclonable parameters (e.g. a function) throw synchronously; without
        // this cleanup the pending entry would leak forever.
        this.#pending.delete(id);
        reject(err as Error);
      }
    });
  }

  /**
   * Execute a SQL string (no return value).
   */
  exec(sql: string): Promise<void> {
    return this.#dispatch('exec', sql);
  }

  /**
   * Execute and return all rows.
   */
  all<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    ...params: unknown[]
  ): Promise<T[]> {
    return this.#dispatch<T[]>('all', sql, params);
  }

  /**
   * Execute and return the first row, or undefined.
   */
  get<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    ...params: unknown[]
  ): Promise<T | undefined> {
    return this.#dispatch<T | undefined>('get', sql, params);
  }

  /**
   * Execute and return { changes, lastInsertRowid }.
   *
   * `changes` / `lastInsertRowid` may be `bigint` when the worker returns
   * large integers — coerce with `Number()` if you need a plain number.
   */
  run(
    sql: string,
    ...params: unknown[]
  ): Promise<{ changes: number | bigint; lastInsertRowid: number | bigint }> {
    return this.#dispatch('run', sql, params);
  }

  // ---- Schema & Model ----

  /**
   * Define a model for a table — the async mirror of `Sqlo#define`.
   *
   * ```ts
   * const users = await db.define({
   *   name: 'users',
   *   columns: {
   *     id: { type: 'INTEGER', primaryKey: true, autoIncrement: true },
   *     name: { type: 'TEXT', notNull: true },
   *   },
   * });
   * ```
   *
   * Does **not** create the table — call `users.sync()` or `db.syncAll()`.
   */
  define<const S extends TableDef>(
    schema: S,
  ): AsyncModel<
    RowOf<WithBaseColumns<S, B>>,
    InsertOf<WithBaseColumns<S, B>>,
    PatchOf<WithBaseColumns<S, B>>
  > {
    // Merge the connection-wide base columns into this schema (schema's own
    // columns win on name collisions) before validation and DDL generation.
    const merged = this.#withBaseColumns(schema);
    // Validate the schema
    const { errors, warnings } = validateSchema(merged);
    if (errors.length > 0) {
      throw new Error(
        `Invalid schema for table "${merged.name}":\n  ${errors.join('\n  ')}`,
      );
    }
    for (const warning of warnings) {
      process.emitWarning(warning, { code: 'SQLO_SCHEMA_WARNING' });
    }

    // Foreign keys: warn when the schema declares references but the
    // connection has foreign-key enforcement disabled — the declared
    // ON DELETE / ON UPDATE actions would silently not fire.
    if (!this.#fkEnabled && schemaHasReferences(merged)) {
      process.emitWarning(
        `Table "${merged.name}" declares foreign key references but the connection has ` +
        'foreign key enforcement disabled (enableForeignKeyConstraints: false). ' +
        'ON DELETE / ON UPDATE actions will NOT fire. Enable the option to enforce them.',
        { code: 'SQLO_FOREIGN_KEYS_DISABLED' },
      );
    }

    registerIndexes(merged, this.#indexOwners);

    const model = new AsyncModel<
      RowOf<WithBaseColumns<S, B>>,
      InsertOf<WithBaseColumns<S, B>>,
      PatchOf<WithBaseColumns<S, B>>
    >(this, merged);
    this.#models.push(model);
    this.#logLocal('schema', `define model for "${merged.name}"`, {
      detail: `${Object.keys(merged.columns).length} columns, ${merged.indexes?.length ?? 0} indexes`,
    });
    return model;
  }

  /**
   * Create all defined tables and indexes.
   */
  async syncAll(): Promise<void> {
    for (const model of this.#models) {
      await model.sync();
    }
  }

  #withBaseColumns<S extends TableDef>(schema: S): TableDef {
    const base = this.#baseColumns;
    if (Object.keys(base).length === 0) return schema;
    return { ...schema, columns: { ...base, ...schema.columns } };
  }

  // ---- Transaction ----

  /**
   * Run a function inside a transaction — the async mirror of
   * `Sqlo#transaction`. The callback receives an explicit transaction handle
   * (`tx`); operations through it run inside the transaction. db-bound
   * operations issued while the transaction is open (including awaited
   * calls on `db.define()`d models) join the transaction too — the same
   * connection semantics as the sync `Sqlo`. `tx.model(m)` remains the
   * recommended, unambiguous way to run model operations in a transaction.
   *
   * ```ts
   * await db.transaction(async (tx) => {
   *   const u = tx.model(users); // type-safe copy bound to the transaction
   *   await u.update({ balance: 0 }, { id });
   *   await tx.run('UPDATE ledger SET amount = ? WHERE id = ?', 100, 1);
   * });
   * ```
   *
   * Nested transactions are available on the handle:
   * `tx.transaction(async (inner) => { ... })` — and a nested
   * `db.transaction(...)` call works as well — they use SAVEPOINT / RELEASE
   * in the worker and share the outer transaction's fate. Await each nested
   * callback before using the enclosing scope again; concurrent siblings and
   * expired transaction handles are rejected.
   *
   * Production concurrency: SQLite is single-writer, so concurrent writers can
   * hit `SQLITE_BUSY`. Pass `{ retry: n }` to automatically re-run the whole
   * transaction (from a fresh `BEGIN`) with exponential backoff when the
   * database is locked. The backoff uses a real `setTimeout` sleep (unlike the
   * sync API's busy-wait). Other errors propagate immediately. Retries only
   * apply to top-level transactions — a nested (SAVEPOINT) transaction belongs
   * to an outer one and is never retried.
   */
  async transaction<T>(
    fn: (tx: AsyncTransaction) => Promise<T>,
    options?: { retry?: number },
  ): Promise<T> {
    // A call from *inside* this transaction's async context is a genuine
    // nested transaction: run it directly (the worker turns it into a
    // SAVEPOINT). Enqueueing would deadlock — the lane is held by the outer
    // transaction, which is awaiting this very call.
    const scope = this.#txContext.getStore();
    if (scope) return this.#withChild(scope, () => this.#transactionOnce(fn));

    // Any other flow — including a concurrent request that happens to share
    // this connection while a transaction is open — must wait for the lane.
    // Previously it joined the open transaction as a savepoint, so its writes
    // were committed or rolled back with somebody else's work.
    const maxRetries = options?.retry ?? 0;
    let attempt = 0;
    for (;;) {
      try {
        return await this.#enqueue(() => this.#transactionOnce(fn));
      } catch (err) {
        if (!isBusyError(err) || attempt >= maxRetries) throw err;
        attempt++;
        // Exponential backoff: 50ms, 100ms, 200ms, ... as a real sleep.
        // While sleeping, the dispatch lane is free for other requests.
        const delay = 50 * 2 ** (attempt - 1);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  async #transactionOnce<T>(
    fn: (tx: AsyncTransaction) => Promise<T>,
    immediate = false,
  ): Promise<T> {
    await this.#send(immediate ? 'txBeginImmediate' : 'txBegin', '');
    this.#txDepth++;
    const scope: TransactionScope = { active: true };
    const tx = this.#makeTransaction(scope);
    let commitStarted = false;

    try {
      const result = await this.#txContext.run(scope, () => fn(tx));
      scope.active = false;
      if (scope.child) {
        throw new Error('AsyncSqlo transaction callback ended before its nested scope. Await nested transactions and migrations.');
      }
      commitStarted = true;
      await this.#send('txCommit', '');
      return result;
    } catch (err) {
      scope.active = false;
      if (scope.child) await scope.child;
      // If txCommit itself failed, the worker already unwound the transaction;
      // sending a rollback would only desync its depth.
      if (!commitStarted) {
        try {
          await this.#send('txRollback', '');
        } catch {
          // A failed rollback must not mask the original error.
        }
      }
      throw err;
    } finally {
      this.#txDepth--;
    }
  }

  /**
   * Build the explicit transaction handle. Operations on the handle dispatch
   * directly to the worker (bypassing the FIFO lane) because the enclosing
   * transaction already holds the lane — the worker processes them serially
   * and inside the open transaction. Nested `tx.transaction(...)` recurse
   * into `#transactionOnce`, which the worker turns into a SAVEPOINT.
   */
  #makeTransaction(scope: TransactionScope): AsyncTransaction {
    const owner = this;
    const tx: AsyncTransaction = {
      exec: (sql: string) => owner.#dispatchInScope(scope, 'exec', sql),
      all: <T extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        ...params: unknown[]
      ) => owner.#dispatchInScope<T[]>(scope, 'all', sql, params),
      get: <T extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        ...params: unknown[]
      ) => owner.#dispatchInScope<T | undefined>(scope, 'get', sql, params),
      run: (sql: string, ...params: unknown[]) => owner.#dispatchInScope(scope, 'run', sql, params),
      transaction: <T>(fn: (inner: AsyncTransaction) => Promise<T>) =>
        owner.#withChild(scope, () => owner.#transactionOnce(fn)),
      model: <Row extends Record<string, unknown>, Insert, Patch>(
        m: AsyncModel<Row, Insert, Patch>,
      ) => {
        owner.#assertScope(scope);
        return m.withExecutor(tx);
      },
    };
    return tx;
  }

  // ---- Migration ----

  /**
   * Run pending migrations — the async mirror of `Sqlo#migrate`. Returns the
   * list of newly applied migrations.
   *
   * Reuses the same pure migration SQL as the sync layer (version table,
   * applied lookup, pending computation). Each migration runs in its own
   * transaction through the worker's transaction primitives, so already
   * applied migrations survive a later failure.
   *
   * Pass `{ schema: 'aux' }` to manage the migrations of an attached
   * database — the version table is created inside that schema.
   */
  async migrate(migrations: MigrationDef[], options?: MigrateOptions): Promise<MigrationDef[]> {
    const schema = options?.schema ?? 'main';
    // A duplicate name would be recorded once and silently skip afterwards.
    const seen = new Set<string>();
    for (const m of migrations) {
      if (typeof m.name !== 'string' || m.name.length === 0) {
        throw new Error('Every migration must have a non-empty name.');
      }
      if (seen.has(m.name)) {
        throw new Error(`Duplicate migration name: "${m.name}".`);
      }
      seen.add(m.name);
    }

    // Migration spans several statements and opens its own transaction, so it
    // must own the connection for its whole duration. Without the lane it
    // would send txBegin into whatever transaction another flow currently
    // holds, turning the migration into a savepoint of somebody else's work.
    const run = () => this.#migrate(migrations, schema);
    const scope = this.#txContext.getStore();
    const applied = await (scope ? this.#withChild(scope, run) : this.#enqueue(run));
    this.#logLocal(
      'migrate',
      applied.length > 0 ? `applied ${applied.length} migration(s)` : 'no pending migrations',
      { detail: `schema "${schema}"` },
    );
    return applied;
  }

  async #migrate(migrations: MigrationDef[], schema: string): Promise<MigrationDef[]> {
    await this.#send('exec', ensureMigrationTableSql(schema));
    const tableColumns = await this.#send<Array<{ name: string }>>(
      'all',
      migrationTableInfoSql(schema),
    );
    if (!tableColumns.some((column) => column.name === 'checksum')) {
      try {
        await this.#send('exec', ensureMigrationChecksumColumnSql(schema));
      } catch (err) {
        // A concurrent migrator may have added it in the meantime.
        if (!/duplicate column name/i.test((err as Error).message)) throw err;
      }
    }

    const rows = await this.#send<Array<{ name: string; applied_at: string }>>(
      'all',
      getAppliedMigrationsSql(schema),
    );
    const applied = new Map<string, string>();
    for (const row of rows) applied.set(row.name, row.applied_at);

    const checksumRows = await this.#send<Array<{ name: string; checksum: string | null }>>(
      'all',
      getAppliedChecksumsSql(schema),
    );
    const storedChecksums = new Map<string, string | null>();
    for (const row of checksumRows) storedChecksums.set(row.name, row.checksum);

    for (const m of migrations) {
      if (!applied.has(m.name)) continue;
      const current = migrationChecksum(m);
      const stored = storedChecksums.get(m.name);
      if (stored === null || stored === undefined) {
        await this.#send('run', backfillChecksumSql(schema), [current, m.name]);
      } else if (stored !== current) {
        throw new Error(
          `Migration "${m.name}" changed after it was applied (checksum mismatch). ` +
          'Applied migrations must stay immutable.',
        );
      }
    }

    const pending = computePending(migrations, applied);

    const freshlyApplied: MigrationDef[] = [];
    for (const m of pending) {
      let alreadyApplied = false;
      try {
        // BEGIN IMMEDIATE serializes concurrent migrators on the write lock;
        // re-checking inside the transaction closes the race window.
        await this.#transactionOnce(async (tx) => {
          const inside = await tx.all<{ name: string }>(getAppliedMigrationsSql(schema));
          if (inside.some((r) => r.name === m.name)) {
            alreadyApplied = true;
            return;
          }
          await this.#applyMigration(tx, m, schema);
        }, true);
      } catch (err) {
        const scope = this.#txDepth === 0 ? 'DB has been rolled back' : 'rolled back to savepoint';
        throw new Error(
          `Migration "${m.name}" failed. ${scope}.`,
          { cause: err },
        );
      }
      if (!alreadyApplied) freshlyApplied.push(m);
    }

    return freshlyApplied;
  }

  async #applyMigration(tx: AsyncTransaction, m: MigrationDef, schema: string): Promise<void> {
    const ts = new Date().toISOString();

    if (typeof m.up === 'string') {
      await tx.exec(m.up);
    } else {
      await m.up({ exec: async (sql: string) => { await tx.exec(sql); } });
    }

    await tx.run(insertMigrationRecordSql(schema), m.name, ts, migrationChecksum(m));
  }

  /**
   * List all migrations with their applied status — the async mirror of
   * `Sqlo#migrationStatus`. Pass `{ schema }` to inspect an attached
   * database's migration history.
   */
  async migrationStatus(
    migrations: MigrationDef[],
    options?: MigrateOptions,
  ): Promise<MigrationStatus[]> {
    const schema = options?.schema ?? 'main';
    // Read-only: never create the version table as a side effect.
    const exists = await this.get<{ ok: number }>(migrationTableExistsSql(schema));
    const applied = new Map<string, string>();
    if (exists !== undefined) {
      const rows = await this.all<{ name: string; applied_at: string }>(getAppliedMigrationsSql(schema));
      for (const row of rows) applied.set(row.name, row.applied_at);
    }

    return migrations.map((m) => ({
      name: m.name,
      appliedAt: applied.get(m.name) ?? null,
    }));
  }

  // ---- Connection introspection ----

  /** Whether this wrapper can still serve operations. */
  get isOpen(): boolean {
    return !this.#closePromise && !this.#dead;
  }

  /** The SQLite library version running inside the worker. */
  async version(): Promise<string> {
    const row = await this.get<{ v: string }>('SELECT sqlite_version() AS v');
    return row!.v;
  }

  /**
   * Check whether a table exists (optionally `schema.table`). The async
   * mirror of `Sqlo#tableExists`.
   */
  async tableExists(name: string): Promise<boolean> {
    let schema: string | undefined;
    let table = name;
    const dot = name.indexOf('.');
    if (dot > 0) {
      schema = name.slice(0, dot);
      table = name.slice(dot + 1);
      if (table.includes('.')) {
        throw new Error(`Invalid table name "${name}": expected "table" or "schema.table".`);
      }
    }
    const sql = schema
      ? `SELECT 1 FROM ${quoteIdent(schema)}.sqlite_master WHERE type = 'table' AND tbl_name = ?`
      : 'SELECT 1 FROM sqlite_master WHERE type = \'table\' AND tbl_name = ?';
    return (await this.get(sql, table)) !== undefined;
  }

  /** Attach another database file (mirror of `Sqlo#attach`). */
  async attach(path: string, name: string): Promise<void> {
    if (name.includes('.')) {
      throw new Error(`Invalid database name: "${name}". ATTACH requires a plain name without dots.`);
    }
    const ident = quoteIdent(name);
    await this.run(`ATTACH DATABASE ? AS ${ident}`, path);
  }

  /** Detach a previously attached database (mirror of `Sqlo#detach`). */
  async detach(name: string): Promise<void> {
    await this.exec(`DETACH DATABASE ${quoteIdent(name)}`);
  }

  /** All attached databases with schema name and file path. */
  databaseList(): Promise<Array<{ name: string; file: string }>> {
    return this.all<{ name: string; file: string }>('PRAGMA database_list');
  }

  // ---- Backup ----

  /**
   * Create an online backup of the database to another file — the async
   * mirror of `Sqlo#backup`. Uses SQLite's `VACUUM INTO`, which takes a
   * consistent snapshot even while the database is in use.
   *
   * @param target File path of the backup to create.
   */
  backup(target: string): Promise<void> {
    if (this.#txContext.getStore()) {
      throw new Error('backup() cannot run inside a transaction callback — SQLite cannot VACUUM inside a transaction.');
    }
    return this.#enqueue(() => this.#send('backup', target));
  }

  // ---- Close ----

  /**
   * Close the worker and its database connection. Waits for all queued
   * operations (including any running transaction) to finish first. Repeated
   * calls return the same completion promise; new external work is rejected.
   */
  close(): Promise<void> {
    if (this.#txContext.getStore()) {
      throw new Error('close() cannot run inside a transaction callback — finish the transaction first.');
    }
    return this.#closePromise ??= this.#enqueue(() => this.#send('close', ''));
  }

  /**
   * Terminate the worker immediately (without graceful shutdown). All pending
   * and future operations reject — in-flight requests when the worker dies,
   * and anything sent afterwards (fail-fast, never a hanging promise).
   */
  terminate(): void {
    this.#markDead(new Error('AsyncSqlo worker was terminated. Create a new AsyncSqlo instance.'));
    this.#worker.terminate();
  }
}
