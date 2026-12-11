import { workerData, parentPort } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

// ---------------------------------------------------------------------------
// Behaviour logging
//
// Sqlo exposes an optional logging window (`onLog`) so applications can
// observe what the ORM is doing — queries, transactions, schema operations,
// connection lifecycle. Logging is opt-in and level-filtered; it never
// affects behaviour.
// ---------------------------------------------------------------------------
/** Numeric ordering for level filtering. */
const LEVEL_ORDER = {
    debug: 10,
    info: 20,
    warn: 30,
    error: 40,
};
/**
 * Should an entry of `level` be emitted given the configured threshold?
 * The threshold is inclusive: `warn` emits warn + error.
 */
function shouldLog(level, threshold) {
    return LEVEL_ORDER[level] >= LEVEL_ORDER[threshold];
}

/**
 * Worker bootstrap for the async wrapper.
 *
 * Opens a DatabaseSync connection in the worker thread and processes
 * userland messages (exec, all, get, run, close) one at a time.
 *
 * Transaction primitives (txBegin / txCommit / txRollback) maintain a
 * SAVEPOINT state machine here, mirroring `Sqlo`'s nested-transaction
 * behaviour: the top-level transaction uses BEGIN/COMMIT/ROLLBACK, nested
 * ones use SAVEPOINT/RELEASE/ROLLBACK TO. The worker is the only place that
 * knows whether the connection is inside a transaction, so it decides between
 * BEGIN and SAVEPOINT. Ordinary statements executed while a transaction is
 * open naturally land in it (SQLite connection-level transactions).
 *
 * Errors are shipped back with SQLite extended result codes (`errcode` /
 * `errstr`) so the main thread can classify them with `isBusyError` /
 * `isConstraintError` — postMessage would otherwise strip them.
 */
function send(id, ok, data, error) {
    parentPort.postMessage({ id, ok, data, error });
}
function handleError(id, err) {
    const e = err instanceof Error ? err : new Error(String(err));
    const sqliteErr = e;
    send(id, false, undefined, {
        message: e.message,
        stack: e.stack,
        name: e.name,
        errcode: typeof sqliteErr.errcode === 'number' ? sqliteErr.errcode : undefined,
        errstr: typeof sqliteErr.errstr === 'string' ? sqliteErr.errstr : undefined,
    });
}
// ---------------------------------------------------------------------------
const config = workerData;
// Strip worker-only options before handing the rest to DatabaseSync: they are
// applied as PRAGMAs below, not constructor options.
const { busyTimeout: _busyTimeout, journalMode: _journalMode, statementCache: _statementCache, ...dbOptions } = config.options ?? {};
const db = new DatabaseSync(config.path, dbOptions);
// ---- Prepared-statement cache (LRU) ----
//
// Every request arrives as its own message; without a cache each one pays
// SQL compilation again. The worker is the only user of this connection, so
// a simple LRU keyed by SQL is sufficient. SQLite re-prepares transparently
// if the schema changes underneath a cached statement.
const STATEMENT_CACHE_LIMIT = typeof config.options?.statementCache === 'number' &&
    Number.isInteger(config.options.statementCache) &&
    config.options.statementCache >= 0
    ? config.options.statementCache
    : 128;
const statementCache = new Map();
/** Node 22 can keep a stale cached `SELECT *` column list after DDL. */
const SCHEMA_MUTATION_RE = /\b(?:CREATE|ALTER|DROP)\s+(?:TABLE|INDEX|VIEW|TRIGGER|VIRTUAL)\b|\b(?:VACUUM|ATTACH|DETACH)\b/i;
function prepare(sql) {
    const cached = statementCache.get(sql);
    if (cached !== undefined) {
        statementCache.delete(sql);
        statementCache.set(sql, cached);
        return cached;
    }
    const statement = db.prepare(sql);
    if (STATEMENT_CACHE_LIMIT > 0) {
        while (statementCache.size >= STATEMENT_CACHE_LIMIT) {
            // limit > 0, so the cache is non-empty here.
            statementCache.delete(statementCache.keys().next().value);
        }
        statementCache.set(sql, statement);
    }
    return statement;
}
/** Booleans become 1/0 at the binding boundary (node:sqlite rejects them on Node 22). */
function toBindables(params) {
    let hasBoolean = false;
    for (const p of params) {
        if (typeof p === 'boolean') {
            hasBoolean = true;
            break;
        }
    }
    if (!hasBoolean)
        return params;
    return params.map((p) => (typeof p === 'boolean' ? (p ? 1 : 0) : p));
}
// Connection PRAGMAs — parity with the sync Sqlo constructor. node:sqlite's
// DatabaseSyncOptions has no journalMode/busyTimeout, so AsyncSqlo forwards
// them through workerData and they are applied here. Both are whitelisted /
// validated rather than interpolated blindly.
const JOURNAL_MODES = new Set(['DELETE', 'TRUNCATE', 'PERSIST', 'MEMORY', 'WAL', 'OFF']);
const busyTimeout = config.options?.busyTimeout;
if (typeof busyTimeout === 'number' && Number.isFinite(busyTimeout) && busyTimeout > 0) {
    db.exec(`PRAGMA busy_timeout = ${Math.floor(busyTimeout)}`);
}
const journalMode = config.options?.journalMode;
if (typeof journalMode === 'string' && JOURNAL_MODES.has(journalMode)) {
    // Apply DELETE explicitly too: the journal mode is persisted in the file,
    // so skipping it would leave a WAL database in WAL after the caller asked
    // for DELETE.
    db.exec(`PRAGMA journal_mode = ${journalMode}`);
}
// ---- Behaviour logging ----
const LOGGING = config.options?.logging === true;
const LOG_LEVEL = (typeof config.options?.logLevel === 'string'
    ? config.options.logLevel
    : 'warn');
function sendLog(level, event, message, fields) {
    if (!LOGGING || !shouldLog(level, LOG_LEVEL))
        return;
    const entry = {
        level,
        event,
        message,
        timestamp: Date.now(),
        ...(fields?.sql !== undefined ? { sql: fields.sql } : {}),
        ...(fields?.params !== undefined ? { params: fields.params } : {}),
        ...(fields?.durationMs !== undefined ? { durationMs: Math.round(fields.durationMs * 10) / 10 } : {}),
        ...(fields?.detail !== undefined ? { detail: fields.detail } : {}),
    };
    parentPort.postMessage({ type: 'log', entry });
}
function logQuery(prefix, sql, params, started) {
    if (!LOGGING)
        return;
    sendLog('info', 'query', `${prefix}: ${sql}`, {
        sql,
        params,
        durationMs: performance.now() - started,
    });
}
if (LOGGING) {
    sendLog('info', 'connection', `open database ${config.path === ':memory:' ? '(in-memory)' : config.path}`, {
        detail: `journalMode=${typeof journalMode === 'string' ? journalMode : 'DELETE'}, fk=${config.options?.enableForeignKeyConstraints !== false}`
    });
}
// Transaction nesting depth, owned by the worker. 0 = no transaction open.
// >0 = inside a transaction; the worker decides BEGIN vs SAVEPOINT based on
// whether this is the top-level entry.
let txDepth = 0;
parentPort.on('message', (msg) => {
    try {
        switch (msg.op) {
            case 'exec': {
                const started = LOGGING ? performance.now() : 0;
                db.exec(msg.sql);
                if (SCHEMA_MUTATION_RE.test(msg.sql))
                    statementCache.clear();
                logQuery('exec', msg.sql, [], started);
                send(msg.id, true);
                break;
            }
            case 'all': {
                const started = LOGGING ? performance.now() : 0;
                const stmt = prepare(msg.sql);
                const rows = stmt.all(...toBindables(msg.params));
                logQuery('all', msg.sql, msg.params, started);
                send(msg.id, true, rows.map((r) => ({ ...r })));
                break;
            }
            case 'get': {
                const started = LOGGING ? performance.now() : 0;
                const stmt = prepare(msg.sql);
                const row = stmt.get(...toBindables(msg.params));
                logQuery('get', msg.sql, msg.params, started);
                send(msg.id, true, row ? { ...row } : undefined);
                break;
            }
            case 'run': {
                const started = LOGGING ? performance.now() : 0;
                const stmt = prepare(msg.sql);
                const result = stmt.run(...toBindables(msg.params));
                if (SCHEMA_MUTATION_RE.test(msg.sql))
                    statementCache.clear();
                logQuery('run', msg.sql, msg.params, started);
                send(msg.id, true, {
                    changes: result.changes,
                    lastInsertRowid: result.lastInsertRowid,
                });
                break;
            }
            case 'txBegin':
            case 'txBeginImmediate': {
                if (txDepth === 0) {
                    db.exec(msg.op === 'txBeginImmediate' ? 'BEGIN IMMEDIATE' : 'BEGIN');
                    sendLog('info', 'transaction', msg.op === 'txBeginImmediate' ? 'BEGIN IMMEDIATE transaction' : 'BEGIN transaction');
                }
                else {
                    db.exec(`SAVEPOINT "sqlo_sp_${txDepth}"`);
                    sendLog('info', 'transaction', `BEGIN SAVEPOINT (depth ${txDepth})`);
                }
                txDepth++;
                send(msg.id, true);
                break;
            }
            case 'txCommit': {
                if (txDepth === 0) {
                    handleError(msg.id, new Error('txCommit without an open transaction.'));
                    break;
                }
                const target = txDepth - 1;
                try {
                    if (target === 0) {
                        db.exec('COMMIT');
                        sendLog('info', 'transaction', 'COMMIT transaction');
                    }
                    else {
                        db.exec(`RELEASE SAVEPOINT "sqlo_sp_${target}"`);
                        sendLog('info', 'transaction', `RELEASE SAVEPOINT (depth ${target})`);
                    }
                }
                catch (err) {
                    // SQLite leaves the transaction open when COMMIT/RELEASE fails.
                    // Unwind it before reporting so the worker's depth and the
                    // connection never disagree (which caused "cannot start a
                    // transaction within a transaction" on the next attempt).
                    try {
                        if (target === 0) {
                            db.exec('ROLLBACK');
                            sendLog('warn', 'transaction', 'ROLLBACK transaction after failed COMMIT');
                        }
                        else {
                            db.exec(`ROLLBACK TO SAVEPOINT "sqlo_sp_${target}"`);
                            db.exec(`RELEASE SAVEPOINT "sqlo_sp_${target}"`);
                            sendLog('warn', 'transaction', `ROLLBACK TO SAVEPOINT (depth ${target}) after failed RELEASE`);
                        }
                    }
                    catch {
                        // best effort — the commit error is what matters
                    }
                    txDepth = target;
                    handleError(msg.id, err);
                    break;
                }
                txDepth = target;
                send(msg.id, true);
                break;
            }
            case 'txRollback': {
                if (txDepth === 0) {
                    handleError(msg.id, new Error('txRollback without an open transaction.'));
                    break;
                }
                const target = txDepth - 1;
                let failure;
                try {
                    if (target === 0) {
                        db.exec('ROLLBACK');
                        sendLog('warn', 'transaction', 'ROLLBACK transaction');
                    }
                    else {
                        db.exec(`ROLLBACK TO SAVEPOINT "sqlo_sp_${target}"`);
                        // ROLLBACK TO leaves the savepoint on the stack; pop it.
                        db.exec(`RELEASE SAVEPOINT "sqlo_sp_${target}"`);
                        sendLog('warn', 'transaction', `ROLLBACK TO SAVEPOINT (depth ${target})`);
                    }
                }
                catch (err) {
                    failure = err;
                }
                // The caller is aborting: always unwind the depth, even when the
                // rollback reports "no transaction is active".
                txDepth = target;
                if (failure !== undefined)
                    handleError(msg.id, failure);
                else
                    send(msg.id, true);
                break;
            }
            case 'backup': {
                const started = LOGGING ? performance.now() : 0;
                const stmt = prepare('VACUUM INTO ?');
                stmt.run(msg.sql);
                if (LOGGING) {
                    sendLog('info', 'connection', `backup to ${msg.sql}`, {
                        detail: `took ${(performance.now() - started).toFixed(1)}ms`,
                    });
                }
                send(msg.id, true);
                break;
            }
            case 'close': {
                db.close();
                sendLog('info', 'connection', 'close database');
                send(msg.id, true);
                parentPort.close();
                break;
            }
            default:
                send(msg.id, false, undefined, {
                    message: `Unknown operation: ${msg.op}`,
                    stack: undefined,
                    name: 'SqloWorkerError',
                    errcode: undefined,
                    errstr: undefined,
                });
        }
    }
    catch (err) {
        handleError(msg.id, err);
    }
});
//# sourceMappingURL=async-worker.js.map
